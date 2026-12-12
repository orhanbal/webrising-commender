import Foundation
import XCTest
@testable import CenterCore

/// Ağ ve güvenlik of an agent device or shared SSH server: the two read-only
/// routes, tolerant parsing of each part, order, filter, texts and errors.
final class DeviceNetworkTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let devicePath = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private let targetId = "ssh-0123456789abcdef01234567"

    private let networkJSON = """
    {"ports":{"ports":[
       {"proto":"tcp","address":"0.0.0.0","port":22,"exposed":true,"pid":812,"process":"sshd","user":"root"},
       {"proto":"udp","address":"::","port":53,"exposed":true,"pid":null,"process":null,"user":null},
       {"proto":"tcp","address":"127.0.0.1","port":5432,"exposed":false,"pid":900,"process":"postgres","user":"postgres"},
       {"proto":"tcp","address":"::","port":22,"exposed":true,"pid":812,"process":"sshd","user":"root"},
       {"proto":"tcp","address":"0.0.0.0","port":99999,"exposed":true},
       "junk"
     ],"partial":true},
     "firewall":{"active":true,"product":"windows","summary":"3 profiles, all on",
       "profiles":[{"name":"Domain","enabled":true,"defaultInbound":"block"},{"name":"Public","enabled":false,"defaultInbound":"weird"}],
       "rules":42}}
    """

    private let securityJSON = """
    {"checks":[
       {"id":"local_admins","status":"ok","title":"Local administrators","detail":"root, orhan"},
       {"id":"failed_logins_24h","status":"critical","title":"Failed logins (24h)","detail":"312 failed logins"},
       {"id":"mystery_check","status":"warn","title":"Something new","detail":"x"},
       {"id":"updates_pending","status":"bogus","title":"Updates"},
       {"status":"ok"}
     ],"generatedAt":"2026-12-11T10:00:00.000Z"}
    """

    func testReadsNetworkFromTheDeviceRoute() async throws {
        let json = networkJSON
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let net = try await client.network(token: "tok", subject: .device(id: deviceId, name: "web"))
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, devicePath + "/network")
        XCTAssertEqual(fake.calls[0].auth, "Bearer tok")
        let ports = try XCTUnwrap(net.ports)
        XCTAssertNil(net.portsError)
        XCTAssertEqual(ports.ports.count, 4, "a port out of range and a non-object are skipped")
        XCTAssertEqual(ports.ports.map(\.port), [22, 22, 53, 5432])
        XCTAssertEqual(ports.ports[0].address, "0.0.0.0", "by port, then the address")
        XCTAssertTrue(ports.partial)
        XCTAssertEqual(ports.exposedCount, 3)
        XCTAssertNil(ports.ports[2].pid)
        XCTAssertEqual(ports.ports[3].process, "postgres")
        XCTAssertFalse(ports.ports[3].exposed)
        let fw = try XCTUnwrap(net.firewall)
        XCTAssertEqual(fw.active, true)
        XCTAssertEqual(fw.product, "windows")
        XCTAssertEqual(fw.rules, 42)
        XCTAssertEqual(fw.profiles, [FirewallProfile(name: "Domain", enabled: true, defaultInbound: "block"),
                                     FirewallProfile(name: "Public", enabled: false, defaultInbound: nil)])
    }

    func testAPartThatFailedStandsAlone() {
        let firewall: [String: Any] = ["active": NSNull(), "product": NSNull(), "summary": "no firewall found", "error": "needs root"]
        let net = DeviceNetworkSecurity.parseNetwork(["ports": ["error": "agent_update_required"], "firewall": firewall] as [String: Any])
        XCTAssertNil(net.ports)
        XCTAssertEqual(net.portsError, "Cihazın ajanı bu bilgiyi okuyamıyor; önce ajanı güncelle.")
        XCTAssertNil(net.firewallError, "a firewall answer with its own error is still an answer")
        XCTAssertNil(net.firewall?.active)
        XCTAssertNil(net.firewall?.product)
        XCTAssertEqual(net.firewall?.error, "needs root")
        let other = DeviceNetworkSecurity.parseNetwork(["ports": ["ports": [Any]()],
                                                        "firewall": ["error": "The device timed out."]] as [String: Any])
        XCTAssertEqual(other.ports?.ports, [])
        XCTAssertEqual(other.firewallError, "The device timed out.")
        let empty = DeviceNetworkSecurity.parseNetwork([String: Any]())
        XCTAssertEqual(empty.portsError, DeviceNetworkSecurity.missingText)
        let port: [String: Any] = ["port": 80, "address": "0.0.0.0"]
        let data: [String: Any] = ["ports": ["ports": [port]], "firewall": ["active": false]]
        let wrapped = DeviceNetworkSecurity.parseNetwork(["data": data])
        XCTAssertEqual(wrapped.ports?.ports.first?.proto, "tcp")
        XCTAssertEqual(wrapped.ports?.ports.first?.exposed, true, "no flag: not loopback is exposed")
        XCTAssertEqual(wrapped.firewall?.active, false)
    }

    func testReadsSecurityAndSortsBySeverity() async throws {
        let json = securityJSON
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let s = try await client.security(token: "tok", subject: .ssh(targetId: targetId, name: "db"))
        XCTAssertEqual(fake.calls[0].path, "/api/ssh-targets/" + targetId + "/security")
        XCTAssertEqual(s.checks.map(\.id), ["failed_logins_24h", "mystery_check", "updates_pending", "local_admins"])
        XCTAssertEqual(s.checks[2].status, .unknown)
        XCTAssertEqual(s.generatedAt, GatewayDates.parse("2026-12-11T10:00:00.000Z"))
        XCTAssertEqual(DeviceNetworkSecurity.checkTitle(s.checks[0]), "Başarısız girişler (24 saat)")
        XCTAssertEqual(DeviceNetworkSecurity.checkTitle(s.checks[1]), "Something new", "unknown ids keep the server's title")
        XCTAssertEqual(DeviceNetworkSecurity.summaryText(s), "1 kritik · 1 uyarı")
        XCTAssertNil(DeviceNetworkSecurity.summaryText(SecuritySummary(checks: [SecurityCheck(id: "x", status: .ok)])))
        let long = DeviceNetworkSecurity.check(["id": "a", "status": "ok", "detail": String(repeating: "x", count: 500)])
        XCTAssertEqual(long?.detail.count, 300)
    }

    func testFilterAndTexts() {
        let nginx: [String: Any] = ["proto": "tcp", "address": "::", "port": 443, "exposed": true, "pid": 10,
                                    "process": "nginx", "user": "www"]
        let redis: [String: Any] = ["proto": "tcp", "address": "127.0.0.1", "port": 6379, "exposed": false]
        let ports = DeviceNetworkSecurity.parsePorts(["ports": [nginx, redis], "note": "run as root to see all processes"] as [String: Any])
        XCTAssertEqual(DeviceNetworkSecurity.visiblePorts(ports.ports, exposedOnly: true).map(\.port), [443])
        XCTAssertEqual(DeviceNetworkSecurity.visiblePorts(ports.ports, exposedOnly: false).count, 2)
        XCTAssertEqual(DeviceNetworkSecurity.endpointText(ports.ports[0]), "[::]:443")
        XCTAssertEqual(DeviceNetworkSecurity.endpointText(ports.ports[1]), "127.0.0.1:6379")
        XCTAssertEqual(DeviceNetworkSecurity.processText(ports.ports[0]), "nginx (10) · www")
        XCTAssertEqual(DeviceNetworkSecurity.processText(ports.ports[1]), "–")
        XCTAssertEqual(DeviceNetworkSecurity.countText(ports), "2 port · 1 dışa açık")
        XCTAssertEqual(DeviceNetworkSecurity.partialText(ports), "run as root to see all processes")
        XCTAssertNotNil(DeviceNetworkSecurity.partialText(ListeningPorts(ports: [], partial: true)))
        XCTAssertNil(DeviceNetworkSecurity.partialText(ListeningPorts(ports: [])))
        XCTAssertTrue(DeviceNetworkSecurity.isLoopback("::1"))
        XCTAssertTrue(DeviceNetworkSecurity.isLoopback("127.0.0.53"))
        XCTAssertFalse(DeviceNetworkSecurity.isLoopback("0.0.0.0"))

        XCTAssertEqual(DeviceNetworkSecurity.title(device: "web-1"), "Ağ ve güvenlik — web-1")
        XCTAssertEqual(DeviceNetworkSecurity.statusText(.critical), "Kritik")
        XCTAssertEqual(DeviceNetworkSecurity.statusTone(.ok), .good)
        XCTAssertEqual(DeviceNetworkSecurity.statusTone(.warn), .warning)
        XCTAssertEqual(DeviceNetworkSecurity.statusTone(.critical), .bad)
        XCTAssertEqual(DeviceNetworkSecurity.statusTone(.unknown), .neutral)
        let fw = FirewallStatus(active: true, product: "ufw", summary: "active", rules: 12)
        XCTAssertEqual(DeviceNetworkSecurity.firewallStateText(fw), "Etkin")
        XCTAssertEqual(DeviceNetworkSecurity.firewallStateText(FirewallStatus(active: nil)), "Bilinmiyor")
        XCTAssertEqual(DeviceNetworkSecurity.firewallTone(FirewallStatus(active: false)), .warning)
        XCTAssertEqual(DeviceNetworkSecurity.firewallDetailText(fw), "Ürün: ufw · 12 kural")
        XCTAssertEqual(DeviceNetworkSecurity.productText("macos-alf"), "macOS uygulama güvenlik duvarı")
        XCTAssertNil(DeviceNetworkSecurity.productText(nil))
        XCTAssertEqual(DeviceNetworkSecurity.profileText(FirewallProfile(name: "Public", enabled: true, defaultInbound: "block")),
                       "Etkin · gelen bağlantılar: engelle")
        L.use("en")
        XCTAssertEqual(DeviceNetworkSecurity.statusText(.warn), "Warning")
        XCTAssertNotEqual(DeviceNetworkSecurity.checkTitle(SecurityCheck(id: "firewall", status: .ok)), "Güvenlik duvarı")
    }

    func testErrorsInWords() async {
        func failure(_ status: Int, _ body: String, ssh: Bool = false) async -> String {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            let subject: ServerSubject = ssh ? .ssh(targetId: targetId, name: "db") : .device(id: deviceId, name: "web")
            do {
                _ = try await client.network(token: "tok", subject: subject)
                return "no error"
            } catch {
                return DeviceNetworkSecurity.error(error, subject: subject)
            }
        }
        let offline = await failure(409, #"{"error":"device_offline"}"#)
        XCTAssertEqual(offline, "Cihaz çevrimdışı.")
        let old = await failure(422, #"{"ok":false,"error":"agent_update_required"}"#)
        XCTAssertEqual(old, "Cihazın ajanı bu bilgiyi okuyamıyor; önce ajanı güncelle.")
        let oldGateway = await failure(404, "")
        XCTAssertEqual(oldGateway, "Bu sunucu ağ ve güvenlik bilgisini henüz desteklemiyor.")
        let connector = await failure(409, #"{"ok":false,"error":"The computer is offline.","code":"connector_offline"}"#, ssh: true)
        XCTAssertEqual(connector, "Bu sunucuya bağlanan bilgisayar çevrimdışı.")
        let gone = await failure(404, #"{"ok":false,"error":"Target not found.","code":"target_not_found"}"#, ssh: true)
        XCTAssertEqual(gone, "Bu sunucu bulunamadı ya da paylaşılmıyor.")
        let words = await failure(422, #"{"error":"x","message":"The agent could not read sockets."}"#)
        XCTAssertEqual(words, "The agent could not read sockets.")
    }

    func testSecurityOkFalseIsAFailureAndBadIdsNeverReachTheURL() async {
        let fake = FakeTransport { _ in (200, #"{"ok":false,"error":"agent_update_required"}"#) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            _ = try await client.security(token: "tok", subject: .device(id: deviceId, name: "web"))
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(DeviceNetworkSecurity.error(error, ssh: false),
                           "Cihazın ajanı bu bilgiyi okuyamıyor; önce ajanı güncelle.")
        }
        do {
            _ = try await client.network(token: "tok", subject: .device(id: "../../etc", name: "x"))
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(DeviceNetworkSecurity.error(error, ssh: false), "Geçersiz istek.")
        }
        XCTAssertEqual(fake.calls.count, 1)
    }
}
