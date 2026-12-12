import Foundation

// "Ağ ve güvenlik" of an agent device or a shared SSH server (İzleme → a card →
// Ağ ve güvenlik), on the Mac and the iPhone. Read-only: the listening ports,
// the firewall and a short security summary. Server routes (gateway):
//   GET /api/devices/{id}/network       → { ports: <listening_ports> | {error}, firewall: <firewall_status> | {error} }
//   GET /api/devices/{id}/security      → { checks: [{ id, status, title, detail }], generatedAt }
//   GET /api/ssh-targets/{target_id}/…  (the same answers; read-only shares may read)
// listening_ports: { ports: [{ proto, address, port, exposed, pid, process, user }], partial, note? }
// firewall_status: { active, product, summary, profiles?: [{ name, enabled, defaultInbound? }], rules?, error? }
// A part that could not be read arrives as { error } in its place; the other part still shows.

/// One listening socket. Unknown values stay nil.
public struct ListeningPort: Equatable, Identifiable, Sendable {
    /// "tcp" or "udp".
    public let proto: String
    public let address: String
    public let port: Int
    /// Reachable from other machines (not loopback).
    public let exposed: Bool
    public let pid: Int?
    public let process: String?
    public let user: String?

    public var id: String { proto + "|" + address + "|" + String(port) + "|" + (pid.map(String.init) ?? "") }

    public init(proto: String, address: String, port: Int, exposed: Bool, pid: Int? = nil,
                process: String? = nil, user: String? = nil) {
        self.proto = proto; self.address = address; self.port = port; self.exposed = exposed
        self.pid = pid; self.process = process; self.user = user
    }
}

/// What listening_ports answered.
public struct ListeningPorts: Equatable, Sendable {
    public let ports: [ListeningPort]
    /// Some processes could not be read (the agent is not root).
    public let partial: Bool
    public let note: String?

    public init(ports: [ListeningPort], partial: Bool = false, note: String? = nil) {
        self.ports = ports; self.partial = partial; self.note = note
    }

    public var exposedCount: Int { ports.filter(\.exposed).count }
}

/// One firewall profile (Windows: Domain / Private / Public).
public struct FirewallProfile: Equatable, Identifiable, Sendable {
    public let name: String
    public let enabled: Bool
    /// "allow" or "block"; nil when not known.
    public let defaultInbound: String?

    public var id: String { name }

    public init(name: String, enabled: Bool, defaultInbound: String? = nil) {
        self.name = name; self.enabled = enabled; self.defaultInbound = defaultInbound
    }
}

/// What firewall_status answered.
public struct FirewallStatus: Equatable, Sendable {
    /// nil: could not be told.
    public let active: Bool?
    /// ufw, firewalld, nftables, iptables, windows, macos-alf, pf; nil when none was found.
    public let product: String?
    /// The machine's short summary (English).
    public let summary: String
    public let profiles: [FirewallProfile]
    public let rules: Int?
    /// Why it could not be read fully ("needs root").
    public let error: String?

    public init(active: Bool?, product: String? = nil, summary: String = "", profiles: [FirewallProfile] = [],
                rules: Int? = nil, error: String? = nil) {
        self.active = active; self.product = product; self.summary = summary; self.profiles = profiles
        self.rules = rules; self.error = error
    }
}

/// What GET …/network answered: each part, or why it could not be read.
public struct DeviceNetwork: Equatable, Sendable {
    public let ports: ListeningPorts?
    public let portsError: String?
    public let firewall: FirewallStatus?
    public let firewallError: String?

    public init(ports: ListeningPorts?, portsError: String? = nil, firewall: FirewallStatus?, firewallError: String? = nil) {
        self.ports = ports; self.portsError = portsError; self.firewall = firewall; self.firewallError = firewallError
    }
}

public enum SecurityStatus: String, Equatable, Sendable {
    case ok, warn, critical, unknown
}

/// One line of the security summary.
public struct SecurityCheck: Equatable, Identifiable, Sendable {
    public let id: String
    public let status: SecurityStatus
    /// The server's (English) title, used when the id has no title of its own here.
    public let title: String
    public let detail: String

    public init(id: String, status: SecurityStatus, title: String = "", detail: String = "") {
        self.id = id; self.status = status; self.title = title; self.detail = detail
    }
}

/// What GET …/security answered.
public struct SecuritySummary: Equatable, Sendable {
    public let checks: [SecurityCheck]
    public let generatedAt: Date?

    public init(checks: [SecurityCheck], generatedAt: Date? = nil) {
        self.checks = checks; self.generatedAt = generatedAt
    }
}

public enum DeviceNetworkSecurity {
    /// The ports list shows at most this many rows (the agent sends up to 2000).
    public static let maxRows = 2000

    // MARK: parsing (tolerant: a field missing or of another type is empty or nil)

