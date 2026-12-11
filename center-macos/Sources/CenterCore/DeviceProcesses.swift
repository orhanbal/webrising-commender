import Foundation

// "Süreçler" of an agent device (İzleme → a device card → Süreçler), on the Mac
// and the iPhone: the device's processes as its agent lists them, and ending one
// with its children. Server routes (docs/SECURITY.md, "Süreçler screen (apps)"):
//   GET  /api/devices/{id}/processes       → { items, cpuSampleMs, observedAt }
//   POST /api/devices/{id}/processes/kill  { pid, startTime, name } → { ok, data }
// Listing is open to every role; ending needs admin or owner. The start time
// makes the agent refuse a PID reused since the list was read.

/// One process of an agent device. Unknown values stay nil (shown as "–", never as a made-up 0).
public struct DeviceProcess: Equatable, Identifiable, Sendable {
    public let pid: Int
    public let name: String
    public let exe: String?
    /// Percent of the whole machine (0–100) over the agent's short sample.
    public let cpu: Double?
    /// Resident memory in bytes.
    public let memory: UInt64?
    public let user: String?
    /// Unix seconds; the kill request sends it back so a reused PID is refused.
    public let startTime: Int64?

    /// PID and start time: a reused PID is another row.
    public var id: String { String(pid) + "-" + String(startTime ?? 0) }

    /// The server takes an end request only with a PID above 1 and the start time it listed.
    public var canEnd: Bool { pid >= 2 && (startTime ?? 0) > 0 }

    public init(pid: Int, name: String, exe: String? = nil, cpu: Double? = nil, memory: UInt64? = nil,
                user: String? = nil, startTime: Int64? = nil) {
        self.pid = pid; self.name = name; self.exe = exe; self.cpu = cpu; self.memory = memory
        self.user = user; self.startTime = startTime
    }
}

/// What GET …/processes answered.
public struct DeviceProcessList: Equatable, Sendable {
    public let items: [DeviceProcess]
    /// How long the agent sampled CPU, in milliseconds (nil: not said).
    public let cpuSampleMs: Int?
    /// When the server read the list.
    public let observedAt: Date?

    public init(items: [DeviceProcess], cpuSampleMs: Int? = nil, observedAt: Date? = nil) {
        self.items = items; self.cpuSampleMs = cpuSampleMs; self.observedAt = observedAt
    }
}

/// The sort of the Süreçler list: CPU (default) and memory high first, name A–Z.
public enum DeviceProcessSort: String, CaseIterable, Sendable {
    case cpu, memory, name

    public var title: String {
        switch self {
        case .cpu: return L.t("İşlemciye göre")
        case .memory: return L.t("Belleğe göre")
        case .name: return L.t("Ada göre")
        }
    }
}

public enum DeviceProcesses {
    /// The screen reads the list again every 5 seconds while it is on screen.
    public static let refreshEvery: TimeInterval = 5

    // MARK: parsing (tolerant: a field missing or of another type is nil, an item without a PID is skipped)

    static func number(_ value: Any?) -> Double? {
        if value is NSNull { return nil }
        if let n = value as? NSNumber {
            let d = n.doubleValue
            return d.isFinite ? d : nil
        }
        if let s = value as? String, let d = Double(s.trimmingCharacters(in: .whitespaces)), d.isFinite { return d }
        return nil
    }

