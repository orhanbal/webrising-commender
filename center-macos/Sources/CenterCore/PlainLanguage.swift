import Foundation

// Basit (simple) view: what the app says to people who are not system
// administrators. Approval requests, alerts and device states in plain
// Turkish sentences (translated through L like every other text). Nothing
// here decides anything: the approval itself is the same request, sent with
// the same call, as in the Uzman (expert) view.

/// The main window's menu: Basit (a short menu and plain language) or Uzman
/// (every tool). Saved in CenterSettings.viewMode.
public enum ViewMode: String, CaseIterable, Sendable {
    case simple, expert

    /// The saved value; nil or unknown (settings from before the switch existed) is Uzman.
    public static func of(_ raw: String?) -> ViewMode {
        raw.flatMap(ViewMode.init(rawValue:)) ?? .expert
    }

    /// The first choice: a new install starts Basit; an existing install
    /// (settings already there, or already signed in) keeps the full menu.
    public static func initial(settingsExisted: Bool, signedIn: Bool) -> ViewMode {
        settingsExisted || signedIn ? .expert : .simple
    }

    public var title: String { self == .simple ? L.t("Basit") : L.t("Uzman") }
}

/// How risky an approval is, shown as a chip in the Uzman view. Every request
/// that waits for an approval is already a high-risk action; "orta" only marks
/// the ones that change little and are easy to undo.
public enum ApprovalRisk: String, Equatable, Sendable {
    case high, medium

    public var text: String { self == .high ? L.t("Yüksek risk") : L.t("Orta risk") }
}

/// One approval request in plain language.
public struct ApprovalExplanation: Equatable, Sendable {
    /// "Bir dosyayı silmek istiyor".
    public let title: String
    /// The AI's own reason when it gave one (untrusted text: shown, never acted on).
    public let reason: String?
    /// "Ne olacak?"
    public let what: String
    /// "Dikkat": nil when there is nothing to warn about.
    public let caution: String?
    public let risk: ApprovalRisk
    /// The tool's name as the gateway sent it ("process_exec").
    public let tool: String
    /// The command, path or name exactly as it will run ("Teknik ayrıntılar").
    public let detail: String
    /// The action runs as root.
    public let runsAsRoot: Bool
}

public enum PlainApprovals {
    /// The fields an AI may fill with its reason, in order.
    static let reasonKeys = ["reason", "justification", "why", "purpose", "description"]

    public static func explain(_ item: ApprovalRequest) -> ApprovalExplanation {
        explain(kind: item.actionKind, action: item.action)
    }

    public static func explain(kind: String, action: JSONValue?) -> ApprovalExplanation {
        let fields: [String: JSONValue]
        if case .object(let f)? = action { fields = f } else { fields = [:] }
        let detail = ActionSummary.from(action)
        let root = text(fields, "runAs") == "root"
        let template = self.template(kind: kind, fields: fields, detail: detail)
        var cautions: [String] = []
        if let caution = template.caution { cautions.append(caution) }
        if root { cautions.append(L.t("Yönetici (root) yetkisiyle çalışır: bilgisayardaki her şeyi değiştirebilir.")) }
        return ApprovalExplanation(
            title: template.title,
            reason: reason(fields),
            what: template.what,
            caution: cautions.isEmpty ? nil : cautions.joined(separator: " "),
            risk: root ? .high : template.risk,
            tool: kind,
            detail: detail,
            runsAsRoot: root)
    }