    private static func text(_ value: Any?) -> String? { DeviceProcesses.text(value) }

    private static func int(_ value: Any?, max: Double = 1e12) -> Int? {
        guard let d = DeviceProcesses.number(value), d >= 0, d <= max else { return nil }
        return Int(d)
    }

    private static func bool(_ value: Any?) -> Bool? {
        if value is NSNull { return nil }
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber {
            // A JSON true/false or 0/1.
            return n.intValue != 0
        }
        return nil
    }

    /// The answer's body: a `data` wrapper is looked through.
    private static func body(_ json: Any?) -> [String: Any] {
        let o = json as? [String: Any] ?? [:]
        if o["ports"] == nil, o["firewall"] == nil, o["checks"] == nil, let data = o["data"] as? [String: Any] {
            return data
        }
        return o
    }

    /// The error of a part that could not be read: `{ error }` (or a bare string) in its place.
    private static func partError(_ value: Any?, keeps keys: [String]) -> String? {
        if let s = text(value) { return errorText(code: s) }
        guard let o = value as? [String: Any] else { return value == nil || value is NSNull ? missingText : nil }
        if keys.contains(where: { o[$0] != nil }) { return nil }
        if let e = text(o["error"]) ?? text(o["message"]) { return errorText(code: e) }
        return nil
    }

    public static func port(_ value: Any?) -> ListeningPort? {
        guard let o = value as? [String: Any], let port = int(o["port"], max: 65535) else { return nil }
        let proto = (text(o["proto"]) ?? "tcp").lowercased()
        let address = text(o["address"]) ?? ""
        let exposed = bool(o["exposed"]) ?? !isLoopback(address)
        return ListeningPort(proto: proto, address: address, port: port, exposed: exposed,
                             pid: int(o["pid"], max: 4_294_967_295), process: text(o["process"]), user: text(o["user"]))
    }

    public static func parsePorts(_ value: Any?) -> ListeningPorts {
        let o = value as? [String: Any] ?? [:]
        let items = (o["ports"] as? [Any] ?? []).prefix(maxRows).compactMap { port($0) }
        return ListeningPorts(ports: sortedPorts(items), partial: bool(o["partial"]) ?? false, note: text(o["note"]))
    }

    public static func parseFirewall(_ value: Any?) -> FirewallStatus {
        let o = value as? [String: Any] ?? [:]
        let profiles: [FirewallProfile] = (o["profiles"] as? [Any] ?? []).compactMap { item in
            guard let p = item as? [String: Any], let name = text(p["name"]) else { return nil }
            let inbound = text(p["defaultInbound"])?.lowercased()
            return FirewallProfile(name: name, enabled: bool(p["enabled"]) ?? false,
                                   defaultInbound: ["allow", "block"].contains(inbound ?? "") ? inbound : nil)
        }
        return FirewallStatus(active: bool(o["active"]), product: text(o["product"])?.lowercased(),
                              summary: text(o["summary"]) ?? "", profiles: profiles, rules: int(o["rules"]),
                              error: text(o["error"]))
    }

    /// The whole answer of GET …/network.
    public static func parseNetwork(_ json: Any?) -> DeviceNetwork {
        let o = body(json)
        let portsError = partError(o["ports"], keeps: ["ports", "partial"])
        let firewallError = partError(o["firewall"], keeps: ["active", "summary", "product", "profiles"])
        return DeviceNetwork(ports: portsError == nil ? parsePorts(o["ports"]) : nil, portsError: portsError,
                             firewall: firewallError == nil ? parseFirewall(o["firewall"]) : nil,
                             firewallError: firewallError)
    }

    public static func check(_ value: Any?) -> SecurityCheck? {
        guard let o = value as? [String: Any], let id = text(o["id"]) else { return nil }
        let status = SecurityStatus(rawValue: (text(o["status"]) ?? "").lowercased()) ?? .unknown
        return SecurityCheck(id: id, status: status, title: text(o["title"]) ?? "",
                             detail: String((text(o["detail"]) ?? "").prefix(300)))
    }

    /// The whole answer of GET …/security, the most serious first (the server's order otherwise).
    public static func parseSecurity(_ json: Any?) -> SecuritySummary {
        let o = body(json)
        let checks = (o["checks"] as? [Any] ?? []).compactMap { check($0) }
        let generated = (o["generatedAt"] as? String).flatMap { GatewayDates.parse($0) }
        return SecuritySummary(checks: sortedChecks(checks), generatedAt: generated)
    }

    // MARK: order and filter

    static func rank(_ s: SecurityStatus) -> Int {
        switch s {
        case .critical: return 0
        case .warn: return 1
        case .unknown: return 2
        case .ok: return 3
        }
    }

