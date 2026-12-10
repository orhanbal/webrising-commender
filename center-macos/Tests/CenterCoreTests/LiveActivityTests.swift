import Foundation
import XCTest
@testable import CenterCore

/// Update progress bars (texts, timing, the progress reports of the desktop
/// app and their throttle) and Canlı Akış (decoding, cursor and bootId, line format).
final class LiveActivityTests: XCTestCase {
    override func tearDown() { L.use("tr") }

    private let utc = TimeZone(identifier: "UTC")!

    private func devices(_ json: String) throws -> [Device] {
        try GatewayDates.decoder().decode([Device].self, from: Data(json.utf8))
    }

    private func progress(_ stage: String, percent: Double? = nil, message: String? = nil,
                          from: String? = nil, to: String? = nil) -> DeviceUpdateProgress {
        DeviceUpdateProgress(stage: stage, percent: percent, message: message,
                             startedAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T10:01:20.000Z",
                             fromVersion: from, toVersion: to)
    }

    // MARK: update progress

    func testDeviceAndFleetDecodeUpdate() async throws {
        let list = try devices("""
        [{"id":"a","name":"A","online":true,"update_available":true,"update_requested_at":"2026-12-10T10:00:00.000Z",
          "update":{"stage":"downloading","percent":34,"message":null,"startedAt":"2026-12-10T10:00:00.000Z",
                    "updatedAt":"2026-12-10T10:00:30.000Z","fromVersion":"1.0.2146","toVersion":null}},
         {"id":"b","name":"B","online":true,"update_available":true,"update_requested_at":null,
          "update":{"stage":"failed","percent":null,"message":"app_not_responding","startedAt":"2026-12-10T10:00:00.000Z",
                    "updatedAt":"2026-12-10T10:03:00.000Z","fromVersion":"1.0.2146","toVersion":null}},
         {"id":"c","name":"C","online":true,"update_available":false,"update":null},
         {"id":"d","name":"D","online":true,"update_available":false,"update":{"bad":true}}]
        """)
        XCTAssertEqual(list[0].update?.stage, "downloading")
        XCTAssertEqual(list[0].update?.percent, 34)
        XCTAssertEqual(list[0].update?.fromVersion, "1.0.2146")
        XCTAssertTrue(list[0].update?.isRunning == true)
        XCTAssertTrue(list[1].update?.isFailed == true)
        XCTAssertNil(list[2].update)
        XCTAssertNil(list[3].update)
        // A running update is "pending" (no button); after a failure the button comes back.
        XCTAssertEqual(list.map { FleetUpdate.state($0) }, [.pending, .available, .upToDate, .upToDate])
        XCTAssertEqual(FleetUpdate.updateAllTargets(list, inFlight: []).map(\.id), ["b"])
        XCTAssertEqual(UpdateProgressText.runningCount(list), 1)
        XCTAssertTrue(UpdateProgressText.retryShown(list[1].update, device: list[1]))
        XCTAssertFalse(UpdateProgressText.retryShown(list[0].update, device: list[0]))
        XCTAssertFalse(UpdateProgressText.retryShown(nil, device: list[1]))

        let transport = FakeTransport { _ in (200, """
        {"items":[{"id":"d1","name":"venture","online":true,"health":null,"error":null,
          "update":{"stage":"installing","percent":70,"message":null,"startedAt":"2026-12-10T10:00:00.000Z",
                    "updatedAt":"2026-12-10T10:00:30.000Z","fromVersion":null,"toVersion":null}},
         {"id":"d2","name":"laptop","online":false,"health":null,"error":null,"update":null}]}
        """) }
        let items = try await GatewayClient(baseURL: "https://x", transport: transport).fleetHealth(token: "t")
        XCTAssertEqual(items[0].update?.stage, "installing")
        XCTAssertNil(items[1].update)
        XCTAssertEqual(UpdateProgressText.runningCount(items), 1)
    }

