import Foundation

// Alarmlar → "Ayrıntılar" (P5a): the evidence bundle of one alert,
// GET /api/alerts/:id/context (the same JSON as the MCP tool incident_context).
// Read-only: the apps show it and "Kopyala" copies the whole JSON (for pasting
// into an AI chat). Every text that came from the machine (log lines, service
// and container names) is untrusted: it is only ever shown as plain text.
// The Mac app and the iPhone app both parse it here.

/// The whole bundle. Missing or odd fields never fail the parse: a section the
/// server could not read arrives as {"error": "..."} and is shown as such.
public struct ServerAlertContext: Equatable, Sendable {
    /// The device or SSH server the bundle is about.
    public struct Target: Equatable, Sendable {
        /// device or ssh.
        public var kind: String
        public var id: String
        public var name: String
        public var platform: String?
        public var online: Bool?
        public var lastSeen: Date?

        public init(kind: String = "device", id: String = "", name: String = "", platform: String? = nil,
                    online: Bool? = nil, lastSeen: Date? = nil) {
            self.kind = kind; self.id = id; self.name = name; self.platform = platform
            self.online = online; self.lastSeen = lastSeen
        }
    }

    /// One 1-minute sample (percent values; nil when the device did not report it).
    public struct Sample: Equatable, Identifiable, Sendable {
        public var at: Date
        public var cpu: Double?
        public var memory: Double?
        public var disk: Double?
        public var load1: Double?
        public var swap: Double?
        public var online: Bool?
        /// The hottest GPU, °C (`gpuTempMax`).
        public var gpuTemp: Double?
        /// The busiest GPU, percent (`gpuUtilMax`).
        public var gpuUtil: Double?
        /// The fullest GPU memory, percent (`gpuMemPct`).
        public var gpuMemory: Double?
        /// The hottest CPU sensor, °C (`cpuTemp`).
        public var cpuTemp: Double?
        public var id: Date { at }

        public init(at: Date, cpu: Double? = nil, memory: Double? = nil, disk: Double? = nil, load1: Double? = nil,
                    swap: Double? = nil, online: Bool? = nil, gpuTemp: Double? = nil, gpuUtil: Double? = nil,
                    gpuMemory: Double? = nil, cpuTemp: Double? = nil) {
            self.at = at; self.cpu = cpu; self.memory = memory; self.disk = disk; self.load1 = load1
            self.swap = swap; self.online = online
            self.gpuTemp = gpuTemp; self.gpuUtil = gpuUtil; self.gpuMemory = gpuMemory; self.cpuTemp = cpuTemp
        }
    }

    /// One timeline entry: alert_opened, alert_resolved, alert_acknowledged, power, control, offline or online.
    public struct Event: Equatable, Identifiable, Sendable {
        public var index: Int
        public var at: Date?
        public var kind: String
        /// The server's short English fact.
        public var text: String
        public var id: Int { index }

        public init(index: Int, at: Date?, kind: String, text: String) {
            self.index = index; self.at = at; self.kind = kind; self.text = text
        }
    }

    /// A failed service or an unhealthy container: its name and what state it is in.
    public struct Entry: Equatable, Identifiable, Sendable {
        public var index: Int
        public var name: String
        public var detail: String
        public var id: Int { index }

        public init(index: Int, name: String, detail: String = "") {
            self.index = index; self.name = name; self.detail = detail
        }
    }

    /// One log line (errors and warnings only, masked and shortened by the server).
    public struct LogLine: Equatable, Identifiable, Sendable {
        public var index: Int
        public var at: Date?
        public var unit: String?
        public var priority: String?
        public var text: String
        public var id: Int { index }

        public init(index: Int, at: Date? = nil, unit: String? = nil, priority: String? = nil, text: String) {
            self.index = index; self.at = at; self.unit = unit; self.priority = priority; self.text = text
        }
    }

    public var generatedAt: Date?
    public var windowFrom: Date?
    public var windowTo: Date?
    public var target: Target?
    public var alert: ServerAlert?
    public var openAlerts: [ServerAlert]
    /// Newest first.
    public var timeline: [Event]
    /// Oldest first, as the server sends them.
    public var samples: [Sample]
    public var services: [Entry]
    public var servicesError: String?
    public var containers: [Entry]
    public var containersError: String?
    /// journal, eventlog, unifiedlog or nil.
    public var logSource: String?
    public var logs: [LogLine]
    public var logsError: String?
    /// Some live section failed or timed out (or the device is offline).
    public var partial: Bool
    /// The server dropped old log lines or samples to stay under its size cap.
    public var truncated: Bool
    public var notice: String
    /// The whole reply as pretty JSON: what "Kopyala" copies.
    public var json: String

