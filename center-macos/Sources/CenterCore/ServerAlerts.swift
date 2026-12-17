import Foundation

// Alarmlar (P3): the server's alerts (gateway/src/alerts-api.ts). The gateway
// decides when an alert opens or resolves; the apps list them, acknowledge
// them ("Onayla"), change the rules, mutes and the person's own notification
// choices, and show a notification for each alert that opens or resolves.
// Every name here starts with "ServerAlert" so it never meets SwiftUI's Alert.

/// One alert. state: open, acknowledged or resolved.
public struct ServerAlert: Decodable, Equatable, Identifiable, Sendable {
    public var id: String
    public var deviceId: String?
    public var sshTargetId: String?
    public var targetName: String
    public var rule: String
    public var subject: String
    /// warning or critical.
    public var severity: String
    public var state: String
    public var openedAt: Date
    public var acknowledgedAt: Date?
    public var acknowledgedBy: String?
    public var resolvedAt: Date?
    public var value: Double?
    /// The server's Turkish text, used only for a rule this app does not know.
    public var message: String
    public var updatedAt: Date
    /// Endpoint check alerts (endpoint_down, endpoint_slow, tls_expiry): the check (its id is also the subject).
    public var endpointCheckId: String?

    public init(id: String, deviceId: String? = nil, sshTargetId: String? = nil, targetName: String = "",
                rule: String, subject: String = "", severity: String = "warning", state: String = "open",
                openedAt: Date, acknowledgedAt: Date? = nil, acknowledgedBy: String? = nil, resolvedAt: Date? = nil,
                value: Double? = nil, message: String = "", updatedAt: Date, endpointCheckId: String? = nil) {
        self.id = id; self.deviceId = deviceId; self.sshTargetId = sshTargetId; self.targetName = targetName
        self.rule = rule; self.subject = subject; self.severity = severity; self.state = state
        self.openedAt = openedAt; self.acknowledgedAt = acknowledgedAt; self.acknowledgedBy = acknowledgedBy
        self.resolvedAt = resolvedAt; self.value = value; self.message = message; self.updatedAt = updatedAt
        self.endpointCheckId = endpointCheckId
    }

    enum CodingKeys: String, CodingKey {
        case id, deviceId, sshTargetId, targetName, rule, subject, severity, state, openedAt, acknowledgedAt
        case acknowledgedBy, resolvedAt, value, message, updatedAt, endpointCheckId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
        sshTargetId = try c.decodeIfPresent(String.self, forKey: .sshTargetId)
        targetName = try c.decodeIfPresent(String.self, forKey: .targetName) ?? ""
        rule = try c.decodeIfPresent(String.self, forKey: .rule) ?? ""
        subject = try c.decodeIfPresent(String.self, forKey: .subject) ?? ""
        severity = try c.decodeIfPresent(String.self, forKey: .severity) ?? "warning"
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "open"
        openedAt = try c.decode(Date.self, forKey: .openedAt)
        acknowledgedAt = try c.decodeIfPresent(Date.self, forKey: .acknowledgedAt)
        acknowledgedBy = try c.decodeIfPresent(String.self, forKey: .acknowledgedBy)
        resolvedAt = try c.decodeIfPresent(Date.self, forKey: .resolvedAt)
        value = try c.decodeIfPresent(Double.self, forKey: .value)
        message = try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        updatedAt = try c.decodeIfPresent(Date.self, forKey: .updatedAt) ?? openedAt
        endpointCheckId = try c.decodeIfPresent(String.self, forKey: .endpointCheckId)
    }

    public var isOpen: Bool { state != ServerAlerts.resolved }
    public var isCritical: Bool { severity == ServerAlerts.critical }
    public var name: String { targetName.isEmpty ? (deviceId ?? sshTargetId ?? subject) : targetName }
    /// An endpoint check's alert (endpoint_down, endpoint_slow, tls_expiry): `subject` is the check's id.
    public var isEndpoint: Bool { endpointCheckId != nil || EndpointChecks.isEndpointRule(rule) }
    /// The endpoint check an endpoint alert opens in Uç noktalar.
    public var checkId: String { endpointCheckId ?? subject }
    /// When it went back to normal (the last change when the time is missing).
    public var resolvedTime: Date { resolvedAt ?? updatedAt }
}