    func testStatusTexts() {
        L.use("tr")
        XCTAssertEqual(UpdateProgressText.status(progress("waiting_app", percent: 5)),
                       "Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…")
        XCTAssertEqual(UpdateProgressText.status(progress("starting", percent: 5)), "Güncelleme başlatılıyor…")
        XCTAssertEqual(UpdateProgressText.status(progress("downloading", percent: 34)), "Yeni sürüm indiriliyor… %34")
        XCTAssertEqual(UpdateProgressText.status(progress("downloading")), "Yeni sürüm indiriliyor…")
        XCTAssertEqual(UpdateProgressText.status(progress("installing", percent: 70.4)), "Kuruluyor… %70")
        XCTAssertEqual(UpdateProgressText.status(progress("installing")), "Kuruluyor…")
        XCTAssertEqual(UpdateProgressText.status(progress("restarting", percent: 85)), "Yeniden başlatılıyor…")
        XCTAssertEqual(UpdateProgressText.status(progress("done", percent: 100, from: "1.0.2146", to: "1.0.2150")),
                       "Güncellendi: 1.0.2146 → 1.0.2150")
        XCTAssertEqual(UpdateProgressText.status(progress("done", to: "1.0.2150")), "Güncellendi: 1.0.2150")
        XCTAssertEqual(UpdateProgressText.status(progress("done")), "Güncellendi")
        XCTAssertEqual(UpdateProgressText.status(progress("failed", message: "app_not_responding")),
                       "Bu bilgisayardaki uygulama yanıt vermedi. Uygulama kapalı ya da eski bir sürüm; o bilgisayarda WECOMMANDER'ı bir kez açıp güncelleyin.")
        XCTAssertEqual(UpdateProgressText.status(progress("failed", message: "timeout")), "Güncelleme 15 dakikada bitmedi.")
        XCTAssertEqual(UpdateProgressText.status(progress("failed", message: "disk full")), "Güncelleme başarısız: disk full")
        XCTAssertEqual(UpdateProgressText.status(progress("failed")), "Güncelleme başarısız")
        XCTAssertEqual(UpdateProgressText.status(progress("failed", message: UpdateProgressReport.alreadyUpToDate)),
                       "Bu bilgisayardaki uygulama zaten güncel.")
        L.use("en")
        XCTAssertEqual(UpdateProgressText.status(progress("downloading", percent: 34)), "Downloading the new version… 34%")
        XCTAssertEqual(UpdateProgressText.summary(running: 2), "2 devices updating")
        L.use("tr")
        XCTAssertEqual(UpdateProgressText.summary(running: 2), "2 cihaz güncelleniyor")
        XCTAssertNil(UpdateProgressText.summary(running: 0))
    }

    func testBarFractionAndTone() {
        XCTAssertEqual(UpdateProgressText.fraction(progress("downloading", percent: 34)), 0.34)
        XCTAssertNil(UpdateProgressText.fraction(progress("waiting_app")))
        XCTAssertEqual(UpdateProgressText.fraction(progress("done")), 1)
        XCTAssertEqual(UpdateProgressText.fraction(progress("failed")), 1)
        XCTAssertEqual(UpdateProgressText.fraction(progress("installing", percent: 140)), 1)
        XCTAssertEqual(UpdateProgressText.tone(progress("installing")), .running)
        XCTAssertEqual(UpdateProgressText.tone(progress("done")), .done)
        XCTAssertEqual(UpdateProgressText.tone(progress("failed")), .failed)
    }

    func testElapsed() {
        L.use("tr")
        XCTAssertEqual(UpdateProgressText.elapsedText(45), "45 sn")
        XCTAssertEqual(UpdateProgressText.elapsedText(80), "1 dk 20 sn")
        XCTAssertEqual(UpdateProgressText.elapsedText(3900), "1 sa 5 dk")
        XCTAssertEqual(UpdateProgressText.elapsedText(-5), "0 sn")
        let now = GatewayDates.parse("2026-12-10T10:02:00.000Z")!
        // Running: until now; finished: until its last report.
        XCTAssertEqual(UpdateProgressText.elapsed(progress("installing"), now: now), 120)
        XCTAssertEqual(UpdateProgressText.elapsed(progress("done"), now: now), 80)
        XCTAssertNil(UpdateProgressText.elapsed(DeviceUpdateProgress(stage: "starting"), now: now))
        XCTAssertEqual(UpdateProgressText.line(progress("installing", percent: 70), now: now), "Kuruluyor… %70 · 2 dk 0 sn")
    }

