import Foundation
import XCTest
@testable import CenterCore

/// Süreçler of an agent device: the two REST routes, tolerant parsing, sort,
/// search, texts and errors (docs/SECURITY.md, "Süreçler screen (apps)").
final class AgentProcessesTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let path = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/processes"

    func testListsProcessesFromTheDeviceRoute() async throws {
        let json = """
        {"items":[
          {"pid":412,"name":"nginx","exe":"/usr/sbin/nginx","cpu":12.5,"memory":10485760,"user":"www-data","startTime":1800000000},
          {"pid":1,"name":"systemd","exe":null,"cpu":0,"memory":4096,"user":null,"startTime":1700000000}
         ],"cpuSampleMs":250,"observedAt":"2026-12-11T10:00:00.123Z"}
        """
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let list = try await client.deviceProcesses(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, path)
        XCTAssertEqual(fake.calls[0].auth, "Bearer tok")
        XCTAssertEqual(list.items.count, 2)
        XCTAssertEqual(list.cpuSampleMs, 250)
        XCTAssertEqual(list.observedAt, GatewayDates.parse("2026-12-11T10:00:00.123Z"))
        let nginx = list.items[0]
        XCTAssertEqual(nginx.pid, 412)
        XCTAssertEqual(nginx.name, "nginx")
        XCTAssertEqual(nginx.exe, "/usr/sbin/nginx")
        XCTAssertEqual(nginx.cpu, 12.5)
        XCTAssertEqual(nginx.memory, 10_485_760)
        XCTAssertEqual(nginx.user, "www-data")
        XCTAssertEqual(nginx.startTime, 1_800_000_000)
        XCTAssertTrue(nginx.canEnd)
        XCTAssertNil(list.items[1].user)
        XCTAssertNil(list.items[1].exe)
        XCTAssertFalse(list.items[1].canEnd, "PID 1 is never offered")
    }

    func testParsingToleratesMissingAndOddFields() {
        let list = DeviceProcesses.parse([
            "items": [
                ["pid": 10],                                      // only a PID
                ["name": "no pid", "cpu": 3],                     // skipped: nothing to act on
                ["pid": "11", "exe": "/opt/app/bin/worker", "cpu": "140", "memory": -5, "startTime": 0],
                ["pid": 12.5, "name": "fraction"],                // skipped: not a PID
                "garbage",
            ] as [Any],
        ])
        XCTAssertEqual(list.items.map(\.pid), [10, 11])
        XCTAssertEqual(list.items[0].name, "PID 10")
        XCTAssertNil(list.items[0].cpu, "unknown CPU stays unknown, not 0")
        XCTAssertNil(list.items[0].memory)
        XCTAssertNil(list.items[0].startTime)
        XCTAssertFalse(list.items[0].canEnd, "without a start time the server would refuse")
        XCTAssertEqual(list.items[1].name, "worker", "the executable's name when the name is missing")
        XCTAssertEqual(list.items[1].cpu, 100, "clamped to the machine")
        XCTAssertNil(list.items[1].memory)
        XCTAssertNil(list.items[1].startTime)
        XCTAssertNil(list.cpuSampleMs)
        XCTAssertNil(list.observedAt)
        XCTAssertTrue(DeviceProcesses.parse(nil).items.isEmpty)
        XCTAssertTrue(DeviceProcesses.parse(["items": NSNull()]).items.isEmpty)
    }

    func testEndSendsTheListedRowsPidStartTimeAndName() async throws {
        let fake = FakeTransport { _ in (200, "{\"ok\":true,\"data\":{\"ended\":3}}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let p = DeviceProcess(pid: 412, name: "nginx", startTime: 1_800_000_000)
        try await client.endDeviceProcess(token: "tok", deviceId: deviceId, process: p)
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, path + "/kill")
        XCTAssertEqual(fake.calls[0].body?["pid"] as? Int, 412)
        XCTAssertEqual((fake.calls[0].body?["startTime"] as? NSNumber)?.int64Value, 1_800_000_000)
        XCTAssertEqual(fake.calls[0].body?["name"] as? String, "nginx")
    }

    func testEndWithoutAStartTimeNeverReachesTheServer() async {
        let fake = FakeTransport { _ in (200, "{\"ok\":true}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.endDeviceProcess(token: "tok", deviceId: deviceId, process: DeviceProcess(pid: 50, name: "x"))
            XCTFail("expected a refusal")
        } catch {}
        XCTAssertTrue(fake.calls.isEmpty)
    }

    func testEndShowsTheAgentsOwnReasonOnA422() async {
        let why = "process 412 is no longer the one that was listed (it restarted or the PID was reused)"
        let fake = FakeTransport { _ in (422, "{\"ok\":false,\"error\":\"\(why)\"}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.endDeviceProcess(token: "tok", deviceId: deviceId,
                                              process: DeviceProcess(pid: 412, name: "nginx", startTime: 1_800_000_000))
            XCTFail("expected the refusal")
        } catch {
            XCTAssertEqual(DeviceProcesses.error(error), why)
        }
    }

    func testEndOkFalseOnA200IsAFailure() async {
        let fake = FakeTransport { _ in (200, "{\"ok\":false,\"error\":\"denied by policy\"}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.endDeviceProcess(token: "tok", deviceId: deviceId,
                                              process: DeviceProcess(pid: 412, name: "nginx", startTime: 1_800_000_000))
            XCTFail("expected the refusal")
        } catch {
            XCTAssertEqual(DeviceProcesses.error(error), "denied by policy")
        }
    }

    func testEndOnAnOldAgentShowsTheServersMessage() async {
        let text = "Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin."
        let fake = FakeTransport { _ in (422, "{\"ok\":false,\"error\":\"agent_update_required\",\"message\":\"\(text)\"}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.endDeviceProcess(token: "tok", deviceId: deviceId,
                                              process: DeviceProcess(pid: 412, name: "nginx", startTime: 1_800_000_000))
            XCTFail("expected the refusal")
        } catch {
            XCTAssertEqual(DeviceProcesses.error(error), text, "the message, not the code")
        }
    }

    func testEndOkFalseOnA200PrefersTheMessage() async {
        let fake = FakeTransport { _ in (200, "{\"ok\":false,\"error\":\"agent_update_required\",\"message\":\"update first\"}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.endDeviceProcess(token: "tok", deviceId: deviceId,
                                              process: DeviceProcess(pid: 412, name: "nginx", startTime: 1_800_000_000))
            XCTFail("expected the refusal")
        } catch {
            XCTAssertEqual(DeviceProcesses.error(error), "update first")
        }
    }

    func testOldAgentTurnsSonlandirOff() {
        XCTAssertTrue(DeviceProcesses.agentTooOld(false))
        XCTAssertFalse(DeviceProcesses.agentTooOld(true))
        XCTAssertFalse(DeviceProcesses.agentTooOld(nil), "opened from Cihazlar: the server decides")
        XCTAssertFalse(DeviceProcesses.endAllowed(role: "owner", agentCanEnd: false))
        XCTAssertTrue(DeviceProcesses.endAllowed(role: "owner", agentCanEnd: true))
        XCTAssertTrue(DeviceProcesses.endAllowed(role: "admin", agentCanEnd: nil))
        XCTAssertFalse(DeviceProcesses.endAllowed(role: "viewer", agentCanEnd: true))
        XCTAssertEqual(DeviceProcesses.agentTooOldText, "Bu cihazın ajanı eski; süreç sonlandırmak için ajanı güncelleyin.")
    }

    func testListErrorsInWords() async {
        func failure(_ status: Int, _ body: String) async -> String {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            do {
                _ = try await client.deviceProcesses(token: "tok", deviceId: deviceId)
                return "no error"
            } catch {
                return DeviceProcesses.error(error)
            }
        }
        let offline = await failure(409, "{\"error\":\"device_offline\"}")
        XCTAssertEqual(offline, DeviceProcesses.offlineText)
        let missing = await failure(404, "{\"error\":\"device_not_found\"}")
        XCTAssertEqual(missing, "Cihaz bulunamadı.")
        let failed = await failure(422, "{\"ok\":false,\"error\":\"agent timed out\"}")
        XCTAssertEqual(failed, "agent timed out")
        let forbidden = await failure(403, "{\"error\":\"forbidden\"}")
        XCTAssertEqual(forbidden, "Süreçleri yalnız sahip ve yöneticiler sonlandırabilir.")
        let old = await failure(404, "")
        XCTAssertEqual(old, "Bu sunucu süreç listesini henüz desteklemiyor.")
    }

    func testABadDeviceIdNeverReachesTheURL() async {
        let fake = FakeTransport { _ in (200, "{\"items\":[]}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            _ = try await client.deviceProcesses(token: "tok", deviceId: "../../etc")
            XCTFail("expected a refusal")
        } catch {}
        XCTAssertTrue(fake.calls.isEmpty)
    }

    private let rows = [
        DeviceProcess(pid: 30, name: "postgres", cpu: 2, memory: 900, user: "postgres", startTime: 1),
        DeviceProcess(pid: 20, name: "Nginx", cpu: 40, memory: 100, user: "www-data", startTime: 1),
        DeviceProcess(pid: 10, name: "bash", cpu: nil, memory: nil, user: nil, startTime: 1),
        DeviceProcess(pid: 40, name: "agent", cpu: 2, memory: 50, user: "root", startTime: 1),
    ]

    func testSortsByCpuMemoryAndName() {
        XCTAssertEqual(DeviceProcesses.sorted(rows, by: .cpu).map(\.pid), [20, 30, 40, 10], "ties by memory, unknown last")
        XCTAssertEqual(DeviceProcesses.sorted(rows, by: .memory).map(\.pid), [30, 20, 40, 10])
        XCTAssertEqual(DeviceProcesses.sorted(rows, by: .name).map(\.pid), [40, 10, 20, 30], "case-insensitive A–Z")
    }

    func testSearchesNameUserAndPid() {
        XCTAssertEqual(DeviceProcesses.filter(rows, query: "NGI").map(\.pid), [20])
        XCTAssertEqual(DeviceProcesses.filter(rows, query: "www").map(\.pid), [20])
        XCTAssertEqual(DeviceProcesses.filter(rows, query: "4").map(\.pid), [40])
        XCTAssertEqual(DeviceProcesses.filter(rows, query: "  ").count, 4)
        XCTAssertEqual(DeviceProcesses.visible(rows, sort: .name, query: "s").map(\.pid), [10, 30], "searched, then sorted")
    }

    func testTexts() {
        XCTAssertEqual(DeviceProcesses.cpuText(nil), "–")
        XCTAssertEqual(DeviceProcesses.cpuText(4.21), "%4,2")
        XCTAssertEqual(DeviceProcesses.cpuText(42.4), "%42")
        XCTAssertEqual(DeviceProcesses.memoryText(nil), "–")
        XCTAssertEqual(DeviceProcesses.memoryText(512 * 1024 * 1024), "512 MB")
        let now = Date(timeIntervalSince1970: 1_800_010_800)
        XCTAssertEqual(DeviceProcesses.startedText(1_800_000_000, now: now), "3 sa önce")
        XCTAssertEqual(DeviceProcesses.startedText(nil, now: now), "–")
        XCTAssertEqual(DeviceProcesses.title(device: "web-1"), "web-1 · Süreçler")
        XCTAssertEqual(DeviceProcesses.countText(shown: 42, total: 42), "42 süreç")
        XCTAssertEqual(DeviceProcesses.countText(shown: 5, total: 42), "5 / 42 süreç")
        XCTAssertEqual(DeviceProcesses.confirmText(DeviceProcess(pid: 412, name: "nginx")),
                       "nginx (PID 412) ve alt süreçleri sonlandırılsın mı?")
        XCTAssertTrue(DeviceProcesses.canEnd(role: nil))
        XCTAssertTrue(DeviceProcesses.canEnd(role: "owner"))
        XCTAssertTrue(DeviceProcesses.canEnd(role: "admin"))
        XCTAssertFalse(DeviceProcesses.canEnd(role: "viewer"))
        XCTAssertFalse(DeviceProcesses.canEnd(role: "operator"))
    }
}