    static func text(_ value: Any?) -> String? {
        guard let s = value as? String else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    /// One item of `items`; nil without a usable PID.
    public static func item(_ value: Any?) -> DeviceProcess? {
        guard let o = value as? [String: Any], let rawPid = number(o["pid"]), rawPid >= 0, rawPid < 4_294_967_296,
              rawPid == rawPid.rounded() else { return nil }
        let pid = Int(rawPid)
        let exe = text(o["exe"])
        var name = text(o["name"]) ?? ""
        if name.isEmpty, let exe { name = (exe as NSString).lastPathComponent }
        if name.isEmpty { name = "PID " + String(pid) }
        let cpu = number(o["cpu"]).map { min(100, max(0, $0)) }
        let memory = number(o["memory"]).flatMap { $0 >= 0 && $0 < 1.8e19 ? UInt64($0) : nil }
        let start = number(o["startTime"]).flatMap { $0 > 0 && $0 < 9.0e15 ? Int64($0) : nil }
        return DeviceProcess(pid: pid, name: name, exe: exe, cpu: cpu, memory: memory, user: text(o["user"]), startTime: start)
    }

    /// The whole answer of GET …/processes.
    public static func parse(_ json: Any?) -> DeviceProcessList {
        let o = json as? [String: Any] ?? [:]
        let items = (o["items"] as? [Any] ?? []).compactMap { item($0) }
        let sample = number(o["cpuSampleMs"]).flatMap { $0 >= 0 && $0 < 1e9 ? Int($0) : nil }
        let observed = (o["observedAt"] as? String).flatMap { GatewayDates.parse($0) }
        return DeviceProcessList(items: items, cpuSampleMs: sample, observedAt: observed)
    }

    // MARK: sort and search

    /// Whether `a` comes before `b` (ties by PID; unknown values last).
    public static func before(_ a: DeviceProcess, _ b: DeviceProcess, sort: DeviceProcessSort) -> Bool {
        switch sort {
        case .cpu:
            let x = a.cpu ?? -1, y = b.cpu ?? -1
            if x != y { return x > y }
            let mx = a.memory.map { Double($0) } ?? -1, my = b.memory.map { Double($0) } ?? -1
            if mx != my { return mx > my }
        case .memory:
            let x = a.memory.map { Double($0) } ?? -1, y = b.memory.map { Double($0) } ?? -1
            if x != y { return x > y }
        case .name:
            let r = a.name.localizedCaseInsensitiveCompare(b.name)
            if r != .orderedSame { return r == .orderedAscending }
        }
        return a.pid < b.pid
    }

    public static func sorted(_ items: [DeviceProcess], by sort: DeviceProcessSort) -> [DeviceProcess] {
        items.sorted { before($0, $1, sort: sort) }
    }

    /// Processes whose name, user or PID contain `query` (case-insensitive).
    public static func filter(_ items: [DeviceProcess], query: String) -> [DeviceProcess] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return items }
        return items.filter { p in
            if p.name.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil { return true }
            if let user = p.user, user.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil { return true }
            return String(p.pid).contains(q)
        }
    }

    /// The rows as shown: searched, then sorted.
    public static func visible(_ items: [DeviceProcess], sort: DeviceProcessSort, query: String) -> [DeviceProcess] {
        sorted(filter(items, query: query), by: sort)
    }

    // MARK: texts

    /// "%4,2" / "%0,1" under 10 %, "%42" above; "–" when unknown.
    public static func cpuText(_ cpu: Double?) -> String {
        guard let cpu, cpu.isFinite else { return "–" }
        let v = min(100, max(0, cpu))
        return L.f("%{0}", Sizes.number(v, digits: v < 10 ? 1 : 0))
    }

    /// "512 MB"; "–" when unknown.
    public static func memoryText(_ bytes: UInt64?) -> String {
        guard let bytes else { return "–" }
        return Sizes.bytes(bytes)
    }

    /// "3 sa önce" (relative to now); "–" when unknown.
    public static func startedText(_ startTime: Int64?, now: Date) -> String {
        guard let startTime, startTime > 0 else { return "–" }
        return FleetText.ago(Date(timeIntervalSince1970: TimeInterval(startTime)), now: now)
    }

    /// The start as a date and time, for a tooltip or the details.
    public static func startedFull(_ startTime: Int64?) -> String {
        guard let startTime, startTime > 0 else { return "–" }
        let f = DateFormatter()
        f.locale = L.locale
        f.dateStyle = .short
        f.timeStyle = .medium
        return f.string(from: Date(timeIntervalSince1970: TimeInterval(startTime)))
    }

    /// "<device> · Süreçler".
    public static func title(device: String) -> String { device + " · " + L.t("Süreçler") }

    /// "42 süreç" or, while searching, "5 / 42 süreç".
    public static func countText(shown: Int, total: Int) -> String {
        shown == total ? L.f("{0} süreç", total) : L.f("{0} / {1} süreç", shown, total)
    }

    /// The confirmation's question.
    public static func confirmText(_ p: DeviceProcess) -> String {
        L.f("{0} (PID {1}) ve alt süreçleri sonlandırılsın mı?", p.name, p.pid)
    }

    /// Ending needs admin or owner; until the role is known the button shows (the server answers 403 otherwise).
    public static func canEnd(role: String?) -> Bool {
        guard let role, !role.isEmpty else { return true }
        return role == "admin" || role == "owner"
    }

    public static var offlineText: String { L.t("Cihaz çevrimdışı; süreçleri okunamıyor.") }

    /// The hint above the list when the device's agent is too old to end a process safely.
    public static var agentTooOldText: String { L.t("Bu cihazın ajanı eski; süreç sonlandırmak için ajanı güncelleyin.") }

    /// Whether the screen shows the old-agent hint: only when it was opened from an İzleme
    /// card that said `canEndProcesses: false` (nil: opened elsewhere, the server decides).
    public static func agentTooOld(_ agentCanEnd: Bool?) -> Bool { agentCanEnd == false }

    /// Whether "Sonlandır" can be pressed: the role allows it and the agent is not known to be too old.
    public static func endAllowed(role: String?, agentCanEnd: Bool?) -> Bool {
        canEnd(role: role) && !agentTooOld(agentCanEnd)
    }

    /// A failed list or end request in words: the server's own text when the device refused.
    public static func error(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch g.status {
        case 409 where g.code == "device_offline" || g.code.isEmpty:
            return offlineText
        case 404 where g.code.isEmpty:
            return L.t("Bu sunucu süreç listesini henüz desteklemiyor.")
        case 403:
            return L.t("Süreçleri yalnız sahip ve yöneticiler sonlandırabilir.")
        case 422:
            // { ok:false, error, message? }: the server's `message` when there is one (e.g.
            // agent_update_required), else the agent's own explanation in `error`, shown as it is.
            let message = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !message.isEmpty { return message }
            let detail = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return detail.isEmpty ? g.message : detail
        default:
            return g.message
        }
    }
}

