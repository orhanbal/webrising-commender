import Foundation

// "Test ortamları" of an agent device (İzleme → a device card → Test ortamları), the
// same screen as the web panel's device page (gateway/ui/src/pages/DeviceSandboxes.tsx):
// isolated Linux environments where AI builds and tries code without touching the
// computer. Server routes (gateway/src/sandboxes.ts, gateway/src/index.ts):
//   GET  /api/devices/{id}/sandboxes                       (viewer)   → { enabled, sandboxes, limits, observedAt }
//   GET  /api/devices/{id}/sandboxes/storage               (viewer)   → { candidates }
//   POST /api/devices/{id}/sandboxes                       (admin)    { name, image, storageRoot, size, network }
//   POST /api/devices/{id}/sandboxes/{sandboxId}/start|stop  (operator)
//   POST /api/devices/{id}/sandboxes/{sandboxId}/reset|delete (admin)
//   PUT  /api/sandboxes/{sandboxId}/autonomy               (admin)    { autonomy: "ask" | "inside_sandbox" }
//   POST /api/devices/{id}/sandboxes/install               (admin)    {} → 202 { taskId, startedAt }
//   GET  /api/devices/{id}/sandboxes/install/{taskId}      (admin)    → { state, exitCode?, output, error?, enabled }
// A device without the sandbox capability answers the list with `enabled:false`;
// the screen then shows the one command that turns them on, and on a Windows or macOS
// device also "Bu cihazda kur" (the agent installs them itself). The person's click is
// the approval of that one action; commands are never run from here (AI runs them).

/// The CPU, memory, disk and process limits of one sandbox.
public struct DeviceSandboxLimits: Decodable, Equatable, Sendable {
    public let cpus: Double
    public let memoryMb: Int
    public let diskGb: Int
    public let pids: Int

    public init(cpus: Double, memoryMb: Int, diskGb: Int, pids: Int) {
        self.cpus = cpus; self.memoryMb = memoryMb; self.diskGb = diskGb; self.pids = pids
    }

    enum CodingKeys: String, CodingKey { case cpus, memoryMb, diskGb, pids }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cpus = DeviceSandboxes.decodeNumber(c, .cpus) ?? 0
        memoryMb = DeviceSandboxes.decodeInt(c, .memoryMb) ?? 0
        diskGb = DeviceSandboxes.decodeInt(c, .diskGb) ?? 0
        pids = DeviceSandboxes.decodeInt(c, .pids) ?? 0
    }
}

/// One sandbox as the agent lists it.
public struct DeviceSandbox: Decodable, Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    /// "generic-debian", "node-lts", "python" or "rust" (another value is shown as it is).
    public let image: String
    /// running, ready, stopped, creating, resetting, deleting or error (lowercased).
    public let state: String
    /// Why the sandbox is in `error`; nil otherwise.
    public let stateDetail: String?
    public let limits: DeviceSandboxLimits
    /// "none" or "packages".
    public let network: String
    public let diskUsedBytes: Int64?
    public let createdAt: Date?
    /// "ask" or "inside_sandbox".
    public let autonomy: String
    /// "user:<id>", "token:<id>", "oauth:<client>" or nil.
    public let createdBy: String?

    public init(id: String, name: String, image: String, state: String, stateDetail: String? = nil,
                limits: DeviceSandboxLimits = DeviceSandboxLimits(cpus: 0, memoryMb: 0, diskGb: 0, pids: 0),
                network: String = "none", diskUsedBytes: Int64? = nil, createdAt: Date? = nil,
                autonomy: String = "ask", createdBy: String? = nil) {
        self.id = id; self.name = name; self.image = image; self.state = state; self.stateDetail = stateDetail
        self.limits = limits; self.network = network; self.diskUsedBytes = diskUsedBytes; self.createdAt = createdAt
        self.autonomy = autonomy; self.createdBy = createdBy
    }

    enum CodingKeys: String, CodingKey {
        case id, name, image, state, stateDetail, limits, network, diskUsedBytes, createdAt, autonomy, createdBy
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        let rawName = DeviceSandboxes.decodeText(c, .name) ?? ""
        name = rawName.isEmpty ? id : rawName
        image = DeviceSandboxes.decodeText(c, .image) ?? ""
        state = (DeviceSandboxes.decodeText(c, .state) ?? "").lowercased()
        stateDetail = DeviceSandboxes.decodeText(c, .stateDetail)
        limits = (try? c.decodeIfPresent(DeviceSandboxLimits.self, forKey: .limits))
            ?? DeviceSandboxLimits(cpus: 0, memoryMb: 0, diskGb: 0, pids: 0)
        network = DeviceSandboxes.decodeText(c, .network) == "packages" ? "packages" : "none"
        if let used = DeviceSandboxes.decodeNumber(c, .diskUsedBytes), used >= 0, used < 9e18 {
            diskUsedBytes = Int64(used)
        } else {
            diskUsedBytes = nil
        }
        if let seconds = DeviceSandboxes.decodeNumber(c, .createdAt), seconds > 0 {
            createdAt = Date(timeIntervalSince1970: seconds)
        } else {
            createdAt = nil
        }
        autonomy = DeviceSandboxes.decodeText(c, .autonomy) == "inside_sandbox" ? "inside_sandbox" : "ask"
        createdBy = DeviceSandboxes.decodeText(c, .createdBy)
    }

    /// AI may run commands inside without a per-call approval.
    public var autonomous: Bool { autonomy == "inside_sandbox" }
    public var isRunning: Bool { state == "running" }
    /// Not in the middle of creating, resetting or deleting.
    public var isSettled: Bool { ["ready", "stopped", "running", "error"].contains(state) }
    /// Creating, resetting or deleting: the screen reads the list again soon.
    public var isBusy: Bool { ["creating", "resetting", "deleting"].contains(state) }
}