/// GET /api/alerts.
public struct ServerAlertList: Decodable, Sendable {
    public var items: [ServerAlert]
    public var observedAt: String

    public init(items: [ServerAlert], observedAt: String) { self.items = items; self.observedAt = observedAt }

    enum CodingKeys: String, CodingKey { case items, observedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decodeIfPresent([ServerAlert].self, forKey: .items) ?? []
        observedAt = try c.decodeIfPresent(String.self, forKey: .observedAt) ?? ""
    }
}

/// A rule as it applies: defaults, then the workspace, then the device.
public struct ServerAlertRule: Decodable, Equatable, Identifiable, Sendable {
    public var rule: String
    public var severity: String
    /// percent, count or state (state rules have no threshold).
    public var kind: String
    public var enabled: Bool
    public var threshold: Double?
    public var clearBelow: Double?
    public var samples: Int
    /// default, workspace or target.
    public var source: String
    public var id: String { rule }

    public init(rule: String, severity: String = "warning", kind: String = "state", enabled: Bool = true,
                threshold: Double? = nil, clearBelow: Double? = nil, samples: Int = 1, source: String = "default") {
        self.rule = rule; self.severity = severity; self.kind = kind; self.enabled = enabled
        self.threshold = threshold; self.clearBelow = clearBelow; self.samples = samples; self.source = source
    }

    /// Service, container, zombie and TLS expiry rules take one sample; the endpoint rules up to 10
    /// (one a check); the others up to 60 (one a minute).
    public var maxSamples: Int {
        if ["service_failed", "container_down", "zombies", "tls_expiry"].contains(rule) { return 1 }
        return ["endpoint_down", "endpoint_slow"].contains(rule) ? 10 : 60
    }

    /// What the threshold counts (percent, ms, days, °C or a count); nil for a state rule.
    public var thresholdUnit: ServerAlertThresholdUnit? { ServerAlerts.thresholdUnit(rule: rule, kind: kind) }
}

/// The unit of a rule's threshold in the alarm settings.
public enum ServerAlertThresholdUnit: Equatable, Sendable {
    case percent, milliseconds, days, celsius, count

    /// "Eşik (%)", "Eşik (ms)", "Eşik (gün)", "Eşik (°C)", "Eşik (adet)".
    public var label: String {
        switch self {
        case .percent: return L.t("Eşik (%)")
        case .milliseconds: return L.t("Eşik (ms)")
        case .days: return L.t("Eşik (gün)")
        case .celsius: return L.t("Eşik (°C)")
        case .count: return L.t("Eşik (adet)")
        }
    }

    /// The values the editors accept.
    public var range: ClosedRange<Int> {
        switch self {
        case .percent: return 1...100
        case .celsius: return 30...120
        default: return 1...100_000
        }
    }

    /// The stepper's step.
    public var step: Int {
        switch self {
        case .percent, .celsius: return 1
        case .milliseconds: return 250
        default: return 5
        }
    }
}

public struct ServerAlertTarget: Decodable, Equatable, Identifiable, Sendable {
    /// agent or ssh.
    public var kind: String
    public var deviceId: String?
    public var sshTargetId: String?
    public var name: String
    public var rules: [ServerAlertRule]
    public var mutedUntil: Date?

    public init(kind: String = "agent", deviceId: String? = nil, sshTargetId: String? = nil, name: String = "",
                rules: [ServerAlertRule] = [], mutedUntil: Date? = nil) {
        self.kind = kind; self.deviceId = deviceId; self.sshTargetId = sshTargetId; self.name = name
        self.rules = rules; self.mutedUntil = mutedUntil
    }

    public var id: String { scopeKey }
    /// "d:<id>" or "s:<id>" (the settings' scope picker).
    public var scopeKey: String { ServerAlerts.scopeKey(deviceId: deviceId, sshTargetId: sshTargetId) }
}

