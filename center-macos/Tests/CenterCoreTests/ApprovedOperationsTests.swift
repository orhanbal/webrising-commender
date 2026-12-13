import Foundation
import XCTest
@testable import CenterCore

/// Onaylar → "İşlemler" (P6a): parsing GET /api/operations and /api/operations/:id,
/// the state → badge colour / text / warning mapping, the chips, the badge count,
/// the paths and the result text.
final class ApprovedOperationsTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private let sshId = "ssh-0123456789abcdef01234567"

    private func json(_ text: String) throws -> Any {
        try JSONSerialization.jsonObject(with: Data(text.utf8))
    }

    private var list: String {
        """
        {"items":[
          {"id":"0193b0a0-0000-7000-8000-000000000001","deviceId":"\(deviceId)","deviceName":"venture","targetKind":"agent",
           "actionKind":"process_kill","summary":"process_kill: pid 42","state":"SUCCEEDED","error":null,"requestedBy":"ali@example.com",
           "createdAt":"2026-12-12T10:00:00.000Z","updatedAt":"2026-12-12T10:00:02.000Z","finishedAt":"2026-12-12T10:00:02.000Z"},
          {"id":"0193b0a0-0000-7000-8000-000000000003","deviceId":"\(sshId)","deviceName":"db-1","targetKind":"ssh",
           "actionKind":"service_action","summary":"service_action: restart nginx","state":"UNKNOWN","error":"timeout",
           "requestedBy":"mcp","createdAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:01:00.000Z","finishedAt":null},
          {"id":"0193b0a0-0000-7000-8000-000000000002","deviceId":"\(deviceId)","deviceName":null,
           "actionKind":"terminal_input","summary":"terminal_input: session s1, input 12 bytes","state":"RUNNING",
           "requestedBy":"ali@example.com","createdAt":"2026-12-12T10:30:00.000Z","updatedAt":"2026-12-12T10:30:01.000Z","finishedAt":null},
          {"deviceId":"\(deviceId)","state":"FAILED"},
          "not an object"
        ],"observedAt":"2026-12-12T11:05:00.000Z"}
        """
    }

    func testParsesTheListNewestFirst() throws {
        let items = ApprovedOperations.parseList(try json(list))
        // The item without an id and the string are left out.
        XCTAssertEqual(items.map(\.state), ["UNKNOWN", "RUNNING", "SUCCEEDED"])
        let unknown = items[0]
        XCTAssertEqual(unknown.deviceId, sshId)
        XCTAssertEqual(unknown.deviceName, "db-1")
        XCTAssertTrue(unknown.isSsh)
        XCTAssertEqual(unknown.actionKind, "service_action")
        XCTAssertEqual(unknown.error, "timeout")
        XCTAssertEqual(unknown.requestedBy, "mcp")
        XCTAssertNil(unknown.finishedAt)
        XCTAssertNotNil(unknown.createdAt)
        XCTAssertNil(unknown.message)
        XCTAssertNil(unknown.resultText)
        let running = items[1]
        XCTAssertNil(running.deviceName)
        XCTAssertEqual(running.targetKind, "agent")
        XCTAssertFalse(running.isSsh)
        let done = items[2]
        XCTAssertEqual(done.summary, "process_kill: pid 42")
        XCTAssertNotNil(done.finishedAt)
        XCTAssertEqual(done.lastChange, done.finishedAt)
    }

    func testOddRepliesGiveAnEmptyList() throws {
        XCTAssertEqual(ApprovedOperations.parseList(nil), [])
        XCTAssertEqual(ApprovedOperations.parseList(try json("{\"items\":{}}")), [])
        XCTAssertEqual(ApprovedOperations.parseList(try json("[]")), [])
        // A lower-case or missing state is read safely.
        let items = ApprovedOperations.parseList(try json("{\"items\":[{\"id\":\"a\",\"state\":\"succeeded\"},{\"id\":\"b\"}]}"))
        XCTAssertEqual(Set(items.map(\.state)), ["SUCCEEDED", "UNKNOWN"])
    }

    func testParsesTheDetailWithMessageAndResult() throws {
        let detail = """
        {"item":{"id":"0193b0a0-0000-7000-8000-000000000001","deviceId":"\(deviceId)","deviceName":"venture","targetKind":"agent",
          "actionKind":"process_exec","summary":"process_exec: command, 12 characters","state":"SUCCEEDED","error":null,
          "requestedBy":"ali","createdAt":"2026-12-12T10:00:00Z","updatedAt":"2026-12-12T10:00:02Z","finishedAt":"2026-12-12T10:00:02Z",
          "result":{"exitCode":0,"stdout":"ok"},"message":"The operation succeeded."}}
        """
        let op = try XCTUnwrap(ApprovedOperations.parseDetail(try json(detail)))
        XCTAssertEqual(op.message, "The operation succeeded.")
        let result = try XCTUnwrap(op.resultText)
        XCTAssertTrue(result.contains("\"exitCode\" : 0"))
        XCTAssertTrue(result.contains("\"stdout\" : \"ok\""))
        // A viewer gets no result; null is no result either.
        let viewer = try XCTUnwrap(ApprovedOperations.parseDetail(try json("{\"item\":{\"id\":\"x\",\"state\":\"FAILED\",\"result\":null}}")))
        XCTAssertNil(viewer.resultText)
        XCTAssertNil(ApprovedOperations.parseDetail(try json("{\"error\":\"operation_not_found\"}")))
    }

    func testResultTextIsBounded() {
        XCTAssertNil(ApprovedOperations.resultText(nil))
        XCTAssertNil(ApprovedOperations.resultText(NSNull()))
        XCTAssertEqual(ApprovedOperations.resultText("plain"), "plain")
        XCTAssertEqual(ApprovedOperations.resultText(NSNumber(value: true)), "true")
        XCTAssertEqual(ApprovedOperations.resultText(NSNumber(value: 3)), "3")
        let long = ApprovedOperations.resultText(["text": String(repeating: "a", count: 40_000)])!
        XCTAssertTrue(long.count < ApprovedOperations.maxResultCharacters + 40)
        XCTAssertTrue(long.hasSuffix("… (kısaltıldı)"))
    }

    func testStateMapping() {
        XCTAssertEqual(ApprovedOperations.tone("SUCCEEDED"), .success)
        XCTAssertEqual(ApprovedOperations.tone("FAILED"), .failure)
        XCTAssertEqual(ApprovedOperations.tone("UNKNOWN"), .warning)
        XCTAssertEqual(ApprovedOperations.tone("INTERRUPTED"), .warning)
        XCTAssertEqual(ApprovedOperations.tone("NOT_EXECUTED_PROVEN"), .neutral)
        XCTAssertEqual(ApprovedOperations.tone("DENIED"), .neutral)
        for s in ["APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING"] {
            XCTAssertEqual(ApprovedOperations.tone(s), .progress, s)
        }
        XCTAssertEqual(ApprovedOperations.tone("SOMETHING_NEW"), .neutral)
        XCTAssertEqual(ApprovedOperations.stateText("UNKNOWN"), "Belirsiz")
        XCTAssertEqual(ApprovedOperations.stateText("NOT_EXECUTED_PROVEN"), "Çalışmadı")
        XCTAssertEqual(ApprovedOperations.stateText("SOMETHING_NEW"), "SOMETHING_NEW")
        XCTAssertEqual(ApprovedOperations.warning("UNKNOWN"),
                       "Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.")
        XCTAssertEqual(ApprovedOperations.warning("INTERRUPTED"),
                       "Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister.")
        XCTAssertEqual(ApprovedOperations.warning("NOT_EXECUTED_PROVEN"), "Çalışmadı; onay iade edildi.")
        XCTAssertNil(ApprovedOperations.warning("SUCCEEDED"))
        XCTAssertNil(ApprovedOperations.warning("RUNNING"))
    }

    func testEveryStateTextIsTranslated() {
        for language in ["en", "de", "es", "fr", "pt-BR"] {
            L.use(language)
            for s in ["APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING", "SUCCEEDED", "FAILED", "INTERRUPTED", "UNKNOWN",
                      "NOT_EXECUTED_PROVEN", "DENIED"] {
                L.use("tr")
                let source = ApprovedOperations.stateText(s)
                L.use(language)
                XCTAssertNotEqual(ApprovedOperations.stateText(s), source, "\(language) \(s)")
            }
            XCTAssertNotEqual(ApprovedOperations.warning("UNKNOWN"),
                              "Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.", language)
            XCTAssertNotEqual(OperationFilter.attention.title, "Dikkat gerektiren", language)
        }
        L.use("tr")
    }

    func testFiltersAndBadge() throws {
        let items = ApprovedOperations.parseList(try json(list))
        XCTAssertEqual(ApprovedOperations.filter(items, .all).count, 3)
        XCTAssertEqual(ApprovedOperations.filter(items, .attention).map(\.state), ["UNKNOWN"])
        XCTAssertEqual(ApprovedOperations.filter(items, .running).map(\.state), ["RUNNING"])
        XCTAssertEqual(ApprovedOperations.filter(items, .finished).map(\.state), ["SUCCEEDED"])
        let interrupted = ApprovedOperation(id: "i", state: "INTERRUPTED",
                                            updatedAt: GatewayDates.parse("2026-12-10T00:00:00Z"),
                                            finishedAt: GatewayDates.parse("2026-12-10T00:00:00Z"))
        XCTAssertTrue(OperationFilter.attention.matches(interrupted))
        XCTAssertTrue(OperationFilter.finished.matches(interrupted))
        let now = GatewayDates.parse("2026-12-12T12:00:00Z")!
        // UNKNOWN from an hour ago counts; the INTERRUPTED one from two days ago does not.
        XCTAssertEqual(ApprovedOperations.attentionCount(items + [interrupted], now: now), 1)
        XCTAssertEqual(ApprovedOperations.attentionCount(items + [interrupted],
                                                         now: GatewayDates.parse("2026-12-10T06:00:00Z")!), 2)
        // Without any time it counts.
        XCTAssertEqual(ApprovedOperations.attentionCount([ApprovedOperation(id: "x", state: "UNKNOWN")], now: now), 1)
    }

    func testPaths() {
        XCTAssertEqual(ApprovedOperations.listPath(), "/api/operations?limit=200")
        XCTAssertEqual(ApprovedOperations.listPath(deviceId: deviceId.uppercased(), limit: 50),
                       "/api/operations?deviceId=\(deviceId)&limit=50")
        XCTAssertEqual(ApprovedOperations.listPath(deviceId: sshId), "/api/operations?deviceId=\(sshId)&limit=200")
        XCTAssertEqual(ApprovedOperations.listPath(state: "UNKNOWN", limit: 999), "/api/operations?state=UNKNOWN&limit=200")
        XCTAssertNil(ApprovedOperations.listPath(deviceId: "../x"))
        XCTAssertNil(ApprovedOperations.listPath(deviceId: "ssh-xyz"))
        XCTAssertNil(ApprovedOperations.listPath(state: "drop table"))
        XCTAssertEqual(ApprovedOperations.detailPath(id: "0193B0A0-0000-7000-8000-000000000001"),
                       "/api/operations/0193b0a0-0000-7000-8000-000000000001")
        XCTAssertNil(ApprovedOperations.detailPath(id: "1;2"))
    }

    func testTexts() {
        let op = ApprovedOperation(id: "x", deviceId: sshId, deviceName: "db-1", targetKind: "ssh", actionKind: "process_kill")
        XCTAssertEqual(ApprovedOperations.targetText(op), "db-1 (SSH)")
        XCTAssertEqual(ApprovedOperations.actionText(op), "İşlemi sonlandır")
        let gone = ApprovedOperation(id: "y", deviceId: deviceId, actionKind: "custom_thing")
        XCTAssertEqual(ApprovedOperations.targetText(gone), String(deviceId.prefix(12)))
        XCTAssertEqual(ApprovedOperations.actionText(gone), "custom_thing")
        XCTAssertEqual(ApprovedOperations.errorText(GatewayError(.http, 404, "operation_not_found", "x")), "İşlem bulunamadı.")
        XCTAssertEqual(ApprovedOperations.errorText(GatewayError(.http, 404, "not_found", "x")),
                       "Bu sunucu işlem listesini henüz desteklemiyor.")
        XCTAssertEqual(ApprovedOperations.errorText(GatewayError(.network, 0, "network", "offline")), "offline")
    }

    func testGatewayCalls() async throws {
        let fake = FakeTransport { request in
            if request.url!.path.hasSuffix("/operations") { return (200, self.list) }
            return (404, "{\"error\":\"operation_not_found\"}")
        }
        let client = GatewayClient(baseURL: "https://example.com", transport: fake)
        let items = try await client.approvedOperations(token: "t", deviceId: deviceId)
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(fake.calls.last?.path, "/api/operations?deviceId=\(deviceId)&limit=200")
        XCTAssertEqual(fake.calls.last?.auth, "Bearer t")
        do {
            _ = try await client.approvedOperation(token: "t", id: "0193b0a0-0000-7000-8000-000000000001")
            XCTFail("expected a 404")
        } catch {
            XCTAssertEqual(ApprovedOperations.errorText(error), "İşlem bulunamadı.")
        }
        XCTAssertEqual(fake.calls.last?.path, "/api/operations/0193b0a0-0000-7000-8000-000000000001")
    }
}
