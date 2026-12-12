import Foundation

// Yeniden başlat / Kapat (gateway/src/machine-power.ts):
//   POST /api/devices/{id}/power      { action, confirmName, delaySeconds } → { ok, operation, data }
//   POST /api/ssh-targets/{id}/power  (the same; read-only servers are refused)
//   GET  …/power                                                          → { operation }
// Admins and owners only; typing the exact name and the click are the
// approval. The fleet items carry canPower and powerOperation.

/// A restart or shutdown the gateway follows: scheduled, went_down, back, failed or timed_out.
public struct PowerOperation: Decodable, Equatable, Sendable {
    public let id: String
    public let action: String
    public let state: String
    public let delaySeconds: Int?
    public let scheduledAt: String?
    public let deadlineAt: String?
    public let backAt: String?
    public let bootTime: String?
    public let error: String?

    public init(id: String = "", action: String, state: String, delaySeconds: Int? = nil, scheduledAt: String? = nil,
                deadlineAt: String? = nil, backAt: String? = nil, bootTime: String? = nil, error: String? = nil) {
        self.id = id; self.action = action; self.state = state; self.delaySeconds = delaySeconds
        self.scheduledAt = scheduledAt; self.deadlineAt = deadlineAt; self.backAt = backAt
        self.bootTime = bootTime; self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case id, action, state, delaySeconds, scheduledAt, deadlineAt, backAt, bootTime, error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        action = (try? c.decodeIfPresent(String.self, forKey: .action)) ?? ""
        state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? ""
        delaySeconds = try? c.decodeIfPresent(Int.self, forKey: .delaySeconds)
        scheduledAt = try? c.decodeIfPresent(String.self, forKey: .scheduledAt)
        deadlineAt = try? c.decodeIfPresent(String.self, forKey: .deadlineAt)
        backAt = try? c.decodeIfPresent(String.self, forKey: .backAt)
        bootTime = try? c.decodeIfPresent(String.self, forKey: .bootTime)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

public enum PowerAction: String, Sendable, CaseIterable {
    case restart, shutdown
}

public enum MachinePower {
    public static let defaultDelay = 5
    public static let maxDelay = 300

    /// The menu entries: admins and owners, for an agent that can do it or an
    /// SSH server not shared read-only (the gateway's canPower says both),
    /// while it can be reached and nothing else is under way.
    public static func shows(_ item: FleetItem, role: String?) -> Bool {
        FleetUpdate.canUpdate(role: role) && item.canPower && item.status == .online && !isPending(item.powerOperation)
    }

    /// The typed name must be the record's name exactly (case-sensitive; spaces around it ignored).
    public static func confirmMatches(_ typed: String?, _ name: String?) -> Bool {
        let expected = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return !expected.isEmpty && (typed ?? "").trimmingCharacters(in: .whitespacesAndNewlines) == expected
    }

    /// A delay field to seconds (0-300); empty is the default; nil when not a whole number in range.
    public static func parseDelay(_ text: String?) -> Int? {
        let t = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return defaultDelay }
        guard t.allSatisfy({ $0.isASCII && $0.isNumber }), let s = Int(t), s <= maxDelay else { return nil }
        return s
    }

    /// The POST body: ["action": "restart", "confirmName": "web-1", "delaySeconds": 5].
    public static func body(action: PowerAction, confirmName: String, delaySeconds: Int) -> [String: Any] {
        ["action": action.rawValue,
         "confirmName": confirmName.trimmingCharacters(in: .whitespacesAndNewlines),
         "delaySeconds": min(max(delaySeconds, 0), maxDelay)]
    }

    public static func menuText(_ action: PowerAction) -> String {
        action == .shutdown ? L.t("Kapat…") : L.t("Yeniden başlat…")
    }

    public static func title(_ action: PowerAction, name: String) -> String {
        action == .shutdown ? L.f("{0} kapatılsın mı?", name) : L.f("{0} yeniden başlatılsın mı?", name)
    }

    public static func warning(_ action: PowerAction) -> String {
        let drop = L.t("Bağlantı kesilecek; açık oturumlar ve kaydedilmemiş işler kaybolabilir.")
        return action == .shutdown ? drop + " " + L.t("Kapatılan makineyi buradan yeniden açamazsın.") : drop
    }

    public static func prompt(name: String) -> String { L.f("Onaylamak için adını aynen yaz: {0}", name) }

    public static var delayLabel: String { L.t("Bekleme (saniye, 0-300)") }

    public static func buttonText(_ action: PowerAction) -> String {
        action == .shutdown ? L.t("Makineyi kapat") : L.t("Yeniden başlat")
    }

    public static func doneText(_ action: PowerAction) -> String {
        action == .shutdown ? L.t("Kapatma istendi.") : L.t("Yeniden başlatma istendi.")
    }

    /// "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi",
    /// "Kapatılıyor…", "Kapatıldı", "Kapanmadı"; "" when there is nothing to say.
    public static func stateText(_ op: PowerOperation?, timeZone: TimeZone = .current) -> String {
        guard let op else { return "" }
        let shutdown = op.action == "shutdown"
        switch op.state {
        case "scheduled": return shutdown ? L.t("Kapatılıyor…") : L.t("Yeniden başlatılıyor…")
        case "went_down": return shutdown ? L.t("Kapatıldı") : L.t("Yeniden başlatılıyor…")
        case "back":
            if let at = clock(op.bootTime ?? op.backAt, timeZone: timeZone) { return L.f("Geri geldi (açılış {0})", at) }
            return L.t("Geri geldi")
        case "timed_out": return L.t("15 dk içinde dönmedi")
        case "failed": return shutdown ? L.t("Kapanmadı") : L.t("Dönmedi")
        default: return ""
        }
    }

    /// Red: a restart that did not come back, or a shutdown that did not happen.
    public static func isCritical(_ op: PowerOperation?) -> Bool { op?.state == "timed_out" || op?.state == "failed" }

    /// Under way: the menu entries wait until it ends.
    public static func isPending(_ op: PowerOperation?) -> Bool { op?.state == "scheduled" || op?.state == "went_down" }

    static func clock(_ iso: String?, timeZone: TimeZone) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var date = parser.date(from: iso)
        if date == nil {
            parser.formatOptions = [.withInternetDateTime]
            date = parser.date(from: iso)
        }
        guard let date else { return nil }
        let out = DateFormatter()
        out.locale = Locale(identifier: "en_US_POSIX")
        out.timeZone = timeZone
        out.dateFormat = "HH:mm"
        return out.string(from: date)
    }

