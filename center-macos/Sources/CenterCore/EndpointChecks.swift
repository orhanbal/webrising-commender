import Foundation

// Uç noktalar (P5b, INF-16): HTTP / TCP / TLS checks the server runs on a
// schedule (gateway/src/endpoint-checks*.ts), from the gateway itself or
// through one online agent (its internal network). The apps list them with
// their last result and 24 h uptime, show the recent results and the TLS
// certificate, and let an admin or owner add, change, pause, delete, run
// ("Şimdi dene") and try an unsaved one ("Dene"). Failures open the alerts
// endpoint_down / endpoint_slow / tls_expiry (Alarmlar). The Mac app and the
// iPhone app both parse and build the requests here. Odd or missing fields
// never fail a parse.

/// HTTP options of a check (kind "http").
public struct EndpointHTTPOptions: Equatable, Sendable {
    /// GET or HEAD.
    public var method: String
    /// "2xx", "2xx-3xx" or one status code ("200").
    public var expectStatus: String
    /// The body must contain this text (≤ 200 characters); nil: not checked.
    public var contains: String?
    public var followRedirects: Bool

    public init(method: String = "GET", expectStatus: String = "2xx", contains: String? = nil, followRedirects: Bool = true) {
        self.method = method; self.expectStatus = expectStatus; self.contains = contains; self.followRedirects = followRedirects
    }
}

/// One result: a scheduled run, "Şimdi dene" or "Dene".
public struct EndpointResult: Equatable, Identifiable, Sendable {
    public var index: Int
    public var checkId: String
    public var at: Date?
    public var ok: Bool
    public var latencyMs: Double?
    /// The HTTP status.
    public var status: Int?
    /// A short code or text: timeout, tls_untrusted, agent_update_required…
    public var error: String?
    public var tlsExpiresAt: Date?
    public var tlsIssuer: String?
    public var tlsSubject: String?
    public var id: Int { index }

    public init(index: Int = 0, checkId: String = "", at: Date? = nil, ok: Bool = false, latencyMs: Double? = nil,
                status: Int? = nil, error: String? = nil, tlsExpiresAt: Date? = nil, tlsIssuer: String? = nil,
                tlsSubject: String? = nil) {
        self.index = index; self.checkId = checkId; self.at = at; self.ok = ok; self.latencyMs = latencyMs
        self.status = status; self.error = error; self.tlsExpiresAt = tlsExpiresAt; self.tlsIssuer = tlsIssuer
        self.tlsSubject = tlsSubject
    }

    public init?(json value: Any?, index: Int = 0) {
        guard let o = value as? [String: Any] else { return nil }
        let c = EndpointChecks.self
        self.init(index: index, checkId: c.string(o["checkId"]) ?? "", at: c.date(o["at"]), ok: o["ok"] as? Bool ?? false,
                  latencyMs: c.number(o["latencyMs"]), status: c.int(o["status"]),
                  error: c.string(o["error"]), tlsExpiresAt: c.date(o["tlsExpiresAt"]),
                  tlsIssuer: c.string(o["tlsIssuer"]), tlsSubject: c.string(o["tlsSubject"]))
    }
}

/// One check's mute as POST /api/alert-settings/mutes answers it.
public struct EndpointMute: Equatable, Sendable {
    public var id: String?
    public var until: Date?
    public init(id: String? = nil, until: Date? = nil) { self.id = id; self.until = until }
}

/// A check with what the list shows beside it.
public struct EndpointCheck: Equatable, Identifiable, Sendable {
    public struct OpenAlert: Equatable, Sendable {
        public var id: String
        public var rule: String
        public var severity: String
        public init(id: String, rule: String, severity: String) { self.id = id; self.rule = rule; self.severity = severity }
    }

    public var id: String
    public var name: String
    /// http, tcp or tls.
    public var kind: String
    public var target: String
    /// nil: from the gateway; otherwise the agent device that runs it.
    public var viaDeviceId: String?
    public var intervalSeconds: Int
    public var timeoutMs: Int
    public var enabled: Bool
    public var http: EndpointHTTPOptions?
    public var tlsWarnDays: Int
    public var createdAt: Date?
    public var updatedAt: Date?
    public var last: EndpointResult?
    /// up, down, unknown or paused.
    public var state: String
    /// 0…1; nil while there is no result in the last day.
    public var uptime24h: Double?
    public var openAlert: OpenAlert?
    /// Muted until: the check runs and its alerts open, but no push or e-mail goes out.
    public var mutedUntil: Date?
    /// That mute's id ("Sessizliği kaldır": DELETE /api/alert-settings/mutes/:id).
    public var muteId: String?