/// The workspace's plan: how many sandboxes, the disk per sandbox, how many are in use.
public struct DeviceSandboxQuota: Decodable, Equatable, Sendable {
    public let count: Int
    public let diskGb: Int
    public let used: Int

    public init(count: Int, diskGb: Int, used: Int) {
        self.count = count; self.diskGb = diskGb; self.used = used
    }

    enum CodingKeys: String, CodingKey { case count, diskGb, used }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        count = DeviceSandboxes.decodeInt(c, .count) ?? 0
        diskGb = DeviceSandboxes.decodeInt(c, .diskGb) ?? 0
        used = DeviceSandboxes.decodeInt(c, .used) ?? 0
    }

    /// Every sandbox the plan allows is in use.
    public var full: Bool { used >= count }
    /// 0…1 for the bar.
    public var fraction: Double { count > 0 ? min(1, max(0, Double(used) / Double(count))) : 1 }
}

/// What GET …/sandboxes answered.
public struct DeviceSandboxList: Decodable, Equatable, Sendable {
    /// The device has the sandbox capability (the helper is installed).
    public let enabled: Bool
    public let sandboxes: [DeviceSandbox]
    public let limits: DeviceSandboxQuota?
    public let observedAt: Date?

    public init(enabled: Bool, sandboxes: [DeviceSandbox] = [], limits: DeviceSandboxQuota? = nil, observedAt: Date? = nil) {
        self.enabled = enabled; self.sandboxes = sandboxes; self.limits = limits; self.observedAt = observedAt
    }

    enum CodingKeys: String, CodingKey { case enabled, sandboxes, limits, observedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) == true
        sandboxes = DeviceSandboxes.decodeItems(c, .sandboxes)
        limits = try? c.decodeIfPresent(DeviceSandboxQuota.self, forKey: .limits)
        observedAt = DeviceSandboxes.decodeText(c, .observedAt).flatMap { GatewayDates.parse($0) }
    }

    /// The plan is used up: "Yeni test ortamı" is off.
    public var full: Bool { limits?.full ?? false }
    /// One is creating, resetting or deleting.
    public var busy: Bool { sandboxes.contains { $0.isBusy } }
}

/// A disk the device offers for sandboxes (GET …/sandboxes/storage).
public struct DeviceSandboxStorage: Decodable, Equatable, Identifiable, Sendable {
    public let mountPoint: String
    public let fsType: String
    public let totalBytes: Int64
    public let freeBytes: Int64
    /// The owner prepared it with the install command's --storage.
    public let prepared: Bool
    /// Why it cannot be used; nil when it can.
    public let refused: String?

    public var id: String { mountPoint }
    /// Offered in the form: prepared and not refused.
    public var usable: Bool { prepared && refused == nil }

    public init(mountPoint: String, fsType: String = "", totalBytes: Int64 = 0, freeBytes: Int64 = 0,
                prepared: Bool, refused: String? = nil) {
        self.mountPoint = mountPoint; self.fsType = fsType; self.totalBytes = totalBytes; self.freeBytes = freeBytes
        self.prepared = prepared; self.refused = refused
    }

    enum CodingKeys: String, CodingKey { case mountPoint, fsType, totalBytes, freeBytes, prepared, refused }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mountPoint = try c.decode(String.self, forKey: .mountPoint)
        fsType = DeviceSandboxes.decodeText(c, .fsType) ?? ""
        totalBytes = DeviceSandboxes.decodeNumber(c, .totalBytes).map { Int64(max(0, min($0, 9e18))) } ?? 0
        freeBytes = DeviceSandboxes.decodeNumber(c, .freeBytes).map { Int64(max(0, min($0, 9e18))) } ?? 0
        prepared = (try? c.decodeIfPresent(Bool.self, forKey: .prepared)) == true
        refused = DeviceSandboxes.decodeText(c, .refused)
    }
}

/// The templates of a new sandbox.
public enum DeviceSandboxImage: String, CaseIterable, Identifiable, Sendable {
    case genericDebian = "generic-debian"
    case nodeLts = "node-lts"
    case python
    case rust

    public var id: String { rawValue }
    public var title: String { DeviceSandboxes.imageText(rawValue) }

    /// The tile's second line.
    public var hint: String {
        switch self {
        case .genericDebian: return L.t("Temel Linux araçları")
        case .nodeLts: return L.t("Web ve JavaScript")
        case .python: return L.t("Betikler ve veri")
        case .rust: return L.t("Derlenen projeler")
        }
    }
}

/// The sizes of a new sandbox; the server makes the same limits (SANDBOX_SIZES).
public enum DeviceSandboxSize: String, CaseIterable, Identifiable, Sendable {
    case small, medium

    public var id: String { rawValue }

    public var cpus: Int { self == .small ? 1 : 2 }
    public var memoryMb: Int { self == .small ? 2048 : 4096 }
    public var diskGb: Int { self == .small ? 10 : 20 }

    /// "Küçük", "Orta".
    public var title: String { self == .small ? L.t("Küçük") : L.t("Orta") }

    /// "1 CPU · 2 GB · 10 GB disk".
    public var detail: String { L.f("{0} CPU · {1} · {2} GB disk", cpus, DeviceSandboxes.gbText(memoryMb: memoryMb), diskGb) }

    /// The plan's disk per sandbox allows it.
    public func allowed(maxDiskGb: Int) -> Bool { diskGb <= maxDiskGb }

    /// The form's first choice: medium when the plan allows it.
    public static func preferred(maxDiskGb: Int) -> DeviceSandboxSize { maxDiskGb >= 20 ? .medium : .small }
}

/// Internet inside a new sandbox.
public enum DeviceSandboxNetwork: String, CaseIterable, Identifiable, Sendable {
    /// No network ("none" to the server).
    case off = "none"
    /// Only package registries (npm, pip, apt…).
    case packages

