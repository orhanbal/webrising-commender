import Foundation

/// What "Çöz" does for an alert.
public enum AlertFixKind: Equatable, Sendable {
    /// A full disk on a Linux or Windows agent device: scan, then clean the chosen safe categories.
    case cleanup
    /// A stopped service on an agent device: restart it.
    case restartService
    /// A stopped or unhealthy container on an agent device: restart it.
    case restartContainer
    /// High CPU or memory on an agent device: the busiest programs, and ending the one the person picks.
    case processes
    /// An agent device that stopped answering: this computer restarts its own agent; another device gets the steps.
    case offline
    /// Anything else: handed to the person's AI over MCP (marked on the server), whose fix comes back as a proposal to approve.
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
        case "cpu_high" where device, "memory_high" where device: return .processes
        case "offline" where device: return .offline
        default: return .ai
        }
    }

    static func isContainerName(_ name: String) -> Bool {
        guard let first = name.unicodeScalars.first, name.count <= 128,
              first.isASCII, CharacterSet.alphanumerics.contains(first) else { return false }
        return name.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || "_.-".unicodeScalars.contains($0)) }
    }

    /// One line under the button: what "Çöz" will do. `own`: the alert is about this computer.
    public static func explain(_ kind: AlertFixKind, _ alert: ServerAlert, own: Bool = false) -> String {
        switch kind {
        case .cleanup: return L.t("Güvenle silinebilecek dosyaları bulur; ne silineceğini sen seçersin.")
        case .restartService: return L.f("{0} hizmetini yeniden başlatır.", alert.subject)
        case .restartContainer: return L.f("{0} konteynerini yeniden başlatır.", alert.subject)
        case .processes:
            return alert.rule == "cpu_high"
                ? L.t("En çok işlemci kullanan programları gösterir; kapatılacak olanı sen seçersin.")
                : L.t("En çok bellek kullanan programları gösterir; kapatılacak olanı sen seçersin.")
        case .offline:
            return own ? L.t("Bu bilgisayardaki ajanı yeniden başlatır.")
                : L.t("Cihazı yeniden bağlamak için ne yapacağını adım adım gösterir.")
        case .ai: return L.t("Uyarıyı yapay zekâna bırakır. WECOMMANDER'a bağlı yapay zekân inceler ve bir çözüm önerir; sen onaylamadan hiçbir şey çalışmaz.")
        }
    }

    /// Whether the processes are ordered by CPU (cpu_high) or by memory.
    public static func byCpu(_ alert: ServerAlert) -> Bool { alert.rule == "cpu_high" }

    /// The busiest programs for the alert: at most `count`, only ones that can be ended.
    public static func busiestProcesses(_ alert: ServerAlert, _ items: [DeviceProcess], count: Int = 8) -> [DeviceProcess] {
        let cpu = byCpu(alert)
        let value: (DeviceProcess) -> Double = { cpu ? ($0.cpu ?? 0) : Double($0.memory ?? 0) }
        return Array(items.filter { $0.canEnd && value($0) > 0 }.sorted { value($0) > value($1) }.prefix(count))
    }

    /// Another device is offline: what the person does there, by its platform (nil when unknown).
    public static func offlineSteps(platform: String?) -> [String] {
        let os = AgentDevices.platformName(platform)
        var steps = [L.t("Cihazın açık ve internete bağlı olduğundan emin ol.")]
        if os == "Windows" || os == "macOS" {
            steps.append(L.t("O bilgisayarda WECOMMANDER uygulamasını aç; kapalıysa ajanı kendisi başlatır."))
            steps.append(L.t("Hâlâ bağlanmıyorsa Ayarlar'daki Ajan kartında \"Ajanı yeniden başlat\"a bas."))
        } else if os == "Linux" {
            steps.append(L.t("Sunucuya bağlanıp ajanı yeniden başlat: sudo systemctl restart webrising-commender"))
        } else {
            steps.append(L.t("O cihazda WECOMMANDER'ı yeniden başlat."))
        }
        steps.append(L.t("Cihaz bağlanınca bu uyarı kendiliğinden kapanır."))
        return steps
    }

    /// What the person says to their AI app (connected to WECOMMANDER over MCP) after handing alerts over.
    public static var aiAsk: String { L.t("WECOMMANDER uyarılarını çöz") }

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