public struct ServerAlertMute: Decodable, Equatable, Identifiable, Sendable {
    public var id: String
    public var deviceId: String?
    public var sshTargetId: String?
    public var targetName: String
    public var until: Date?
    public var createdBy: String?
    /// One endpoint check (Uç noktalar): `targetName` is the check's name.
    public var endpointCheckId: String?

    public init(id: String, deviceId: String? = nil, sshTargetId: String? = nil, targetName: String = "",
                until: Date? = nil, createdBy: String? = nil, endpointCheckId: String? = nil) {
        self.id = id; self.deviceId = deviceId; self.sshTargetId = sshTargetId; self.targetName = targetName
        self.until = until; self.createdBy = createdBy; self.endpointCheckId = endpointCheckId
    }

    public var isWorkspace: Bool { deviceId == nil && sshTargetId == nil && endpointCheckId == nil }
    public var isEndpoint: Bool { endpointCheckId != nil }
}

public struct ServerAlertPreferences: Decodable, Equatable, Sendable {
    public var push: Bool
    public var email: Bool
    /// warning (everything) or critical.
    public var minSeverity: String

    public init(push: Bool = true, email: Bool = false, minSeverity: String = "warning") {
        self.push = push; self.email = email; self.minSeverity = minSeverity
    }

    enum CodingKeys: String, CodingKey { case push, email, minSeverity }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        push = try c.decodeIfPresent(Bool.self, forKey: .push) ?? true
        email = try c.decodeIfPresent(Bool.self, forKey: .email) ?? false
        minSeverity = try c.decodeIfPresent(String.self, forKey: .minSeverity) ?? "warning"
    }
}

/// GET /api/alert-settings.
public struct ServerAlertSettings: Decodable, Equatable, Sendable {
    public var rules: [ServerAlertRule]
    public var targets: [ServerAlertTarget]
    public var mutes: [ServerAlertMute]
    public var workspaceMutedUntil: Date?
    public var preferences: ServerAlertPreferences
    public var canEdit: Bool

    public init(rules: [ServerAlertRule] = [], targets: [ServerAlertTarget] = [], mutes: [ServerAlertMute] = [],
                workspaceMutedUntil: Date? = nil, preferences: ServerAlertPreferences = ServerAlertPreferences(),
                canEdit: Bool = false) {
        self.rules = rules; self.targets = targets; self.mutes = mutes
        self.workspaceMutedUntil = workspaceMutedUntil; self.preferences = preferences; self.canEdit = canEdit
    }

    enum CodingKeys: String, CodingKey { case rules, targets, mutes, workspaceMutedUntil, preferences, canEdit }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        rules = try c.decodeIfPresent([ServerAlertRule].self, forKey: .rules) ?? []
        targets = try c.decodeIfPresent([ServerAlertTarget].self, forKey: .targets) ?? []
        mutes = try c.decodeIfPresent([ServerAlertMute].self, forKey: .mutes) ?? []
        workspaceMutedUntil = try c.decodeIfPresent(Date.self, forKey: .workspaceMutedUntil)
        preferences = try c.decodeIfPresent(ServerAlertPreferences.self, forKey: .preferences) ?? ServerAlertPreferences()
        canEdit = try c.decodeIfPresent(Bool.self, forKey: .canEdit) ?? false
    }

    /// The device or SSH server an alert belongs to.
    public func target(of item: ServerAlert) -> ServerAlertTarget? {
        targets.first { t in
            if let d = item.deviceId { return t.deviceId?.lowercased() == d.lowercased() }
            if let s = item.sshTargetId { return t.sshTargetId == s }
            return false
        }
    }
}

/// Where a click on an alert goes: the device's İzleme card, its Servisler or its Konteynerler,
/// or (an endpoint alert) the check's details in Uç noktalar.
public enum ServerAlertDestination: Equatable, Sendable { case monitor, services, containers, endpoint }

public enum ServerAlertChange: Equatable, Sendable { case opened, resolved }

/// A change a poll found: a new alert, or one that went back to normal.
public struct ServerAlertNotice: Equatable, Sendable {
    public let item: ServerAlert
    public let change: ServerAlertChange
    public init(item: ServerAlert, change: ServerAlertChange) { self.item = item; self.change = change }
}