    public var id: String { rawValue }
    public var title: String { self == .off ? L.t("Kapalı") : L.t("Paket kurulumu için açık") }
    public var hint: String { self == .off ? L.t("En güvenlisi") : L.t("npm, pip, apt gibi") }
}

/// The actions on a sandbox.
public enum DeviceSandboxAction: String, CaseIterable, Sendable {
    case start, stop, reset, delete

    /// The button: "Başlat", "Durdur", "Sıfırla", "Sil".
    public var title: String {
        switch self {
        case .start: return L.t("Başlat")
        case .stop: return L.t("Durdur")
        case .reset: return L.t("Sıfırla")
        case .delete: return L.t("Sil")
        }
    }

    /// Start and stop need an operator; reset and delete an admin.
    public var needsAdmin: Bool { self == .reset || self == .delete }
    /// Reset and delete lose files: a red button.
    public var destructive: Bool { needsAdmin }

    public var confirmTitle: String {
        switch self {
        case .start: return L.t("Test ortamı başlatılsın mı?")
        case .stop: return L.t("Test ortamı durdurulsun mu?")
        case .reset: return L.t("Test ortamı sıfırlansın mı?")
        case .delete: return L.t("Test ortamı silinsin mi?")
        }
    }

    public var confirmText: String {
        switch self {
        case .start: return L.t("Ortam çalışmaya başlar; yapay zekâ içinde komut çalıştırabilir.")
        case .stop: return L.t("Ortamda çalışan her şey durur; dosyalar kalır.")
        case .reset: return L.t("Ortamdaki bütün dosyalar silinir ve ortam oluşturulduğu haline döner. Bu geri alınamaz.")
        case .delete: return L.t("Ortam ve içindeki bütün dosyalar silinir. Bu geri alınamaz.")
        }
    }

    /// The notice after it went through.
    public var doneText: String {
        switch self {
        case .start: return L.t("Test ortamı başlatıldı.")
        case .stop: return L.t("Test ortamı durduruldu.")
        case .reset: return L.t("Test ortamı ilk haline döndürüldü.")
        case .delete: return L.t("Test ortamı silindi.")
        }
    }
}

/// An action or an autonomy change waiting for its confirmation.
public struct DeviceSandboxRequest: Equatable, Identifiable, Sendable {
    public let sandbox: DeviceSandbox
    /// nil: turn autonomy on or off.
    public let action: DeviceSandboxAction?

    public init(sandbox: DeviceSandbox, action: DeviceSandboxAction?) {
        self.sandbox = sandbox; self.action = action
    }

    public var id: String { sandbox.id + "#" + (action?.rawValue ?? "autonomy") }
    public var isAutonomy: Bool { action == nil }
    /// The autonomy the change asks for.
    public var nextAutonomy: String { sandbox.autonomous ? "ask" : "inside_sandbox" }
    /// The button is red (reset, delete).
    public var destructive: Bool { action?.destructive ?? false }

    public var title: String {
        guard let action else {
            return sandbox.autonomous ? L.t("Her komut için onay sorulsun mu?")
                : L.t("Yapay zekâ bu ortamda onaysız komut çalıştırabilsin mi?")
        }
        return action.confirmTitle
    }

    /// "<name> · <device>" and the explanation.
    public func text(device: String) -> String {
        let head = device.isEmpty ? sandbox.name : sandbox.name + " · " + device
        return head + "\n" + body
    }

    public var body: String {
        guard let action else {
            return sandbox.autonomous ? L.t("Yapay zekânın bu ortamdaki her komutu yine onayınıza gelir.")
                : L.t("Komutlar yalnızca bu ortamın içinde çalışır; bilgisayarınızın dosyalarına, diğer ortamlara ve ağa (izin vermediyseniz) erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister. İstediğiniz an kapatabilirsiniz.")
        }
        return action.confirmText
    }

    /// The confirming button.
    public var confirmButton: String {
        guard let action else { return sandbox.autonomous ? L.t("Onay sorulsun") : L.t("İzin ver") }
        return action.title
    }

    /// The notice after it went through.
    public var doneText: String {
        guard let action else {
            return sandbox.autonomous ? L.t("Artık her komut için onay sorulacak.")
                : L.t("Yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırabilir.")
        }
        return action.doneText
    }
}

/// How a state badge is coloured; each app picks its own colours.
public enum DeviceSandboxTone: Equatable, Sendable {
    case success, info, muted, warning, danger
}

/// The form of a new sandbox.
public struct DeviceSandboxDraft: Equatable, Sendable {
    public var name: String
    public var image: DeviceSandboxImage
    public var size: DeviceSandboxSize
    public var network: DeviceSandboxNetwork
    public var storageRoot: String

    public init(name: String = L.t("Test ortamım"), image: DeviceSandboxImage = .nodeLts, size: DeviceSandboxSize = .medium,
                network: DeviceSandboxNetwork = .off, storageRoot: String = "") {
        self.name = name; self.image = image; self.size = size; self.network = network; self.storageRoot = storageRoot
    }

    public var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// "Oluştur" is on: a name of at most 80 characters and a disk.
    public var canSubmit: Bool {
        let n = trimmedName
        return !n.isEmpty && n.count <= 80 && storageRoot.hasPrefix("/")
    }

    /// The body of POST …/sandboxes.
    public var body: [String: Any] {
        ["name": String(trimmedName.prefix(80)), "image": image.rawValue, "storageRoot": storageRoot,
         "size": size.rawValue, "network": network.rawValue]
    }
}

/// What POST …/sandboxes/install answered: the agent's install task.
public struct DeviceSandboxInstallStart: Decodable, Equatable, Sendable {
    public let taskId: String
    public let startedAt: Date?

    public init(taskId: String, startedAt: Date? = nil) { self.taskId = taskId; self.startedAt = startedAt }

