import Foundation

// "Servisler" of an agent device (İzleme → a device card → Servisler), on the
// Mac and the iPhone: the services its agent lists (systemd units on Linux,
// Service Control Manager services on Windows), a service's logs (the journal,
// or the Windows Event Log), and start / stop / restart / enable / disable. Server routes
// (gateway/src/device-services.ts):
//   GET  /api/devices/{id}/services                                          → { privilege, items, summary, truncated, observedAt }
//   GET  /api/devices/{id}/services/logs?unit=&sinceMinutes=&limit=&level=   → { entries (newest first), repeated, limitations, … }
//   POST /api/devices/{id}/services/action  { unit, action }                 → { ok, data: { …, activeState, subState, unitFileState } }
// Listing and logs are open to every role; actions need admin or owner and an
// agent running as root or with passwordless sudo (Windows: as an administrator,
// privilege "admin"). A Windows service has a bare name (Spooler), its start type
// in unitFileState (enabled = automatic, manual, disabled, static), paused and
// pending states mapped onto systemd's words. On a macOS device (or one without
// systemd) the list is a 422 with the agent's own words: the screen shows them
// as its empty state. The same shape as DeviceContainers.

/// One systemd unit as the agent lists it. Unknown values stay nil.
public struct DeviceService: Equatable, Identifiable, Sendable {
    /// The full unit name, "nginx.service"; actions always send it whole.
    public let unit: String
    public let description: String
    /// loaded, not-found, masked… (lowercased).
    public let loadState: String
    /// active, inactive, failed, activating, deactivating, reloading (lowercased).
    public let activeState: String
    /// running, exited, dead, … (lowercased).
    public let subState: String
    /// enabled, disabled, static, masked, … (lowercased); "" when unknown. Windows: enabled (automatic), manual, disabled, static.
    public let unitFileState: String
    public let mainPid: Int?
    public let memoryBytes: UInt64?
    /// When the unit last changed state (Unix seconds).
    public let since: Int64?
    public let restarts: Int?
    /// The agent refuses changes to it (its own service, sshd…).
    public let isProtected: Bool

    public var id: String { unit }

    /// The unit without ".service", for the row's title; a Windows service name stays as it is.
    public var shortName: String {
        unit.hasSuffix(".service") && unit.count > 8 ? String(unit.dropLast(8)) : unit
    }

    public var isRunning: Bool { activeState == "active" && subState == "running" }

    public init(unit: String, description: String = "", loadState: String = "loaded", activeState: String,
                subState: String = "", unitFileState: String = "", mainPid: Int? = nil, memoryBytes: UInt64? = nil,
                since: Int64? = nil, restarts: Int? = nil, isProtected: Bool = false) {
        self.unit = unit; self.description = description; self.loadState = loadState
        self.activeState = activeState; self.subState = subState; self.unitFileState = unitFileState
        self.mainPid = mainPid; self.memoryBytes = memoryBytes; self.since = since
        self.restarts = restarts; self.isProtected = isProtected
    }
}

public struct DeviceServiceSummary: Equatable, Sendable {
    public let total: Int
    public let running: Int
    public let failed: Int

    public init(total: Int = 0, running: Int = 0, failed: Int = 0) {
        self.total = total; self.running = running; self.failed = failed
    }
}

/// What GET …/services answered.
public struct DeviceServiceList: Equatable, Sendable {
    /// "root", "sudo", "admin" (Windows) or "" (changes impossible).
    public let privilege: String
    public let items: [DeviceService]
    public let summary: DeviceServiceSummary
    /// The agent listed only the first 1000 services.
    public let truncated: Bool
    public let observedAt: Date?

    public init(privilege: String, items: [DeviceService], summary: DeviceServiceSummary,
                truncated: Bool = false, observedAt: Date? = nil) {
        self.privilege = privilege; self.items = items; self.summary = summary
        self.truncated = truncated; self.observedAt = observedAt
    }

    /// The agent can change services (root or passwordless sudo; a Windows administrator).
    public var canChange: Bool { DeviceServices.canChange(privilege) }

    /// The answer came from a Windows device: only a Windows agent says "admin" (names alone
    /// cannot tell: a Mac's launchd labels have no ".service" either).
    public var isWindows: Bool { privilege == "admin" }

    /// The answer came from a Mac: launchd lists Apple's own daemons (com.apple.*).
    public var isMacos: Bool { items.contains { $0.unit.lowercased().hasPrefix("com.apple.") } }
}

/// Where a service's logs come from: the systemd journal, the Windows Event Log or the macOS
/// unified log.
public enum ServiceLogSource: Sendable, Equatable {
    case journal, eventLog, unifiedLog
}