    func testNewest() {
        let old = DeviceUpdateProgress(stage: "downloading", updatedAt: "2026-12-10T10:00:10.000Z")
        let new = DeviceUpdateProgress(stage: "installing", updatedAt: "2026-12-10T10:00:20.000Z")
        XCTAssertEqual(UpdateProgressText.newest(old, new), new)
        XCTAssertEqual(UpdateProgressText.newest(new, old), new)
        XCTAssertEqual(UpdateProgressText.newest(nil, old), old)
        XCTAssertEqual(UpdateProgressText.newest(old, nil), old)
        XCTAssertNil(UpdateProgressText.newest(nil, nil))
    }

    func testUpdateRunningError() async throws {
        let transport = FakeTransport { _ in (409, #"{"error":"update_running","via":"app","update":{"stage":"downloading"}}"#) }
        do {
            _ = try await GatewayClient(baseURL: "https://x", transport: transport)
                .requestAgentUpdate(token: "t", deviceId: "aaaaaaaa-0000-4000-8000-000000000001")
            XCTFail("expected update_running")
        } catch {
            L.use("tr")
            XCTAssertEqual(FleetUpdate.errorText(error, name: "web"), "web: Güncelleme zaten sürüyor")
        }
    }

    func testProgressReportAndThrottle() async throws {
        let transport = FakeTransport { _ in (200, #"{"ok":true,"recorded":true}"#) }
        let gateway = GatewayClient(baseURL: "https://x", transport: transport)
        try await gateway.reportUpdateProgress(token: "t", deviceId: "AAAAAAAA-0000-4000-8000-000000000001",
                                               stage: "downloading", percent: 140)
        try await gateway.reportUpdateProgress(token: "t", deviceId: "aaaaaaaa-0000-4000-8000-000000000001",
                                               stage: "failed", message: String(repeating: "x", count: 300))
        XCTAssertEqual(transport.calls[0].method, "POST")
        XCTAssertEqual(transport.calls[0].path, "/api/devices/aaaaaaaa-0000-4000-8000-000000000001/update-progress")
        XCTAssertEqual(transport.calls[0].auth, "Bearer t")
        XCTAssertEqual(transport.calls[0].body?["stage"] as? String, "downloading")
        XCTAssertEqual(transport.calls[0].body?["percent"] as? Int, 100)
        XCTAssertNil(transport.calls[0].body?["message"])
        XCTAssertEqual((transport.calls[1].body?["message"] as? String)?.count, 200)
        XCTAssertNil(transport.calls[1].body?["percent"])
        do {
            try await gateway.reportUpdateProgress(token: "t", deviceId: "nope", stage: "failed")
            XCTFail("expected invalid id")
        } catch {}
        XCTAssertEqual(transport.calls.count, 2)

        var throttle = UpdateProgressThrottle()
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertTrue(throttle.shouldSend(percent: 0, at: t0))
        XCTAssertFalse(throttle.shouldSend(percent: 0, at: t0.addingTimeInterval(5)))   // same percent
        XCTAssertFalse(throttle.shouldSend(percent: 10, at: t0.addingTimeInterval(1)))  // within 2 s
        XCTAssertTrue(throttle.shouldSend(percent: 20, at: t0.addingTimeInterval(2)))
        XCTAssertFalse(throttle.shouldSend(percent: 30, at: t0.addingTimeInterval(3)))
        XCTAssertTrue(throttle.shouldSend(percent: 100, at: t0.addingTimeInterval(3.1))) // 100 always
        XCTAssertFalse(throttle.shouldSend(percent: 100, at: t0.addingTimeInterval(9)))
    }

    func testReportsProgressOnlyForARemoteRequest() throws {
        let list = try devices("""
        [{"id":"AAAA","name":"Mac","online":true,"update_requested_at":"2026-12-10T10:00:00.000Z"},
         {"id":"bbbb","name":"B","online":true,"update":{"stage":"waiting_app"}},
         {"id":"cccc","name":"C","online":true,"update":{"stage":"done"}},
         {"id":"dddd","name":"D","online":true}]
        """)
        XCTAssertTrue(RemoteUpdate.reportsProgress(ownDeviceId: "aaaa", devices: list))
        XCTAssertTrue(RemoteUpdate.reportsProgress(ownDeviceId: "bbbb", devices: list))
        XCTAssertFalse(RemoteUpdate.reportsProgress(ownDeviceId: "cccc", devices: list))
        XCTAssertFalse(RemoteUpdate.reportsProgress(ownDeviceId: "dddd", devices: list))
        XCTAssertFalse(RemoteUpdate.reportsProgress(ownDeviceId: nil, devices: list))
        XCTAssertFalse(RemoteUpdate.reportsProgress(ownDeviceId: "eeee", devices: list))
    }

    // MARK: Canlı Akış

    private func line(_ seq: Int, kind: String = "done", device: String? = "D1", tool: String = "fs_read",
                      outcome: String? = "success", summary: String = "", ms: Double? = nil) -> LiveLine {
        LiveLine(seq: seq, at: "2026-12-10T11:05:09.000Z", kind: kind, deviceId: device, tool: tool,
                 outcome: outcome, summary: summary, durationMs: ms)
    }

    private func page(_ seqs: [Int], boot: String = "b1") -> LivePage {
        LivePage(items: seqs.map { line($0) }, last: seqs.last ?? 0, bootId: boot)
    }

    func testLiveActivityRequestAndDecoding() async throws {
        let transport = FakeTransport { _ in (200, """
        {"items":[{"seq":12,"at":"2026-12-10T11:05:09.000Z","kind":"start","callId":"c1","deviceId":"d1",
                   "tool":"fs_read","outcome":null,"risk":"low","summary":"C:\\\\Users\\\\x\\\\file.txt","durationMs":null,
                   "actor":"mcp","via":null},
                  {"seq":13,"at":"2026-12-10T11:05:09.120Z","kind":"done","callId":"c1","deviceId":"d1",
                   "tool":"fs_read","outcome":"success","risk":"low","summary":"","durationMs":120,"actor":"mcp","via":"claude"}],
         "last":13,"bootId":"abc"}
        """) }
        let result = try await GatewayClient(baseURL: "https://x", transport: transport).liveActivity(token: "t", after: 7)
        XCTAssertEqual(transport.calls[0].path, "/api/live/activity?after=7&wait=1")
        XCTAssertEqual(transport.calls[0].auth, "Bearer t")
        XCTAssertEqual(result.bootId, "abc")
        XCTAssertEqual(result.last, 13)
        XCTAssertEqual(result.items.map(\.seq), [12, 13])
        XCTAssertEqual(result.items[0].summary, "C:\\Users\\x\\file.txt")
        XCTAssertNil(result.items[0].outcome)
        XCTAssertEqual(result.items[1].durationMs, 120)
        XCTAssertEqual(result.items[1].via, "claude")

        let denied = FakeTransport { _ in (403, #"{"error":"forbidden"}"#) }
        do {
            _ = try await GatewayClient(baseURL: "https://x", transport: denied).liveActivity(token: "t", after: 0)
            XCTFail("expected 403")
        } catch {
            L.use("tr")
            XCTAssertTrue(LiveFormat.isForbidden(error))
            XCTAssertEqual(LiveFormat.errorText(error), "Canlı Akış için yönetici veya sahip rolü gerekir.")
        }
        XCTAssertFalse(LiveFormat.isForbidden(GatewayError(.network, 0, "network", "x")))
    }

    func testFeedCursorAndBootId() {
        var feed = LiveFeed()
        XCTAssertEqual(feed.cursor, 0)
        XCTAssertTrue(feed.apply(page([1, 2, 3])))
        XCTAssertEqual(feed.cursor, 3)
        XCTAssertEqual(feed.bootId, "b1")
        // An empty reply (the long poll timed out) changes nothing.
        XCTAssertFalse(feed.apply(LivePage(items: [], last: 3, bootId: "b1")))
        XCTAssertEqual(feed.cursor, 3)
        // Lines already held are not added twice.
        XCTAssertTrue(feed.apply(page([3, 4])))
        XCTAssertEqual(feed.lines.map(\.seq), [1, 2, 3, 4])
        // The cursor is the last line received, not the server's `last` (a reply holds at most 200 lines).
        XCTAssertTrue(feed.apply(LivePage(items: [line(5)], last: 400, bootId: "b1")))
        XCTAssertEqual(feed.cursor, 5)
        // The server restarted: clear and start again from 0.
        XCTAssertTrue(feed.apply(page([1], boot: "b2")))
        XCTAssertEqual(feed.lines, [])
        XCTAssertEqual(feed.cursor, 0)
        XCTAssertEqual(feed.bootId, "b2")
        XCTAssertTrue(feed.apply(page([1, 2], boot: "b2")))
        XCTAssertEqual(feed.lines.map(\.seq), [1, 2])
        // "Temizle" keeps the cursor.
        feed.clear()
        XCTAssertEqual(feed.lines, [])
        XCTAssertEqual(feed.cursor, 2)
        feed.reset()
        XCTAssertEqual(feed, LiveFeed())
    }

    func testFeedKeepsTheLast1000Lines() {
        var feed = LiveFeed()
        for start in stride(from: 1, through: 1200, by: 200) {
            feed.apply(page(Array(start..<(start + 200))))
        }
        XCTAssertEqual(feed.lines.count, LiveFeed.maxLines)
        XCTAssertEqual(feed.lines.first?.seq, 201)
        XCTAssertEqual(feed.lines.last?.seq, 1200)
        XCTAssertEqual(feed.cursor, 1200)
    }

    func testLineFormat() {
        L.use("tr")
        let names = ["d1": "venture"]
        let start = LiveFormat.row(line(1, kind: "start", device: "D1", outcome: nil, summary: "C:\\x.txt"), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(start.plain, "11:05:09  venture   ▶ fs_read  C:\\x.txt")
        XCTAssertEqual(start.tone, .accent)
        let ok = LiveFormat.row(line(2, ms: 120), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(ok.plain, "11:05:09  venture   ✓ fs_read  120 ms")
        XCTAssertEqual(ok.tone, .success)
        let failed = LiveFormat.row(line(3, outcome: "error", summary: "ENOENT"), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(failed.plain, "11:05:09  venture   ✗ fs_read  error: ENOENT")
        XCTAssertEqual(failed.tone, .danger)
        let denied = LiveFormat.row(line(4, outcome: "denied"), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(denied.text, "fs_read  denied")
        XCTAssertEqual(denied.tone, .danger)
        let waiting = LiveFormat.row(line(5, outcome: "approval_pending"), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(waiting.plain, "11:05:09  venture   ⏸ fs_read  onay bekliyor")
        XCTAssertEqual(waiting.tone, .warning)
        let other = LiveFormat.row(line(6, outcome: "approval_restored"), names: names, width: 8, timeZone: utc)
        XCTAssertEqual(other.mark, "•")
        XCTAssertEqual(other.text, "fs_read approval_restored")
        XCTAssertEqual(other.tone, .muted)
        // Unknown device: the first 8 characters of its id; none: "—".
        XCTAssertEqual(LiveFormat.deviceName("0123456789abcdef", names: names), "01234567")
        XCTAssertEqual(LiveFormat.deviceName(nil, names: names), "—")
        XCTAssertEqual(LiveFormat.deviceName("D1", names: names), "venture")
        XCTAssertEqual(LiveFormat.pad("a-very-long-device-name", width: 8), "a-very-…")
        XCTAssertEqual(LiveFormat.pad("ab", width: 4), "ab  ")
        XCTAssertEqual(LiveFormat.padWidth([:]), 8)
        XCTAssertEqual(LiveFormat.padWidth(["a": String(repeating: "x", count: 30)]), 16)
        XCTAssertEqual(LiveFormat.time("not a date", timeZone: utc), "not a date")
        XCTAssertNil(LiveFormat.duration(nil))
    }

    func testFilterAndCopy() {
        let lines = [
            line(1, kind: "start", device: "D1", outcome: nil),
            line(2, device: "D1", outcome: "error"),
            line(3, device: "d2", outcome: "denied"),
            line(4, device: "d2", outcome: "approval_pending"),
            line(5, device: nil, outcome: "success"),
        ]
        XCTAssertEqual(LiveFormat.filter(lines, deviceId: nil, errorsOnly: false).count, 5)
        XCTAssertEqual(LiveFormat.filter(lines, deviceId: "d1", errorsOnly: false).map(\.seq), [1, 2])
        XCTAssertEqual(LiveFormat.filter(lines, deviceId: nil, errorsOnly: true).map(\.seq), [2, 3])
        XCTAssertEqual(LiveFormat.filter(lines, deviceId: "D2", errorsOnly: true).map(\.seq), [3])
        let text = LiveFormat.text(Array(lines.prefix(2)), names: ["d1": "venture"], timeZone: utc)
        XCTAssertEqual(text.split(separator: "\n").count, 2)
        XCTAssertTrue(text.hasPrefix("11:05:09  venture   ▶ fs_read"))
    }
    // MARK: follow-up: update steps in the feed, newest first, one update button

    func testEventLines() throws {
        L.use("tr")
        let json = """
        {"items":[{"seq":20,"at":"2026-12-10T11:05:09.000Z","kind":"event","callId":null,"deviceId":"d1",
                   "tool":"agent_update","outcome":"downloading","risk":null,
                   "summary":"venture: yeni sürüm indiriliyor · %34","durationMs":null,"actor":null,"via":null}],
         "last":20,"bootId":"b"}
        """
        let page = try JSONDecoder().decode(LivePage.self, from: Data(json.utf8))
        XCTAssertEqual(page.items.count, 1)
        let names = ["d1": "venture"]
        let running = LiveFormat.row(page.items[0], names: names, width: 8, timeZone: utc)
        XCTAssertEqual(running.mark, LiveFormat.eventMark)
        XCTAssertEqual(running.text, "venture: yeni sürüm indiriliyor · %34")
        XCTAssertEqual(running.tone, .accent)
        XCTAssertEqual(running.plain, "11:05:09  venture   ⬇ venture: yeni sürüm indiriliyor · %34")
        XCTAssertFalse(page.items[0].isError)

        let done = LiveFormat.row(line(21, kind: "event", tool: "agent_update", outcome: "success",
                                       summary: "content: güncellendi (1.0.2146 → 1.0.2153)"),
                                  names: names, width: 8, timeZone: utc)
        XCTAssertEqual(done.tone, .success)
        XCTAssertEqual(done.text, "content: güncellendi (1.0.2146 → 1.0.2153)")
        let failedLine = line(22, kind: "event", tool: "agent_update", outcome: "error", summary: "venture: güncellenemedi")
        XCTAssertEqual(LiveFormat.row(failedLine, names: names, width: 8, timeZone: utc).tone, .danger)
        XCTAssertTrue(failedLine.isError)
        // Without a summary: the tool and the stage.
        let bare = LiveFormat.row(line(23, kind: "event", tool: "agent_update", outcome: "installing"),
                                  names: names, width: 8, timeZone: utc)
        XCTAssertEqual(bare.text, "agent_update  installing")
        XCTAssertEqual(LiveFormat.filter([failedLine, line(24, kind: "event", outcome: "starting")],
                                         deviceId: nil, errorsOnly: true).map(\.seq), [22])
    }

    func testUnknownKindIsAPlainLine() throws {
        let json = #"{"items":[{"seq":1,"kind":"mystery","tool":"x","summary":"hello"},{"seq":2}],"last":2,"bootId":"b"}"#
        let page = try JSONDecoder().decode(LivePage.self, from: Data(json.utf8))
        XCTAssertEqual(page.items.count, 2)
        let odd = LiveFormat.row(page.items[0], names: [:], width: 8, timeZone: utc)
        XCTAssertEqual(odd.mark, "•")
        XCTAssertEqual(odd.text, "x  hello")
        XCTAssertEqual(odd.tone, .muted)
        XCTAssertFalse(page.items[0].isError)
        // Missing fields still render.
        let empty = LiveFormat.row(page.items[1], names: [:], width: 8, timeZone: utc)
        XCTAssertEqual(empty.device, "—       ")
        XCTAssertFalse(empty.text.isEmpty)
    }

    func testNewestFirstKeepsTheFeedInOrder() {
        var feed = LiveFeed()
        feed.apply(page([1, 2, 3]))
        feed.apply(page([4, 5]))
        XCTAssertEqual(LiveFormat.newestFirst(feed.lines).map(\.seq), [5, 4, 3, 2, 1])
        // The feed itself and "Kopyala" stay chronological.
        XCTAssertEqual(feed.lines.map(\.seq), [1, 2, 3, 4, 5])
        let text = LiveFormat.text(feed.lines, names: [:], timeZone: utc)
        XCTAssertEqual(text.split(separator: "\n").count, 5)
        XCTAssertEqual(LiveFormat.newestFirst([]), [])
    }

    func testBarOnlyWhileRunning() {
        L.use("tr")
        XCTAssertTrue(UpdateProgressText.showsBar(progress("downloading", percent: 34)))
        XCTAssertTrue(UpdateProgressText.showsBar(progress("waiting_app")))
        XCTAssertFalse(UpdateProgressText.showsBar(progress("done", from: "1.0.2146", to: "1.0.2153")))
        XCTAssertFalse(UpdateProgressText.showsBar(progress("failed", message: "timeout")))
        let now = GatewayDates.parse("2026-12-10T10:02:00.000Z")!
        // Finished or failed: the short text alone, without the elapsed time.
        XCTAssertEqual(UpdateProgressText.line(progress("done", from: "1.0.2146", to: "1.0.2153"), now: now),
                       "Güncellendi: 1.0.2146 → 1.0.2153")
        XCTAssertEqual(UpdateProgressText.line(progress("failed", message: "timeout"), now: now),
                       "Güncelleme 15 dakikada bitmedi.")
    }

    func testOneUpdateButton() throws {
        let list = try devices("""
        [{"id":"a","name":"A","online":true,"update_available":true},
         {"id":"b","name":"B","online":true,"update_available":false},
         {"id":"c","name":"C","online":true},
         {"id":"d","name":"D","online":true,"update_available":true,
          "update":{"stage":"installing","startedAt":"2026-12-10T10:00:00.000Z"}},
         {"id":"e","name":"E","online":true,"update_available":true,
          "update":{"stage":"failed","message":"timeout"}},
         {"id":"f","name":"F","online":true,"update_available":false,
          "update":{"stage":"done","fromVersion":"1.0.2146","toVersion":"1.0.2153"}},
         {"id":"g","name":"G","online":true,"update_available":true,"update_requested_at":"2026-12-10T10:00:00.000Z"}]
        """)
        let actions = list.map { FleetUpdate.action($0, progress: $0.update) }
        XCTAssertEqual(actions, [.update, .upToDate, .hidden, .hidden, .update, .upToDate, .waiting])
        // A running report from İzleme hides the button even when the device list is older.
        XCTAssertEqual(FleetUpdate.action(list[0], progress: DeviceUpdateProgress(stage: "downloading")), .hidden)
        // A request with a failed report: the button comes back.
        XCTAssertEqual(FleetUpdate.action(list[6], progress: DeviceUpdateProgress(stage: "failed")), .update)
    }

    func testUpdateErrorsAreNeverEmpty() {
        L.use("tr")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 500, "", ""), name: "web"), "web: HTTP 500")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 502, "bad_gateway", " "), name: "web"),
                       "web: bad_gateway (HTTP 502)")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.network, 0, "", ""), name: "web"), "web: Güncelleme başarısız")
        XCTAssertEqual(FleetUpdate.errorText(GatewayError(.http, 500, "x", "Sunucu hatası"), name: "web"), "web: Sunucu hatası")
    }
}