/// The texts, the list order, the request bodies and the notification filter.
public enum ServerAlerts {
    public static let open = "open", acknowledged = "acknowledged", resolved = "resolved"
    public static let warning = "warning", critical = "critical"
    public static let rules = ["disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies",
                               "gpu_temp_high", "cpu_temp_high"]
    /// The temperature rules (P5d): the alert's value is the temperature in °C.
    public static let temperatureRules: Set<String> = ["gpu_temp_high", "cpu_temp_high"]
    /// Resolved alerts stay in the list this long.
    public static let recentResolved: TimeInterval = 24 * 3600
    /// The background poll and the settings' re-read.
    public static let pollEvery: TimeInterval = 30
    public static let settingsEvery: TimeInterval = 5 * 60
    /// "Sessize al" choices in minutes: 1 h, 8 h, 24 h.
    public static let muteChoices = [60, 480, 1440]
    /// The longest mute the server takes (30 days).
    public static let maxMuteMinutes = 43_200

    private static func percent(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "?" }
        return Percent.text(value.rounded())
    }

    private static func count(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "?" }
        return String(Int(value.rounded()))
    }

    /// A rule's threshold unit from its name and the server's kind; nil for a state rule.
    public static func thresholdUnit(rule: String, kind: String) -> ServerAlertThresholdUnit? {
        if temperatureRules.contains(rule) || ["celsius", "temperature", "temp"].contains(kind) { return .celsius }
        if kind == "state" { return nil }
        if kind == "percent" { return .percent }
        if rule == "endpoint_slow" || kind == "ms" { return .milliseconds }
        if rule == "tls_expiry" || kind == "days" { return .days }
        return .count
    }

    /// "GPU sıcaklığı 92 °C" / "İşlemci sıcaklığı 91 °C" ("?" when the value is missing); nil for other rules.
    public static func temperatureText(rule: String, value: Double?) -> String? {
        let n: String
        if let value, value.isFinite { n = String(Int(value.rounded())) } else { n = "?" }
        switch rule {
        case "gpu_temp_high": return L.f("GPU sıcaklığı {0} °C", n)
        case "cpu_temp_high": return L.f("İşlemci sıcaklığı {0} °C", n)
        default: return nil
        }
    }

    /// "Disk %92 dolu", "Servis durdu: nginx.service", "Çevrimdışı", "Konteyner durdu: web".
    public static func ruleText(_ item: ServerAlert) -> String {
        switch item.rule {
        case "disk_full": return L.f("Disk {0} dolu", percent(item.value))
        case "cpu_high": return L.f("İşlemci {0}", percent(item.value))
        case "memory_high": return L.f("Bellek {0} dolu", percent(item.value))
        case "offline": return L.t("Çevrimdışı")
        case "service_failed": return L.f("Servis durdu: {0}", item.subject)
        case "container_down": return L.f("Konteyner durdu: {0}", item.subject)
        case "zombies": return L.f("Zombi süreç: {0}", count(item.value))
        case "restart_failed": return L.t("Yeniden başlatma sonrası dönmedi")
        case "gpu_temp_high", "cpu_temp_high": return temperatureText(rule: item.rule, value: item.value) ?? item.rule
        default:
            if let text = EndpointChecks.alertText(rule: item.rule, name: item.name, value: item.value) { return text }
            return item.message.isEmpty ? item.rule : item.message
        }
    }

    /// The rule's name in the settings.
    public static func ruleName(_ rule: String) -> String {
        switch rule {
        case "disk_full": return L.t("Disk doluluğu")
        case "cpu_high": return L.t("İşlemci kullanımı")
        case "memory_high": return L.t("Bellek kullanımı")
        case "offline": return L.t("Çevrimdışı")
        case "service_failed": return L.t("Duran servis")
        case "container_down": return L.t("Duran konteyner")
        case "zombies": return L.t("Zombi süreçler")
        case "restart_failed": return L.t("Dönmeyen yeniden başlatma")
        case "gpu_temp_high": return L.t("GPU sıcaklığı")
        case "cpu_temp_high": return L.t("İşlemci sıcaklığı")
        default: return EndpointChecks.ruleName(rule) ?? rule
        }
    }

    public static func stateText(_ state: String) -> String {
        switch state {
        case acknowledged: return L.t("Onaylandı")
        case resolved: return L.t("Düzeldi")
        default: return L.t("Açık")
        }
    }

    public static func severityText(_ severity: String) -> String {
        severity == critical ? L.t("Kritik") : L.t("Uyarı")
    }

    public static func sourceText(_ source: String) -> String {
        switch source {
        case "target": return L.t("bu cihaza özel")
        case "workspace": return L.t("çalışma alanı")
        default: return L.t("varsayılan")
        }
    }

    /// "1 saat", "8 saat", "90 dk".
    public static func muteChoiceText(_ minutes: Int) -> String {
        minutes % 60 == 0 ? L.f("{0} saat", minutes / 60) : L.f("{0} dk", minutes)
    }

    /// "sessiz · bitiş: 14:30" today, with the date otherwise.
    public static func mutedUntilText(_ until: Date, now: Date) -> String {
        let f = DateFormatter()
        f.locale = L.locale
        f.dateStyle = Calendar.current.isDate(until, inSameDayAs: now) ? .none : .short
        f.timeStyle = .short
        return L.f("sessiz · bitiş: {0}", f.string(from: until))
    }

    /// The opened time: "5 dk önce"; for a resolved one "düzeldi 5 dk önce".
    public static func when(_ item: ServerAlert, now: Date) -> String {
        if item.isOpen { return FleetText.ago(min(item.openedAt, now), now: now) }
        return L.f("düzeldi {0}", FleetText.ago(min(item.resolvedTime, now), now: now))
    }

    /// ("Kritik alarm · venture", "Disk %92 dolu") or ("venture: düzeldi", "Disk %92 dolu").
    public static func notification(_ notice: ServerAlertNotice) -> (title: String, body: String) {
        let item = notice.item
        switch notice.change {
        case .resolved: return (L.f("{0}: düzeldi", item.name), ruleText(item))
        case .opened: return ((item.isCritical ? L.t("Kritik alarm") : L.t("Alarm")) + " · " + item.name, ruleText(item))
        }
    }

    public static func destination(_ rule: String) -> ServerAlertDestination {
        switch rule {
        case "service_failed": return .services
        case "container_down": return .containers
        default: return EndpointChecks.isEndpointRule(rule) ? .endpoint : .monitor
        }
    }

    /// Open (and acknowledged) first, critical before warning, newest first;
    /// then the ones resolved in the last day, most recent first. One copy per id (the newest).
    public static func order(_ items: [ServerAlert], now: Date) -> [ServerAlert] {
        var newest: [String: ServerAlert] = [:]
        for item in items {
            if let known = newest[item.id], known.updatedAt > item.updatedAt { continue }
            newest[item.id] = item
        }
        let all = Array(newest.values)
        let open = all.filter(\.isOpen).sorted { a, b in
            if a.isCritical != b.isCritical { return a.isCritical }
            if a.openedAt != b.openedAt { return a.openedAt > b.openedAt }
            return a.id < b.id
        }
        let resolved = all.filter { !$0.isOpen && now.timeIntervalSince($0.resolvedTime) <= recentResolved }.sorted { a, b in
            if a.resolvedTime != b.resolvedTime { return a.resolvedTime > b.resolvedTime }
            return a.id < b.id
        }
        return open + resolved
    }

    public static func openCount(_ items: [ServerAlert]) -> Int { items.filter(\.isOpen).count }

    // MARK: requests

    /// GET /api/alerts: state open|all, since the previous observedAt.
    public static func listPath(state: String, since: String?, limit: Int = 500) -> String {
        let path = "/api/alerts?state=\(state)&limit=\(min(max(limit, 1), 500))"
        guard let since, !since.isEmpty else { return path }
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return path + "&since=" + (since.addingPercentEncoding(withAllowedCharacters: allowed) ?? since)
    }

    /// A time as `since` takes it: "2026-12-12T12:00:00.000Z".
    public static func sinceText(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// "" the workspace, "d:<id>" a device, "s:<id>" an SSH server.
    public static func scopeKey(deviceId: String?, sshTargetId: String?) -> String {
        if let deviceId { return "d:" + deviceId }
        if let sshTargetId { return "s:" + sshTargetId }
        return ""
    }

    private static func scoped(_ key: String) -> [String: Any] {
        if key.hasPrefix("d:") { return ["deviceId": String(key.dropFirst(2))] }
        if key.hasPrefix("s:") { return ["sshTargetId": String(key.dropFirst(2))] }
        return [:]
    }

    /// PUT /api/alert-settings/rules: only the given fields change.
    public static func ruleBody(scope: String, rule: String, enabled: Bool? = nil, threshold: Double? = nil, samples: Int? = nil) -> [String: Any] {
        var body = scoped(scope)
        body["rule"] = rule
        if let enabled { body["enabled"] = enabled }
        if let threshold { body["threshold"] = threshold }
        if let samples { body["samples"] = samples }
        return body
    }

    /// "Varsayılana dön": the override goes, the rule inherits again.
    public static func resetBody(scope: String, rule: String) -> [String: Any] {
        var body = scoped(scope)
        body["rule"] = rule
        body["reset"] = true
        return body
    }

    /// POST /api/alert-settings/mutes.
    public static func muteBody(scope: String, minutes: Int) -> [String: Any] {
        var body = scoped(scope)
        body["minutes"] = min(max(minutes, 1), maxMuteMinutes)
        return body
    }

    /// POST /api/alert-settings/mutes for one endpoint check: it keeps running and its alerts
    /// still open; only push and e-mail stay quiet until then.
    public static func endpointMuteBody(checkId: String, minutes: Int) -> [String: Any] {
        ["endpointCheckId": checkId.lowercased(), "minutes": min(max(minutes, 1), maxMuteMinutes)]
    }

    /// The Alarm settings mute list's name: the whole workspace, an endpoint check or a device/server.
    public static func muteName(_ mute: ServerAlertMute) -> String {
        if mute.isWorkspace { return L.t("Tüm çalışma alanı") }
        if mute.isEndpoint { return L.f("Uç nokta: {0}", mute.targetName.isEmpty ? L.t("Bu uç nokta artık yok.") : mute.targetName) }
        return mute.targetName
    }

    public static func preferencesBody(push: Bool? = nil, email: Bool? = nil, minSeverity: String? = nil) -> [String: Any] {
        var body: [String: Any] = [:]
        if let push { body["push"] = push }
        if let email { body["email"] = email }
        if let minSeverity { body["minSeverity"] = minSeverity }
        return body
    }

    // MARK: notification filter

    public static func isMuted(_ item: ServerAlert, settings: ServerAlertSettings?, now: Date) -> Bool {
        guard let settings else { return false }
        if let w = settings.workspaceMutedUntil, w > now { return true }
        if let t = settings.target(of: item)?.mutedUntil, t > now { return true }
        if let check = item.endpointCheckId?.lowercased() {
            return settings.mutes.contains { ($0.until ?? .distantPast) > now && $0.endpointCheckId?.lowercased() == check }
        }
        return false
    }

    /// Shown when the severity reaches the person's minimum and nothing mutes it.
    public static func shouldNotify(_ item: ServerAlert, settings: ServerAlertSettings?, now: Date) -> Bool {
        if settings?.preferences.minSeverity == critical && !item.isCritical { return false }
        return !isMuted(item, settings: settings, now: now)
    }

    public static func filter(_ notices: [ServerAlertNotice], settings: ServerAlertSettings?, now: Date) -> [ServerAlertNotice] {
        notices.filter { shouldNotify($0.item, settings: settings, now: now) }
    }
}