    public init(id: String, name: String, kind: String = "http", target: String = "", viaDeviceId: String? = nil,
                intervalSeconds: Int = 300, timeoutMs: Int = 10_000, enabled: Bool = true, http: EndpointHTTPOptions? = nil,
                tlsWarnDays: Int = 14, createdAt: Date? = nil, updatedAt: Date? = nil, last: EndpointResult? = nil,
                state: String = "unknown", uptime24h: Double? = nil, openAlert: OpenAlert? = nil,
                mutedUntil: Date? = nil, muteId: String? = nil) {
        self.id = id; self.name = name; self.kind = kind; self.target = target; self.viaDeviceId = viaDeviceId
        self.intervalSeconds = intervalSeconds; self.timeoutMs = timeoutMs; self.enabled = enabled; self.http = http
        self.tlsWarnDays = tlsWarnDays; self.createdAt = createdAt; self.updatedAt = updatedAt; self.last = last
        self.state = state; self.uptime24h = uptime24h; self.openAlert = openAlert
        self.mutedUntil = mutedUntil; self.muteId = muteId
    }

    public init?(json value: Any?) {
        guard let o = value as? [String: Any] else { return nil }
        let c = EndpointChecks.self
        guard let id = c.string(o["id"]) else { return nil }
        let kind = c.string(o["kind"]).map { $0.lowercased() } ?? "http"
        var viaDevice: String?
        if let via = o["via"] as? [String: Any], via["kind"] as? String == "device" { viaDevice = c.string(via["id"]) }
        var http: EndpointHTTPOptions?
        if let h = o["http"] as? [String: Any] {
            let expect: String
            if let n = c.int(h["expectStatus"]) { expect = String(n) } else { expect = c.string(h["expectStatus"]) ?? "2xx" }
            http = EndpointHTTPOptions(method: (c.string(h["method"]) ?? "GET").uppercased() == "HEAD" ? "HEAD" : "GET",
                                       expectStatus: expect, contains: c.string(h["contains"]),
                                       followRedirects: h["followRedirects"] as? Bool ?? true)
        } else if kind == "http" {
            http = EndpointHTTPOptions()
        }
        var alert: OpenAlert?
        if let a = o["openAlert"] as? [String: Any], let alertId = c.string(a["id"]) {
            alert = OpenAlert(id: alertId, rule: c.string(a["rule"]) ?? "",
                              severity: c.string(a["severity"]) == "critical" ? "critical" : "warning")
        }
        let enabled = o["enabled"] as? Bool ?? true
        var state = c.string(o["state"]) ?? "unknown"
        if !["up", "down", "unknown", "paused"].contains(state) { state = "unknown" }
        if !enabled { state = "paused" }
        self.init(id: id, name: c.string(o["name"]) ?? "", kind: kind, target: o["target"] as? String ?? "",
                  viaDeviceId: viaDevice, intervalSeconds: c.int(o["intervalSeconds"]) ?? 300,
                  timeoutMs: c.int(o["timeoutMs"]) ?? 10_000, enabled: enabled, http: http,
                  tlsWarnDays: c.int(o["tlsWarnDays"]) ?? 14, createdAt: c.date(o["createdAt"]),
                  updatedAt: c.date(o["updatedAt"]), last: EndpointResult(json: o["last"]), state: state,
                  uptime24h: c.number(o["uptime24h"]).map { min(max($0, 0), 1) }, openAlert: alert,
                  mutedUntil: c.date(o["mutedUntil"]), muteId: c.string(o["muteId"]))
    }

    public var isDown: Bool { state == "down" }
    /// Muted now ("Sessizde").
    public func isMuted(now: Date) -> Bool { (mutedUntil ?? .distantPast) > now }
    /// The TLS certificate's expiry the last result reported (kind tls and https URLs).
    public var tlsExpiresAt: Date? { last?.tlsExpiresAt }
    public var shownName: String { name.isEmpty ? target : name }
}

