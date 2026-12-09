import Foundation
import XCTest
@testable import CenterCore

/// Local AI operation log: folder names, file paths, line JSON, retention and the cursor.
final class AiOperationLogTests: XCTestCase {
    private let utc = TimeZone(identifier: "UTC")!
    private let istanbul = TimeZone(identifier: "Europe/Istanbul")!

    private func item(_ id: String, device: String? = "d0c5a1b2-0000-4000-8000-000000000001", name: String? = "web-1",
                      at: String = "2026-12-09T10:00:00.000Z", detail: String = "uptime") -> AuditFeedItem {
        AuditFeedItem(id: id, actor: "ayse@example.com", deviceId: device, deviceName: name, tool: "process_exec",
                      risk: "low", outcome: "approved", detail: detail, via: nil, createdAt: at)
    }

    private func tempDir() -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wc-ailog-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func testSanitize() {
        XCTAssertEqual(AiOperationLog.sanitize("web/1:prod*?\"<>|\\x"), "web-1-prod-------x")
        XCTAssertEqual(AiOperationLog.sanitize("  ..db.. "), "db")
        XCTAssertEqual(AiOperationLog.sanitize("a\u{0}b\nc\td"), "a-b-c-d")
        XCTAssertEqual(AiOperationLog.sanitize(" . "), "Cihaz")
        XCTAssertEqual(AiOperationLog.sanitize(""), "Cihaz")
        XCTAssertEqual(AiOperationLog.sanitize(String(repeating: "x", count: 200)).count, 80)
        XCTAssertEqual(AiOperationLog.sanitize("Ayşe'nin MacBook'u"), "Ayşe'nin MacBook'u")
    }

    func testDeviceFolder() {
        XCTAssertEqual(AiOperationLog.deviceFolder(item("1", name: "web:1")), "web-1")
        XCTAssertEqual(AiOperationLog.deviceFolder(item("1", device: nil, name: nil)), "Hesap")
        XCTAssertEqual(AiOperationLog.deviceFolder(item("1", device: "abcdef12-3456-7890-abcd-ef1234567890", name: nil)),
                       AiOperationLog.deletedDevicePrefix + "abcdef12")
        XCTAssertEqual(AiOperationLog.deletedDevicePrefix, "Silinmi\u{015F} cihaz ")
    }

    func testPathUsesTheLocalDay() {
        let late = item("7", at: "2026-12-09T22:30:00.000Z")
        XCTAssertEqual(AiOperationLog.relativePath(late, timeZone: utc), "web-1/2026-12-09 ai-operations.jsonl")
        // 22:30 UTC is already the next day in Istanbul (UTC+3).
        XCTAssertEqual(AiOperationLog.relativePath(late, timeZone: istanbul), "web-1/2026-12-10 ai-operations.jsonl")
        XCTAssertEqual(AiOperationLog.relativePath(item("8", at: "2026-01-02T03:04:05Z"), timeZone: utc), "web-1/2026-01-02 ai-operations.jsonl")
    }