    enum CodingKeys: String, CodingKey { case taskId, startedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let id = DeviceSandboxes.decodeText(c, .taskId) else {
            throw DecodingError.dataCorruptedError(forKey: .taskId, in: c, debugDescription: "no taskId")
        }
        taskId = id
        startedAt = DeviceSandboxes.decodeText(c, .startedAt).flatMap { GatewayDates.parse($0) }
    }
}

/// What GET …/sandboxes/install/{taskId} answered.
public struct DeviceSandboxInstallStatus: Decodable, Equatable, Sendable {
    /// "running", "succeeded" or "failed" (lowercased; another value is read as running).
    public let state: String
    public let exitCode: Int?
    public let output: String
    public let error: String?
    /// The device now has the sandbox capability.
    public let enabled: Bool

    public init(state: String, exitCode: Int? = nil, output: String = "", error: String? = nil, enabled: Bool = false) {
        self.state = state; self.exitCode = exitCode; self.output = output; self.error = error; self.enabled = enabled
    }

    enum CodingKeys: String, CodingKey { case state, exitCode, output, error, enabled }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let raw = DeviceSandboxes.decodeText(c, .state) else {
            throw DecodingError.dataCorruptedError(forKey: .state, in: c, debugDescription: "no state")
        }
        state = raw.lowercased()
        if let n = DeviceSandboxes.decodeNumber(c, .exitCode), n >= -2_147_483_648, n <= 2_147_483_647 {
            exitCode = Int(n)
        } else {
            exitCode = nil
        }
        output = ((try? c.decodeIfPresent(String.self, forKey: .output)) ?? nil) ?? ""
        error = DeviceSandboxes.decodeText(c, .error)
        enabled = ((try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? nil) == true
    }

    public var succeeded: Bool { state == "succeeded" }
    public var failed: Bool { state == "failed" }
    public var running: Bool { !succeeded && !failed }
}

public enum DeviceSandboxInstallPhase: Equatable, Sendable { case running, succeeded, failed }

/// One device's install task as the app follows it: started here (the window keeps
/// these per device in memory, so closing and reopening it goes on waiting), then each
/// status read is put in with `update`.
public struct DeviceSandboxInstallTask: Equatable, Sendable {
    public let taskId: String
    /// When the person started it, on this computer's clock (the minutes shown count from here).
    public let startedAt: Date
    /// The last status read; nil before the first.
    public private(set) var status: DeviceSandboxInstallStatus?
    private var failedHeadline: String?
    private var failedError: String?

    public init(taskId: String, startedAt: Date) { self.taskId = taskId; self.startedAt = startedAt }

    public var phase: DeviceSandboxInstallPhase {
        if failedHeadline != nil || status?.failed == true { return .failed }
        if status?.succeeded == true { return .succeeded }
        return .running
    }

    public mutating func update(_ status: DeviceSandboxInstallStatus) { self.status = status }

    /// The wait ended without the task's own answer (the agent lost it, or the read was refused).
    public mutating func fail(_ headline: String, error: String? = nil) { failedHeadline = headline; failedError = error }

    /// "Kurulum tamamlanamadı.", or why the task could not be followed.
    public var headline: String { failedHeadline ?? DeviceSandboxes.installFailedText }
    /// The installer's last lines ("" for none).
    public var tail: String { failedHeadline == nil ? DeviceSandboxes.outputTail(status?.output) : "" }
    /// The task's or the read's error.
    public var error: String? { failedHeadline == nil ? status?.error : failedError }
    /// The Windows installer found no WSL: the how-to is shown.
    public var wslMissing: Bool {
        guard failedHeadline == nil, let s = status else { return false }
        return DeviceSandboxes.isWslMissing(output: s.output, error: s.error)
    }

    /// "Kuruluyor… 3 dk".
    public func runningText(now: Date = Date()) -> String { DeviceSandboxes.installRunningText(elapsed: now.timeIntervalSince(startedAt)) }
}

/// The platforms with sandbox support: Linux (rootless Podman), Windows (a WSL2 distro), macOS (a Lima VM).
public enum DeviceSandboxPlatform: Equatable { case linux, windows, macos }

public enum DeviceSandboxes {
    public static let linuxEnableCommand = "curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash"
    public static let macEnableCommand = "curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash"
    public static let windowsEnableCommand = "irm https://wecommander.app/install/sandbox.ps1 | iex"

    /// The agent's platform string ("linux", "windows", "macos"; "darwin"/"mac…" read as macOS); nil for any other.
    public static func platform(of platform: String?) -> DeviceSandboxPlatform? {
        let p = (platform ?? "").lowercased()
        if p.contains("mac") || p.contains("darwin") { return .macos }
        if p.contains("windows") { return .windows }
        if p.contains("linux") { return .linux }
        return nil
    }

    /// The command the computer's owner runs once on that computer to turn sandboxes on (Linux's when the platform is not known).
    public static func enableCommand(platform: String?) -> String {
        switch self.platform(of: platform) {
        case .windows: return windowsEnableCommand
        case .macos: return macEnableCommand
        case .linux, nil: return linuxEnableCommand
        }
    }

    /// "Bu cihazda kur" exists for Windows (a WSL2 distro) and macOS (a Lima VM); Linux keeps only its command.
    public static func canInstall(platform: String?) -> Bool {
        let p = self.platform(of: platform)
        return p == .windows || p == .macos
    }

    /// The one-click install is offered when the device cannot run sandboxes yet, is a Windows or macOS
    /// device, the person may manage sandboxes (admin, owner; an unknown role is let through and the
    /// server decides) and the device is not known to be offline (`online` nil: not known).
    public static func showsInstall(_ list: DeviceSandboxList, platform: String?, role: String?, online: Bool?) -> Bool {
        !list.enabled && canManage(role: role) && online != false && canInstall(platform: platform)
    }