/// The filter chips above the list.
public enum DeviceServiceFilter: String, CaseIterable, Identifiable, Sendable {
    case all, running, failed, stopped

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: return L.t("Tümü")
        case .running: return L.t("Çalışan")
        case .failed: return L.t("Hatalı")
        case .stopped: return L.t("Durmuş")
        }
    }

    public func matches(_ s: DeviceService) -> Bool {
        switch self {
        case .all: return true
        case .running: return s.isRunning
        case .failed: return s.activeState == "failed"
        case .stopped: return s.activeState == "inactive"
        }
    }
}

/// The actions on a service.
public enum DeviceServiceAction: String, CaseIterable, Sendable {
    case start, stop, restart, enable, disable

    /// The button on a Windows service: enable sets it to start automatically, disable disables it.
    public func title(windows: Bool) -> String {
        guard windows else { return title }
        switch self {
        case .enable: return L.t("Otomatik başlat")
        case .disable: return L.t("Devre dışı bırak")
        default: return title
        }
    }

    /// The confirmation's title on a device that may be Windows.
    public func confirmTitle(_ unit: String, windows: Bool) -> String {
        guard windows else { return confirmTitle(unit) }
        switch self {
        case .enable: return L.f("Otomatik başlat: {0}?", unit)
        case .disable: return L.f("Devre dışı bırak: {0}?", unit)
        default: return confirmTitle(unit)
        }
    }

    /// The confirmation's text on a device that may be Windows.
    public func confirmText(windows: Bool) -> String {
        guard windows else { return confirmText }
        switch self {
        case .enable: return L.t("Bu servis Windows açılışında otomatik başlayacak. Bu işlem kayda geçer.")
        case .disable: return L.t("Bu servis devre dışı bırakılacak; elle de başlatılamayacak. Bu işlem kayda geçer.")
        default: return confirmText
        }
    }

    /// The button: "Başlat", "Durdur", "Yeniden başlat", "Açılışta başlat", "Açılışta başlatma".
    public var title: String {
        switch self {
        case .start: return L.t("Başlat")
        case .stop: return L.t("Durdur")
        case .restart: return L.t("Yeniden başlat")
        case .enable: return L.t("Açılışta başlat")
        case .disable: return L.t("Açılışta başlatma")
        }
    }

    /// The confirmation's title: "Durdur: nginx.service?".
    public func confirmTitle(_ unit: String) -> String {
        switch self {
        case .start: return L.f("Başlat: {0}?", unit)
        case .stop: return L.f("Durdur: {0}?", unit)
        case .restart: return L.f("Yeniden başlat: {0}?", unit)
        case .enable: return L.f("Açılışta başlat: {0}?", unit)
        case .disable: return L.f("Açılışta başlatma: {0}?", unit)
        }
    }

    /// The confirmation's text.
    public var confirmText: String {
        switch self {
        case .start: return L.t("Bu servis başlatılacak. Bu işlem kayda geçer.")
        case .stop: return L.t("Bu servis durdurulacak. Bu işlem kayda geçer.")
        case .restart: return L.t("Bu servis yeniden başlatılacak. Bu işlem kayda geçer.")
        case .enable: return L.t("Bu servis açılışta başlayacak. Bu işlem kayda geçer.")
        case .disable: return L.t("Bu servis açılışta başlamayacak. Bu işlem kayda geçer.")
        }
    }

    /// Stop and disable take the service away: their button is red.
    public var isDestructive: Bool { self == .stop || self == .restart || self == .disable }
}

/// An action waiting for its confirmation.
public struct DeviceServiceActionRequest: Equatable, Identifiable, Sendable {
    public let service: DeviceService
    public let action: DeviceServiceAction
    /// On a Windows device enable / disable read as the start type.
    public let windows: Bool

    public var id: String { service.id + "#" + action.rawValue }
    public var title: String { action.confirmTitle(service.unit, windows: windows) }
    public var text: String { action.confirmText(windows: windows) }
    /// The confirm button.
    public var buttonTitle: String { action.title(windows: windows) }

    public init(service: DeviceService, action: DeviceServiceAction, windows: Bool = false) {
        self.service = service; self.action = action; self.windows = windows
    }
}

/// How a badge is coloured; each app picks its own colours.
/// `.goodMuted` is the green-grey of an active unit that is not running (exited).
public enum DeviceServiceTone: Equatable, Sendable {
    case good, goodMuted, neutral, warning, bad
}

