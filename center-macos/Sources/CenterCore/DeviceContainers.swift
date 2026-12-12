import Foundation

// "Konteynerler" of an agent device (İzleme → a device card → Konteynerler), on the
// Mac and the iPhone: the Docker containers its agent lists (the system daemon and
// rootless ones), their logs, and start / stop / restart. Server routes
// (gateway/src/device-containers.ts):
//   GET  /api/devices/{id}/containers                                  → { dockerInstalled, daemons, summary, observedAt }
//   GET  /api/devices/{id}/containers/logs?daemon=&container=&tail=    → { daemon, container, name, text, lines, truncated }
//   POST /api/devices/{id}/containers/action  { daemon, container, action, name } → { ok, data: { …, state } }
// Listing and logs are open to every role; actions need admin or owner. On a
// Windows or macOS device the list is a 422 with the agent's own words: the
// screen shows them as its empty state.
// The person's shared SSH servers have the same routes and answers under
// /api/ssh-targets/{target_id} (gateway/src/ssh-app-routes.ts): the screens take a
// ServerSubject (an agent device or an SSH server) and build their paths from it.

/// Whose Konteynerler or Servisler a screen shows: an agent device or a shared SSH server.
public struct ServerSubject: Hashable, Identifiable, Sendable {
    public let kind: AiPermissionKind
    /// The device id, or the SSH server's target_id ("ssh-" + 24 hex).
    public let id: String
    public let name: String
    /// An SSH server shared read-only: the actions are hidden, reading still works.
    public let readonly: Bool
    /// The agent device's platform ("linux", "windows", …) when known; nil for SSH servers (Linux).
    public let platform: String?

    public init(kind: AiPermissionKind, id: String, name: String, readonly: Bool = false, platform: String? = nil) {
        self.kind = kind; self.id = id; self.name = name
        self.readonly = kind == .ssh && readonly
        self.platform = kind == .ssh ? nil : platform
    }

    public static func device(id: String, name: String, platform: String? = nil) -> ServerSubject {
        ServerSubject(kind: .device, id: id, name: name, platform: platform)
    }

    public static func ssh(targetId: String, name: String, readonly: Bool = false) -> ServerSubject {
        ServerSubject(kind: .ssh, id: targetId, name: name, readonly: readonly)
    }

    /// A server from GET /api/ssh-targets; its preset says whether it is read-only.
    public init(target t: SshPermissionTarget) {
        self.init(kind: .ssh, id: t.targetId, name: t.name.isEmpty ? t.targetId : t.name,
                  readonly: Self.isReadonly(preset: t.preset))
    }

    /// An İzleme card: an SSH item's id is its target_id.
    public init(fleetItem item: FleetItem) {
        self.init(kind: item.isSSH ? .ssh : .device, id: item.id, name: item.name, platform: item.platform)
    }

    /// A saved SSH host of this computer's list; nil when it is not shared (no target id).
    public static func ssh(host: CoreHost, myCenterId: String?) -> ServerSubject? {
        guard let id = AiPermissions.sshTargetId(host: host, myCenterId: myCenterId) else { return nil }
        return .ssh(targetId: id, name: host.label)
    }

    public var isSsh: Bool { kind == .ssh }
    /// A Windows agent device: its services are the Service Control Manager's, its logs the Event Log.
    public var isWindows: Bool { !isSsh && FleetText.isWindows(platform) }
    /// A Mac agent device: its services are launchd daemons, its logs the unified log.
    public var isMacos: Bool { !isSsh && FleetText.isMacos(platform) }
    /// The key of the subject's window: the same id on both kinds is two windows.
    public var key: String { kind.rawValue + ":" + id }
    /// Start, stop and the rest are offered (the role is checked apart).
    public var canChange: Bool { !readonly }

    /// The same subject, read-only or not.
    public func withReadonly(_ on: Bool) -> ServerSubject {
        ServerSubject(kind: kind, id: id, name: name, readonly: on, platform: platform)
    }

    /// "/api/devices/{uuid}" or "/api/ssh-targets/{target_id}"; nil for an id the server would not accept.
    public var basePath: String? {
        switch kind {
        case .device:
            guard let uuid = UUID(uuidString: id) else { return nil }
            return "/api/devices/" + uuid.uuidString.lowercased()
        case .ssh:
            guard AiPermissions.isSshTargetId(id) else { return nil }
            return "/api/ssh-targets/" + id
        }
    }