/// The ending's answer: a 200 with `ok:false` (an older gateway) is a failure too.
public struct DeviceProcessKillError: Error, Equatable, LocalizedError {
    public let message: String
    public var errorDescription: String? { message }
}

extension GatewayClient {
    public func deviceProcesses(token: String, deviceId: String) async throws -> DeviceProcessList {
        let uuid = try Self.uuid(deviceId)
        let json = try await sendJSON("GET", "/api/devices/" + uuid + "/processes", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceProcesses.parse(json)
    }

    /// Ends the process and its children (admin or owner). The start time and name are the listed row's.
    public func endDeviceProcess(token: String, deviceId: String, process: DeviceProcess) async throws {
        let uuid = try Self.uuid(deviceId)
        guard let start = process.startTime, process.canEnd else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let body: [String: Any] = ["pid": process.pid, "startTime": start, "name": String(process.name.prefix(200))]
        let json = try await sendJSON("POST", "/api/devices/" + uuid + "/processes/kill", token: token, body: body) as? [String: Any]
        if let ok = json?["ok"] as? Bool, !ok {
            let why = DeviceProcesses.text(json?["message"]) ?? DeviceProcesses.text(json?["error"]) ?? L.t("Süreç sonlandırılamadı.")
            throw DeviceProcessKillError(message: why)
        }
    }
}