    /// The short requirement note under the command.
    public static func enableNote(platform: String?) -> String {
        switch self.platform(of: platform) {
        case .windows:
            return L.t("Komutu PowerShell'de, yönetici olarak değil kendi kullanıcınızla çalıştırın.") + " "
                + L.t("Windows 10 (2004 veya sonrası) ya da Windows 11, WSL2 ve BIOS'ta sanallaştırma gerekir. Komut test ortamlarının duracağı diski sorar; WSL kurulu değilse nasıl kurulacağını söyler.")
        case .macos:
            return L.t("macOS 13 veya sonrası gerekir (Apple Silicon önerilir). Komut Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur; Mac'inizdeki klasörler bu makineye bağlanmaz.")
        case .linux, nil:
            return L.t("Ubuntu 24.04, Debian 12 veya daha yenisi gerekir; test ortamları rootless Podman ile çalışır.")
        }
    }
    /// The capability an agent advertises when its sandbox helper is installed.
    public static let capability = "sandbox"
    /// While one is creating, resetting or deleting, the list is read again this often.
    public static let busyRefreshEvery: TimeInterval = 5
    /// Otherwise this often, while the window is on screen.
    public static let refreshEvery: TimeInterval = 30
    /// The longest name the server takes.
    public static let maxNameLength = 80

    // MARK: where it is offered

    /// "Test ortamları" is offered for a Linux, Windows or macOS device or one whose agent has the sandbox capability (as on the web).
    public static func offered(platform: String?, capabilities: [String] = []) -> Bool {
        capabilities.contains(capability) || self.platform(of: platform) != nil
    }

    public static func offered(_ device: Device?, platform: String? = nil) -> Bool {
        offered(platform: device?.platform ?? platform, capabilities: device?.capabilities ?? [])
    }

    // MARK: roles (viewer < operator < admin < owner)

    static func rank(_ role: String?) -> Int? {
        switch (role ?? "").lowercased() {
        case "viewer": return 0
        case "operator": return 1
        case "admin": return 2
        case "owner": return 3
        default: return nil
        }
    }

    /// Whether the role reaches `least`; an unknown role (not read yet) is let through and the server decides.
    static func allows(_ role: String?, least: Int) -> Bool {
        guard let r = rank(role) else { return true }
        return r >= least
    }

    /// Start and stop: operator and above.
    public static func canStartStop(role: String?) -> Bool { allows(role, least: 1) }
    /// New, reset, delete and the autonomy switch: admin and owner.
    public static func canManage(role: String?) -> Bool { allows(role, least: 2) }

    public static func canRun(_ action: DeviceSandboxAction, role: String?) -> Bool {
        action.needsAdmin ? canManage(role: role) : canStartStop(role: role)
    }

    /// The buttons a sandbox shows for `role`: Başlat or Durdur, then Sıfırla and Sil.
    public static func actions(for s: DeviceSandbox, role: String?) -> [DeviceSandboxAction] {
        var out: [DeviceSandboxAction] = []
        if canStartStop(role: role) { out.append(s.isRunning ? .stop : .start) }
        if canManage(role: role) { out += [.reset, .delete] }
        return out
    }

    /// Whether the button is on: Başlat needs a settled sandbox not in error, Sıfırla a settled one.
    public static func enabled(_ action: DeviceSandboxAction, for s: DeviceSandbox) -> Bool {
        switch action {
        case .start: return s.isSettled && s.state != "error" && !s.isRunning
        case .stop: return s.isRunning
        case .reset: return s.isSettled
        case .delete: return true
        }
    }

    // MARK: paths

    /// "/api/devices/{uuid}/sandboxes"; nil for an id the server would not accept.
    public static func basePath(deviceId: String) -> String? {
        guard let uuid = UUID(uuidString: deviceId) else { return nil }
        return "/api/devices/" + uuid.uuidString.lowercased() + "/sandboxes"
    }

    public static func actionPath(deviceId: String, sandboxId: String, action: DeviceSandboxAction) -> String? {
        guard let base = basePath(deviceId: deviceId), let s = UUID(uuidString: sandboxId) else { return nil }
        return base + "/" + s.uuidString.lowercased() + "/" + action.rawValue
    }

    /// "/api/devices/{uuid}/sandboxes/install".
    public static func installPath(deviceId: String) -> String? {
        basePath(deviceId: deviceId).map { $0 + "/install" }
    }

    /// "/api/devices/{uuid}/sandboxes/install/{taskId}"; nil when either is not a UUID.
    public static func installStatusPath(deviceId: String, taskId: String) -> String? {
        guard let base = installPath(deviceId: deviceId), let t = UUID(uuidString: taskId) else { return nil }
        return base + "/" + t.uuidString.lowercased()
    }

    public static func autonomyPath(sandboxId: String) -> String? {
        guard let s = UUID(uuidString: sandboxId) else { return nil }
        return "/api/sandboxes/" + s.uuidString.lowercased() + "/autonomy"
    }

    /// The usable disks, in the agent's order.
    public static func usable(_ candidates: [DeviceSandboxStorage]) -> [DeviceSandboxStorage] {
        candidates.filter(\.usable)
    }

    // MARK: texts

    /// "Test ortamları — <device>".
    public static func title(device: String) -> String { L.t("Test ortamları") + " — " + device }

    public static func imageText(_ image: String) -> String {
        switch image {
        case "generic-debian": return L.t("Genel (Debian)")
        case "node-lts": return "Node.js LTS"
        case "python": return "Python"
        case "rust": return "Rust"
        default: return image
        }
    }

    public static func stateText(_ state: String) -> String {
        switch state {
        case "running": return L.t("Çalışıyor")
        case "ready": return L.t("Hazır")
        case "stopped": return L.t("Durdu")
        case "creating": return L.t("Oluşturuluyor…")
        case "resetting": return L.t("Sıfırlanıyor…")
        case "deleting": return L.t("Siliniyor…")
        case "error": return L.t("Hata")
        default: return state.isEmpty ? "–" : state
        }
    }

