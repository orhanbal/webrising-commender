import Foundation

// İzleme → "Geçmiş" (P5e, INF-15): the server's metric history of one device or
// shared SSH server, GET /api/devices/:id/metrics?range=… and
// /api/ssh-targets/:id/metrics?range=… (the same JSON as the MCP tool
// metric_history). Read-only. The server picks the resolution from the range
// (1 min raw up to 6 hours, 5 min for a day, hourly for a week, 6 hours for
// 30 days, daily beyond) and leaves out buckets without samples: the apps
// break the line where two points are more than 1.5 steps apart and shade
// where the machine was mostly offline. Everything here is plain numbers so
// the Mac app and the iPhone app draw the same charts (SwiftUI Path).

/// The range picker: "1 sa" … "1 yıl"; the raw value is the API's `range`.
public enum MetricRange: String, CaseIterable, Identifiable, Sendable {
    case hour = "1h", sixHours = "6h", day = "24h", week = "7d", month = "30d", quarter = "90d", year = "1y"

    /// What the window opens with.
    public static let standard: MetricRange = .day

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .hour: return L.t("1 sa")
        case .sixHours: return L.t("6 sa")
        case .day: return L.t("24 sa")
        case .week: return L.t("7 gün")
        case .month: return L.t("30 gün")
        case .quarter: return L.t("90 gün")
        case .year: return L.t("1 yıl")
        }
    }

    /// How far back the range reaches.
    public var seconds: TimeInterval {
        switch self {
        case .hour: return 3600
        case .sixHours: return 6 * 3600
        case .day: return 86400
        case .week: return 7 * 86400
        case .month: return 30 * 86400
        case .quarter: return 90 * 86400
        case .year: return 365 * 86400
        }
    }

    /// The bucket the server answers with (its `stepSeconds`; this is the fallback when missing).
    public var stepSeconds: Int {
        switch self {
        case .hour, .sixHours: return 60
        case .day: return 300
        case .week: return 3600
        case .month: return 6 * 3600
        case .quarter, .year: return 86400
        }
    }

    /// Time axis: "HH:mm" up to a day, "dd.MM" beyond.
    public var showsDays: Bool { seconds > 86400 }
}

/// One chart of "Geçmiş"; the raw value is the JSON key of a point.
public enum MetricSeries: String, CaseIterable, Identifiable, Sendable {
    case cpu, mem, disk, load1, swap, gpuTemp, gpuUtil, gpuMem, cpuTemp

    public enum Unit: Sendable { case percent, celsius, load }

    public var id: String { rawValue }

    public var unit: Unit {
        switch self {
        case .cpu, .mem, .disk, .swap, .gpuUtil, .gpuMem: return .percent
        case .gpuTemp, .cpuTemp: return .celsius
        case .load1: return .load
        }
    }

    /// Percent charts have a fixed 0–100 axis; the others scale to their values.
    public var isPercent: Bool { unit == .percent }

    /// CPU and memory also carry the bucket's maximum (drawn as a faint line).
    public var maxKey: String? {
        switch self {
        case .cpu: return "cpuMax"
        case .mem: return "memMax"
        default: return nil
        }
    }

    public var title: String {
        switch self {
        case .cpu: return L.t("İşlemci %")
        case .mem: return L.t("Bellek %")
        case .disk: return L.t("Disk %")
        case .load1: return L.t("Yük (1 dk)")
        case .swap: return L.t("Swap %")
        case .gpuTemp: return L.t("GPU sıcaklığı °C")
        case .gpuUtil: return L.t("GPU kullanımı %")
        case .gpuMem: return L.t("GPU belleği %")
        case .cpuTemp: return L.t("İşlemci sıcaklığı °C")
        }
    }
}

/// A point of a chart in view coordinates (y down).
public struct MetricXY: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public init(x: Double, y: Double) { self.x = x; self.y = y }
}

/// The whole answer. Odd or missing fields never fail the parse.
public struct MetricHistory: Equatable, Sendable {
    /// One bucket (or one raw minute). Values are averages; `online` is the fraction of samples online.
    public struct Point: Equatable, Identifiable, Sendable {
        public var t: Date
        public var online: Double?
        public var values: [MetricSeries: Double]
        public var cpuMax: Double?
        public var memMax: Double?
        public var id: Date { t }

        public init(t: Date, online: Double? = nil, values: [MetricSeries: Double] = [:], cpuMax: Double? = nil, memMax: Double? = nil) {
            self.t = t; self.online = online; self.values = values; self.cpuMax = cpuMax; self.memMax = memMax
        }

