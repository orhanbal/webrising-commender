import Foundation
#if canImport(CryptoKit)
import CryptoKit
#endif

// "Yapay zekâ yetkileri" in the apps (docs/AI_PERMISSIONS.md): trust level with
// an optional time limit, run as user/root, the safety net and the command
// allowlist of one agent device or one shared SSH server. Same texts and rules
// as the web dialog (gateway/ui/src/pages/AiPermissions.tsx), except that the
// apps sign in as a Center and so ask for the password on every widening
// change, adding an allowed command included. The Mac and iPhone screens only
// draw this; the rules, requests and error texts live here and are tested.

/// What the screen edits: an agent device or a shared SSH server.
public enum AiPermissionKind: String, Equatable, Hashable, Sendable {
    case device, ssh
}

/// A saved SSH server shared with remote AI through a person's computer (GET /api/ssh-targets).
public struct SshPermissionTarget: Decodable, Identifiable, Equatable, Sendable {
    public let targetId: String
    public let name: String
    public let centerId: String
    public let centerName: String
    public let online: Bool
    /// "readonly" or "approval".
    public let preset: String
    /// "never" or "sudoers".
    public let sudo: String
    public let trustLevel: String?
    public let trustFullUntil: Date?
    public let runAs: String?
    public let rootCapable: Bool?
    public let safetyNet: Bool?
    public let safetyNetAllowPower: Bool?

    public var id: String { targetId }

    enum CodingKeys: String, CodingKey {
        case name, online, preset, sudo
        case targetId = "target_id"
        case centerId = "center_id"
        case centerName = "center_name"
        case trustLevel = "trust_level"
        case trustFullUntil = "trust_full_until"
        case runAs = "run_as"
        case rootCapable = "root_capable"
        case safetyNet = "safety_net"
        case safetyNetAllowPower = "safety_net_allow_power"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        targetId = try c.decode(String.self, forKey: .targetId)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        centerId = (try? c.decodeIfPresent(String.self, forKey: .centerId)) ?? ""
        centerName = (try? c.decodeIfPresent(String.self, forKey: .centerName)) ?? ""
        online = (try? c.decodeIfPresent(Bool.self, forKey: .online)) ?? false
        preset = (try? c.decodeIfPresent(String.self, forKey: .preset)) ?? "approval"
        sudo = (try? c.decodeIfPresent(String.self, forKey: .sudo)) ?? "never"
        trustLevel = try? c.decodeIfPresent(String.self, forKey: .trustLevel)
        trustFullUntil = try? c.decodeIfPresent(Date.self, forKey: .trustFullUntil)
        runAs = try? c.decodeIfPresent(String.self, forKey: .runAs)
        rootCapable = try? c.decodeIfPresent(Bool.self, forKey: .rootCapable)
        safetyNet = try? c.decodeIfPresent(Bool.self, forKey: .safetyNet)
        safetyNetAllowPower = try? c.decodeIfPresent(Bool.self, forKey: .safetyNetAllowPower)
    }
}

/// One command of the allowlist (GET {base}/command-allowlist).
public struct AllowedCommand: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let pattern: String

    public init(id: String, pattern: String) {
        self.id = id
        self.pattern = pattern
    }
}

/// The device or SSH server as the screen shows it, with its saved permissions.
public struct AiPermissionSubject: Equatable, Sendable {
    public let kind: AiPermissionKind
    /// The device id, or the SSH server's target_id.
    public let id: String
    public let name: String
    /// "strict", "standard" or "full" (missing or unknown: "standard").
    public let trust: String
    public let trustFullUntil: Date?
    /// "user" or "root".
    public let runAs: String
    public let rootCapable: Bool
    public let safetyNet: Bool
    public let allowPower: Bool
    /// The agent itself runs as root (devices).
    public let agentRoot: Bool
    /// SSH: "readonly" or "approval".
    public let preset: String?
    /// SSH: the computer that reaches the server.
    public let centerName: String?
    public let platform: String?

