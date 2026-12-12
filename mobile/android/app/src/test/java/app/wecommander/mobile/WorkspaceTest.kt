package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceTest {
    // ---- Dosyalar ----

    @Test
    fun parsesRootsAndSortsFoldersFirst() {
        val roots = parseFileRoots(JSONObject("""{"path":null,"roots":["/home/a","C:\\Work"],"fileWrites":true}"""))
        assertEquals(listOf("/home/a", "C:\\Work"), roots.roots)
        assertTrue(roots.fileWrites)
        assertFalse(parseFileRoots(JSONObject("""{"roots":[]}""")).fileWrites)

        val items = parseFileListing(
            JSONObject(
                """{"path":"/r","items":[
                  {"name":"b.txt","path":"/r/b.txt","type":"file","size":12},
                  {"name":"Zeta","path":"/r/Zeta","type":"directory","size":0},
                  {"name":"A.txt","path":"/r/A.txt","type":"file","size":3},
                  {"name":"alpha","path":"/r/alpha","type":"directory"},
                  {"name":"sock","path":"/r/sock","type":"other"},
                  {"name":"broken"}
                ]}""",
            ),
        )
        assertEquals(listOf("alpha", "Zeta", "A.txt", "b.txt", "sock"), items.map { it.name })
        assertEquals(FileType.Other, items.last().type)
        assertEquals(12L, items[3].size)
        assertNull(items[0].size)
    }

    @Test
    fun parsesContent() {
        val text = parseFileContent(JSONObject("""{"encoding":"utf8","content":"hi","size":2,"sha256":"ab"}"""))
        assertTrue(text.isText)
        assertEquals("hi", text.text)
        assertEquals("ab", text.sha256)
        val binary = parseFileContent(JSONObject("""{"encoding":"base64","content":"AAE=","size":2,"sha256":"cd"}"""))
        assertFalse(binary.isText)
        assertEquals("AAE=", binary.base64)
    }

    @Test
    fun joinsWithTheFoldersSeparator() {
        assertEquals("/home/a/new", joinPath("/home/a", "new"))
        assertEquals("/new", joinPath("/", "new"))
        assertEquals("C:\\Work\\new", joinPath("C:\\Work", "new"))
        assertEquals("C:\\new", joinPath("C:\\", "new"))
        assertEquals("C:/Work/new", joinPath("C:/Work", "new"))
        assertEquals("\\", pathSeparator("C:\\a"))
        assertEquals("/", pathSeparator("C:\\a/b"))
    }

    @Test
    fun upStopsAtTheRoot() {
        assertNull(parentPath("/home/a", "/home/a"))
        assertNull(parentPath("/home/a/", "/home/a"))
        assertEquals("/home/a", parentPath("/home/a/b", "/home/a"))
        assertEquals("/home/a/b", parentPath("/home/a/b/c", "/home/a"))
        assertEquals("C:\\Work", parentPath("C:\\Work\\x", "C:\\Work"))
        assertNull(parentPath("c:\\work", "C:\\Work"))
        assertEquals("C:\\", parentPath("C:\\x", "C:\\"))
        assertEquals("/", parentPath("/x", "/"))
        assertNull(parentPath("/", "/"))
    }

    @Test
    fun namesAndBreadcrumb() {
        assertEquals("b", fileName("/a/b"))
        assertEquals("b", fileName("/a/b/"))
        assertEquals("x.txt", fileName("C:\\a\\x.txt"))
        assertEquals("/", fileName("/"))
        assertEquals("a", breadcrumb("/home/a", "/home/a"))
        assertEquals("a › b › c", breadcrumb("/home/a/b/c", "/home/a"))
        assertEquals("Work › x", breadcrumb("C:\\Work\\x", "C:\\Work"))
        assertTrue(validFileName("notes.txt"))
        assertFalse(validFileName(" "))
        assertFalse(validFileName(".."))
        assertFalse(validFileName("a/b"))
        assertFalse(validFileName("a\\b"))
    }

    @Test
    fun writeBodyAndHash() {
        val body = fileWriteBody("/a", "aGk=", "ff")
        assertEquals("ff", body.getString("expectedSha256"))
        assertFalse(fileWriteBody("/a", "aGk=", null).has("expectedSha256"))
        assertEquals("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", sha256Hex(ByteArray(0)))
        assertEquals("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", sha256Hex("hello".toByteArray()))
    }

    @Test
    fun errors() {
        assertEquals(WorkspaceError.Offline, workspaceError(409, "device_offline"))
        assertEquals(WorkspaceError.NotFound, workspaceError(404, "device_not_found"))
        assertEquals(WorkspaceError.Forbidden, workspaceError(403, "forbidden"))
        assertEquals(WorkspaceError.Device, workspaceError(422, "path outside allowed roots"))
        assertEquals(WorkspaceError.Invalid, workspaceError(400, "invalid_request"))
        assertEquals(WorkspaceError.Other, workspaceError(500, ""))
        assertEquals("nice", workspaceErrorDetail("code", " nice "))
        assertEquals("code", workspaceErrorDetail("code", null))
        assertTrue(fileChangedSinceRead("file_changed_since_read: hash differs", null))
        assertTrue(fileChangedSinceRead("write_failed", "file_changed_since_read"))
        assertFalse(fileChangedSinceRead("denied", null))
        assertTrue(terminalSessionClosed(422, "terminal session not found", null))
        assertTrue(terminalSessionClosed(422, "shell exited (code 0)", null))
        assertFalse(terminalSessionClosed(422, "input too large", null))
        assertFalse(terminalSessionClosed(404, "device_not_found", null))
        assertFalse(terminalSessionClosed(409, "device_offline", null))
    }

    @Test
    fun sshErrors() {
        assertEquals(WorkspaceError.ConnectorOffline, workspaceError(409, "connector_offline", ssh = true))
        assertEquals(WorkspaceError.ConnectorOffline, workspaceError(409, "", ssh = true))
        assertEquals(WorkspaceError.Readonly, workspaceError(403, "readonly_preset", ssh = true))
        assertEquals(WorkspaceError.Readonly, workspaceError(422, "Server is read-only", ssh = true, reason = "readonly_preset"))
        assertEquals(WorkspaceError.SshNotFound, workspaceError(404, "target_not_found", ssh = true))
        assertEquals(WorkspaceError.Forbidden, workspaceError(403, "forbidden", ssh = true))
        assertEquals(WorkspaceError.TooLarge, workspaceError(413, "file_too_large", ssh = true))
        assertEquals(WorkspaceError.TooLarge, workspaceError(413, ""))
        assertEquals(WorkspaceError.Device, workspaceError(422, "No such file", ssh = true))
        // A device keeps its own mapping.
        assertEquals(WorkspaceError.Offline, workspaceError(409, "connector_offline"))
        // A gone SSH terminal session is "Oturum kapandı.", not an unknown server.
        assertTrue(terminalSessionClosed(422, "terminal session not found", null))
        assertTrue(terminalSessionClosed(404, "terminal session not found", null))
        assertFalse(terminalSessionClosed(404, "target_not_found", null))
        assertEquals(WorkspaceError.Device, workspaceError(422, "terminal session exited", ssh = true))
        assertFalse(workspaceError(404, "terminal session not found", ssh = true) == WorkspaceError.SshNotFound)
    }

    @Test
    fun sshPaths() {
        val ssh = PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567")
        val base = "/api/ssh-targets/ssh-0123456789abcdef01234567"
        assertEquals("$base/files", filesPath(ssh))
        assertEquals("$base/files?path=%2Fhome%2Fa%20b", filesPath(ssh, "/home/a b"))
        assertEquals("$base/files/content?path=%2Fetc%2Fhosts", fileContentPath(ssh, "/etc/hosts"))
        assertEquals("$base/files/content", fileContentPath(ssh))
        assertEquals("$base/files/mkdir", hostPath(ssh, "/files/mkdir"))
        assertEquals("$base/terminal", terminalPath(ssh))
        val sid = "0B5A2C7E-1D3F-4A6B-8C9D-0E1F2A3B4C5D"
        assertEquals("$base/terminal/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d", terminalPath(ssh, sid))
        assertEquals("$base/terminal/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/input", terminalPath(ssh, sid, "/input"))
        assertEquals("$base/terminal/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/resize", terminalPath(ssh, sid, "/resize"))
        assertNull(terminalPath(ssh, "../../x"))
        assertNull(filesPath(PermissionRef(PermissionKind.Ssh, "ssh-XYZ")))
        assertNull(terminalPath(PermissionRef(PermissionKind.Ssh, "../devices")))

        val device = PermissionRef(PermissionKind.Device, "0B5A2C7E-1D3F-4A6B-8C9D-0E1F2A3B4C5D")
        assertEquals("/api/devices/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/files", filesPath(device))
        assertEquals("/api/devices/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/terminal", terminalPath(device))
    }

    @Test
    fun sshCardButtons() {
        val online = FleetItem(
            id = "ssh-0123456789abcdef01234567", name = "web", platform = "linux", agentVersion = null,
            online = true, health = null, error = null, update = null, status = FleetStatus.Online,
            kind = FleetKind.Ssh, canPower = true,
        )
        assertTrue(showsSshTerminal(online, "admin"))
        assertTrue(showsSshTerminal(online, "owner"))
        assertFalse(showsSshTerminal(online, "operator"))
        assertFalse(showsSshTerminal(online, "viewer"))
        // Read-only share (canPower false) or an offline computer: no Terminal.
        assertFalse(showsSshTerminal(online.copy(canPower = false), "admin"))
        assertFalse(showsSshTerminal(online.copy(status = FleetStatus.Offline, online = false), "admin"))
        assertFalse(showsSshTerminal(online.copy(kind = FleetKind.Agent), "admin"))
    }

    @Test
    fun roles() {
        assertFalse(canEditFilesRole("viewer"))
        assertTrue(canEditFilesRole("operator"))
        assertTrue(canEditFilesRole("owner"))
        assertFalse(canDeleteFilesRole("operator"))
        assertTrue(canDeleteFilesRole("admin"))
    }

    // ---- Terminal ----

    @Test
    fun pollTiming() {
        assertEquals(0L, TerminalPoll.nextDelay(10, 0, 100_000))
        assertEquals(400L, TerminalPoll.nextDelay(0, 95_000, 100_000))
        assertEquals(1_500L, TerminalPoll.nextDelay(0, 90_000, 100_000))
    }

    @Test
    fun parsesChunks() {
        val chunk = parseTerminalChunk(JSONObject("""{"text":"hi","dataBase64":"aGk=","remainingBytes":5,"promptDetected":false}"""))
        assertArrayEquals("hi".toByteArray(), chunk.data)
        assertEquals(5L, chunk.remainingBytes)
        assertArrayEquals("x".toByteArray(), parseTerminalChunk(JSONObject("""{"text":"x"}""")).data)
        assertEquals(0, parseTerminalChunk(JSONObject("{}")).data.size)
    }

    @Test
    fun inputQueueKeepsOrderAndLimit() {
        val q = TerminalInputQueue(maxBytes = 4)
        assertNull(q.take())
        q.add("ab".toByteArray())
        q.add("cdef".toByteArray())
        assertArrayEquals("abcd".toByteArray(), q.take())
        assertArrayEquals("ef".toByteArray(), q.take())
        assertTrue(q.isEmpty)
        assertNull(q.take())
    }

    @Test
    fun keysAndLines() {
        assertEquals("ls\n", terminalLine("ls", windows = false))
        assertEquals("dir\r\n", terminalLine("dir", windows = true))
        assertEquals("\u001b[A", TerminalKeys.UP)
        assertEquals(100 to 30, terminalGrid(800f, 450f, 8f, 15f))
        assertEquals(20 to 5, terminalGrid(10f, 10f, 8f, 15f))
    }

    @Test
    fun vtFilterAnswersCursorPositionQuery() {
        val b = TerminalBuffer()
        b.feed("\u001b[6n")
        b.feed("\u001b[?6n\u001b[5n")
        assertEquals(listOf("\u001b[1;1R"), b.takeReplies())
        assertEquals(emptyList<String>(), b.takeReplies())
        assertEquals(listOf(""), b.lines())
    }

    @Test
    fun vtFilterStripsEscapes() {
        val b = TerminalBuffer()
        b.feed("\u001b[1;32muser@host\u001b[0m:\u001b[34m~\u001b[0m$ ls\r\n")
        b.feed("\u001b]0;title here\u0007a  b\r\n\u001b]2;t\u001b\\c\u001b(B\u001b=")
        assertEquals(listOf("user@host:~$ ls", "a  b", "c"), b.lines())
    }

    @Test
    fun vtFilterCarriageReturnBackspaceAndErase() {
        val b = TerminalBuffer()
        b.feed("progress 10%\rprogress 99%\r\n")
        b.feed("abc\b\bX\n")
        b.feed("hello world\r\u001b[Kbye\n")
        b.feed("ab\b \b")
        assertEquals(listOf("progress 99%", "aXc", "bye", "a "), b.lines())
        b.feed("\u001b[H\u001b[2Jclean")
        assertEquals(listOf("clean"), b.lines())
    }

    @Test
    fun vtFilterJoinsSplitSequencesAndUtf8() {
        val b = TerminalBuffer()
        b.feed("a\u001b[3".toByteArray())
        b.feed("1mb".toByteArray())
        val bytes = "ğü\n".toByteArray()
        b.feed(bytes.copyOfRange(0, 1))
        b.feed(bytes.copyOfRange(1, bytes.size))
        assertEquals(listOf("abğü", ""), b.lines())
        b.feed("\ttab".toByteArray())
        assertEquals("        tab", b.lines().last())
    }

    @Test
    fun vtFilterKeepsTheLastLines() {
        val b = TerminalBuffer(maxLines = 3)
        b.feed("1\n2\n3\n4\n5")
        assertEquals(listOf("3", "4", "5"), b.lines())
    }
}