/// The editor's fields ("Ekle" / "Düzenle"); `body` is what POST, PATCH and "Dene" send.
public struct EndpointDraft: Equatable, Sendable {
    public var name: String
    public var kind: String
    public var target: String
    /// nil: "Ağ geçidinden".
    public var viaDeviceId: String?
    public var intervalSeconds: Int
    public var timeoutMs: Int
    public var enabled: Bool
    public var method: String
    /// "2xx", "2xx-3xx" or a status code typed by the person.
    public var expectStatus: String
    public var contains: String
    public var followRedirects: Bool
    public var tlsWarnDays: Int

    public init(name: String = "", kind: String = "http", target: String = "", viaDeviceId: String? = nil,
                intervalSeconds: Int = 300, timeoutMs: Int = 10_000, enabled: Bool = true, method: String = "GET",
                expectStatus: String = "2xx", contains: String = "", followRedirects: Bool = true, tlsWarnDays: Int = 14) {
        self.name = name; self.kind = kind; self.target = target; self.viaDeviceId = viaDeviceId
        self.intervalSeconds = intervalSeconds; self.timeoutMs = timeoutMs; self.enabled = enabled; self.method = method
        self.expectStatus = expectStatus; self.contains = contains; self.followRedirects = followRedirects
        self.tlsWarnDays = tlsWarnDays
    }

    public init(check: EndpointCheck) {
        let h = check.http ?? EndpointHTTPOptions()
        self.init(name: check.name, kind: check.kind, target: check.target, viaDeviceId: check.viaDeviceId,
                  intervalSeconds: check.intervalSeconds, timeoutMs: check.timeoutMs, enabled: check.enabled,
                  method: h.method, expectStatus: h.expectStatus, contains: h.contains ?? "",
                  followRedirects: h.followRedirects, tlsWarnDays: check.tlsWarnDays)
    }

    /// The first field the server would refuse (name, target, expectStatus, contains…); nil: fine.
    public var invalidField: String? {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty || trimmedName.count > 100 { return "name" }
        if !EndpointChecks.kinds.contains(kind) { return "kind" }
        if !EndpointChecks.validTarget(kind: kind, target) { return "target" }
        if !EndpointChecks.intervals.contains(intervalSeconds) { return "intervalSeconds" }
        if !EndpointChecks.timeoutRange.contains(timeoutMs) { return "timeoutMs" }
        if kind == "http" {
            if EndpointChecks.expectStatusValue(expectStatus) == nil { return "expectStatus" }
            if contains.count > EndpointChecks.maxContains { return "contains" }
            // The server reads the body only for GET.
            if method == "HEAD" && !contains.isEmpty { return "contains" }
        }
        if !EndpointChecks.tlsWarnRange.contains(tlsWarnDays) { return "tlsWarnDays" }
        return nil
    }

    /// The check without id and timestamps, as POST /api/endpoint-checks, PATCH and POST …/test take it.
    public var body: [String: Any] {
        var body: [String: Any] = [
            "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
            "kind": kind,
            "target": target.trimmingCharacters(in: .whitespacesAndNewlines),
            "via": EndpointChecks.viaBody(viaDeviceId),
            "intervalSeconds": intervalSeconds,
            "timeoutMs": min(max(timeoutMs, EndpointChecks.timeoutRange.lowerBound), EndpointChecks.timeoutRange.upperBound),
            "enabled": enabled,
            "tlsWarnDays": min(max(tlsWarnDays, EndpointChecks.tlsWarnRange.lowerBound), EndpointChecks.tlsWarnRange.upperBound),
        ]
        if kind == "http" {
            var http: [String: Any] = [
                "method": method == "HEAD" ? "HEAD" : "GET",
                "expectStatus": EndpointChecks.expectStatusValue(expectStatus) ?? "2xx",
                "followRedirects": followRedirects,
            ]
            let text = String(contains.prefix(EndpointChecks.maxContains))
            if !text.isEmpty { http["contains"] = text }
            body["http"] = http
        }
        return body
    }
}

