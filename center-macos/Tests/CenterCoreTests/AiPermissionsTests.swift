import Foundation
import XCTest
@testable import CenterCore

/// "Yapay zekâ yetkileri" in the apps: the rules of gateway/ui/src/pages/AiPermissions.tsx,
/// with the password asked on every widening change (the apps sign in as a Center).
final class AiPermissionsTests: XCTestCase {
    private let deviceId = "0b7e4a52-1c1a-4c4f-9a43-3a1f2f0d9e11"
    private let targetId = "ssh-26efd902ceb5c86a54ec6b36"

    private func device(_ fields: String) throws -> Device {
        try GatewayDates.decoder().decode(Device.self, from: Data(#"{"id":"\#(deviceId)","name":"web",\#(fields)}"#.utf8))
    }

    private func subject(trust: String? = "standard", runAs: String? = "user", rootCapable: Bool = true,
                         safetyNet: Bool? = true, power: Bool? = false, kind: AiPermissionKind = .device) -> AiPermissionSubject {
        AiPermissionSubject(kind: kind, id: kind == .device ? deviceId : targetId, name: "web", trust: trust, trustFullUntil: nil,
                            runAs: runAs, rootCapable: rootCapable, safetyNet: safetyNet, allowPower: power)
    }

    func testDeviceFieldsAndDefaults() throws {
        let d = try device(#""trust_level":"full","trust_full_until":"2026-12-12T10:00:00Z","run_as":"root","root_capable":true,"safety_net":false,"safety_net_allow_power":true,"agent_root":false"#)
        let s = AiPermissionSubject(device: d)
        XCTAssertEqual(s.trust, "full")
        XCTAssertEqual(s.runAs, "root")
        XCTAssertTrue(s.rootCapable)
        XCTAssertFalse(s.safetyNet)
        XCTAssertTrue(s.allowPower)
        XCTAssertNotNil(s.trustFullUntil)
        XCTAssertEqual(s.basePath, "/api/devices/" + deviceId)

        // Missing: standard, user, safety net on, no power commands.
        let bare = AiPermissionSubject(device: try device(#""platform":"linux""#))
        XCTAssertEqual(bare.trust, "standard")
        XCTAssertEqual(bare.runAs, "user")
        XCTAssertFalse(bare.rootCapable)
        XCTAssertTrue(bare.safetyNet)
        XCTAssertFalse(bare.allowPower)
        XCTAssertEqual(AiPermissionSubject(device: try device(#""trust_level":"weird""#)).trust, "standard")
    }

    func testSshTargetsDecodeAndRootFollowsSudo() async throws {
        let json = #"{"items":[{"target_id":"\#(targetId)","name":"db","center_id":"c1","center_name":"Laptop","online":true,"preset":"readonly","sudo":"sudoers","trust_level":"strict","trust_full_until":null,"run_as":"user","safety_net":true,"safety_net_allow_power":false}]}"#
        let transport = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://example.com", transport: transport)
        let items = try await client.sshTargets(token: "t")
        XCTAssertEqual(items.count, 1)
        let s = AiPermissionSubject(target: items[0])
        XCTAssertEqual(s.kind, .ssh)
        XCTAssertEqual(s.id, targetId)
        XCTAssertEqual(s.trust, "strict")
        XCTAssertTrue(s.rootCapable)
        XCTAssertEqual(s.preset, "readonly")
        XCTAssertEqual(s.centerName, "Laptop")
        XCTAssertEqual(s.basePath, "/api/ssh-targets/" + targetId)
        XCTAssertEqual(transport.calls.first?.path, "/api/ssh-targets")
    }

    func testBadIdsHaveNoPath() {
        XCTAssertNil(AiPermissionSubject(kind: .device, id: "../x", name: "", trust: nil, trustFullUntil: nil, runAs: nil,
                                         rootCapable: nil, safetyNet: nil, allowPower: nil).basePath)
        XCTAssertNil(AiPermissionSubject(kind: .ssh, id: "ssh-XYZ", name: "", trust: nil, trustFullUntil: nil, runAs: nil,
                                         rootCapable: nil, safetyNet: nil, allowPower: nil).basePath)
        XCTAssertTrue(AiPermissions.isSshTargetId(targetId))
        XCTAssertFalse(AiPermissions.isSshTargetId("ssh-26EFD902CEB5C86A54EC6B36"))
        XCTAssertFalse(AiPermissions.isSshTargetId("ssh-26efd902"))
    }

    func testNothingChangedSendsNothing() {
        let s = subject()
        let d = AiPermissionDraft(s)
        XCTAssertFalse(d.changed(s))
        XCTAssertFalse(d.needsPassword(s))
        XCTAssertFalse(d.canSave(s, password: "pw"))
        XCTAssertTrue(d.requests(s, password: "pw").isEmpty)
    }

    func testEveryTrustRaiseNeedsThePassword() {
        let strict = subject(trust: "strict")
        var d = AiPermissionDraft(strict)
        d.trust = "standard"
        XCTAssertTrue(d.needsPassword(strict))
        XCTAssertFalse(d.canSave(strict, password: ""))
        XCTAssertTrue(d.canSave(strict, password: "pw"))
        XCTAssertEqual(d.requests(strict, password: "pw").map(\.json), [#"{"currentPassword":"pw","level":"standard"}"#])

        // Narrowing needs none and sends none.
        let standard = subject()
        var down = AiPermissionDraft(standard)
        down.trust = "strict"
        XCTAssertFalse(down.needsPassword(standard))
        XCTAssertTrue(down.canSave(standard, password: ""))
        XCTAssertEqual(down.requests(standard, password: "typed").map(\.json), [#"{"level":"strict"}"#])
    }

    func testFullTrustDurations() {
        let s = subject()
        var d = AiPermissionDraft(s)
        d.trust = "full"
        XCTAssertEqual(d.durationIndex(s), 0)
        XCTAssertEqual(d.requests(s, password: "pw").first?.json, #"{"currentPassword":"pw","level":"full","minutes":60}"#)
        d.duration = 4 // "Süre sınırı yok": no minutes.
        XCTAssertEqual(d.requests(s, password: "pw").first?.json, #"{"currentPassword":"pw","level":"full"}"#)
        d.duration = 3
        XCTAssertEqual(d.requests(s, password: "pw").first?.json, #"{"currentPassword":"pw","level":"full","minutes":10080}"#)
        XCTAssertEqual(AiPermissions.durations, [60, 240, 1440, 10080, nil])

        // Already full: the limit is kept until a duration is chosen again, which widens.
        let full = subject(trust: "full")
        var keep = AiPermissionDraft(full)
        XCTAssertNil(keep.durationIndex(full))
        XCTAssertFalse(keep.changed(full))
        keep.duration = 1
        XCTAssertTrue(keep.sendsTrust(full))
        XCTAssertTrue(keep.needsPassword(full))
        XCTAssertEqual(keep.requests(full, password: "pw").first?.json, #"{"currentPassword":"pw","level":"full","minutes":240}"#)
    }

    func testRootSafetyNetAndPowerRules() {
        let s = subject()
        var root = AiPermissionDraft(s)
        root.runAs = "root"
        XCTAssertTrue(root.needsPassword(s))
        XCTAssertEqual(root.requests(s, password: "pw").map(\.path), ["/api/devices/\(deviceId)/run-as"])
        XCTAssertEqual(root.requests(s, password: "pw").first?.json, #"{"currentPassword":"pw","runAs":"root"}"#)

        let rootNow = subject(runAs: "root")
        var user = AiPermissionDraft(rootNow)
        user.runAs = "user"
        XCTAssertFalse(user.needsPassword(rootNow))
        XCTAssertEqual(user.requests(rootNow, password: "").first?.json, #"{"runAs":"user"}"#)

        var off = AiPermissionDraft(s)
        off.safetyNet = false
        XCTAssertTrue(off.needsPassword(s))
        XCTAssertEqual(off.requests(s, password: "pw").first?.json, #"{"allowPower":false,"currentPassword":"pw","enabled":false}"#)

        var power = AiPermissionDraft(s)
        power.allowPower = true
        XCTAssertTrue(power.needsPassword(s))
        XCTAssertEqual(power.requests(s, password: "pw").first?.path, "/api/devices/\(deviceId)/safety-net")

        let netOff = subject(safetyNet: false, power: true)
        var on = AiPermissionDraft(netOff)
        on.safetyNet = true
        on.allowPower = false
        XCTAssertFalse(on.needsPassword(netOff))
        XCTAssertEqual(on.requests(netOff, password: "").first?.json, #"{"allowPower":false,"enabled":true}"#)
    }

    func testOneSaveSendsThePasswordOnEveryRequest() {
        let s = subject(kind: .ssh)
        var d = AiPermissionDraft(s)
        d.trust = "strict"
        d.runAs = "root"
        d.safetyNet = false
        let requests = d.requests(s, password: "pw")
        XCTAssertEqual(requests.map(\.path), ["/api/ssh-targets/\(targetId)/trust", "/api/ssh-targets/\(targetId)/run-as",
                                              "/api/ssh-targets/\(targetId)/safety-net"])
        XCTAssertTrue(requests.allSatisfy { ($0.body["currentPassword"] as? String) == "pw" })
        XCTAssertTrue(requests.allSatisfy { $0.method == "PUT" })
    }

    func testSaveCallsTheRoutesInOrder() async throws {
        let transport = FakeTransport { _ in (200, "{}") }
        let client = GatewayClient(baseURL: "https://example.com", transport: transport)
        let s = subject()
        var d = AiPermissionDraft(s)
        d.trust = "full"
        d.duration = 2
        d.runAs = "root"
        try await client.saveAiPermissions(token: "t", subject: s, draft: d, password: "pw")
        XCTAssertEqual(transport.calls.map(\.path), ["/api/devices/\(deviceId)/trust", "/api/devices/\(deviceId)/run-as"])
        XCTAssertEqual(transport.calls.first?.body?["minutes"] as? Int, 1440)
        XCTAssertEqual(transport.calls.last?.body?["currentPassword"] as? String, "pw")
    }

    func testAllowlistRoutes() async throws {
        let entry = "5a0f5b2e-8a8b-4f3e-9c1d-0f6b2d7e9a10"
        let transport = FakeTransport { request in
            request.httpMethod == "GET" ? (200, #"{"items":[{"id":"\#(entry)","pattern":"df -h","created_at":"2026-12-01T00:00:00Z"}]}"#) : (201, "{}")
        }
        let client = GatewayClient(baseURL: "https://example.com", transport: transport)
        let s = subject(kind: .ssh)
        let list = try await client.commandAllowlist(token: "t", subject: s)
        XCTAssertEqual(list, [AllowedCommand(id: entry, pattern: "df -h")])
        try await client.addAllowedCommand(token: "t", subject: s, pattern: "  uptime ", password: "pw")
        try await client.removeAllowedCommand(token: "t", subject: s, id: entry)
        XCTAssertEqual(transport.calls.map(\.method), ["GET", "POST", "DELETE"])
        XCTAssertEqual(transport.calls[1].body?["pattern"] as? String, "uptime")
        XCTAssertEqual(transport.calls[1].body?["currentPassword"] as? String, "pw")
        XCTAssertEqual(transport.calls[2].path, "/api/ssh-targets/\(targetId)/command-allowlist/\(entry)")
        do {
            try await client.removeAllowedCommand(token: "t", subject: s, id: "../x")
            XCTFail("a bad id is refused")
        } catch {}
        XCTAssertEqual(transport.calls.count, 3)
    }

    func testAddingNeedsACommandAndThePassword() {
        XCTAssertFalse(AiPermissions.canAdd(pattern: "df -h", password: ""))
        XCTAssertFalse(AiPermissions.canAdd(pattern: "   ", password: "pw"))
        XCTAssertTrue(AiPermissions.canAdd(pattern: "df -h", password: "pw"))
        XCTAssertFalse(AiPermissions.canAdd(pattern: "df -h", password: "pw", busy: true))
        XCTAssertNil(AiPermissions.cleanPattern(String(repeating: "a", count: 513)))
        XCTAssertEqual(AiPermissions.cleanPattern(String(repeating: "a", count: 512))?.count, 512)
    }

    func testErrorTexts() {
        func http(_ code: String, _ status: Int = 400, message: String? = nil) -> GatewayError {
            GatewayError(.http, status, code, Texts.forErrorCode(code, status: status), serverMessage: message)
        }
        XCTAssertEqual(AiPermissions.errorText(http("reauthentication_failed", 403)), "Şifre yanlış ya da gerekli.")
        XCTAssertEqual(AiPermissions.errorText(http("forbidden", 403)), "Bu işlem için yönetici yetkisi gerekir.")
        XCTAssertEqual(AiPermissions.errorText(http("pattern_not_allowed")), "Bu komut eklenemez.")
        XCTAssertEqual(AiPermissions.errorText(http("pattern_exists", 409)), "Bu komut zaten listede.")
        XCTAssertEqual(AiPermissions.errorText(http("allowlist_full", 409)), "Liste dolu.")
        XCTAssertEqual(AiPermissions.errorText(http("device_not_root_capable", 409, message: "Root kapalı.")), "Root kapalı.")
        XCTAssertEqual(AiPermissions.errorText(http("target_not_found", 404)), "target not found")
        XCTAssertEqual(AiPermissions.errorText(GatewayError(.network, 0, "network", "offline")), "offline")
    }

    func testTextsAndBadges() {
        XCTAssertEqual(AiPermissions.title("web"), "Yapay zekâ yetkileri — web")
        XCTAssertEqual(AiPermissions.badges(subject()).map { $0.text }, ["Güven: Standart", "Kullanıcı olarak"])
        let wide = subject(trust: "full", runAs: "root", safetyNet: false)
        XCTAssertEqual(AiPermissions.badges(wide).map { $0.text }, ["Güven: Tam", "Root olarak", "Güvenlik ağı kapalı"])
        XCTAssertEqual(AiPermissions.badges(wide).map { $0.warn }, [true, true, true])
        XCTAssertEqual(AiPermissions.fullTrustLine(wide), "Tam güven süresiz açık.")
        XCTAssertNil(AiPermissions.fullTrustLine(subject()))
        let until = AiPermissionSubject(kind: .device, id: deviceId, name: "web", trust: "full",
                                        trustFullUntil: Date(timeIntervalSince1970: 1_800_000_000), runAs: nil,
                                        rootCapable: nil, safetyNet: nil, allowPower: nil)
        XCTAssertTrue(AiPermissions.fullTrustLine(until, timeZone: TimeZone(identifier: "UTC")!)?.hasPrefix("Tam güven bitişi: ") ?? false)
        XCTAssertTrue(AiPermissions.trustText("full", ssh: true).contains("bu sunucuda"))
        XCTAssertFalse(AiPermissions.trustText("full", ssh: false).contains("bu sunucuda"))
        XCTAssertEqual(AiPermissions.durationLabel(4), "Süre sınırı yok")
    }

    #if canImport(CryptoKit)
    func testSavedHostTargetIdMatchesTheGateway() throws {
        // gateway/src/ssh-connector.ts sshTargetId: "ssh-" + sha256("<centerId>:<hostId>")[0..24].
        XCTAssertEqual(AiPermissions.sshTargetId(centerId: "c1", hostId: "h1"), targetId)
        XCTAssertNil(AiPermissions.sshTargetId(centerId: "", hostId: "h1"))
        func host(_ access: String) throws -> CoreHost {
            try JSONDecoder().decode(CoreHost.self, from: Data(#"{"id":"h1","label":"Web","target":"t","authKind":"key","savedSecret":false\#(access)}"#.utf8))
        }
        XCTAssertNil(AiPermissions.sshTargetId(host: try host(""), myCenterId: "c1"))
        XCTAssertNil(AiPermissions.sshTargetId(host: try host(#","aiAccess":{"local":true,"remote":false}"#), myCenterId: "c1"))
        XCTAssertEqual(AiPermissions.sshTargetId(host: try host(#","aiAccess":{"remote":true,"connector":"this-computer"}"#), myCenterId: "c1"), targetId)
        // Served by another computer of the team: that computer's id.
        XCTAssertEqual(AiPermissions.sshTargetId(host: try host(#","aiAccess":{"remote":true,"connector":"other-center"}"#), myCenterId: "c1"),
                       "ssh-b6f4367107a72ace256d3197")
    }
    #endif
}
