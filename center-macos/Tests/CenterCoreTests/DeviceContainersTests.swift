import Foundation
import XCTest
@testable import CenterCore

/// Konteynerler of an agent device: the three REST routes, tolerant parsing,
/// grouping and order, the actions a state takes, texts, log filtering and errors.
final class DeviceContainersTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let path = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/containers"

    private let listJSON = """
    {"dockerInstalled":true,
     "daemons":[
      {"daemon":"system","kind":"system","label":"Sistem","user":"root","socket":"/var/run/docker.sock","truncated":false,"error":"",
       "containers":[
        {"id":"aaa111","name":"web","image":"nginx:1.27","state":"running","status":"Up 3 hours (healthy)","created":1800000000,
         "ports":"0.0.0.0:80->80/tcp","restartCount":0,"composeProject":"shop","composeService":"web","health":"healthy"},
        {"id":"bbb222","name":"/db","image":"postgres:16","state":"exited","status":"Exited (0) 2 hours ago","created":1800000000,
         "ports":"","health":null},
        {"id":"ccc333","name":"worker","image":"shop-worker","state":"restarting","status":"Restarting (1) 5 seconds ago",
         "ports":"","restartCount":7,"composeProject":"shop","health":null}
       ]},
      {"daemon":"u1000","kind":"rootless","label":"Rootless (kullanıcı orhan)","user":"orhan","socket":"/run/user/1000/docker.sock",
       "truncated":true,"error":"","containers":[{"id":"ddd444","name":"dev","image":"node:22","state":"paused","status":"Up (Paused)","ports":""}]},
      {"daemon":"u1001","kind":"rootless","label":"Rootless (kullanıcı ayse)","error":"izin reddedildi","containers":[]}
     ],
     "summary":{"total":4,"running":1,"stopped":1,"unhealthy":0,"restarting":1},
     "observedAt":"2026-12-11T10:00:00.000Z"}
    """

    func testListsContainersFromTheDeviceRoute() async throws {
        let json = listJSON
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let list = try await client.deviceContainers(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, path)
        XCTAssertEqual(fake.calls[0].auth, "Bearer tok")
        XCTAssertTrue(list.dockerInstalled)
        XCTAssertEqual(list.daemons.map(\.daemon), ["system", "u1000", "u1001"])
        XCTAssertEqual(list.summary, DeviceContainerSummary(total: 4, running: 1, stopped: 1, unhealthy: 0, restarting: 1))
        XCTAssertEqual(list.observedAt, GatewayDates.parse("2026-12-11T10:00:00.000Z"))
        XCTAssertTrue(list.truncated)
        let web = list.daemons[0].containers[0]
        XCTAssertEqual(web.containerId, "aaa111")
        XCTAssertEqual(web.id, "system/aaa111")
        XCTAssertEqual(web.image, "nginx:1.27")
        XCTAssertEqual(web.state, "running")
        XCTAssertEqual(web.health, "healthy")
        XCTAssertEqual(web.composeProject, "shop")
        XCTAssertEqual(web.composeService, "web")
        XCTAssertEqual(web.ports, "0.0.0.0:80->80/tcp")
        XCTAssertEqual(list.daemons[0].containers[1].name, "db", "Docker's leading slash is dropped")
        XCTAssertNil(list.daemons[0].containers[1].health)
        XCTAssertNil(list.daemons[0].containers[1].composeProject, "old agents send no compose project")
        XCTAssertEqual(list.daemons[1].containers[0].daemon, "u1000")
        XCTAssertEqual(DeviceContainers.daemonErrorText(list.daemons[2]), "Rootless (kullanıcı ayse): izin reddedildi")
        XCTAssertNil(DeviceContainers.daemonErrorText(list.daemons[0]))
    }

    func testParsingToleratesMissingAndOddFields() {
        let list = DeviceContainers.parse([
            "daemons": [
                ["daemon": "system", "containers": [
                    ["id": "x1", "state": "RUNNING", "health": "weird", "ports": ["80/tcp", "443/tcp"], "restartCount": "2"],
                    ["name": "no id"],
                    "garbage",
                ] as [Any]],
                ["label": "no key"],
            ] as [Any],
        ])
        XCTAssertTrue(list.dockerInstalled, "daemons without the flag: Docker is there")
        XCTAssertEqual(list.daemons.count, 1)
        let c = list.daemons[0].containers
        XCTAssertEqual(c.map(\.containerId), ["x1"])
        XCTAssertEqual(c[0].name, "x1")
        XCTAssertEqual(c[0].state, "running")
        XCTAssertNil(c[0].health)
        XCTAssertEqual(c[0].ports, "80/tcp, 443/tcp")
        XCTAssertEqual(c[0].restartCount, 2)
        XCTAssertEqual(list.daemons[0].label, "system", "the daemon key when there is no label")
        XCTAssertEqual(list.summary.total, 1, "counted from the rows without a summary")
        XCTAssertEqual(list.summary.running, 1)
        XCTAssertNil(list.observedAt)
        let none = DeviceContainers.parse(["dockerInstalled": false, "daemons": [] as [Any]])
        XCTAssertFalse(none.dockerInstalled)
        XCTAssertTrue(DeviceContainers.parse(nil).daemons.isEmpty)
        XCTAssertFalse(DeviceContainers.parse(nil).dockerInstalled)
    }

    func testGroupsByComposeProjectThenTheRestAndSorts() {
        let list = DeviceContainers.parse(try? JSONSerialization.jsonObject(with: Data(listJSON.utf8)))
        let groups = DeviceContainers.groups(list)
        XCTAssertEqual(groups.map(\.title), ["Sistem · shop", "Sistem · Diğer konteynerler",
                                             "Rootless (kullanıcı orhan) · Diğer konteynerler"],
                       "the daemon's label leads when more than one daemon has containers")
        XCTAssertEqual(groups[0].containers.map(\.name), ["worker", "web"], "restarting first, then running")
        XCTAssertEqual(Set(groups.map(\.id)).count, groups.count)

        let single = DeviceContainerList(dockerInstalled: true, daemons: [
            DeviceContainerDaemon(daemon: "system", label: "Sistem", containers: [
                DeviceContainer(containerId: "1", name: "b-exited", state: "exited"),
                DeviceContainer(containerId: "2", name: "a-exited", state: "exited"),
                DeviceContainer(containerId: "3", name: "z-run", state: "running"),
                DeviceContainer(containerId: "4", name: "y-sick", state: "running", health: "unhealthy"),
                DeviceContainer(containerId: "5", name: "api", state: "running", composeProject: "beta"),
                DeviceContainer(containerId: "6", name: "api", state: "running", composeProject: "Alpha"),
            ]),
            DeviceContainerDaemon(daemon: "u1000", label: "Rootless"),
        ], summary: DeviceContainerSummary())
        let g = DeviceContainers.groups(single)
        XCTAssertEqual(g.map(\.title), ["Alpha", "beta", "Diğer konteynerler"], "no daemon prefix with one daemon")
        XCTAssertEqual(g[2].containers.map(\.name), ["y-sick", "z-run", "a-exited", "b-exited"])
    }

    func testActionsForEachState() {
        XCTAssertEqual(DeviceContainers.actions(for: "running"), [.stop, .restart])
        XCTAssertEqual(DeviceContainers.actions(for: "restarting"), [.stop, .restart])
        XCTAssertEqual(DeviceContainers.actions(for: "paused"), [.stop, .restart])
        XCTAssertEqual(DeviceContainers.actions(for: "exited"), [.start])
        XCTAssertEqual(DeviceContainers.actions(for: "created"), [.start])
        XCTAssertEqual(DeviceContainers.actions(for: "dead"), [.start])
        XCTAssertEqual(DeviceContainers.actions(for: "removing"), [])
        XCTAssertTrue(DeviceContainers.canAct(role: nil))
        XCTAssertTrue(DeviceContainers.canAct(role: "admin"))
        XCTAssertTrue(DeviceContainers.canAct(role: "owner"))
        XCTAssertFalse(DeviceContainers.canAct(role: "viewer"))
        XCTAssertEqual(DeviceContainerAction.stop.confirmTitle("web"), "Durdur: web?")
        XCTAssertEqual(DeviceContainerAction.restart.confirmTitle("web"), "Yeniden başlat: web?")
        XCTAssertEqual(DeviceContainerAction.start.confirmTitle("web"), "Başlat: web?")
        XCTAssertEqual(DeviceContainerAction.stop.confirmText, "Bu konteyner durdurulacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceContainerAction.restart.confirmText, "Bu konteyner yeniden başlatılacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceContainerAction.start.confirmText, "Bu konteyner başlatılacak. Bu işlem kayda geçer.")
    }

    func testActionSendsDaemonContainerActionAndName() async throws {
        let fake = FakeTransport { _ in
            (200, "{\"ok\":true,\"data\":{\"ok\":true,\"daemon\":\"u1000\",\"container\":\"aaa111\",\"name\":\"web\",\"action\":\"stop\",\"state\":\"exited\"}}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let c = DeviceContainer(daemon: "u1000", containerId: "aaa111", name: "web", state: "running")
        let result = try await client.deviceContainerAction(token: "tok", deviceId: deviceId, container: c, action: .stop)
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, path + "/action")
        XCTAssertEqual(fake.calls[0].body?["daemon"] as? String, "u1000")
        XCTAssertEqual(fake.calls[0].body?["container"] as? String, "aaa111")
        XCTAssertEqual(fake.calls[0].body?["action"] as? String, "stop")
        XCTAssertEqual(fake.calls[0].body?["name"] as? String, "web")
        XCTAssertEqual(result.state, "exited")
        XCTAssertEqual(DeviceContainers.doneText(result), "web: Durdu")
    }

    func testActionOkFalseIsAFailure() async {
        let fake = FakeTransport { _ in (200, "{\"ok\":false,\"error\":\"WECOMMANDER konteynerleri korunur.\"}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let c = DeviceContainer(containerId: "aaa111", name: "web", state: "running")
        do {
            _ = try await client.deviceContainerAction(token: "tok", deviceId: deviceId, container: c, action: .restart)
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(DeviceContainers.error(error), "WECOMMANDER konteynerleri korunur.")
        }
    }

    func testLogsRouteAndParsing() async throws {
        let fake = FakeTransport { _ in
            (200, "{\"daemon\":\"system\",\"container\":\"aaa111\",\"name\":\"web\",\"text\":\"2026-12-11T10:00:00Z GET /\\n2026-12-11T10:00:01Z [stderr] Error: boom\\n\",\"lines\":2,\"truncated\":true}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let logs = try await client.deviceContainerLogs(token: "tok", deviceId: deviceId, daemon: "u1000", container: "aaa111", tail: 5000)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, path + "/logs?daemon=u1000&container=aaa111&tail=2000", "tail kept to 2000")
        XCTAssertEqual(logs.name, "web")
        XCTAssertEqual(logs.lines, 2)
        XCTAssertTrue(logs.truncated)
        XCTAssertEqual(DeviceContainers.lines(logs.text).count, 2)
        XCTAssertEqual(DeviceContainers.filterLines(logs.text, query: "ERROR"), ["2026-12-11T10:00:01Z [stderr] Error: boom"])
        XCTAssertEqual(DeviceContainers.filterLines(logs.text, query: "  ").count, 2)
        XCTAssertEqual(DeviceContainers.visibleLog("a\nb\nab\n", query: "a"), "a\nab")
        XCTAssertEqual(DeviceContainers.logsPath(deviceUUID: "d", daemon: "a b", container: "c&d", tail: 0),
                       "/api/devices/d/containers/logs?daemon=a%20b&container=c%26d&tail=1")
        XCTAssertEqual(DeviceContainers.tailChoices, [100, 300, 1000])
        XCTAssertEqual(DeviceContainers.defaultTail, 300)
    }

    func testErrorsInWords() async {
        func failure(_ status: Int, _ body: String) async -> (String, Bool) {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            do {
                _ = try await client.deviceContainers(token: "tok", deviceId: deviceId)
                return ("no error", false)
            } catch {
                return (DeviceContainers.error(error), DeviceContainers.isEmptyState(error))
            }
        }
        let offline = await failure(409, "{\"error\":\"device_offline\"}")
        XCTAssertEqual(offline.0, "Cihaz çevrimdışı.")
        XCTAssertFalse(offline.1)
        let forbidden = await failure(403, "{\"error\":\"forbidden\"}")
        XCTAssertEqual(forbidden.0, "Bu işlem için yönetici yetkisi gerekir.")
        let bad = await failure(400, "{\"error\":\"invalid_request\"}")
        XCTAssertEqual(bad.0, "Geçersiz istek.")
        let mac = await failure(422, "{\"ok\":false,\"error\":\"Konteynerler yalnız Linux cihazlarda okunur.\"}")
        XCTAssertEqual(mac.0, "Konteynerler yalnız Linux cihazlarda okunur.")
        XCTAssertTrue(mac.1, "the agent's refusal is the screen's empty state")
        let old = await failure(404, "")
        XCTAssertEqual(old.0, "Bu sunucu konteyner listesini henüz desteklemiyor.")
    }

    func testABadDeviceIdNeverReachesTheURL() async {
        let fake = FakeTransport { _ in (200, "{}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            _ = try await client.deviceContainers(token: "tok", deviceId: "../../etc")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(DeviceContainers.error(error), "Geçersiz istek.")
        }
        XCTAssertTrue(fake.calls.isEmpty)
    }

    func testTexts() {
        XCTAssertEqual(DeviceContainers.title(device: "web-1"), "Konteynerler — web-1")
        XCTAssertEqual(DeviceContainers.logsTitle("web"), "Loglar — web")
        XCTAssertEqual(DeviceContainers.stateText("running"), "Çalışıyor")
        XCTAssertEqual(DeviceContainers.stateText("exited"), "Durdu")
        XCTAssertEqual(DeviceContainers.stateText("dead"), "Durdu")
        XCTAssertEqual(DeviceContainers.stateText("restarting"), "Yeniden başlıyor")
        XCTAssertEqual(DeviceContainers.stateText("paused"), "Duraklatıldı")
        XCTAssertEqual(DeviceContainers.stateText("created"), "Oluşturuldu")
        XCTAssertEqual(DeviceContainers.stateTone("running"), .good)
        XCTAssertEqual(DeviceContainers.stateTone("exited"), .neutral)
        XCTAssertEqual(DeviceContainers.stateTone("dead"), .bad)
        XCTAssertEqual(DeviceContainers.stateTone("restarting"), .warning)
        XCTAssertEqual(DeviceContainers.healthText("healthy"), "Sağlıklı")
        XCTAssertEqual(DeviceContainers.healthText("unhealthy"), "Sağlıksız")
        XCTAssertEqual(DeviceContainers.healthText("starting"), "Başlıyor")
        XCTAssertNil(DeviceContainers.healthText(nil))
        XCTAssertEqual(DeviceContainers.healthTone("unhealthy"), .bad)
        XCTAssertEqual(DeviceContainers.detailText(DeviceContainer(containerId: "1", name: "w", state: "running",
                                                                   status: "Up 3 hours", ports: "80/tcp", restartCount: 2)),
                       "Up 3 hours · 80/tcp · Yeniden başlatma: 2")
        XCTAssertEqual(DeviceContainers.detailText(DeviceContainer(containerId: "1", name: "w", state: "exited",
                                                                   status: "Exited (0)", restartCount: 0)),
                       "Exited (0)")
        let s = DeviceContainerSummary(total: 6, running: 3, stopped: 1, unhealthy: 1, restarting: 2)
        XCTAssertEqual(DeviceContainers.summaryText(s), "3 çalışıyor · 1 durdu")
        XCTAssertEqual(DeviceContainers.summaryWarning(s), "1 sağlıksız · 2 yeniden başlıyor")
        XCTAssertNil(DeviceContainers.summaryWarning(DeviceContainerSummary(total: 1, running: 1)))
        let observed = DeviceContainers.observedText(Date(timeIntervalSince1970: 0), timeZone: TimeZone(identifier: "UTC")!)
        XCTAssertEqual(observed, "Son okuma: 00:00:00")
        XCTAssertNil(DeviceContainers.observedText(nil))
        XCTAssertEqual(DeviceContainers.notInstalledText, "Bu cihazda Docker kurulu değil.")
        XCTAssertEqual(DeviceContainers.truncatedText, "İlk 500 konteyner gösteriliyor.")
        XCTAssertEqual(DeviceContainers.logsTruncatedText, "Daha eski satırlar kırpıldı.")
    }
}