/// Texts, order, paths and parsing helpers of the endpoint checks.
public enum EndpointChecks {
    public static let kinds = ["http", "tcp", "tls"]
    public static let intervals = [60, 300, 900, 3600]
    public static let timeoutRange = 1000...30_000
    public static let tlsWarnRange = 1...90
    public static let maxContains = 200
    public static let maxChecks = 50
    /// The results the details show (hours back; the server keeps 7 days).
    public static let resultHours = 24
    public static let rules = ["endpoint_down", "endpoint_slow", "tls_expiry"]

    public static func isEndpointRule(_ rule: String) -> Bool { rules.contains(rule) }

    /// Who may change checks: owner and admin (an unknown role is left to the server, which answers 403).
    public static func canEdit(role: String?) -> Bool {
        guard let role, !role.isEmpty else { return true }
        return role == "owner" || role == "admin"
    }

    // MARK: texts

    public static func kindText(_ kind: String) -> String { kind.uppercased() }

    public static func stateText(_ state: String) -> String {
        switch state {
        case "up": return L.t("Çalışıyor")
        case "down": return L.t("Erişilemiyor")
        case "paused": return L.t("Duraklatıldı")
        default: return L.t("Bilinmiyor")
        }
    }

    /// "1 dk", "5 dk", "15 dk", "1 saat".
    public static func intervalText(_ seconds: Int) -> String {
        seconds % 3600 == 0 ? L.f("{0} saat", seconds / 3600) : L.f("{0} dk", max(seconds / 60, 1))
    }

    /// "120 ms"; "–" without a latency.
    public static func latencyText(_ ms: Double?) -> String {
        guard let ms, ms.isFinite else { return "–" }
        return L.f("{0} ms", Int(min(ms, 1e9).rounded()))
    }