        public func value(_ series: MetricSeries) -> Double? { values[series] }

        /// The bucket's maximum of CPU or memory; nil for the other series.
        public func maxValue(_ series: MetricSeries) -> Double? {
            switch series {
            case .cpu: return cpuMax
            case .mem: return memMax
            default: return nil
            }
        }

        /// Mostly offline in this bucket (shaded on the charts).
        public var isOffline: Bool {
            guard let online else { return false }
            return online < 0.5
        }
    }

    /// device or ssh.
    public var targetKind: String
    public var targetId: String
    public var targetName: String
    public var range: MetricRange
    public var stepSeconds: Int
    public var from: Date?
    public var to: Date?
    /// Oldest first, one per time.
    public var points: [Point]
    /// The charts to draw, in a fixed order (CPU, memory, disk, load, swap, GPU, CPU temperature):
    /// the ones the server lists that have at least one value.
    public var series: [MetricSeries]

    public init(json value: Any?, requested: MetricRange = .standard) {
        let o = value as? [String: Any] ?? [:]
        let c = ServerAlertContexts.self
        let target = o["target"] as? [String: Any] ?? [:]
        targetKind = c.string(target["kind"]) ?? "device"
        targetId = c.string(target["id"]) ?? ""
        targetName = c.string(target["name"]) ?? ""
        range = c.string(o["range"]).flatMap(MetricRange.init(rawValue:)) ?? requested
        if let step = c.number(o["stepSeconds"]), step >= 1, step <= 366 * 86400 {
            stepSeconds = Int(step)
        } else {
            stepSeconds = range.stepSeconds
        }
        from = c.date(o["from"])
        to = c.date(o["to"])
        var byTime: [Date: Point] = [:]
        for item in o["points"] as? [Any] ?? [] {
            guard let p = item as? [String: Any], let t = c.date(p["t"]) else { continue }
            var values: [MetricSeries: Double] = [:]
            for s in MetricSeries.allCases {
                if let v = c.number(p[s.rawValue]) { values[s] = v }
            }
            let online = c.number(p["online"]).map { Swift.min(Swift.max($0, 0), 1) }
            byTime[t] = Point(t: t, online: online, values: values, cpuMax: c.number(p["cpuMax"]), memMax: c.number(p["memMax"]))
        }
        points = byTime.values.sorted { $0.t < $1.t }
        let listed: Set<MetricSeries>
        if let names = o["series"] as? [Any] {
            listed = Set(names.compactMap { ($0 as? String).flatMap(MetricSeries.init(rawValue:)) })
        } else {
            listed = Set(MetricSeries.allCases)
        }
        let shown = points
        series = MetricSeries.allCases.filter { s in listed.contains(s) && shown.contains { $0.value(s) != nil } }
    }

    /// Nothing to draw: "Bu aralıkta ölçüm yok."
    public var isEmpty: Bool { points.isEmpty || series.isEmpty }

    /// Two points further apart than this are not joined.
    public var gapSeconds: TimeInterval { Double(stepSeconds) * 1.5 }

    /// The time axis: the server's from/to, else the points (or the range up to `now`).
    public func timeDomain(now: Date = Date()) -> (from: Date, to: Date) {
        if let from, let to, from < to { return (from, to) }
        if let first = points.first?.t, let last = points.last?.t, first < last {
            return (first, last.addingTimeInterval(Double(stepSeconds)))
        }
        let end = to ?? points.last?.t.addingTimeInterval(Double(stepSeconds)) ?? now
        return (end.addingTimeInterval(-range.seconds), end)
    }

