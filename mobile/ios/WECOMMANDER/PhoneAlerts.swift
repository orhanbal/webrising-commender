import Foundation
import CenterCore

/// Alarmlar on the iPhone: the server's alerts (gateway/src/alerts-api.ts). The server watches every
/// device and shared SSH server; the phone lists the events, acknowledges them and changes the rules,
/// mutes and its own notification preferences. Apple push is not wired yet, so while the app is open it
/// polls every 30 seconds and shows a notification itself for alerts that open or resolve.
///
/// Everything sits under one name so it never collides with the Mac app's types in CenterCore.
enum PhoneAlerts {
    static let rules = ["disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies"]
    /// Resolved alerts stay listed this long.
    static let resolvedKeep: TimeInterval = 24 * 3600
    static let pollEvery: TimeInterval = 30
    static let settingsEvery: TimeInterval = 5 * 60
    /// The server's mute bounds (minutes): 1 minute to 30 days.
    static let muteMaxMinutes = 43_200
    static let muteChoices = [60, 480, 1_440]

    // MARK: dates

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoPlain = ISO8601DateFormatter()

    static func date(_ value: Any?) -> Date? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return isoFractional.date(from: text) ?? isoPlain.date(from: text)
    }

    /// A time as the server's `since` takes it.
    static func since(_ date: Date) -> String { isoPlain.string(from: date) }

    private static func string(_ value: Any?) -> String? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return text
    }

    private static func number(_ value: Any?) -> Double? {
        // JSON true/false also arrive as NSNumber; 0 and 1 must stay numbers.
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        return n.doubleValue
    }

    // MARK: alerts

    struct Item: Identifiable, Equatable, Hashable {
        let id: String
        let deviceId: String?
        let sshTargetId: String?
        let targetName: String
        let rule: String
        let subject: String
        /// "warning" or "critical".
        let severity: String
        /// "open", "acknowledged" or "resolved".
        let state: String
        let openedAt: Date
        let acknowledgedBy: String?
        let resolvedAt: Date?
        let value: Double?
        /// The server's Turkish text, for a rule this app does not know.
        let message: String
        let updatedAt: Date
        /// Endpoint check alerts (endpoint_down, endpoint_slow, tls_expiry): the check (its id is also the subject).
        let endpointCheckId: String?

        var isOpen: Bool { state != "resolved" }
        /// The check an endpoint alert opens in Uç noktalar.
        var checkId: String { endpointCheckId ?? subject }
        var isCritical: Bool { severity == "critical" }

        init?(json: [String: Any]) {
            guard let id = PhoneAlerts.string(json["id"]), let rule = PhoneAlerts.string(json["rule"]) else { return nil }
            self.id = id
            self.rule = rule
            deviceId = PhoneAlerts.string(json["deviceId"])
            sshTargetId = PhoneAlerts.string(json["sshTargetId"])
            targetName = json["targetName"] as? String ?? ""
            subject = json["subject"] as? String ?? ""
            severity = (json["severity"] as? String) == "critical" ? "critical" : "warning"
            switch json["state"] as? String {
            case "acknowledged": state = "acknowledged"
            case "resolved": state = "resolved"
            default: state = "open"
            }
            openedAt = PhoneAlerts.date(json["openedAt"]) ?? Date(timeIntervalSince1970: 0)
            acknowledgedBy = PhoneAlerts.string(json["acknowledgedBy"])
            resolvedAt = PhoneAlerts.date(json["resolvedAt"])
            value = PhoneAlerts.number(json["value"])
            message = json["message"] as? String ?? ""
            updatedAt = PhoneAlerts.date(json["updatedAt"]) ?? openedAt
            endpointCheckId = PhoneAlerts.string(json["endpointCheckId"])
        }
    }

    struct Page {
        let items: [Item]
        let observedAt: String?

        init(items: [Item], observedAt: String?) {
            self.items = items
            self.observedAt = observedAt
        }

        init(json: Any?) {
            let object = json as? [String: Any] ?? [:]
            items = (object["items"] as? [[String: Any]] ?? []).compactMap(Item.init(json:))
            observedAt = PhoneAlerts.string(object["observedAt"])
        }
    }

    /// Open (and acknowledged) first, critical before warning, newest first; then those resolved in the
    /// last 24 hours, the most recently resolved first.
    static func sorted(_ items: [Item], now: Date) -> [Item] {
        let open = items.filter(\.isOpen).sorted {
            if $0.isCritical != $1.isCritical { return $0.isCritical }
            if $0.openedAt != $1.openedAt { return $0.openedAt > $1.openedAt }
            return $0.id < $1.id
        }
        let resolved = items.filter { !$0.isOpen && now.timeIntervalSince($0.resolvedAt ?? $0.updatedAt) <= resolvedKeep }
            .sorted {
                let a = $0.resolvedAt ?? $0.updatedAt, b = $1.resolvedAt ?? $1.updatedAt
                return a != b ? a > b : $0.id < $1.id
            }
        return open + resolved
    }

    struct Changes {
        var opened: [Item] = []
        var resolved: [Item] = []
    }

    /// The alerts the app knows, kept up to date with `state=all&since=<observedAt>`. The server repeats
    /// the last 10 seconds: an id seen twice is merged and the newer copy wins.
    struct Feed {
        private(set) var byId: [String: Item] = [:]
        private(set) var since: String?
        var loaded: Bool { since != nil }

        mutating func reset() {
            byId = [:]
            since = nil
        }

        /// [baseline]: the first load, whose alerts are not "new".
        mutating func apply(_ page: Page, now: Date, baseline: Bool = false) -> Changes {
            var changes = Changes()
            for item in page.items {
                let before = byId[item.id]
                if let before, before.updatedAt > item.updatedAt { continue }
                byId[item.id] = item
                if baseline { continue }
                if before == nil && item.state == "open" { changes.opened.append(item) }
                if let before, before.isOpen, !item.isOpen { changes.resolved.append(item) }
            }
            if let observed = page.observedAt { since = observed }
            byId = byId.filter { $0.value.isOpen || now.timeIntervalSince($0.value.resolvedAt ?? $0.value.updatedAt) <= PhoneAlerts.resolvedKeep }
            return changes
        }

        mutating func put(_ item: Item) {
            if let before = byId[item.id], before.updatedAt > item.updatedAt { return }
            byId[item.id] = item
        }

        func items(now: Date) -> [Item] { PhoneAlerts.sorted(Array(byId.values), now: now) }
    }

    private static func whole(_ value: Double) -> String { String(Int(value.rounded())) }

    /// "Disk %92 dolu", "Servis durdu: nginx.service", "Çevrimdışı", "Konteyner durdu: web"…
    static func ruleText(_ item: Item) -> String {
        let text: String?
        switch item.rule {
        case "disk_full": text = item.value.map { L.f("Disk %{0} dolu", whole($0)) }
        case "cpu_high": text = item.value.map { L.f("İşlemci %{0}", whole($0)) }
        case "memory_high": text = item.value.map { L.f("Bellek %{0} dolu", whole($0)) }
        case "offline": text = L.t("Çevrimdışı")
        case "service_failed": text = item.subject.isEmpty ? nil : L.f("Servis durdu: {0}", item.subject)
        case "container_down": text = item.subject.isEmpty ? nil : L.f("Konteyner durdu: {0}", item.subject)
        case "zombies": text = item.value.map { L.f("Zombi süreç: {0}", whole($0)) }
        case "gpu_temp_high", "cpu_temp_high":
            text = item.value == nil ? nil : ServerAlerts.temperatureText(rule: item.rule, value: item.value)
        default:
            // Endpoint checks (Uç noktalar): the subject is the check's id, the target name its name.
            text = EndpointChecks.alertText(rule: item.rule, name: item.targetName.isEmpty ? item.subject : item.targetName,
                                            value: item.value)
        }
        if let text { return text }
        if item.message.isEmpty { return item.rule.replacingOccurrences(of: "_", with: " ") }
        return item.message.prefix(1).uppercased() + item.message.dropFirst()
    }

    static func ruleName(_ rule: String) -> String {
        switch rule {
        case "disk_full": return L.t("Disk doluluğu")
        case "cpu_high": return L.t("İşlemci kullanımı")
        case "memory_high": return L.t("Bellek kullanımı")
        case "offline": return L.t("Çevrimdışı")
        case "service_failed": return L.t("Duran servis")
        case "container_down": return L.t("Duran konteyner")
        case "zombies": return L.t("Zombi süreçler")
        case "gpu_temp_high": return L.t("GPU sıcaklığı")
        case "cpu_temp_high": return L.t("İşlemci sıcaklığı")
        default: return EndpointChecks.ruleName(rule) ?? rule.replacingOccurrences(of: "_", with: " ")
        }
    }

    static func severityText(_ severity: String) -> String { severity == "critical" ? L.t("Kritik") : L.t("Uyarı") }

    static func stateText(_ state: String) -> String {
        switch state {
        case "acknowledged": return L.t("Onaylandı")
        case "resolved": return L.t("Düzeldi")
        default: return L.t("Açık")
        }
    }

    /// Where a tap on the alert goes (an endpoint alert: the check's details in Uç noktalar).
    enum Destination { case monitor, services, containers, endpoint }

    static func destination(_ rule: String) -> Destination {
        switch rule {
        case "service_failed": return .services
        case "container_down": return .containers
        default: return EndpointChecks.isEndpointRule(rule) ? .endpoint : .monitor
        }
    }

    // MARK: settings

    struct RuleView: Identifiable, Equatable {
        let rule: String
        let severity: String
        /// "percent", "count", "ms", a temperature or "state" (no threshold).
        let kind: String
        let enabled: Bool
        let threshold: Double?
        let clearBelow: Double?
        let samples: Int?
        /// "default", "workspace" or "target".
        let source: String
        var id: String { rule }

        /// Percent, ms, days, °C or a count (CenterCore's rule); nil for a state rule.
        var unit: ServerAlertThresholdUnit? { ServerAlerts.thresholdUnit(rule: rule, kind: kind) }
        var hasThreshold: Bool { unit != nil }
        var maxSamples: Int {
            if ["disk_full", "cpu_high", "memory_high", "offline", "gpu_temp_high", "cpu_temp_high"].contains(rule) { return 60 }
            return ["endpoint_down", "endpoint_slow"].contains(rule) ? 10 : 1
        }
        var thresholdRange: ClosedRange<Int> { unit?.range ?? 1...100_000 }

        init?(json: [String: Any]) {
            guard let rule = PhoneAlerts.string(json["rule"]) else { return nil }
            self.rule = rule
            severity = (json["severity"] as? String) == "critical" ? "critical" : "warning"
            kind = json["kind"] as? String ?? "state"
            enabled = json["enabled"] as? Bool ?? true
            threshold = PhoneAlerts.number(json["threshold"])
            clearBelow = PhoneAlerts.number(json["clearBelow"])
            samples = PhoneAlerts.number(json["samples"]).map { Int($0) }
            source = json["source"] as? String ?? "default"
        }
    }

    /// A device ("agent") or shared SSH server.
    struct Target: Identifiable, Equatable {
        let kind: String
        let deviceId: String?
        let sshTargetId: String?
        let name: String
        let rules: [RuleView]
        let mutedUntil: Date?
        var id: String { deviceId.map { "device:" + $0 } ?? "ssh:" + (sshTargetId ?? "") }
        var scope: Scope { deviceId.map { .device($0) } ?? sshTargetId.map { .ssh($0) } ?? .workspace }
        var hasOverrides: Bool { rules.contains { $0.source == "target" } }
    }

    struct Mute: Identifiable, Equatable {
        let id: String
        let deviceId: String?
        let sshTargetId: String?
        let targetName: String
        let until: Date
        /// One endpoint check (Uç noktalar): `targetName` is the check's name.
        var endpointCheckId: String? = nil
        var isWorkspace: Bool { deviceId == nil && sshTargetId == nil && endpointCheckId == nil }
        var isEndpoint: Bool { endpointCheckId != nil }
    }

    struct Preferences: Equatable {
        var push = true
        var email = false
        var minSeverity = "warning"
    }

    struct Settings: Equatable {
        let rules: [RuleView]
        let targets: [Target]
        let mutes: [Mute]
        let workspaceMutedUntil: Date?
        let preferences: Preferences
        /// Admin or owner: rules and mutes can be changed; viewers read them.
        let canEdit: Bool

        init(json: Any?) {
            let o = json as? [String: Any] ?? [:]
            func ruleList(_ value: Any?) -> [RuleView] { (value as? [[String: Any]] ?? []).compactMap(RuleView.init(json:)) }
            rules = ruleList(o["rules"])
            targets = (o["targets"] as? [[String: Any]] ?? []).map { t in
                Target(kind: t["kind"] as? String ?? "agent", deviceId: PhoneAlerts.string(t["deviceId"]),
                       sshTargetId: PhoneAlerts.string(t["sshTargetId"]), name: t["name"] as? String ?? "",
                       rules: ruleList(t["rules"]), mutedUntil: PhoneAlerts.date(t["mutedUntil"]))
            }
            mutes = (o["mutes"] as? [[String: Any]] ?? []).compactMap { m in
                guard let id = PhoneAlerts.string(m["id"]) else { return nil }
                return Mute(id: id, deviceId: PhoneAlerts.string(m["deviceId"]), sshTargetId: PhoneAlerts.string(m["sshTargetId"]),
                            targetName: m["targetName"] as? String ?? "",
                            until: PhoneAlerts.date(m["until"]) ?? Date(timeIntervalSince1970: 0),
                            endpointCheckId: PhoneAlerts.string(m["endpointCheckId"]))
            }
            workspaceMutedUntil = PhoneAlerts.date(o["workspaceMutedUntil"])
            let p = o["preferences"] as? [String: Any] ?? [:]
            preferences = Preferences(push: p["push"] as? Bool ?? true, email: p["email"] as? Bool ?? false,
                                      minSeverity: (p["minSeverity"] as? String) == "critical" ? "critical" : "warning")
            canEdit = o["canEdit"] as? Bool ?? false
        }
    }

    /// The alert's device, server or endpoint check is muted now (or the whole workspace is).
    static func muted(_ item: Item, settings: Settings?, now: Date) -> Bool {
        guard let settings else { return false }
        if let until = settings.workspaceMutedUntil, until > now { return true }
        func same(_ deviceId: String?, _ sshTargetId: String?) -> Bool {
            (item.deviceId != nil && deviceId?.lowercased() == item.deviceId?.lowercased())
                || (item.sshTargetId != nil && sshTargetId == item.sshTargetId)
        }
        if settings.targets.contains(where: { same($0.deviceId, $0.sshTargetId) && ($0.mutedUntil ?? .distantPast) > now }) { return true }
        if let check = item.endpointCheckId?.lowercased(),
           settings.mutes.contains(where: { $0.endpointCheckId?.lowercased() == check && $0.until > now }) { return true }
        return settings.mutes.contains { same($0.deviceId, $0.sshTargetId) && $0.until > now }
    }

    /// Whether the phone shows a notification for this change: my preferences (phone notifications on,
    /// the minimum severity) and no notification while the device or the workspace is muted.
    static func notifies(_ item: Item, settings: Settings?, now: Date) -> Bool {
        let prefs = settings?.preferences ?? Preferences()
        if !prefs.push { return false }
        if prefs.minSeverity == "critical" && !item.isCritical { return false }
        return !muted(item, settings: settings, now: now)
    }

    // MARK: requests

    /// The workspace, one agent device, or one shared SSH server.
    enum Scope: Equatable, Hashable {
        case workspace
        case device(String)
        case ssh(String)

        func apply(to body: inout [String: Any]) {
            switch self {
            case .workspace: break
            case .device(let id): body["deviceId"] = id.lowercased()
            case .ssh(let id): body["sshTargetId"] = id
            }
        }
    }

    static func listPath(state: String, since: String?, limit: Int = 500) -> String {
        var path = "/api/alerts?state=" + (state == "all" ? "all" : "open")
        if let since {
            var allowed = CharacterSet.urlQueryAllowed
            allowed.remove(charactersIn: "+:&=")
            path += "&since=" + (since.addingPercentEncoding(withAllowedCharacters: allowed) ?? since)
        }
        return path + "&limit=\(min(max(limit, 1), 500))"
    }

    /// PUT /api/alert-settings/rules: only the fields given are sent.
    static func ruleBody(_ scope: Scope, rule: String, enabled: Bool? = nil, threshold: Int? = nil, samples: Int? = nil) -> [String: Any] {
        var body: [String: Any] = ["rule": rule]
        scope.apply(to: &body)
        if let enabled { body["enabled"] = enabled }
        if let threshold { body["threshold"] = threshold }
        if let samples { body["samples"] = samples }
        return body
    }

    /// "Varsayılana dön": the rule inherits again.
    static func resetBody(_ scope: Scope, rule: String) -> [String: Any] {
        var body: [String: Any] = ["rule": rule, "reset": true]
        scope.apply(to: &body)
        return body
    }

    static func muteBody(_ scope: Scope, minutes: Int) -> [String: Any] {
        var body: [String: Any] = ["minutes": min(max(minutes, 1), muteMaxMinutes)]
        scope.apply(to: &body)
        return body
    }

    static func preferencesBody(push: Bool? = nil, email: Bool? = nil, minSeverity: String? = nil) -> [String: Any] {
        var body: [String: Any] = [:]
        if let push { body["push"] = push }
        if let email { body["email"] = email }
        if let minSeverity { body["minSeverity"] = minSeverity == "critical" ? "critical" : "warning" }
        return body
    }

    /// "Özel" mute: hours typed by the person, as minutes the server accepts.
    static func customMinutes(_ hoursText: String) -> Int? {
        let text = hoursText.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        guard let hours = Double(text), hours > 0, hours.isFinite else { return nil }
        let minutes = Int((hours * 60).rounded())
        return (1...muteMaxMinutes).contains(minutes) ? minutes : nil
    }

    static func parseThreshold(_ text: String, _ rule: RuleView) -> Int? {
        let clean = text.trimmingCharacters(in: CharacterSet(charactersIn: " %°Cc"))
        guard let n = Int(clean), rule.thresholdRange.contains(n) else { return nil }
        return n
    }

    static func parseSamples(_ text: String, _ rule: RuleView) -> Int? {
        guard let n = Int(text.trimmingCharacters(in: .whitespaces)), (1...rule.maxSamples).contains(n) else { return nil }
        return n
    }

    private static let uuid = try! NSRegularExpression(pattern: "^[0-9a-fA-F-]{36}$")

    static func validId(_ id: String) -> Bool {
        uuid.firstMatch(in: id, range: NSRange(id.startIndex..., in: id)) != nil
    }

    // MARK: HTTP (the same errors and texts as CenterCore's GatewayClient)

    struct Client: Sendable {
        let base: String
        let token: String
        private let transport = URLSessionTransport()

        init(server: String, token: String) {
            var b = server
            while b.hasSuffix("/") { b.removeLast() }
            base = b
            self.token = token
        }

        private func send(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> Any? {
            guard let url = URL(string: base + path) else {
                throw GatewayError(.network, 0, "bad_url", L.t("Sunucu adresi geçersiz."))
            }
            var request = URLRequest(url: url)
            request.httpMethod = method
            request.setValue("application/json", forHTTPHeaderField: "Accept")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let body {
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
            }
            let data: Data
            let status: Int
            do {
                (data, status) = try await transport.send(request)
            } catch let error as URLError where error.code == .timedOut {
                throw GatewayError(.network, 0, "timeout", L.t("Sunucuya ulaşılamıyor (zaman aşımı)."))
            } catch {
                throw GatewayError(.network, 0, "network", L.t("Sunucuya ulaşılamıyor (bağlantı kurulamadı)."))
            }
            let json = data.isEmpty ? nil : try? JSONSerialization.jsonObject(with: data)
            if status == 401 { throw GatewayError(.unauthorized, status, "unauthorized", Texts.signedOutByServer) }
            guard (200..<300).contains(status) else {
                let object = json as? [String: Any]
                let code = object?["error"] as? String ?? ""
                throw GatewayError(.http, status, code, Texts.forErrorCode(code, status: status),
                                   serverMessage: object?["message"] as? String, serverCode: object?["code"] as? String)
            }
            return json
        }

        private func checked(_ id: String) throws -> String {
            guard PhoneAlerts.validId(id) else { throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400)) }
            return id.lowercased()
        }

        func list(state: String, since: String?) async throws -> Page {
            Page(json: try await send("GET", PhoneAlerts.listPath(state: state, since: since)))
        }

        /// 409 already_resolved comes as GatewayError.
        func acknowledge(_ id: String) async throws -> Item? {
            let clean = try checked(id)
            let json = try await send("POST", "/api/alerts/\(clean)/acknowledge", body: [:])
            return (json as? [String: Any]).flatMap(Item.init(json:))
        }

        /// "Ayrıntılar": GET /api/alerts/:id/context, parsed by CenterCore (the Mac app shares it).
        func context(_ id: String, minutes: Int = ServerAlertContexts.defaultMinutes) async throws -> ServerAlertContext {
            let clean = try checked(id)
            guard let path = ServerAlertContexts.path(alertId: clean, minutes: minutes) else {
                throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
            }
            let json = try await send("GET", path)
            guard json is [String: Any] else {
                throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
            }
            return ServerAlertContext(json: json)
        }

        func settings() async throws -> Settings { Settings(json: try await send("GET", "/api/alert-settings")) }

        func putRule(_ body: [String: Any]) async throws { _ = try await send("PUT", "/api/alert-settings/rules", body: body) }

        func addMute(_ body: [String: Any]) async throws { _ = try await send("POST", "/api/alert-settings/mutes", body: body) }

        func removeMute(_ id: String) async throws {
            let clean = try checked(id)
            _ = try await send("DELETE", "/api/alert-settings/mutes/\(clean)")
        }

        func putPreferences(_ body: [String: Any]) async throws {
            _ = try await send("PUT", "/api/alert-settings/preferences", body: body)
        }
    }
}
