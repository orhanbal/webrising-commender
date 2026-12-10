import Foundation

/// Canlı Akış: what the AI is doing right now, one line per tool call start
/// and end (GET /api/live/activity, a long poll; gateway/src/live-activity.ts).
/// Same contract as the Windows app. Nothing of it is written to disk.
/// Foundation only: this file is also compiled into the iPhone app.

/// One line of the feed.
public struct LiveLine: Decodable, Identifiable, Equatable, Sendable {
    public let seq: Int
    /// ISO 8601, as the server sent it.
    public let at: String
    /// "start", "done" or "event" (a step of an agent update); others are shown as plain lines.
    public let kind: String
    public let callId: String?
    public let deviceId: String?
    public let tool: String
    /// nil for a start; success, error, denied, approval_pending… for a done line.
    public let outcome: String?
    public let risk: String?
    public let summary: String
    public let durationMs: Double?
    public let actor: String?
    public let via: String?

    public var id: Int { seq }

    enum CodingKeys: String, CodingKey { case seq, at, kind, callId, deviceId, tool, outcome, risk, summary, durationMs, actor, via }

    public init(seq: Int, at: String, kind: String, callId: String? = nil, deviceId: String? = nil, tool: String,
                outcome: String? = nil, risk: String? = nil, summary: String = "", durationMs: Double? = nil,
                actor: String? = nil, via: String? = nil) {
        self.seq = seq; self.at = at; self.kind = kind; self.callId = callId; self.deviceId = deviceId
        self.tool = tool; self.outcome = outcome; self.risk = risk; self.summary = summary
        self.durationMs = durationMs; self.actor = actor; self.via = via
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seq = try c.decode(Int.self, forKey: .seq)
        at = (try? c.decodeIfPresent(String.self, forKey: .at)) ?? ""
        kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "done"
        callId = try? c.decodeIfPresent(String.self, forKey: .callId)
        deviceId = try? c.decodeIfPresent(String.self, forKey: .deviceId)
        tool = (try? c.decodeIfPresent(String.self, forKey: .tool)) ?? ""
        outcome = try? c.decodeIfPresent(String.self, forKey: .outcome)
        risk = try? c.decodeIfPresent(String.self, forKey: .risk)
        summary = (try? c.decodeIfPresent(String.self, forKey: .summary)) ?? ""
        durationMs = try? c.decodeIfPresent(Double.self, forKey: .durationMs)
        actor = try? c.decodeIfPresent(String.self, forKey: .actor)
        via = try? c.decodeIfPresent(String.self, forKey: .via)
    }

    /// An error or a refusal ("Sadece hatalar"); a failed update step too.
    public var isError: Bool {
        if kind == "event" { return outcome == "error" }
        return kind == "done" && (outcome == "error" || outcome == "denied")
    }
}

/// One reply of the long poll.
public struct LivePage: Decodable, Equatable, Sendable {
    public let items: [LiveLine]
    public let last: Int
    public let bootId: String

    public init(items: [LiveLine], last: Int, bootId: String) {
        self.items = items; self.last = last; self.bootId = bootId
    }

    enum CodingKeys: String, CodingKey { case items, last, bootId }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = (try? c.decodeIfPresent([LiveLine].self, forKey: .items)) ?? []
        last = (try? c.decodeIfPresent(Int.self, forKey: .last)) ?? 0
        bootId = (try? c.decodeIfPresent(String.self, forKey: .bootId)) ?? ""
    }
}

extension GatewayClient {
    /// The lines after `after`; with `wait` the server holds the request up to
    /// ~25 seconds while there are none, so the transport needs a timeout of 35 s or more.
    public func liveActivity(token: String, after: Int, wait: Bool = true) async throws -> LivePage {
        let path = "/api/live/activity?after=\(max(0, after))" + (wait ? "&wait=1" : "")
        let json = try await sendJSON("GET", path, token: token, body: nil)
        return try decode(LivePage.self, json)
    }
}

/// The lines kept in memory and the cursor of the long poll.
public struct LiveFeed: Equatable, Sendable {
    /// At most this many lines stay in memory (the oldest go first).
    public static let maxLines = 1000
    /// Retry after a network error.
    public static let retryAfter: TimeInterval = 3
    /// The HTTP timeout of the long poll (the server answers within ~25 s).
    public static let timeout: TimeInterval = 40

    public private(set) var lines: [LiveLine] = []
    /// The `after` of the next request: the last seq received.
    public private(set) var cursor = 0
    public private(set) var bootId: String?

    public init() {}

    /// Adds a reply. A different bootId means the server restarted: everything
    /// is cleared and the next request starts from 0 again (the reply's lines
    /// are not kept, they come again). Returns true when lines were added or cleared.
    @discardableResult
    public mutating func apply(_ page: LivePage) -> Bool {
        if let bootId, !page.bootId.isEmpty, page.bootId != bootId {
            lines = []
            cursor = 0
            self.bootId = page.bootId
            return true
        }
        if bootId == nil, !page.bootId.isEmpty { bootId = page.bootId }
        let fresh = page.items.filter { $0.seq > cursor }.sorted { $0.seq < $1.seq }
        guard let last = fresh.last else { return false }
        cursor = last.seq
        lines.append(contentsOf: fresh)
        if lines.count > Self.maxLines { lines.removeFirst(lines.count - Self.maxLines) }
        return true
    }

    /// "Temizle": the lines go, the cursor stays (only new lines come after it).
    public mutating func clear() { lines = [] }

    /// Signed out or the screen closed for good: start over.
    public mutating func reset() { self = LiveFeed() }
}

/// How a line looks on the terminal-like screen.
public enum LiveFormat {
    public enum Tone: Equatable, Sendable { case accent, success, danger, warning, muted }