    /// Critical, warnings, unknown, then the good ones; the server's order inside each.
    public static func sortedChecks(_ checks: [SecurityCheck]) -> [SecurityCheck] {
        checks.enumerated().sorted { a, b in
            let x = rank(a.element.status), y = rank(b.element.status)
            return x != y ? x < y : a.offset < b.offset
        }.map(\.element)
    }

    /// By port, then tcp before udp, then the address.
    public static func sortedPorts(_ ports: [ListeningPort]) -> [ListeningPort] {
        ports.sorted { a, b in
            if a.port != b.port { return a.port < b.port }
            if a.proto != b.proto { return a.proto < b.proto }
            return a.address < b.address
        }
    }

    /// The rows shown: all, or only those reachable from outside.
    public static func visiblePorts(_ ports: [ListeningPort], exposedOnly: Bool) -> [ListeningPort] {
        exposedOnly ? ports.filter(\.exposed) : ports
    }

    /// 127.0.0.0/8, ::1 and their IPv4-mapped form.
    public static func isLoopback(_ address: String) -> Bool {
        let a = address.lowercased()
        return a.hasPrefix("127.") || a == "::1" || a == "localhost" || a.hasPrefix("::ffff:127.")
    }

    // MARK: texts

    /// "Ağ ve güvenlik — <device>".
    public static func title(device: String) -> String { L.t("Ağ ve güvenlik") + " — " + device }

    /// The check's title in the person's language; the server's title for an id this app does not know.
    public static func checkTitle(_ c: SecurityCheck) -> String {
        switch c.id {
        case "reboot_required": return L.t("Bekleyen yeniden başlatma")
        case "updates_pending": return L.t("Bekleyen güncellemeler")
        case "failed_logins_24h": return L.t("Başarısız girişler (24 saat)")
        case "ssh_root_login": return L.t("SSH ile root girişi")
        case "ssh_password_auth": return L.t("SSH parola ile giriş")
        case "local_admins": return L.t("Yerel yöneticiler")
        case "firewall": return L.t("Güvenlik duvarı")
        case "exposed_ports": return L.t("Dışa açık portlar")
        case "tls_certificates": return L.t("TLS sertifikaları")
        default: return c.title.isEmpty ? c.id : c.title
        }
    }

    public static func statusText(_ s: SecurityStatus) -> String {
        switch s {
        case .ok: return L.t("İyi")
        case .warn: return L.t("Uyarı")
        case .critical: return L.t("Kritik")
        case .unknown: return L.t("Bilinmiyor")
        }
    }

    /// ok green, warn orange, critical red, unknown grey.
    public static func statusTone(_ s: SecurityStatus) -> DeviceContainerTone {
        switch s {
        case .ok: return .good
        case .warn: return .warning
        case .critical: return .bad
        case .unknown: return .neutral
        }
    }