    /// The subject with the read-only flag GET /api/ssh-targets gives its server
    /// (a device, or a server not in the list, stays as it is).
    public func updated(from targets: [SshPermissionTarget]) -> ServerSubject {
        guard isSsh, let t = targets.first(where: { $0.targetId == id }) else { return self }
        return withReadonly(Self.isReadonly(preset: t.preset))
    }

    /// The preset of /api/ssh-targets that shares a server read-only.
    public static func isReadonly(preset: String?) -> Bool { preset == "readonly" }

    /// The line over a read-only server's list.
    public static var readonlyText: String { L.t("Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz.") }
}

/// One container as the agent lists it. Unknown values stay nil.
public struct DeviceContainer: Equatable, Identifiable, Sendable {
    /// The daemon the container belongs to ("system", "u1000").
    public let daemon: String
    /// Docker's container id.
    public let containerId: String
    public let name: String
    public let image: String
    /// running, exited, created, paused, restarting, removing or dead (lowercased).
    public let state: String
    /// Docker's own status text, e.g. "Up 3 hours (healthy)".
    public let status: String
    public let ports: String
    public let restartCount: Int?
    public let composeProject: String?
    public let composeService: String?
    /// healthy, unhealthy or starting; nil without a health check.
    public let health: String?

    /// Daemon and container id: the same id on two daemons is two rows.
    public var id: String { daemon + "/" + containerId }

    public init(daemon: String = "system", containerId: String, name: String, image: String = "", state: String,
                status: String = "", ports: String = "", restartCount: Int? = nil,
                composeProject: String? = nil, composeService: String? = nil, health: String? = nil) {
        self.daemon = daemon; self.containerId = containerId; self.name = name; self.image = image
        self.state = state; self.status = status; self.ports = ports; self.restartCount = restartCount
        self.composeProject = composeProject; self.composeService = composeService; self.health = health
    }
}

/// One Docker daemon of the device: the system one or a user's rootless one.
public struct DeviceContainerDaemon: Equatable, Identifiable, Sendable {
    public let daemon: String
    public let kind: String
    public let label: String
    public let user: String
    public let socket: String
    /// The agent listed only the first 500 containers.
    public let truncated: Bool
    /// Why this daemon could not be read ("" = read fine).
    public let error: String
    public let containers: [DeviceContainer]

    public var id: String { daemon }

    public init(daemon: String, kind: String = "", label: String = "", user: String = "", socket: String = "",
                truncated: Bool = false, error: String = "", containers: [DeviceContainer] = []) {
        self.daemon = daemon; self.kind = kind; self.label = label; self.user = user; self.socket = socket
        self.truncated = truncated; self.error = error; self.containers = containers
    }
}

public struct DeviceContainerSummary: Equatable, Sendable {
    public let total: Int
    public let running: Int
    public let stopped: Int
    public let unhealthy: Int
    public let restarting: Int

    public init(total: Int = 0, running: Int = 0, stopped: Int = 0, unhealthy: Int = 0, restarting: Int = 0) {
        self.total = total; self.running = running; self.stopped = stopped
        self.unhealthy = unhealthy; self.restarting = restarting
    }
}

/// What GET …/containers answered.
public struct DeviceContainerList: Equatable, Sendable {
    public let dockerInstalled: Bool
    public let daemons: [DeviceContainerDaemon]
    public let summary: DeviceContainerSummary
    public let observedAt: Date?

    public init(dockerInstalled: Bool, daemons: [DeviceContainerDaemon], summary: DeviceContainerSummary, observedAt: Date? = nil) {
        self.dockerInstalled = dockerInstalled; self.daemons = daemons; self.summary = summary; self.observedAt = observedAt
    }

    public var containers: [DeviceContainer] { daemons.flatMap(\.containers) }
    public var truncated: Bool { daemons.contains { $0.truncated } }
}

/// A heading of the list and its rows: a compose project, or "Diğer konteynerler".
public struct DeviceContainerGroup: Equatable, Identifiable, Sendable {
    public let id: String
    public let title: String
    public let containers: [DeviceContainer]
}

