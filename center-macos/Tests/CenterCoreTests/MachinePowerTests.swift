import Foundation
import XCTest
@testable import CenterCore

/// Yeniden başlat / Kapat (shared with the iPhone app): who sees it, the typed
/// name, the delay, the request body, the card's line and the refusals.
final class MachinePowerTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"

    private func item(canPower: Bool = true, status: FleetStatus = .online, kind: FleetItemKind = .agent,
                      op: PowerOperation? = nil) -> FleetItem {
        FleetItem(id: deviceId, name: "web-1", online: status != .offline, status: status, kind: kind,
                  canPower: canPower, powerOperation: op)
    }

    func testTheTypedNameMustMatchExactly() {
        XCTAssertTrue(MachinePower.confirmMatches("web-1", "web-1"))
        XCTAssertTrue(MachinePower.confirmMatches("  web-1 ", "web-1"))
        XCTAssertFalse(MachinePower.confirmMatches("Web-1", "web-1"))
        XCTAssertFalse(MachinePower.confirmMatches("web-", "web-1"))
        XCTAssertFalse(MachinePower.confirmMatches("", ""))
        XCTAssertFalse(MachinePower.confirmMatches(nil, "web-1"))
    }

    func testTheDelayIsAWholeNumberUpTo300() {
        XCTAssertEqual(MachinePower.parseDelay(""), 5)
        XCTAssertEqual(MachinePower.parseDelay("0"), 0)
        XCTAssertEqual(MachinePower.parseDelay(" 300 "), 300)
        XCTAssertNil(MachinePower.parseDelay("301"))
        XCTAssertNil(MachinePower.parseDelay("-1"))
        XCTAssertNil(MachinePower.parseDelay("2.5"))
        XCTAssertNil(MachinePower.parseDelay("abc"))
    }

    func testOnlyAdminsSeeItForMachinesThatCan() {
        XCTAssertTrue(MachinePower.shows(item(), role: "admin"))
        XCTAssertTrue(MachinePower.shows(item(), role: "owner"))
        XCTAssertFalse(MachinePower.shows(item(), role: "viewer"))
        XCTAssertFalse(MachinePower.shows(item(), role: "operator"))
        XCTAssertFalse(MachinePower.shows(item(canPower: false, kind: .ssh), role: "admin"), "SSH shared read-only")
        XCTAssertTrue(MachinePower.shows(item(kind: .ssh), role: "admin"))
        XCTAssertFalse(MachinePower.shows(item(status: .offline), role: "admin"))
        XCTAssertFalse(MachinePower.shows(item(op: PowerOperation(action: "restart", state: "went_down")), role: "admin"))
        XCTAssertTrue(MachinePower.shows(item(op: PowerOperation(action: "restart", state: "back")), role: "admin"))
    }

    func testTheCardSaysWhereTheOperationIs() {
        let utc = TimeZone(identifier: "UTC")!
        XCTAssertEqual(MachinePower.stateText(nil), "")
        XCTAssertEqual(MachinePower.stateText(PowerOperation(action: "restart", state: "scheduled")), "Yeniden başlatılıyor…")
        XCTAssertEqual(MachinePower.stateText(PowerOperation(action: "restart", state: "back", bootTime: "2026-12-12T12:03:10.000Z"),
                                              timeZone: utc), "Geri geldi (açılış 12:03)")
        XCTAssertEqual(MachinePower.stateText(PowerOperation(action: "restart", state: "back"), timeZone: utc), "Geri geldi")
        let late = PowerOperation(action: "restart", state: "timed_out")
        XCTAssertEqual(MachinePower.stateText(late), "15 dk içinde dönmedi")
        XCTAssertTrue(MachinePower.isCritical(late))
        XCTAssertEqual(MachinePower.stateText(PowerOperation(action: "shutdown", state: "went_down")), "Kapatıldı")
        XCTAssertFalse(MachinePower.isCritical(PowerOperation(action: "shutdown", state: "went_down")))
        XCTAssertEqual(MachinePower.stateText(PowerOperation(action: "shutdown", state: "failed")), "Kapanmadı")
        L.use("en")
        XCTAssertEqual(MachinePower.stateText(late), "Not back within 15 min")
        XCTAssertEqual(MachinePower.menuText(.shutdown), "Shut down…")
    }

    func testTheFleetItemCarriesTheOperation() throws {
        let json = """
        {"id":"\(deviceId)","name":"web-1","online":true,"canPower":true,
         "powerOperation":{"id":"op","action":"restart","state":"timed_out","delaySeconds":5}}
        """
        let decoded = try JSONDecoder().decode(FleetItem.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.canPower)
        XCTAssertEqual(decoded.powerOperation?.state, "timed_out")
        let old = try JSONDecoder().decode(FleetItem.self, from: Data("{\"id\":\"x\",\"name\":\"a\",\"online\":true}".utf8))
        XCTAssertFalse(old.canPower)
        XCTAssertNil(old.powerOperation)
    }

    func testPostsTheTypedNameAndDelay() async throws {
        let fake = FakeTransport { _ in
            (200, "{\"ok\":true,\"operation\":{\"id\":\"op\",\"action\":\"shutdown\",\"state\":\"scheduled\",\"delaySeconds\":30}}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let op = try await client.power(token: "tok", subject: .device(id: deviceId, name: "web-1"), action: .shutdown,
                                        confirmName: " web-1 ", delaySeconds: 30)
        XCTAssertEqual(op?.state, "scheduled")
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, "/api/devices/\(deviceId)/power")
        XCTAssertEqual(fake.calls[0].body?["action"] as? String, "shutdown")
        XCTAssertEqual(fake.calls[0].body?["confirmName"] as? String, "web-1")
        XCTAssertEqual(fake.calls[0].body?["delaySeconds"] as? Int, 30)
        _ = try await client.power(token: "tok", subject: .ssh(targetId: "ssh-0123456789abcdef01234567", name: "db-1"),
                                   action: .restart, confirmName: "db-1", delaySeconds: 5)
        XCTAssertEqual(fake.calls[1].path, "/api/ssh-targets/ssh-0123456789abcdef01234567/power")
    }

    func testRefusalsAreSaidPlainly() async {
        func fail(_ status: Int, _ json: String) async -> String {
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: FakeTransport { _ in (status, json) })
            do {
                _ = try await client.power(token: "tok", subject: .device(id: deviceId, name: "web-1"), action: .restart,
                                           confirmName: "web-1", delaySeconds: 5)
                return "no error"
            } catch {
                return MachinePower.errorText(error)
            }
        }
        let mismatch = await fail(422, "{\"ok\":false,\"error\":\"confirm_name_mismatch\"}")
        XCTAssertEqual(mismatch, "Ad eşleşmedi.")
        let pending = await fail(409, "{\"ok\":false,\"error\":\"power_pending\"}")
        XCTAssertEqual(pending, "Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.")
        let readonly = await fail(403, "{\"ok\":false,\"error\":\"readonly_preset\",\"code\":\"readonly_preset\"}")
        XCTAssertEqual(readonly, "Bu sunucu salt okunur paylaşılıyor.")
        let agent = await fail(422, "{\"ok\":false,\"error\":\"shutdown.exe başarısız (çıkış 5): Access is denied.\"}")
        XCTAssertEqual(agent, "shutdown.exe başarısız (çıkış 5): Access is denied.")
        XCTAssertEqual(ServerAlerts.ruleText(ServerAlert(id: "a", rule: "restart_failed", openedAt: Date(), updatedAt: Date())), "Yeniden başlatma sonrası dönmedi")
    }
}