    /// "%99,5" (one decimal under 100 %); "–" with no result in the last day.
    public static func uptimeText(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "–" }
        let f = NumberFormatter()
        f.numberStyle = .percent
        f.minimumFractionDigits = 0
        f.maximumFractionDigits = value >= 1 ? 0 : 1
        f.locale = L.locale
        return f.string(from: NSNumber(value: min(max(value, 0), 1))) ?? String(format: "%.1f%%", value * 100)
    }

    /// Days until the certificate expires, rounded up as the server's alarm counts them (0 or less: expired).
    public static func tlsDaysLeft(_ expiresAt: Date?, now: Date) -> Int? {
        guard let expiresAt else { return nil }
        let days = (expiresAt.timeIntervalSince(now) / 86_400).rounded(.up)
        guard days.isFinite, abs(days) < 1e7 else { return nil }
        return Int(days)
    }

    /// "TLS: 42 gün kaldı" / "TLS süresi doldu"; nil when not known.
    public static func tlsText(_ expiresAt: Date?, now: Date) -> String? {
        guard let days = tlsDaysLeft(expiresAt, now: now) else { return nil }
        return days <= 0 ? L.t("TLS süresi doldu") : L.f("TLS: {0} gün kaldı", days)
    }

    /// "Ağ geçidinden" or "venture üzerinden" (the device's id when its name is not known).
    public static func viaText(_ deviceId: String?, deviceName: String?) -> String {
        guard let deviceId else { return L.t("Ağ geçidinden") }
        let name = (deviceName?.isEmpty == false ? deviceName : nil) ?? deviceId
        return L.f("{0} üzerinden", name)
    }

    /// A result's error code in words (an unknown code is shown as it came).
    public static func resultErrorText(_ error: String) -> String {
        switch error {
        case "timeout": return L.t("Zaman aşımı")
        case "dns", "dns_failed": return L.t("Ad çözülemedi (DNS)")
        case "refused", "connection_refused": return L.t("Bağlantı reddedildi")
        case "connection_reset": return L.t("Bağlantı koptu")
        case "unreachable": return L.t("Ağa ulaşılamıyor")
        case "tls_untrusted": return L.t("Sertifika güvenilir değil")
        case "tls_expired": return L.t("Sertifikanın süresi dolmuş")
        case "tls_name_mismatch": return L.t("Sertifika bu ada ait değil")
        case "too_many_redirects", "redirect_not_allowed": return L.t("Yönlendirme izlenemedi")
        case "invalid_target": return L.t("Hedef geçersiz")
        case "device_not_found": return L.t("Cihaz bulunamadı.")
        case "tls_failed", "tls_error": return L.t("TLS el sıkışması başarısız")
        case "status", "unexpected_status": return L.t("Beklenmeyen HTTP durumu")
        case "contains", "content_mismatch": return L.t("Beklenen metin sayfada yok")
        case "target_not_public": return L.t("Hedef herkese açık değil; ağ geçidinden denenemez.")
        case "agent_update_required": return L.t("Cihazın ajanı uç nokta denetimini desteklemiyor; önce güncelle.")
        case "agent_offline", "device_offline": return L.t("Cihaz çevrimdışı")
        default: return error
        }
    }

    /// One line of a result: "200 · 120 ms" / "Zaman aşımı".
    public static func resultText(_ r: EndpointResult) -> String {
        var parts: [String] = []
        if let status = r.status { parts.append(String(status)) }
        if r.latencyMs != nil { parts.append(latencyText(r.latencyMs)) }
        if let error = r.error { parts.append(resultErrorText(error)) }
        if parts.isEmpty { parts.append(r.ok ? L.t("Çalışıyor") : L.t("Erişilemiyor")) }
        return parts.joined(separator: " · ")
    }

    /// The field a refused form names, in words.
    public static func fieldText(_ field: String) -> String {
        switch field {
        case "name": return L.t("Ad")
        case "kind": return L.t("Tür")
        case "target": return L.t("Hedef")
        case "via": return L.t("Nereden")
        case "intervalSeconds": return L.t("Sıklık")
        case "timeoutMs": return L.t("Zaman aşımı (ms)")
        case "expectStatus", "http.expectStatus": return L.t("Beklenen durum")
        case "contains", "http.contains": return L.t("İçermesi gereken metin")
        case "tlsWarnDays": return L.t("TLS uyarısı (gün önce)")
        default: return field
        }
    }

    /// A refused create, change, run or test in words.
    public static func errorText(code: String, field: String?, fallback: String) -> String {
        switch code {
        case "invalid_check": return L.f("Geçersiz alan: {0}", fieldText(field ?? ""))
        case "limit_reached": return L.f("En çok {0} uç nokta eklenebilir.", maxChecks)
        case "target_not_public": return resultErrorText(code)
        case "agent_update_required": return resultErrorText(code)
        case "check_not_found", "not_found": return L.t("Uç nokta bulunamadı (silinmiş olabilir).")
        default: return fallback
        }
    }

    /// The placeholder of the target field.
    public static func targetHint(_ kind: String) -> String {
        switch kind {
        case "tcp": return "db.example.com:5432"
        case "tls": return "example.com:443"
        default: return "https://example.com/health"
        }
    }

    // MARK: alarms (Alarmlar)

    /// "Uç nokta erişilemiyor: api", "Uç nokta yavaş: api (3400 ms)", "TLS sertifikası 5 gün içinde bitiyor: api";
    /// nil for a rule that is not an endpoint rule. `value`: the latency (ms) or the days left.
    public static func alertText(rule: String, name: String, value: Double?) -> String? {
        switch rule {
        case "endpoint_down": return L.f("Uç nokta erişilemiyor: {0}", name)
        case "endpoint_slow":
            let ms = value.flatMap { $0.isFinite && abs($0) < 1e9 ? String(Int($0.rounded())) : nil } ?? "?"
            return L.f("Uç nokta yavaş: {0} ({1} ms)", name, ms)
        case "tls_expiry":
            guard let days = value, days.isFinite else { return L.f("TLS sertifikası {0} gün içinde bitiyor: {1}", "?", name) }
            if days <= 0 { return L.f("TLS sertifikasının süresi doldu: {0}", name) }
            return L.f("TLS sertifikası {0} gün içinde bitiyor: {1}", Int(min(days, 100_000).rounded(.down)), name)
        default: return nil
        }
    }

    /// The endpoint rules' names in the alarm settings.
    public static func ruleName(_ rule: String) -> String? {
        switch rule {
        case "endpoint_down": return L.t("Erişilemeyen uç nokta")
        case "endpoint_slow": return L.t("Yavaş uç nokta")
        case "tls_expiry": return L.t("TLS sertifikasının bitişi")
        default: return nil
        }
    }

    // MARK: order

    /// Down first, then by name (case-insensitive), then by id.
    public static func order(_ checks: [EndpointCheck]) -> [EndpointCheck] {
        checks.sorted { a, b in
            if a.isDown != b.isDown { return a.isDown }
            let byName = a.shownName.localizedCaseInsensitiveCompare(b.shownName)
            if byName != .orderedSame { return byName == .orderedAscending }
            return a.id < b.id
        }
    }

    // MARK: parsing

    /// GET /api/endpoint-checks → {checks: [...]}, in the list's order.
    public static func parseList(_ value: Any?) -> [EndpointCheck] {
        let list = (value as? [String: Any])?["checks"] as? [Any] ?? []
        return order(list.compactMap { EndpointCheck(json: $0) })
    }

    /// GET …/results → {results: [...]}, newest first.
    public static func parseResults(_ value: Any?) -> [EndpointResult] {
        let list = (value as? [String: Any])?["results"] as? [Any] ?? []
        let results = list.enumerated().compactMap { i, item in EndpointResult(json: item, index: i) }
        return results.sorted { ($0.at ?? .distantPast) > ($1.at ?? .distantPast) }
            .enumerated().map { (i, r) -> EndpointResult in
                var copy = r
                copy.index = i
                return copy
            }
    }

    /// The answer of a mute: {id, endpointCheckId, until}.
    public static func parseMute(_ value: Any?) -> EndpointMute {
        guard let o = value as? [String: Any] else { return EndpointMute() }
        return EndpointMute(id: string(o["id"]), until: date(o["until"]))
    }

    /// POST / PATCH → {check}.
    public static func parseCheck(_ value: Any?) -> EndpointCheck? {
        EndpointCheck(json: (value as? [String: Any])?["check"])
    }

    /// POST …/run and …/test → {result}.
    public static func parseResult(_ value: Any?) -> EndpointResult? {
        EndpointResult(json: (value as? [String: Any])?["result"])
    }

    // MARK: requests

    public static let listPath = "/api/endpoint-checks"
    public static let testPath = "/api/endpoint-checks/test"

    /// A check id as the paths take it (letters, digits, - and _); nil otherwise.
    public static func cleanId(_ id: String) -> String? {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        guard !id.isEmpty, id.count <= 64, id.unicodeScalars.allSatisfy({ allowed.contains($0) }) else { return nil }
        return id
    }

    public static func checkPath(_ id: String) -> String? { cleanId(id).map { listPath + "/" + $0 } }
    public static func runPath(_ id: String) -> String? { checkPath(id).map { $0 + "/run" } }

    /// GET …/results?hours=N (1…168).
    public static func resultsPath(_ id: String, hours: Int = resultHours) -> String? {
        checkPath(id).map { $0 + "/results?hours=\(min(max(hours, 1), 168))" }
    }

    /// "Duraklat" / "Sürdür": PATCH {enabled}.
    public static func enabledBody(_ enabled: Bool) -> [String: Any] { ["enabled": enabled] }

    public static func viaBody(_ deviceId: String?) -> [String: Any] {
        guard let deviceId, !deviceId.isEmpty else { return ["kind": "gateway"] }
        return ["kind": "device", "id": deviceId]
    }

    /// "2xx", "2xx-3xx" or a status code 100…599 (as a number); nil otherwise.
    public static func expectStatusValue(_ text: String) -> Any? {
        let t = text.trimmingCharacters(in: .whitespaces).lowercased()
        if t == "2xx" || t == "2xx-3xx" { return t }
        if let n = Int(t), (100...599).contains(n) { return n }
        return nil
    }

    /// http: an http(s) URL with a host; tcp: host:port; tls: host or host:port.
    public static func validTarget(kind: String, _ target: String) -> Bool {
        let t = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, t.count <= 2048, !t.contains(where: { $0.isWhitespace }) else { return false }
        switch kind {
        case "http":
            guard let url = URL(string: t), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
                  let host = url.host, !host.isEmpty else { return false }
            return true
        case "tcp":
            return hostPort(t, portRequired: true)
        case "tls":
            return hostPort(t, portRequired: false)
        default:
            return false
        }
    }

    /// "host:port", "[::1]:443" or (when the port may be left out) "host".
    static func hostPort(_ text: String, portRequired: Bool) -> Bool {
        if text.contains("/") || text.contains("@") { return false }
        var host = text
        var port: String?
        if text.hasPrefix("[") {
            guard let close = text.firstIndex(of: "]") else { return false }
            host = String(text[text.index(after: text.startIndex)..<close])
            let rest = text[text.index(after: close)...]
            if !rest.isEmpty {
                guard rest.hasPrefix(":") else { return false }
                port = String(rest.dropFirst())
            }
        } else if let colon = text.lastIndex(of: ":") {
            host = String(text[..<colon])
            port = String(text[text.index(after: colon)...])
            if host.contains(":") { return false }
        }
        if host.isEmpty { return false }
        guard let port else { return !portRequired }
        guard let n = Int(port), (1...65_535).contains(n) else { return false }
        return true
    }

    static func string(_ value: Any?) -> String? { ServerAlertContexts.string(value) }
    static func number(_ value: Any?) -> Double? { ServerAlertContexts.number(value) }
    static func date(_ value: Any?) -> Date? { ServerAlertContexts.date(value) }
    /// A whole number within ±1e9 (never traps on an odd value).
    static func int(_ value: Any?) -> Int? {
        guard let n = number(value), abs(n) < 1e9 else { return nil }
        return Int(n.rounded())
    }
}