    /// What went wrong, in the person's words.
    public static func errorText(_ error: Error) -> String {
        guard let g = error as? GatewayError else { return error.localizedDescription }
        let code = g.serverCode ?? g.code
        switch code {
        case "confirm_name_mismatch": return L.t("Ad eşleşmedi.")
        case "power_pending": return L.t("Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.")
        case "agent_update_required": return L.t("Ajanı güncelle; bu sürüm makineyi yeniden başlatamıyor.")
        case "readonly_preset": return L.t("Bu sunucu salt okunur paylaşılıyor.")
        case "device_offline", "connector_offline": return L.t("Makineye şu an ulaşılamıyor.")
        case "forbidden": return g.message
        default:
            if let m = g.serverMessage, !m.isEmpty { return m }
            if code.contains(" ") { return code }
            return g.message
        }
    }
}

extension GatewayClient {
    /// Yeniden başlat / Kapat (admin or owner). Returns the operation the gateway now follows.
    public func power(token: String, subject: ServerSubject, action: PowerAction, confirmName: String,
                      delaySeconds: Int) async throws -> PowerOperation? {
        let base = try Self.subjectBase(subject)
        let body = MachinePower.body(action: action, confirmName: confirmName, delaySeconds: delaySeconds)
        let json = try await sendJSON("POST", base + "/power", token: token, body: body) as? [String: Any]
        if (json?["ok"] as? Bool) == false {
            let why = (json?["error"] as? String) ?? ""
            throw GatewayError(.http, 200, why, why.isEmpty ? L.t("İşlem yapılamadı.") : why)
        }
        guard let op = json?["operation"] as? [String: Any] else { return nil }
        return try? decode(PowerOperation.self, op)
    }
}

extension PowerAction: Identifiable {
    public var id: String { rawValue }
}