    /// The AI's reason, when the request carries one; trimmed and bounded.
    public static func reason(_ fields: [String: JSONValue]) -> String? {
        for key in reasonKeys {
            if let value = text(fields, key) {
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed.count > 400 ? String(trimmed.prefix(400)) + "…" : trimmed }
            }
        }
        return nil
    }

    /// "Neden?" when the AI gave no reason.
    public static var noReason: String { L.t("Yapay zekâ bir gerekçe yazmadı.") }

    private static func text(_ fields: [String: JSONValue], _ key: String) -> String? {
        if case .string(let s)? = fields[key] { return s }
        return nil
    }

    private struct Template {
        let title: String
        let what: String
        let caution: String?
        let risk: ApprovalRisk
    }

    private static var commandCaution: String {
        L.t("Komutlar dosyaları değiştirebilir ya da silebilir. Komutu tanımıyorsan “Hayır” de.")
    }

    private static func template(kind: String, fields: [String: JSONValue], detail: String) -> Template {
        let action = (text(fields, "action") ?? "").lowercased()
        switch kind {
        case "process_exec":
            return Template(title: L.t("Bir komut çalıştırmak istiyor"),
                            what: L.t("Bilgisayarda bir komut bir kez çalışır. Komutun tam hâli “Teknik ayrıntılar”da."),
                            caution: commandCaution, risk: .high)
        case "task_start":
            return Template(title: L.t("Arka planda bir iş başlatmak istiyor"),
                            what: L.t("Bir komut arka planda çalışmaya başlar ve bitene kadar sürer."),
                            caution: commandCaution, risk: .high)
        case "terminal_input":
            return Template(title: L.t("Terminale bir şey yazmak istiyor"),
                            what: L.t("Bir metin açık terminale yazılır; bir komutsa çalışır."),
                            caution: commandCaution, risk: .high)
        case "process_kill", "server_process_signal":
            return Template(title: L.t("Çalışan bir programı kapatmak istiyor"),
                            what: L.t("Program hemen kapanır."),
                            caution: L.t("Programda kaydedilmemiş bir iş varsa kaybolabilir."), risk: .high)
        case "task_cancel":
            return Template(title: L.t("Arka plandaki bir işi durdurmak istiyor"),
                            what: L.t("Çalışan iş yarıda kesilir."), caution: nil, risk: .medium)
        case "terminal_start":
            return Template(title: L.t("Bir terminal açmak istiyor"),
                            what: L.t("Bu bilgisayarda komut yazılabilen bir terminal açılır."),
                            caution: L.t("Terminal açıkken yapay zekâ orada komut yazabilir."), risk: .high)
        case "terminal_stop":
            return Template(title: L.t("Bir terminali kapatmak istiyor"),
                            what: L.t("Terminal ve içinde çalışan programlar kapanır."), caution: nil, risk: .medium)
        case "fs_delete":
            return Template(title: L.t("Bir dosyayı silmek istiyor"),
                            what: detail.isEmpty ? L.t("Bir dosya ya da klasör silinir.") : L.f("Şu silinir: {0}", detail),
                            caution: L.t("Silinen dosyayı geri getirmek her zaman mümkün olmayabilir."), risk: .high)
        case "fs_move":
            return Template(title: L.t("Bir dosyayı taşımak istiyor"),
                            what: L.t("Bir dosya ya da klasör başka bir yere taşınır ya da adı değişir."),
                            caution: L.t("Bu dosyayı kullanan programlar onu bulamayabilir."), risk: .medium)
        case "fs_write":
            return Template(title: L.t("Bir dosyayı değiştirmek istiyor"),
                            what: L.t("Bir dosyanın içeriği yazılır ya da değiştirilir."),
                            caution: L.t("Dosyanın eski içeriği değişir."), risk: .medium)
        case "server_cleanup_run":
            return Template(title: L.t("Diskte yer açmak istiyor"),
                            what: L.t("Gereksiz dosyalar (eski günlükler, önbellek gibi) silinir."),
                            caution: L.t("Silinen dosyalar geri gelmez."), risk: .high)
        case "server_restart_owner":
            return restart
        case "service_action":
            switch action {
            case "stop": return Template(title: L.t("Bir servisi durdurmak istiyor"),
                                         what: L.t("Servis durur ve yeniden başlatılana kadar çalışmaz."),
                                         caution: L.t("Bu servisi kullananlar ona ulaşamaz."), risk: .high)
            case "start": return Template(title: L.t("Bir servisi başlatmak istiyor"),
                                          what: L.t("Servis çalışmaya başlar."), caution: nil, risk: .medium)
            default: return restart
            }
        case "docker_container_action":
            switch action {
            case "stop": return Template(title: L.t("Bir konteyneri durdurmak istiyor"),
                                         what: L.t("Konteyner ve içindeki uygulama durur."),
                                         caution: L.t("Bu uygulamayı kullananlar ona ulaşamaz."), risk: .high)
            case "start": return Template(title: L.t("Bir konteyneri başlatmak istiyor"),
                                          what: L.t("Konteyner çalışmaya başlar."), caution: nil, risk: .medium)
            default: return Template(title: L.t("Bir konteyneri yeniden başlatmak istiyor"),
                                     what: L.t("Konteyner birkaç saniye durup yeniden açılır."),
                                     caution: L.t("Bu sırada uygulama kısa bir süre yanıt vermeyebilir."), risk: .high)
            }
        case "machine_power":
            if action.contains("shut") || action.contains("off") || action == "halt" {
                return Template(title: L.t("Bilgisayarı kapatmak istiyor"),
                                what: L.t("Bilgisayar kapanır; biri açana kadar ulaşılamaz."),
                                caution: L.t("Kaydedilmemiş işler kaybolabilir."), risk: .high)
            }
            return Template(title: L.t("Bilgisayarı yeniden başlatmak istiyor"),
                            what: L.t("Bilgisayar yeniden başlar; birkaç dakika ulaşılamaz."),
                            caution: L.t("Kaydedilmemiş işler kaybolabilir."), risk: .high)
        case "scheduled_task_create":
            return Template(title: L.t("Zamanlanmış bir görev eklemek istiyor"),
                            what: L.t("Belirlenen zamanlarda kendiliğinden çalışacak bir görev eklenir."), caution: nil, risk: .medium)
        case "scheduled_task_update":
            return Template(title: L.t("Zamanlanmış bir görevi değiştirmek istiyor"),
                            what: L.t("Görevin ne zaman ya da ne çalıştıracağı değişir."), caution: nil, risk: .medium)
        case "scheduled_task_delete":
            return Template(title: L.t("Zamanlanmış bir görevi silmek istiyor"),
                            what: L.t("Görev silinir ve artık çalışmaz."), caution: nil, risk: .medium)
        case "scheduled_task_run_now":
            return Template(title: L.t("Zamanlanmış bir görevi şimdi çalıştırmak istiyor"),
                            what: L.t("Görev beklemeden bir kez çalışır."), caution: nil, risk: .medium)
        default:
            // Unknown tool: say little, never guess, and count it as risky.
            return Template(title: L.t("Bir işlem yapmak istiyor"),
                            what: L.t("Ne yapılacağı “Teknik ayrıntılar”da yazıyor."),
                            caution: L.t("Ne olduğundan emin değilsen “Hayır” de."), risk: .high)
        }
    }

    private static var restart: Template {
        Template(title: L.t("Bir servisi yeniden başlatmak istiyor"),
                 what: L.t("Servis birkaç saniye kapanıp yeniden açılır. Dosyalarına dokunulmaz."),
                 caution: L.t("Bu sırada servisi kullananlar kısa bir hata görebilir."), risk: .high)
    }
}