    /// One line in parts so the app can colour the mark: "14:05:09", "venture   ", "▶", "fs_read  C:\x".
    public struct Row: Equatable, Sendable {
        public let time: String
        public let device: String
        public let mark: String
        public let text: String
        public let tone: Tone

        /// "HH:MM:SS  <device>  ▶ <tool>  <summary>".
        public var plain: String { time + "  " + device + "  " + mark + " " + text }
    }

    /// "14:05:09" in `timeZone`; the raw text when it is not a date.
    public static func time(_ at: String, timeZone: TimeZone = .current) -> String {
        guard let date = GatewayDates.parse(at) else { return at }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = "HH:mm:ss"
        return f.string(from: date)
    }

    /// The device's name from the app's device list; the first 8 characters of its id; "—" without one.
    public static func deviceName(_ id: String?, names: [String: String]) -> String {
        guard let id, !id.isEmpty else { return "—" }
        if let name = names[id.lowercased()] ?? names[id], !name.isEmpty { return name }
        return String(id.prefix(8))
    }

    /// The width device names are padded to: the longest known name, 8 to 16 characters.
    public static func padWidth(_ names: [String: String]) -> Int {
        let longest = names.values.map { $0.count }.max() ?? 8
        return min(max(longest, 8), 16)
    }

    /// `text` cut or padded with spaces to exactly `width` characters.
    public static func pad(_ text: String, width: Int) -> String {
        guard width > 0 else { return "" }
        if text.count > width { return String(text.prefix(max(0, width - 1))) + "…" }
        return text + String(repeating: " ", count: width - text.count)
    }

    /// "120 ms".
    public static func duration(_ ms: Double?) -> String? {
        guard let ms, ms.isFinite, ms >= 0 else { return nil }
        return "\(Int(min(ms, 1e12).rounded())) ms"
    }

    public static func row(_ line: LiveLine, names: [String: String], width: Int, timeZone: TimeZone = .current) -> Row {
        let clock = Self.time(line.at, timeZone: timeZone)
        let device = pad(deviceName(line.deviceId, names: names), width: width)
        let tool = line.tool.isEmpty ? "?" : line.tool
        if line.kind == "start" {
            return Row(time: clock, device: device, mark: "▶", text: join(tool, line.summary), tone: .accent)
        }
        if line.kind == "event" {
            return eventRow(line, time: clock, device: device, tool: tool)
        }
        if line.kind != "done" {
            return Row(time: clock, device: device, mark: "•", text: join(tool, line.summary), tone: .muted)
        }
        let outcome = line.outcome ?? ""
        switch outcome {
        case "success":
            return Row(time: clock, device: device, mark: "✓", text: join(tool, duration(line.durationMs) ?? ""), tone: .success)
        case "error", "denied":
            let detail = line.summary.isEmpty ? outcome : outcome + ": " + line.summary
            return Row(time: clock, device: device, mark: "✗", text: join(tool, detail), tone: .danger)
        case "approval_pending":
            return Row(time: clock, device: device, mark: "⏸", text: join(tool, L.t("onay bekliyor")), tone: .warning)
        default:
            let text = outcome.isEmpty ? tool : tool + " " + outcome
            return Row(time: clock, device: device, mark: "•", text: text, tone: .muted)
        }
    }

    /// The mark of an update step ("event" line).
    public static let eventMark = "⬇"

    /// An update step: the server's ready sentence; green when it finished, red when it failed.
    static func eventRow(_ line: LiveLine, time: String, device: String, tool: String) -> Row {
        let outcome = line.outcome ?? ""
        let summary = line.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = summary.isEmpty ? join(tool, outcome) : summary
        let tone: Tone
        switch outcome {
        case "success": tone = .success
        case "error": tone = .danger
        default: tone = .accent
        }
        return Row(time: time, device: device, mark: eventMark, text: text, tone: tone)
    }

    /// The screen shows the newest line at the top; "Kopyala" keeps the order they came in.
    public static func newestFirst(_ lines: [LiveLine]) -> [LiveLine] {
        lines.sorted { $0.seq > $1.seq }
    }

    private static func join(_ tool: String, _ rest: String) -> String {
        rest.isEmpty ? tool : tool + "  " + rest
    }

    /// The lines the screen shows: one device (nil: all) and, when asked, errors only.
    public static func filter(_ lines: [LiveLine], deviceId: String?, errorsOnly: Bool) -> [LiveLine] {
        let device = deviceId?.lowercased()
        return lines.filter { line in
            if let device, (line.deviceId ?? "").lowercased() != device { return false }
            return !errorsOnly || line.isError
        }
    }

    /// "Kopyala": the shown lines as text, one per line.
    public static func text(_ lines: [LiveLine], names: [String: String], timeZone: TimeZone = .current) -> String {
        let width = padWidth(names)
        return lines.map { row($0, names: names, width: width, timeZone: timeZone).plain }.joined(separator: "\n")
    }

    /// Device names by lowercased id, for `row` and `text`.
    public static func names(_ devices: [Device]) -> [String: String] {
        Dictionary(devices.map { ($0.id.lowercased(), $0.name) }, uniquingKeysWith: { a, _ in a })
    }

    /// What the screen says when the feed cannot be read.
    public static func errorText(_ error: Error) -> String {
        if let e = error as? GatewayError, e.status == 403 {
            return L.t("Canlı Akış için yönetici veya sahip rolü gerekir.")
        }
        return (error as? GatewayError)?.message ?? error.localizedDescription
    }

    /// 403: retrying does not help until the role changes.
    public static func isForbidden(_ error: Error) -> Bool {
        (error as? GatewayError)?.status == 403
    }
}