    public init(kind: AiPermissionKind, id: String, name: String, trust: String?, trustFullUntil: Date?, runAs: String?,
                rootCapable: Bool?, safetyNet: Bool?, allowPower: Bool?, agentRoot: Bool? = nil,
                preset: String? = nil, centerName: String? = nil, platform: String? = nil) {
        self.kind = kind
        self.id = id
        self.name = name
        self.trust = AiPermissions.level(trust)
        self.trustFullUntil = trustFullUntil
        self.runAs = runAs == "root" ? "root" : "user"
        self.rootCapable = rootCapable == true
        self.safetyNet = safetyNet != false
        self.allowPower = allowPower == true
        self.agentRoot = agentRoot == true
        self.preset = preset
        self.centerName = centerName
        self.platform = platform
    }

    public init(device d: Device) {
        self.init(kind: .device, id: d.id, name: d.name, trust: d.trustLevel, trustFullUntil: d.trustFullUntil,
                  runAs: d.runAs, rootCapable: d.rootCapable, safetyNet: d.safetyNet, allowPower: d.safetyNetAllowPower,
                  agentRoot: d.agentRoot, platform: d.platform)
    }

    public init(target t: SshPermissionTarget) {
        self.init(kind: .ssh, id: t.targetId, name: t.name, trust: t.trustLevel, trustFullUntil: t.trustFullUntil,
                  runAs: t.runAs, rootCapable: t.rootCapable ?? (t.sudo == "sudoers"), safetyNet: t.safetyNet,
                  allowPower: t.safetyNetAllowPower, preset: t.preset, centerName: t.centerName, platform: "linux")
    }

    public var isSSH: Bool { kind == .ssh }
    /// Runs as root now (the setting, or an agent that is root itself).
    public var isRoot: Bool { runAs == "root" || agentRoot }

    /// "/api/devices/{id}" or "/api/ssh-targets/{target_id}"; nil for an id the server would not accept.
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
}

/// One request of a save: PUT {base}/trust, /run-as or /safety-net.
public struct AiPermissionRequest {
    public let method: String
    public let path: String
    public let body: [String: Any]

    /// The body as sorted JSON (tests and logs).
    public var json: String {
        guard let data = try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }
}

/// What the person chose on the screen, before "Kaydet".
public struct AiPermissionDraft: Equatable, Sendable {
    public var trust: String
    /// The chosen time limit (an index of AiPermissions.durations); nil keeps
    /// the current limit of a subject already on full trust.
    public var duration: Int?
    public var runAs: String
    public var safetyNet: Bool
    public var allowPower: Bool

    public init(_ s: AiPermissionSubject) {
        trust = s.trust
        duration = nil
        runAs = s.runAs
        safetyNet = s.safetyNet
        allowPower = s.allowPower
    }

    /// The time limit button shown as chosen: the chosen one, "1 saat" when full trust is new, nil when kept.
    public func durationIndex(_ s: AiPermissionSubject) -> Int? {
        duration ?? (s.trust == "full" ? nil : 0)
    }

    /// Trust goes to the server: another level, or a new time limit for full trust.
    public func sendsTrust(_ s: AiPermissionSubject) -> Bool {
        trust != s.trust || (trust == "full" && duration != nil)
    }

    public func runAsChanged(_ s: AiPermissionSubject) -> Bool { runAs != s.runAs }

    public func safetyChanged(_ s: AiPermissionSubject) -> Bool {
        safetyNet != s.safetyNet || allowPower != s.allowPower
    }

    public func changed(_ s: AiPermissionSubject) -> Bool {
        sendsTrust(s) || runAsChanged(s) || safetyChanged(s)
    }

    /// Widening needs the password (the server checks it again): any trust
    /// raise or a new full trust limit, root, the safety net off, power commands on.
    public func needsPassword(_ s: AiPermissionSubject) -> Bool {
        (sendsTrust(s) && (trust == "full" || AiPermissions.rank(trust) > AiPermissions.rank(s.trust)))
            || (runAs == "root" && runAsChanged(s))
            || (!safetyNet && s.safetyNet)
            || (allowPower && !s.allowPower)
    }

    /// "Kaydet" works: something changed and a needed password is typed.
    public func canSave(_ s: AiPermissionSubject, password: String, busy: Bool = false) -> Bool {
        !busy && changed(s) && (!needsPassword(s) || !password.isEmpty)
    }

