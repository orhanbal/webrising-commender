import Foundation
import XCTest
@testable import CenterCore

/// Servisler of an agent device: the three REST routes, tolerant parsing, the
/// filter, search and order, the actions a unit takes, texts, the journal and errors.
final class DeviceServicesTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let path = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/services"

    private let listJSON = """
    {"privilege":"sudo",
     "items":[
      {"unit":"nginx.service","description":"A high performance web server","loadState":"loaded","activeState":"active",
       "subState":"running","unitFileState":"enabled","mainPid":812,"memoryBytes":134217728,"since":1800000000,"restarts":0,"protected":false},
      {"unit":"backup.service","description":"Nightly backup","loadState":"loaded","activeState":"failed","subState":"failed",
       "unitFileState":"disabled","mainPid":null,"memoryBytes":null,"since":1799996400,"restarts":3,"protected":false},
      {"unit":"setup.service","description":"One-shot setup","loadState":"loaded","activeState":"active","subState":"exited",
       "unitFileState":"static","mainPid":0,"since":null,"restarts":null,"protected":false},
      {"unit":"ssh.service","description":"OpenBSD Secure Shell server","loadState":"loaded","activeState":"active",
       "subState":"running","unitFileState":"enabled","mainPid":701,"protected":true},
      {"unit":"cups.service","description":"CUPS Scheduler","loadState":"loaded","activeState":"inactive","subState":"dead",
       "unitFileState":"masked","protected":false},
      {"unit":"ghost.service","description":"ghost.service","loadState":"not-found","activeState":"inactive","subState":"dead",
       "unitFileState":"","protected":false},
      {"unit":"apt-daily.service","description":"Daily apt download activities","loadState":"loaded","activeState":"activating",
       "subState":"start","unitFileState":"static"}
     ],
     "summary":{"total":7,"running":2,"failed":1},"truncated":true,"observedAt":"2026-12-11T10:00:00.000Z"}
    """

    private func list() -> DeviceServiceList {
        DeviceServices.parse(try? JSONSerialization.jsonObject(with: Data(listJSON.utf8)))
    }

    func testListsServicesFromTheDeviceRoute() async throws {
        let json = listJSON
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let list = try await client.deviceServices(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, path)
        XCTAssertEqual(fake.calls[0].auth, "Bearer tok")
        XCTAssertEqual(list.privilege, "sudo")
        XCTAssertTrue(list.canChange)
        XCTAssertTrue(list.truncated)
        XCTAssertEqual(list.summary, DeviceServiceSummary(total: 7, running: 2, failed: 1))
        XCTAssertEqual(list.observedAt, GatewayDates.parse("2026-12-11T10:00:00.000Z"))
        XCTAssertEqual(list.items.count, 7)
        let nginx = list.items[0]
        XCTAssertEqual(nginx.id, "nginx.service")
        XCTAssertEqual(nginx.shortName, "nginx")
        XCTAssertEqual(nginx.description, "A high performance web server")
        XCTAssertEqual(nginx.mainPid, 812)
        XCTAssertEqual(nginx.memoryBytes, 134_217_728)
        XCTAssertEqual(nginx.since, 1_800_000_000)
        XCTAssertTrue(nginx.isRunning)
        XCTAssertFalse(nginx.isProtected)
        XCTAssertNil(list.items[1].mainPid)
        XCTAssertNil(list.items[1].memoryBytes)
        XCTAssertNil(list.items[2].since)
        XCTAssertTrue(list.items[3].isProtected)
    }

    func testParsingToleratesMissingAndOddFields() {
        let list = DeviceServices.parse([
            "privilege": "nobody",
            "items": [
                ["unit": "a.service", "activeState": "ACTIVE", "subState": "Running", "mainPid": "42", "memoryBytes": -1] as [String: Any],
                ["description": "no unit"] as [String: Any],
                "garbage",
            ] as [Any],
        ] as [String: Any])
        XCTAssertEqual(list.privilege, "", "an unknown privilege is no privilege")
        XCTAssertFalse(list.canChange)
        XCTAssertEqual(list.items.map(\.unit), ["a.service"])
        XCTAssertEqual(list.items[0].activeState, "active")
        XCTAssertEqual(list.items[0].subState, "running")
        XCTAssertEqual(list.items[0].mainPid, 42)
        XCTAssertNil(list.items[0].memoryBytes)
        XCTAssertEqual(list.summary, DeviceServiceSummary(total: 1, running: 1, failed: 0), "counted from the rows")
        XCTAssertFalse(list.truncated)
        XCTAssertNil(list.observedAt)
        XCTAssertTrue(DeviceServices.parse(nil).items.isEmpty)
        XCTAssertEqual(DeviceService(unit: "x", activeState: "active").shortName, "x")
        XCTAssertEqual(DeviceService(unit: "getty@tty1.service", activeState: "active").shortName, "getty@tty1")
    }

    func testFilterSearchAndOrder() {
        let items = list().items
        XCTAssertEqual(DeviceServices.visible(items, filter: .all, query: "").map(\.unit),
                       ["backup.service", "nginx.service", "ssh.service", "apt-daily.service", "cups.service", "setup.service"],
                       "failed first, then running, then the rest by name; not-found hidden")
        XCTAssertEqual(DeviceServices.visible(items, filter: .running, query: "").map(\.unit), ["nginx.service", "ssh.service"])
        XCTAssertEqual(DeviceServices.visible(items, filter: .failed, query: "").map(\.unit), ["backup.service"])
        XCTAssertEqual(DeviceServices.visible(items, filter: .stopped, query: "").map(\.unit), ["cups.service"])
        XCTAssertEqual(DeviceServices.visible(items, filter: .all, query: "WEB SERVER").map(\.unit), ["nginx.service"],
                       "the description matches, case-insensitive")
        XCTAssertEqual(DeviceServices.visible(items, filter: .all, query: "gho").map(\.unit), [],
                       "a not-found unit needs its exact name")
        XCTAssertEqual(DeviceServices.visible(items, filter: .all, query: "ghost").map(\.unit), ["ghost.service"])
        XCTAssertEqual(DeviceServices.visible(items, filter: .all, query: " Ghost.Service ").map(\.unit), ["ghost.service"])
        XCTAssertEqual(DeviceServiceFilter.allCases.map(\.title), ["Tümü", "Çalışan", "Hatalı", "Durmuş"])
    }

    func testActionsForEachUnit() {
        let byUnit = Dictionary(uniqueKeysWithValues: list().items.map { ($0.unit, $0) })
        func actions(_ unit: String, privilege: String = "root", canAct: Bool = true) -> [DeviceServiceAction] {
            DeviceServices.actions(for: byUnit[unit]!, privilege: privilege, canAct: canAct)
        }
        XCTAssertEqual(actions("nginx.service"), [.stop, .restart, .disable])
        XCTAssertEqual(actions("backup.service"), [.start, .enable])
        XCTAssertEqual(actions("setup.service"), [.stop, .restart], "active (exited), static: no boot action")
        XCTAssertEqual(actions("ssh.service"), [], "protected")
        XCTAssertEqual(actions("cups.service"), [], "a masked unit cannot start")
        XCTAssertEqual(actions("ghost.service"), [])
        XCTAssertEqual(actions("apt-daily.service"), [.stop, .restart])
        XCTAssertEqual(actions("nginx.service", privilege: ""), [], "the agent cannot change services")
        XCTAssertEqual(actions("nginx.service", canAct: false), [], "a viewer")
        XCTAssertTrue(DeviceServices.canAct(role: nil))
        XCTAssertTrue(DeviceServices.canAct(role: "owner"))
        XCTAssertFalse(DeviceServices.canAct(role: "viewer"))
        XCTAssertEqual(DeviceServiceAction.stop.title, "Durdur")
        XCTAssertEqual(DeviceServiceAction.enable.title, "Açılışta başlat")
        XCTAssertEqual(DeviceServiceAction.disable.title, "Açılışta başlatma")
        let r = DeviceServiceActionRequest(service: byUnit["nginx.service"]!, action: .restart)
        XCTAssertEqual(r.title, "Yeniden başlat: nginx.service?")
        XCTAssertEqual(r.text, "Bu servis yeniden başlatılacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServiceAction.stop.confirmText, "Bu servis durdurulacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServiceAction.start.confirmText, "Bu servis başlatılacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServiceAction.disable.confirmText, "Bu servis açılışta başlamayacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServiceAction.enable.confirmText, "Bu servis açılışta başlayacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServiceAction.disable.confirmTitle("a.service"), "Açılışta başlatma: a.service?")
    }

    func testActionSendsTheFullUnitAndAction() async throws {
        let fake = FakeTransport { _ in
            (200, "{\"ok\":true,\"data\":{\"ok\":true,\"unit\":\"nginx.service\",\"action\":\"stop\",\"command\":\"systemctl stop nginx.service\",\"activeState\":\"inactive\",\"subState\":\"dead\",\"unitFileState\":\"enabled\",\"output\":\"\"}}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let s = DeviceService(unit: "nginx.service", activeState: "active", subState: "running")
        let result = try await client.deviceServiceAction(token: "tok", deviceId: deviceId, service: s, action: .stop)
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, path + "/action")
        XCTAssertEqual(fake.calls[0].body?["unit"] as? String, "nginx.service")
        XCTAssertEqual(fake.calls[0].body?["action"] as? String, "stop")
        XCTAssertEqual(result.activeState, "inactive")
        XCTAssertEqual(DeviceServices.doneText(result), "nginx.service: Durmuş")
        XCTAssertEqual(DeviceServices.doneText(DeviceServiceActionResult(unit: "a.service", action: "enable", activeState: "active",
                                                                         subState: "running", unitFileState: "enabled")),
                       "a.service: Çalışıyor · Açılışta başlar")
    }

    func testActionOkFalseIsAFailure() async {
        let fake = FakeTransport { _ in (200, "{\"ok\":true,\"data\":{\"ok\":false,\"output\":\"Unit nginx.service not loaded.\"}}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let s = DeviceService(unit: "nginx.service", activeState: "inactive")
        do {
            _ = try await client.deviceServiceAction(token: "tok", deviceId: deviceId, service: s, action: .start)
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(DeviceServices.error(error), "Unit nginx.service not loaded.")
        }
    }

    func testLogsRouteParsingAndLines() async throws {
        let body = """
        {"observedAt":"2026-12-11T10:00:05Z","source":"journal","order":"newest_first","matched":3,"returned":3,"truncated":true,
         "entries":[
          {"time":"2026-12-11T10:00:02Z","level":"error","unit":"nginx.service","message":"bind() failed"},
          {"time":"2026-12-11T10:00:01Z","level":"warning","unit":"nginx.service","message":"Retrying"},
          {"time":"2026-12-10T09:00:00Z","level":"info","unit":"nginx.service","message":"Started nginx"}
         ],
         "repeated":[{"count":14,"sample":"connection reset"},{"count":2}],
         "limitations":["time window: last 60 minutes"]}
        """
        let fake = FakeTransport { _ in (200, body) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let logs = try await client.deviceServiceLogs(token: "tok", deviceId: deviceId, unit: "nginx.service",
                                                      sinceMinutes: 99999, limit: 5000, level: .warning)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, path + "/logs?unit=nginx.service&sinceMinutes=10080&limit=1000&level=warning")
        XCTAssertEqual(logs.entries.map(\.message), ["Started nginx", "Retrying", "bind() failed"], "oldest first")
        XCTAssertEqual(logs.entries.map(\.id), [0, 1, 2])
        XCTAssertTrue(logs.truncated)
        XCTAssertEqual(logs.matched, 3)
        XCTAssertEqual(logs.repeated, [DeviceServiceLogRepeat(id: 0, count: 14, sample: "connection reset")])
        XCTAssertEqual(DeviceServices.repeatText(logs.repeated[0]), "Tekrarlanan: 14× connection reset")
        XCTAssertEqual(logs.limitations, ["time window: last 60 minutes"])

        let utc = TimeZone(identifier: "UTC")!
        let now = GatewayDates.parse("2026-12-11T12:00:00Z")!
        XCTAssertEqual(DeviceServices.logTimeText(logs.entries[2].time, now: now, timeZone: utc), "10:00:02")
        XCTAssertEqual(DeviceServices.logTimeText(logs.entries[0].time, now: now, timeZone: utc), "10.12.2026 09:00:00",
                       "the date for a line older than today")
        XCTAssertEqual(DeviceServices.logTimeText(nil), "")
        XCTAssertEqual(DeviceServices.lineText(logs.entries[2], now: now, timeZone: utc), "10:00:02 [error] bind() failed")
        XCTAssertEqual(DeviceServices.lineText(logs.entries[0], now: now, timeZone: utc), "10.12.2026 09:00:00 Started nginx")
        XCTAssertEqual(DeviceServices.filterEntries(logs.entries, query: "RETRY").map(\.message), ["Retrying"])
        XCTAssertEqual(DeviceServices.filterEntries(logs.entries, query: "  ").count, 3)
        XCTAssertEqual(DeviceServices.copyText(Array(logs.entries.suffix(2)), now: now, timeZone: utc),
                       "10:00:01 [warning] Retrying\n10:00:02 [error] bind() failed")
        XCTAssertEqual(DeviceServices.levelTone("error"), .bad)
        XCTAssertEqual(DeviceServices.levelTone("warning"), .warning)
        XCTAssertEqual(DeviceServices.levelTone("info"), .neutral)

        XCTAssertEqual(DeviceServices.logsPath(deviceUUID: "d", unit: "a b&c.service", sinceMinutes: 0, limit: 0),
                       "/api/devices/d/services/logs?unit=a%20b%26c.service&sinceMinutes=1&limit=1")
        XCTAssertEqual(DeviceServices.logsPath(deviceUUID: "d", unit: "x\\x2dy.service", sinceMinutes: 60, level: .error),
                       "/api/devices/d/services/logs?unit=x%5Cx2dy.service&sinceMinutes=60&limit=200&level=error")
        XCTAssertEqual(DeviceServices.windowChoices, [15, 60, 1440, 10080])
        XCTAssertEqual(DeviceServices.defaultWindow, 60)
        XCTAssertEqual(DeviceServices.windowChoices.map { DeviceServices.windowText($0) },
                       ["Son 15 dk", "Son 1 saat", "Son 24 saat", "Son 7 gün"])
        XCTAssertEqual(DeviceServiceLogLevel.allCases.map(\.title), ["Tümü", "Hata", "Uyarı ve üstü"])
        XCTAssertEqual(DeviceServiceLogLevel.allCases.map(\.query), [nil, "error", "warning"])
    }

    func testLogTimesAndOrder() {
        let oldest = DeviceServices.parseLogs(["order": "oldest_first", "entries": [
            ["time": 1_800_000_000, "level": "INFO", "message": "a"] as [String: Any],
            ["time": 1_800_000_001_000, "message": "b"] as [String: Any],
            ["time": "nonsense", "message": "c"] as [String: Any],
            "garbage",
        ] as [Any]] as [String: Any])
        XCTAssertEqual(oldest.entries.map(\.message), ["a", "b", "c"], "kept as sent when already oldest first")
        XCTAssertEqual(oldest.entries[0].time, Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertEqual(oldest.entries[0].level, "info")
        XCTAssertEqual(oldest.entries[1].time, Date(timeIntervalSince1970: 1_800_000_001), "milliseconds")
        XCTAssertNil(oldest.entries[2].time)
        XCTAssertEqual(oldest.matched, 3)
        XCTAssertFalse(oldest.truncated)
    }

    func testErrorsInWords() async {
        func failure(_ status: Int, _ body: String) async -> (String, Bool) {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            do {
                _ = try await client.deviceServices(token: "tok", deviceId: deviceId)
                return ("no error", false)
            } catch {
                return (DeviceServices.error(error), DeviceServices.isEmptyState(error))
            }
        }
        let offline = await failure(409, "{\"error\":\"device_offline\"}")
        XCTAssertEqual(offline.0, "Cihaz çevrimdışı.")
        XCTAssertFalse(offline.1)
        let forbidden = await failure(403, "{\"error\":\"forbidden\"}")
        XCTAssertEqual(forbidden.0, "Bu işlem için yönetici yetkisi gerekir.")
        let bad = await failure(400, "{\"error\":\"invalid_request\"}")
        XCTAssertEqual(bad.0, "Geçersiz istek.")
        let mac = await failure(422, "{\"ok\":false,\"error\":\"Servisler yalnız systemd kullanan Linux cihazlarda okunur.\"}")
        XCTAssertEqual(mac.0, "Servisler yalnız systemd kullanan Linux cihazlarda okunur.")
        XCTAssertTrue(mac.1, "the agent's refusal is the screen's empty state")
        let old = await failure(404, "")
        XCTAssertEqual(old.0, "Bu sunucu servis listesini henüz desteklemiyor.")
    }

    func testABadDeviceIdNeverReachesTheURL() async {
        let fake = FakeTransport { _ in (200, "{}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            _ = try await client.deviceServiceLogs(token: "tok", deviceId: "../../etc", unit: "a.service")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(DeviceServices.error(error), "Geçersiz istek.")
        }
        XCTAssertTrue(fake.calls.isEmpty)
    }

    func testTexts() {
        XCTAssertEqual(DeviceServices.title(device: "web-1"), "Servisler — web-1")
        XCTAssertEqual(DeviceServices.logsTitle("nginx.service"), "Loglar — nginx.service")
        XCTAssertEqual(DeviceServices.stateText("active", "running"), "Çalışıyor")
        XCTAssertEqual(DeviceServices.stateText("active", "exited"), "Etkin")
        XCTAssertEqual(DeviceServices.stateText("failed", "failed"), "Hatalı")
        XCTAssertEqual(DeviceServices.stateText("reloading"), "Geçişte")
        XCTAssertEqual(DeviceServices.stateText("inactive", "dead"), "Durmuş")
        XCTAssertEqual(DeviceServices.stateTone("active", "running"), .good)
        XCTAssertEqual(DeviceServices.stateTone("active", "exited"), .goodMuted)
        XCTAssertEqual(DeviceServices.stateTone("failed"), .bad)
        XCTAssertEqual(DeviceServices.stateTone("activating"), .warning)
        XCTAssertEqual(DeviceServices.stateTone("inactive"), .neutral)
        XCTAssertEqual(DeviceServices.bootText("enabled"), "Açılışta başlar")
        XCTAssertEqual(DeviceServices.bootText("disabled"), "Açılışta başlamaz")
        XCTAssertEqual(DeviceServices.bootText("masked"), "Maskeli")
        XCTAssertNil(DeviceServices.bootText("static"))
        XCTAssertEqual(DeviceServices.protectedText, "Korunan")

        XCTAssertEqual(DeviceServices.durationText(45), "45 sn")
        XCTAssertEqual(DeviceServices.durationText(300), "5 dk")
        XCTAssertEqual(DeviceServices.durationText(7200), "2 sa")
        XCTAssertEqual(DeviceServices.durationText(3 * 86400 + 5), "3 gün")
        XCTAssertEqual(DeviceServices.durationText(-5), "0 sn")

        let now = Date(timeIntervalSince1970: 1_800_000_300)
        let items = list().items
        XCTAssertEqual(DeviceServices.detailText(items[0], now: now), "PID 812 · 128 MB · 5 dk önce başladı")
        XCTAssertEqual(DeviceServices.detailText(items[1], now: now), "1 sa önce değişti · Yeniden başlatma: 3")
        XCTAssertEqual(DeviceServices.detailText(items[2], now: now), "", "PID 0 and no time: nothing")

        let s = DeviceServiceSummary(total: 140, running: 12, failed: 2)
        XCTAssertEqual(DeviceServices.summaryText(s), "12 çalışıyor · 140 servis")
        XCTAssertEqual(DeviceServices.summaryFailed(s), "2 hatalı")
        XCTAssertNil(DeviceServices.summaryFailed(DeviceServiceSummary(total: 1, running: 1)))
        let observed = DeviceServices.observedText(Date(timeIntervalSince1970: 0), timeZone: TimeZone(identifier: "UTC")!)
        XCTAssertEqual(observed, "Son okuma: 00:00:00")
        XCTAssertEqual(DeviceServices.truncatedText, "İlk 1000 servis gösteriliyor.")
        XCTAssertEqual(DeviceServices.noPrivilegeText, "Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.")
        XCTAssertEqual(DeviceServices.logsTruncatedText, "Daha eski kayıtlar gösterilmiyor.")
    }

    // MARK: a shared SSH server

    private let targetId = "ssh-26efd902ceb5c86a54ec6b36"

    func testSshServerUsesItsOwnRoutes() async throws {
        let json = listJSON
        let logsJSON = #"{"order":"newest_first","matched":2,"returned":2,"truncated":false,"entries":[{"time":"2026-12-11T10:00:02Z","level":"error","unit":"nginx.service","message":"b"},{"time":"2026-12-11T10:00:01Z","level":"info","unit":"nginx.service","message":"a"}],"repeated":[],"limitations":[]}"#
        let fake = FakeTransport { request in
            request.url!.path.hasSuffix("/action")
                ? (200, #"{"ok":true,"data":{"ok":true,"unit":"nginx.service","action":"restart","activeState":"active"}}"#)
                : request.url!.path.hasSuffix("/logs") ? (200, logsJSON) : (200, json)
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let subject = ServerSubject.ssh(targetId: targetId, name: "db")
        let list = try await client.services(token: "tok", subject: subject)
        XCTAssertEqual(list.items.count, 7)
        let s = DeviceService(unit: "nginx.service", activeState: "active", subState: "running")
        let done = try await client.serviceAction(token: "tok", subject: subject, service: s, action: .restart)
        XCTAssertEqual(done.activeState, "active")
        let logs = try await client.serviceLogs(token: "tok", subject: subject, unit: "nginx.service",
                                                sinceMinutes: 60, limit: 200, level: .error)
        XCTAssertEqual(logs.entries.map { $0.message }, ["a", "b"], "oldest first, like a device")
        XCTAssertEqual(fake.calls.map { $0.path }, [
            "/api/ssh-targets/\(targetId)/services",
            "/api/ssh-targets/\(targetId)/services/action",
            "/api/ssh-targets/\(targetId)/services/logs?unit=nginx.service&sinceMinutes=60&limit=200&level=error",
        ])
        XCTAssertEqual(fake.calls[1].body?["unit"] as? String, "nginx.service")
        XCTAssertEqual(DeviceServices.logsPath(base: "/api/ssh-targets/" + targetId, unit: "a b.service", sinceMinutes: 0, limit: 5000),
                       "/api/ssh-targets/\(targetId)/services/logs?unit=a%20b.service&sinceMinutes=1&limit=1000")
        XCTAssertEqual(DeviceServices.logsPath(deviceUUID: "d", unit: "u", sinceMinutes: 60),
                       DeviceServices.logsPath(base: "/api/devices/d", unit: "u", sinceMinutes: 60))
        // The device route keeps its path.
        _ = try await client.deviceServices(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls.last?.path, path)
    }

    func testReadOnlyServerOffersNoActions() {
        let nginx = DeviceService(unit: "nginx.service", activeState: "active", subState: "running", unitFileState: "enabled")
        let shared = ServerSubject.ssh(targetId: targetId, name: "db")
        let readonly = shared.withReadonly(true)
        XCTAssertEqual(DeviceServices.actions(for: nginx, privilege: "sudo", role: "owner", subject: shared), [.stop, .restart, .disable])
        XCTAssertEqual(DeviceServices.actions(for: nginx, privilege: "sudo", role: "owner", subject: readonly), [])
        XCTAssertEqual(DeviceServices.actions(for: nginx, privilege: "sudo", role: "viewer", subject: shared), [])
        XCTAssertEqual(DeviceServices.actions(for: nginx, privilege: "sudo", role: nil,
                                              subject: .device(id: deviceId, name: "web")), [.stop, .restart, .disable])
        XCTAssertEqual(DeviceServices.subjectEmptyText(shared), "Bu sunucuda servis yok.")
        XCTAssertEqual(DeviceServices.subjectEmptyText(.device(id: deviceId, name: "web")), DeviceServices.emptyText)
        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(shared),
                       "Değişiklik için SSH kullanıcısının root ya da şifresiz sudo yetkisi olmalı.")
        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(.device(id: deviceId, name: "web")), DeviceServices.noPrivilegeText)
    }

    func testSshServerErrorsInWords() async {
        func failure(_ status: Int, _ body: String, ssh: Bool = true, logs: Bool = false) async -> String {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            let subject: ServerSubject = ssh ? .ssh(targetId: targetId, name: "db") : .device(id: deviceId, name: "web")
            do {
                if logs {
                    _ = try await client.serviceLogs(token: "tok", subject: subject, unit: "a.service")
                } else {
                    _ = try await client.services(token: "tok", subject: subject)
                }
                return "no error"
            } catch {
                return DeviceServices.error(error, subject: subject)
            }
        }
        let gone = await failure(404, #"{"ok":false,"error":"Target not found.","code":"target_not_found"}"#)
        XCTAssertEqual(gone, "Bu sunucu bulunamadı ya da paylaşılmıyor.")
        let offline = await failure(409, #"{"ok":false,"error":"The computer is offline.","code":"connector_offline"}"#)
        XCTAssertEqual(offline, "Bu sunucuya bağlanan bilgisayar çevrimdışı.")
        let readonly = await failure(422, #"{"ok":false,"error":"This server is read-only for AI.","code":"readonly_preset"}"#)
        XCTAssertEqual(readonly, "This server is read-only for AI.")
        // The journal over SSH: the same sentences.
        let logsGone = await failure(404, #"{"ok":false,"error":"Target not found."}"#, logs: true)
        XCTAssertEqual(logsGone, "Bu sunucu bulunamadı ya da paylaşılmıyor.")
        let logsOffline = await failure(409, #"{"ok":false,"error":"The computer is offline.","code":"connector_offline"}"#, logs: true)
        XCTAssertEqual(logsOffline, "Bu sunucuya bağlanan bilgisayar çevrimdışı.")
        let device404 = await failure(404, "", ssh: false)
        XCTAssertEqual(device404, "Bu sunucu servis listesini henüz desteklemiyor.")
    }

    /// A Windows device's answer: Service Control Manager services in systemd's words.
    private let windowsJSON = """
    {"privilege":"admin",
     "items":[
      {"unit":"Spooler","description":"Print Spooler","loadState":"loaded","activeState":"active","subState":"running",
       "unitFileState":"enabled","mainPid":2844,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
      {"unit":"wuauserv","description":"Windows Update","loadState":"loaded","activeState":"inactive","subState":"stopped",
       "unitFileState":"manual","mainPid":null,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
      {"unit":"EventLog","description":"Windows Event Log","loadState":"loaded","activeState":"active","subState":"running",
       "unitFileState":"enabled","mainPid":1520,"protected":true},
      {"unit":"Fax","description":"Fax","loadState":"loaded","activeState":"inactive","subState":"paused",
       "unitFileState":"disabled","protected":false},
      {"unit":"BITS","description":"Background Intelligent Transfer Service","loadState":"loaded","activeState":"activating",
       "subState":"start-pending","unitFileState":"enabled","mainPid":1200,"protected":false}
     ],
     "summary":{"total":5,"running":2,"failed":0},"truncated":false}
    """

    func testWindowsDevice() throws {
        let list = DeviceServices.parse(try JSONSerialization.jsonObject(with: Data(windowsJSON.utf8)))
        XCTAssertEqual(list.privilege, "admin")
        XCTAssertTrue(list.canChange)
        XCTAssertTrue(list.isWindows)
        XCTAssertFalse(self.list().isWindows)
        let plain = DeviceServices.parse(["privilege": "", "items": [["unit": "Spooler", "activeState": "active"]]] as [String: Any])
        XCTAssertFalse(plain.canChange)
        XCTAssertFalse(plain.isWindows, "without administrator rights only the platform says Windows (a Mac's labels have no .service either)")
        XCTAssertTrue(ServerSubject.device(id: deviceId, name: "pc", platform: "windows").isWindows)
        XCTAssertFalse(ServerSubject.device(id: deviceId, name: "mac", platform: "darwin").isWindows)
        XCTAssertFalse(ServerSubject.device(id: deviceId, name: "web").isWindows)
        XCTAssertTrue(ServerSubject(fleetItem: FleetItem(id: deviceId, name: "pc", platform: "windows", online: true)).isWindows)
        XCTAssertTrue(ServerSubject.device(id: deviceId, name: "pc", platform: "windows").withReadonly(true).isWindows)

        func item(_ unit: String) -> DeviceService { list.items.first { $0.unit == unit }! }
        let spooler = item("Spooler"), manual = item("wuauserv"), eventLog = item("EventLog")
        let fax = item("Fax"), bits = item("BITS")
        XCTAssertEqual(spooler.shortName, "Spooler")
        XCTAssertEqual(DeviceServices.visible(list.items, filter: .all, query: "spool").map(\.unit), ["Spooler"])
        XCTAssertEqual(DeviceServices.visible(list.items, filter: .all, query: "windows update").map(\.unit), ["wuauserv"])
        XCTAssertEqual(DeviceServices.visible(list.items, filter: .running, query: "").map(\.unit), ["EventLog", "Spooler"])
        XCTAssertEqual(DeviceServices.visible(list.items, filter: .stopped, query: "").map(\.unit), ["Fax", "wuauserv"])

        XCTAssertEqual(DeviceServices.actions(for: spooler, privilege: "admin"), [.stop, .restart, .disable])
        XCTAssertEqual(DeviceServices.actions(for: manual, privilege: "admin"), [.start, .enable, .disable])
        XCTAssertEqual(DeviceServices.actions(for: fax, privilege: "admin"), [.start, .enable])
        XCTAssertEqual(DeviceServices.actions(for: bits, privilege: "admin"), [.stop, .restart, .disable])
        XCTAssertEqual(DeviceServices.actions(for: eventLog, privilege: "admin"), [])
        XCTAssertEqual(DeviceServices.actions(for: manual, privilege: ""), [])
        XCTAssertEqual(DeviceServices.actions(for: manual, privilege: "admin", canAct: false), [])

        XCTAssertEqual(DeviceServices.stateText(manual), "Durmuş")
        XCTAssertEqual(DeviceServices.stateText(fax), "Duraklatıldı")
        XCTAssertEqual(DeviceServices.stateTone(fax), .neutral)
        XCTAssertEqual(DeviceServices.stateText(bits), "Geçişte")
        XCTAssertEqual(DeviceServices.stateTone(bits), .warning)

        XCTAssertEqual(DeviceServices.bootText("enabled", windows: true), "Otomatik başlar")
        XCTAssertEqual(DeviceServices.bootText("manual", windows: true), "Elle başlatılır")
        XCTAssertEqual(DeviceServices.bootText("disabled", windows: true), "Devre dışı")
        XCTAssertNil(DeviceServices.bootText("masked", windows: true))
        XCTAssertNil(DeviceServices.bootText("static", windows: true))
        XCTAssertEqual(DeviceServices.bootTone("masked", windows: true), .neutral)

        XCTAssertEqual(DeviceServiceAction.enable.title(windows: true), "Otomatik başlat")
        XCTAssertEqual(DeviceServiceAction.disable.title(windows: true), "Devre dışı bırak")
        XCTAssertEqual(DeviceServiceAction.enable.title(windows: false), "Açılışta başlat")
        XCTAssertEqual(DeviceServiceAction.stop.title(windows: true), "Durdur")
        let ask = DeviceServiceActionRequest(service: manual, action: .disable, windows: true)
        XCTAssertEqual(ask.title, "Devre dışı bırak: wuauserv?")
        XCTAssertEqual(ask.text, "Bu servis devre dışı bırakılacak; elle de başlatılamayacak. Bu işlem kayda geçer.")
        XCTAssertEqual(ask.buttonTitle, "Devre dışı bırak")
        let enable = DeviceServiceActionRequest(service: manual, action: .enable, windows: true)
        XCTAssertEqual(enable.title, "Otomatik başlat: wuauserv?")
        XCTAssertEqual(enable.text, "Bu servis Windows açılışında otomatik başlayacak. Bu işlem kayda geçer.")
        XCTAssertEqual(DeviceServices.doneText(DeviceServiceActionResult(unit: "wuauserv", action: "enable", activeState: "inactive",
                                                                         subState: "stopped", unitFileState: "enabled"), windows: true),
                       "wuauserv: Durmuş · Otomatik başlar")

        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(.device(id: deviceId, name: "pc"), windows: true),
                       "Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur.")
        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(.device(id: deviceId, name: "pc", platform: "windows")),
                       "Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur.")
        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(.device(id: deviceId, name: "web")),
                       "Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.")

        XCTAssertEqual(DeviceServices.logsTitle("Spooler"), "Olay Günlüğü — Spooler")
        XCTAssertEqual(DeviceServices.logsTitle("nginx.service"), "Loglar — nginx.service")
        XCTAssertEqual(DeviceServices.logsSubtitle("Spooler"), "Windows Olay Günlüğü (Sistem ve Uygulama) kayıtları.")
        XCTAssertNil(DeviceServices.logsSubtitle("nginx.service"))
        XCTAssertEqual(DeviceServices.logsPath(deviceUUID: "d", unit: "Spooler", sinceMinutes: 60),
                       "/api/devices/d/services/logs?unit=Spooler&sinceMinutes=60&limit=200")
        XCTAssertEqual(DeviceServices.actionBody(unit: "Spooler", action: .enable) as? [String: String],
                       ["unit": "Spooler", "action": "enable"])
    }
    private let macosJSON = """
    {"privilege":"sudo",
     "items":[
      {"unit":"com.apple.logd","description":"logd","loadState":"loaded","activeState":"active","subState":"running",
       "unitFileState":"static","mainPid":345,"memoryBytes":null,"since":null,"restarts":null,"protected":true},
      {"unit":"homebrew.mxcl.postgresql@16","description":"postgres","loadState":"loaded","activeState":"active",
       "subState":"running","unitFileState":"enabled","mainPid":870,"protected":false},
      {"unit":"org.nginx.nginx","description":"nginx","loadState":"loaded","activeState":"failed","subState":"exited-78",
       "unitFileState":"enabled","mainPid":null,"protected":false},
      {"unit":"com.example.off","description":"com.example.off","loadState":"not-loaded","activeState":"inactive",
       "subState":"stopped","unitFileState":"disabled","protected":false}
     ],
     "summary":{"total":4,"running":2,"failed":1},"truncated":false}
    """

    func testMacosDevice() throws {
        let list = DeviceServices.parse(try JSONSerialization.jsonObject(with: Data(macosJSON.utf8)))
        XCTAssertEqual(list.privilege, "sudo")
        XCTAssertTrue(list.canChange)
        XCTAssertFalse(list.isWindows, "dotted launchd labels never make it a Windows device")
        XCTAssertTrue(list.isMacos)
        XCTAssertFalse(self.list().isMacos)
        XCTAssertTrue(ServerSubject.device(id: deviceId, name: "mac", platform: "macos").isMacos)
        XCTAssertTrue(ServerSubject.device(id: deviceId, name: "mac", platform: "darwin").isMacos)
        XCTAssertFalse(ServerSubject.device(id: deviceId, name: "mac", platform: "macos").isWindows)
        XCTAssertFalse(ServerSubject.device(id: deviceId, name: "pc", platform: "windows").isMacos)

        func item(_ unit: String) -> DeviceService { list.items.first { $0.unit == unit }! }
        let nginx = item("org.nginx.nginx"), logd = item("com.apple.logd"), off = item("com.example.off")
        XCTAssertEqual(nginx.shortName, "org.nginx.nginx", "labels are shown as they are")
        XCTAssertEqual(DeviceServices.stateText(nginx), "Hatalı")
        XCTAssertEqual(DeviceServices.actions(for: logd, privilege: "sudo"), [], "Apple's daemons are protected")
        XCTAssertEqual(DeviceServices.actions(for: off, privilege: "sudo"), [.start, .enable])
        XCTAssertEqual(DeviceServices.bootText("enabled", windows: list.isWindows), "Açılışta başlar")
        XCTAssertNil(DeviceServices.bootText("static", windows: list.isWindows))
        XCTAssertEqual(DeviceServiceAction.enable.title(windows: list.isWindows), "Açılışta başlat")
        XCTAssertEqual(DeviceServiceAction.disable.title(windows: list.isWindows), "Açılışta başlatma")
        XCTAssertEqual(DeviceServices.subjectNoPrivilegeText(.device(id: deviceId, name: "mac", platform: "macos"), windows: list.isWindows),
                       "Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.")

        let mac = ServerSubject.device(id: deviceId, name: "mac", platform: "macos")
        XCTAssertEqual(DeviceServices.logsTitle("org.nginx.nginx", platform: DeviceServices.logsPlatform(mac)),
                       "Birleşik Günlük — org.nginx.nginx")
        XCTAssertEqual(DeviceServices.logsTitle("org.nginx.nginx"), "Birleşik Günlük — org.nginx.nginx", "a dotted label without a platform")
        XCTAssertEqual(DeviceServices.logsSubtitle("org.nginx.nginx", platform: "macos"), "macOS birleşik günlük kayıtları.")
        XCTAssertEqual(DeviceServices.logSource("nginx", platform: "darwin"), .unifiedLog)
        XCTAssertEqual(DeviceServices.logSource("Spooler"), .eventLog)
        XCTAssertEqual(DeviceServices.logSource("nginx.service"), .journal)
        XCTAssertEqual(DeviceServices.logSource("cron", platform: "linux"), .journal)
        XCTAssertEqual(DeviceServices.logsTitle("nginx.service", platform: DeviceServices.logsPlatform(.ssh(targetId: "ssh-0123456789abcdef01234567", name: "web"))),
                       "Loglar — nginx.service")
        XCTAssertFalse(DeviceServices.isWindowsServiceName("org.nginx.nginx"))
        XCTAssertTrue(DeviceServices.isWindowsServiceName("Spooler"))
        XCTAssertEqual(DeviceServices.logsPath(deviceUUID: "d", unit: "org.nginx.nginx", sinceMinutes: 60),
                       "/api/devices/d/services/logs?unit=org.nginx.nginx&sinceMinutes=60&limit=200")
        XCTAssertEqual(DeviceServices.actionBody(unit: "org.nginx.nginx", action: .disable) as? [String: String],
                       ["unit": "org.nginx.nginx", "action": "disable"])
        L.use("en")
        XCTAssertEqual(DeviceServices.logsTitle("org.nginx.nginx", platform: "macos"), "Unified Log — org.nginx.nginx")
        XCTAssertEqual(DeviceServices.logsSubtitle("org.nginx.nginx", platform: "macos"), "Entries from the macOS unified log.")
    }
}