    public static func stateTone(_ state: String) -> DeviceSandboxTone {
        switch state {
        case "running": return .success
        case "ready": return .info
        case "creating", "resetting", "deleting": return .warning
        case "error": return .danger
        default: return .muted
        }
    }

    public static func networkText(_ network: String) -> String {
        network == "packages" ? L.t("İnternet: yalnızca paket kurulumu") : L.t("İnternet: kapalı")
    }

    /// "Yapay zekâ (<Client>)" for an AI client signed in over OAuth, "Yapay zekâ (API anahtarı)"
    /// for an API key, "Bir ekip üyesi" for a person.
    public static func creatorText(_ actor: String) -> String {
        if actor.hasPrefix("oauth:") {
            let client = String(actor.dropFirst("oauth:".count))
            let shown = client.prefix(1).uppercased() + client.dropFirst()
            return shown.isEmpty ? L.t("Yapay zekâ") : L.t("Yapay zekâ") + " (" + shown + ")"
        }
        if actor.hasPrefix("token:") { return L.t("Yapay zekâ (API anahtarı)") }
        if actor.hasPrefix("user:") { return L.t("Bir ekip üyesi") }
        return actor
    }

    /// "Oluşturan: Bir ekip üyesi · 3 gün önce"; nil when neither is known.
    public static func originText(_ s: DeviceSandbox, now: Date = Date()) -> String? {
        var parts: [String] = []
        if let by = s.createdBy { parts.append(L.f("Oluşturan: {0}", creatorText(by))) }
        if let at = s.createdAt { parts.append(FleetText.ago(at, now: now)) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// "2 GB", "1,5 GB" from MB.
    public static func gbText(memoryMb: Int) -> String {
        Sizes.number(Double(memoryMb) / 1024, digits: 1) + " GB"
    }

    public static func cpuText(_ s: DeviceSandbox) -> String {
        L.f("{0} CPU", Sizes.number(s.limits.cpus, digits: 1))
    }

    /// "1,2 GB / 20 GB"; "— / 20 GB" when the use is not known.
    public static func diskText(_ s: DeviceSandbox) -> String {
        let used = s.diskUsedBytes.map { Sizes.bytes(UInt64(max(0, $0))) } ?? "—"
        return used + " / " + String(s.limits.diskGb) + " GB"
    }

    /// "2 / 3 test ortamı kullanılıyor".
    public static func quotaText(_ q: DeviceSandboxQuota) -> String {
        L.f("{0} / {1} test ortamı kullanılıyor", q.used, q.count)
    }

    /// "ortam başına en çok 20 GB".
    public static func quotaDiskText(_ q: DeviceSandboxQuota) -> String {
        L.f("ortam başına en çok {0} GB", q.diskGb)
    }

    /// The autonomy switch's title and its explanation.
    public static func autonomyTitle(_ s: DeviceSandbox) -> String {
        s.autonomous ? L.t("Yapay zekâ bu ortamda onaysız komut çalıştırabilir") : L.t("Her komut için onay sorulur")
    }

    public static func autonomyText(_ s: DeviceSandbox, canChange: Bool) -> String {
        let base = s.autonomous
            ? L.t("Yalnızca bu ortamın içinde. Bilgisayarın dosyalarına erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister.")
            : L.t("Açarsanız yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırır.")
        return canChange ? base : base + " " + L.t("Bunu yalnızca yöneticiler değiştirebilir.")
    }

    /// "/data · 120 GB boş".
    public static func storageText(_ c: DeviceSandboxStorage) -> String {
        c.mountPoint + " · " + L.f("{0} boş", Sizes.bytes(UInt64(max(0, c.freeBytes))))
    }

    /// "<device> üzerinde, yalıtılmış bir Linux ortamı".
    public static func createSubtitle(device: String) -> String {
        L.f("{0} üzerinde, yalıtılmış bir Linux ortamı", device)
    }

    public static var subtitle: String { L.t("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar.") }
    public static var notEnabledTitle: String { L.t("Bu bilgisayarda test ortamları henüz açık değil") }
    public static var notEnabledText: String {
        L.t("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır. Açmak için bilgisayarın sahibi bir kez şu komutu çalıştırır:")
    }
    /// Above "Bu cihazda kur" (instead of notEnabledText, which leads to the command).
    public static var notEnabledInstallText: String {
        L.t("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır. Bu cihaza tek tıkla kurabilirsiniz.")
    }

    // MARK: the one-click install (Windows and macOS devices)

    /// The install task is read again this often while it runs (and the list while one is followed).
    public static let installPollEvery: TimeInterval = 10
    /// How many of the output's last lines a failed install shows.
    public static let installTailLines = 15

    public static var installButtonText: String { L.t("Bu cihazda kur") }
    public static var installConfirmTitle: String { L.t("Test ortamları bu cihaza kurulsun mu?") }

    public static func installConfirmText(platform: String?) -> String {
        self.platform(of: platform) == .macos
            ? L.t("WECOMMANDER gerekirse Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur (Ubuntu ve Podman indirilir, birkaç GB). Mac'inizdeki klasörler bu makineye bağlanmaz. 10–20 dakika sürebilir.")
            : L.t("WECOMMANDER kendi WSL2 dağıtımını en çok boş alanı olan diske kurar ve içine Ubuntu ile Podman indirir (yaklaşık 1–2 GB). Windows sürücüleri bu dağıtıma bağlanmaz. Gerekirse WSL ayarlarında cgroup v2 açılır ve WSL yeniden başlatılır. 10–20 dakika sürebilir.")
    }

    public static var installConfirmButton: String { L.t("Kur") }
    /// The line above the command when the one-click install is offered.
    public static var installManualText: String { L.t("Ya da bu komutu cihazda kendiniz çalıştırın:") }

    /// "Kuruluyor… 3 dk": whole minutes since the install started (never negative).
    public static func installRunningText(elapsed: TimeInterval) -> String {
        let minutes = elapsed.isFinite ? Int(max(0, (elapsed / 60).rounded(.down))) : 0
        return L.f("Kuruluyor… {0} dk", minutes)
    }

    public static var installSucceededText: String { L.t("Kurulum tamamlandı. Uygulama birkaç dakika içinde test ortamlarını gösterecek.") }
    public static var installFailedText: String { L.t("Kurulum tamamlanamadı.") }
    public static var installRetryText: String { L.t("Tekrar dene") }
    public static var installTaskLostText: String { L.t("Kurulum görevi bulunamadı (ajan yeniden başlamış olabilir). Tekrar deneyin.") }
    public static var wslMissingText: String {
        L.t("WSL bu bilgisayarda kurulu değil. Yönetici olarak açılmış PowerShell'de 'wsl --install --no-distribution' çalıştırıp bilgisayarı yeniden başlatın, sonra tekrar deneyin.")
    }

    /// The installer's last `lines` lines, trailing blank ones left out ("" for none); CRLF and CR read as line ends.
    public static func outputTail(_ output: String?, lines: Int = installTailLines) -> String {
        guard lines > 0 else { return "" }
        var text = (output ?? "").replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        while let last = text.last, last == "\n" || last == " " || last == "\t" { text.removeLast() }
        if text.isEmpty { return "" }
        let all = text.components(separatedBy: "\n")
        return all.suffix(lines).joined(separator: "\n")
    }

    /// The Windows installer said WSL itself is missing ("wsl_missing" in its output or error).
    public static func isWslMissing(output: String?, error: String? = nil) -> Bool {
        (output ?? "").lowercased().contains("wsl_missing") || (error ?? "").lowercased().contains("wsl_missing")
    }

    /// The agent no longer knows the task (422 "task not found", e.g. after it restarted).
    public static func isTaskLost(_ e: Error) -> Bool {
        guard let g = e as? GatewayError, g.kind == .http, g.status == 422 || g.status == 404 else { return false }
        return g.code.lowercased().contains("task not found") || (g.serverMessage ?? "").lowercased().contains("task not found")
            || g.code == "task_not_found"
    }

    /// A failed status read that ends the wait: the server refused it for good (400/403/404/422).
    /// Network trouble, 409 (offline for a moment), 429 and 5xx are tried again on the next round.
    public static func installReadIsFinal(_ e: Error) -> Bool {
        guard let g = e as? GatewayError, g.kind == .http else { return false }
        return (400..<500).contains(g.status) && g.status != 409 && g.status != 429
    }

    /// The left menu's note for a device type without sandboxes (Android, unknown).
    public static var unsupportedText: String { L.t("Test ortamları bu cihaz türünde desteklenmiyor.") }
    public static var fullText: String { L.t("Planınızın sınırına ulaştınız; yenisi için birini silin ya da planınızı yükseltin.") }
    public static var emptyText: String { L.t("Bu cihazda henüz test ortamı yok.") }
    public static var emptyAdminText: String {
        L.t("Yeni bir test ortamı oluşturabilir ya da yapay zekâdan isteyebilirsiniz; yapay zekânın isteği onayınıza gelir.")
    }
    public static var isolationText: String { L.t("Ortamlar bilgisayarınızın dosyalarını görmez; içinde ne çalışırsa yalnızca o ortamı etkiler.") }
    public static var createIsolationText: String {
        L.t("Ortam bilgisayarınızın dosyalarını görmez. İçinde ne çalışırsa yalnızca bu ortamı etkiler; istediğiniz an sıfırlayabilir ya da silebilirsiniz.")
    }
    public static var noStorageText: String {
        L.t("Hazırlanmış bir disk yok. Bilgisayarın sahibi kurulum komutunu --storage ile bir disk göstererek çalıştırmalı.")
    }
    public static var createdText: String { L.t("Test ortamı oluşturuldu. Başlatınca kullanılabilir.") }

    // MARK: errors

    /// A failed request in words.
    public static func error(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch g.code {
        case "sandbox_not_enabled": return notEnabledTitle + "."
        case "sandbox_limit_reached": return fullText
        case "sandbox_disk_limit": return L.t("Bu boyut planınızın ortam başına disk sınırını aşıyor; daha küçük bir boyut seçin.")
        case "sandbox_not_found": return L.t("Bu test ortamı bulunamadı; listeyi yenileyin.")
        case "install_not_supported": return L.t("Bu cihazda tek tıkla kurulum yapılamıyor; komutu cihazda kendiniz çalıştırın.")
        case "already_enabled": return L.t("Test ortamları bu cihazda zaten açık.")
        case "device_offline": return L.t("Cihaz çevrimdışı.")
        case "device_not_found": return L.t("Cihaz bulunamadı.")
        case "invalid_request": return L.t("İstek geçersiz.")
        default: break
        }
        switch g.status {
        case 403: return L.t("Rolün buna yetmiyor.")
        case 409: return L.t("Cihaz çevrimdışı.")
        case 422:
            let message = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !message.isEmpty { return message }
            let detail = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
            return detail.isEmpty ? g.message : detail
        default:
            return g.message
        }
    }

    /// The device has no sandbox capability after all (409 `sandbox_not_enabled`).
    public static func isNotEnabled(_ e: Error) -> Bool {
        (e as? GatewayError)?.code == "sandbox_not_enabled"
    }

    // MARK: tolerant decoding (a field missing or of another type is nil)

    static func decodeText<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> String? {
        guard let s = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    static func decodeNumber<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> Double? {
        if let d = (try? c.decodeIfPresent(Double.self, forKey: key)) ?? nil, d.isFinite { return d }
        if let s = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil,
           let d = Double(s.trimmingCharacters(in: .whitespaces)), d.isFinite { return d }
        return nil
    }

    static func decodeInt<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> Int? {
        guard let d = decodeNumber(c, key), d >= 0, d < 1e12 else { return nil }
        return Int(d)
    }

    /// The items of a list that decode; a broken item is skipped, not the whole list.
    static func decodeItems<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> [DeviceSandbox] {
        guard let raw = (try? c.decodeIfPresent([SandboxLenient<DeviceSandbox>].self, forKey: key)) ?? nil else { return [] }
        return raw.compactMap(\.value)
    }

    static func decodeStorage<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> [DeviceSandboxStorage] {
        guard let raw = (try? c.decodeIfPresent([SandboxLenient<DeviceSandboxStorage>].self, forKey: key)) ?? nil else { return [] }
        return raw.compactMap(\.value)
    }

    /// The answer of GET …/sandboxes from JSON data (the tests, and anything not from GatewayClient).
    public static func parse(_ data: Data) throws -> DeviceSandboxList {
        try JSONDecoder().decode(DeviceSandboxList.self, from: data)
    }

    public static func parseInstallStart(_ data: Data) throws -> DeviceSandboxInstallStart {
        try JSONDecoder().decode(DeviceSandboxInstallStart.self, from: data)
    }

    public static func parseInstallStatus(_ data: Data) throws -> DeviceSandboxInstallStatus {
        try JSONDecoder().decode(DeviceSandboxInstallStatus.self, from: data)
    }

    public static func parseStorage(_ data: Data) throws -> [DeviceSandboxStorage] {
        try JSONDecoder().decode(DeviceSandboxStorageList.self, from: data).candidates
    }
}

/// One item that decodes or is nil.
private struct SandboxLenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// What GET …/sandboxes/storage answered.
struct DeviceSandboxStorageList: Decodable {
    let candidates: [DeviceSandboxStorage]

    enum CodingKeys: String, CodingKey { case candidates }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        candidates = DeviceSandboxes.decodeStorage(c, .candidates)
    }
}

extension GatewayClient {
    /// The device's sandboxes, or `enabled:false` when its agent has no sandbox helper.
    public func sandboxes(token: String, deviceId: String) async throws -> DeviceSandboxList {
        guard let base = DeviceSandboxes.basePath(deviceId: deviceId) else { throw Self.invalidRequest }
        let json = try await sendJSON("GET", base, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return try decode(DeviceSandboxList.self, json)
    }

    /// The disks a new sandbox may go on (all of them; DeviceSandboxes.usable picks the usable ones).
    public func sandboxStorage(token: String, deviceId: String) async throws -> [DeviceSandboxStorage] {
        guard let base = DeviceSandboxes.basePath(deviceId: deviceId) else { throw Self.invalidRequest }
        let json = try await sendJSON("GET", base + "/storage", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return try decode(DeviceSandboxStorageList.self, json).candidates
    }

    /// Creates a sandbox (admin).
    public func createSandbox(token: String, deviceId: String, draft: DeviceSandboxDraft) async throws {
        guard let base = DeviceSandboxes.basePath(deviceId: deviceId), draft.canSubmit else { throw Self.invalidRequest }
        let answer = try await sendJSON("POST", base, token: token, body: draft.body)
        try Self.checkSandboxAnswer(answer)
    }

    /// Starts or stops (operator), resets or deletes (admin) a sandbox.
    public func sandboxAction(token: String, deviceId: String, sandboxId: String, action: DeviceSandboxAction) async throws {
        guard let path = DeviceSandboxes.actionPath(deviceId: deviceId, sandboxId: sandboxId, action: action) else {
            throw Self.invalidRequest
        }
        let answer = try await sendJSON("POST", path, token: token, body: [:])
        try Self.checkSandboxAnswer(answer)
    }

    /// Lets AI run commands inside the sandbox without a per-call approval, or not (admin).
    public func setSandboxAutonomy(token: String, sandboxId: String, autonomy: String) async throws {
        guard let path = DeviceSandboxes.autonomyPath(sandboxId: sandboxId), ["ask", "inside_sandbox"].contains(autonomy) else {
            throw Self.invalidRequest
        }
        _ = try await sendJSON("PUT", path, token: token, body: ["autonomy": autonomy])
    }

    /// Starts the one-click sandbox install on a Windows or macOS device (admin; the click is the approval).
    /// 409 device_offline / install_not_supported / already_enabled; 422 the agent's own sentence.
    public func startSandboxInstall(token: String, deviceId: String) async throws -> DeviceSandboxInstallStart {
        guard let path = DeviceSandboxes.installPath(deviceId: deviceId) else { throw Self.invalidRequest }
        let json = try await sendJSON("POST", path, token: token, body: [:])
        return try decode(DeviceSandboxInstallStart.self, json)
    }

    /// How the install task is going (admin); 422 "task not found" when the agent no longer knows it.
    public func sandboxInstallStatus(token: String, deviceId: String, taskId: String) async throws -> DeviceSandboxInstallStatus {
        guard let path = DeviceSandboxes.installStatusPath(deviceId: deviceId, taskId: taskId) else { throw Self.invalidRequest }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        return try decode(DeviceSandboxInstallStatus.self, json)
    }

    /// A 200 with `ok:false` (or `data.ok` false) is a refusal in the agent's words.
    static func checkSandboxAnswer(_ value: Any?) throws {
        let json = value as? [String: Any]
        let data = json?["data"] as? [String: Any]
        guard (json?["ok"] as? Bool) == false || (data?["ok"] as? Bool) == false else { return }
        let why = DeviceProcesses.text(json?["message"]) ?? DeviceProcesses.text(json?["error"])
            ?? DeviceProcesses.text(data?["error"]) ?? L.t("İşlem yapılamadı.")
        throw DeviceContainerActionError(message: why)
    }
}
