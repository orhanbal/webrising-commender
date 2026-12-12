import Foundation
import XCTest
@testable import CenterCore

/// İzleme → "Geçmiş": parsing GET …/metrics?range=… (series, odd values), the
/// range table, gaps over 1.5 steps, offline shading, the axes and the texts.
final class MetricHistoryTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private let utc = TimeZone(identifier: "UTC")!

    private func parse(_ text: String, requested: MetricRange = .standard) throws -> MetricHistory {
        MetricHistory(json: try JSONSerialization.jsonObject(with: Data(text.utf8)), requested: requested)
    }

    private func date(_ text: String) -> Date { GatewayDates.parse(text)! }

    /// 24h at 5 minutes: 10:00, 10:05, 10:10, then nothing until 10:30 (a gap), 10:35 offline.
    private var day: String {
        """
        {"target":{"kind":"device","id":"\(deviceId)","name":"web-1"},"range":"24h","stepSeconds":300,
         "from":"2026-12-11T10:40:00.000Z","to":"2026-12-12T10:40:00.000Z",
         "points":[
           {"t":"2026-12-12T10:05:00.000Z","online":1,"cpu":20.5,"cpuMax":40,"mem":50,"memMax":55,"disk":70,"load1":0.5,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":61.2},
           {"t":"2026-12-12T10:00:00.000Z","online":1,"cpu":10,"cpuMax":30,"mem":49,"memMax":50,"disk":70,"load1":0.25,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":60},
           {"t":"2026-12-12T10:10:00.000Z","online":0.8,"cpu":null,"cpuMax":null,"mem":51,"memMax":52,"disk":70.1,"load1":1.5,"swap":2,"cpuTemp":62},
           {"t":"2026-12-12T10:30:00.000Z","online":1,"cpu":30,"cpuMax":35,"mem":52,"memMax":53,"disk":70.2,"load1":0.75,"swap":1,"cpuTemp":63},
           {"t":"2026-12-12T10:35:00.000Z","online":0,"cpu":null,"mem":null,"disk":null,"load1":null,"swap":null},
           {"t":"not a date","cpu":99},
           {"cpu":99}],
         "series":["cpu","mem","disk","load1","swap","cpuTemp","gpuTemp","somethingNew"]}
        """
    }

    // MARK: parsing

    func testParsesTargetStepAndPointsOldestFirst() throws {
        let h = try parse(day)
        XCTAssertEqual(h.targetKind, "device")
        XCTAssertEqual(h.targetId, deviceId)
        XCTAssertEqual(h.targetName, "web-1")
        XCTAssertEqual(h.range, .day)
        XCTAssertEqual(h.stepSeconds, 300)
        XCTAssertEqual(h.from, date("2026-12-11T10:40:00.000Z"))
        XCTAssertEqual(h.to, date("2026-12-12T10:40:00.000Z"))
        // Points without a readable time are left out; the rest are sorted.
        XCTAssertEqual(h.points.count, 5)
        XCTAssertEqual(h.points.map(\.t), h.points.map(\.t).sorted())
        let first = h.points[0]
        XCTAssertEqual(first.value(.cpu), 10)
        XCTAssertEqual(first.maxValue(.cpu), 30)
        XCTAssertEqual(first.maxValue(.mem), 50)
        XCTAssertNil(first.maxValue(.disk))
        XCTAssertEqual(first.value(.cpuTemp), 60)
        XCTAssertNil(first.value(.gpuTemp))
        XCTAssertEqual(h.points[2].online, 0.8)
        XCTAssertNil(h.points[2].value(.cpu))
        XCTAssertFalse(h.points[2].isOffline)
        XCTAssertTrue(h.points[4].isOffline)
    }

    func testSeriesAreTheListedOnesWithValuesInAFixedOrder() throws {
        let h = try parse(day)
        // gpuTemp is listed but has no value; somethingNew is unknown; the order is the app's.
        XCTAssertEqual(h.series, [.cpu, .mem, .disk, .load1, .swap, .cpuTemp])
        XCTAssertFalse(h.isEmpty)
    }

    func testSeriesWithoutTheListComeFromTheValues() throws {
        let h = try parse("""
            {"range":"1h","points":[{"t":"2026-12-12T10:00:00Z","online":1,"gpuUtil":40,"gpuMem":12.5,"gpuTemp":71}]}
            """)
        XCTAssertEqual(h.series, [.gpuTemp, .gpuUtil, .gpuMem])
        // No stepSeconds: the range's own.
        XCTAssertEqual(h.stepSeconds, 60)
    }

    func testOddValuesAreIgnored() throws {
        let h = try parse("""
            {"range":"bogus","stepSeconds":"300","points":[{"t":"2026-12-12T10:00:00Z","online":7,"cpu":"12","mem":true,"disk":5}],
             "series":"cpu"}
            """, requested: .week)
        // An unknown range keeps the one asked for, and its step.
        XCTAssertEqual(h.range, .week)
        XCTAssertEqual(h.stepSeconds, 3600)
        XCTAssertNil(h.points[0].value(.cpu))
        XCTAssertNil(h.points[0].value(.mem))
        XCTAssertEqual(h.points[0].value(.disk), 5)
        // online is a fraction, clamped.
        XCTAssertEqual(h.points[0].online, 1)
        XCTAssertEqual(h.series, [.disk])
    }

    func testEmptyAnswers() throws {
        XCTAssertTrue(try parse("{}").isEmpty)
        XCTAssertTrue(try parse(#"{"range":"24h","stepSeconds":300,"points":[],"series":[]}"#).isEmpty)
        // Points that are all offline (no values): nothing to draw.
        XCTAssertTrue(try parse(#"{"points":[{"t":"2026-12-12T10:00:00Z","online":0}],"series":["cpu"]}"#).isEmpty)
        XCTAssertTrue(MetricHistory(json: nil).isEmpty)
        XCTAssertTrue(MetricHistory(json: [1, 2]).isEmpty)
    }

    func testDuplicateTimesKeepOnePoint() throws {
        let h = try parse("""
            {"stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:00:00.000Z","cpu":2}]}
            """)
        XCTAssertEqual(h.points.count, 1)
    }

    // MARK: ranges

    func testRangeTable() {
        XCTAssertEqual(MetricRange.allCases.map(\.rawValue), ["1h", "6h", "24h", "7d", "30d", "90d", "1y"])
        XCTAssertEqual(MetricRange.allCases.map(\.stepSeconds), [60, 60, 300, 3600, 21600, 86400, 86400])
        XCTAssertEqual(MetricRange.standard, .day)
        XCTAssertEqual(MetricRange.allCases.map(\.title), ["1 sa", "6 sa", "24 sa", "7 gün", "30 gün", "90 gün", "1 yıl"])
        XCTAssertFalse(MetricRange.day.showsDays)
        XCTAssertFalse(MetricRange.hour.showsDays)
        XCTAssertTrue(MetricRange.week.showsDays)
        XCTAssertTrue(MetricRange.year.showsDays)
        XCTAssertEqual(MetricRange.week.seconds, 7 * 86400)
    }

    func testPaths() {
        let device = ServerSubject.device(id: deviceId.uppercased(), name: "web-1")
        XCTAssertEqual(MetricHistories.path(device, range: .week), "/api/devices/\(deviceId)/metrics?range=7d")
        let ssh = ServerSubject.ssh(targetId: "ssh-0123456789abcdef01234567", name: "db")
        XCTAssertEqual(MetricHistories.path(ssh, range: .year), "/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=1y")
        XCTAssertNil(MetricHistories.path(.device(id: "../etc", name: "x"), range: .day))
        XCTAssertNil(MetricHistories.path(.ssh(targetId: "ssh-zz", name: "x"), range: .day))
    }

    // MARK: gaps and shading

    func testGapsOverOneAndAHalfStepsBreakTheLine() throws {
        let h = try parse(day)
        XCTAssertEqual(h.gapSeconds, 450)
        // Memory: 10:00, 10:05, 10:10 | (20 min gap) 10:30 | 10:35 has no value.
        let mem = h.segments(.mem)
        XCTAssertEqual(mem.map(\.count), [3, 1])
        XCTAssertEqual(mem[1][0].v, 52)
        // CPU: 10:00, 10:05 | 10:10 is null | 10:30.
        XCTAssertEqual(h.segments(.cpu).map(\.count), [2, 1])
        XCTAssertEqual(h.segments(.cpu, max: true).map { $0.map { $0.v } }, [[30, 40], [35]])
        // Disk has no maximum line.
        XCTAssertTrue(h.segments(.disk, max: true).isEmpty)
    }

    func testExactlyOneAndAHalfStepsStillJoins() throws {
        let h = try parse("""
            {"stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:01:30Z","cpu":2},
              {"t":"2026-12-12T10:03:01Z","cpu":3}]}
            """)
        XCTAssertEqual(h.segments(.cpu).map(\.count), [2, 1])
    }

    func testOfflineSpansMergeNeighbours() throws {
        let h = try parse("""
            {"stepSeconds":300,"points":[
              {"t":"2026-12-12T10:00:00Z","online":0.2,"cpu":1},{"t":"2026-12-12T10:05:00Z","online":0},
              {"t":"2026-12-12T10:10:00Z","online":1,"cpu":3},{"t":"2026-12-12T11:00:00Z","online":0.49},
              {"t":"2026-12-12T11:05:00Z","online":0.5,"cpu":4},{"t":"2026-12-12T11:10:00Z"}]}
            """)
        XCTAssertEqual(h.offlineSpans, [
            date("2026-12-12T10:00:00Z")..<date("2026-12-12T10:10:00Z"),
            date("2026-12-12T11:00:00Z")..<date("2026-12-12T11:05:00Z"),
        ])
        // No online value: not shaded.
        XCTAssertFalse(h.points.last!.isOffline)
    }

    // MARK: axes

    func testValueDomains() throws {
        let h = try parse(day)
        XCTAssertEqual(h.valueDomain(.cpu), 0...100)
        XCTAssertEqual(h.valueDomain(.swap), 0...100)
        // Load from 0 to a bit above the highest, in halves.
        XCTAssertEqual(h.valueDomain(.load1), 0...2)
        // Temperatures to the next 10 °C around 60–63.
        XCTAssertEqual(h.valueDomain(.cpuTemp), 50...70)
        // No values: a default box.
        XCTAssertEqual(h.valueDomain(.gpuTemp), 0...100)
        let low = try parse(#"{"points":[{"t":"2026-12-12T10:00:00Z","load1":0.1}]}"#)
        XCTAssertEqual(low.valueDomain(.load1), 0...1)
    }

    func testTimeDomain() throws {
        let h = try parse(day)
        let d = h.timeDomain()
        XCTAssertEqual(d.from, date("2026-12-11T10:40:00.000Z"))
        XCTAssertEqual(d.to, date("2026-12-12T10:40:00.000Z"))
        // Without from/to: the points and one step.
        let p = try parse("""
            {"stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:10:00Z","cpu":2}]}
            """)
        XCTAssertEqual(p.timeDomain().from, date("2026-12-12T10:00:00Z"))
        XCTAssertEqual(p.timeDomain().to, date("2026-12-12T10:11:00Z"))
        // Nothing at all: the range up to now.
        let now = date("2026-12-12T12:00:00Z")
        let e = try parse(#"{"range":"6h"}"#)
        XCTAssertEqual(e.timeDomain(now: now).from, date("2026-12-12T06:00:00Z"))
        XCTAssertEqual(e.timeDomain(now: now).to, now)
    }

    func testLayoutPlacesLinesBandsAndTicks() throws {
        let h = try parse("""
            {"range":"1h","stepSeconds":60,"from":"2026-12-12T10:00:00Z","to":"2026-12-12T11:00:00Z","points":[
              {"t":"2026-12-12T10:00:00Z","online":1,"cpu":0,"cpuMax":50},{"t":"2026-12-12T10:01:00Z","online":1,"cpu":100,"cpuMax":100},
              {"t":"2026-12-12T10:30:00Z","online":0},{"t":"2026-12-12T11:00:00Z","online":1,"cpu":50}]}
            """)
        let l = MetricChartLayout(history: h, series: .cpu, width: 600, height: 100)
        XCTAssertEqual(l.x(date("2026-12-12T10:00:00Z")), 0)
        XCTAssertEqual(l.x(date("2026-12-12T10:30:00Z")), 300)
        XCTAssertEqual(l.x(date("2026-12-12T12:00:00Z")), 600, "clamped to the box")
        XCTAssertEqual(l.y(0), 100)
        XCTAssertEqual(l.y(100), 0)
        XCTAssertEqual(l.y(150), 0, "clamped to the axis")
        XCTAssertEqual(l.lines, [[MetricXY(x: 0, y: 100), MetricXY(x: 10, y: 0)], [MetricXY(x: 600, y: 50)]])
        XCTAssertEqual(l.maxLines, [[MetricXY(x: 0, y: 50), MetricXY(x: 10, y: 0)]])
        XCTAssertEqual(l.offlineBands.count, 1)
        XCTAssertEqual(l.offlineBands[0].x0, 300)
        XCTAssertEqual(l.offlineBands[0].x1, 310, accuracy: 0.001)
        XCTAssertEqual(l.timeTicks(count: 4).count, 5)
        XCTAssertEqual(l.timeTicks(count: 4).last, date("2026-12-12T11:00:00Z"))
        XCTAssertEqual(l.valueTicks, [0, 50, 100])
        XCTAssertEqual(MetricChartLayout(history: h, series: .mem, width: 600, height: 100).maxLines, [])
        // The pointer: the nearest point, nothing in the middle of a gap.
        XCTAssertEqual(l.point(atX: 9)?.t, date("2026-12-12T10:01:00Z"))
        XCTAssertNil(l.point(atX: 150))
        XCTAssertEqual(l.point(atX: 300)?.t, date("2026-12-12T10:30:00Z"))
        XCTAssertEqual(l.point(atX: 2000)?.t, date("2026-12-12T11:00:00Z"))
        XCTAssertEqual(l.date(atX: -5), date("2026-12-12T10:00:00Z"))
    }

    // MARK: texts

    func testAxisAndPointTextsInLocalTime() {
        let t = date("2026-12-12T09:05:00Z")
        let istanbul = TimeZone(identifier: "Europe/Istanbul")!
        XCTAssertEqual(MetricHistories.axisText(t, range: .day, timeZone: utc), "09:05")
        XCTAssertEqual(MetricHistories.axisText(t, range: .day, timeZone: istanbul), "12:05")
        XCTAssertEqual(MetricHistories.axisText(t, range: .hour, timeZone: utc), "09:05")
        XCTAssertEqual(MetricHistories.axisText(t, range: .week, timeZone: utc), "12.12")
        XCTAssertEqual(MetricHistories.axisText(date("2026-12-12T22:00:00Z"), range: .month, timeZone: istanbul), "13.12")
        XCTAssertEqual(MetricHistories.pointTimeText(t, stepSeconds: 300, timeZone: utc), "12.12 09:05")
        XCTAssertEqual(MetricHistories.pointTimeText(t, stepSeconds: 86400, timeZone: utc), "12.12.2026")
    }

    func testValueTexts() {
        XCTAssertEqual(MetricHistories.valueText(.cpu, 41.6), Percent.text(42))
        XCTAssertEqual(MetricHistories.valueText(.cpu, nil), "–")
        XCTAssertEqual(MetricHistories.valueText(.cpu, .nan), "–")
        XCTAssertEqual(MetricHistories.valueText(.gpuTemp, 71.6), "72 °C")
        XCTAssertEqual(MetricHistories.valueText(.load1, 1.25), "1,25")
        XCTAssertEqual(MetricHistories.axisValueText(.load1, 1.5), "1,5")
        XCTAssertEqual(MetricHistories.axisValueText(.cpuTemp, 70), "70 °C")
        XCTAssertEqual(MetricHistories.axisValueText(.mem, 50), Percent.text(50))
        L.use("en")
        XCTAssertEqual(MetricHistories.valueText(.load1, 1.25), "1.25")
        XCTAssertEqual(MetricSeries.cpu.title, "CPU %")
        XCTAssertEqual(MetricRange.day.title, "24 h")
    }

    func testPointText() {
        let p = MetricHistory.Point(t: date("2026-12-12T09:05:00Z"), online: 0.2, values: [.cpu: 20], cpuMax: 71)
        XCTAssertEqual(MetricHistories.pointText(p, series: .cpu, stepSeconds: 300, timeZone: utc),
                       "12.12 09:05 · \(Percent.text(20)) (en çok \(Percent.text(71))) · çevrimdışı")
        XCTAssertEqual(MetricHistories.pointText(p, series: .disk, stepSeconds: 300, timeZone: utc), "12.12 09:05 · – · çevrimdışı")
    }

    func testSeriesUnits() {
        XCTAssertEqual(MetricSeries.allCases.filter(\.isPercent), [.cpu, .mem, .disk, .swap, .gpuUtil, .gpuMem])
        XCTAssertEqual(MetricSeries.cpu.maxKey, "cpuMax")
        XCTAssertEqual(MetricSeries.mem.maxKey, "memMax")
        XCTAssertNil(MetricSeries.load1.maxKey)
        XCTAssertEqual(MetricSeries.cpu.title, "İşlemci %")
        XCTAssertEqual(MetricHistories.title("web-1"), "Geçmiş — web-1")
    }

    func testErrors() {
        let device = ServerSubject.device(id: deviceId, name: "web-1")
        let ssh = ServerSubject.ssh(targetId: "ssh-0123456789abcdef01234567", name: "db")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.http, 400, "invalid_range", "x"), subject: device),
                       "Bu aralık desteklenmiyor.")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.http, 404, "not_found", "x"), subject: device),
                       "Bu sunucu ölçüm geçmişini henüz desteklemiyor.")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.http, 404, "", "x"), subject: ssh),
                       "Bu sunucu ölçüm geçmişini henüz desteklemiyor.")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.http, 404, "device_not_found", "x"), subject: device),
                       "Cihaz bulunamadı.")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.http, 404, "target_not_found", "x"), subject: ssh),
                       "Bu sunucu bulunamadı ya da paylaşılmıyor.")
        XCTAssertEqual(MetricHistories.errorText(GatewayError(.network, 0, "timeout", "zaman aşımı"), subject: device), "zaman aşımı")
    }
}