    public init(json value: Any?) {
        let o = value as? [String: Any] ?? [:]
        let c = ServerAlertContexts.self
        generatedAt = c.date(o["generatedAt"])
        let window = o["window"] as? [String: Any] ?? [:]
        windowFrom = c.date(window["from"])
        windowTo = c.date(window["to"])
        if let t = o["target"] as? [String: Any] {
            target = Target(kind: c.string(t["kind"]) ?? "device", id: c.string(t["id"]) ?? "",
                            name: c.string(t["name"]) ?? "", platform: c.string(t["platform"]),
                            online: t["online"] as? Bool, lastSeen: c.date(t["lastSeen"]))
        } else {
            target = nil
        }
        alert = c.alert(o["alert"])
        openAlerts = (o["openAlerts"] as? [Any] ?? []).compactMap { c.alert($0) }
        timeline = (o["timeline"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }.enumerated().map { i, e in
            Event(index: i, at: c.date(e["at"]), kind: c.string(e["kind"]) ?? "", text: c.string(e["text"]) ?? "")
        }
        let metrics = o["metrics"] as? [String: Any] ?? [:]
        samples = (metrics["samples"] as? [Any] ?? []).compactMap { item -> Sample? in
            guard let s = item as? [String: Any], let at = c.date(s["at"]) else { return nil }
            return Sample(at: at, cpu: c.number(s["cpu"]), memory: c.number(s["memory"]), disk: c.number(s["disk"]),
                          load1: c.number(s["load1"]), swap: c.number(s["swap"]), online: s["online"] as? Bool,
                          gpuTemp: c.number(s["gpuTempMax"]), gpuUtil: c.number(s["gpuUtilMax"]),
                          gpuMemory: c.number(s["gpuMemPct"]), cpuTemp: c.number(s["cpuTemp"]))
        }
        let failed = c.entries(o["services"], key: "failed")
        services = failed.0
        servicesError = failed.1
        let unhealthy = c.entries(o["containers"], key: "unhealthy")
        containers = unhealthy.0
        containersError = unhealthy.1
        let logObject = o["logs"] as? [String: Any]
        logSource = c.string(logObject?["source"])
        logsError = c.sectionError(o["logs"])
        logs = (logObject?["lines"] as? [Any] ?? []).enumerated().compactMap { i, item -> LogLine? in
            if let text = item as? String { return LogLine(index: i, text: text) }
            guard let l = item as? [String: Any] else { return nil }
            let priority: String?
            if let p = c.number(l["priority"]) { priority = String(Int(p)) } else { priority = c.string(l["priority"]) }
            return LogLine(index: i, at: c.date(l["at"]), unit: c.string(l["unit"]), priority: priority,
                           text: l["text"] as? String ?? "")
        }
        partial = o["partial"] as? Bool ?? false
        truncated = o["truncated"] as? Bool ?? false
        notice = o["notice"] as? String ?? ""
        json = c.copyText(value)
    }

    /// The newest samples first, at most `count`.
    public func lastSamples(_ count: Int = 10) -> [Sample] {
        Array(samples.sorted { $0.at > $1.at }.prefix(max(count, 0)))
    }

    /// The metric table's "GPU °C" column: some of these samples carry a GPU temperature.
    public static func showsGpuTemp(_ samples: [Sample]) -> Bool { samples.contains { $0.gpuTemp != nil } }

    /// The metric table's "CPU °C" column: some of these samples carry a CPU temperature.
    public static func showsCpuTemp(_ samples: [Sample]) -> Bool { samples.contains { $0.cpuTemp != nil } }
}

/// Texts, the request path and the small parsing helpers of `ServerAlertContext`.
public enum ServerAlertContexts {
    /// The window the apps ask for (minutes before the alert opened).
    public static let defaultMinutes = 60

    /// GET /api/alerts/<uuid>/context?minutes=…; nil for an id that is not a UUID.
    public static func path(alertId: String, minutes: Int? = nil) -> String? {
        guard let uuid = UUID(uuidString: alertId) else { return nil }
        var path = "/api/alerts/\(uuid.uuidString.lowercased())/context"
        if let minutes { path += "?minutes=\(min(max(minutes, 5), 1440))" }
        return path
    }