/// The answer of an action: the unit's state after it.
public struct DeviceServiceActionResult: Equatable, Sendable {
    public let unit: String
    public let action: String
    public let activeState: String
    public let subState: String
    public let unitFileState: String
    public let output: String

    public init(unit: String, action: String, activeState: String, subState: String = "",
                unitFileState: String = "", output: String = "") {
        self.unit = unit; self.action = action; self.activeState = activeState
        self.subState = subState; self.unitFileState = unitFileState; self.output = output
    }
}

/// An action answered 200 with `ok:false`, or `data.ok` false.
public struct DeviceServiceActionError: Error, Equatable, LocalizedError {
    public let message: String
    public var errorDescription: String? { message }
}

/// One journal line.
public struct DeviceServiceLogEntry: Equatable, Identifiable, Sendable {
    /// Its place in the shown order (oldest first).
    public let id: Int
    public let time: Date?
    /// error, warning, info or debug (lowercased).
    public let level: String
    public let unit: String
    public let message: String

    public init(id: Int, time: Date?, level: String, unit: String = "", message: String) {
        self.id = id; self.time = time; self.level = level; self.unit = unit; self.message = message
    }
}

/// A message the journal repeated (its shape: numbers and ids vary).
public struct DeviceServiceLogRepeat: Equatable, Identifiable, Sendable {
    public let id: Int
    public let count: Int
    public let sample: String

    public init(id: Int, count: Int, sample: String) {
        self.id = id; self.count = count; self.sample = sample
    }
}

/// What GET …/services/logs answered, oldest line first.
public struct DeviceServiceLogs: Equatable, Sendable {
    public let observedAt: Date?
    public let matched: Int
    public let returned: Int
    /// Older lines were not shown.
    public let truncated: Bool
    /// Oldest first (the server sends newest first).
    public let entries: [DeviceServiceLogEntry]
    public let repeated: [DeviceServiceLogRepeat]
    /// The agent's notes on what it could not read, in its own words.
    public let limitations: [String]

    public init(observedAt: Date? = nil, matched: Int = 0, returned: Int = 0, truncated: Bool = false,
                entries: [DeviceServiceLogEntry] = [], repeated: [DeviceServiceLogRepeat] = [], limitations: [String] = []) {
        self.observedAt = observedAt; self.matched = matched; self.returned = returned; self.truncated = truncated
        self.entries = entries; self.repeated = repeated; self.limitations = limitations
    }
}

/// The level choice of the log view: everything, errors, warnings and worse.
public enum DeviceServiceLogLevel: String, CaseIterable, Identifiable, Sendable {
    case all, error, warning

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: return L.t("Tümü")
        case .error: return L.t("Hata")
        case .warning: return L.t("Uyarı ve üstü")
        }
    }

    /// The `level` query value; nil for everything.
    public var query: String? {
        switch self {
        case .all: return nil
        case .error: return "error"
        case .warning: return "warning"
        }
    }
}

public enum DeviceServices {
    /// The screen reads the list again every 5 seconds while it is on screen (as Konteynerler).
    public static let refreshEvery: TimeInterval = 5
    /// The log windows offered, in minutes; an hour by default. The server takes 1…10080.
    public static let windowChoices = [15, 60, 1440, 10080]
    public static let defaultWindow = 60
    /// Lines asked for; the server takes 1…1000.
    public static let defaultLimit = 200

    /// The agent can change services: root or passwordless sudo, or a Windows administrator.
    public static func canChange(_ privilege: String) -> Bool {
        ServerPrivilege.canChange(privilege) || privilege == "admin"
    }

    /// A launchd label (org.nginx.nginx): dotted, not a systemd unit.
    public static func isLaunchdLabel(_ unit: String) -> Bool {
        !unit.lowercased().hasSuffix(".service") && unit.contains(".")
    }

    /// A Windows service name (Spooler), not a systemd unit or a launchd label: no ".service"
    /// and no dots. Only a fallback for when the device's platform is unknown.
    public static func isWindowsServiceName(_ unit: String) -> Bool {
        !unit.lowercased().hasSuffix(".service") && !isLaunchdLabel(unit)
    }

    /// Where a service's logs come from, as the gateway picks it: by the device's platform when
    /// known, else by the name (".service": journal, a dotted label: unified log, else Event Log).
    public static func logSource(_ unit: String, platform: String? = nil) -> ServiceLogSource {
        if FleetText.isMacos(platform) { return .unifiedLog }
        if FleetText.isWindows(platform) { return .eventLog }
        if (platform ?? "").lowercased() == "linux" || unit.lowercased().hasSuffix(".service") { return .journal }
        return isLaunchdLabel(unit) ? .unifiedLog : .eventLog
    }