/// The background poll (every 30 s while the app runs and is signed in). The
/// first read takes the open alerts as they are, without notifying; after that
/// each read asks for what changed since the previous observedAt (the server
/// repeats the last 10 s: deduped by id) and answers what opened and resolved.
public struct ServerAlertPoller: Sendable {
    private var known: [String: ServerAlert] = [:]
    public private(set) var since: String?

    public init() {}

    public var openCount: Int { ServerAlerts.openCount(Array(known.values)) }
    public var items: [ServerAlert] { Array(known.values) }

    public var nextPath: String {
        since == nil ? ServerAlerts.listPath(state: ServerAlerts.open, since: nil)
            : ServerAlerts.listPath(state: "all", since: since)
    }

    public mutating func reset() {
        known = [:]
        since = nil
    }

    public mutating func apply(_ list: ServerAlertList, now: Date) -> [ServerAlertNotice] {
        let first = since == nil
        var notices: [ServerAlertNotice] = []
        for item in list.items where !item.id.isEmpty {
            let previous = known[item.id]
            // The overlap sends the same (or an older) version again: nothing new.
            if let previous, previous.updatedAt > item.updatedAt { continue }
            known[item.id] = item
            if first { continue }
            if item.isOpen && previous == nil {
                notices.append(ServerAlertNotice(item: item, change: .opened))
            } else if !item.isOpen && previous?.isOpen == true {
                notices.append(ServerAlertNotice(item: item, change: .resolved))
            }
        }
        known = known.filter { $0.value.isOpen || now.timeIntervalSince($0.value.resolvedTime) <= ServerAlerts.recentResolved }
        if !list.observedAt.isEmpty { since = list.observedAt }
        return notices
    }