    /// The requests of "Kaydet" in order; the password goes on each of them when the change widens.
    public func requests(_ s: AiPermissionSubject, password: String) -> [AiPermissionRequest] {
        guard let base = s.basePath else { return [] }
        let pw: [String: Any] = needsPassword(s) && !password.isEmpty ? ["currentPassword": password] : [:]
        var out: [AiPermissionRequest] = []
        if sendsTrust(s) {
            var body: [String: Any] = ["level": trust]
            if trust == "full", let i = durationIndex(s), AiPermissions.durations.indices.contains(i),
               let minutes = AiPermissions.durations[i] {
                body["minutes"] = minutes
            }
            out.append(AiPermissionRequest(method: "PUT", path: base + "/trust", body: body.merging(pw) { a, _ in a }))
        }
        if runAsChanged(s) {
            let body: [String: Any] = ["runAs": runAs]
            out.append(AiPermissionRequest(method: "PUT", path: base + "/run-as", body: body.merging(pw) { a, _ in a }))
        }
        if safetyChanged(s) {
            let body: [String: Any] = ["enabled": safetyNet, "allowPower": allowPower]
            out.append(AiPermissionRequest(method: "PUT", path: base + "/safety-net", body: body.merging(pw) { a, _ in a }))
        }
        return out
    }
}

public enum AiPermissions {
    /// What the person on a Linux machine runs once so root can be turned on.
    public static let rootInstallCommand = "curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root"
    /// The longest allowed command the server takes.
    public static let maxPattern = 512
    public static let levels = ["strict", "standard", "full"]
    /// Full trust time limits in minutes (nil = no limit), labelled by durationLabel.
    public static let durations: [Int?] = [60, 240, 1440, 10080, nil]

    public static func level(_ raw: String?) -> String {
        levels.contains(raw ?? "") ? raw! : "standard"
    }

    public static func rank(_ level: String) -> Int { levels.firstIndex(of: level) ?? 1 }

    public static func isSshTargetId(_ id: String) -> Bool {
        id.count == 28 && id.hasPrefix("ssh-") && id.dropFirst(4).allSatisfy { "0123456789abcdef".contains($0) }
    }