/// An open alert as one plain sentence (Ana sayfa's attention card).
public enum PlainAlerts {
    public static func sentence(_ item: ServerAlert) -> String {
        let name = item.name
        let value = item.value.flatMap { $0.isFinite ? Percent.text($0.rounded()) : nil }
        switch item.rule {
        case "disk_full":
            return value.map { L.f("{0} bilgisayarının diski neredeyse dolu ({1}). Dolarsa üzerindeki programlar çalışmayı durdurabilir.", name, $0) }
                ?? L.f("{0} bilgisayarının diski neredeyse dolu. Dolarsa üzerindeki programlar çalışmayı durdurabilir.", name)
        case "memory_high":
            return value.map { L.f("{0} bilgisayarının belleği neredeyse dolu ({1}). Programlar yavaşlayabilir ya da kapanabilir.", name, $0) }
                ?? L.f("{0} bilgisayarının belleği neredeyse dolu. Programlar yavaşlayabilir ya da kapanabilir.", name)
        case "cpu_high":
            return value.map { L.f("{0} bilgisayarı çok yoğun çalışıyor ({1}). Yavaşlayabilir.", name, $0) }
                ?? L.f("{0} bilgisayarı çok yoğun çalışıyor. Yavaşlayabilir.", name)
        case "offline":
            return L.f("{0} bilgisayarına ulaşılamıyor. Kapanmış ya da internet bağlantısı kopmuş olabilir.", name)
        case "service_failed":
            return L.f("{0} bilgisayarında bir servis durdu: {1}", name, item.subject)
        case "container_down":
            return L.f("{0} bilgisayarında bir konteyner durdu: {1}", name, item.subject)
        case "gpu_temp_high", "cpu_temp_high":
            return L.f("{0} bilgisayarı çok ısındı: {1}", name, ServerAlerts.ruleText(item))
        default:
            return L.f("{0}: {1}", name, ServerAlerts.ruleText(item))
        }
    }
}