    /// "1 kritik · 2 uyarı"; nil when nothing needs a look.
    public static func summaryText(_ s: SecuritySummary) -> String? {
        let critical = s.checks.filter { $0.status == .critical }.count
        let warn = s.checks.filter { $0.status == .warn }.count
        var parts: [String] = []
        if critical > 0 { parts.append(L.f("{0} kritik", critical)) }
        if warn > 0 { parts.append(L.f("{0} uyarı", warn)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// "Etkin", "Kapalı", "Bilinmiyor".
    public static func firewallStateText(_ f: FirewallStatus) -> String {
        switch f.active {
        case .some(true): return L.t("Etkin")
        case .some(false): return L.t("Kapalı")
        case .none: return L.t("Bilinmiyor")
        }
    }

    /// Active green, off orange, unknown grey.
    public static func firewallTone(_ f: FirewallStatus) -> DeviceContainerTone {
        switch f.active {
        case .some(true): return .good
        case .some(false): return .warning
        case .none: return .neutral
        }
    }

    /// The product's name; nil when none was found.
    public static func productText(_ product: String?) -> String? {
        switch product {
        case nil: return nil
        case "windows": return L.t("Windows Güvenlik Duvarı")
        case "macos-alf": return L.t("macOS uygulama güvenlik duvarı")
        case "pf": return "pf"
        case let p?: return p
        }
    }

    /// "Ürün: ufw · 12 kural".
    public static func firewallDetailText(_ f: FirewallStatus) -> String {
        var parts: [String] = []
        if let p = productText(f.product) { parts.append(L.f("Ürün: {0}", p)) }
        if let n = f.rules { parts.append(L.f("{0} kural", n)) }
        return parts.joined(separator: " · ")
    }

    /// "Etkin · gelen bağlantılar: engelle".
    public static func profileText(_ p: FirewallProfile) -> String {
        var parts = [p.enabled ? L.t("Etkin") : L.t("Kapalı")]
        switch p.defaultInbound {
        case "block": parts.append(L.t("gelen bağlantılar: engelle"))
        case "allow": parts.append(L.t("gelen bağlantılar: izin ver"))
        default: break
        }
        return parts.joined(separator: " · ")
    }

    /// "0.0.0.0:22", "[::]:443".
    public static func endpointText(_ p: ListeningPort) -> String {
        let a = p.address.isEmpty ? "*" : p.address
        return (a.contains(":") ? "[" + a + "]" : a) + ":" + String(p.port)
    }

    /// "sshd (812) · root"; "–" when the process is not known.
    public static func processText(_ p: ListeningPort) -> String {
        var head = p.process ?? ""
        if let pid = p.pid { head = head.isEmpty ? "PID " + String(pid) : head + " (" + String(pid) + ")" }
        if head.isEmpty { head = "–" }
        if let user = p.user { head += " · " + user }
        return head
    }

    /// "24 port · 5 dışa açık".
    public static func countText(_ ports: ListeningPorts) -> String {
        L.f("{0} port", ports.ports.count) + " · " + L.f("{0} dışa açık", ports.exposedCount)
    }

    /// The small note under the ports: the agent's own note, or why some processes are missing.
    public static func partialText(_ ports: ListeningPorts) -> String? {
        if let note = ports.note { return note }
        return ports.partial ? L.t("Bazı süreçler okunamadı; hepsini görmek için ajanı root olarak çalıştır.") : nil
    }

    public static var exposedBadge: String { L.t("dışa açık") }
    public static var exposedOnlyText: String { L.t("Yalnız dışa açık") }
    public static var noPortsText: String { L.t("Dinleyen port yok.") }
    public static var noExposedText: String { L.t("Dışa açık port yok.") }
    public static var noChecksText: String { L.t("Güvenlik özeti boş.") }
    public static var missingText: String { L.t("Sunucu bu bölümü göndermedi.") }
    public static var readonlyNote: String { L.t("Bu ekran yalnız okur; buradan hiçbir şey değiştirilmez.") }

    // MARK: errors

    /// A part's error code (or the machine's own words) in the person's language.
    public static func errorText(code: String) -> String {
        switch code {
        case "agent_update_required":
            return L.t("Cihazın ajanı bu bilgiyi okuyamıyor; önce ajanı güncelle.")
        case "device_offline", "agent_offline": return L.t("Cihaz çevrimdışı.")
        case "connector_offline": return L.t("Bu sunucuya bağlanan bilgisayar çevrimdışı.")
        case "timeout": return L.t("Cihaz zamanında yanıt vermedi.")
        default: return code
        }
    }

    /// A failed request in words. `ssh`: the subject is a shared SSH server
    /// (404: not this person's or not shared; 409: its computer is off).
    public static func error(_ e: Error, ssh: Bool) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        let code = g.serverCode ?? g.code
        if code == "agent_update_required" || g.code == "agent_update_required" {
            return errorText(code: "agent_update_required")
        }
        if g.status == 409 && (ssh || code == "connector_offline") && code != "device_offline" {
            return errorText(code: "connector_offline")
        }
        switch g.status {
        case 409: return errorText(code: "device_offline")
        case 404 where ssh: return L.t("Bu sunucu bulunamadı ya da paylaşılmıyor.")
        case 404 where g.code.isEmpty: return L.t("Bu sunucu ağ ve güvenlik bilgisini henüz desteklemiyor.")
        case 400: return L.t("Geçersiz istek.")
        case 422, 502, 504:
            let words = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !words.isEmpty { return words }
            let said = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return said.isEmpty ? g.message : errorText(code: said)
        default: return g.message
        }
    }

    public static func error(_ e: Error, subject: ServerSubject) -> String { error(e, ssh: subject.isSsh) }
}

extension GatewayClient {
    /// The listening ports and the firewall of a device or shared SSH server (read-only).
    public func network(token: String, subject: ServerSubject) async throws -> DeviceNetwork {
        let base = try Self.subjectBase(subject)
        let json = try await sendJSON("GET", base + "/network", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceNetworkSecurity.parseNetwork(json)
    }

    /// The security summary of a device or shared SSH server (read-only).
    public func security(token: String, subject: ServerSubject) async throws -> SecuritySummary {
        let base = try Self.subjectBase(subject)
        let json = try await sendJSON("GET", base + "/security", token: token, body: nil)
        guard let o = json as? [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        // A 200 that says it failed ({ ok: false, error }).
        if (o["ok"] as? Bool) == false || (o["checks"] == nil && o["data"] == nil && o["error"] != nil) {
            let code = DeviceProcesses.text(o["error"]) ?? ""
            throw GatewayError(.http, 422, code, code.isEmpty ? L.t("İşlem yapılamadı.") : code,
                               serverMessage: DeviceProcesses.text(o["message"]))
        }
        return DeviceNetworkSecurity.parseSecurity(json)
    }
}
