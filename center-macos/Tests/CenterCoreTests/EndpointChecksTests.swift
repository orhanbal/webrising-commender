import Foundation
import XCTest
@testable import CenterCore

/// Uç noktalar (P5b): parsing the list and results, the order, the texts,
/// the editor's validation and request bodies, the paths and the endpoint alarm texts.
final class EndpointChecksTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private func json(_ text: String) -> Any? { try? JSONSerialization.jsonObject(with: Data(text.utf8)) }

    // MARK: parsing

    func testParsesList() throws {
        let value = json("""
        {"checks":[
          {"id":"c-2","name":"web","kind":"http","target":"https://example.com/health","via":{"kind":"gateway"},
           "intervalSeconds":300,"timeoutMs":10000,"enabled":true,
           "http":{"method":"HEAD","expectStatus":200,"contains":"ok","followRedirects":false},"tlsWarnDays":21,
           "createdAt":"2026-12-12T10:00:00.000Z","updatedAt":"2026-12-12T10:05:00.000Z",
           "last":{"checkId":"c-2","at":"2026-12-12T10:06:00.000Z","ok":true,"latencyMs":120.4,"status":200,
                   "tlsExpiresAt":"2027-01-23T00:00:00.000Z","tlsIssuer":"R11","tlsSubject":"CN=example.com"},
           "state":"up","uptime24h":0.995,"openAlert":null,"mutedUntil":"2026-12-12T20:00:00.000Z","muteId":"m-1"},
          {"id":"c-1","name":"db","kind":"tcp","target":"10.0.0.5:5432","via":{"kind":"device","id":"dev-1"},
           "intervalSeconds":60,"timeoutMs":5000,"enabled":true,"tlsWarnDays":14,
           "last":{"checkId":"c-1","at":"2026-12-12T10:06:00.000Z","ok":false,"latencyMs":null,"error":"timeout"},
           "state":"down","uptime24h":0.5,"openAlert":{"id":"a-1","rule":"endpoint_down","severity":"critical"}},
          {"id":"c-3","name":"api","kind":"tls","target":"api.example.com","via":{"kind":"gateway"},
           "enabled":false,"state":"up","uptime24h":null,"last":null},
          {"name":"no id"}
        ]}
        """)
        let checks = EndpointChecks.parseList(value)
        XCTAssertEqual(checks.map(\.id), ["c-1", "c-3", "c-2"]) // down first, then by name
        let db = checks[0]
        XCTAssertTrue(db.isDown)
        XCTAssertEqual(db.viaDeviceId, "dev-1")
        XCTAssertEqual(db.intervalSeconds, 60)
        XCTAssertEqual(db.timeoutMs, 5000)
        XCTAssertNil(db.http)
        XCTAssertEqual(db.last?.ok, false)
        XCTAssertNil(db.last?.latencyMs)
        XCTAssertEqual(db.last?.error, "timeout")
        XCTAssertEqual(db.openAlert, EndpointCheck.OpenAlert(id: "a-1", rule: "endpoint_down", severity: "critical"))
        let api = checks[1]
        XCTAssertEqual(api.state, "paused") // disabled wins
        XCTAssertNil(api.uptime24h)
        XCTAssertNil(api.last)
        XCTAssertEqual(api.intervalSeconds, 300)
        XCTAssertEqual(api.timeoutMs, 10_000)
        let web = checks[2]
        XCTAssertNil(web.viaDeviceId)
        XCTAssertEqual(web.http, EndpointHTTPOptions(method: "HEAD", expectStatus: "200", contains: "ok", followRedirects: false))
        XCTAssertEqual(web.tlsWarnDays, 21)
        XCTAssertEqual(web.last?.status, 200)
        XCTAssertEqual(web.last?.latencyMs, 120.4)
        XCTAssertEqual(web.last?.tlsIssuer, "R11")
        XCTAssertEqual(web.uptime24h, 0.995)
        XCTAssertNotNil(web.tlsExpiresAt)
        XCTAssertEqual(web.muteId, "m-1")
        let mutedUntil = try XCTUnwrap(web.mutedUntil)
        XCTAssertTrue(web.isMuted(now: mutedUntil.addingTimeInterval(-1)))
        XCTAssertFalse(web.isMuted(now: mutedUntil.addingTimeInterval(1)))
        XCTAssertNil(db.mutedUntil)
        XCTAssertNil(db.muteId)
        XCTAssertFalse(db.isMuted(now: mutedUntil))
    }

    func testMutesOneCheck() async throws {
        let checkId = "9999aaaa-0000-4000-8000-000000000001"
        let fake = FakeTransport { _ in
            (200, "{\"id\":\"m-1\",\"deviceId\":null,\"sshTargetId\":null,\"endpointCheckId\":\"\(checkId)\",\"until\":\"2026-12-12T20:00:00.000Z\"}")
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let mute = try await client.muteEndpointCheck(token: "t", id: checkId.uppercased(), minutes: 480)
        XCTAssertEqual(mute.id, "m-1")
        XCTAssertNotNil(mute.until)
        XCTAssertEqual(fake.calls.map(\.method), ["POST"])
        XCTAssertEqual(fake.calls.map(\.path), ["/api/alert-settings/mutes"])
        XCTAssertEqual(fake.calls.first?.body as NSDictionary?, ["endpointCheckId": checkId, "minutes": 480] as NSDictionary)
        XCTAssertEqual(EndpointChecks.parseMute(nil), EndpointMute())
        do {
            _ = try await client.muteEndpointCheck(token: "t", id: "../x", minutes: 60)
            XCTFail("expected a refusal")
        } catch let error as GatewayError {
            XCTAssertEqual(error.code, "invalid_request")
        }
    }

    func testParsesOddValuesWithoutFailing() {
        XCTAssertEqual(EndpointChecks.parseList(nil), [])
        XCTAssertEqual(EndpointChecks.parseList(json("{\"checks\":\"x\"}")), [])
        let checks = EndpointChecks.parseList(json("""
        {"checks":[{"id":"x","kind":"HTTP","state":"weird","uptime24h":7,"intervalSeconds":1e20,"enabled":true}]}
        """))
        XCTAssertEqual(checks.count, 1)
        XCTAssertEqual(checks[0].kind, "http")
        XCTAssertEqual(checks[0].state, "unknown")
        XCTAssertEqual(checks[0].uptime24h, 1)
        XCTAssertEqual(checks[0].intervalSeconds, 300)
        XCTAssertEqual(checks[0].http, EndpointHTTPOptions())
        XCTAssertEqual(checks[0].shownName, "")
    }

    func testParsesResultsNewestFirstAndSingleReplies() {
        let results = EndpointChecks.parseResults(json("""
        {"results":[
          {"checkId":"c","at":"2026-12-12T10:00:00.000Z","ok":true,"latencyMs":80},
          {"checkId":"c","at":"2026-12-12T10:05:00.000Z","ok":false,"error":"refused"},
          "junk"
        ]}
        """))
        XCTAssertEqual(results.count, 2)
        XCTAssertEqual(results[0].error, "refused")
        XCTAssertEqual(results.map(\.index), [0, 1])
        XCTAssertEqual(results[1].latencyMs, 80)

        let run = EndpointChecks.parseResult(json("{\"result\":{\"ok\":true,\"latencyMs\":42,\"status\":204}}"))
        XCTAssertEqual(run?.ok, true)
        XCTAssertEqual(run?.status, 204)
        XCTAssertNil(EndpointChecks.parseResult(json("{}")))
        let check = EndpointChecks.parseCheck(json("{\"check\":{\"id\":\"n\",\"name\":\"new\",\"kind\":\"tls\",\"target\":\"a.b\"}}"))
        XCTAssertEqual(check?.id, "n")
        XCTAssertEqual(check?.kind, "tls")
    }

    // MARK: texts

    func testTexts() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertEqual(EndpointChecks.kindText("tcp"), "TCP")
        XCTAssertEqual(EndpointChecks.stateText("down"), "Erişilemiyor")
        XCTAssertEqual(EndpointChecks.stateText("paused"), "Duraklatıldı")
        XCTAssertEqual(EndpointChecks.intervalText(300), "5 dk")
        XCTAssertEqual(EndpointChecks.intervalText(3600), "1 saat")
        XCTAssertEqual(EndpointChecks.latencyText(119.6), "120 ms")
        XCTAssertEqual(EndpointChecks.latencyText(nil), "–")
        XCTAssertEqual(EndpointChecks.uptimeText(nil), "–")
        XCTAssertTrue(EndpointChecks.uptimeText(1).contains("100"))
        XCTAssertEqual(EndpointChecks.tlsDaysLeft(now.addingTimeInterval(42 * 86_400 - 60), now: now), 42)
        XCTAssertEqual(EndpointChecks.tlsText(now.addingTimeInterval(5 * 86_400), now: now), "TLS: 5 gün kaldı")
        XCTAssertEqual(EndpointChecks.tlsText(now.addingTimeInterval(-10), now: now), "TLS süresi doldu")
        XCTAssertNil(EndpointChecks.tlsText(nil, now: now))
        XCTAssertEqual(EndpointChecks.viaText(nil, deviceName: nil), "Ağ geçidinden")
        XCTAssertEqual(EndpointChecks.viaText("d1", deviceName: "venture"), "venture üzerinden")
        XCTAssertEqual(EndpointChecks.resultText(EndpointResult(ok: true, latencyMs: 80, status: 200)), "200 · 80 ms")
        XCTAssertEqual(EndpointChecks.resultText(EndpointResult(ok: false, error: "timeout")), "Zaman aşımı")
        XCTAssertEqual(EndpointChecks.resultErrorText("something_new"), "something_new")
        XCTAssertEqual(EndpointChecks.resultErrorText("tls_expired"), "Sertifikanın süresi dolmuş")
        XCTAssertEqual(EndpointChecks.errorText(code: "invalid_check", field: "target", fallback: "x"), "Geçersiz alan: Hedef")
        XCTAssertEqual(EndpointChecks.errorText(code: "limit_reached", field: nil, fallback: "x"), "En çok 50 uç nokta eklenebilir.")
        XCTAssertEqual(EndpointChecks.errorText(code: "forbidden", field: nil, fallback: "x"), "x")
    }

    func testAlarmTextsAndDestination() {
        XCTAssertEqual(EndpointChecks.alertText(rule: "endpoint_down", name: "api", value: nil), "Uç nokta erişilemiyor: api")
        XCTAssertEqual(EndpointChecks.alertText(rule: "endpoint_slow", name: "api", value: 3412.4), "Uç nokta yavaş: api (3412 ms)")
        XCTAssertEqual(EndpointChecks.alertText(rule: "tls_expiry", name: "api", value: 5), "TLS sertifikası 5 gün içinde bitiyor: api")
        XCTAssertEqual(EndpointChecks.alertText(rule: "tls_expiry", name: "api", value: 0), "TLS sertifikasının süresi doldu: api")
        XCTAssertNil(EndpointChecks.alertText(rule: "disk_full", name: "api", value: 1))

        let item = ServerAlert(id: "11111111-2222-4333-8444-555555555555", targetName: "api", rule: "endpoint_slow",
                               subject: "c-1", openedAt: Date(), value: 3400, updatedAt: Date())
        XCTAssertTrue(item.isEndpoint)
        XCTAssertEqual(ServerAlerts.ruleText(item), "Uç nokta yavaş: api (3400 ms)")
        XCTAssertEqual(ServerAlerts.destination("endpoint_down"), .endpoint)
        XCTAssertEqual(ServerAlerts.destination("tls_expiry"), .endpoint)
        XCTAssertEqual(ServerAlerts.ruleName("endpoint_slow"), "Yavaş uç nokta")
        let unnamed = ServerAlert(id: "x", rule: "endpoint_down", subject: "c-9", openedAt: Date(), updatedAt: Date())
        XCTAssertEqual(unnamed.name, "c-9")
        XCTAssertEqual(unnamed.checkId, "c-9")
        XCTAssertEqual(ServerAlertRule(rule: "endpoint_slow").maxSamples, 10)
        XCTAssertEqual(ServerAlertRule(rule: "tls_expiry").maxSamples, 1)

        let json = """
        {"items":[{"id":"11111111-2222-4333-8444-555555555555","deviceId":null,"sshTargetId":null,
          "endpointCheckId":"c-7","targetName":"api","rule":"tls_expiry","subject":"c-7","severity":"critical",
          "state":"open","openedAt":"2026-12-12T10:00:00.000Z","value":0,"message":"","updatedAt":"2026-12-12T10:00:00.000Z"}],
         "observedAt":"2026-12-12T10:06:00.000Z"}
        """
        let parsed = try? GatewayDates.decoder().decode(ServerAlertList.self, from: Data(json.utf8))
        let tls = parsed?.items.first
        XCTAssertEqual(tls?.endpointCheckId, "c-7")
        XCTAssertEqual(tls.map(ServerAlerts.ruleText), "TLS sertifikasının süresi doldu: api")
    }

    // MARK: editor

    func testValidation() {
        var d = EndpointDraft(name: "web", kind: "http", target: "https://example.com/health")
        XCTAssertNil(d.invalidField)
        d.name = "  "
        XCTAssertEqual(d.invalidField, "name")
        d.name = "web"
        d.target = "example.com"
        XCTAssertEqual(d.invalidField, "target")
        d.target = "ftp://example.com"
        XCTAssertEqual(d.invalidField, "target")
        d.target = "http://10.0.0.5:8080/"
        XCTAssertNil(d.invalidField) // the server decides what is public
        d.expectStatus = "abc"
        XCTAssertEqual(d.invalidField, "expectStatus")
        d.expectStatus = "404"
        XCTAssertNil(d.invalidField)
        d.contains = String(repeating: "x", count: 201)
        XCTAssertEqual(d.invalidField, "contains")
        d.contains = "ok"
        d.method = "HEAD"
        XCTAssertEqual(d.invalidField, "contains") // the body is read only for GET
        d.method = "GET"
        d.contains = ""
        d.intervalSeconds = 120
        XCTAssertEqual(d.invalidField, "intervalSeconds")
        d.intervalSeconds = 900
        d.timeoutMs = 500
        XCTAssertEqual(d.invalidField, "timeoutMs")

        XCTAssertTrue(EndpointChecks.validTarget(kind: "tcp", "db.example.com:5432"))
        XCTAssertTrue(EndpointChecks.validTarget(kind: "tcp", "[::1]:22"))
        XCTAssertFalse(EndpointChecks.validTarget(kind: "tcp", "db.example.com"))
        XCTAssertFalse(EndpointChecks.validTarget(kind: "tcp", "db.example.com:70000"))
        XCTAssertFalse(EndpointChecks.validTarget(kind: "tcp", "db example.com:22"))
        XCTAssertTrue(EndpointChecks.validTarget(kind: "tls", "example.com"))
        XCTAssertTrue(EndpointChecks.validTarget(kind: "tls", "example.com:8443"))
        XCTAssertFalse(EndpointChecks.validTarget(kind: "tls", "https://example.com"))
        XCTAssertFalse(EndpointChecks.validTarget(kind: "tls", ":443"))
    }

    func testBodies() {
        let http = EndpointDraft(name: " web ", kind: "http", target: " https://example.com ", viaDeviceId: nil,
                                 intervalSeconds: 60, timeoutMs: 5000, enabled: true, method: "HEAD",
                                 expectStatus: "2xx-3xx", contains: "", followRedirects: false, tlsWarnDays: 7).body
        XCTAssertEqual(http["name"] as? String, "web")
        XCTAssertEqual(http["target"] as? String, "https://example.com")
        XCTAssertEqual(http["kind"] as? String, "http")
        XCTAssertEqual(http["via"] as? [String: String], ["kind": "gateway"])
        XCTAssertEqual(http["intervalSeconds"] as? Int, 60)
        XCTAssertEqual(http["timeoutMs"] as? Int, 5000)
        XCTAssertEqual(http["tlsWarnDays"] as? Int, 7)
        XCTAssertEqual(http["enabled"] as? Bool, true)
        let options = http["http"] as? [String: Any]
        XCTAssertEqual(options?["method"] as? String, "HEAD")
        XCTAssertEqual(options?["expectStatus"] as? String, "2xx-3xx")
        XCTAssertEqual(options?["followRedirects"] as? Bool, false)
        XCTAssertNil(options?["contains"])
        XCTAssertNil(http["id"])
        XCTAssertTrue(JSONSerialization.isValidJSONObject(http))

        var coded = EndpointDraft(name: "x", kind: "http", target: "https://a.b", expectStatus: "204", contains: "ok")
        var options2 = coded.body["http"] as? [String: Any]
        XCTAssertEqual(options2?["expectStatus"] as? Int, 204)
        XCTAssertEqual(options2?["contains"] as? String, "ok")
        coded.contains = String(repeating: "y", count: 300)
        options2 = coded.body["http"] as? [String: Any]
        XCTAssertEqual((options2?["contains"] as? String)?.count, 200)

        let tcp = EndpointDraft(name: "db", kind: "tcp", target: "10.0.0.5:5432", viaDeviceId: "dev-1", timeoutMs: 99_999).body
        XCTAssertEqual(tcp["via"] as? [String: String], ["kind": "device", "id": "dev-1"])
        XCTAssertNil(tcp["http"])
        XCTAssertEqual(tcp["timeoutMs"] as? Int, 30_000)

        let check = EndpointCheck(id: "c", name: "web", kind: "http", target: "https://a.b", viaDeviceId: "d",
                                  intervalSeconds: 900, http: EndpointHTTPOptions(method: "HEAD", expectStatus: "200", contains: "hi"))
        let back = EndpointDraft(check: check)
        XCTAssertEqual(back.viaDeviceId, "d")
        XCTAssertEqual(back.method, "HEAD")
        XCTAssertEqual(back.expectStatus, "200")
        XCTAssertEqual(back.contains, "hi")
        XCTAssertEqual(back.intervalSeconds, 900)

        XCTAssertEqual(EndpointChecks.enabledBody(false) as? [String: Bool], ["enabled": false])
    }

    func testPaths() {
        XCTAssertEqual(EndpointChecks.listPath, "/api/endpoint-checks")
        XCTAssertEqual(EndpointChecks.checkPath("c-1"), "/api/endpoint-checks/c-1")
        XCTAssertEqual(EndpointChecks.runPath("c-1"), "/api/endpoint-checks/c-1/run")
        XCTAssertEqual(EndpointChecks.resultsPath("c-1"), "/api/endpoint-checks/c-1/results?hours=24")
        XCTAssertEqual(EndpointChecks.resultsPath("c-1", hours: 1000), "/api/endpoint-checks/c-1/results?hours=168")
        XCTAssertNil(EndpointChecks.checkPath("../x"))
        XCTAssertNil(EndpointChecks.checkPath(""))
        XCTAssertNil(EndpointChecks.runPath("a/b"))
        XCTAssertTrue(EndpointChecks.canEdit(role: "admin"))
        XCTAssertTrue(EndpointChecks.canEdit(role: nil))
        XCTAssertFalse(EndpointChecks.canEdit(role: "viewer"))
    }

    func testOrder() {
        let a = EndpointCheck(id: "1", name: "beta", state: "up")
        let b = EndpointCheck(id: "2", name: "Alpha", state: "unknown")
        let c = EndpointCheck(id: "3", name: "zeta", state: "down")
        XCTAssertEqual(EndpointChecks.order([a, b, c]).map(\.id), ["3", "2", "1"])
    }
}