    /// The target_id of a saved host shared by this computer: the gateway's
    /// "ssh-" + sha256("<centerId>:<hostId>"), first 24 hex digits.
    public static func sshTargetId(centerId: String, hostId: String) -> String? {
        guard !centerId.isEmpty, !hostId.isEmpty else { return nil }
        #if canImport(CryptoKit)
        let digest = SHA256.hash(data: Data("\(centerId):\(hostId)".utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "ssh-" + String(hex.prefix(24))
        #else
        return nil
        #endif
    }

    /// The target_id of a saved host shared with remote AI (nil: not shared):
    /// the computer that serves it is its connector, "this-computer" being this one.
    public static func sshTargetId(host: CoreHost, myCenterId: String?) -> String? {
        let access = AiAccessRules.of(host)
        guard host.isSsh, access.remote else { return nil }
        let connector = access.connector.trimmingCharacters(in: .whitespaces)
        let center = connector.isEmpty || connector == AiAccess.thisComputer ? (myCenterId ?? "") : connector
        return sshTargetId(centerId: center, hostId: host.id)
    }

    /// A command to add: trimmed, not empty, at most 512 characters.
    public static func cleanPattern(_ raw: String) -> String? {
        let p = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return p.isEmpty || p.count > maxPattern ? nil : p
    }

    /// "Ekle" works: a command and the password (adding always widens).
    public static func canAdd(pattern: String, password: String, busy: Bool = false) -> Bool {
        !busy && cleanPattern(pattern) != nil && !password.isEmpty
    }

    /// What a failed request says on the screen.
    public static func errorText(_ error: Error) -> String {
        guard let e = error as? GatewayError else { return error.localizedDescription }
        if e.kind != .http { return e.message }
        switch e.code {
        case "reauthentication_failed": return L.t("Şifre yanlış ya da gerekli.")
        case "forbidden": return L.t("Bu işlem için yönetici yetkisi gerekir.")
        case "pattern_not_allowed": return L.t("Bu komut eklenemez.")
        case "pattern_exists": return L.t("Bu komut zaten listede.")
        case "allowlist_full": return L.t("Liste dolu.")
        default:
            if let m = e.serverMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty { return m }
            return e.message
        }
    }

    // MARK: texts (the web dialog's)

    public static func title(_ name: String) -> String { L.t("Yapay zekâ yetkileri") + " — " + name }

    public static func intro(_ s: AiPermissionSubject) -> String {
        if s.isSSH {
            return L.t("Yapay zekânın bu SSH sunucusunda ne yapabileceğini seç. Sunucuya bu bilgisayar üzerinden erişilir:")
                + " " + (s.centerName ?? "") + ". " + L.t("Bu ayarları yapay zekâ istemcileri değiştiremez.")
        }
        return L.t("Yapay zekânın bu cihazda ne yapabileceğini seç. Bu ayarları yalnızca yöneticiler değiştirebilir; yapay zekâ istemcileri değiştiremez.")
    }

    public static func trustTitle(_ level: String) -> String {
        switch level {
        case "strict": return L.t("Sıkı")
        case "full": return L.t("Tam")
        default: return L.t("Standart")
        }
    }

    public static func trustText(_ level: String, ssh: Bool) -> String {
        switch level {
        case "strict": return L.t("Her yüksek riskli işlem onay ister; izinli komut listesi kullanılmaz.")
        case "full":
            return ssh ? L.t("Yapay zekâ bu sunucuda komutları, dosya, Docker ve sunucu değişikliklerini onay beklemeden yapar.")
                : L.t("Yapay zekâ komutları, Docker işlemlerini ve zamanlanmış görev değişikliklerini onay beklemeden yapar.")
        default: return L.t("İzinli komutlar onaysız çalışır, diğer yüksek riskli işlemler onay ister.")
        }
    }

    public static func durationLabel(_ index: Int) -> String {
        switch durations.indices.contains(index) ? durations[index] : -1 {
        case 60?: return L.t("1 saat")
        case 240?: return L.t("4 saat")
        case 1440?: return L.t("24 saat")
        case 10080?: return L.t("7 gün")
        case nil: return L.t("Süre sınırı yok")
        default: return ""
        }
    }

    /// The badges line: trust, run as and the safety net (warn: shown in the warning color).
    public static func badges(_ s: AiPermissionSubject) -> [(text: String, warn: Bool)] {
        var out: [(text: String, warn: Bool)] = [
            (L.t("Güven") + ": " + trustTitle(s.trust), s.trust == "full"),
            (s.isRoot ? L.t("Root olarak") : L.t("Kullanıcı olarak"), s.isRoot),
        ]
        if !s.safetyNet { out.append((L.t("Güvenlik ağı kapalı"), true)) }
        return out
    }

    /// "Tam güven bitişi: …" or "Tam güven süresiz açık."; nil when not on full trust.
    public static func fullTrustLine(_ s: AiPermissionSubject, timeZone: TimeZone = .current) -> String? {
        guard s.trust == "full" else { return nil }
        guard let until = s.trustFullUntil else { return L.t("Tam güven süresiz açık.") }
        let f = DateFormatter()
        f.locale = L.locale
        f.timeZone = timeZone
        f.dateStyle = .short
        f.timeStyle = .short
        return L.t("Tam güven bitişi") + ": " + f.string(from: until)
    }

    public static func userText(ssh: Bool) -> String {
        ssh ? L.t("Komutlar ve dosya yazmaları SSH kullanıcısıyla çalışır (önerilen).")
            : L.t("Komutlar, görevler, terminaller ve dosya yazmaları agent servis kullanıcısıyla çalışır (önerilen).")
    }

    public static func rootText(ssh: Bool) -> String {
        ssh ? L.t("Komutlar ve dosya yazmaları sunucuda sudo -n ile root olarak çalışır.")
            : L.t("Komutlar, görevler, terminaller ve dosya yazmaları sudo ile root olarak çalışır. Dosya araçları yine izinli klasörlerle sınırlıdır.")
    }

    /// Why root cannot be chosen yet (title, text).
    public static func rootOff(ssh: Bool) -> (title: String, text: String) {
        ssh ? (L.t("Bu sunucuda sudo kapalı"),
               L.t("Root için önce o bilgisayarda izin verilmeli; buradan tek başına açılamaz. O bilgisayarda: WECOMMANDER → sunucu → Yapay zekâ erişimi → sudo: izinli (sudoers)."))
            : (L.t("Bu cihazda root kapalı"),
               L.t("Root yetkisi önce makinenin kendisinde açılmalı; buradan tek başına açılamaz. Makinedeki kişi şu komutu bir kez çalıştırsın, sonra burada açabilirsin:"))
    }

    public static var readOnlyTitle: String { L.t("Bu sunucu salt okunur paylaşılıyor") }
    public static var readOnlyText: String {
        L.t("O bilgisayarda salt okunur seçildiği için güven seviyesi ne olursa olsun yapay zekâ bu sunucuda komut çalıştıramaz ve değişiklik yapamaz.")
    }
    public static var rootWarningTitle: String { L.t("Root tam yönetici yetkisidir") }
    public static var rootWarningText: String {
        L.t("Yapay zekâ bu makinede her şeyi değiştirebilir. Değişiklik tüm yöneticilere e-postayla bildirilir ve denetim kaydına yazılır.")
    }
    public static var safetyText: String {
        L.t("Root ve tam güvende bile şu komutlar hiç çalışmaz: rm -rf /, disk biçimlendirme ve üzerine yazma (mkfs, wipefs, dd), fork bomb, kapatma/yeniden başlatma ve agent servisini silme.")
    }
    public static var safetyOffTitle: String { L.t("Güvenlik ağını kapatmak geri alınamaz hatalara izin verir") }
    public static var safetyOffText: String { L.t("Değişiklik tüm yöneticilere e-postayla bildirilir ve denetim kaydına yazılır.") }
    public static var noLimitWarning: String { L.t("Süre sınırı olmadan tam güven, siz değiştirene kadar açık kalır.") }
    public static var allowlistText: String {
        L.t("Standart seviyede bu komutlarla başlayan process_exec çağrıları onaysız çalışır. Kabuk karakterleri, yorumlayıcılar, sudo ve silme komutları hiçbir zaman eklenemez.")
    }
    public static func allowlistEmpty(ssh: Bool) -> String {
        ssh ? L.t("Bu sunucuda izinli komut yok.") : L.t("Bu cihazda izinli komut yok.")
    }
    public static var saved: String { L.t("Yapay zekâ yetkileri kaydedildi.") }
    public static func notFound(ssh: Bool) -> String {
        ssh ? L.t("Bu sunucu yapay zekâyla paylaşılmıyor. Önce Yapay zekâ erişimi sayfasında paylaş.") : L.t("Cihaz bulunamadı.")
    }
}

extension GatewayClient {
    /// The saved SSH servers shared with remote AI through this person's computers.
    public func sshTargets(token: String) async throws -> [SshPermissionTarget] {
        try await items("/api/ssh-targets", token: token)
    }

    /// The device or SSH server with its current permissions (nil: gone or not shared).
    public func aiPermissionSubject(token: String, kind: AiPermissionKind, id: String) async throws -> AiPermissionSubject? {
        switch kind {
        case .device: return try await devices(token: token).first { $0.id == id }.map(AiPermissionSubject.init(device:))
        case .ssh: return try await sshTargets(token: token).first { $0.targetId == id }.map(AiPermissionSubject.init(target:))
        }
    }

    /// "Kaydet": sends the draft's requests one after another.
    public func saveAiPermissions(token: String, subject: AiPermissionSubject, draft: AiPermissionDraft, password: String) async throws {
        guard subject.basePath != nil else { throw Self.invalidRequest }
        for r in draft.requests(subject, password: password) {
            _ = try await sendJSON(r.method, r.path, token: token, body: r.body)
        }
    }

    public func commandAllowlist(token: String, subject: AiPermissionSubject) async throws -> [AllowedCommand] {
        guard let base = subject.basePath else { throw Self.invalidRequest }
        return try await items(base + "/command-allowlist", token: token)
    }

    public func addAllowedCommand(token: String, subject: AiPermissionSubject, pattern: String, password: String) async throws {
        guard let base = subject.basePath, let p = AiPermissions.cleanPattern(pattern) else { throw Self.invalidRequest }
        _ = try await sendJSON("POST", base + "/command-allowlist", token: token, body: ["pattern": p, "currentPassword": password])
    }

    public func removeAllowedCommand(token: String, subject: AiPermissionSubject, id: String) async throws {
        guard let base = subject.basePath, let uuid = UUID(uuidString: id) else { throw Self.invalidRequest }
        _ = try await sendJSON("DELETE", base + "/command-allowlist/" + uuid.uuidString.lowercased(), token: token, body: nil)
    }

    static var invalidRequest: GatewayError {
        GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
    }
}