extension GatewayClient {
    private static func badId() -> GatewayError {
        GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
    }

    public func endpointChecks(token: String) async throws -> [EndpointCheck] {
        let json = try await sendJSON("GET", EndpointChecks.listPath, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return EndpointChecks.parseList(json)
    }

    public func endpointResults(token: String, id: String, hours: Int = EndpointChecks.resultHours) async throws -> [EndpointResult] {
        guard let path = EndpointChecks.resultsPath(id, hours: hours) else { throw Self.badId() }
        return EndpointChecks.parseResults(try await sendJSON("GET", path, token: token, body: nil))
    }

    /// Admin: a body of `EndpointDraft.body`.
    public func createEndpointCheck(token: String, body: [String: Any]) async throws -> EndpointCheck? {
        EndpointChecks.parseCheck(try await sendJSON("POST", EndpointChecks.listPath, token: token, body: body))
    }

    /// Admin: the fields that change (`EndpointDraft.body` or `EndpointChecks.enabledBody`).
    public func updateEndpointCheck(token: String, id: String, body: [String: Any]) async throws -> EndpointCheck? {
        guard let path = EndpointChecks.checkPath(id) else { throw Self.badId() }
        return EndpointChecks.parseCheck(try await sendJSON("PATCH", path, token: token, body: body))
    }

    /// Admin: "Sessize al" for one check (POST /api/alert-settings/mutes with endpointCheckId).
    /// The check keeps running and its alerts open; no push or e-mail until the mute ends.
    public func muteEndpointCheck(token: String, id: String, minutes: Int) async throws -> EndpointMute {
        guard EndpointChecks.checkPath(id) != nil else { throw Self.badId() }
        let json = try await sendJSON("POST", "/api/alert-settings/mutes", token: token,
                                      body: ServerAlerts.endpointMuteBody(checkId: id, minutes: minutes))
        return EndpointChecks.parseMute(json)
    }

    public func deleteEndpointCheck(token: String, id: String) async throws {
        guard let path = EndpointChecks.checkPath(id) else { throw Self.badId() }
        _ = try await sendJSON("DELETE", path, token: token, body: nil)
    }

    /// "Şimdi dene": runs now and stores the result.
    public func runEndpointCheck(token: String, id: String) async throws -> EndpointResult? {
        guard let path = EndpointChecks.runPath(id) else { throw Self.badId() }
        return EndpointChecks.parseResult(try await sendJSON("POST", path, token: token, body: [:]))
    }

    /// "Dene" in the editor: the unsaved check once; nothing is stored.
    public func testEndpointCheck(token: String, body: [String: Any]) async throws -> EndpointResult? {
        EndpointChecks.parseResult(try await sendJSON("POST", EndpointChecks.testPath, token: token, body: body))
    }
}
