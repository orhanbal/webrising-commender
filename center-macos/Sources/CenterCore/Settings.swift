import Foundation

public struct CenterSettings: Codable, Equatable {
    public static let defaultServer = "https://wecommander.app"

    public var server: String = CenterSettings.defaultServer
    /// macOS notification with Onayla / Reddet for each new request.
    public var notifications: Bool = true
    /// The one-time "notifications are ready" notification was shown; it makes
    /// macOS ask for permission right after sign-in.
    public var notificationIntroShown: Bool = false
    /// Also open the panel when a new request arrives. Off by default: the
    /// notification is enough. The panel still opens when notifications can
    /// not be shown (denied in macOS or turned off here).
    public var openPanelOnRequest: Bool = false
    /// "Ajan çalışsın": keep the agent on this Mac running, starting it again
    /// when it stops. Switched off, the agent is stopped and stays off.
    public var agentKeepRunning: Bool = true
    /// Interface language code ("en", "de"…); nil follows the system language.
    public var language: String?
    /// Servers shown live in the menu bar (host ids).
    public var watchedHosts: [String] = []
    /// The person chose the watched servers (else the first few are watched).
    public var watchChosen: Bool = false
    /// The newest "Yenilikler" entry already shown (ReleaseNotes); nil: none yet.
    public var lastSeenNotes: String?
    /// The getting-started tutorial's step (Tutorial; 0: not started yet).
    public var tutorialStep: Int = 0
    /// The tutorial was turned off (Settings, or the card's "Öğreticiyi kapat").
    public var tutorialOff: Bool = false
    /// Local AI operation log (AiOperationLog): copy the workspace's audit trail into
    /// `aiLogFolder` on this computer. Off by default; local to this computer.
    public var aiLogEnabled: Bool = false
    /// The chosen folder's path; nil until one is chosen.
    public var aiLogFolder: String?
    /// Days the daily log files are kept; 0 keeps them forever ("Süresiz").
    public var aiLogRetentionDays: Int = AiOperationLog.defaultRetentionDays
    /// "Alarm bildirimleri": a notification on this Mac when a server alert
    /// opens or resolves (AlertMonitor). On by default.
    public var monitorAlerts: Bool = true
    /// İzleme history: a CSV line a minute per device in `aiLogFolder`
    /// (FleetHistory). Off by default; local to this computer.
    public var monitorHistoryEnabled: Bool = false
    /// The last remote update request (its update_requested_at) this app acted
    /// on, so a request starts the update at most once (RemoteUpdate).
    public var remoteUpdateHandled: String?
    /// İzleme's chosen chip (FleetFilter's raw value); nil: "Tümü".
    public var fleetFilter: String?
    /// The main window's menu: "simple" (Basit) or "expert" (Uzman); nil:
    /// settings from before the switch existed, which is Uzman (ViewMode.of).
    public var viewMode: String?
    /// "Otomatik güncelle": install a newer app (with its agent) by itself
    /// while the Mac is idle (AutoUpdatePolicy). On by default.
    public var autoUpdate: Bool = true
    /// The build the last automatic update tried, and when, so a failing one
    /// is not retried every minute.
    public var autoUpdateTriedBuild: Int?
    public var autoUpdateTriedAt: Date?

    public init() {}

    enum CodingKeys: String, CodingKey { case server, notifications, notificationIntroShown, openPanelOnRequest, agentKeepRunning, language, watchedHosts, watchChosen, lastSeenNotes, tutorialStep, tutorialOff, aiLogEnabled, aiLogFolder, aiLogRetentionDays, monitorAlerts, monitorHistoryEnabled, remoteUpdateHandled, fleetFilter, viewMode, autoUpdate, autoUpdateTriedBuild, autoUpdateTriedAt }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        server = try c.decodeIfPresent(String.self, forKey: .server) ?? CenterSettings.defaultServer
        notifications = try c.decodeIfPresent(Bool.self, forKey: .notifications) ?? true
        notificationIntroShown = try c.decodeIfPresent(Bool.self, forKey: .notificationIntroShown) ?? false
        openPanelOnRequest = try c.decodeIfPresent(Bool.self, forKey: .openPanelOnRequest) ?? false
        agentKeepRunning = try c.decodeIfPresent(Bool.self, forKey: .agentKeepRunning) ?? true
        language = try c.decodeIfPresent(String.self, forKey: .language)
        watchedHosts = try c.decodeIfPresent([String].self, forKey: .watchedHosts) ?? []
        watchChosen = try c.decodeIfPresent(Bool.self, forKey: .watchChosen) ?? false
        lastSeenNotes = try c.decodeIfPresent(String.self, forKey: .lastSeenNotes)
        tutorialStep = try c.decodeIfPresent(Int.self, forKey: .tutorialStep) ?? 0
        tutorialOff = try c.decodeIfPresent(Bool.self, forKey: .tutorialOff) ?? false
        aiLogEnabled = try c.decodeIfPresent(Bool.self, forKey: .aiLogEnabled) ?? false
        aiLogFolder = try c.decodeIfPresent(String.self, forKey: .aiLogFolder)
        aiLogRetentionDays = try c.decodeIfPresent(Int.self, forKey: .aiLogRetentionDays) ?? AiOperationLog.defaultRetentionDays
        monitorAlerts = try c.decodeIfPresent(Bool.self, forKey: .monitorAlerts) ?? true
        monitorHistoryEnabled = try c.decodeIfPresent(Bool.self, forKey: .monitorHistoryEnabled) ?? false
        remoteUpdateHandled = try c.decodeIfPresent(String.self, forKey: .remoteUpdateHandled)
        fleetFilter = try c.decodeIfPresent(String.self, forKey: .fleetFilter)
        viewMode = try c.decodeIfPresent(String.self, forKey: .viewMode)
        autoUpdate = try c.decodeIfPresent(Bool.self, forKey: .autoUpdate) ?? true
        autoUpdateTriedBuild = try c.decodeIfPresent(Int.self, forKey: .autoUpdateTriedBuild)
        autoUpdateTriedAt = try c.decodeIfPresent(Date.self, forKey: .autoUpdateTriedAt)
    }
}

public struct SettingsStore {
    public let directory: URL
    public init(directory: URL) { self.directory = directory }

    private var file: URL { directory.appendingPathComponent("settings.json") }

    /// The settings, and whether they existed (first run enables start at login).
    public func load() -> (settings: CenterSettings, existed: Bool) {
        guard let data = try? Data(contentsOf: file) else { return (CenterSettings(), false) }
        return ((try? JSONDecoder().decode(CenterSettings.self, from: data)) ?? CenterSettings(), true)
    }

    public func save(_ settings: CenterSettings) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(settings).write(to: file, options: .atomic)
    }

    /// ~/Library/Application Support/WECOMMANDER Center
    public static var defaultDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("WECOMMANDER Center", isDirectory: true)
    }
}