    /// An alert acknowledged here: the list and the badge follow at once.
    public mutating func update(_ item: ServerAlert) {
        guard since != nil else { return }
        if let previous = known[item.id], previous.updatedAt > item.updatedAt { return }
        known[item.id] = item
    }
}

extension GatewayClient {
    /// GET /api/alerts with a path of `ServerAlerts.listPath` or `ServerAlertPoller.nextPath`.
    public func serverAlerts(token: String, path: String) async throws -> ServerAlertList {
        let json = try await sendJSON("GET", path, token: token, body: nil)
        return try decode(ServerAlertList.self, json)
    }

    /// "Onayla": someone is on it (changes nothing on the machine). 409 already_resolved.
    public func acknowledgeServerAlert(token: String, id: String) async throws -> ServerAlert {
        let uuid = try Self.alertUUID(id)
        let json = try await sendJSON("POST", "/api/alerts/\(uuid)/acknowledge", token: token, body: [:])
        return try decode(ServerAlert.self, json)
    }

    /// "Yapay zekâma bırak": marks the alert for the person's AI over MCP (alerts_list ai_requested) and acknowledges it. 409 already_resolved.
    public func handAlertToAI(token: String, id: String) async throws -> ServerAlert {
        let uuid = try Self.alertUUID(id)
        let json = try await sendJSON("POST", "/api/alerts/\(uuid)/ai-request", token: token, body: [:])
        return try decode(ServerAlert.self, json)
    }