/// What GET …/containers/logs answered.
public struct DeviceContainerLogs: Equatable, Sendable {
    public let daemon: String
    public let container: String
    public let name: String
    /// Oldest first, one line per log line.
    public let text: String
    public let lines: Int
    /// Older lines were cut.
    public let truncated: Bool

    public init(daemon: String, container: String, name: String, text: String, lines: Int, truncated: Bool) {
        self.daemon = daemon; self.container = container; self.name = name
        self.text = text; self.lines = lines; self.truncated = truncated
    }
}

/// The actions on a container.
public enum DeviceContainerAction: String, CaseIterable, Sendable {
    case start, stop, restart

    /// The button: "Başlat", "Durdur", "Yeniden başlat".
    public var title: String {
        switch self {
        case .start: return L.t("Başlat")
        case .stop: return L.t("Durdur")
        case .restart: return L.t("Yeniden başlat")
        }
    }

    /// The confirmation's title: "Durdur: web?".
    public func confirmTitle(_ name: String) -> String {
        switch self {
        case .start: return L.f("Başlat: {0}?", name)
        case .stop: return L.f("Durdur: {0}?", name)
        case .restart: return L.f("Yeniden başlat: {0}?", name)
        }
    }

    /// The confirmation's text.
    public var confirmText: String {
        switch self {
        case .start: return L.t("Bu konteyner başlatılacak. Bu işlem kayda geçer.")
        case .stop: return L.t("Bu konteyner durdurulacak. Bu işlem kayda geçer.")
        case .restart: return L.t("Bu konteyner yeniden başlatılacak. Bu işlem kayda geçer.")
        }
    }
}

/// An action waiting for its confirmation.
public struct DeviceContainerActionRequest: Equatable, Identifiable, Sendable {
    public let container: DeviceContainer
    public let action: DeviceContainerAction

    public var id: String { container.id + "#" + action.rawValue }
    public var title: String { action.confirmTitle(container.name) }
    public var text: String { action.confirmText }

    public init(container: DeviceContainer, action: DeviceContainerAction) {
        self.container = container; self.action = action
    }
}

/// How a state or health badge is coloured; each app picks its own colours.
public enum DeviceContainerTone: Equatable, Sendable {
    case good, neutral, warning, bad
}

/// The answer of an action: the container's state after it.
public struct DeviceContainerActionResult: Equatable, Sendable {
    public let name: String
    public let action: String
    public let state: String
}

/// An action answered 200 with `ok:false`, or `data.ok` false.
public struct DeviceContainerActionError: Error, Equatable, LocalizedError {
    public let message: String
    public var errorDescription: String? { message }
}

public enum DeviceContainers {
    /// The screen reads the list again every 5 seconds while it is on screen (as Süreçler).
    public static let refreshEvery: TimeInterval = 5
    /// The log lengths offered; 300 by default. The server takes 1…2000.
    public static let tailChoices = [100, 300, 1000]
    public static let defaultTail = 300

    // MARK: parsing (tolerant: a field missing or of another type is empty or nil)

    private static func text(_ value: Any?) -> String? { DeviceProcesses.text(value) }
    private static func number(_ value: Any?) -> Double? { DeviceProcesses.number(value) }

    private static func int(_ value: Any?) -> Int? {
        guard let d = number(value), d >= 0, d < 1e12 else { return nil }
        return Int(d)
    }