    /// The pieces of one line: a value missing or a gap over 1.5 steps ends a piece. `max`: the
    /// bucket maxima of CPU or memory instead of the averages.
    public func segments(_ s: MetricSeries, max: Bool = false) -> [[(t: Date, v: Double)]] {
        var out: [[(t: Date, v: Double)]] = []
        var current: [(t: Date, v: Double)] = []
        for p in points {
            guard let v = max ? p.maxValue(s) : p.value(s) else {
                if !current.isEmpty { out.append(current); current = [] }
                continue
            }
            if let last = current.last, p.t.timeIntervalSince(last.t) > gapSeconds {
                out.append(current)
                current = []
            }
            current.append((p.t, v))
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    /// The times the machine was mostly offline (online < 0.5), each bucket one step long, neighbours merged.
    public var offlineSpans: [Range<Date>] {
        var out: [Range<Date>] = []
        let step = Double(stepSeconds)
        for p in points where p.isOffline {
            let span = p.t..<p.t.addingTimeInterval(step)
            if let last = out.last, span.lowerBound <= last.upperBound {
                out[out.count - 1] = last.lowerBound..<Swift.max(last.upperBound, span.upperBound)
            } else {
                out.append(span)
            }
        }
        return out
    }

    /// The value axis: 0–100 for percents; temperatures to the next 10 °C around the values; load from 0.
    public func valueDomain(_ s: MetricSeries) -> ClosedRange<Double> {
        if s.isPercent { return 0...100 }
        var values: [Double] = []
        for p in points {
            if let v = p.value(s) { values.append(v) }
            if let v = p.maxValue(s) { values.append(v) }
        }
        guard let lo = values.min(), let hi = values.max() else {
            return s.unit == .load ? 0...1 : 0...100
        }
        switch s.unit {
        case .load:
            return 0...Swift.max(1, (hi * 1.15 * 2).rounded(.up) / 2)
        case .celsius:
            let bottom = Swift.max(0, ((lo - 5) / 10).rounded(.down) * 10)
            var top = ((hi + 5) / 10).rounded(.up) * 10
            if top <= bottom { top = bottom + 10 }
            return bottom...top
        case .percent:
            return 0...100
        }
    }

    /// The point nearest to `date`, if one lies within half a gap (or `tolerance`) of it.
    public func nearest(to date: Date, tolerance: TimeInterval = 0) -> Point? {
        guard !points.isEmpty else { return nil }
        var lo = 0, hi = points.count - 1
        while lo < hi {
            let mid = (lo + hi) / 2
            if points[mid].t < date { lo = mid + 1 } else { hi = mid }
        }
        var best = points[lo]
        if lo > 0, abs(points[lo - 1].t.timeIntervalSince(date)) < abs(best.t.timeIntervalSince(date)) {
            best = points[lo - 1]
        }
        let limit = Swift.max(gapSeconds / 2 + Double(stepSeconds) / 2, tolerance)
        return abs(best.t.timeIntervalSince(date)) <= limit ? best : nil
    }
}

/// Where a chart's lines, shading and ticks go in a box of `width` × `height` points (y down).
public struct MetricChartLayout: Sendable {
    public let history: MetricHistory
    public let series: MetricSeries
    public let width: Double
    public let height: Double
    public let from: Date
    public let to: Date
    public let domain: ClosedRange<Double>

    public init(history: MetricHistory, series: MetricSeries, width: Double, height: Double, now: Date = Date()) {
        self.history = history
        self.series = series
        self.width = Swift.max(width, 1)
        self.height = Swift.max(height, 1)
        let d = history.timeDomain(now: now)
        from = d.from
        to = d.to
        domain = history.valueDomain(series)
    }

    public func x(_ date: Date) -> Double {
        let span = to.timeIntervalSince(from)
        guard span > 0 else { return 0 }
        return Swift.min(Swift.max(date.timeIntervalSince(from) / span, 0), 1) * width
    }

    public func y(_ value: Double) -> Double {
        let span = domain.upperBound - domain.lowerBound
        guard span > 0 else { return height }
        let v = Swift.min(Swift.max(value, domain.lowerBound), domain.upperBound)
        return height * (1 - (v - domain.lowerBound) / span)
    }

    /// The average line's pieces (a piece of one point is drawn as a dot).
    public var lines: [[MetricXY]] { pieces(max: false) }

    /// The faint maximum line of CPU and memory (empty for the others).
    public var maxLines: [[MetricXY]] { series.maxKey == nil ? [] : pieces(max: true) }

    private func pieces(max: Bool) -> [[MetricXY]] {
        history.segments(series, max: max).map { $0.map { MetricXY(x: x($0.t), y: y($0.v)) } }
    }

    /// The shaded offline bands, x from and to.
    public var offlineBands: [(x0: Double, x1: Double)] {
        var out: [(x0: Double, x1: Double)] = []
        for span in history.offlineSpans {
            let a = x(span.lowerBound), b = x(span.upperBound)
            if b > a { out.append((x0: a, x1: b)) }
        }
        return out
    }

    /// The date under `x`.
    public func date(atX x: Double) -> Date {
        let f = Swift.min(Swift.max(x / width, 0), 1)
        return from.addingTimeInterval(to.timeIntervalSince(from) * f)
    }

    /// The point under the pointer or finger (nil over a gap).
    public func point(atX x: Double) -> MetricHistory.Point? {
        let perPoint = to.timeIntervalSince(from) / width
        return history.nearest(to: date(atX: x), tolerance: perPoint * 6)
    }

    /// Evenly spaced times along the axis, both ends included.
    public func timeTicks(count: Int = 4) -> [Date] {
        let n = Swift.max(count, 1)
        let span = to.timeIntervalSince(from)
        return (0...n).map { from.addingTimeInterval(span * Double($0) / Double(n)) }
    }

    /// The value axis: bottom, middle and top.
    public var valueTicks: [Double] {
        let lo = domain.lowerBound, hi = domain.upperBound
        return [lo, (lo + hi) / 2, hi]
    }
}

/// Texts, the request path and the errors of "Geçmiş".
public enum MetricHistories {
    /// GET {base}/metrics?range=…; nil for an id that cannot be a device or SSH server.
    public static func path(_ subject: ServerSubject, range: MetricRange) -> String? {
        guard let base = subject.basePath else { return nil }
        return base + "/metrics?range=" + range.rawValue
    }

    /// "Geçmiş — web-1".
    public static func title(_ name: String) -> String { L.t("Geçmiş") + " — " + name }

    private static func formatter(_ format: String, _ zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = format
        return f
    }

    /// The time axis in local time: "14:05" up to a day, "12.12" beyond.
    public static func axisText(_ date: Date, range: MetricRange, timeZone: TimeZone = .current) -> String {
        formatter(range.showsDays ? "dd.MM" : "HH:mm", timeZone).string(from: date)
    }

    /// The time of the point under the pointer: "12.12 14:05", or "12.12.2026" for daily buckets.
    public static func pointTimeText(_ date: Date, stepSeconds: Int, timeZone: TimeZone = .current) -> String {
        formatter(stepSeconds >= 86400 ? "dd.MM.yyyy" : "dd.MM HH:mm", timeZone).string(from: date)
    }

    /// "%42", "72 °C", "1,25"; "–" when missing.
    public static func valueText(_ series: MetricSeries, _ value: Double?) -> String {
        guard let value, value.isFinite else { return "–" }
        switch series.unit {
        case .percent: return Percent.text(value.rounded())
        case .celsius: return FleetTemperature.celsius(value) ?? "–"
        case .load: return number(value, digits: 2)
        }
    }

    /// An axis label: "%50", "70 °C", "1,5".
    public static func axisValueText(_ series: MetricSeries, _ value: Double) -> String {
        switch series.unit {
        case .percent: return Percent.text(value.rounded())
        case .celsius: return "\(Int(value.rounded())) °C"
        case .load: return number(value, digits: 1)
        }
    }

    static func number(_ value: Double, digits: Int) -> String {
        let f = NumberFormatter()
        f.locale = L.locale
        f.numberStyle = .decimal
        f.minimumFractionDigits = 0
        f.maximumFractionDigits = digits
        return f.string(from: NSNumber(value: value)) ?? String(format: "%.\(digits)f", value)
    }

    /// The hover line: "12.12 14:05 · %42 (en çok %71)", "… · çevrimdışı".
    public static func pointText(_ point: MetricHistory.Point, series: MetricSeries, stepSeconds: Int,
                                 timeZone: TimeZone = .current) -> String {
        var parts = [pointTimeText(point.t, stepSeconds: stepSeconds, timeZone: timeZone)]
        var value = valueText(series, point.value(series))
        if let m = point.maxValue(series), point.value(series) != nil {
            value += " " + L.f("(en çok {0})", valueText(series, m))
        }
        parts.append(value)
        if point.isOffline { parts.append(L.t("çevrimdışı")) }
        return parts.joined(separator: " · ")
    }

    /// A failed request in words.
    public static func errorText(_ e: Error, subject: ServerSubject) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch (g.status, g.code) {
        case (400, "invalid_range"): return L.t("Bu aralık desteklenmiyor.")
        case (400, _): return L.t("Geçersiz istek.")
        case (404, ""), (404, "not_found"): return L.t("Bu sunucu ölçüm geçmişini henüz desteklemiyor.")
        case (404, _): return subject.isSsh ? L.t("Bu sunucu bulunamadı ya da paylaşılmıyor.") : L.t("Cihaz bulunamadı.")
        default: return g.message
        }
    }
}

extension GatewayClient {
    /// "Geçmiş": GET /api/devices/:id/metrics or /api/ssh-targets/:id/metrics (read-only).
    public func metricHistory(token: String, subject: ServerSubject, range: MetricRange) async throws -> MetricHistory {
        guard let path = MetricHistories.path(subject, range: range) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return MetricHistory(json: json, requested: range)
    }
}
