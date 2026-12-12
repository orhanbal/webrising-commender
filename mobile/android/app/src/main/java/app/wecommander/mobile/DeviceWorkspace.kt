package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** A file opened in the editor ([text] null: not text, only [base64] to save elsewhere). */
data class OpenedFile(
    val path: String,
    val name: String,
    val text: String?,
    val base64: String?,
    val sha256: String?,
    val size: Long?,
    val draft: String,
    /** "Yeni dosya": saved without a hash (nothing to compare with). */
    val isNew: Boolean = false,
) {
    val dirty: Boolean get() = text != null && (isNew || draft != text)
}

/**
 * Dosyalar of one device or shared SSH server ([ref]): the allowed folders ([path] null; an SSH
 * server's home folder and "/"), or one folder under [root]; and the open file.
 */
data class FilesState(
    val ref: PermissionRef? = null,
    val roots: List<String> = emptyList(),
    val fileWrites: Boolean = false,
    val root: String? = null,
    val path: String? = null,
    val items: List<FileItem> = emptyList(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** A new folder, rename or delete is being sent. */
    val busy: Boolean = false,
    val opening: Boolean = false,
    val opened: OpenedFile? = null,
    val saving: Boolean = false,
    /** Back was pressed on an editor with unsaved changes. */
    val confirmDiscard: Boolean = false,
)

/** Terminal of one device or shared SSH server ([ref]): the session and the lines shown. */
data class TerminalState(
    val ref: PermissionRef? = null,
    val sessionId: String? = null,
    val lines: List<String> = emptyList(),
    val starting: Boolean = false,
    /** The shell exited or the session is gone ("Oturum kapandı."); polling stopped. */
    val closed: Boolean = false,
    val error: String? = null,
)

/**
 * Dosyalar and Terminal for agent devices (REST under /api/devices/{id}/files and /terminal) and
 * shared SSH servers (the same under /api/ssh-targets/{target_id}).
 * Lives in [AppModel] (its scope), so a rotation keeps the session and the open file.
 */
class DeviceWorkspace(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
    private val showMessage: (String) -> Unit,
    private val showError: (String) -> Unit,
) {
    private val _files = MutableStateFlow(FilesState())
    val files: StateFlow<FilesState> = _files.asStateFlow()
    private val _terminal = MutableStateFlow(TerminalState())
    val terminal: StateFlow<TerminalState> = _terminal.asStateFlow()

    private val buffer = TerminalBuffer()
    private val input = TerminalInputQueue()
    private var sender: Job? = null
    private var resizeJob: Job? = null
    private var startJob: Job? = null
    private var lastSize: Pair<Int, Int>? = null
    private var lastOutputAt = 0L

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    fun reset() {
        _files.value = FilesState()
        stopSession()
        _terminal.value = TerminalState()
    }

    /** The person's language; the agent's own reason (422) as it wrote it. [ref]: what the request was for. */
    fun errorText(e: Throwable, ref: PermissionRef?): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        val ssh = ref?.kind == PermissionKind.Ssh
        return when (workspaceError(e.status, e.code, ssh = ssh, reason = e.reason)) {
            WorkspaceError.Offline -> app.getString(R.string.workspace_offline)
            WorkspaceError.ConnectorOffline -> app.getString(R.string.ssh_connector_offline)
            WorkspaceError.Readonly -> app.getString(R.string.ssh_readonly_notice)
            WorkspaceError.SshNotFound -> app.getString(R.string.ssh_target_not_found)
            WorkspaceError.TooLarge -> app.getString(if (ssh) R.string.files_too_large_ssh else R.string.files_too_large)
            WorkspaceError.NotFound -> app.getString(R.string.processes_not_found)
            WorkspaceError.Forbidden -> app.getString(R.string.workspace_forbidden)
            WorkspaceError.Device -> if (fileChangedSinceRead(e.code, e.serverMessage)) app.getString(R.string.files_changed_since_read)
            else workspaceErrorDetail(e.code, e.serverMessage)
            WorkspaceError.Invalid -> workspaceErrorDetail(e.code, e.serverMessage)
            WorkspaceError.Other -> errorText(app, e)
        }
    }

    /** A failure of Dosyalar; a read-only share's refusal also hides the change buttons from now on. */
    private fun failed(e: Exception, prefix: Int? = null) {
        if (e is Api.Error.Unauthorized) {
            unauthorized(e)
            return
        }
        val ref = _files.value.ref
        if (e is Api.Error.Http && ref?.kind == PermissionKind.Ssh &&
            workspaceError(e.status, e.code, ssh = true, reason = e.reason) == WorkspaceError.Readonly
        ) {
            _files.update { if (it.ref != ref) it else it.copy(fileWrites = false) }
        }
        val text = errorText(e, ref)
        showError(if (prefix == null) text else app.getString(prefix, text))
    }

    // ---- Dosyalar ----

    /** The screen opened for [ref]: the allowed folders, unless it is already showing that device. */
    fun openFiles(ref: PermissionRef) {
        if (_files.value.ref == ref && _files.value.loaded) return
        _files.value = FilesState(ref = ref)
        scope.launch { load(ref) }
    }

    fun refreshFiles() {
        val ref = _files.value.ref ?: return
        _files.update { it.copy(refreshing = true) }
        scope.launch {
            load(ref)
            _files.update { it.copy(refreshing = false) }
        }
    }

    /** Lists what is shown now: the roots, or the current folder. */
    private suspend fun load(ref: PermissionRef) {
        val api = api() ?: return
        val path = _files.value.path
        try {
            if (path == null) {
                val roots = io { api.fileRoots(ref) }
                _files.update {
                    if (it.ref != ref || it.path != null) it
                    else it.copy(roots = roots.roots, fileWrites = roots.fileWrites, items = emptyList(), loaded = true, error = null)
                }
            } else {
                val items = io { api.listFiles(ref, path) }
                _files.update { if (it.ref != ref || it.path != path) it else it.copy(items = items, loaded = true, error = null) }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) {
                unauthorized(e)
                return
            }
            _files.update { if (it.ref != ref || it.path != path) it else it.copy(loaded = true, error = errorText(e, ref)) }
        }
    }

    /** Into a folder: [root] is the allowed folder it is under ("up" stops there). */
    fun enterFolder(root: String, path: String) {
        val ref = _files.value.ref ?: return
        _files.update { it.copy(root = root, path = path, items = emptyList(), loaded = false, error = null) }
        scope.launch { load(ref) }
    }

    /** Back inside the screen: closes the editor, then goes up a folder, then to the roots. false: already at the roots. */
    fun filesBack(): Boolean {
        val s = _files.value
        val opened = s.opened
        if (opened != null) {
            if (opened.dirty && !s.confirmDiscard) _files.update { it.copy(confirmDiscard = true) }
            else _files.update { it.copy(opened = null, confirmDiscard = false) }
            return true
        }
        val path = s.path ?: return false
        val root = s.root ?: path
        val parent = parentPath(path, root)
        if (parent == null) {
            _files.update { it.copy(root = null, path = null, items = emptyList(), error = null) }
            s.ref?.let { id -> scope.launch { load(id) } }
        } else {
            enterFolder(root, parent)
        }
        return true
    }

    fun discardEdits() = _files.update { it.copy(opened = null, confirmDiscard = false) }

    fun keepEditing() = _files.update { it.copy(confirmDiscard = false) }

    fun openFile(item: FileItem) {
        val ref = _files.value.ref ?: return
        val api = api() ?: return
        if (_files.value.opening) return
        _files.update { it.copy(opening = true) }
        scope.launch {
            try {
                val content = io { api.readFile(ref, item.path) }
                _files.update {
                    if (it.ref != ref) it
                    else it.copy(
                        opened = OpenedFile(
                            item.path, item.name, content.text, content.base64, content.sha256,
                            content.size ?: item.size, content.text.orEmpty(),
                        ),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failed(e, R.string.files_open_failed)
            } finally {
                _files.update { it.copy(opening = false) }
            }
        }
    }

    fun editDraft(text: String) = _files.update { s -> s.opened?.let { s.copy(opened = it.copy(draft = text)) } ?: s }

    /** Saves the open text file; refused by the agent when the file changed since it was opened. */
    fun saveFile() {
        val s = _files.value
        val ref = s.ref ?: return
        val opened = s.opened ?: return
        if (opened.text == null || s.saving) return
        val api = api() ?: return
        val draft = opened.draft
        val bytes = draft.toByteArray(Charsets.UTF_8)
        _files.update { it.copy(saving = true) }
        scope.launch {
            try {
                io { api.writeFile(ref, opened.path, bytes, if (opened.isNew) null else opened.sha256) }
                val sha = sha256Hex(bytes)
                _files.update { st ->
                    val now = st.opened
                    if (now == null || now.path != opened.path) st
                    else st.copy(opened = now.copy(text = draft, sha256 = sha, size = bytes.size.toLong(), isNew = false))
                }
                showMessage(app.getString(R.string.files_saved, opened.name))
                load(ref)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failed(e, R.string.files_save_failed)
            } finally {
                _files.update { it.copy(saving = false) }
            }
        }
    }

    /** "Yeni dosya": an empty editor for a file in the current folder, written on Kaydet. */
    fun newFile(name: String) {
        val s = _files.value
        val folder = s.path ?: return
        val clean = name.trim()
        if (!validFileName(clean)) return showError(app.getString(R.string.files_invalid_name))
        if (s.items.any { it.name.equals(clean, ignoreCase = true) }) return showError(app.getString(R.string.files_exists, clean))
        _files.update { it.copy(opened = OpenedFile(joinPath(folder, clean), clean, "", null, null, 0, "", isNew = true)) }
    }

    fun makeFolder(name: String) {
        val folder = _files.value.path ?: return
        val clean = name.trim()
        if (!validFileName(clean)) return showError(app.getString(R.string.files_invalid_name))
        action(R.string.files_action_failed) { api, id -> api.makeFolder(id, joinPath(folder, clean)) }
    }

    fun rename(item: FileItem, name: String) {
        val folder = _files.value.path ?: return
        val clean = name.trim()
        if (!validFileName(clean)) return showError(app.getString(R.string.files_invalid_name))
        if (clean == item.name) return
        action(R.string.files_action_failed) { api, id -> api.moveFile(id, item.path, joinPath(folder, clean)) }
    }

    fun delete(item: FileItem) {
        action(R.string.files_action_failed) { api, id -> api.deleteFile(id, item.path, item.isDirectory) }
    }

    /** One change, then the folder is listed again. */
    private fun action(failedText: Int, block: (Api, PermissionRef) -> Unit) {
        val ref = _files.value.ref ?: return
        val api = api() ?: return
        if (_files.value.busy) return
        _files.update { it.copy(busy = true) }
        scope.launch {
            try {
                io { block(api, ref) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failed(e, failedText)
            } finally {
                _files.update { it.copy(busy = false) }
            }
            load(ref)
        }
    }

    // ---- Terminal ----

    /**
     * The view knows its size: start a session for [ref] (or resize the one running). A session
     * of another device is ended first.
     */
    fun startTerminal(ref: PermissionRef, cols: Int, rows: Int) {
        val s = _terminal.value
        if (s.ref != null && s.ref != ref) stopSession()
        if (s.ref == ref && s.sessionId != null && !s.closed) {
            resizeTerminal(cols, rows)
            return
        }
        lastSize = cols to rows
        if (s.ref == ref && (s.starting || s.closed)) return
        begin(ref, cols, rows)
    }

    /** "Yeniden başlat" after the session closed. */
    fun restartTerminal() {
        val s = _terminal.value
        val ref = s.ref ?: return
        val (cols, rows) = lastSize ?: (80 to 24)
        stopSession()
        begin(ref, cols, rows)
    }

    private fun begin(ref: PermissionRef, cols: Int, rows: Int) {
        val api = api() ?: return
        buffer.clear()
        input.clear()
        lastSize = cols to rows
        _terminal.value = TerminalState(ref = ref, starting = true)
        startJob = scope.launch {
            try {
                val id = io { api.terminalStart(ref, cols, rows) }
                lastOutputAt = System.currentTimeMillis()
                _terminal.update { if (it.ref != ref) it else it.copy(sessionId = id, starting = false, error = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                _terminal.update { if (it.ref != ref) it else it.copy(starting = false, closed = true, error = errorText(e, ref)) }
            }
        }
    }

    /** While the screen is shown and the app is in front: reads the output (see [TerminalPoll]). */
    suspend fun runTerminal(ref: PermissionRef) {
        while (true) {
            val s = _terminal.value
            val sessionId = s.sessionId
            val api = api()
            if (s.ref != ref || sessionId == null || s.closed || api == null) {
                delay(200)
                continue
            }
            val wait = try {
                val chunk = io { api.terminalRead(ref, sessionId) }
                val now = System.currentTimeMillis()
                if (_terminal.value.sessionId == sessionId && chunk.data.isNotEmpty()) {
                    buffer.feed(chunk.data)
                    buffer.takeReplies().forEach { sendTerminal(it) }
                    lastOutputAt = now
                    _terminal.update { it.copy(lines = buffer.lines(), error = null) }
                } else if (_terminal.value.error != null) {
                    _terminal.update { it.copy(error = null) }
                }
                TerminalPoll.nextDelay(chunk.remainingBytes, lastOutputAt, now)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                sessionFailed(sessionId, e)
                TerminalPoll.SLOW_MS
            }
            delay(wait)
        }
    }

    private fun sessionFailed(sessionId: String, e: Exception) {
        if (e is Api.Error.Unauthorized) {
            unauthorized(e)
            return
        }
        val closed = e is Api.Error.Http && (terminalSessionClosed(e.status, e.code, e.serverMessage) || e.status == 409)
        _terminal.update {
            if (it.sessionId != sessionId) it
            else if (closed) it.copy(closed = true, error = if (e is Api.Error.Http && e.status == 409) errorText(e, it.ref) else null)
            else it.copy(error = errorText(e, it.ref))
        }
        if (closed) {
            input.clear()
            sender?.cancel()
        }
    }

    /** The view's grid changed: told to the device after 300 ms without another change. */
    fun resizeTerminal(cols: Int, rows: Int) {
        if (lastSize == cols to rows) return
        lastSize = cols to rows
        val s = _terminal.value
        val ref = s.ref ?: return
        val sessionId = s.sessionId ?: return
        val api = api() ?: return
        resizeJob?.cancel()
        resizeJob = scope.launch {
            delay(300)
            runCatching { io { api.terminalResize(ref, sessionId, cols, rows) } }
        }
    }

    /** Keystrokes: queued, sent ~30 ms later together, one request at a time, in order. */
    fun sendTerminal(text: String) {
        if (text.isEmpty()) return
        val s = _terminal.value
        val ref = s.ref ?: return
        val sessionId = s.sessionId ?: return
        if (s.closed) return
        val api = api() ?: return
        input.add(text.toByteArray(Charsets.UTF_8))
        if (sender?.isActive == true) return
        sender = scope.launch {
            delay(TerminalInputQueue.COALESCE_MS)
            while (true) {
                val bytes = input.take() ?: break
                try {
                    io { api.terminalInput(ref, sessionId, bytes) }
                    lastOutputAt = System.currentTimeMillis()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    input.clear()
                    sessionFailed(sessionId, e)
                    if (!_terminal.value.closed && e !is Api.Error.Unauthorized) {
                        showError(app.getString(R.string.terminal_send_failed, errorText(e, ref)))
                    }
                    break
                }
            }
        }
    }

    /** The screen closed: end the session on the device (best-effort, never blocks closing). */
    fun closeTerminal() {
        stopSession()
        _terminal.value = TerminalState()
    }

    private fun stopSession() {
        val s = _terminal.value
        startJob?.cancel()
        sender?.cancel()
        resizeJob?.cancel()
        input.clear()
        buffer.clear()
        lastSize = null
        val ref = s.ref
        val sessionId = s.sessionId
        val api = api()
        if (ref != null && sessionId != null && !s.closed && api != null) {
            scope.launch(NonCancellable) { runCatching { io { api.terminalStop(ref, sessionId) } } }
        }
        _terminal.update { it.copy(sessionId = null) }
    }
}