    private static func bool(_ value: Any?) -> Bool {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.intValue != 0 }
        return false
    }

    /// `ports` as a string, or a list of strings joined.
    private static func ports(_ value: Any?) -> String {
        if let s = text(value) { return s }
        if let a = value as? [Any] { return a.compactMap { text($0) }.joined(separator: ", ") }
        return ""
    }

    /// One item of a daemon's `containers`; nil without an id.
    public static func container(_ value: Any?, daemon: String) -> DeviceContainer? {
        guard let o = value as? [String: Any], let id = text(o["id"]) else { return nil }
        var name = text(o["name"]) ?? ""
        if name.hasPrefix("/") { name.removeFirst() }
        if name.isEmpty { name = String(id.prefix(12)) }
        let health = text(o["health"])?.lowercased()
        return DeviceContainer(
            daemon: daemon,
            containerId: id,
            name: name,
            image: text(o["image"]) ?? "",
            state: (text(o["state"]) ?? "").lowercased(),
            status: text(o["status"]) ?? "",
            ports: ports(o["ports"]),
            restartCount: int(o["restartCount"]),
            composeProject: text(o["composeProject"]),
            composeService: text(o["composeService"]),
            health: ["healthy", "unhealthy", "starting"].contains(health ?? "") ? health : nil)
    }

    public static func daemon(_ value: Any?) -> DeviceContainerDaemon? {
        guard let o = value as? [String: Any], let key = text(o["daemon"]) else { return nil }
        let items = (o["containers"] as? [Any] ?? []).compactMap { container($0, daemon: key) }
        return DeviceContainerDaemon(
            daemon: key,
            kind: text(o["kind"]) ?? "",
            label: text(o["label"]) ?? key,
            user: text(o["user"]) ?? "",
            socket: text(o["socket"]) ?? "",
            truncated: bool(o["truncated"]),
            error: text(o["error"]) ?? "",
            containers: items)
    }

    /// The counts from the rows, when the answer has no summary.
    public static func summary(of containers: [DeviceContainer]) -> DeviceContainerSummary {
        DeviceContainerSummary(
            total: containers.count,
            running: containers.filter { $0.state == "running" }.count,
            stopped: containers.filter { ["exited", "dead", "created"].contains($0.state) }.count,
            unhealthy: containers.filter { $0.health == "unhealthy" }.count,
            restarting: containers.filter { $0.state == "restarting" }.count)
    }

    /// The whole answer of GET …/containers.
    public static func parse(_ json: Any?) -> DeviceContainerList {
        let o = json as? [String: Any] ?? [:]
        let daemons = (o["daemons"] as? [Any] ?? []).compactMap { daemon($0) }
        let summary: DeviceContainerSummary
        if let s = o["summary"] as? [String: Any] {
            summary = DeviceContainerSummary(total: int(s["total"]) ?? 0, running: int(s["running"]) ?? 0,
                                             stopped: int(s["stopped"]) ?? 0, unhealthy: int(s["unhealthy"]) ?? 0,
                                             restarting: int(s["restarting"]) ?? 0)
        } else {
            summary = Self.summary(of: daemons.flatMap(\.containers))
        }
        // An older answer without the flag but with daemons: Docker is there.
        let installed = o["dockerInstalled"] == nil ? !daemons.isEmpty : bool(o["dockerInstalled"])
        let observed = (o["observedAt"] as? String).flatMap { GatewayDates.parse($0) }
        return DeviceContainerList(dockerInstalled: installed, daemons: daemons, summary: summary, observedAt: observed)
    }

    /// The whole answer of GET …/containers/logs.
    public static func parseLogs(_ json: Any?) -> DeviceContainerLogs {
        let o = json as? [String: Any] ?? [:]
        let raw = o["text"] as? String ?? ""
        return DeviceContainerLogs(
            daemon: text(o["daemon"]) ?? "",
            container: text(o["container"]) ?? "",
            name: text(o["name"]) ?? "",
            text: raw,
            lines: int(o["lines"]) ?? lines(raw).count,
            truncated: bool(o["truncated"]))
    }

    // MARK: grouping and order

    /// 0: needs a look (unhealthy, restarting), 1: running, 2: the rest.
    static func rank(_ c: DeviceContainer) -> Int {
        if c.health == "unhealthy" || c.state == "restarting" { return 0 }
        if c.state == "running" { return 1 }
        return 2
    }

    /// Whether `a` comes before `b` inside a group.
    public static func before(_ a: DeviceContainer, _ b: DeviceContainer) -> Bool {
        let x = rank(a), y = rank(b)
        if x != y { return x < y }
        let r = a.name.localizedCaseInsensitiveCompare(b.name)
        if r != .orderedSame { return r == .orderedAscending }
        return a.containerId < b.containerId
    }

    public static func sorted(_ items: [DeviceContainer]) -> [DeviceContainer] { items.sorted(by: before) }

    /// The list as shown: per daemon, its compose projects A–Z, then "Diğer konteynerler".
    /// The daemon's label leads each heading when more than one daemon has containers.
    public static func groups(_ list: DeviceContainerList) -> [DeviceContainerGroup] {
        let withRows = list.daemons.filter { !$0.containers.isEmpty }
        let prefix = withRows.count > 1
        var out: [DeviceContainerGroup] = []
        for d in withRows {
            var projects: [String: [DeviceContainer]] = [:]
            var rest: [DeviceContainer] = []
            for c in d.containers {
                if let p = c.composeProject { projects[p, default: []].append(c) } else { rest.append(c) }
            }
            let names = projects.keys.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
            for p in names {
                out.append(DeviceContainerGroup(id: d.daemon + "|p|" + p,
                                                title: prefix ? d.label + " · " + p : p,
                                                containers: sorted(projects[p] ?? [])))
            }
            if !rest.isEmpty {
                let other = L.t("Diğer konteynerler")
                out.append(DeviceContainerGroup(id: d.daemon + "|other",
                                                title: prefix ? d.label + " · " + other : other,
                                                containers: sorted(rest)))
            }
        }
        return out
    }

    // MARK: actions

    /// Which actions a container in `state` takes: "Başlat" when stopped,
    /// "Durdur" and "Yeniden başlat" when running, restarting or paused; none while removed.
    public static func actions(for state: String) -> [DeviceContainerAction] {
        switch state {
        case "running", "restarting", "paused": return [.stop, .restart]
        case "removing": return []
        default: return [.start]
        }
    }

    /// Actions need admin or owner; until the role is known they show (the server answers 403 otherwise).
    public static func canAct(role: String?) -> Bool { DeviceProcesses.canEnd(role: role) }

    /// The body of POST …/containers/action.
    public static func actionBody(daemon: String, container: String, action: DeviceContainerAction, name: String) -> [String: Any] {
        ["daemon": daemon, "container": container, "action": action.rawValue, "name": String(name.prefix(200))]
    }

    /// The path of GET …/containers/logs; `tail` kept to 1…2000.
    public static func logsPath(deviceUUID: String, daemon: String, container: String, tail: Int) -> String {
        logsPath(base: "/api/devices/" + deviceUUID, daemon: daemon, container: container, tail: tail)
    }

    /// The same under a subject's base path ("/api/devices/{id}" or "/api/ssh-targets/{target_id}").
    public static func logsPath(base: String, daemon: String, container: String, tail: Int) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        let d = daemon.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
        let c = container.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
        let t = min(2000, max(1, tail))
        return base + "/containers/logs?daemon=" + d + "&container=" + c + "&tail=" + String(t)
    }

    /// Whether the rows offer actions: the role allows them and the subject is not read-only.
    public static func canAct(role: String?, subject: ServerSubject) -> Bool {
        subject.canChange && canAct(role: role)
    }

    // MARK: logs

    /// The log's lines (no trailing empty line).
    public static func lines(_ text: String) -> [String] {
        var out = text.components(separatedBy: "\n").map { $0.hasSuffix("\r") ? String($0.dropLast()) : $0 }
        if out.last == "" { out.removeLast() }
        return out
    }

    /// The lines containing `query` (case-insensitive); all of them when the query is empty.
    public static func filterLines(_ text: String, query: String) -> [String] {
        let all = lines(text)
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return all }
        return all.filter { $0.range(of: q, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
    }

    /// The text shown: the matching lines.
    public static func visibleLog(_ text: String, query: String) -> String {
        filterLines(text, query: query).joined(separator: "\n")
    }

    // MARK: texts

    /// "Konteynerler — <device>".
    public static func title(device: String) -> String { L.t("Konteynerler") + " — " + device }

    /// "Bu cihazda …" or, for an SSH server, "Bu sunucuda …".
    public static func subjectNotInstalledText(_ subject: ServerSubject) -> String {
        subject.isSsh ? L.t("Bu sunucuda Docker kurulu değil.") : notInstalledText
    }

    public static func subjectEmptyText(_ subject: ServerSubject) -> String {
        subject.isSsh ? L.t("Bu sunucuda konteyner yok.") : emptyText
    }

    /// "Loglar — <container>".
    public static func logsTitle(_ name: String) -> String { L.t("Loglar") + " — " + name }

    public static func stateText(_ state: String) -> String {
        switch state {
        case "running": return L.t("Çalışıyor")
        case "exited", "dead": return L.t("Durdu")
        case "restarting": return L.t("Yeniden başlıyor")
        case "paused": return L.t("Duraklatıldı")
        case "created": return L.t("Oluşturuldu")
        case "removing": return L.t("Kaldırılıyor")
        default: return state.isEmpty ? "–" : state
        }
    }

    public static func stateTone(_ state: String) -> DeviceContainerTone {
        switch state {
        case "running": return .good
        case "dead": return .bad
        case "restarting", "removing": return .warning
        default: return .neutral
        }
    }

    /// The health badge; nil without a health check.
    public static func healthText(_ health: String?) -> String? {
        switch health {
        case "healthy": return L.t("Sağlıklı")
        case "unhealthy": return L.t("Sağlıksız")
        case "starting": return L.t("Başlıyor")
        default: return nil
        }
    }

    public static func healthTone(_ health: String?) -> DeviceContainerTone {
        switch health {
        case "healthy": return .good
        case "unhealthy": return .bad
        case "starting": return .warning
        default: return .neutral
        }
    }

    /// The row's second line: Docker's status, the ports, the restarts.
    public static func detailText(_ c: DeviceContainer) -> String {
        var parts: [String] = []
        if !c.status.isEmpty { parts.append(c.status) }
        if !c.ports.isEmpty { parts.append(c.ports) }
        if let n = c.restartCount, n > 0 { parts.append(L.f("Yeniden başlatma: {0}", n)) }
        return parts.joined(separator: " · ")
    }

    /// "3 çalışıyor · 1 durdu".
    public static func summaryText(_ s: DeviceContainerSummary) -> String {
        L.f("{0} çalışıyor", s.running) + " · " + L.f("{0} durdu", s.stopped)
    }

    /// "1 sağlıksız · 2 yeniden başlıyor" (warning colour); nil when both are 0.
    public static func summaryWarning(_ s: DeviceContainerSummary) -> String? {
        var parts: [String] = []
        if s.unhealthy > 0 { parts.append(L.f("{0} sağlıksız", s.unhealthy)) }
        if s.restarting > 0 { parts.append(L.f("{0} yeniden başlıyor", s.restarting)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// "Son okuma: 14:03:12" in local time.
    public static func observedText(_ date: Date?, timeZone: TimeZone = .current) -> String? {
        guard let date else { return nil }
        let f = DateFormatter()
        f.locale = L.locale
        f.timeZone = timeZone
        f.dateStyle = .none
        f.timeStyle = .medium
        return L.f("Son okuma: {0}", f.string(from: date))
    }

    public static var notInstalledText: String { L.t("Bu cihazda Docker kurulu değil.") }
    public static var truncatedText: String { L.t("İlk 500 konteyner gösteriliyor.") }
    public static var logsTruncatedText: String { L.t("Daha eski satırlar kırpıldı.") }
    public static var emptyText: String { L.t("Bu cihazda konteyner yok.") }

    /// "<label>: <error>" for a daemon that could not be read.
    public static func daemonErrorText(_ d: DeviceContainerDaemon) -> String? {
        d.error.isEmpty ? nil : d.label + ": " + d.error
    }

    /// "<name>: <state>" after an action.
    public static func doneText(_ r: DeviceContainerActionResult) -> String {
        r.name + ": " + stateText(r.state)
    }

    // MARK: errors

    /// Whether the error is the agent's own refusal of the whole list (Docker missing,
    /// not Linux): the screen shows it as its empty state, not as a failure.
    /// A read-only refusal is never the empty state.
    public static func isEmptyState(_ e: Error) -> Bool {
        guard let g = e as? GatewayError else { return false }
        return g.kind == .http && g.status == 422 && !isReadonlyRefusal(g)
    }

    /// The gateway refused a change because the SSH server is shared read-only (422 `readonly_preset`).
    public static func isReadonlyRefusal(_ e: Error) -> Bool {
        guard let g = e as? GatewayError, g.kind == .http, g.status == 422 else { return false }
        return g.serverCode == "readonly_preset" || g.code == "readonly_preset"
    }

    /// The computer that reaches the SSH server is off (409 `connector_offline`).
    static func isConnectorOffline(_ g: GatewayError, ssh: Bool) -> Bool {
        g.status == 409 && (ssh || g.serverCode == "connector_offline" || g.code == "connector_offline")
    }

    /// A failed request in words: the agent's own text when it refused. `ssh`: the
    /// subject is a shared SSH server (404: not this person's or not shared; 409: its computer is off).
    public static func error(_ e: Error, ssh: Bool) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind == .http {
            if ssh && g.status == 404 { return L.t("Bu sunucu bulunamadı ya da paylaşılmıyor.") }
            if isConnectorOffline(g, ssh: ssh) { return L.t("Bu sunucuya bağlanan bilgisayar çevrimdışı.") }
            if isReadonlyRefusal(g) {
                let words = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !words.isEmpty { return words }
                let said = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
                return said.isEmpty || said == "readonly_preset" ? ServerSubject.readonlyText : said
            }
        }
        return error(e)
    }

    public static func error(_ e: Error, subject: ServerSubject) -> String { error(e, ssh: subject.isSsh) }

    /// A failed request in words: the agent's own text when it refused.
    public static func error(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        if isConnectorOffline(g, ssh: false) { return L.t("Bu sunucuya bağlanan bilgisayar çevrimdışı.") }
        switch g.status {
        case 409: return L.t("Cihaz çevrimdışı.")
        case 403: return L.t("Bu işlem için yönetici yetkisi gerekir.")
        case 400: return L.t("Geçersiz istek.")
        case 404 where g.code.isEmpty: return L.t("Bu sunucu konteyner listesini henüz desteklemiyor.")
        case 422:
            let message = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !message.isEmpty { return message }
            let detail = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return detail.isEmpty ? g.message : detail
        default:
            return g.message
        }
    }
}

extension GatewayClient {
    /// The subject's base path, or the refusal of an id the server would not accept.
    static func subjectBase(_ subject: ServerSubject) throws -> String {
        guard let base = subject.basePath else { throw invalidRequest }
        return base
    }

    public func containers(token: String, subject: ServerSubject) async throws -> DeviceContainerList {
        let base = try Self.subjectBase(subject)
        let json = try await sendJSON("GET", base + "/containers", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceContainers.parse(json)
    }

    public func containerLogs(token: String, subject: ServerSubject, daemon: String, container: String,
                              tail: Int = DeviceContainers.defaultTail) async throws -> DeviceContainerLogs {
        let base = try Self.subjectBase(subject)
        guard !daemon.isEmpty, !container.isEmpty else { throw Self.invalidRequest }
        let path = DeviceContainers.logsPath(base: base, daemon: daemon, container: container, tail: tail)
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceContainers.parseLogs(json)
    }

    /// Starts, stops or restarts the container (admin or owner; not on a read-only SSH server).
    public func containerAction(token: String, subject: ServerSubject, container: DeviceContainer,
                                action: DeviceContainerAction) async throws -> DeviceContainerActionResult {
        let base = try Self.subjectBase(subject)
        let body = DeviceContainers.actionBody(daemon: container.daemon, container: container.containerId,
                                               action: action, name: container.name)
        let json = try await sendJSON("POST", base + "/containers/action", token: token, body: body) as? [String: Any]
        let data = json?["data"] as? [String: Any]
        let failed = (json?["ok"] as? Bool) == false || (data?["ok"] as? Bool) == false
        if failed {
            let why = DeviceProcesses.text(json?["message"]) ?? DeviceProcesses.text(json?["error"])
                ?? DeviceProcesses.text(data?["error"]) ?? L.t("İşlem yapılamadı.")
            throw DeviceContainerActionError(message: why)
        }
        return DeviceContainerActionResult(
            name: DeviceProcesses.text(data?["name"]) ?? container.name,
            action: DeviceProcesses.text(data?["action"]) ?? action.rawValue,
            state: (DeviceProcesses.text(data?["state"]) ?? "").lowercased())
    }

    public func deviceContainers(token: String, deviceId: String) async throws -> DeviceContainerList {
        try await containers(token: token, subject: .device(id: deviceId, name: ""))
    }

    public func deviceContainerLogs(token: String, deviceId: String, daemon: String, container: String,
                                    tail: Int = DeviceContainers.defaultTail) async throws -> DeviceContainerLogs {
        try await containerLogs(token: token, subject: .device(id: deviceId, name: ""), daemon: daemon,
                                container: container, tail: tail)
    }

    /// Starts, stops or restarts the container (admin or owner).
    public func deviceContainerAction(token: String, deviceId: String, container: DeviceContainer,
                                      action: DeviceContainerAction) async throws -> DeviceContainerActionResult {
        try await containerAction(token: token, subject: .device(id: deviceId, name: ""), container: container, action: action)
    }
}