    func testLineJSON() throws {
        let row = AuditFeedItem(id: "42", actor: "a@b.c", deviceId: nil, deviceName: nil, tool: "fs_write", risk: "high",
                                outcome: "denied", detail: "path=\"/etc/x\"\nnext\\line", via: "oauth:1:claude:p",
                                createdAt: "2026-12-09T10:00:00.000Z")
        let line = AiOperationLog.line(row)
        XCTAssertTrue(line.hasSuffix("}\n"))
        XCTAssertEqual(line.filter { $0 == "\n" }.count, 1)
        XCTAssertTrue(line.hasPrefix(#"{"time":"2026-12-09T10:00:00.000Z","id":"42","device":null,"deviceId":null,"tool":"fs_write","risk":"high","outcome":"denied","actor":"a@b.c","via":"oauth:1:claude:p","detail":"#))
        let parsed = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
        XCTAssertEqual(parsed?["detail"] as? String, "path=\"/etc/x\"\nnext\\line")
        XCTAssertEqual(parsed?["id"] as? String, "42")
        XCTAssertTrue(parsed?["device"] is NSNull)
        XCTAssertEqual(AiOperationLog.quote("a\u{1}é"), "\"a\\u0001é\"")
    }

    func testDecodesTheFeed() async throws {
        let fake = FakeTransport { _ in
            (200, #"{"items":[{"id":"5","actor":"x","device_id":null,"device_name":null,"tool":"t","risk":"low","outcome":"ok","detail":"d","via":null,"created_at":"2026-12-09T10:00:00.000Z"}],"more":true,"retentionDays":90,"organizationId":"org-1"}"#)
        }
        let page = try await GatewayClient(baseURL: "https://example.com", transport: fake).auditFeed(token: "tok", after: 4)
        XCTAssertEqual(fake.calls.first?.path, "/api/audit/feed?after=4&limit=1000")
        XCTAssertEqual(fake.calls.first?.auth, "Bearer tok")
        XCTAssertEqual(page.items.map(\.number), [5])
        XCTAssertNil(page.items[0].deviceId)
        XCTAssertTrue(page.more)
        XCTAssertEqual(page.retentionDays, 90)
        XCTAssertEqual(page.organizationId, "org-1")
    }

    func testOlderServerWithoutOrganization() async throws {
        let fake = FakeTransport { _ in (200, #"{"items":[],"more":false,"retentionDays":90}"#) }
        let page = try await GatewayClient(baseURL: "https://example.com", transport: fake).auditFeed(token: "tok", after: 0)
        XCTAssertNil(page.organizationId)
        XCTAssertEqual(page.items, [])
        XCTAssertNil(AiOperationLog.organizationSwitch(used: nil, page: page))
        XCTAssertNil(AiOperationLog.organizationSwitch(used: "org-1", page: page))
    }

    func testOrganizationSwitch() {
        let page = AuditFeedPage(items: [item("1")], more: false, retentionDays: 90, organizationId: "org-2")
        XCTAssertEqual(AiOperationLog.organizationSwitch(used: nil, page: page), "org-2")
        XCTAssertEqual(AiOperationLog.organizationSwitch(used: "org-1", page: page), "org-2")
        XCTAssertNil(AiOperationLog.organizationSwitch(used: "org-2", page: page))
    }

    func testForbiddenIs403() async {
        let fake = FakeTransport { _ in (403, #"{"error":"forbidden"}"#) }
        do {
            _ = try await GatewayClient(baseURL: "https://example.com", transport: fake).auditFeed(token: "tok", after: 0)
            XCTFail("expected 403")
        } catch let error as GatewayError {
            XCTAssertEqual(error.status, 403)
        } catch {
            XCTFail("\(error)")
        }
    }

    func testRetentionDeletesOnlyOldLogFiles() {
        let now = GatewayDates.parse("2026-12-09T12:00:00Z")!
        let names = ["2026-09-09 ai-operations.jsonl", "2026-09-10 ai-operations.jsonl", "2026-12-09 ai-operations.jsonl",
                     "2020-01-01 ai-operations.jsonl.bak", "notes.txt", "2020-01-01 other.jsonl", "2020-13-01 ai-operations.jsonl",
                     "x2020-01-01 ai-operations.jsonl"]
        XCTAssertEqual(AiOperationLog.expired(names, days: 90, now: now, timeZone: utc), ["2026-09-09 ai-operations.jsonl"])
        XCTAssertEqual(AiOperationLog.expired(names, days: 0, now: now, timeZone: utc), [])
        XCTAssertEqual(AiOperationLog.expired(names, days: 365, now: now, timeZone: utc), [])
    }

    func testPurgeTouchesOnlyLogFilesInDeviceFolders() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let fm = FileManager.default
        let device = dir.appendingPathComponent("web-1", isDirectory: true)
        try fm.createDirectory(at: device, withIntermediateDirectories: true)
        for name in ["2020-01-01 ai-operations.jsonl", "2026-12-09 ai-operations.jsonl", "readme.txt"] {
            fm.createFile(atPath: device.appendingPathComponent(name).path, contents: Data())
        }
        fm.createFile(atPath: dir.appendingPathComponent("2020-01-01 ai-operations.jsonl").path, contents: Data())
        let now = GatewayDates.parse("2026-12-09T12:00:00Z")!
        XCTAssertEqual(AiOperationLog.purge(folder: dir, days: 30, now: now, timeZone: utc), 1)
        XCTAssertEqual(Set(try fm.contentsOfDirectory(atPath: device.path)), ["2026-12-09 ai-operations.jsonl", "readme.txt"])
        XCTAssertTrue(fm.fileExists(atPath: dir.appendingPathComponent("2020-01-01 ai-operations.jsonl").path))
        XCTAssertEqual(AiOperationLog.purge(folder: dir, days: 0, now: now, timeZone: utc), 0)
    }

    func testWriteAppendsAndReturnsTheCursor() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let items = [item("10"), item("11", device: nil, name: nil), item("12")]
        let first = AiOperationLog.write(items, to: dir, timeZone: utc)
        XCTAssertEqual(first, AiOperationLog.WriteResult(cursor: 12, written: 3, error: nil))
        _ = AiOperationLog.write([item("13")], to: dir, timeZone: utc)
        let web = try String(contentsOf: dir.appendingPathComponent("web-1/2026-12-09 ai-operations.jsonl"), encoding: .utf8)
        XCTAssertEqual(web.split(separator: "\n").count, 3)
        XCTAssertTrue(web.hasPrefix(#"{"time":"#))
        XCTAssertFalse(web.hasPrefix("\u{FEFF}"))
        let account = try String(contentsOf: dir.appendingPathComponent("Hesap/2026-12-09 ai-operations.jsonl"), encoding: .utf8)
        XCTAssertTrue(account.contains(#""id":"11""#))
    }

    func testMissingFolderKeepsTheCursor() {
        let gone = FileManager.default.temporaryDirectory.appendingPathComponent("wc-ailog-missing-\(UUID().uuidString)")
        let result = AiOperationLog.write([item("1")], to: gone, timeZone: utc)
        XCTAssertNil(result.cursor)
        XCTAssertEqual(result.written, 0)
        XCTAssertEqual(result.error, .folderMissing(gone.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: gone.path))
    }

    func testPartialFailureAdvancesOnlyPastWrittenLines() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        // A file where the "db" device folder should go: that run fails.
        FileManager.default.createFile(atPath: dir.appendingPathComponent("db").path, contents: Data())
        let items = [item("20"), item("21"), item("22", name: "db"), item("23")]
        let runs = AiOperationLog.runs(items, timeZone: utc)
        XCTAssertEqual(runs.map(\.path), ["web-1/2026-12-09 ai-operations.jsonl", "db/2026-12-09 ai-operations.jsonl",
                                          "web-1/2026-12-09 ai-operations.jsonl"])
        XCTAssertNil(AiOperationLog.cursor(after: runs, appendedRuns: 0))
        XCTAssertEqual(AiOperationLog.cursor(after: runs, appendedRuns: 1), 21)
        XCTAssertEqual(AiOperationLog.cursor(after: runs, appendedRuns: 3), 23)
        let result = AiOperationLog.write(items, to: dir, timeZone: utc)
        XCTAssertEqual(result.cursor, 21)
        XCTAssertEqual(result.written, 2)
        XCTAssertNotNil(result.error)
        // Item 23 is not written: the retry starts after 21 and keeps the order.
        let web = try String(contentsOf: dir.appendingPathComponent("web-1/2026-12-09 ai-operations.jsonl"), encoding: .utf8)
        XCTAssertFalse(web.contains(#""id":"23""#))
    }

    func testCursorStore() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = AiLogCursorStore(directory: dir)
        let key = AiOperationLog.cursorKey(server: "https://WeCommander.app/", organizationId: "org-1", centerId: "c1")
        XCTAssertEqual(key, "https://wecommander.app|org:org-1")
        // Signing in again gives a new center id but the same workspace: same cursor.
        XCTAssertEqual(AiOperationLog.cursorKey(server: "https://wecommander.app", organizationId: "org-1", centerId: "c2"), key)
        XCTAssertEqual(AiOperationLog.cursorKey(server: "https://wecommander.app", organizationId: nil, centerId: "c1"),
                       "https://wecommander.app|center:c1")
        XCTAssertEqual(store.load(key), 0)
        XCTAssertNil(store.organization(server: "https://wecommander.app"))
        try store.save(99, for: key)
        try store.save(5, for: "other|org:x")
        try store.saveOrganization("org-1", server: "https://WeCommander.app/")
        let again = AiLogCursorStore(directory: dir)
        XCTAssertEqual(again.load(key), 99)
        XCTAssertEqual(again.load("other|org:x"), 5)
        XCTAssertEqual(again.organization(server: "https://wecommander.app"), "org-1")
        XCTAssertNil(again.organization(server: "https://example.com"))
    }

    func testSettingsDefaults() throws {
        let s = try JSONDecoder().decode(CenterSettings.self, from: Data("{}".utf8))
        XCTAssertFalse(s.aiLogEnabled)
        XCTAssertNil(s.aiLogFolder)
        XCTAssertEqual(s.aiLogRetentionDays, 90)
        var t = CenterSettings()
        t.aiLogEnabled = true
        t.aiLogFolder = "/tmp/x"
        t.aiLogRetentionDays = 0
        let back = try JSONDecoder().decode(CenterSettings.self, from: try JSONEncoder().encode(t))
        XCTAssertEqual(back, t)
    }
}