    /// The platform that picks a subject's log title: an SSH server is Linux.
    public static func logsPlatform(_ subject: ServerSubject) -> String? {
        subject.isSsh ? "linux" : subject.platform
    }

    // MARK: parsing (tolerant: a field missing or of another type is empty or nil)

    private static func text(_ value: Any?) -> String? { DeviceProcesses.text(value) }
    private static func number(_ value: Any?) -> Double? { DeviceProcesses.number(value) }

    private static func int(_ value: Any?) -> Int? {
        guard let d = number(value), d >= 0, d < 1e15 else { return nil }
        return Int(d)
    }

    private static func bool(_ value: Any?) -> Bool {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.intValue != 0 }
        return false
    }

    private static func lower(_ value: Any?) -> String { (text(value) ?? "").lowercased() }

    /// One item of `items`; nil without a unit name.
    public static func service(_ value: Any?) -> DeviceService? {
        guard let o = value as? [String: Any], let unit = text(o["unit"]) else { return nil }
        let since = int(o["since"]).flatMap { $0 > 0 ? Int64($0) : nil }
        let memory = number(o["memoryBytes"]).flatMap { $0 >= 0 && $0 < 1.8e19 ? UInt64($0) : nil }
        return DeviceService(
            unit: unit,
            description: text(o["description"]) ?? "",
            loadState: lower(o["loadState"]),
            activeState: lower(o["activeState"]),
            subState: lower(o["subState"]),
            unitFileState: lower(o["unitFileState"]),
            mainPid: int(o["mainPid"]),
            memoryBytes: memory,
            since: since,
            restarts: int(o["restarts"]),
            isProtected: bool(o["protected"]))
    }

    /// The counts from the rows, when the answer has no summary.
    public static func summary(of items: [DeviceService]) -> DeviceServiceSummary {
        DeviceServiceSummary(total: items.count,
                             running: items.filter(\.isRunning).count,
                             failed: items.filter { $0.activeState == "failed" }.count)
    }

    /// The whole answer of GET …/services.
    public static func parse(_ json: Any?) -> DeviceServiceList {
        let o = json as? [String: Any] ?? [:]
        let items = (o["items"] as? [Any] ?? []).compactMap { service($0) }
        let summary: DeviceServiceSummary
        if let s = o["summary"] as? [String: Any] {
            summary = DeviceServiceSummary(total: int(s["total"]) ?? items.count, running: int(s["running"]) ?? 0,
                                           failed: int(s["failed"]) ?? 0)
        } else {
            summary = Self.summary(of: items)
        }
        let privilege = lower(o["privilege"])
        let observed = (o["observedAt"] as? String).flatMap { GatewayDates.parse($0) }
        return DeviceServiceList(privilege: canChange(privilege) ? privilege : "",
                                 items: items, summary: summary, truncated: bool(o["truncated"]), observedAt: observed)
    }

    /// A journal time: RFC 3339 text, or Unix seconds (milliseconds when very large).
    static func logTime(_ value: Any?) -> Date? {
        if let s = text(value) {
            if let d = GatewayDates.parse(s) { return d }
            if Double(s) == nil { return nil }
        }
        guard let n = number(value), n > 0 else { return nil }
        return Date(timeIntervalSince1970: n > 1e11 ? n / 1000 : n)
    }

    /// The whole answer of GET …/services/logs; entries turned oldest first.
    public static func parseLogs(_ json: Any?) -> DeviceServiceLogs {
        let o = json as? [String: Any] ?? [:]
        var raw = (o["entries"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
        if (text(o["order"]) ?? "newest_first") == "newest_first" { raw.reverse() }
        let entries = raw.enumerated().map { i, e in
            DeviceServiceLogEntry(id: i, time: logTime(e["time"]), level: lower(e["level"]),
                                  unit: text(e["unit"]) ?? "", message: e["message"] as? String ?? "")
        }
        let repeated = (o["repeated"] as? [Any] ?? []).compactMap { $0 as? [String: Any] }
            .compactMap { r -> (Int, String)? in
                guard let sample = text(r["sample"]) else { return nil }
                return (int(r["count"]) ?? 0, sample)
            }
            .enumerated().map { i, r in DeviceServiceLogRepeat(id: i, count: r.0, sample: r.1) }
        let limitations = (o["limitations"] as? [Any] ?? []).compactMap { text($0) }
        return DeviceServiceLogs(
            observedAt: (o["observedAt"] as? String).flatMap { GatewayDates.parse($0) },
            matched: int(o["matched"]) ?? entries.count,
            returned: int(o["returned"]) ?? entries.count,
            truncated: bool(o["truncated"]),
            entries: entries,
            repeated: repeated,
            limitations: limitations)
    }

    // MARK: filter and order

    /// 0: failed, 1: running, 2: the rest.
    static func rank(_ s: DeviceService) -> Int {
        if s.activeState == "failed" { return 0 }
        if s.isRunning { return 1 }
        return 2
    }

    /// Whether `a` comes before `b`: failed first, then running, then the rest; by unit name.
    public static func before(_ a: DeviceService, _ b: DeviceService) -> Bool {
        let x = rank(a), y = rank(b)
        if x != y { return x < y }
        let r = a.unit.localizedCaseInsensitiveCompare(b.unit)
        if r != .orderedSame { return r == .orderedAscending }
        return a.unit < b.unit
    }

    public static func sorted(_ items: [DeviceService]) -> [DeviceService] { items.sorted(by: before) }

    /// Whether the search names the unit exactly ("foo" or "foo.service").
    static func namesExactly(_ s: DeviceService, _ query: String) -> Bool {
        let u = s.unit.lowercased(), q = query.lowercased()
        return u == q || u == q + ".service"
    }

    /// The rows shown for the chip and the search (unit or description contains the
    /// text, case-insensitive), sorted. A "not-found" unit shows only when the search names it exactly.
    public static func visible(_ items: [DeviceService], filter: DeviceServiceFilter, query: String) -> [DeviceService] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sorted(items.filter { s in
            guard filter.matches(s) else { return false }
            if s.loadState == "not-found" && !namesExactly(s, q) { return false }
            if q.isEmpty { return true }
            return s.unit.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
                || s.description.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
        })
    }

    // MARK: actions

    /// Actions need admin or owner; until the role is known they show (the server answers 403 otherwise).
    public static func canAct(role: String?) -> Bool { DeviceProcesses.canEnd(role: role) }

    /// Which actions the row offers: none for a protected unit, when the agent cannot
    /// change services (privilege "") or the role cannot act. Running or active:
    /// "Durdur", "Yeniden başlat"; stopped or failed: "Başlat"; then
    /// "Açılışta başlatma" when enabled, "Açılışta başlat" when disabled.
    public static func actions(for s: DeviceService, privilege: String, canAct: Bool = true) -> [DeviceServiceAction] {
        guard canAct, canChange(privilege), !s.isProtected, s.loadState != "not-found" else { return [] }
        var out: [DeviceServiceAction] = []
        switch s.activeState {
        case "active", "activating", "reloading", "deactivating": out += [.stop, .restart]
        case "inactive", "failed": if s.unitFileState != "masked" { out.append(.start) }
        default: break
        }
        switch s.unitFileState {
        case "enabled": out.append(.disable)
        case "disabled": out.append(.enable)
        // A Windows service started by hand: start automatically, or disable.
        case "manual": out += [.enable, .disable]
        default: break
        }
        return out
    }

    /// The body of POST …/services/action: the full unit name.
    public static func actionBody(unit: String, action: DeviceServiceAction) -> [String: Any] {
        ["unit": unit, "action": action.rawValue]
    }

    /// Which actions the row offers on a subject: none on a read-only SSH server.
    public static func actions(for s: DeviceService, privilege: String, role: String?, subject: ServerSubject) -> [DeviceServiceAction] {
        actions(for: s, privilege: privilege, canAct: subject.canChange && canAct(role: role))
    }

    /// The path of GET …/services/logs; `sinceMinutes` kept to 1…10080, `limit` to 1…1000.
    public static func logsPath(deviceUUID: String, unit: String, sinceMinutes: Int, limit: Int = defaultLimit,
                                level: DeviceServiceLogLevel = .all) -> String {
        logsPath(base: "/api/devices/" + deviceUUID, unit: unit, sinceMinutes: sinceMinutes, limit: limit, level: level)
    }

    /// The same under a subject's base path ("/api/devices/{uuid}" or "/api/ssh-targets/{target_id}").
    public static func logsPath(base: String, unit: String, sinceMinutes: Int, limit: Int = defaultLimit,
                                level: DeviceServiceLogLevel = .all) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        let u = unit.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
        let m = min(10080, max(1, sinceMinutes))
        let l = min(1000, max(1, limit))
        var path = base + "/services/logs?unit=" + u
            + "&sinceMinutes=" + String(m) + "&limit=" + String(l)
        if let q = level.query { path += "&level=" + q }
        return path
    }

    // MARK: texts

    /// "Servisler — <device>".
    public static func title(device: String) -> String { L.t("Servisler") + " — " + device }

    /// "Bu cihazda servis yok." or, for an SSH server, "Bu sunucuda servis yok.".
    public static func subjectEmptyText(_ subject: ServerSubject) -> String {
        subject.isSsh ? L.t("Bu sunucuda servis yok.") : emptyText
    }

    /// Why the actions are missing when the list has no privilege to change services.
    public static func subjectNoPrivilegeText(_ subject: ServerSubject, windows: Bool = false) -> String {
        if subject.isSsh { return L.t("Değişiklik için SSH kullanıcısının root ya da şifresiz sudo yetkisi olmalı.") }
        return windows || subject.isWindows ? windowsNoPrivilegeText : noPrivilegeText
    }

    /// "Loglar — <unit>"; "Olay Günlüğü — <service>" for a Windows service; "Birleşik Günlük —
    /// <label>" on a Mac.
    public static func logsTitle(_ unit: String, platform: String? = nil) -> String {
        switch logSource(unit, platform: platform) {
        case .eventLog: return L.t("Olay Günlüğü") + " — " + unit
        case .unifiedLog: return L.t("Birleşik Günlük") + " — " + unit
        case .journal: return L.t("Loglar") + " — " + unit
        }
    }

    /// Where a Windows service's or a Mac daemon's lines come from (under the title); nil for a
    /// systemd unit.
    public static func logsSubtitle(_ unit: String, platform: String? = nil) -> String? {
        switch logSource(unit, platform: platform) {
        case .eventLog: return L.t("Windows Olay Günlüğü (Sistem ve Uygulama) kayıtları.")
        case .unifiedLog: return L.t("macOS birleşik günlük kayıtları.")
        case .journal: return nil
        }
    }

    /// The state badge: "Çalışıyor", "Etkin", "Hatalı", "Geçişte", "Durmuş".
    public static func stateText(_ activeState: String, _ subState: String = "") -> String {
        switch activeState {
        case "active": return subState == "running" ? L.t("Çalışıyor") : L.t("Etkin")
        case "failed": return L.t("Hatalı")
        case "activating", "deactivating", "reloading": return L.t("Geçişte")
        case "inactive": return subState == "paused" ? L.t("Duraklatıldı") : L.t("Durmuş")
        default: return activeState.isEmpty ? "–" : activeState
        }
    }

    public static func stateTone(_ activeState: String, _ subState: String = "") -> DeviceServiceTone {
        switch activeState {
        case "active": return subState == "running" ? .good : .goodMuted
        case "failed": return .bad
        case "activating", "deactivating", "reloading": return .warning
        default: return .neutral
        }
    }

    public static func stateText(_ s: DeviceService) -> String { stateText(s.activeState, s.subState) }
    public static func stateTone(_ s: DeviceService) -> DeviceServiceTone { stateTone(s.activeState, s.subState) }

    /// The start-at-boot badge; nil for static and other units. Windows: the start type.
    public static func bootText(_ unitFileState: String, windows: Bool = false) -> String? {
        if windows {
            switch unitFileState {
            case "enabled": return L.t("Otomatik başlar")
            case "manual": return L.t("Elle başlatılır")
            case "disabled": return L.t("Devre dışı")
            default: return nil
            }
        }
        switch unitFileState {
        case "enabled": return L.t("Açılışta başlar")
        case "disabled": return L.t("Açılışta başlamaz")
        case "manual": return L.t("Elle başlatılır")
        case "masked": return L.t("Maskeli")
        default: return nil
        }
    }

    public static func bootTone(_ unitFileState: String, windows: Bool = false) -> DeviceServiceTone {
        !windows && unitFileState == "masked" ? .warning : .neutral
    }

    public static var protectedText: String { L.t("Korunan") }

    /// "45 sn", "5 dk", "2 sa", "3 gün".
    public static func durationText(_ seconds: TimeInterval) -> String {
        let s = max(0, seconds.isFinite ? Int(seconds) : 0)
        if s < 60 { return L.f("{0} sn", s) }
        let minutes = s / 60
        if minutes < 60 { return L.f("{0} dk", minutes) }
        let hours = minutes / 60
        if hours < 24 { return L.f("{0} sa", hours) }
        return L.f("{0} gün", hours / 24)
    }

    /// "5 dk önce başladı" (running or active) or "2 sa önce değişti"; nil without a time.
    public static func sinceText(_ s: DeviceService, now: Date) -> String? {
        guard let since = s.since, since > 0 else { return nil }
        let d = durationText(now.timeIntervalSince(Date(timeIntervalSince1970: TimeInterval(since))))
        return s.activeState == "active" ? L.f("{0} önce başladı", d) : L.f("{0} önce değişti", d)
    }

    /// The row's detail line: PID, memory, since, restarts.
    public static func detailText(_ s: DeviceService, now: Date) -> String {
        var parts: [String] = []
        if let pid = s.mainPid, pid > 0 { parts.append(L.f("PID {0}", pid)) }
        if let bytes = s.memoryBytes { parts.append(Sizes.bytes(bytes)) }
        if let since = sinceText(s, now: now) { parts.append(since) }
        if let n = s.restarts, n > 0 { parts.append(L.f("Yeniden başlatma: {0}", n)) }
        return parts.joined(separator: " · ")
    }

    /// "12 çalışıyor · 140 servis".
    public static func summaryText(_ s: DeviceServiceSummary) -> String {
        L.f("{0} çalışıyor", s.running) + " · " + L.f("{0} servis", s.total)
    }

    /// "2 hatalı" (red); nil when none failed.
    public static func summaryFailed(_ s: DeviceServiceSummary) -> String? {
        s.failed > 0 ? L.f("{0} hatalı", s.failed) : nil
    }

    /// "Son okuma: 14:03:12" in local time.
    public static func observedText(_ date: Date?, timeZone: TimeZone = .current) -> String? {
        DeviceContainers.observedText(date, timeZone: timeZone)
    }

    public static var truncatedText: String { L.t("İlk 1000 servis gösteriliyor.") }
    public static var noPrivilegeText: String { L.t("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.") }
    public static var windowsNoPrivilegeText: String { L.t("Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur.") }
    public static var emptyText: String { L.t("Bu cihazda servis yok.") }
    public static var noMatchText: String { L.t("Eşleşen servis yok.") }
    public static var loadingText: String { L.t("Servisler okunuyor…") }
    public static var searchPrompt: String { L.t("Servis ara") }
    public static var logsTruncatedText: String { L.t("Daha eski kayıtlar gösterilmiyor.") }
    public static var logsEmptyText: String { L.t("Bu aralıkta kayıt yok.") }

    /// "<unit>: <state>" after an action; the boot badge too after enable or disable.
    public static func doneText(_ r: DeviceServiceActionResult, windows: Bool = false) -> String {
        var text = r.unit + ": " + stateText(r.activeState, r.subState)
        if r.action == "enable" || r.action == "disable", let boot = bootText(r.unitFileState, windows: windows) {
            text += " · " + boot
        }
        return text
    }

    // MARK: logs

    /// "Son 15 dk", "Son 1 saat", "Son 24 saat", "Son 7 gün".
    public static func windowText(_ minutes: Int) -> String {
        switch minutes {
        case 15: return L.t("Son 15 dk")
        case 60: return L.t("Son 1 saat")
        case 1440: return L.t("Son 24 saat")
        case 10080: return L.t("Son 7 gün")
        default: return L.f("Son {0} dk", minutes)
        }
    }

    /// "14:03:12" for a line from today, else the date and time; "" without a time.
    public static func logTimeText(_ date: Date?, now: Date = Date(), timeZone: TimeZone = .current) -> String {
        guard let date else { return "" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone
        f.dateFormat = calendar.isDate(date, inSameDayAs: now) ? "HH:mm:ss" : "dd.MM.yyyy HH:mm:ss"
        return f.string(from: date)
    }

    /// The colour of a line: error red, warning orange, the rest plain.
    public static func levelTone(_ level: String) -> DeviceServiceTone {
        switch level {
        case "error", "err", "crit", "alert", "emerg": return .bad
        case "warning", "warn": return .warning
        default: return .neutral
        }
    }

    /// The lines whose message or unit contains `query` (case-insensitive); all when empty.
    public static func filterEntries(_ entries: [DeviceServiceLogEntry], query: String) -> [DeviceServiceLogEntry] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return entries }
        return entries.filter {
            $0.message.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
                || $0.unit.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil
        }
    }

    /// One line as copied: "14:03:12 [error] message"; the level only for errors and warnings.
    public static func lineText(_ e: DeviceServiceLogEntry, now: Date = Date(), timeZone: TimeZone = .current) -> String {
        var parts: [String] = []
        let time = logTimeText(e.time, now: now, timeZone: timeZone)
        if !time.isEmpty { parts.append(time) }
        if levelTone(e.level) != .neutral { parts.append("[" + e.level + "]") }
        parts.append(e.message)
        return parts.joined(separator: " ")
    }

    /// The copied text: the shown lines, oldest first.
    public static func copyText(_ entries: [DeviceServiceLogEntry], now: Date = Date(), timeZone: TimeZone = .current) -> String {
        entries.map { lineText($0, now: now, timeZone: timeZone) }.joined(separator: "\n")
    }

    /// "Tekrarlanan: 14× connection reset".
    public static func repeatText(_ r: DeviceServiceLogRepeat) -> String {
        L.f("Tekrarlanan: {0}× {1}", r.count, r.sample)
    }

    // MARK: errors

    /// Whether the error is the agent's own refusal of the whole list (no systemd,
    /// not Linux): the screen shows it as its empty state, not as a failure.
    public static func isEmptyState(_ e: Error) -> Bool { DeviceContainers.isEmptyState(e) }

    /// A failed request in words: the agent's own text when it refused.
    public static func error(_ e: Error) -> String {
        if let g = e as? GatewayError, g.kind == .http, g.status == 404, g.code.isEmpty {
            return L.t("Bu sunucu servis listesini henüz desteklemiyor.")
        }
        return DeviceContainers.error(e)
    }

    /// The same for a subject: an SSH server's own refusals (not found or not shared,
    /// its computer offline, shared read-only) in words.
    public static func error(_ e: Error, subject: ServerSubject) -> String {
        subject.isSsh ? DeviceContainers.error(e, ssh: true) : error(e)
    }
}