    public func serverAlertSettings(token: String) async throws -> ServerAlertSettings {
        let json = try await sendJSON("GET", "/api/alert-settings", token: token, body: nil)
        return try decode(ServerAlertSettings.self, json)
    }

    /// Admin: a body of `ServerAlerts.ruleBody` or `resetBody`.
    public func putServerAlertRule(token: String, body: [String: Any]) async throws {
        _ = try await sendJSON("PUT", "/api/alert-settings/rules", token: token, body: body)
    }

    /// Admin: a body of `ServerAlerts.muteBody`.
    public func addServerAlertMute(token: String, body: [String: Any]) async throws {
        _ = try await sendJSON("POST", "/api/alert-settings/mutes", token: token, body: body)
    }

    public func removeServerAlertMute(token: String, id: String) async throws {
        let uuid = try Self.alertUUID(id)
        _ = try await sendJSON("DELETE", "/api/alert-settings/mutes/\(uuid)", token: token, body: nil)
    }

    /// The person's own: a body of `ServerAlerts.preferencesBody`.
    public func putServerAlertPreferences(token: String, body: [String: Any]) async throws {
        _ = try await sendJSON("PUT", "/api/alert-settings/preferences", token: token, body: body)
    }

    private static func alertUUID(_ id: String) throws -> String {
        guard let uuid = UUID(uuidString: id) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        return uuid.uuidString.lowercased()
    }
}
