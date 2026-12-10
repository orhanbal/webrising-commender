import Foundation
import XCTest
@testable import CenterCore

/// İzleme: health decoding, network rates, alert debounce, the history CSV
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

    // MARK: alerts

    func testAlertNeedsThreeHighPollsAndFiresOnce() {
        L.use("tr")
        var tracker = FleetAlertTracker()
        XCTAssertEqual(tracker.evaluate([item(disk: 93)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 95)]), [])
        let third = tracker.evaluate([item(disk: 93)])
        XCTAssertEqual(third.map(\.kind), [.disk])
        XCTAssertEqual(third.first?.value, 93)
        XCTAssertTrue(third[0].text.hasPrefix("venture: disk "))
        XCTAssertTrue(third[0].text.contains("93"))
        XCTAssertTrue(third[0].text.hasSuffix("dolu"))
        // Still high, or between 85 and 90: no repeat.
        XCTAssertEqual(tracker.evaluate([item(disk: 96)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 87)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 91)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 91)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 91)]), [])
        // Below 85 clears it; three high polls alert again.
        XCTAssertEqual(tracker.evaluate([item(disk: 80)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 92)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 92)]), [])
        XCTAssertEqual(tracker.evaluate([item(disk: 92)]).map(\.kind), [.disk])
    }

    func testAlertStreakBreaksOnLowOrMissingReading() {
        var tracker = FleetAlertTracker()
        XCTAssertEqual(tracker.evaluate([item(cpu: 99)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 50)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: nil)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99, memory: 99)]).map(\.kind), [.cpu])
        // Each device and value is counted on its own.
        XCTAssertEqual(tracker.evaluate([item(cpu: 99, memory: 99), item("d2", name: "b", memory: 95)]), [])
        XCTAssertEqual(tracker.evaluate([item(cpu: 99, memory: 99), item("d2", name: "b", memory: 95)]).map(\.kind), [.memory])
        let both = tracker.evaluate([item(cpu: 99, memory: 99), item("d2", name: "b", memory: 95)])
        XCTAssertEqual(both.map(\.deviceId), ["d2"])
    }

    func testOfflineAlertOnceUntilBackOnline() {
        L.use("tr")
        var tracker = FleetAlertTracker()
        // Offline from the first poll: nothing (it was never seen online).
        XCTAssertEqual(tracker.evaluate([item(online: false)]), [])
        XCTAssertEqual(tracker.evaluate([item(online: true)]), [])
        let gone = tracker.evaluate([item(online: false)])
        XCTAssertEqual(gone.map(\.kind), [.offline])
        XCTAssertEqual(gone.first?.text, "venture: çevrimdışı oldu")
        XCTAssertEqual(tracker.evaluate([item(online: false)]), [])
        XCTAssertEqual(tracker.evaluate([item(online: true)]), [])
        XCTAssertEqual(tracker.evaluate([item(online: false)]).map(\.kind), [.offline])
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
}