    /// The kind of a timeline entry in the app's language.
    public static func kindText(_ kind: String) -> String {
        switch kind {
        case "alert_opened": return L.t("Alarm açıldı")
        case "alert_resolved": return L.t("Alarm düzeldi")
        case "alert_acknowledged": return L.t("Alarm onaylandı")
        case "power": return L.t("Güç işlemi")
        case "control": return L.t("Yönetim işlemi")
        case "offline": return L.t("Çevrimdışı oldu")
        case "online": return L.t("Yeniden çevrimiçi")
        default: return kind.replacingOccurrences(of: "_", with: " ")
        }
    }

    /// "%42" (in the app's language), "–" when the device did not report it.
    public static func percentText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "–" }
        return Percent.text(value.rounded())
    }

    /// "72 °C", "–" when the device did not report it.
    public static func temperatureText(_ value: Double?) -> String {
        FleetTemperature.celsius(value) ?? "–"
    }

    /// A time of the bundle: "14:05" today, with the date otherwise.
    public static func timeText(_ date: Date?, now: Date) -> String {
        guard let date else { return "–" }
        let f = DateFormatter()
        f.locale = L.locale
        f.dateStyle = Calendar.current.isDate(date, inSameDayAs: now) ? .none : .short
        f.timeStyle = .short
        return f.string(from: date)
    }

    /// The device or server's line under the title: "Çevrimiçi · linux" / "Çevrimdışı".
    public static func targetText(_ target: ServerAlertContext.Target) -> String {
        var parts: [String] = []
        if let online = target.online { parts.append(online ? L.t("Çevrimiçi") : L.t("Çevrimdışı")) }
        if target.kind == "ssh" { parts.append(L.t("SSH sunucusu")) }
        if let platform = target.platform, !platform.isEmpty { parts.append(platform) }
        return parts.joined(separator: " · ")
    }

    /// A section the server could not read: "Alınamadı: timeout".
    public static func errorText(_ error: String) -> String { L.f("Alınamadı: {0}", error) }

    /// The whole reply as readable JSON (keys sorted so two copies compare).
    public static func copyText(_ value: Any?) -> String {
        guard let value, JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }

    // MARK: parsing helpers

    static func string(_ value: Any?) -> String? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return text
    }

    static func number(_ value: Any?) -> Double? {
        // JSON true/false also arrive as NSNumber; they are not numbers here.
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }

    static func date(_ value: Any?) -> Date? {
        string(value).flatMap(GatewayDates.parse)
    }

    static func alert(_ value: Any?) -> ServerAlert? {
        guard let value = value as? [String: Any], JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? GatewayDates.decoder().decode(ServerAlert.self, from: data)
    }

    /// {"error": "..."} → the error; anything else → nil.
    static func sectionError(_ value: Any?) -> String? {
        guard let o = value as? [String: Any], let error = o["error"] else { return nil }
        return string(error) ?? L.t("bilinmeyen hata")
    }

    /// {"failed": [...]} / {"unhealthy": [...]} or {"error": "..."}. An item is a name or an
    /// object with a name (unit, name, id) and a state (activeState/subState, state, status, health).
    static func entries(_ value: Any?, key: String) -> ([ServerAlertContext.Entry], String?) {
        if let error = sectionError(value) { return ([], error) }
        let list = (value as? [String: Any])?[key] as? [Any] ?? []
        let entries = list.enumerated().compactMap { i, item -> ServerAlertContext.Entry? in
            if let name = string(item) { return ServerAlertContext.Entry(index: i, name: name) }
            guard let o = item as? [String: Any] else { return nil }
            guard let name = string(o["unit"]) ?? string(o["name"]) ?? string(o["id"]) else { return nil }
            var detail: [String] = []
            for k in ["activeState", "subState", "state", "status", "health", "result", "description"] {
                if let v = string(o[k]), !detail.contains(v) { detail.append(v) }
            }
            return ServerAlertContext.Entry(index: i, name: name, detail: detail.joined(separator: " · "))
        }
        return (entries, nil)
    }
}

extension GatewayClient {
    /// "Ayrıntılar": GET /api/alerts/:id/context.
    public func serverAlertContext(token: String, id: String, minutes: Int? = nil) async throws -> ServerAlertContext {
        guard let path = ServerAlertContexts.path(alertId: id, minutes: minutes) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return ServerAlertContext(json: json)
    }
}
