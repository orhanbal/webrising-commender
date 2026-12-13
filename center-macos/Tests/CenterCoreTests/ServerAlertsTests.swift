import Foundation
import XCTest
@testable import CenterCore

/// Alarmlar: parsing, rule texts, order, the 30 s poll's diff, the
/// notification filter (minimum severity, mutes) and the request bodies.
final class ServerAlertsTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private let alertId = "11111111-2222-4333-8444-555555555555"
    private let base = Date(timeIntervalSince1970: 1_800_000_000)

    private func alert(_ id: String, rule: String = "disk_full", severity: String = "critical", state: String = "open",
                       opened: TimeInterval = 0, updated: TimeInterval? = nil, resolved: TimeInterval? = nil,
                       value: Double? = 92, subject: String = "", deviceId: String? = nil) -> ServerAlert {
        ServerAlert(id: id, deviceId: deviceId ?? self.deviceId, targetName: "venture", rule: rule, subject: subject,
                    severity: severity, state: state, openedAt: base.addingTimeInterval(opened),
                    resolvedAt: resolved.map { base.addingTimeInterval($0) }, value: value,
                    updatedAt: base.addingTimeInterval(updated ?? resolved ?? opened))
    }

    private func list(_ items: [ServerAlert], _ observed: String) -> ServerAlertList {
        ServerAlertList(items: items, observedAt: observed)
    }

    // MARK: parsing

    func testParsesListAndSettings() throws {
        let json = """
        {"items":[{"id":"\(alertId)","deviceId":"\(deviceId)","sshTargetId":null,"targetName":"venture","rule":"disk_full",
          "subject":"/","severity":"critical","state":"acknowledged","openedAt":"2026-12-12T10:00:00.000Z",
          "acknowledgedAt":"2026-12-12T10:05:00.000Z","acknowledgedBy":"ali@example.com","resolvedAt":null,"value":92.4,
          "message":"Disk %92 dolu","updatedAt":"2026-12-12T10:05:00.000Z"}],
         "observedAt":"2026-12-12T10:06:00.000Z"}
        """
        let parsed = try GatewayDates.decoder().decode(ServerAlertList.self, from: Data(json.utf8))
        XCTAssertEqual(parsed.observedAt, "2026-12-12T10:06:00.000Z")
        XCTAssertEqual(parsed.items.count, 1)
        let item = parsed.items[0]
        XCTAssertEqual(item.name, "venture")
        XCTAssertEqual(item.acknowledgedBy, "ali@example.com")
        XCTAssertTrue(item.isOpen)
        XCTAssertTrue(item.isCritical)
        XCTAssertEqual(item.value, 92.4)

        let settingsJSON = """
        {"rules":[{"rule":"disk_full","severity":"critical","kind":"percent","enabled":true,"threshold":90,"clearBelow":85,
                   "samples":3,"source":"workspace"}],
         "targets":[{"kind":"agent","deviceId":"\(deviceId)","sshTargetId":null,"name":"venture",
                     "rules":[{"rule":"disk_full","severity":"critical","kind":"percent","enabled":true,"threshold":95,
                               "clearBelow":90,"samples":3,"source":"target"}],"mutedUntil":"2099-01-01T00:00:00.000Z"}],
         "mutes":[{"id":"\(alertId)","deviceId":"\(deviceId)","sshTargetId":null,"targetName":"venture",
                   "until":"2099-01-01T00:00:00.000Z","createdBy":"ali@example.com"}],
         "workspaceMutedUntil":null,"preferences":{"push":false,"email":true,"minSeverity":"critical"},"canEdit":true}
        """
        let settings = try GatewayDates.decoder().decode(ServerAlertSettings.self, from: Data(settingsJSON.utf8))
        XCTAssertTrue(settings.canEdit)
        XCTAssertEqual(settings.rules.first?.threshold, 90)
        XCTAssertEqual(settings.targets.first?.scopeKey, "d:" + deviceId)
        XCTAssertEqual(settings.targets.first?.rules.first?.source, "target")
        XCTAssertEqual(settings.mutes.first?.isWorkspace, false)
        XCTAssertEqual(settings.preferences, ServerAlertPreferences(push: false, email: true, minSeverity: "critical"))
        XCTAssertNotNil(settings.target(of: item))

        // Missing fields: the defaults.
        let thin = try GatewayDates.decoder().decode(ServerAlertSettings.self, from: Data("{}".utf8))
        XCTAssertFalse(thin.canEdit)
        XCTAssertEqual(thin.preferences, ServerAlertPreferences())
    }

    // MARK: texts

    func testRuleTexts() {
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", value: 92.4)), "Disk %92 dolu")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "cpu_high", value: 97)), "İşlemci %97")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "memory_high", value: 91)), "Bellek %91 dolu")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "offline", value: nil)), "Çevrimdışı")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "service_failed", subject: "nginx.service")), "Servis durdu: nginx.service")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "container_down", subject: "web")), "Konteyner durdu: web")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "zombies", value: 12)), "Zombi süreç: 12")
        XCTAssertEqual(ServerAlerts.stateText("acknowledged"), "Onaylandı")
        XCTAssertEqual(ServerAlerts.sourceText("target"), "bu cihaza özel")
        XCTAssertEqual(ServerAlerts.muteChoiceText(480), "8 saat")
        XCTAssertEqual(ServerAlerts.muteChoiceText(90), "90 dk")

        L.use("en")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", value: 92)), "Disk 92% full")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "service_failed", subject: "nginx.service")), "Service stopped: nginx.service")
    }

    func testNotificationTextsAndDestinations() {
        let opened = ServerAlertNotice(item: alert("a"), change: .opened)
        XCTAssertEqual(ServerAlerts.notification(opened).title, "Kritik alarm · venture")
        XCTAssertEqual(ServerAlerts.notification(opened).body, "Disk %92 dolu")
        let warning = ServerAlertNotice(item: alert("b", rule: "service_failed", severity: "warning", subject: "nginx.service"), change: .opened)
        XCTAssertEqual(ServerAlerts.notification(warning).title, "Alarm · venture")
        let resolved = ServerAlertNotice(item: alert("a", state: "resolved", resolved: 60), change: .resolved)
        XCTAssertEqual(ServerAlerts.notification(resolved).title, "venture: düzeldi")
        XCTAssertEqual(ServerAlerts.destination("service_failed"), .services)
        XCTAssertEqual(ServerAlerts.destination("container_down"), .containers)
        XCTAssertEqual(ServerAlerts.destination("disk_full"), .monitor)
        XCTAssertEqual(ServerAlerts.destination("offline"), .monitor)
    }

    // MARK: order

    func testOrderPutsCriticalNewestOpenFirstThenRecentResolved() {
        let now = base.addingTimeInterval(3600)
        let items = [
            alert("w-new", rule: "cpu_high", severity: "warning", opened: 300),
            alert("c-old", opened: 0),
            alert("c-new", opened: 200),
            alert("r-recent", state: "resolved", resolved: 3000),
            alert("r-older", state: "resolved", resolved: 1000),
            alert("r-gone", state: "resolved", opened: -100_000, resolved: -90_000),
            alert("ack", severity: "warning", state: "acknowledged", opened: 100),
        ]
        XCTAssertEqual(ServerAlerts.order(items, now: now).map(\.id), ["c-new", "c-old", "w-new", "ack", "r-recent", "r-older"])
        XCTAssertEqual(ServerAlerts.openCount(items), 4)
        // Two copies of one alert: the newest wins.
        let twice = [alert("x", opened: 0), alert("x", state: "resolved", resolved: 60)]
        XCTAssertEqual(ServerAlerts.order(twice, now: now).map(\.state), ["resolved"])
    }

    // MARK: poll

    func testPollerBaselineThenOpenedAndResolved() {
        var poller = ServerAlertPoller()
        XCTAssertEqual(poller.nextPath, "/api/alerts?state=open&limit=500")
        // The first read: what is open now, no notifications.
        XCTAssertEqual(poller.apply(list([alert("a")], "2026-12-12T10:00:00.000Z"), now: base), [])
        XCTAssertEqual(poller.openCount, 1)
        XCTAssertEqual(poller.nextPath, "/api/alerts?state=all&limit=500&since=2026-12-12T10%3A00%3A00.000Z")

        // A new one opens; the overlap repeats "a" unchanged.
        let notices = poller.apply(list([alert("a"), alert("b", rule: "offline", opened: 30, value: nil)], "2026-12-12T10:00:30.000Z"), now: base)
        XCTAssertEqual(notices.map(\.item.id), ["b"])
        XCTAssertEqual(notices.map(\.change), [.opened])
        XCTAssertEqual(poller.openCount, 2)

        // "a" resolves.
        let resolved = poller.apply(list([alert("a", state: "resolved", resolved: 60)], "2026-12-12T10:01:00.000Z"), now: base)
        XCTAssertEqual(resolved.map(\.change), [.resolved])
        XCTAssertEqual(poller.openCount, 1)

        // The overlap sends an older copy of "a": ignored, no second notice.
        XCTAssertEqual(poller.apply(list([alert("a", opened: 0)], "2026-12-12T10:01:30.000Z"), now: base), [])
        XCTAssertEqual(poller.openCount, 1)
    }

    func testPollerSkipsResolvedNeverSeenOpenAndForgetsOldOnes() {
        var poller = ServerAlertPoller()
        _ = poller.apply(list([], "t0"), now: base)
        // Opened and resolved between two reads: nothing to say.
        XCTAssertEqual(poller.apply(list([alert("a", state: "resolved", resolved: 20)], "t1"), now: base), [])
        XCTAssertEqual(poller.items.count, 1)
        // A day later the resolved one is gone.
        _ = poller.apply(list([], "t2"), now: base.addingTimeInterval(ServerAlerts.recentResolved + 60))
        XCTAssertEqual(poller.items.count, 0)
    }

    func testPollerResetAndAcknowledgeUpdate() {
        var poller = ServerAlertPoller()
        _ = poller.apply(list([alert("a")], "t0"), now: base)
        poller.update(alert("a", state: "acknowledged", updated: 10))
        XCTAssertEqual(poller.items.first?.state, "acknowledged")
        XCTAssertEqual(poller.openCount, 1)
        poller.reset()
        XCTAssertEqual(poller.items.count, 0)
        XCTAssertNil(poller.since)
        XCTAssertEqual(poller.nextPath, "/api/alerts?state=open&limit=500")
    }

    // MARK: filter

    func testFilterRespectsMinimumSeverityAndMutes() {
        let now = base
        let critical = ServerAlertNotice(item: alert("c"), change: .opened)
        let warning = ServerAlertNotice(item: alert("w", rule: "cpu_high", severity: "warning"), change: .opened)
        let other = ServerAlertNotice(item: alert("o", deviceId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"), change: .opened)
        XCTAssertEqual(ServerAlerts.filter([critical, warning], settings: nil, now: now).count, 2)

        var settings = ServerAlertSettings(preferences: ServerAlertPreferences(minSeverity: "critical"))
        XCTAssertEqual(ServerAlerts.filter([critical, warning], settings: settings, now: now).map(\.item.id), ["c"])

        settings = ServerAlertSettings(targets: [ServerAlertTarget(deviceId: deviceId, name: "venture", mutedUntil: now.addingTimeInterval(60))])
        XCTAssertEqual(ServerAlerts.filter([critical, other], settings: settings, now: now).map(\.item.id), ["o"])
        // An expired mute no longer counts.
        settings = ServerAlertSettings(targets: [ServerAlertTarget(deviceId: deviceId, name: "venture", mutedUntil: now.addingTimeInterval(-60))])
        XCTAssertEqual(ServerAlerts.filter([critical, other], settings: settings, now: now).count, 2)

        settings = ServerAlertSettings(workspaceMutedUntil: now.addingTimeInterval(60))
        XCTAssertEqual(ServerAlerts.filter([critical, warning, other], settings: settings, now: now), [])
    }

    func testEndpointCheckMutes() throws {
        let now = base
        let checkId = "9999aaaa-0000-4000-8000-000000000001"
        let settingsJSON = """
        {"rules":[],"targets":[],"workspaceMutedUntil":null,"canEdit":true,
         "mutes":[{"id":"m-1","deviceId":null,"sshTargetId":null,"endpointCheckId":"\(checkId)","targetName":"API sağlık",
                   "until":"2027-01-15T09:00:00.000Z","createdBy":"admin@example.test"},
                  {"id":"m-2","deviceId":null,"sshTargetId":null,"endpointCheckId":"9999aaaa-0000-4000-8000-000000000002","targetName":""}]}
        """
        let settings = try GatewayDates.decoder().decode(ServerAlertSettings.self, from: Data(settingsJSON.utf8))
        let mute = try XCTUnwrap(settings.mutes.first)
        XCTAssertTrue(mute.isEndpoint)
        XCTAssertFalse(mute.isWorkspace)
        XCTAssertEqual(ServerAlerts.muteName(mute), "Uç nokta: API sağlık")
        XCTAssertEqual(ServerAlerts.muteName(settings.mutes[1]), "Uç nokta: Bu uç nokta artık yok.")
        var endpoint = alert("e", rule: "endpoint_down")
        endpoint.deviceId = nil
        endpoint.endpointCheckId = checkId.uppercased()
        XCTAssertTrue(ServerAlerts.isMuted(endpoint, settings: settings, now: now))
        var other = endpoint
        other.endpointCheckId = "9999aaaa-0000-4000-8000-000000000003"
        XCTAssertFalse(ServerAlerts.isMuted(other, settings: settings, now: now))
        XCTAssertFalse(ServerAlerts.isMuted(alert("d"), settings: settings, now: now), "a check's mute does not quiet a device")
        XCTAssertEqual(ServerAlerts.endpointMuteBody(checkId: checkId.uppercased(), minutes: 999_999) as NSDictionary,
                       ["endpointCheckId": checkId, "minutes": 43_200] as NSDictionary)
    }

    // MARK: requests

    func testRequestBodies() {
        XCTAssertEqual(ServerAlerts.ruleBody(scope: "", rule: "disk_full", threshold: 95) as NSDictionary,
                       ["rule": "disk_full", "threshold": 95.0] as NSDictionary)
        XCTAssertEqual(ServerAlerts.ruleBody(scope: "d:" + deviceId, rule: "cpu_high", enabled: false, samples: 5) as NSDictionary,
                       ["deviceId": deviceId, "rule": "cpu_high", "enabled": false, "samples": 5] as NSDictionary)
        XCTAssertEqual(ServerAlerts.resetBody(scope: "s:ssh-abc", rule: "offline") as NSDictionary,
                       ["sshTargetId": "ssh-abc", "rule": "offline", "reset": true] as NSDictionary)
        XCTAssertEqual(ServerAlerts.muteBody(scope: "", minutes: 480) as NSDictionary, ["minutes": 480] as NSDictionary)
        XCTAssertEqual(ServerAlerts.muteBody(scope: "d:" + deviceId, minutes: 999_999) as NSDictionary,
                       ["deviceId": deviceId, "minutes": 43_200] as NSDictionary)
        XCTAssertEqual(ServerAlerts.preferencesBody(minSeverity: "critical") as NSDictionary, ["minSeverity": "critical"] as NSDictionary)
        XCTAssertEqual(ServerAlerts.preferencesBody(push: false, email: true) as NSDictionary, ["push": false, "email": true] as NSDictionary)
        XCTAssertEqual(ServerAlerts.listPath(state: "open", since: nil), "/api/alerts?state=open&limit=500")
        XCTAssertEqual(ServerAlerts.sinceText(Date(timeIntervalSince1970: 0)), "1970-01-01T00:00:00.000Z")
    }

    func testRoutes() async throws {
        let item = """
        {"id":"\(alertId)","deviceId":"\(deviceId)","targetName":"venture","rule":"offline","severity":"critical",
         "state":"acknowledged","openedAt":"2026-12-12T10:00:00.000Z","updatedAt":"2026-12-12T10:05:00.000Z"}
        """
        let fake = FakeTransport { request in
            request.url!.path.hasSuffix("/acknowledge") ? (200, item) : (200, "{\"ok\":true}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let acked = try await client.acknowledgeServerAlert(token: "t", id: alertId.uppercased())
        XCTAssertEqual(acked.state, "acknowledged")
        try await client.removeServerAlertMute(token: "t", id: alertId)
        try await client.putServerAlertRule(token: "t", body: ServerAlerts.resetBody(scope: "", rule: "offline"))
        XCTAssertEqual(fake.calls.map(\.method), ["POST", "DELETE", "PUT"])
        XCTAssertEqual(fake.calls.map(\.path), ["/api/alerts/\(alertId)/acknowledge", "/api/alert-settings/mutes/\(alertId)",
                                                 "/api/alert-settings/rules"])

        do {
            _ = try await client.acknowledgeServerAlert(token: "t", id: "not-a-uuid")
            XCTFail("expected a refusal")
        } catch let error as GatewayError {
            XCTAssertEqual(error.code, "invalid_request")
        }

        let refused = FakeTransport { _ in (409, "{\"error\":\"already_resolved\"}") }
        do {
            _ = try await GatewayClient(baseURL: "https://wecommander.app", transport: refused).acknowledgeServerAlert(token: "t", id: alertId)
            XCTFail("expected 409")
        } catch let error as GatewayError {
            XCTAssertEqual(error.status, 409)
            XCTAssertEqual(error.code, "already_resolved")
        }
    }

    func testTemperatureRules() {
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "gpu_temp_high", value: 91.6)), "GPU sıcaklığı 92 °C")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "cpu_temp_high", value: 90)), "İşlemci sıcaklığı 90 °C")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "gpu_temp_high", value: nil)), "GPU sıcaklığı ? °C")
        XCTAssertEqual(ServerAlerts.ruleName("gpu_temp_high"), "GPU sıcaklığı")
        XCTAssertEqual(ServerAlerts.ruleName("cpu_temp_high"), "İşlemci sıcaklığı")
        XCTAssertTrue(ServerAlerts.rules.contains("gpu_temp_high"))
        XCTAssertEqual(ServerAlerts.destination("gpu_temp_high"), .monitor)

        XCTAssertEqual(ServerAlertRule(rule: "gpu_temp_high", kind: "celsius").thresholdUnit, .celsius)
        XCTAssertEqual(ServerAlertRule(rule: "cpu_temp_high", kind: "percent").thresholdUnit, .celsius)
        XCTAssertEqual(ServerAlertRule(rule: "future", kind: "temperature").thresholdUnit, .celsius)
        XCTAssertEqual(ServerAlertRule(rule: "cpu_high", kind: "percent").thresholdUnit, .percent)
        XCTAssertEqual(ServerAlertRule(rule: "endpoint_slow", kind: "ms").thresholdUnit, .milliseconds)
        XCTAssertEqual(ServerAlertRule(rule: "zombies", kind: "count").thresholdUnit, .count)
        XCTAssertNil(ServerAlertRule(rule: "offline", kind: "state").thresholdUnit)
        XCTAssertEqual(ServerAlertRule(rule: "gpu_temp_high", kind: "celsius").maxSamples, 60)
        XCTAssertEqual(ServerAlertThresholdUnit.celsius.label, "Eşik (°C)")
        XCTAssertEqual(ServerAlertThresholdUnit.celsius.range, 30...120)
        XCTAssertEqual(ServerAlertThresholdUnit.percent.range, 1...100)
        XCTAssertEqual(ServerAlertThresholdUnit.milliseconds.step, 250)

        L.use("en")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "gpu_temp_high", value: 96)), "GPU temperature 96 °C")
        XCTAssertEqual(ServerAlerts.ruleText(alert("a", rule: "cpu_temp_high", value: 91)), "CPU temperature 91 °C")
        XCTAssertEqual(ServerAlertThresholdUnit.celsius.label, "Threshold (°C)")
    }
}