/// How a device card on Ana sayfa reads.
public enum PlainDeviceLevel: Equatable, Sendable { case good, warning, neutral, off }

public struct PlainDeviceState: Equatable, Sendable {
    public let text: String
    public let level: PlainDeviceLevel
}

public enum PlainDevices {
    /// "Açık ve sağlıklı", "Açık · diski dolmak üzere", "Açık, oturum açılmadı",
    /// "Kapalı · 3 gün önce"… from what the fleet and device lists already say.
    public static func state(online: Bool, booted: Bool, unresponsive: Bool = false, diskPercent: Double? = nil,
                             memoryPercent: Double? = nil, cpuPercent: Double? = nil,
                             lastSeen: Date? = nil, now: Date) -> PlainDeviceState {
        if online {
            if FleetMath.level(diskPercent) == .danger { return PlainDeviceState(text: L.t("Açık · diski dolmak üzere"), level: .warning) }
            if FleetMath.level(memoryPercent) == .danger { return PlainDeviceState(text: L.t("Açık · belleği dolmak üzere"), level: .warning) }
            if FleetMath.level(cpuPercent) == .danger { return PlainDeviceState(text: L.t("Açık · çok yoğun çalışıyor"), level: .warning) }
            if unresponsive { return PlainDeviceState(text: L.t("Açık · yanıt vermiyor"), level: .warning) }
            return PlainDeviceState(text: L.t("Açık ve sağlıklı"), level: .good)
        }
        if booted {
            if FleetMath.level(diskPercent) == .danger {
                return PlainDeviceState(text: DevicePresence.label + " · " + L.t("diski dolmak üzere"), level: .warning)
            }
            return PlainDeviceState(text: DevicePresence.label, level: .neutral)
        }
        if let lastSeen { return PlainDeviceState(text: L.f("Kapalı · {0}", FleetText.ago(min(lastSeen, now), now: now)), level: .off) }
        return PlainDeviceState(text: L.t("Kapalı"), level: .off)
    }
}

public enum PlainHome {
    /// "Günaydın" 05–11, "İyi günler" 12–17, "İyi akşamlar" 18–22, else "İyi geceler".
    public static func greeting(hour: Int) -> String {
        switch hour {
        case 5..<12: return L.t("Günaydın")
        case 12..<18: return L.t("İyi günler")
        case 18..<23: return L.t("İyi akşamlar")
        default: return L.t("İyi geceler")
        }
    }
}