extension GatewayClient {
    public func services(token: String, subject: ServerSubject) async throws -> DeviceServiceList {
        let base = try Self.subjectBase(subject)
        let json = try await sendJSON("GET", base + "/services", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceServices.parse(json)
    }

    public func serviceLogs(token: String, subject: ServerSubject, unit: String,
                            sinceMinutes: Int = DeviceServices.defaultWindow,
                            limit: Int = DeviceServices.defaultLimit,
                            level: DeviceServiceLogLevel = .all) async throws -> DeviceServiceLogs {
        let base = try Self.subjectBase(subject)
        guard !unit.isEmpty else { throw Self.invalidRequest }
        let path = DeviceServices.logsPath(base: base, unit: unit, sinceMinutes: sinceMinutes, limit: limit, level: level)
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceServices.parseLogs(json)
    }

    /// Starts, stops, restarts, enables or disables the unit (admin or owner; not on a read-only SSH server).
    public func serviceAction(token: String, subject: ServerSubject, service: DeviceService,
                              action: DeviceServiceAction) async throws -> DeviceServiceActionResult {
        let base = try Self.subjectBase(subject)
        let body = DeviceServices.actionBody(unit: service.unit, action: action)
        let json = try await sendJSON("POST", base + "/services/action", token: token, body: body) as? [String: Any]
        let data = json?["data"] as? [String: Any]
        let failed = (json?["ok"] as? Bool) == false || (data?["ok"] as? Bool) == false
        if failed {
            let why = DeviceProcesses.text(json?["message"]) ?? DeviceProcesses.text(json?["error"])
                ?? DeviceProcesses.text(data?["error"]) ?? DeviceProcesses.text(data?["output"]) ?? L.t("İşlem yapılamadı.")
            throw DeviceServiceActionError(message: why)
        }
        return DeviceServiceActionResult(
            unit: DeviceProcesses.text(data?["unit"]) ?? service.unit,
            action: DeviceProcesses.text(data?["action"]) ?? action.rawValue,
            activeState: (DeviceProcesses.text(data?["activeState"]) ?? "").lowercased(),
            subState: (DeviceProcesses.text(data?["subState"]) ?? "").lowercased(),
            unitFileState: (DeviceProcesses.text(data?["unitFileState"]) ?? "").lowercased(),
            output: DeviceProcesses.text(data?["output"]) ?? "")
    }

    public func deviceServices(token: String, deviceId: String) async throws -> DeviceServiceList {
        try await services(token: token, subject: .device(id: deviceId, name: ""))
    }

    public func deviceServiceLogs(token: String, deviceId: String, unit: String,
                                  sinceMinutes: Int = DeviceServices.defaultWindow,
                                  limit: Int = DeviceServices.defaultLimit,
                                  level: DeviceServiceLogLevel = .all) async throws -> DeviceServiceLogs {
        try await serviceLogs(token: token, subject: .device(id: deviceId, name: ""), unit: unit,
                              sinceMinutes: sinceMinutes, limit: limit, level: level)
    }

    /// Starts, stops, restarts, enables or disables the unit (admin or owner).
    public func deviceServiceAction(token: String, deviceId: String, service: DeviceService,
                                    action: DeviceServiceAction) async throws -> DeviceServiceActionResult {
        try await serviceAction(token: token, subject: .device(id: deviceId, name: ""), service: service, action: action)
    }
}
