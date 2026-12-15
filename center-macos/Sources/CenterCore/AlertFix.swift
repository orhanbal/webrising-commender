import Foundation

/// What "Çöz" does for an alert.
public enum AlertFixKind: Equatable, Sendable {
    /// A full disk on a Linux or Windows agent device: scan, then clean the chosen safe categories.
    case cleanup
    /// A stopped service on an agent device: restart it.
    case restartService
    /// A stopped or unhealthy container on an agent device: restart it.
    case restartContainer
    /// Anything else: hand it to the person's AI, whose fix comes back as a proposal to approve.
    case ai
}

/// The "Çöz" button of an alert (Ana sayfa and the alert's details): the fix
/// the app can do itself, or a request for the person's AI. Nothing runs
/// without the person's click on the confirmation, and an AI's fix is a
/// proposal they approve in Onaylar. The same rules as the Windows app
/// (center-windows/Core/AlertFix.cs).
public enum AlertFix {
    public static func kind(for alert: ServerAlert, platform: String?) -> AlertFixKind {
        let device = !(alert.deviceId ?? "").isEmpty && !alert.isEndpoint
        let os = AgentDevices.platformName(platform)
        switch alert.rule {
        case "disk_full" where device && (os == "Linux" || os == "Windows"): return .cleanup
        case "service_failed" where device && !alert.subject.isEmpty: return .restartService
        case "container_down" where device && isContainerName(alert.subject): return .restartContainer
        default: return .ai
        }
    }

    static func isContainerName(_ name: String) -> Bool {
        guard let first = name.unicodeScalars.first, name.count <= 128,
              first.isASCII, CharacterSet.alphanumerics.contains(first) else { return false }
        return name.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "_.-".unicodeScalars.contains($0)) }
    }

    /// One line under the button: what "Çöz" will do.
    public static func explain(_ kind: AlertFixKind, _ alert: ServerAlert) -> String {
        switch kind {
        case .cleanup: return L.t("Güvenle silinebilecek dosyaları bulur; ne silineceğini sen seçersin.")
        case .restartService: return L.f("{0} hizmetini yeniden başlatır.", alert.subject)
        case .restartContainer: return L.f("{0} konteynerini yeniden başlatır.", alert.subject)
        case .ai: return L.t("Yapay zekân sorunu inceler ve bir çözüm önerir. Sen onaylamadan hiçbir şey çalışmaz.")
        }
    }

    /// The request for the person's AI app (connected to WECOMMANDER over
    /// MCP): look at the alert and propose a fix to approve, never run one.
    public static func aiPrompt(_ alert: ServerAlert) -> String {
        var lines = [L.t("WECOMMANDER'daki bu alarmı çözmeme yardım et."), ""]
        lines.append(L.f("Alarm: {0}", PlainAlerts.sentence(alert)))
        lines.append(L.f("Alarm kimliği (alert_id): {0}", alert.id))
        if let id = alert.deviceId, !id.isEmpty {
            lines.append(L.f("Cihaz: {0} (device_id: {1})", alert.name, id))
        } else if let id = alert.sshTargetId, !id.isEmpty {
            lines.append(L.f("Sunucu: {0} (target: {1})", alert.name, id))
        }
        lines.append("")
        lines.append(L.t("Önce WECOMMANDER'ın incident_context aracıyla nedenini bul ve bana sade bir dille anlat. Sonra çözümü remediation_propose ile bir öneri olarak gönder; ben uygulamada onaylamadan hiçbir şeyi değiştirme."))
        return lines.joined(separator: "\n")
    }

    /// Claude with the request already typed; the request is also copied for other AI apps.
    public static func claudeURL(_ prompt: String) -> URL? {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        guard let q = prompt.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: "https://claude.ai/new?q=" + q)
    }

    /// Preselected in the cleanup: what frees space and has no warning (the Recycle Bin is the person's call).
    public static func preselect(_ item: CleanupItem) -> Bool {
        item.kb > 0 && item.warning.isEmpty && item.group.isEmpty
    }

    /// After a cleanup: how it went, in one sentence.
    public static func cleanupDone(_ results: [CleanupResult], estimateKb: UInt64) -> String {
        let failed = results.filter { !$0.ok }
        if failed.isEmpty { return L.f("Temizlik bitti; yaklaşık {0} yer açıldı.", Sizes.kb(estimateKb)) }
        return L.f("Temizliğin bir kısmı yapılamadı: {0}", failed.map(\.message).filter { !$0.isEmpty }.joined(separator: " "))
    }
}

extension GatewayClient {
    /// "Çöz" for a full disk: what can be safely freed on an agent device (Linux or Windows; viewer and up).
    public func cleanupScan(token: String, deviceId: String) async throws -> CleanupScan {
        guard let id = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { throw Self.invalidRequest }
        return try decode(CleanupScan.self, try await sendJSON("GET", "/api/devices/\(id)/cleanup", token: token, body: nil))
    }

    /// Cleans the chosen categories (admin or owner; the click is the approval of this one cleanup).
    public func cleanupRun(token: String, deviceId: String, ids: [String]) async throws -> [CleanupResult] {
        guard let id = deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { throw Self.invalidRequest }
        let json = try await sendJSON("POST", "/api/devices/\(id)/cleanup", token: token, body: ["ids": ids]) as? [String: Any]
        guard let data = json?["data"] else { return [] }
        return try decode([CleanupResult].self, data)
    }
}
