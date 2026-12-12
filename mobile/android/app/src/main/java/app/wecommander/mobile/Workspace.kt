package app.wecommander.mobile

import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest

/**
 * Dosyalar and Terminal of an agent device (gateway/src/device-workspace.ts) or of a shared SSH
 * server (the same routes and shapes under /api/ssh-targets/{target_id}), inside the app: the models and parsing of the replies, path helpers, the small VT filter that turns the
 * terminal's bytes into plain lines, the poll timing and the input queue. Plain Kotlin (no
 * Android types), covered by JVM unit tests.
 */

// ---- Dosyalar ----

enum class FileType { Directory, File, Other }

data class FileItem(val name: String, val path: String, val type: FileType, val size: Long?) {
    val isDirectory: Boolean get() = type == FileType.Directory

    companion object {
        fun from(json: JSONObject): FileItem? {
            val path = json.optNullable("path") ?: return null
            val name = json.optNullable("name") ?: fileName(path)
            val type = when (json.optNullable("type")) {
                "directory" -> FileType.Directory
                "file" -> FileType.File
                else -> FileType.Other
            }
            return FileItem(name, path, type, json.optLongOrNull("size")?.takeIf { it >= 0 })
        }
    }
}

/** GET /files without a path: the device's allowed folders. */
data class FileRoots(val roots: List<String>, val fileWrites: Boolean)

fun parseFileRoots(json: JSONObject): FileRoots {
    val array = json.optJSONArray("roots")
    val roots = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i ->
        array.optString(i).takeIf { it.isNotBlank() }
    }
    return FileRoots(roots, json.optBoolean("fileWrites", false))
}

/** GET /files?path=: one folder, folders first, then by name (case-insensitive). */
fun parseFileListing(json: JSONObject): List<FileItem> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return sortFileItems((0 until array.length()).mapNotNull { i -> array.optJSONObject(i)?.let { runCatching { FileItem.from(it) }.getOrNull() } })
}

fun sortFileItems(items: List<FileItem>): List<FileItem> =
    items.sortedWith(compareBy<FileItem> { !it.isDirectory }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name }.thenBy { it.name })

/** GET /files/content: utf8 text, or base64 for a binary file. */
data class FileContent(val text: String?, val base64: String?, val size: Long?, val sha256: String?) {
    val isText: Boolean get() = text != null
}

fun parseFileContent(json: JSONObject): FileContent {
    val content = if (json.isNull("content")) "" else json.optString("content")
    val binary = json.optString("encoding") == "base64"
    return FileContent(
        text = if (binary) null else content,
        base64 = if (binary) content else null,
        size = json.optLongOrNull("size")?.takeIf { it >= 0 },
        sha256 = json.optNullable("sha256"),
    )
}

/** "\\" for a Windows path (a backslash and no slash), else "/". */
fun pathSeparator(path: String): String = if (path.contains('\\') && !path.contains('/')) "\\" else "/"

/** The folder joined with one name, with the folder's own separator. */
fun joinPath(folder: String, name: String): String {
    val sep = pathSeparator(folder)
    return if (folder.endsWith(sep)) folder + name else folder + sep + name
}

