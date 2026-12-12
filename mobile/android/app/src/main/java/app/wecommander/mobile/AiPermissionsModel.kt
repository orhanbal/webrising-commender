package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** "Yapay zekâ yetkileri" of one device or SSH server. */
data class PermissionsState(
    val ref: PermissionRef? = null,
    val subject: PermissionSubject? = null,
    val loaded: Boolean = false,
    /** The device or server is not (or no longer) in the list. */
    val missing: Boolean = false,
    val allowlist: List<AllowEntry> = emptyList(),
    val busy: Boolean = false,
    val error: String? = null,
    /** "Yapay zekâ yetkileri kaydedildi." after a save. */
    val saved: String? = null,
    /** Bumped when fresh data arrives after a change, so the screen starts its choices over. */
    val revision: Int = 0,
)

/**
 * Loads and changes the AI permissions (AiPermissions.kt) inside the app, never the web panel.
 * Lives in [AppModel] (its scope), so a rotation keeps what was loaded.
 */
class AiPermissionsModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
    /** After a change: refresh the device list (Cihazlar, İzleme). */
    private val changed: () -> Unit,
) {
    private val _state = MutableStateFlow(PermissionsState())
    val state: StateFlow<PermissionsState> = _state.asStateFlow()

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    fun reset() {
        _state.value = PermissionsState()
    }

    /** Opens [ref] (loads it when it is not the one already shown). */
    fun open(ref: PermissionRef) {
        if (_state.value.ref == ref && _state.value.loaded) return
        _state.value = PermissionsState(ref = ref)
        reload()
    }

    fun reload() {
        val ref = _state.value.ref ?: return
        scope.launch { load(ref, fresh = false) }
    }

    private suspend fun load(ref: PermissionRef, fresh: Boolean) {
        val api = api() ?: return
        try {
            val subject = io {
                when (ref.kind) {
                    PermissionKind.Device -> api.devices().firstOrNull { it.id.equals(ref.id, ignoreCase = true) }?.let(PermissionSubject::from)
                    PermissionKind.Ssh -> api.sshTargets().firstOrNull { it.ref.id == ref.id }
                }
            }
            val allow = if (subject == null) emptyList() else runCatching { io { api.commandAllowlist(ref) } }.getOrElse {
                if (it is Api.Error.Unauthorized) throw it
                _state.value.allowlist
            }
            if (_state.value.ref != ref) return
            _state.update {
                it.copy(
                    subject = subject, missing = subject == null, loaded = true, allowlist = allow,
                    revision = if (fresh || it.subject == null) it.revision + 1 else it.revision,
                )
            }
        } catch (e: Exception) {
            failed(e, ref)
            if (_state.value.ref == ref) _state.update { it.copy(loaded = true) }
        }
    }

    /** Kaydet: sends the changed parts, then reloads (also after a failure: part may have gone through). */
    fun save(draft: PermissionDraft, password: String, done: (Boolean) -> Unit) {
        val subject = _state.value.subject ?: return
        val api = api() ?: return
        val calls = permissionRequests(subject, draft, password, System.currentTimeMillis())
        if (calls.isEmpty()) return
        _state.update { it.copy(busy = true, error = null, saved = null) }
        scope.launch {
            val ok = try {
                io { calls.forEach(api::permissionCall) }
                true
            } catch (e: Exception) {
                failed(e, subject.ref)
                false
            }
            load(subject.ref, fresh = ok)
            changed()
            _state.update {
                it.copy(busy = false, saved = if (ok) app.getString(R.string.permissions_saved) else null)
            }
            done(ok)
        }
    }

    /** Ekle: adds at once (not on Kaydet); needs the password. */
    fun addPattern(pattern: String, password: String, done: (Boolean) -> Unit) {
        val ref = _state.value.ref ?: return
        val api = api() ?: return
        if (allowlistPattern(pattern) == null || password.isEmpty()) return
        _state.update { it.copy(busy = true, error = null, saved = null) }
        scope.launch {
            val ok = try {
                io { api.addCommandAllowlist(ref, pattern, password) }
                val allow = io { api.commandAllowlist(ref) }
                _state.update { if (it.ref == ref) it.copy(allowlist = allow) else it }
                true
            } catch (e: Exception) {
                failed(e, ref)
                false
            }
            _state.update { it.copy(busy = false) }
            done(ok)
        }
    }

    /** Kaldır: narrows, no password. */
    fun removePattern(entry: AllowEntry) {
        val ref = _state.value.ref ?: return
        val api = api() ?: return
        _state.update { it.copy(busy = true, error = null, saved = null) }
        scope.launch {
            try {
                io { api.removeCommandAllowlist(ref, entry.id) }
                val allow = io { api.commandAllowlist(ref) }
                _state.update { if (it.ref == ref) it.copy(allowlist = allow) else it }
            } catch (e: Exception) {
                failed(e, ref)
            }
            _state.update { it.copy(busy = false) }
        }
    }

    fun clearSaved() = _state.update { it.copy(saved = null) }

    private fun failed(e: Exception, ref: PermissionRef) {
        if (e is Api.Error.Unauthorized) {
            unauthorized(e)
            return
        }
        if (_state.value.ref == ref) _state.update { it.copy(error = errorText(e)) }
    }

    /** The texts of the web dialog; otherwise the server's message, else its code. */
    fun errorText(e: Throwable): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        return when (permissionError(e.status, e.code)) {
            PermissionError.Password -> app.getString(R.string.aip_error_password)
            PermissionError.Forbidden -> app.getString(R.string.aip_error_forbidden)
            PermissionError.PatternNotAllowed -> app.getString(R.string.aip_error_pattern_not_allowed)
            PermissionError.PatternExists -> app.getString(R.string.aip_error_pattern_exists)
            PermissionError.AllowlistFull -> app.getString(R.string.aip_error_allowlist_full)
            PermissionError.Other -> permissionErrorDetail(e.code, e.serverMessage) ?: errorText(app, e)
        }
    }
}
