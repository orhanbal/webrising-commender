import Foundation
import XCTest
@testable import CenterCore

/// İzleme: health decoding, network rates, the history CSV
/// (lines, file names, retention), "Güncelle" and the remote update pickup.
final class FleetTests: XCTestCase {
    override func tearDown() { L.use("tr") }

    private let istanbul = TimeZone(identifier: "Europe/Istanbul")!

    private func tempDir() -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wc-fleet-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func devices(_ json: String) throws -> [Device] {
        try GatewayDates.decoder().decode([Device].self, from: Data(json.utf8))
    }

    private func item(_ id: String = "d1", name: String = "venture", online: Bool = true,
                      cpu: Double? = 10, memory: Double? = 20, disk: Double? = 30) -> FleetItem {
        FleetItem(id: id, name: name, online: online,
                  health: online ? FleetHealth(cpuPercent: cpu, memoryPercent: memory, diskPercent: disk) : nil)
    }

    // MARK: gateway

    func testFleetHealthDecodes() async throws {
        let transport = FakeTransport { _ in (200, """
        {"observedAt":"2026-12-10T10:00:00.000Z","items":[
          {"id":"d1","name":"venture","platform":"linux","agentVersion":"1.0.2146","online":true,
           "health":{"cpuPercent":12.5,"memoryPercent":75,"memoryTotalBytes":17179869184,"diskPercent":60,"diskMount":"/",
                     "diskTotalBytes":500000000000,"diskAvailableBytes":200000000000,"networkReceivedBytes":1000,
                     "networkTransmittedBytes":null,"load1":0.5,"uptimeSeconds":3600,"processCount":200,
                     "observedAt":"2026-12-10T10:00:00.000Z"},"error":null},
          {"id":"d2","name":"laptop","platform":null,"agentVersion":null,"online":true,"health":null,"error":"timeout"},
          {"id":"d3","name":"old","platform":"windows","agentVersion":"1.0.1","online":false,"health":null,"error":null}
        ]}
        """) }
        let items = try await GatewayClient(baseURL: "https://x", transport: transport).fleetHealth(token: "t")
        XCTAssertEqual(transport.calls.first?.path, "/api/fleet/health")
        XCTAssertEqual(transport.calls.first?.auth, "Bearer t")
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(items[0].health?.cpuPercent, 12.5)
        XCTAssertEqual(items[0].health?.memoryPercent, 75)
        XCTAssertNil(items[0].health?.networkTransmittedBytes)
        XCTAssertEqual(items[0].health?.diskMount, "/")
        XCTAssertEqual(items[1].error, "timeout")
        L.use("tr")
        XCTAssertEqual(items[1].errorText, "Yanıt vermedi")
        XCTAssertNil(items[2].health)
        XCTAssertFalse(items[2].online)
    }