/** The last part of a path ("C:\\" and "/" stay as they are). */
fun fileName(path: String): String {
    val trimmed = path.trimEnd('/', '\\')
    if (trimmed.isEmpty()) return path
    val cut = maxOf(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    return if (cut < 0) trimmed else trimmed.substring(cut + 1).ifEmpty { trimmed }
}

private fun normalized(path: String): String = path.trimEnd('/', '\\').ifEmpty { path }

/**
 * The folder above [path], or null when [path] is the [root] it was opened from (the agent refuses
 * anything above an allowed root) or has no parent.
 */
fun parentPath(path: String, root: String): String? {
    if (normalized(path).equals(normalized(root), ignoreCase = pathSeparator(root) == "\\")) return null
    val trimmed = path.trimEnd('/', '\\')
    val cut = maxOf(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (cut < 0) return null
    val parent = trimmed.substring(0, cut)
    return when {
        parent.isEmpty() -> "/"
        parent.endsWith(':') -> parent + "\\"
        else -> parent
    }
}

/** The path shown under the title: relative to its root ("root › a › b"). */
fun breadcrumb(path: String, root: String): String {
    val base = fileName(root)
    val rest = path.removePrefix(root).trim('/', '\\')
    if (!path.startsWith(root) || rest.isEmpty()) return if (path.startsWith(root)) base else path
    return (listOf(base) + rest.split('/', '\\').filter { it.isNotEmpty() }).joinToString(" › ")
}

/** A name for a new folder or a rename: one part, never "." or "..". */
fun validFileName(name: String): Boolean {
    val n = name.trim()
    return n.isNotEmpty() && n != "." && n != ".." && !n.contains('/') && !n.contains('\\') && n.none { it.code < 32 }
}

fun sha256Hex(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

fun fileWriteBody(path: String, contentBase64: String, expectedSha256: String?): JSONObject {
    val body = JSONObject().put("path", path).put("contentBase64", contentBase64)
    expectedSha256?.let { body.put("expectedSha256", it) }
    return body
}

/** 422 whose reason is the agent's refusal to overwrite a file changed since it was opened. */
fun fileChangedSinceRead(code: String, message: String?): Boolean =
    code.contains("file_changed_since_read") || message?.contains("file_changed_since_read") == true

// ---- request paths: an agent device or a shared SSH server (the same routes under [hostPath]) ----

private fun encodeQuery(value: String): String = java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

/** GET …/files (the roots) or …/files?path= (one folder); null for an id the server would refuse. */
fun filesPath(ref: PermissionRef, path: String? = null): String? =
    hostPath(ref, if (path == null) "/files" else "/files?path=${encodeQuery(path)}")

/** GET …/files/content?path= (read); [path] null: PUT …/files/content (write). */
fun fileContentPath(ref: PermissionRef, path: String? = null): String? =
    hostPath(ref, if (path == null) "/files/content" else "/files/content?path=${encodeQuery(path)}")

/**
 * …/terminal (start), …/terminal/{session} (read, stop) and …/terminal/{session}{suffix} ("/input",
 * "/resize"); null for an id the server would refuse or a session id that is not a UUID.
 */
fun terminalPath(ref: PermissionRef, sessionId: String? = null, suffix: String = ""): String? {
    if (sessionId == null) return hostPath(ref, "/terminal")
    if (!Api.ID.matches(sessionId)) return null
    return hostPath(ref, "/terminal/${sessionId.lowercase()}$suffix")
}

// ---- errors of both screens ----

enum class WorkspaceError {
    Offline,
    NotFound,
    Forbidden,
    Device,
    Invalid,

    /** SSH 409 connector_offline: the computer that reaches the server is not connected. */
    ConnectorOffline,

    /** SSH 403 readonly_preset: the server is shared read-only. */
    Readonly,

    /** SSH 404: the server is unknown or not shared with this person. */
    SshNotFound,

    /** 413 file_too_large: bigger than the viewer takes (1 MiB on an SSH server). */
    TooLarge,
    Other,
}

/**
 * [code] is the reply's `error`, [reason] its `code` when sent. A device keeps its mapping; an SSH
 * server ([ssh]) adds connector_offline, readonly_preset and its own 404.
 */
fun workspaceError(status: Int, code: String, ssh: Boolean = false, reason: String = ""): WorkspaceError {
    if (status == 413 || code == "file_too_large" || reason == "file_too_large") return WorkspaceError.TooLarge
    if (ssh) {
        when {
            code == "readonly_preset" || reason == "readonly_preset" -> return WorkspaceError.Readonly
            status == 409 || code == "connector_offline" || reason == "connector_offline" -> return WorkspaceError.ConnectorOffline
            status == 404 && !terminalSessionClosed(status, code, null) -> return WorkspaceError.SshNotFound
        }
    }
    return when {
        status == 409 || code == "device_offline" -> WorkspaceError.Offline
        status == 404 && (code == "device_not_found" || code.isEmpty()) -> WorkspaceError.NotFound
        status == 403 -> WorkspaceError.Forbidden
        status == 422 -> WorkspaceError.Device
        status == 400 -> WorkspaceError.Invalid
        else -> WorkspaceError.Other
    }
}

/** The failure text: the reply's `message` when present, else its `error`. */
fun workspaceErrorDetail(code: String, message: String?): String = message?.trim()?.takeIf { it.isNotEmpty() } ?: code

/** A 422 that means the terminal session is gone (unknown session, or the shell exited). */
fun terminalSessionClosed(status: Int, code: String, message: String?): Boolean {
    if (status != 422 && status != 404) return false
    val text = (code + " " + message.orEmpty()).lowercase()
    if (status == 404 && (code == "device_not_found" || code == "target_not_found")) return false
    return listOf("not found", "not_found", "exited", "exit", "closed", "no such session", "unknown session").any { it in text }
}

// ---- Terminal ----

/** Keys of the row under the terminal. */
object TerminalKeys {
    const val TAB = "\t"
    const val CTRL_C = "\u0003"
    const val CTRL_D = "\u0004"
    const val ESC = "\u001b"
    const val UP = "\u001b[A"
    const val DOWN = "\u001b[B"
}

/** What a line typed into the field sends: the text and a newline ("\r\n" on Windows, as its console expects). */
fun terminalLine(text: String, windows: Boolean): String = text + if (windows) "\r\n" else "\n"

/** The terminal's grid for a view: width / character width, height / line height, kept in a sane range. */
fun terminalGrid(widthPx: Float, heightPx: Float, charWidthPx: Float, lineHeightPx: Float): Pair<Int, Int> {
    val cols = if (charWidthPx > 0) (widthPx / charWidthPx).toInt() else 80
    val rows = if (lineHeightPx > 0) (heightPx / lineHeightPx).toInt() else 24
    return cols.coerceIn(20, 400) to rows.coerceIn(5, 200)
}

object TerminalPoll {
    const val FAST_MS = 400L
    const val SLOW_MS = 1_500L
    const val IDLE_AFTER_MS = 10_000L

    /** At once while the agent holds more output; every 400 ms; 1.5 s after 10 s without output. */
    fun nextDelay(remainingBytes: Long, lastOutputAtMs: Long, nowMs: Long): Long = when {
        remainingBytes > 0 -> 0L
        nowMs - lastOutputAtMs >= IDLE_AFTER_MS -> SLOW_MS
        else -> FAST_MS
    }
}

/** One read: the bytes (base64) and whether the agent holds more. */
data class TerminalChunk(val data: ByteArray, val remainingBytes: Long) {
    override fun equals(other: Any?): Boolean =
        other is TerminalChunk && other.remainingBytes == remainingBytes && other.data.contentEquals(data)

    override fun hashCode(): Int = 31 * data.contentHashCode() + remainingBytes.hashCode()
}

fun parseTerminalChunk(json: JSONObject): TerminalChunk {
    val b64 = json.optNullable("dataBase64")
    val data = b64?.let { runCatching { java.util.Base64.getDecoder().decode(it) }.getOrNull() }
        ?: json.optNullable("text")?.toByteArray(Charsets.UTF_8)
        ?: ByteArray(0)
    return TerminalChunk(data, json.optLongOrNull("remainingBytes")?.coerceAtLeast(0) ?: 0L)
}

/**
 * Keystrokes waiting to be sent, in order. The sender takes everything queued (up to 64 KiB) as
 * one request, so keys typed close together travel together and one request is in flight at a time.
 */
class TerminalInputQueue(private val maxBytes: Int = MAX_BYTES) {
    private val pending = ArrayDeque<Byte>()

    val isEmpty: Boolean get() = pending.isEmpty()

    fun add(bytes: ByteArray) {
        bytes.forEach { pending.addLast(it) }
    }

    /** The next request's bytes (oldest first, at most [maxBytes]); null when nothing waits. */
    fun take(): ByteArray? {
        if (pending.isEmpty()) return null
        val n = minOf(maxBytes, pending.size)
        return ByteArray(n) { pending.removeFirst() }
    }

    fun clear() = pending.clear()

    companion object {
        const val MAX_BYTES = 64 * 1024
        const val COALESCE_MS = 30L
    }
}

/**
 * A phone's view of a terminal: plain lines, no colors. Strips CSI (`ESC [ … final`), OSC
 * (`ESC ] … BEL` or `ESC \`) and other two-byte escapes; `\r\n` and `\n` start a line, a lone
 * `\r` returns to the line start (what follows overwrites it), backspace steps back; `ESC [ K`
 * clears to the line end and `ESC [ 2 J` clears the screen. Keeps the last [maxLines] lines.
 * Escapes and UTF-8 characters split between two reads are joined.
 */
class TerminalBuffer(private val maxLines: Int = 2000) {
    private enum class Mode { Text, Esc, EscMore, Csi, Osc, OscEsc }

    private val lines = ArrayDeque<StringBuilder>().apply { addLast(StringBuilder()) }
    private var col = 0
    private var mode = Mode.Text
    private val params = StringBuilder()
    private val decoder = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPLACE)
        .onUnmappableCharacter(CodingErrorAction.REPLACE)
    private var carry = ByteArray(0)

    fun feed(bytes: ByteArray) {
        if (bytes.isEmpty()) return
        val input = ByteBuffer.wrap(carry + bytes)
        val out = CharBuffer.allocate(input.remaining() + 1)
        decoder.decode(input, out, false)
        carry = ByteArray(input.remaining()).also { input.get(it) }
        out.flip()
        feed(out.toString())
    }

    fun feed(text: String) {
        for (c in text) step(c)
        while (lines.size > maxLines) lines.removeFirst()
    }

    fun lines(): List<String> = lines.map { it.toString() }

    private var cursorQueries = 0

    /**
     * Replies owed to the shell since the last call: Windows ConPTY asks for the cursor position
     * (`ESC [ 6 n`) and cmd waits for the answer before its first prompt. Send each to the device.
     */
    fun takeReplies(): List<String> = List(cursorQueries) { "\u001b[1;1R" }.also { cursorQueries = 0 }

    fun text(): String = lines.joinToString("\n")

    fun clear() {
        lines.clear()
        lines.addLast(StringBuilder())
        col = 0
        mode = Mode.Text
        params.clear()
        carry = ByteArray(0)
        decoder.reset()
    }

    private val current: StringBuilder get() = lines.last()

    private fun step(c: Char) {
        when (mode) {
            Mode.Text -> text(c)
            Mode.Esc -> mode = when (c) {
                '[' -> Mode.Csi.also { params.clear() }
                ']' -> Mode.Osc
                // Charset selection and the like carry one more byte: ESC ( B.
                '(', ')', '*', '+', '#', '%' -> Mode.EscMore
                else -> Mode.Text
            }
            Mode.EscMore -> mode = Mode.Text
            Mode.Csi -> if (c.code in 0x40..0x7e) {
                csi(c, params.toString())
                mode = Mode.Text
            } else if (params.length < 64) {
                params.append(c)
            }
            Mode.Osc -> when (c) {
                '\u0007' -> mode = Mode.Text
                '\u001b' -> mode = Mode.OscEsc
                else -> {}
            }
            Mode.OscEsc -> mode = if (c == '\\') Mode.Text else Mode.Osc
        }
    }

    private fun text(c: Char) {
        when (c) {
            '\u001b' -> mode = Mode.Esc
            '\n' -> newLine()
            '\r' -> col = 0
            '\b' -> if (col > 0) col--
            '\t' -> repeat(8 - col % 8) { put(' ') }
            else -> if (c.code >= 32 && c.code != 127) put(c)
        }
    }

    private fun put(c: Char) {
        val line = current
        if (col < line.length) line.setCharAt(col, c) else {
            while (line.length < col) line.append(' ')
            line.append(c)
        }
        col++
    }

    private fun newLine() {
        lines.addLast(StringBuilder())
        col = 0
        if (lines.size > maxLines) lines.removeFirst()
    }

    private fun csi(final: Char, p: String) {
        val n = p.trimStart('?').split(';').firstOrNull()?.toIntOrNull()
        when (final) {
            'K' -> when (n ?: 0) {
                0 -> if (col < current.length) current.setLength(col)
                1 -> for (i in 0 until minOf(col + 1, current.length)) current.setCharAt(i, ' ')
                else -> current.setLength(0)
            }
            'J' -> if (n == 2 || n == 3) clearScreen()
            'D' -> col = (col - (n ?: 1).coerceAtLeast(1)).coerceAtLeast(0)
            'C' -> col += (n ?: 1).coerceAtLeast(1)
            'G' -> col = ((n ?: 1) - 1).coerceAtLeast(0)
            'n' -> if (n == 6 && !p.startsWith("?")) cursorQueries++
            else -> {}
        }
    }

    private fun clearScreen() {
        lines.clear()
        lines.addLast(StringBuilder())
        col = 0
    }
}

// ---- roles (the server checks again; these only hide what would be refused) ----

/** Saving, new folder and rename need operator or above. */
fun canEditFilesRole(role: String?): Boolean = role.isNullOrEmpty() || role == "operator" || role == "admin" || role == "owner"

/** Deleting needs admin or owner. */
fun canDeleteFilesRole(role: String?): Boolean = canUpdateRole(role)
