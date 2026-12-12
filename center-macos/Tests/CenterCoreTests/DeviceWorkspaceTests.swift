import Foundation
import XCTest
@testable import CenterCore

/// Terminal and Files of an agent device in the apps: the REST routes, the
/// path helpers, the poll and input rules and the phone terminal's text filter
/// (gateway/src/device-workspace.ts, gateway/test/agent-platform-e2e.mjs).
final class DeviceWorkspaceTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let sessionId = "11111111-2222-4333-8444-555555555555"
    private let dev = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"

    private func client(_ status: Int = 200, _ json: String) -> (GatewayClient, FakeTransport) {
        let fake = FakeTransport { _ in (status, json) }
        return (GatewayClient(baseURL: "https://wecommander.app", transport: fake), fake)
    }

    // MARK: files routes

    func testRootsListAllowedFoldersAndWhetherWritesAreOn() async throws {
        let (c, fake) = client(200, #"{"path":null,"roots":["/home/u","C:\\Work"],"fileWrites":true}"#)
        let roots = try await c.deviceFileRoots(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, dev + "/files")
        XCTAssertEqual(roots.roots, ["/home/u", "C:\\Work"])
        XCTAssertTrue(roots.fileWrites)
        XCTAssertFalse(DeviceFiles.parseRoots(["roots": [["path": "/srv"]]]).fileWrites, "missing means off")
        XCTAssertEqual(DeviceFiles.parseRoots(["roots": [["path": "/srv"], "", 3] as [Any]]).roots, ["/srv"])
    }

    func testListingIsSortedFoldersFirstAndThePathIsEncoded() async throws {
        let json = #"""
        {"path":"/home/u/my docs","items":[
          {"name":"b.txt","path":"/home/u/my docs/b.txt","type":"file","size":12},
          {"name":"Zeta","path":"/home/u/my docs/Zeta","type":"directory","size":null},
          {"name":"a.txt","path":"/home/u/my docs/a.txt","type":"file","size":3},
          {"name":"alpha","path":"/home/u/my docs/alpha","type":"directory"},
          {"name":"sock","path":"/home/u/my docs/sock","type":"other"},
          {"type":"file"}
        ]}
        """#
        let (c, fake) = client(200, json)
        let listing = try await c.deviceFiles(token: "tok", deviceId: deviceId, path: "/home/u/my docs")
        XCTAssertEqual(fake.calls[0].path, dev + "/files?path=%2Fhome%2Fu%2Fmy%20docs")
        XCTAssertEqual(listing.items.map(\.name), ["alpha", "Zeta", "a.txt", "b.txt", "sock"])
        XCTAssertEqual(listing.items[2].size, 3)
        XCTAssertNil(listing.items[1].size)
        XCTAssertEqual(listing.items[4].kind, .other)
    }

    func testOpenSaveAndTheChangedFileRefusal() async throws {
        var (c, fake) = client(200, #"{"encoding":"utf8","content":"from-app","size":8,"sha256":"abc"}"#)
        let opened = try await c.deviceFileContent(token: "tok", deviceId: deviceId, path: "/srv/note.txt")
        XCTAssertEqual(fake.calls[0].path, dev + "/files/content?path=%2Fsrv%2Fnote.txt")
        XCTAssertTrue(opened.isText)
        XCTAssertEqual(opened.sha256, "abc")
        XCTAssertEqual(opened.data, Data("from-app".utf8))

        (c, fake) = client(200, #"{"ok":true}"#)
        try await c.saveDeviceFile(token: "tok", deviceId: deviceId, path: "/srv/note.txt", data: Data("edited".utf8), expectedSha256: "abc")
        XCTAssertEqual(fake.calls[0].method, "PUT")
        XCTAssertEqual(fake.calls[0].path, dev + "/files/content")
        XCTAssertEqual(fake.calls[0].body?["path"] as? String, "/srv/note.txt")
        XCTAssertEqual(fake.calls[0].body?["contentBase64"] as? String, Data("edited".utf8).base64EncodedString())
        XCTAssertEqual(fake.calls[0].body?["expectedSha256"] as? String, "abc")

        try await c.saveDeviceFile(token: "tok", deviceId: deviceId, path: "/srv/new.txt", data: Data(), expectedSha256: nil)
        XCTAssertNil(fake.calls[1].body?["expectedSha256"], "a new file has no hash")

        (c, fake) = client(422, #"{"ok":false,"error":"file_changed_since_read: expected abc"}"#)
        do {
            try await c.saveDeviceFile(token: "tok", deviceId: deviceId, path: "/srv/note.txt", data: Data(), expectedSha256: "abc")
            XCTFail("refused")
        } catch {
            XCTAssertEqual(DeviceWorkspace.error(error), "Dosya siz açtıktan sonra değişti. Yeniden açıp tekrar deneyin.")
        }
    }

    func testBinaryContent() {
        let c = DeviceFiles.parseContent(["encoding": "base64", "content": Data([0, 1, 2]).base64EncodedString(), "size": 3] as [String: Any])
        XCTAssertEqual(c?.isText, false)
        XCTAssertEqual(c?.data, Data([0, 1, 2]))
        XCTAssertNil(DeviceFiles.parseContent(["encoding": "utf8"]))
    }

    func testFolderRenameAndDeleteBodies() async throws {
        let (c, fake) = client(200, #"{"ok":true}"#)
        try await c.makeDeviceFolder(token: "tok", deviceId: deviceId, path: "/srv/new")
        try await c.moveDeviceFile(token: "tok", deviceId: deviceId, source: "/srv/a", destination: "/srv/b")
        try await c.deleteDeviceFile(token: "tok", deviceId: deviceId, path: "/srv/b", recursive: true)
        XCTAssertEqual(fake.calls.map(\.path), [dev + "/files/mkdir", dev + "/files/move", dev + "/files/delete"])
        XCTAssertEqual(fake.calls[0].body?["path"] as? String, "/srv/new")
        XCTAssertEqual(fake.calls[1].body?["source"] as? String, "/srv/a")
        XCTAssertEqual(fake.calls[1].body?["destination"] as? String, "/srv/b")
        XCTAssertEqual(fake.calls[2].body?["recursive"] as? Bool, true)
    }

    func testErrorsInWords() async {
        func failure(_ status: Int, _ json: String) async -> String {
            let (c, _) = client(status, json)
            do { _ = try await c.deviceFileRoots(token: "tok", deviceId: deviceId); return "" } catch { return DeviceWorkspace.error(error) }
        }
        let offline = await failure(409, #"{"error":"device_offline"}"#)
        XCTAssertEqual(offline, "Cihaz çevrimdışı.")
        let forbidden = await failure(403, #"{"error":"forbidden","requiredRole":"admin"}"#)
        XCTAssertEqual(forbidden, "Bu işlem için yönetici yetkisi gerekir.")
        let gone = await failure(404, #"{"error":"device_not_found"}"#)
        XCTAssertEqual(gone, "Cihaz bulunamadı.")
        let agent = await failure(422, #"{"ok":false,"error":"path is outside the allowed roots"}"#)
        XCTAssertEqual(agent, "path is outside the allowed roots")
        let explained = await failure(422, #"{"ok":false,"error":"x","message":"Daha açık"}"#)
        XCTAssertEqual(explained, "Daha açık")
        let (c, _) = client(200, #"{"ok":false,"error":"denied"}"#)
        do {
            try await c.makeDeviceFolder(token: "tok", deviceId: deviceId, path: "/x")
            XCTFail("ok:false is a failure")
        } catch { XCTAssertEqual(DeviceWorkspace.error(error), "denied") }
        do {
            _ = try await c.deviceFileRoots(token: "tok", deviceId: "not-a-uuid")
            XCTFail("bad id")
        } catch { XCTAssertEqual((error as? GatewayError)?.status, 400) }
    }

    // MARK: shared SSH servers (P1f)

    private let targetId = "ssh-26efd902ceb5c86a54ec6b36"
    private var ssh: String { "/api/ssh-targets/" + targetId }

    func testSshFilesUseTheTargetsBasePath() async throws {
        let subject = ServerSubject.ssh(targetId: targetId, name: "db")
        var (c, fake) = client(200, #"{"path":null,"roots":["/home/deploy","/"],"fileWrites":true}"#)
        let roots = try await c.deviceFileRoots(token: "tok", subject: subject)
        XCTAssertEqual(fake.calls[0].path, ssh + "/files")
        XCTAssertEqual(roots.roots, ["/home/deploy", "/"])
        XCTAssertEqual(DeviceFiles.root(of: "/home/deploy/app", roots: roots.roots), "/home/deploy", "the longest root")
        XCTAssertEqual(DeviceFiles.root(of: "/etc", roots: roots.roots), "/")

        (c, fake) = client(200, #"{"path":"/etc","items":[{"name":"hosts","path":"/etc/hosts","type":"file","size":120},{"name":"ssh","path":"/etc/ssh","type":"directory"}]}"#)
        let listing = try await c.deviceFiles(token: "tok", subject: subject, path: "/etc")
        XCTAssertEqual(fake.calls[0].path, ssh + "/files?path=%2Fetc")
        XCTAssertEqual(listing.items.map(\.name), ["ssh", "hosts"])

        (c, fake) = client(200, #"{"encoding":"utf8","content":"127.0.0.1 localhost","size":19,"sha256":"h"}"#)
        let opened = try await c.deviceFileContent(token: "tok", subject: subject, path: "/etc/hosts")
        XCTAssertEqual(fake.calls[0].path, ssh + "/files/content?path=%2Fetc%2Fhosts")
        XCTAssertEqual(opened.sha256, "h")

        (c, fake) = client(200, #"{"ok":true}"#)
        try await c.saveDeviceFile(token: "tok", subject: subject, path: "/etc/hosts", data: Data("x".utf8), expectedSha256: "h")
        try await c.makeDeviceFolder(token: "tok", subject: subject, path: "/tmp/new")
        try await c.moveDeviceFile(token: "tok", subject: subject, source: "/tmp/a", destination: "/tmp/b")
        try await c.deleteDeviceFile(token: "tok", subject: subject, path: "/tmp/b", recursive: false)
        XCTAssertEqual(fake.calls.map(\.method), ["PUT", "POST", "POST", "POST"])
        XCTAssertEqual(fake.calls.map(\.path),
                       [ssh + "/files/content", ssh + "/files/mkdir", ssh + "/files/move", ssh + "/files/delete"])
        XCTAssertEqual(fake.calls[0].body?["expectedSha256"] as? String, "h")
        XCTAssertEqual(fake.calls[3].body?["recursive"] as? Bool, false)

        do {
            _ = try await c.deviceFileRoots(token: "tok", subject: .ssh(targetId: "ssh-../../x", name: "x"))
            XCTFail("bad target id")
        } catch { XCTAssertEqual((error as? GatewayError)?.status, 400) }
    }

    func testSshTerminalUsesTheTargetsBasePath() async throws {
        let subject = ServerSubject.ssh(targetId: targetId, name: "db")
        var (c, fake) = client(200, #"{"sessionId":"\#(sessionId)"}"#)
        let sid = try await c.startDeviceTerminal(token: "tok", subject: subject, cols: 100, rows: 30)
        XCTAssertEqual(sid, sessionId)
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, ssh + "/terminal")

        (c, fake) = client(200, #"{"text":"$ ","remainingBytes":0,"promptDetected":false}"#)
        let chunk = try await c.readDeviceTerminal(token: "tok", subject: subject, sessionId: sid)
        XCTAssertEqual(chunk.bytes, Array("$ ".utf8))
        try await c.sendDeviceTerminalInput(token: "tok", subject: subject, sessionId: sid, bytes: Array("ls\n".utf8))
        try await c.resizeDeviceTerminal(token: "tok", subject: subject, sessionId: sid, cols: 90, rows: 20)
        try await c.stopDeviceTerminal(token: "tok", subject: subject, sessionId: sid)
        XCTAssertEqual(fake.calls.map(\.path), [ssh + "/terminal/" + sessionId, ssh + "/terminal/" + sessionId + "/input",
                                                ssh + "/terminal/" + sessionId + "/resize", ssh + "/terminal/" + sessionId])
        XCTAssertEqual(fake.calls[3].method, "DELETE")
    }

    func testDeviceIdCallsAndDeviceSubjectAgree() async throws {
        let (c, fake) = client(200, #"{"ok":true}"#)
        try await c.makeDeviceFolder(token: "tok", deviceId: deviceId, path: "/a")
        try await c.makeDeviceFolder(token: "tok", subject: .device(id: deviceId, name: "web"), path: "/a")
        XCTAssertEqual(fake.calls[0].path, fake.calls[1].path)
        XCTAssertEqual(fake.calls[0].path, dev + "/files/mkdir")
    }

    func testSshErrorsInWords() async {
        let subject = ServerSubject.ssh(targetId: targetId, name: "db")
        func failure(_ status: Int, _ json: String) async -> String {
            let (c, _) = client(status, json)
            do { _ = try await c.deviceFileContent(token: "tok", subject: subject, path: "/x"); return "" }
            catch { return DeviceWorkspace.error(error, subject: subject) }
        }
        let offline = await failure(409, #"{"error":"connector_offline"}"#)
        XCTAssertEqual(offline, "Bu sunucuya bağlanan bilgisayar çevrimdışı.")
        let readonly = await failure(403, #"{"ok":false,"error":"readonly_preset","message":"This server is read-only for AI"}"#)
        XCTAssertEqual(readonly, ServerSubject.readonlyText)
        let readonlyCode = await failure(403, #"{"ok":false,"error":"Salt okunur","code":"readonly_preset"}"#)
        XCTAssertEqual(readonlyCode, ServerSubject.readonlyText)
        let missing = await failure(404, #"{"error":"target_not_found"}"#)
        XCTAssertEqual(missing, "Bu sunucu bulunamadı ya da paylaşılmıyor.")
        let big = await failure(413, #"{"error":"file_too_large"}"#)
        XCTAssertEqual(big, DeviceFiles.tooLargeText(ssh: true))
        XCTAssertTrue(big.hasPrefix("Dosya çok büyük"))
        XCTAssertTrue(big.contains("1"), "the SSH limit is 1 MiB")
        XCTAssertNotEqual(DeviceFiles.tooLargeText(ssh: true), DeviceFiles.tooLargeText(ssh: false))
        let forbidden = await failure(403, #"{"error":"forbidden","requiredRole":"admin"}"#)
        XCTAssertEqual(forbidden, DeviceWorkspace.forbiddenText)
        let agent = await failure(422, #"{"ok":false,"error":"No such file"}"#)
        XCTAssertEqual(agent, "No such file")
        // A device keeps its own words.
        let deviceOffline = DeviceWorkspace.error(GatewayError(.http, 409, "device_offline", "x"), subject: .device(id: deviceId, name: "w"))
        XCTAssertEqual(deviceOffline, "Cihaz çevrimdışı.")
        // The session-gone detection works for the SSH answers too.
        XCTAssertTrue(DeviceWorkspace.isSessionGone(GatewayError(.http, 422, "terminal session not found", "x")))
        XCTAssertTrue(DeviceWorkspace.isSessionGone(GatewayError(.http, 404, "terminal session not found", "x")))
        XCTAssertFalse(DeviceWorkspace.isSessionGone(GatewayError(.http, 404, "target_not_found", "x")))
        XCTAssertTrue(DeviceWorkspace.isFinal(GatewayError(.http, 409, "connector_offline", "x")))
    }

    func testReadOnlyShareHidesChangesAndTheTerminal() {
        let writable = DeviceFileRoots(roots: ["/home/u", "/"], fileWrites: true)
        let ssh = ServerSubject.ssh(targetId: targetId, name: "db")
        XCTAssertTrue(DeviceFiles.writesOn(writable, subject: ssh))
        XCTAssertFalse(DeviceFiles.writesOn(writable, subject: ssh.withReadonly(true)))
        XCTAssertFalse(DeviceFiles.writesOn(DeviceFileRoots(roots: ["/"], fileWrites: false), subject: ssh))
        XCTAssertFalse(DeviceFiles.writesOn(nil, subject: ssh))
        XCTAssertEqual(DeviceFiles.writesOffText(ssh.withReadonly(true)), ServerSubject.readonlyText)
        XCTAssertEqual(DeviceFiles.writesOffText(.device(id: deviceId, name: "w")), DeviceFiles.writesOffText)

        XCTAssertTrue(DeviceTerminal.canOpen(role: "admin", subject: ssh, online: true))
        XCTAssertTrue(DeviceTerminal.canOpen(role: "owner", subject: ssh, online: true))
        XCTAssertFalse(DeviceTerminal.canOpen(role: "operator", subject: ssh, online: true))
        XCTAssertFalse(DeviceTerminal.canOpen(role: "admin", subject: ssh, online: false))
        XCTAssertFalse(DeviceTerminal.canOpen(role: "admin", subject: ssh.withReadonly(true), online: true))

        // An SSH card: canPower is the gateway's "shared and not read-only".
        let shared = FleetItem(id: targetId, name: "db", online: true, status: .online, kind: .ssh, canPower: true)
        let readonly = FleetItem(id: targetId, name: "db", online: true, status: .online, kind: .ssh, canPower: false)
        let offline = FleetItem(id: targetId, name: "db", online: false, status: .offline, kind: .ssh, canPower: true)
        XCTAssertTrue(DeviceTerminal.shows(shared, role: "admin"))
        XCTAssertFalse(DeviceTerminal.shows(shared, role: "viewer"))
        XCTAssertFalse(DeviceTerminal.shows(readonly, role: "owner"))
        XCTAssertFalse(DeviceTerminal.shows(offline, role: "owner"))
        XCTAssertTrue(DeviceTerminal.shows(FleetItem(id: deviceId, name: "web", online: true), role: "viewer"),
                      "a device card keeps its button; the window says the role is not enough")
    }

    // MARK: paths

    func testSeparatorAndJoin() {
        XCTAssertEqual(DeviceFiles.separator("/home/u"), "/")
        XCTAssertEqual(DeviceFiles.separator("C:\\Users\\u"), "\\")
        XCTAssertEqual(DeviceFiles.separator("C:/Users"), "/")
        XCTAssertEqual(DeviceFiles.join("/home/u", "a"), "/home/u/a")
        XCTAssertEqual(DeviceFiles.join("/", "a"), "/a")
        XCTAssertEqual(DeviceFiles.join("C:\\Users", "a"), "C:\\Users\\a")
        XCTAssertEqual(DeviceFiles.join("C:\\", "a"), "C:\\a")
    }

    func testUpStopsAtTheRoot() {
        XCTAssertEqual(DeviceFiles.parent("/home/u/a/b", root: "/home/u"), "/home/u/a")
        XCTAssertEqual(DeviceFiles.parent("/home/u/a", root: "/home/u/"), "/home/u")
        XCTAssertNil(DeviceFiles.parent("/home/u", root: "/home/u"))
        XCTAssertNil(DeviceFiles.parent("/home/u/", root: "/home/u"))
        XCTAssertNil(DeviceFiles.parent("/etc", root: "/home/u"))
        XCTAssertNil(DeviceFiles.parent("/home/user2", root: "/home/u"), "a sibling with the same start is outside")
        XCTAssertEqual(DeviceFiles.parent("/a", root: "/"), "/")
        XCTAssertEqual(DeviceFiles.parent("C:\\Work\\x", root: "C:\\Work"), "C:\\Work")
        XCTAssertEqual(DeviceFiles.parent("C:\\x", root: "C:\\"), "C:\\")
        XCTAssertNil(DeviceFiles.parent("C:\\", root: "C:\\"))
    }

    func testCrumbsAndNames() {
        let crumbs = DeviceFiles.crumbs("/home/u/a/b", root: "/home/u")
        XCTAssertEqual(crumbs.map(\.name), ["/home/u", "a", "b"])
        XCTAssertEqual(crumbs.map(\.path), ["/home/u", "/home/u/a", "/home/u/a/b"])
        XCTAssertEqual(DeviceFiles.crumbs("C:\\Work\\x", root: "C:\\Work").map(\.path), ["C:\\Work", "C:\\Work\\x"])
        XCTAssertEqual(DeviceFiles.crumbs("/x", root: "/").map(\.path), ["/", "/x"])
        XCTAssertEqual(DeviceFiles.lastComponent("/home/u/a.txt"), "a.txt")
        XCTAssertEqual(DeviceFiles.lastComponent("C:\\Work\\"), "Work")
        XCTAssertEqual(DeviceFiles.root(of: "/home/u/a", roots: ["/home", "/home/u", "/srv"]), "/home/u")
        XCTAssertNil(DeviceFiles.root(of: "/etc", roots: ["/home"]))
        XCTAssertEqual(DeviceFiles.validName("  notes.txt "), "notes.txt")
        XCTAssertNil(DeviceFiles.validName("a/b"))
        XCTAssertNil(DeviceFiles.validName("a\\b"))
        XCTAssertNil(DeviceFiles.validName(".."))
        XCTAssertNil(DeviceFiles.validName("  "))
    }

    func testRolesAndTexts() {
        XCTAssertFalse(DeviceFiles.canEdit(role: "viewer"))
        XCTAssertTrue(DeviceFiles.canEdit(role: "operator"))
        XCTAssertFalse(DeviceFiles.canDelete(role: "operator"))
        XCTAssertTrue(DeviceFiles.canDelete(role: "admin"))
        XCTAssertTrue(DeviceFiles.canDelete(role: nil), "unknown: the server decides")
        XCTAssertFalse(DeviceTerminal.canUse(role: "operator"))
        XCTAssertTrue(DeviceTerminal.canUse(role: "owner"))
        let folder = DeviceFileEntry(name: "logs", path: "/srv/logs", kind: .directory)
        let file = DeviceFileEntry(name: "a.txt", path: "/srv/a.txt", kind: .file, size: 2048)
        XCTAssertEqual(DeviceFiles.deleteQuestion(folder), "logs klasörü ve içindekiler silinsin mi?")
        XCTAssertEqual(DeviceFiles.deleteQuestion(file), "a.txt silinsin mi?")
        XCTAssertEqual(DeviceFiles.sizeText(folder), "")
        XCTAssertEqual(DeviceTerminal.title(device: "web-01"), "Terminal — web-01")
    }

    // MARK: terminal routes and rules

    func testTerminalRoutes() async throws {
        var (c, fake) = client(200, #"{"sessionId":"11111111-2222-4333-8444-555555555555"}"#)
        let sid = try await c.startDeviceTerminal(token: "tok", deviceId: deviceId, cols: 3, rows: 1000)
        XCTAssertEqual(sid, sessionId)
        XCTAssertEqual(fake.calls[0].path, dev + "/terminal")
        XCTAssertEqual(fake.calls[0].body?["cols"] as? Int, 10, "clamped to the server's limits")
        XCTAssertEqual(fake.calls[0].body?["rows"] as? Int, 300)

        (c, fake) = client(200, #"{"text":"ignored","dataBase64":"aGk=","remainingBytes":5,"promptDetected":true}"#)
        let chunk = try await c.readDeviceTerminal(token: "tok", deviceId: deviceId, sessionId: sid)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, dev + "/terminal/" + sessionId)
        XCTAssertEqual(chunk.bytes, Array("hi".utf8))
        XCTAssertEqual(chunk.remainingBytes, 5)
        XCTAssertTrue(chunk.promptDetected)
        XCTAssertEqual(DeviceTerminalChunk.parse(["text": "ok"]).bytes, Array("ok".utf8))

        try await c.sendDeviceTerminalInput(token: "tok", deviceId: deviceId, sessionId: sid, bytes: Array("ls\n".utf8))
        try await c.resizeDeviceTerminal(token: "tok", deviceId: deviceId, sessionId: sid, cols: 120, rows: 40)
        try await c.stopDeviceTerminal(token: "tok", deviceId: deviceId, sessionId: sid)
        XCTAssertEqual(fake.calls[1].path, dev + "/terminal/" + sessionId + "/input")
        XCTAssertEqual(fake.calls[1].body?["dataBase64"] as? String, Data("ls\n".utf8).base64EncodedString())
        XCTAssertEqual(fake.calls[2].path, dev + "/terminal/" + sessionId + "/resize")
        XCTAssertEqual(fake.calls[2].body?["cols"] as? Int, 120)
        XCTAssertEqual(fake.calls[3].method, "DELETE")
        XCTAssertEqual(fake.calls[3].path, dev + "/terminal/" + sessionId)
    }

    func testSessionGoneIsTold() {
        let gone = GatewayError(.http, 422, "terminal session not found", "x")
        XCTAssertTrue(DeviceWorkspace.isSessionGone(gone))
        XCTAssertTrue(DeviceWorkspace.isSessionGone(GatewayError(.http, 422, "shell exited", "x")))
        XCTAssertFalse(DeviceWorkspace.isSessionGone(GatewayError(.http, 404, "device_not_found", "x")))
        XCTAssertFalse(DeviceWorkspace.isSessionGone(GatewayError(.network, 0, "network", "x")))
        XCTAssertTrue(DeviceWorkspace.isFinal(GatewayError(.http, 409, "device_offline", "x")))
        XCTAssertFalse(DeviceWorkspace.isFinal(GatewayError(.network, 0, "timeout", "x")))
    }

    func testPollClock() {
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        var clock = DeviceTerminalPollClock(now: t0)
        XCTAssertEqual(clock.delay(gotOutput: false, remainingBytes: 0, now: t0.addingTimeInterval(1)), 0.4)
        XCTAssertEqual(clock.delay(gotOutput: true, remainingBytes: 100, now: t0.addingTimeInterval(2)), 0, "more waiting: read again at once")
        XCTAssertEqual(clock.delay(gotOutput: false, remainingBytes: 0, now: t0.addingTimeInterval(11)), 0.4)
        XCTAssertEqual(clock.delay(gotOutput: false, remainingBytes: 0, now: t0.addingTimeInterval(12.5)), 1.5, "10 s without output: slower")
        clock.activity(t0.addingTimeInterval(13))
        XCTAssertEqual(clock.delay(gotOutput: false, remainingBytes: 0, now: t0.addingTimeInterval(13.1)), 0.4, "typing speeds it up again")
    }

    func testInputQueueKeepsOrderAndChunks() {
        var q = DeviceTerminalInputQueue()
        XCTAssertNil(q.take())
        q.append(Array("ab".utf8))
        q.append(Array("c".utf8))
        XCTAssertEqual(q.take(), Array("abc".utf8), "typed together: one request")
        q.append([UInt8](repeating: 0x61, count: DeviceTerminal.maxInputBytes + 10))
        XCTAssertEqual(q.take()?.count, DeviceTerminal.maxInputBytes)
        XCTAssertEqual(q.take()?.count, 10)
        XCTAssertTrue(q.isEmpty)
        XCTAssertLessThanOrEqual(Data(count: DeviceTerminal.maxInputBytes).base64EncodedString().count, 64 * 1024)
    }

    // MARK: phone terminal text

    func testTextFilterAnswersCursorPositionQuery() {
        var t = DeviceTerminalText()
        t.feed("\u{1b}[6n")
        t.feed("\u{1b}[?6n\u{1b}[5n")
        XCTAssertEqual(t.takeReplies(), ["\u{1b}[1;1R"])
        XCTAssertEqual(t.takeReplies(), [])
        XCTAssertEqual(t.text, "")
    }

    func testTextFilterDropsEscapesAndHandlesLines() {
        var t = DeviceTerminalText()
        t.feed("\u{1b}]0;user@host: ~\u{07}\u{1b}[01;32muser@host\u{1b}[00m:~$ ls\r\n")
        t.feed("a.txt  b.txt\r\n\u{1b}[?2004h$ ")
        XCTAssertEqual(t.lines, ["user@host:~$ ls", "a.txt  b.txt"])
        XCTAssertEqual(t.currentLine, "$ ")
        XCTAssertEqual(t.text, "user@host:~$ ls\na.txt  b.txt\n$ ")
    }

    func testCarriageReturnOverwritesAndBackspaceSteps() {
        var t = DeviceTerminalText()
        t.feed("10%\r50%\r100%\n")
        XCTAssertEqual(t.lines, ["100%"])
        t.feed("abc\u{08}\u{08}X\n")
        XCTAssertEqual(t.lines.last, "aXc")
        t.feed("long line\rshort\u{1b}[K\n")
        XCTAssertEqual(t.lines.last, "short", "ESC [ K clears the rest")
        t.feed("ab\u{08} \u{08}\n")
        XCTAssertEqual(t.lines.last, "a ", "rubout")
        t.feed("a\tb\n")
        XCTAssertEqual(t.lines.last, "a       b")
    }

    func testOscWithStringTerminatorAndSplitSequences() {
        var t = DeviceTerminalText()
        t.feed("\u{1b}]2;title\u{1b}\\ok")
        XCTAssertEqual(t.currentLine, "ok")
        t.feed([0x1b])
        t.feed(Array("[31".utf8))
        t.feed(Array("mred\u{1b}(B!".utf8))
        XCTAssertEqual(t.currentLine, "okred!")
        // A UTF-8 character cut between two reads.
        let bytes = Array("ç".utf8)
        t.feed([bytes[0]])
        t.feed([bytes[1]])
        XCTAssertEqual(t.currentLine, "okred!ç")
        t.feed("\u{1b}[2J")
        XCTAssertEqual(t.text, "", "clear empties the screen")
    }

    func testKeepsTheLastLines() {
        var t = DeviceTerminalText(maxLines: 3)
        t.feed("1\n2\n3\n4\n5")
        XCTAssertEqual(t.lines, ["3", "4"])
        XCTAssertEqual(t.text, "3\n4\n5")
    }
}