    func testRequestUpdate() async throws {
        let transport = FakeTransport { request in
            if request.url!.path.contains("aaaaaaaa") { return (200, #"{"ok":true,"status":"started","via":"installer"}"#) }
            return (409, #"{"error":"needs_root","via":"needs_root"}"#)
        }
        let gateway = GatewayClient(baseURL: "https://x", transport: transport)
        let started = try await gateway.requestAgentUpdate(token: "t", deviceId: "AAAAAAAA-0000-4000-8000-000000000001")
        XCTAssertEqual(started, FleetUpdateResult(status: "started", via: "installer"))
        XCTAssertEqual(transport.calls[0].method, "POST")
        XCTAssertEqual(transport.calls[0].path, "/api/devices/aaaaaaaa-0000-4000-8000-000000000001/update")
        do {
            _ = try await gateway.requestAgentUpdate(token: "t", deviceId: "bbbbbbbb-0000-4000-8000-000000000001")
            XCTFail("expected needs_root")
        } catch {
            XCTAssertTrue(FleetUpdate.needsRoot(error))
            L.use("tr")
            XCTAssertEqual(FleetUpdate.errorText(error, name: "web"), "Bu sunucuda güncelleme için bir kez sudo izni gerekiyor")
        }
        do {
            _ = try await gateway.requestAgentUpdate(token: "t", deviceId: "not-a-uuid")
            XCTFail("expected invalid id")
        } catch {
            XCTAssertFalse(FleetUpdate.needsRoot(error))
        }
        XCTAssertEqual(transport.calls.count, 2)
    }

    func testUpdateErrorTexts() {
        L.use("tr")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 403, "forbidden", "x"), name: "web"),
                       "Bunun için yönetici veya sahip rolü gerekir")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 409, "device_offline", "x"), name: "web"),
                       "web çevrimdışı; güncelleme başlatılamadı.")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 422, "exit 1", "x"), name: "web"),
                       "web: güncelleme başlatılamadı (exit 1).")
        XCTAssertTrue(FleetUpdate.resultText(FleetUpdateResult(status: "requested", via: "app"), name: "web").hasPrefix("web: "))
        XCTAssertEqual(FleetUpdate.confirmText("venture"),
                       "venture güncellensin mi? Cihazdaki WECOMMANDER kısa bir süre yeniden başlayacak.")
    }

    // MARK: devices: update state and "Tümünü güncelle"

    func testDeviceUpdateFieldsAndState() throws {
        let list = try devices("""
        [{"id":"a","name":"A","online":true,"agent_version":"1.0.5","update_available":true,"update_via":"app","update_requested_at":null},
         {"id":"b","name":"B","online":true,"update_available":true,"update_requested_at":"2026-12-10T10:00:00.000Z"},
         {"id":"c","name":"C","online":false,"update_available":true},
         {"id":"d","name":"D","online":true,"update_available":false},
         {"id":"e","name":"E","online":true,"update_available":null},
         {"id":"f","name":"F","online":true}]
        """)
        XCTAssertEqual(list[0].agentVersion, "1.0.5")
        XCTAssertEqual(list[0].updateVia, "app")
        XCTAssertEqual(list.map { FleetUpdate.state($0) }, [.available, .pending, .available, .upToDate, .upToDate, .upToDate])
        XCTAssertTrue(FleetUpdate.showsUpdateAll(list))
        // Offline, pending and up-to-date devices are skipped; so are requests still being sent.
        XCTAssertEqual(FleetUpdate.updateAllTargets(list, inFlight: []).map(\.id), ["a"])
        XCTAssertEqual(FleetUpdate.updateAllTargets(list, inFlight: ["a"]).map(\.id), [])
        XCTAssertFalse(FleetUpdate.showsUpdateAll([list[0], list[3]]))
        XCTAssertTrue(FleetUpdate.canUpdate(role: "owner"))
        XCTAssertTrue(FleetUpdate.canUpdate(role: "admin"))
        XCTAssertTrue(FleetUpdate.canUpdate(role: nil))
        XCTAssertFalse(FleetUpdate.canUpdate(role: "viewer"))
        XCTAssertFalse(FleetUpdate.canUpdate(role: "operator"))
    }

    // MARK: rates

    func testRate() {
        XCTAssertEqual(FleetMath.rate(previous: 1000, current: 6000, seconds: 5), 1000)
        XCTAssertNil(FleetMath.rate(previous: nil, current: 6000, seconds: 5))
        XCTAssertNil(FleetMath.rate(previous: 1000, current: nil, seconds: 5))
        XCTAssertNil(FleetMath.rate(previous: 1000, current: 6000, seconds: 0))
        XCTAssertNil(FleetMath.rate(previous: 6000, current: 1000, seconds: 5)) // restarted
    }

    func testRateTracker() {
        var tracker = FleetRateTracker()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        func h(_ rx: Double, _ tx: Double?, _ stamp: String?) -> FleetHealth {
            FleetHealth(networkReceivedBytes: rx, networkTransmittedBytes: tx, observedAt: stamp)
        }
        // First poll: blank.
        var r = tracker.update(id: "d", health: h(1000, 500, nil), at: t0)
        XCTAssertNil(r.rx); XCTAssertNil(r.tx)
        r = tracker.update(id: "d", health: h(6000, 1500, nil), at: t0.addingTimeInterval(5))
        XCTAssertEqual(r.rx, 1000); XCTAssertEqual(r.tx, 200)
        // The agent's own time wins over the poll time; the same cached snapshot keeps the last rates.
        r = tracker.update(id: "d", health: h(16000, nil, "2026-12-10T10:00:00Z"), at: t0.addingTimeInterval(10))
        r = tracker.update(id: "d", health: h(26000, nil, "2026-12-10T10:00:10Z"), at: t0.addingTimeInterval(15))
        XCTAssertEqual(r.rx, 1000)
        XCTAssertNil(r.tx)
        let again = tracker.update(id: "d", health: h(26000, nil, "2026-12-10T10:00:10Z"), at: t0.addingTimeInterval(20))
        XCTAssertEqual(again.rx, 1000)
        // A gap (offline) starts over.
        _ = tracker.update(id: "d", health: nil, at: t0.addingTimeInterval(25))
        r = tracker.update(id: "d", health: h(30000, nil, "2026-12-10T10:00:30Z"), at: t0.addingTimeInterval(30))
        XCTAssertNil(r.rx)
    }

    // MARK: history CSV

    func testNumbersUseADotAndEmptyForNil() {
        L.use("de") // a comma language must not change the file
        XCTAssertEqual(FleetHistory.number(12.5), "12.5")
        XCTAssertEqual(FleetHistory.number(75), "75")
        XCTAssertEqual(FleetHistory.number(0.333333), "0.33")
        XCTAssertEqual(FleetHistory.number(1234.5678), "1234.57")
        XCTAssertEqual(FleetHistory.number(0.1), "0.1")
        XCTAssertEqual(FleetHistory.number(nil), "")
        XCTAssertEqual(FleetHistory.number(Double.nan), "")
        XCTAssertEqual(FleetHistory.number(17179869184), "17179869184")
    }

    func testLine() {
        let date = Date(timeIntervalSince1970: 1_796_212_800) // 2026-12-02T12:00:00Z
        let health = FleetHealth(cpuPercent: 12.5, memoryPercent: 75, diskPercent: 60.25, diskMount: "C:\\",
                                 load1: nil, uptimeSeconds: 3600)
        let line = FleetHistory.line(at: date, health: health, rxRate: 1024.5, txRate: nil, timeZone: istanbul)
        XCTAssertEqual(line, "2026-12-02T15:00:00+03:00,12.5,75,60.25,C:\\,1024.5,,,3600\n")
        let quoted = FleetHistory.line(at: date, health: FleetHealth(diskMount: "/mnt/a,\"b\""), rxRate: nil, txRate: nil,
                                       timeZone: istanbul)
        XCTAssertEqual(quoted, "2026-12-02T15:00:00+03:00,,,,\"/mnt/a,\"\"b\"\"\",,,,\n")
        XCTAssertEqual(FleetHistory.header.split(separator: ",").count, 9)
        XCTAssertEqual(line.split(separator: ",", omittingEmptySubsequences: false).count, 9)
    }

    func testFileNamesAndRetention() {
        let date = Date(timeIntervalSince1970: 1_796_245_200) // 2026-12-02T21:00:00Z = 3 December in Istanbul
        XCTAssertEqual(FleetHistory.relativePath(deviceName: "web/1", at: date, timeZone: istanbul), "web-1/2026-12-03 izleme.csv")
        XCTAssertEqual(FleetHistory.day(fileName: "2026-12-03 izleme.csv"), "2026-12-03")
        XCTAssertNil(FleetHistory.day(fileName: "2026-12-03 izleme.csv.bak"))
        XCTAssertNil(FleetHistory.day(fileName: "x 2026-12-03 izleme.csv"))
        XCTAssertNil(FleetHistory.day(fileName: "2026-13-03 izleme.csv"))
        XCTAssertNil(FleetHistory.day(fileName: "2026-12-03 ai-operations.jsonl"))
        let now = Date(timeIntervalSince1970: 1_796_212_800) // 2 December
        let names = ["2026-08-01 izleme.csv", "2026-11-30 izleme.csv", "2026-08-01 ai-operations.jsonl",
                     "2026-08-01 izleme.csv.txt", "notes.csv", "2026-08-01 izleme.CSV"]
        XCTAssertEqual(Set(AiOperationLog.expired(names, days: 30, now: now, timeZone: istanbul)),
                       ["2026-08-01 izleme.csv", "2026-08-01 ai-operations.jsonl"])
        XCTAssertEqual(AiOperationLog.expired(names, days: 0, now: now, timeZone: istanbul), [])
    }

    func testRowsSkipOfflineAndCarryRates() {
        var rates = FleetRateTracker()
        let t0 = Date(timeIntervalSince1970: 1_796_212_800)
        let a = FleetItem(id: "a", name: "web", online: true,
                          health: FleetHealth(cpuPercent: 5, networkReceivedBytes: 0, networkTransmittedBytes: 0))
        let b = FleetItem(id: "b", name: "db", online: false)
        let c = FleetItem(id: "c", name: "timeout", online: true, health: nil, error: "timeout")
        var rows = FleetHistory.rows([a, b, c], at: t0, rates: &rates, timeZone: istanbul)
        XCTAssertEqual(rows.map(\.path), ["web/2026-12-02 izleme.csv"])
        XCTAssertTrue(rows[0].line.hasSuffix(",5,,,,,,,\n"))
        let a2 = FleetItem(id: "a", name: "web", online: true,
                           health: FleetHealth(cpuPercent: 6, networkReceivedBytes: 6000, networkTransmittedBytes: 600))
        rows = FleetHistory.rows([a2], at: t0.addingTimeInterval(60), rates: &rates, timeZone: istanbul)
        XCTAssertEqual(rows.first?.line, "2026-12-02T15:01:00+03:00,6,,,,100,10,,\n")
    }

    func testWriteAddsTheHeaderOnceAndNeverMakesTheFolder() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let rows = [FleetHistory.Row(path: "web/2026-12-02 izleme.csv", line: "a\n")]
        XCTAssertNil(FleetHistory.write(rows, to: dir))
        XCTAssertNil(FleetHistory.write([FleetHistory.Row(path: "web/2026-12-02 izleme.csv", line: "b\n")], to: dir))
        let text = try String(contentsOf: dir.appendingPathComponent("web/2026-12-02 izleme.csv"), encoding: .utf8)
        XCTAssertEqual(text, FleetHistory.header + "a\nb\n")
        let missing = dir.appendingPathComponent("unplugged", isDirectory: true)
        XCTAssertEqual(FleetHistory.write(rows, to: missing), .folderMissing(missing.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: missing.path))
    }

    func testPurgeRemovesOldHistoryFiles() throws {
        let dir = tempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let sub = dir.appendingPathComponent("web", isDirectory: true)
        try FileManager.default.createDirectory(at: sub, withIntermediateDirectories: true)
        for name in ["2026-01-01 izleme.csv", "2026-12-01 izleme.csv", "keep.csv"] {
            FileManager.default.createFile(atPath: sub.appendingPathComponent(name).path, contents: Data("x".utf8))
        }
        let now = Date(timeIntervalSince1970: 1_796_212_800)
        XCTAssertEqual(AiOperationLog.purge(folder: dir, days: 90, now: now, timeZone: istanbul), 1)
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: sub.path)), ["2026-12-01 izleme.csv", "keep.csv"])
    }

    // MARK: remote update pickup

    func testDeviceIdFromAgentConfig() {
        let config = #"{"deviceId":"d0c5a1b2-0000-4000-8000-000000000001","deviceToken":"secret","approvalKey":"k"}"#
        XCTAssertEqual(RemoteUpdate.deviceId(agentConfig: Data(config.utf8)), "d0c5a1b2-0000-4000-8000-000000000001")
        XCTAssertNil(RemoteUpdate.deviceId(agentConfig: Data(#"{"deviceToken":"secret"}"#.utf8)))
        XCTAssertNil(RemoteUpdate.deviceId(agentConfig: Data("not json".utf8)))
        XCTAssertNil(RemoteUpdate.deviceId(agentConfig: Data(#"{"deviceId":"  "}"#.utf8)))
    }

    func testPickupOncePerRequest() throws {
        let list = try devices("""
        [{"id":"D0C5A1B2-0000-4000-8000-000000000001","name":"mac","online":true,"update_requested_at":"2026-12-10T10:00:00.000Z"},
         {"id":"other","name":"x","online":true,"update_requested_at":"2026-12-10T09:00:00.000Z"}]
        """)
        let own = "d0c5a1b2-0000-4000-8000-000000000001"
        let request = RemoteUpdate.pendingRequest(ownDeviceId: own, devices: list)
        XCTAssertEqual(request, "2026-12-10T10:00:00.000Z")
        XCTAssertNil(RemoteUpdate.pendingRequest(ownDeviceId: nil, devices: list))
        XCTAssertNil(RemoteUpdate.pendingRequest(ownDeviceId: "missing", devices: list))
        XCTAssertNil(RemoteUpdate.pendingRequest(ownDeviceId: own, devices: try devices(#"[{"id":"\#(own)","name":"mac"}]"#)))
        XCTAssertTrue(RemoteUpdate.shouldStart(request: request, handled: nil, newerAvailable: true))
        // Already handled (also after a restart, from the settings), or nothing newer to install.
        XCTAssertFalse(RemoteUpdate.shouldStart(request: request, handled: request, newerAvailable: true))
        XCTAssertFalse(RemoteUpdate.shouldStart(request: request, handled: nil, newerAvailable: false))
        XCTAssertFalse(RemoteUpdate.shouldStart(request: nil, handled: nil, newerAvailable: true))
        // A new request (another admin click) is handled again.
        XCTAssertTrue(RemoteUpdate.shouldStart(request: "2026-12-10T11:00:00.000Z", handled: request, newerAvailable: true))
    }

    func testSettingsDefaults() throws {
        let s = try JSONDecoder().decode(CenterSettings.self, from: Data("{}".utf8))
        XCTAssertTrue(s.monitorAlerts)
        XCTAssertFalse(s.monitorHistoryEnabled)
        XCTAssertNil(s.remoteUpdateHandled)
        var changed = CenterSettings()
        changed.monitorAlerts = false
        changed.monitorHistoryEnabled = true
        changed.remoteUpdateHandled = "2026-12-10T10:00:00.000Z"
        let back = try JSONDecoder().decode(CenterSettings.self, from: try JSONEncoder().encode(changed))
        XCTAssertEqual(back, changed)
    }

    func testLevelsAndTexts() {
        XCTAssertEqual(FleetMath.level(nil), .normal)
        XCTAssertEqual(FleetMath.level(74.9), .normal)
        XCTAssertEqual(FleetMath.level(75), .warning)
        XCTAssertEqual(FleetMath.level(89.9), .warning)
        XCTAssertEqual(FleetMath.level(90), .danger)
        L.use("tr")
        XCTAssertEqual(FleetMath.diskText(FleetHealth(diskMount: "C:\\", diskAvailableBytes: 120 * 1024 * 1024 * 1024)), "C:\\ · 120 GB boş")
        XCTAssertNil(FleetMath.diskText(FleetHealth()))
        XCTAssertEqual(FleetMath.uptimeText(3 * 86400 + 4 * 3600), "3 gün 4 sa")
        XCTAssertNil(FleetMath.networkText(rx: nil, tx: nil))
    }

    // MARK: status, details, order, chips and search

    private func decodeItems(_ json: String) throws -> [FleetItem] {
        try JSONDecoder().decode([FleetItem].self, from: Data(json.utf8))
    }

    func testNewFieldsDecode() throws {
        let items = try decodeItems("""
        [{"id":"d1","name":"web","platform":"linux","online":true,"status":"online","rttMs":42.4,
          "lastSeenAt":"2026-12-10T10:00:00.000Z","error":null,
          "health":{"cpuPercent":10,"load1":0.5,"load5":0.4,"load15":0.25,"cpuCount":8,"swapPercent":12.5,
                    "swapTotalBytes":2147483648,"networkErrors":3,"addresses":["10.0.0.5","fe80::1",null,""],
                    "hostname":"web-01"}},
         {"id":"d2","name":"box","online":true,"status":"unresponsive","rttMs":null,"lastSeenAt":null,"health":null,"error":"timeout"},
         {"id":"d3","name":"old","online":false,"status":"offline","lastSeenAt":"2026-12-10T09:55:00.000Z","health":null}]
        """)
        let h = try XCTUnwrap(items[0].health)
        XCTAssertEqual(items[0].status, .online)
        XCTAssertEqual(items[0].rttMs, 42.4)
        XCTAssertEqual(items[0].lastSeenAt, "2026-12-10T10:00:00.000Z")
        XCTAssertEqual(h.load5, 0.4)
        XCTAssertEqual(h.load15, 0.25)
        XCTAssertEqual(h.cpuCount, 8)
        XCTAssertEqual(h.swapPercent, 12.5)
        XCTAssertEqual(h.swapTotalBytes, 2147483648)
        XCTAssertEqual(h.networkErrors, 3)
        XCTAssertEqual(h.addresses, ["10.0.0.5", "fe80::1"])
        XCTAssertEqual(h.hostname, "web-01")
        XCTAssertEqual(items[1].status, .unresponsive)
        XCTAssertNil(items[1].rttMs)
        XCTAssertEqual(items[2].status, .offline)
    }

    func testOlderGatewayWithoutNewFields() throws {
        let items = try decodeItems("""
        [{"id":"a","name":"a","online":true,"health":{"cpuPercent":5,"load1":0.1}},
         {"id":"b","name":"b","online":true,"health":null,"error":"timeout"},
         {"id":"c","name":"c","online":false},
         {"id":"d","name":"d","online":true,"status":"something-new","health":{"cpuPercent":"x","swapPercent":"y","addresses":"z"}}]
        """)
        XCTAssertEqual(items.map(\.status), [.online, .unresponsive, .offline, .online])
        let h = try XCTUnwrap(items[0].health)
        XCTAssertNil(h.load5); XCTAssertNil(h.load15); XCTAssertNil(h.swapPercent); XCTAssertNil(h.swapTotalBytes)
        XCTAssertNil(h.networkErrors); XCTAssertNil(h.hostname); XCTAssertNil(h.cpuCount)
        XCTAssertEqual(h.addresses, [])
        XCTAssertNil(items[0].rttMs)
        XCTAssertNil(items[0].lastSeenAt)
        // A value of the wrong type is unknown, never 0, and does not drop the rest.
        XCTAssertNotNil(items[3].health)
        XCTAssertNil(items[3].health?.cpuPercent)
        XCTAssertEqual(items[3].health?.addresses, [])
        XCTAssertEqual(FleetItem(id: "x", name: "x", online: true).status, .unresponsive)
        XCTAssertEqual(FleetItem(id: "x", name: "x", online: true, health: FleetHealth()).status, .online)
        XCTAssertEqual(FleetItem(id: "x", name: "x", online: false).status, .offline)
    }

    func testStatusTexts() {
        L.use("tr")
        let now = GatewayDates.parse("2026-12-10T12:00:00.000Z")!
        func offline(_ seen: String?) -> FleetItem { FleetItem(id: "o", name: "o", online: false, lastSeenAt: seen) }
        XCTAssertEqual(offline(nil).statusText(now: now), "Çevrimdışı")
        XCTAssertEqual(offline("not a date").statusText(now: now), "Çevrimdışı")
        XCTAssertEqual(offline("2026-12-10T11:59:30.000Z").statusText(now: now), "Son görülme: az önce")
        XCTAssertEqual(offline("2026-12-10T11:55:00.000Z").statusText(now: now), "Son görülme: 5 dk önce")
        XCTAssertEqual(offline("2026-12-10T10:00:00.000Z").statusText(now: now), "Son görülme: 2 sa önce")
        XCTAssertEqual(offline("2026-12-07T11:00:00.000Z").statusText(now: now), "Son görülme: 3 gün önce")
        XCTAssertEqual(offline("2026-12-10T12:05:00.000Z").statusText(now: now), "Son görülme: az önce") // clock skew
        XCTAssertEqual(FleetItem(id: "u", name: "u", online: true, error: "timeout").statusText(now: now), "Yanıt vermiyor")
        XCTAssertEqual(item().statusText(now: now), "Çevrimiçi")
        L.use("en")
        XCTAssertEqual(offline("2026-12-10T11:55:00.000Z").statusText(now: now), "Last seen: 5 min ago")
    }

    func testDetailTexts() {
        L.use("tr")
        let full = FleetHealth(load1: 0.5, load5: 0.4, load15: 0.25, swapPercent: 12, swapTotalBytes: 1024,
                               networkErrors: 7, addresses: ["10.0.0.5", "10.0.0.6"])
        L.use("en")
        XCTAssertEqual(FleetText.load(full, platform: "linux"), "Load 0.5 / 0.4 / 0.25")
        XCTAssertNil(FleetText.load(full, platform: "windows"))
        XCTAssertNil(FleetText.load(full, platform: "Win32"))
        XCTAssertEqual(FleetText.load(FleetHealth(load1: 1.25), platform: "darwin"), "Load 1.25")
        L.use("tr")
        XCTAssertTrue(FleetText.load(full, platform: "linux")?.hasPrefix("Yük ") == true)
        XCTAssertNil(FleetText.load(FleetHealth(), platform: "linux"))
        XCTAssertEqual(FleetText.swap(full), "Takas " + Percent.text(12))
        XCTAssertNil(FleetText.swap(FleetHealth(swapPercent: 0, swapTotalBytes: 0)))
        XCTAssertNil(FleetText.swap(FleetHealth(swapTotalBytes: 1024)))
        XCTAssertEqual(FleetText.latency(42.4), "Gecikme 42 ms")
        XCTAssertNil(FleetText.latency(nil))
        XCTAssertEqual(FleetText.networkErrors(7), "Ağ hatası: 7")
        XCTAssertNil(FleetText.networkErrors(0))
        XCTAssertNil(FleetText.networkErrors(nil))
        XCTAssertEqual(FleetText.primaryAddress(full), "10.0.0.5")
        XCTAssertNil(FleetText.primaryAddress(FleetHealth()))
        XCTAssertNil(FleetText.primaryAddress(nil))
    }

    func testGroups() {
        XCTAssertEqual(FleetSort.alertPercent, 90)
        XCTAssertEqual(FleetSort.group(item(cpu: 10, memory: 20, disk: 30)), .healthy)
        XCTAssertEqual(FleetSort.group(item(disk: 90)), .critical)
        XCTAssertEqual(FleetSort.group(item(memory: 95)), .critical)
        XCTAssertEqual(FleetSort.group(item(cpu: 80)), .warning)
        XCTAssertEqual(FleetSort.group(item(cpu: 79.9)), .healthy)
        // Swap alone only warns, even when full.
        let swapFull = FleetItem(id: "s", name: "s", online: true, health: FleetHealth(cpuPercent: 5, swapPercent: 99))
        XCTAssertEqual(FleetSort.group(swapFull), .warning)
        XCTAssertEqual(FleetSort.group(FleetItem(id: "u", name: "u", online: true, error: "timeout")), .critical)
        XCTAssertEqual(FleetSort.group(item(online: false)), .offline)
        // An offline device's old numbers do not count.
        XCTAssertEqual(FleetSort.group(FleetItem(id: "o", name: "o", online: false, health: FleetHealth(cpuPercent: 99))), .offline)
    }

    func testSortByImportanceThenName() {
        let list = [
            item("1", name: "zeta", online: false),
            item("2", name: "beta"),
            item("3", name: "Alpha"),
            item("4", name: "web", cpu: 85),
            FleetItem(id: "5", name: "mute", online: true, error: "timeout"),
            item("6", name: "disk", disk: 97),
            item("7", name: "alpha", online: false),
            item("8", name: "Beta"),
        ]
        XCTAssertEqual(FleetSort.sorted(list).map(\.id), ["6", "5", "4", "3", "2", "8", "7", "1"])
    }

    func testFilterAndSearch() {
        let web = FleetItem(id: "w", name: "Web Sunucu", online: true,
                            health: FleetHealth(cpuPercent: 10, addresses: ["10.0.0.5", "2001:db8::1"], hostname: "prod-web-01"))
        let hot = item("h", name: "db", cpu: 92)
        let warm = item("m", name: "cache", memory: 81)
        let mute = FleetItem(id: "u", name: "mute", online: true, error: "timeout")
        let gone = item("g", name: "old", online: false)
        let all = [gone, web, hot, warm, mute]
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "").map(\.id), ["h", "u", "m", "w", "g"])
        XCTAssertEqual(FleetSort.visible(all, filter: .problems, query: "").map(\.id), ["h", "u", "m"])
        XCTAssertEqual(FleetSort.visible(all, filter: .online, query: "").map(\.id), ["h", "u", "m", "w"])
        XCTAssertEqual(FleetSort.visible(all, filter: .offline, query: "").map(\.id), ["g"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "web sun").map(\.id), ["w"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: " PROD-WEB ").map(\.id), ["w"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "0.0.5").map(\.id), ["w"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "DB8::").map(\.id), ["w"])
        XCTAssertEqual(FleetSort.visible(all, filter: .offline, query: "web").map(\.id), [])
        XCTAssertEqual(FleetFilter(saved: "problems"), .problems)
        XCTAssertEqual(FleetFilter(saved: nil), .all)
        XCTAssertEqual(FleetFilter(saved: "bogus"), .all)
        L.use("tr")
        XCTAssertEqual(FleetFilter.allCases.map(\.title), ["Tümü", "Sorunlu", "Çevrimiçi", "Çevrimdışı"])
    }

    // MARK: OS version, SSH servers, safe ending

    func testKindViaCanEndAndOsVersionDecode() throws {
        let json = """
        [
          {"id":"a1","name":"venture","platform":"linux","online":true,"kind":"agent","canEndProcesses":true,
           "health":{"cpuPercent":5,"osVersion":"  Linux 24.04 Ubuntu "}},
          {"id":"a2","name":"old","platform":"windows","online":true,"health":{"cpuPercent":5}},
          {"id":"s1","name":"db-ssh","platform":"linux","agentVersion":null,"online":true,"status":"online",
           "kind":"ssh","via":"Orhan's MacBook","canEndProcesses":true,"rttMs":null,"lastSeenAt":null,"update":null,
           "health":{"cpuPercent":10,"networkReceivedBytes":null,"addresses":[],"osVersion":"Ubuntu 24.04 LTS"}},
          {"id":"s2","name":"gone","online":false,"status":"offline","kind":"ssh","via":" ","health":null,
           "error":"connector_offline"},
          {"id":"x","name":"odd","online":true,"kind":"robot","canEndProcesses":"yes","via":7,"health":{"osVersion":""}}
        ]
        """
        let items = try GatewayDates.decoder().decode([FleetItem].self, from: Data(json.utf8))
        XCTAssertEqual(items.map(\.kind), [.agent, .agent, .ssh, .ssh, .agent])
        XCTAssertEqual(items[0].health?.osVersion, "Linux 24.04 Ubuntu")
        XCTAssertTrue(items[0].canEndProcesses)
        // An older gateway: no kind (an agent), no canEndProcesses (false), no osVersion.
        XCTAssertFalse(items[1].canEndProcesses)
        XCTAssertNil(items[1].health?.osVersion)
        XCTAssertFalse(items[1].isSSH)
        // SSH: never ends processes, whatever the server says.
        XCTAssertTrue(items[2].isSSH)
        XCTAssertFalse(items[2].canEndProcesses)
        XCTAssertEqual(items[2].via, "Orhan's MacBook")
        XCTAssertEqual(items[2].health?.osVersion, "Ubuntu 24.04 LTS")
        XCTAssertNil(items[3].via)
        XCTAssertNil(items[3].viaText)
        // Unknown kind or wrong types fall back to the defaults.
        XCTAssertFalse(items[4].canEndProcesses)
        XCTAssertNil(items[4].via)
        XCTAssertNil(items[4].health?.osVersion)
        XCTAssertFalse(FleetItem(id: "s", name: "s", online: true, kind: .ssh, canEndProcesses: true).canEndProcesses)
    }

    func testSshTexts() {
        L.use("tr")
        let now = GatewayDates.parse("2026-12-10T12:00:00.000Z")!
        let viaMac = FleetItem(id: "s", name: "db", online: true, health: FleetHealth(cpuPercent: 1), kind: .ssh, via: "Orhan's MacBook")
        XCTAssertEqual(viaMac.viaText, "Orhan's MacBook üzerinden")
        XCTAssertNil(FleetItem(id: "a", name: "a", online: true, via: "Mac").viaText, "agents are not reached through a computer")
        let off = FleetItem(id: "s", name: "db", online: false, error: "connector_offline",
                            lastSeenAt: "2026-12-10T11:55:00.000Z", kind: .ssh, via: "Mac")
        XCTAssertEqual(off.statusText(now: now), "Bilgisayar çevrimdışı")
        XCTAssertEqual(off.errorText, "Bilgisayar çevrimdışı")
        let stuck = FleetItem(id: "s", name: "db", online: true, error: "ssh_failed", status: .unresponsive, kind: .ssh)
        XCTAssertEqual(stuck.statusText(now: now), "Yanıt vermiyor")
        XCTAssertNil(stuck.errorText, "a code like ssh_failed is not shown; the card says Yanıt vermiyor")
        L.use("en")
        XCTAssertEqual(viaMac.viaText, "via Orhan's MacBook")
        XCTAssertEqual(off.statusText(now: now), "Computer offline")
    }

    func testSshSortsFiltersAndSearchesLikeAgents() {
        let ssh = FleetItem(id: "s", name: "db-ssh", platform: "linux", online: true,
                            health: FleetHealth(cpuPercent: 95, osVersion: "Ubuntu 24.04 LTS"), kind: .ssh, via: "Mac")
        let sshOff = FleetItem(id: "o", name: "backup", online: false, error: "connector_offline", kind: .ssh)
        let agent = FleetItem(id: "a", name: "web", online: true,
                              health: FleetHealth(cpuPercent: 5, osVersion: "Windows 11 Pro"))
        let all = [sshOff, agent, ssh]
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "").map(\.id), ["s", "a", "o"])
        XCTAssertEqual(FleetSort.visible(all, filter: .problems, query: "").map(\.id), ["s"])
        XCTAssertEqual(FleetSort.visible(all, filter: .online, query: "").map(\.id), ["s", "a"])
        XCTAssertEqual(FleetSort.visible(all, filter: .offline, query: "").map(\.id), ["o"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "ubuntu 24").map(\.id), ["s"])
        XCTAssertEqual(FleetSort.visible(all, filter: .all, query: "WINDOWS 11").map(\.id), ["a"])
    }

    func testSshHasNoNetworkSpeed() {
        let t0 = Date(timeIntervalSince1970: 1_000)
        let ssh = FleetItem(id: "s", name: "db", online: true,
                            health: FleetHealth(networkReceivedBytes: 1000, networkTransmittedBytes: 1000), kind: .ssh)
        let agent = FleetItem(id: "a", name: "web", online: true,
                              health: FleetHealth(networkReceivedBytes: 1000, networkTransmittedBytes: 1000))
        XCTAssertNil(ssh.rateHealth)
        XCTAssertNotNil(agent.rateHealth)
        XCTAssertNil(FleetItem(id: "o", name: "o", online: false, health: FleetHealth()).rateHealth)
        var tracker = FleetRateTracker()
        _ = tracker.update(id: "s", health: ssh.rateHealth, at: t0)
        let later = FleetHealth(networkReceivedBytes: 3000, networkTransmittedBytes: 2000)
        let r = tracker.update(id: "s", health: FleetItem(id: "s", name: "db", online: true, health: later, kind: .ssh).rateHealth,
                               at: t0.addingTimeInterval(2))
        XCTAssertNil(r.rx)
        XCTAssertNil(r.tx)
        // The history line of an SSH server has its numbers but empty network columns.
        var rates = FleetRateTracker()
        let rows = FleetHistory.rows([FleetItem(id: "s", name: "db", online: true,
                                                health: FleetHealth(cpuPercent: 12, networkReceivedBytes: 5), kind: .ssh)],
                                     at: t0, rates: &rates, timeZone: istanbul)
        XCTAssertEqual(rows.count, 1)
        XCTAssertTrue(rows[0].line.contains(",12,"))
    }

    func testFleetFilterSetting() throws {
        XCTAssertNil(try JSONDecoder().decode(CenterSettings.self, from: Data("{}".utf8)).fleetFilter)
        var s = CenterSettings()
        s.fleetFilter = FleetFilter.offline.rawValue
        let back = try JSONDecoder().decode(CenterSettings.self, from: try JSONEncoder().encode(s))
        XCTAssertEqual(FleetFilter(saved: back.fleetFilter), .offline)
    }

    // MARK: GPU and temperatures (P5d)

    private func health(_ json: String) throws -> FleetHealth {
        try JSONDecoder().decode(FleetHealth.self, from: Data(json.utf8))
    }

    func testGpusAndTemperaturesDecode() throws {
        let h = try health("""
        {"cpuPercent":10,"gpus":[
          {"index":0,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":45.4,"memoryUsedMb":10444.8,
           "memoryTotalMb":24576,"temperatureC":72,"powerW":210.5},
          {"index":1,"name":"Radeon RX 7900","vendor":"AMD","utilization":null,"memoryUsedMb":null,"memoryTotalMb":0,
           "temperatureC":"hot","powerW":-1},
          "broken",
          {"index":2,"name":"","vendor":"matrox","utilization":250}
        ],"temperatures":{"cpuC":91.6}}
        """)
        XCTAssertEqual(h.gpus.count, 3)
        XCTAssertEqual(h.gpus[0].name, "NVIDIA GeForce RTX 4090")
        XCTAssertEqual(h.gpus[0].vendor, "nvidia")
        XCTAssertEqual(h.gpus[0].temperatureC, 72)
        XCTAssertEqual(h.gpus[1].vendor, "amd")
        XCTAssertNil(h.gpus[1].utilization)
        XCTAssertNil(h.gpus[1].memoryTotalMb)
        XCTAssertNil(h.gpus[1].temperatureC)
        XCTAssertNil(h.gpus[1].powerW)
        XCTAssertEqual(h.gpus[2].vendor, "other")
        XCTAssertEqual(h.gpus[2].utilization, 100)
        XCTAssertEqual(h.cpuTemperatureC, 91.6)
    }

    func testOlderAgentHasNoGpusOrTemperature() throws {
        let h = try health(#"{"cpuPercent":10,"gpus":"nope","temperatures":{"cpuC":null}}"#)
        XCTAssertEqual(h.gpus, [])
        XCTAssertNil(h.cpuTemperatureC)
        XCTAssertNil(try health(#"{"temperatures":[1]}"#).cpuTemperatureC)
        XCTAssertNil(FleetTemperature.cpuText(h))
        XCTAssertTrue(FleetTemperature.shown(h).gpus.isEmpty)
        let many = FleetHealth(gpus: (0..<20).map { FleetGpu(index: $0, name: "GPU") })
        XCTAssertEqual(many.gpus.count, 16)
    }

    func testGpuTextsAndLevels() {
        L.use("tr")
        let gpu = FleetGpu(index: 0, name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", utilization: 45.4,
                           memoryUsedMb: 10444.8, memoryTotalMb: 24576, temperatureC: 72.4)
        XCTAssertEqual(FleetTemperature.shortName(gpu), "RTX 4090")
        XCTAssertEqual(FleetTemperature.shortName(FleetGpu(index: 1, name: "Intel(R) UHD Graphics 630")), "UHD Graphics 630")
        XCTAssertEqual(FleetTemperature.shortName(FleetGpu(index: 3, name: "")), "GPU 3")
        XCTAssertEqual(FleetTemperature.shortName(FleetGpu(name: "NVIDIA")), "NVIDIA")
        XCTAssertEqual(FleetTemperature.shortName(FleetGpu(name: String(repeating: "x", count: 40))).count, 24)
        XCTAssertEqual(FleetTemperature.vramText(gpu), "10,2 / 24,0 GB")
        XCTAssertEqual(FleetTemperature.gpuText(gpu), "RTX 4090 · %45 · 10,2 / 24,0 GB · 72 °C")
        XCTAssertEqual(FleetTemperature.gpuText(gpu, temperature: false), "RTX 4090 · %45 · 10,2 / 24,0 GB")
        XCTAssertEqual(FleetTemperature.gpuText(FleetGpu(name: "Apple M2")), "Apple M2")
        XCTAssertEqual(FleetTemperature.cpuText(FleetHealth(cpuTemperatureC: 64.6)), "CPU 65 °C")

        XCTAssertEqual(FleetTemperature.gpuLevel(84.9), .normal)
        XCTAssertEqual(FleetTemperature.gpuLevel(85), .warning)
        XCTAssertEqual(FleetTemperature.gpuLevel(95), .danger)
        XCTAssertEqual(FleetTemperature.gpuLevel(nil), .normal)
        XCTAssertEqual(FleetTemperature.cpuLevel(89), .normal)
        XCTAssertEqual(FleetTemperature.cpuLevel(90), .warning)
        XCTAssertEqual(FleetTemperature.cpuLevel(120), .warning)

        let three = FleetHealth(gpus: [gpu, gpu, gpu])
        XCTAssertEqual(FleetTemperature.shown(three).gpus.count, 2)
        XCTAssertEqual(FleetTemperature.shown(three).more, 1)
        XCTAssertEqual(FleetTemperature.moreText(1), "+1 GPU")
        XCTAssertNil(FleetTemperature.moreText(0))

        L.use("en")
        XCTAssertEqual(FleetTemperature.vramText(gpu), "10.2 / 24.0 GB")
        XCTAssertEqual(FleetTemperature.gpuText(gpu), "RTX 4090 · 45% · 10.2 / 24.0 GB · 72 °C")
    }
}
