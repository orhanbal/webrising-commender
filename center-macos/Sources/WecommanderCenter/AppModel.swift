import AppKit
import CenterCore
import CryptoKit
import Foundation

enum Phase { case signedOut, linking, signedIn }

/// A decision made in this app (Onaylar → "Son kararların"); kept in memory for this run only.
struct RecentDecision: Identifiable, Equatable {
    let id: String
    let title: String
    let place: String
    let approved: Bool
    let date: Date
}

/// The Management Center state: signs in through the browser, keeps pending
/// approvals, devices and autonomous mode in sync every few seconds, posts a
/// notification with Onayla / Reddet for each new request. Same behaviour as
/// the Windows app. Everything runs on the main actor.
@MainActor
final class AppModel: ObservableObject {
    private static let syncEvery: TimeInterval = 4

    @Published private(set) var settings: CenterSettings
    /// settings.json was there at start (false: first start after installing; WhatsNew.swift).
    private(set) var settingsExisted = true
    @Published private(set) var token: String?
    @Published private(set) var me: CenterMe?
    @Published private(set) var pending: [ApprovalRequest] = []
    @Published private(set) var devices: [Device] = []
    @Published private(set) var autonomy: [AutonomyItem] = []
    /// İşlemler (OperationsWindow.swift): UNKNOWN / INTERRUPTED operations of the last 24 hours,
    /// the count on Onaylar; read every 30 seconds while signed in.
    @Published private(set) var operationAttention = 0
    private var lastOperations = Date.distantPast
    private var operationsFetching = false
    /// Öneriler (RemediationsWindow.swift): AI remediation proposals waiting for a decision, the
    /// count on Onaylar; read every 30 seconds while signed in. A new pending proposal and the end
    /// of one this app saw running are notified (the server pushes the same events to phones).
    @Published private(set) var remediationPending = 0
    private var lastRemediations = Date.distantPast
    private var remediationsFetching = false
    /// The states of the last read; nil before the first one after sign-in.
    private var remediationStates: [String: String]?
    /// Of `remediationPending`: the remediation proposals and the AI device-removal proposals (DeviceRemovals).
    private var proposalPending = 0
    private var removalPending = 0
    /// The removal proposals already seen pending; nil before the first read after sign-in.
    private var removalsKnown: Set<String>?
    @Published var error: String?
    /// Onaylar → "Son kararların": the requests decided in this app since it started, newest first.
    @Published private(set) var recentDecisions: [RecentDecision] = []
    @Published private(set) var lastSync: Date?
    @Published private(set) var link: (id: String, secret: String, url: String, deadline: Date)?
    @Published private(set) var notificationState = "authorized"
    @Published private(set) var busy = false
    @Published var now = Date()
    /// The WECOMMANDER agent on this Mac (nil until first read).
    @Published private(set) var agent: AgentStatus?
    @Published private(set) var agentBusy = false
    /// Installed agent version ("1.0.58"), read every few minutes.
    @Published private(set) var agentVersion: String?
    private var lastVersionCheck = Date.distantPast
    /// Newest published agent build (the N of 1.0.N), checked every 6 hours.
    @Published private(set) var latestAgentBuild: Int?
    private var lastReleaseCheck = Date.distantPast
    private var announcedBuild: Int?
    var agentUpdateAvailable: Bool {
        isEmbedded ? AppUpdate.isNewer(latestApp, than: appBuild) : AgentUpdate.isNewer(latestAgentBuild, than: agentVersion)
    }

    /// The agent inside the app (Contents/MacOS/webrising-commender).
    let embedded = EmbeddedAgent.forThisApp()
    /// This build carries the agent and runs it itself.
    var isEmbedded: Bool { embedded.available }
    /// This app's build (the N of 1.0.N), or nil in a developer build.
    let appBuild: Int? = AgentUpdate.build(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String)
    @Published private(set) var latestApp: AppUpdate.Release?
    @Published private(set) var pairing = false
    @Published private(set) var updating = false
    /// Terminals open in this app (set by the app delegate): an automatic update waits while any is.
    var openTerminals: @MainActor () -> Int = { 0 }
    @Published private(set) var updateMessage: String?
    /// How far the app update is (0–1) while it runs; nil before anything is measured.
    @Published private(set) var updateProgress: Double?
    private var embeddedReady = false
    private var lastPairAttempt = Date.distantPast
    private var announcedApp: Int?

    private let agentControl = AgentControl(uid: getuid(), home: NSHomeDirectory(), runner: ProcessRunner())
    private var watchdog = AgentWatchdog()
    private var lastAgentCheck = Date.distantPast

    let notifier = Notifier()
    /// Settings → Kayıtlar: the local AI operation log (AiLogRecorder.swift).
    let aiLog = AiLogRecorder()
    /// İzleme: live health of the account's devices, alerts and history (FleetMonitor.swift).
    let fleet = FleetMonitor()
    /// Canlı Akış (LiveActivityView.swift): the AI's tool calls as they happen.
    let live = LiveActivityMonitor()
    /// Alarmlar (AlertsPage.swift): the server's alerts, read every 30 s (AlertMonitor.swift).
    let alerts = AlertMonitor()
    /// İzleme opened from an alert: the search the page starts with (FleetPage reads and clears it).
    var fleetFocus: String?
    /// Uç noktalar opened from an endpoint alert: the check whose details open (EndpointsPage reads and clears it).
    var endpointFocus: String?
    /// Opens the main window on Alarmlar (set by AppDelegate).
    var showAlerts: (() -> Void)?
    /// "Güncelle" (FleetPage.swift): the device(s) waiting for confirmation, the
    /// last result, and the devices whose request is being sent.
    @Published var updateConfirm: FleetUpdateTarget?
    @Published var updateOutcome: FleetUpdateOutcome?
    @Published var updatesInFlight = Set<String>()
    /// This Mac's own device id (the embedded agent's agent.json), read once per pairing.
    private var ownDeviceId: String?
    private var linkWatch = AgentLinkWatch()
    /// Whether the server sees this Mac's agent connected (not only running).
    @Published private(set) var agentLink: AgentLinkState = .unknown
    private var lastRemoteReleaseCheck = Date.distantPast
    private var remoteReleaseChecking = false
    var onChange: (() -> Void)?
    /// Opens Onaylar in the main window, or its sign-in page when signed out (set by AppDelegate;
    /// the name is from the old menu bar panel).
    var showPanel: (() -> Void)?

    private let store = SettingsStore(directory: SettingsStore.defaultDirectory)
    private var seen = Set<String>()
    /// Requests this app approved or denied, so they are not announced as
    /// "decided elsewhere" when they leave the pending list.
    private var decidedHere = Set<String>()
    private var syncing = false
    private var timer: Timer?
    private var linkStartedName = ""

    var phase: Phase { token != nil ? .signedIn : link != nil ? .linking : .signedOut }

    /// The app is usable only with a signed-in account: without one the
    /// window shows just its welcome screen and the menu bar only sign-in and
    /// quit. CI's UI checks (no account) turn the gate off.
    var unlocked: Bool { phase == .signedIn || Self.debugNoAccountGate }
    static let debugNoAccountGate = ProcessInfo.processInfo.environment["WECOMMANDER_DEBUG_NO_ACCOUNT_GATE"] == "1"
    var notificationsBlocked: Bool { settings.notifications && notifier.blocked }
    var gateway: GatewayClient { GatewayClient(baseURL: settings.server) }

    init() {
        let (loaded, existed) = store.load()
        settings = loaded
        settingsExisted = existed
        // WECOMMANDER_LANGUAGE overrides the setting (CI screenshots per language).
        L.use(L.resolve(ProcessInfo.processInfo.environment["WECOMMANDER_LANGUAGE"] ?? loaded.language))
        token = Keychain.load(server: loaded.server)
        // Basit for a new install, Uzman for one that was already in use (PlainLanguage.swift).
        if settings.viewMode == nil {
            settings.viewMode = ViewMode.initial(settingsExisted: existed, signedIn: token != nil).rawValue
        }
        if !existed || loaded.viewMode == nil {
            try? store.save(settings)
        }
        if !existed {
            LoginItem.set(true) // first start: come back after each sign-in
        }
    }

    /// Basit or Uzman (the sidebar's switch and Ayarlar → Görünüm).
    var viewMode: ViewMode { ViewMode.of(settings.viewMode) }

    func setViewMode(_ mode: ViewMode) {
        guard mode != viewMode else { return }
        settings.viewMode = mode.rawValue
        saveSettings()
        publish()
    }

    func start() {
        notifier.onDecision = { [weak self] id, device, approve in
            Task { await self?.decideFromNotification(id: id, device: device, approve: approve) }
        }
        notifier.onOpen = { [weak self] in self?.showPanel?() }
        notifier.onOpenAlerts = { [weak self] in self?.showAlerts?() }
        notifier.onOpenRemediation = { [weak self] id in
            guard let self else { return }
            RemediationsWindows.show(app: self, focus: id.isEmpty ? nil : id)
        }
        notifier.onStateChange = { [weak self] in
            guard let self else { return }
            self.notificationState = self.notifier.state
            self.publish()
        }
        notifier.start()
        if settings.notifications { notifier.requestPermission() }
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.tick() }
        }
        Task { await tick() }
        Task { await startEmbedded() }
    }

    private func publish() {
        onChange?()
    }

    // MARK: polling

    private func tick() async {
        now = Date()
        publish()
        if Date().timeIntervalSince(lastAgentCheck) >= 10 { await checkAgent() }
        aiLog.tick(settings: settings, token: token, centerId: me?.centerId)
        fleet.tick(settings: settings, token: token, notifier: notifier)
        alerts.tick(settings: settings, token: token, notifier: notifier)
        live.tick(visible: fleet.windowVisible(), server: settings.server, token: token)
        if token != nil, !operationsFetching, Date().timeIntervalSince(lastOperations) >= ApprovedOperations.badgeEvery {
            lastOperations = Date()
            Task { await refreshOperationAttention() }
        }
        if token != nil, !remediationsFetching, Date().timeIntervalSince(lastRemediations) >= Remediations.badgeEvery {
            lastRemediations = Date()
            Task { await refreshRemediations() }
        }
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }
        notifier.refresh()
        if link != nil { await pollLink() }
        else if token != nil, Date().timeIntervalSince(lastSync ?? .distantPast) >= syncInterval { await sync() }
    }

    func requestSync() { lastSync = nil }

    /// The count on Onaylar. A failed read keeps the last count (the list window shows the error).
    func refreshOperationAttention() async {
        guard let token, !operationsFetching else { return }
        operationsFetching = true
        defer { operationsFetching = false }
        lastOperations = Date()
        guard let items = try? await gateway.approvedOperations(token: token) else { return }
        guard self.token != nil else { return }
        operationAttention = ApprovedOperations.attentionCount(items, now: Date())
        publish()
    }

    /// The İşlemler window just read the whole list: the badge follows it.
    func noteOperations(_ items: [ApprovedOperation]) {
        operationAttention = ApprovedOperations.attentionCount(items, now: Date())
        publish()
    }

    /// The count on Onaylar and the notifications of Öneriler. A failed read (also an older server
    /// without proposals) keeps the last count; the window shows the error.
    func refreshRemediations() async {
        guard let token, !remediationsFetching else { return }
        remediationsFetching = true
        defer { remediationsFetching = false }
        lastRemediations = Date()
        if let page = try? await gateway.deviceRemovals(token: token), self.token != nil { noteRemovals(page) }
        guard let list = try? await gateway.remediations(token: token) else { return }
        guard self.token != nil else { return }
        noteRemediations(list)
    }

    /// A read of the device-removal proposals: the count joins Öneriler's and a new one is notified.
    func noteRemovals(_ page: DeviceRemovalPage) {
        let now = Date()
        removalPending = page.pendingCount
        remediationPending = proposalPending + removalPending
        let fresh = DeviceRemovals.fresh(known: removalsKnown ?? [], items: page.items, now: now)
        removalsKnown = Set(page.pending(now: now).map(\.id))
        if settings.notifications {
            for item in fresh.prefix(5) { notifier.showDeviceRemoval(item) }
        }
        publish()
    }

    /// A read of the whole list (here or in the Öneriler window): the count follows it and what is new is notified.
    func noteRemediations(_ list: RemediationList) {
        let now = Date()
        proposalPending = list.pendingCount
        remediationPending = proposalPending + removalPending
        let notices = Remediations.notices(known: remediationStates ?? [:], items: list.items, now: now)
        remediationStates = Remediations.states(list.items, now: now)
        if settings.notifications {
            for notice in notices.prefix(5) { notifier.showRemediation(notice) }
        }
        publish()
    }

    /// "Günlüğü sıfırla" on a device card; İzleme and Cihazlar read again afterwards.
    func resetOperationJournal(deviceId: String) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        try await gateway.resetOperationJournal(token: token, deviceId: deviceId)
        requestSync()
    }

    /// "Eski kaydı kaldır" on an old record of a re-enrolled machine; İzleme and Cihazlar read again afterwards.
    func removeOldRecord(deviceId: String) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        try await gateway.revokeDevice(token: token, deviceId: deviceId)
        requestSync()
    }

    /// Every 3 seconds while a device updates (its progress bar moves), otherwise every 4.
    private var syncInterval: TimeInterval {
        UpdateProgressText.runningCount(devices) > 0 ? UpdateProgressText.refreshEvery : Self.syncEvery
    }

    func sync() async {
        guard let token else { return }
        let gateway = self.gateway
        do {
            if me == nil { me = try await gateway.me(token: token) }
            showIntroOnce()
            async let p = gateway.pending(token: token)
            async let d = gateway.devices(token: token)
            async let a = gateway.autonomy(token: token)
            let (newPending, newDevices, newAutonomy) = try await (p, d, a)
            let previousItems = Dictionary(pending.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            let previous = Set(previousItems.keys)
            pending = newPending.sorted { $0.createdAt < $1.createdAt }
            devices = newDevices
            autonomy = newAutonomy
            error = nil
            lastSync = Date()
            checkRemoteUpdate()

            // Decided elsewhere (panel, dashboard, another center) or expired:
            // the request notification goes, and a short one says where it
            // was decided ("macOS'tan onaylandı").
            let vanished = previous.subtracting(newPending.map(\.id))
            notifier.remove(Array(vanished))
            announceDecidedElsewhere(vanished.compactMap { previousItems[$0] }, token: token)

            let fresh = newPending.filter { seen.insert($0.id).inserted }
            if !fresh.isEmpty {
                if settings.notifications {
                    let names = Dictionary(newDevices.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
                    for item in fresh.prefix(5) {
                        notifier.showApproval(item, device: item.placeName(names))
                    }
                }
                // Only the notification by default; Onaylar opens in the main window
                // when asked for, or when no notification can be shown.
                if settings.openPanelOnRequest || notificationsBlocked || !settings.notifications {
                    showPanel?()
                }
            }
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError {
            error = e.message
        } catch {
            self.error = error.localizedDescription
            ErrorReporter.record(error, "AppModel.sync")
        }
        publish()
    }

    private func announceDecidedElsewhere(_ items: [ApprovalRequest], token: String) {
        let others = items.filter { decidedHere.remove($0.id) == nil }
        guard settings.notifications, !others.isEmpty else { return }
        let gateway = self.gateway
        for item in others.prefix(5) {
            let device = placeName(item)
            let what = item.summary.isEmpty ? Texts.kindLabel(item.actionKind) : item.summary
            Task { [weak self] in
                guard let outcome = try? await gateway.outcome(token: token, id: item.id),
                      let text = Texts.decidedElsewhere(outcome) else { return }
                self?.notifier.showPlain("\(text) · \(device)", what)
            }
        }
    }

    private func showIntroOnce() {
        guard !settings.notificationIntroShown, settings.notifications else { return }
        notifier.requestPermission { [weak self] in
            self?.notifier.showPlain(Texts.notificationIntroTitle, Texts.notificationIntroText)
        }
        settings.notificationIntroShown = true
        saveSettings()
    }

    // MARK: sign in / out

    func connect(server: String, name: String, signup: Bool = false) async {
        do {
            let origin = try ServerURL.normalize(server)
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { error = L.t("Bu bilgisayar için bir ad girin."); return }
            if origin != settings.server {
                settings.server = origin
                saveSettings()
            }
            busy = true
            defer { busy = false }
            let start = try await gateway.linkStart(name: String(trimmed.prefix(80)))
            link = (start.requestId, start.requestSecret, start.approveUrl,
                    Date().addingTimeInterval(TimeInterval(max(60, start.expiresInSeconds))))
            error = nil
            // "Hesap oluştur": the same page opens straight on the sign-up form.
            openURL(signup ? start.approveUrl + "&signup=1" : start.approveUrl)
        } catch let e as ServerURL.Invalid {
            error = e.message
        } catch let e as GatewayError {
            error = e.message
        } catch {
            self.error = error.localizedDescription
            ErrorReporter.record(error, "AppModel.connect")
        }
        publish()
    }

    private func pollLink() async {
        guard let current = link else { return }
        if Date() > current.deadline {
            link = nil
            error = L.t("Tarayıcıdaki onay zaman aşımına uğradı. Yeniden oturum aç.")
            publish()
            return
        }
        do {
            let result = try await gateway.linkPoll(id: current.id, secret: current.secret)
            switch result.status {
            case "approved":
                guard let center = result.centerToken else { return }
                Keychain.save(center, server: settings.server)
                token = center
                link = nil
                me = nil
                seen.removeAll()
                error = nil
                notifier.showPlain("WECOMMANDER", L.t("Yönetim Merkezi hesabına bağlandı."))
                requestSync()
                Task { await ensurePaired() }
            case "denied", "expired", "consumed":
                link = nil
                error = result.status == "denied" ? L.t("Bağlantı tarayıcıda reddedildi.") : L.t("Bağlantı isteğinin süresi doldu. Yeniden oturum aç.")
            default:
                break
            }
        } catch let e as GatewayError where e.kind == .network {
            // keep waiting; the browser step can take a while
        } catch let e as GatewayError {
            link = nil
            error = e.message
        } catch {}
        publish()
    }

    func cancelLink() {
        link = nil
        publish()
    }

    func reopenLink() {
        if let url = link?.url { openURL(url) }
    }

    func signOut() async {
        if let token { try? await gateway.disconnect(token: token) }
        signOutLocally(message: nil)
    }

    private func signOutLocally(message: String?) {
        Keychain.delete(server: settings.server)
        token = nil
        me = nil
        pending = []
        devices = []
        autonomy = []
        operationAttention = 0
        lastOperations = .distantPast
        remediationPending = 0
        proposalPending = 0
        removalPending = 0
        removalsKnown = nil
        lastRemediations = .distantPast
        remediationStates = nil
        seen.removeAll()
        decidedHere.removeAll()
        recentDecisions = []
        updateConfirm = nil
        fleet.reset()
        live.reset()
        alerts.reset()
        error = message
        notifier.removeAllApprovals()
        publish()
    }

    // MARK: decisions and autonomy

    func decide(id: String, approve: Bool) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        decidedHere.insert(id)
        let item = pending.first { $0.id == id }
        do {
            try await gateway.decide(token: token, id: id, approve: approve)
            notifier.remove([id])
            if let item {
                let decision = RecentDecision(id: id, title: PlainApprovals.explain(item).title, place: placeName(item),
                                              approved: approve, date: Date())
                recentDecisions = Array(([decision] + recentDecisions.filter { $0.id != id }).prefix(10))
            }
        } catch {
            decidedHere.remove(id)
            requestSync()
            throw error
        }
        requestSync()
    }

    private func decideFromNotification(id: String, device: String, approve: Bool) async {
        do {
            try await decide(id: id, approve: approve)
            notifier.showPlain("WECOMMANDER", "\(device) · \(approve ? L.t("onaylandı, yapay zekâ bir kez çalıştırabilir") : L.t("reddedildi"))")
        } catch let e as GatewayError {
            notifier.showPlain("WECOMMANDER", e.message)
        } catch {
            notifier.showPlain("WECOMMANDER", error.localizedDescription)
        }
    }

    func startAutonomy(choice: Int, deviceIds: [String]?, password: String) async throws {
        guard let token else { return }
        let minutes = Durations.minutes(forChoice: choice, now: Date())
        try await gateway.setAutonomy(token: token, enable: true, minutes: minutes, deviceIds: deviceIds, password: password)
        requestSync()
    }

    /// Ends the autonomous mode on every device, or only on `deviceIds` (the same call; the gateway takes the list).
    func stopAutonomy(deviceIds: [String]? = nil) async throws {
        guard let token else { return }
        try await gateway.setAutonomy(token: token, enable: false, minutes: nil, deviceIds: deviceIds, password: nil)
        requestSync()
    }

    // MARK: the agent on this Mac

    /// Reads the agent's state and, while "Ajan çalışsın" is on, starts it
    /// again when it stopped; says so in a notification.
    private func checkAgent() async {
        guard !agentBusy else { return }
        lastAgentCheck = Date()
        if isEmbedded { await checkEmbedded(); return }
        let status = await agentControl.status()
        var changed = status != agent
        agent = status
        if status.state != .notInstalled && Date().timeIntervalSince(lastVersionCheck) >= 300 {
            lastVersionCheck = Date()
            let version = await agentControl.installedVersion()
            if version != agentVersion { agentVersion = version; changed = true }
        }
        if status.state != .notInstalled && Date().timeIntervalSince(lastReleaseCheck) >= 3600 {
            lastReleaseCheck = Date()
            var request = URLRequest(url: AgentUpdate.releasesURL, timeoutInterval: 20)
            request.setValue("WECOMMANDER-Center", forHTTPHeaderField: "User-Agent")
            request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
            if let (data, response) = try? await URLSession.shared.data(for: request),
               (response as? HTTPURLResponse)?.statusCode == 200,
               let latest = AgentUpdate.latestMacBuild(data) {
                if latest != latestAgentBuild { latestAgentBuild = latest; changed = true }
            } else {
                lastReleaseCheck = Date().addingTimeInterval(-50 * 60) // retry in ten minutes
            }
            if agentUpdateAvailable, announcedBuild != latestAgentBuild, let latest = latestAgentBuild {
                announcedBuild = latest
                notifier.showPlain("WECOMMANDER", L.f("Ajan için yeni sürüm var ({0}). Ayarlar → Bu bilgisayar'da \"Ajanı güncelle\" ile kurabilirsin.", AppVersion.of(latest)))
            }
        }
        switch watchdog.next(keepRunning: settings.agentKeepRunning && status.enabled, status: status, now: Date()) {
        case .start:
            do {
                try await agentControl.setEnabled(true)
                agent = await agentControl.status()
                if agent?.running == true { notifier.showPlain("WECOMMANDER", Texts.agentRestarted) }
            } catch {}
            publish()
        case .giveUp:
            notifier.showPlain("WECOMMANDER", Texts.agentGaveUp)
        case .none:
            if changed { publish() }
        }
    }

    /// Opens Terminal with the official agent installer (it asks for the
    /// administrator password there).
    func updateAgent() {
        if isEmbedded { Task { await updateApp() }; return }
        Task { await runAgentInstaller() }
    }

    private func runAgentInstaller() async {
        // Installing a new agent while signed in: pair it with this account
        // through a one-time code, no second browser sign-in.
        var raw = AgentControl.updateCommand(server: settings.server)
        var installing = false
        if agent?.state == .notInstalled, let token,
           let code = try? await gateway.pairingCode(token: token),
           let file = try? AgentControl.writePairingCodeFile(code) {
            raw = AgentControl.installCommand(server: settings.server, pairingCodeFile: file)
            installing = true
        }
        // "&& exit" closes the Terminal session when the installer succeeds
        // (on failure it stays open so the reason can be read).
        let command = (raw + " && exit")
            .replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        let script = "tell application \"Terminal\"\nactivate\ndo script \"\(command)\"\nend tell"
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", script]
        do {
            try process.run()
            lastVersionCheck = .distantPast
            notifier.showPlain("WECOMMANDER", installing ? Texts.agentInstallStarted : Texts.agentUpdateStarted)
        } catch {
            self.error = error.localizedDescription
            ErrorReporter.record(error, "AppModel.runAgentInstaller")
            publish()
        }
    }

    // MARK: folders the AI may use on this Mac

    /// The agent's allowed folders (nil until read).
    @Published private(set) var allowedFolders: [AllowedFolder]?
    @Published private(set) var foldersError: String?
    @Published private(set) var foldersBusy = false
    /// This app's agent is paired: its folders are managed here, never by editing agent.json.
    var canManageFolders: Bool { isEmbedded && embedded.paired }

    func loadAllowedFolders() async {
        guard canManageFolders, !foldersBusy else { return }
        foldersBusy = true
        defer { foldersBusy = false }
        let folders = await embedded.allowedFolders()
        foldersError = folders == nil ? embedded.lastError : nil
        allowedFolders = folders ?? []
    }

    /// The agent's view of a new list, without saving it (warnings for the confirmation).
    func checkAllowedFolders(_ paths: [String]) async -> [AllowedFolder]? {
        foldersBusy = true
        defer { foldersBusy = false }
        let folders = await embedded.checkAllowedFolders(paths)
        foldersError = folders == nil ? embedded.lastError : nil
        return folders
    }

    /// Saves the list through the agent and restarts it, so the AI sees the new folders at once.
    func saveAllowedFolders(_ paths: [String]) async {
        foldersBusy = true
        defer { foldersBusy = false }
        if let saved = await embedded.setAllowedFolders(paths) {
            allowedFolders = saved
            foldersError = nil
        } else {
            foldersError = embedded.lastError
        }
        agent = embedded.status(keepRunning: settings.agentKeepRunning)
    }

    /// "Ajan çalışsın" in Ayarlar and the menu.
    func setAgentEnabled(_ on: Bool) async {
        if isEmbedded { setEmbedded(on); return }
        guard !agentBusy else { return }
        agentBusy = true
        publish()
        defer {
            agentBusy = false
            lastAgentCheck = Date()
            publish()
        }
        do {
            try await agentControl.setEnabled(on)
            settings.agentKeepRunning = on
            saveSettings()
            watchdog.reset()
            for _ in 0..<10 {
                agent = await agentControl.status()
                if agent?.running == on { break }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            error = nil
        } catch {
            self.error = error.localizedDescription
            ErrorReporter.record(error, "AppModel.setAgentEnabled")
        }
    }

    // MARK: settings and helpers

    /// Called after the interface language changed, to rebuild the windows.
    var onLanguageChange: (() -> Void)?

    /// Switch the interface language without a restart; nil follows the system.
    func setLanguage(_ code: String?) {
        let before = L.current
        update { $0.language = code }
        L.use(L.resolve(code))
        if L.current != before { onLanguageChange?() }
        publish()
    }

    func update(_ change: (inout CenterSettings) -> Void) {
        change(&settings)
        saveSettings()
        if settings.notifications { notifier.requestPermission() }
        publish()
    }

    private func saveSettings() {
        try? store.save(settings)
    }

    /// The newest "Yenilikler" entry shown (WhatsNew.swift); saved without the side effects of `update`.
    func rememberNotes(_ id: String) {
        guard settings.lastSeenNotes != id else { return }
        settings.lastSeenNotes = id
        saveSettings()
    }

    /// The getting-started tutorial's step and "off" switch (ServersModel); saved without the side effects of `update`.
    func rememberTutorial(step: Int, off: Bool) {
        guard settings.tutorialStep != step || settings.tutorialOff != off else { return }
        settings.tutorialStep = step
        settings.tutorialOff = off
        saveSettings()
    }

    func sendTestNotification() {
        notifier.requestPermission { [weak self] in
            self?.notifier.showPlain(Texts.notificationTestTitle, Texts.notificationTestText)
        }
    }

    func openDashboard() { openURL(settings.server + "/approvals") }

    /// "Yapay zekâ yetkileri" of one device in its own window (trust, run as, safety net, allowed commands).
    func openDevicePermissions(_ device: Device) {
        AiPermissionsWindows.show(app: self, kind: .device, id: device.id, name: device.name)
    }

    func openURL(_ text: String) {
        if let url = URL(string: text) { NSWorkspace.shared.open(url) }
    }

    func deviceName(_ id: String) -> String {
        devices.first { $0.id == id }?.name ?? L.t("bilinmeyen cihaz")
    }

    /// Where an approval runs: the device, or the saved SSH server shared through a computer ("web-1 · SSH").
    func placeName(_ item: ApprovalRequest) -> String {
        item.placeName(Dictionary(devices.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a }))
    }
}

// MARK: the agent inside the app

extension AppModel {
    /// At launch: end what a crashed copy left, remove the old LaunchAgent
    /// (per user, no password), then start and pair when needed.
    fileprivate func startEmbedded() async {
        guard isEmbedded else { return }
        _ = await ProcessRunner().run("/usr/bin/pkill", ["-f", embedded.executable])
        if await LegacyAgentCleanup(control: agentControl).run() {
            notifier.showPlain("WECOMMANDER", L.t("Eski ajan kurulumu kaldırıldı; artık ajan bu uygulamanın içinde çalışıyor. Hesap bağlantın korundu."))
        }
        embeddedReady = true
        if embedded.paired && settings.agentKeepRunning { embedded.tick(keepRunning: true) }
        await ensurePaired()
        await checkAgent()
    }

    /// Signed in and not paired yet: pair this Mac with a one-time code, then start.
    func ensurePaired() async {
        guard isEmbedded, !embedded.paired, !pairing, let token else { return }
        pairing = true
        lastPairAttempt = Date()
        publish()
        defer {
            pairing = false
            agent = embedded.status(keepRunning: settings.agentKeepRunning)
            publish()
        }
        do {
            let code = try await gateway.pairingCode(token: token)
            if await embedded.pair(server: settings.server, pairingCode: code) {
                ownDeviceId = nil // a new pairing is a new device
                settings.agentKeepRunning = true
                saveSettings()
                embedded.resetWatchdog()
                embedded.tick(keepRunning: true)
                notifier.showPlain("WECOMMANDER", L.t("Bu Mac hesabına bağlandı. Ajan arka planda çalışıyor."))
                requestSync()
            } else {
                error = embedded.lastError
            }
        } catch {
            self.error = L.t("Bu Mac hesaba bağlanamadı: ") + error.localizedDescription
            ErrorReporter.record(error, "AppModel.ensurePaired")
        }
    }

    fileprivate func checkEmbedded() async {
        guard embeddedReady else { return }
        let before = agent
        switch embedded.tick(keepRunning: settings.agentKeepRunning) {
        case .start where embedded.running && before?.state == .stopped:
            notifier.showPlain("WECOMMANDER", Texts.agentRestarted)
        case .giveUp:
            notifier.showPlain("WECOMMANDER", Texts.agentGaveUp + (embedded.lastError.map { " (\($0))" } ?? ""))
        default:
            break
        }
        agent = embedded.status(keepRunning: settings.agentKeepRunning)
        // Running but not connected for a few minutes (a dead connection after
        // sleep or a network change): restarted once, then at most every ten minutes.
        let linkBefore = linkWatch.state
        if linkWatch.observe(agentRunning: embedded.running, ownOnline: ownOnline, lastSync: lastSync, now: Date()) {
            await restartEmbedded()
            notifier.showPlain("WECOMMANDER", L.t("Ajan sunucuya bağlanamıyordu; yeniden başlatıldı."))
            agent = embedded.status(keepRunning: settings.agentKeepRunning)
        }
        if linkWatch.state != linkBefore { agentLink = linkWatch.state }
        if agentVersion == nil || Date().timeIntervalSince(lastVersionCheck) >= 3600 {
            lastVersionCheck = Date()
            agentVersion = await embedded.version()
        }
        if !embedded.paired, token != nil, Date().timeIntervalSince(lastPairAttempt) >= 300 {
            await ensurePaired()
        }
        if Date().timeIntervalSince(lastReleaseCheck) >= 3600 {
            lastReleaseCheck = Date()
            if let data = await releasesJSON(), let latest = AppUpdate.latest(data) {
                latestApp = latest
            } else {
                lastReleaseCheck = Date().addingTimeInterval(-50 * 60) // retry in ten minutes
            }
            if agentUpdateAvailable, let latest = latestApp, announcedApp != latest.build {
                announcedApp = latest.build
                notifier.showPlain("WECOMMANDER", L.f("WECOMMANDER için yeni sürüm var ({0}). Ayarlar → Bu bilgisayar'da \"Uygulamayı güncelle\"ye bas.", AppVersion.of(latest.build)))
            }
        }
        checkAutoUpdate()
        if before != agent { publish() }
    }

    /// "Otomatik güncelle" (AutoUpdatePolicy): a newer app, with its agent, is
    /// installed by itself once nobody has used the Mac for a while and no
    /// terminal is open. The build is remembered first, so a failing update
    /// is not started again for six hours.
    /// The gateway marked this Mac's agent as below the minimum version.
    private var ownUpdateRequired: Bool {
        guard let own = ownDeviceId else { return false }
        return devices.contains { $0.id.lowercased() == own.lowercased() && $0.updateRequired == true }
    }

    private func checkAutoUpdate() {
        guard let latest = latestApp else { return }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        guard AutoUpdatePolicy.shouldStart(enabled: settings.autoUpdate, canUpdate: isEmbedded, updating: updating,
                                           current: appBuild, latest: latest.build,
                                           idle: idle, openTerminals: openTerminals(),
                                           lastTriedBuild: settings.autoUpdateTriedBuild, lastTriedAt: settings.autoUpdateTriedAt,
                                           now: Date(), required: ownUpdateRequired) else { return }
        settings.autoUpdateTriedBuild = latest.build
        settings.autoUpdateTriedAt = Date()
        saveSettings()
        if ownUpdateRequired { Task { await updateApp(silent: true) }; return }
        notifier.showPlain("WECOMMANDER", L.f("Otomatik güncelleme: WECOMMANDER {0} sürümüne güncelleniyor.", AppVersion.of(latest.build)))
        Task { await updateApp() }
    }

    /// A remote "Güncelle" for this Mac (an admin confirmed it in another app):
    /// when /api/devices shows a request on this Mac's own device and a newer
    /// app is published, the update starts without asking, once per request.
    /// The request is remembered before the update starts, so an update that
    /// fails or a crash cannot start it again.
    fileprivate func checkRemoteUpdate() {
        guard isEmbedded, embedded.paired, !updating, !remoteReleaseChecking else { return }
        if ownDeviceId == nil, let data = FileManager.default.contents(atPath: embedded.configPath) {
            // Only the deviceId is taken from agent.json; nothing of it is logged.
            ownDeviceId = RemoteUpdate.deviceId(agentConfig: data)
        }
        guard let request = RemoteUpdate.pendingRequest(ownDeviceId: ownDeviceId, devices: devices),
              request != settings.remoteUpdateHandled else { return }
        guard appBuild != nil else {
            // A developer build has no version to compare: it can not update itself.
            settings.remoteUpdateHandled = request
            saveSettings()
            notifier.showPlain("WECOMMANDER", L.t("Uzaktan güncelleme istendi, ama bu kurulum kendini güncelleyemiyor. WECOMMANDER'ın yeni sürümünü kur."))
            return
        }
        if RemoteUpdate.shouldStart(request: request, handled: settings.remoteUpdateHandled, newerAvailable: agentUpdateAvailable) {
            settings.remoteUpdateHandled = request
            saveSettings()
            // Requested by an admin (or the minimum version): quietly, in the background.
            Task { await updateApp(silent: true) }
            return
        }
        // No newer version known yet: look at the releases now (at most every ten minutes).
        guard Date().timeIntervalSince(lastRemoteReleaseCheck) >= 600 else { return }
        lastRemoteReleaseCheck = Date()
        remoteReleaseChecking = true
        Task {
            if let data = await releasesJSON(), let latest = AppUpdate.latest(data) { latestApp = latest }
            remoteReleaseChecking = false
            checkRemoteUpdate()
        }
    }

    /// Reports this Mac's update progress to the server while a remote request
    /// for it exists (also when the update was started here); nil otherwise.
    private func makeProgressReporter() -> UpdateProgressReporter? {
        guard isEmbedded, embedded.paired, let token else { return nil }
        if ownDeviceId == nil, let data = FileManager.default.contents(atPath: embedded.configPath) {
            ownDeviceId = RemoteUpdate.deviceId(agentConfig: data)
        }
        guard let id = ownDeviceId, RemoteUpdate.reportsProgress(ownDeviceId: id, devices: devices) else { return nil }
        return UpdateProgressReporter(server: settings.server, token: token, deviceId: id)
    }

    private func releasesJSON() async -> Data? {
        var request = URLRequest(url: AgentUpdate.releasesURL, timeoutInterval: 20)
        request.setValue("WECOMMANDER-Center", forHTTPHeaderField: "User-Agent")
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    /// Whether a device is this Mac (its embedded agent's device id).
    func isThisComputer(_ deviceId: String?) -> Bool {
        guard let deviceId, !deviceId.isEmpty, isEmbedded, embedded.paired else { return false }
        if ownDeviceId == nil, let data = FileManager.default.contents(atPath: embedded.configPath) {
            ownDeviceId = RemoteUpdate.deviceId(agentConfig: data)
        }
        return ownDeviceId?.lowercased() == deviceId.lowercased()
    }

    /// This Mac's `online` in the account's device list (nil: not paired or not listed).
    private var ownOnline: Bool? {
        guard isEmbedded, embedded.paired else { return nil }
        if ownDeviceId == nil, let data = FileManager.default.contents(atPath: embedded.configPath) {
            // Only the deviceId is taken from agent.json; nothing of it is logged.
            ownDeviceId = RemoteUpdate.deviceId(agentConfig: data)
        }
        guard let id = ownDeviceId else { return nil }
        return devices.first { $0.id == id }?.online
    }

    /// "Ajanı yeniden başlat" / "Ajanı başlat" (Ayarlar, the menu bar): stops and starts the agent at once.
    func restartAgent() async {
        guard isEmbedded else {
            // The agent of an earlier install: off and on again through its own control.
            if agent?.running == true { await setAgentEnabled(false) }
            await setAgentEnabled(true)
            return
        }
        settings.agentKeepRunning = true
        saveSettings()
        if !embedded.paired { await ensurePaired(); return }
        await restartEmbedded()
        error = embedded.running ? nil : embedded.lastError
        agent = embedded.status(keepRunning: true)
        lastAgentCheck = Date()
        requestSync()
        publish()
    }

    private func restartEmbedded() async {
        embedded.stop()
        embedded.resetWatchdog()
        // The old process gets a moment to close its connection.
        try? await Task.sleep(nanoseconds: 700_000_000)
        embedded.start()
        linkWatch.restarted(now: Date())
    }

    fileprivate func setEmbedded(_ on: Bool) {
        settings.agentKeepRunning = on
        saveSettings()
        embedded.resetWatchdog()
        if on {
            if !embedded.paired { Task { await ensurePaired() }; return }
            error = embedded.start() ? nil : embedded.lastError
        } else {
            embedded.stop()
        }
        agent = embedded.status(keepRunning: on)
        lastAgentCheck = Date()
        publish()
    }

    /// Quitting the app stops the agent it runs.
    func stopEmbeddedAgent() { embedded.stop() }

    /// Downloads the newest app (with its agent), checks it against
    /// SHA256SUMS.txt, unpacks it and lets a helper swap it in after the app
    /// quits; the app then opens again by itself.
    /// `silent`: requested from another app or required by the platform
    /// admin; no notifications, and the app comes back in the background.
    fileprivate func updateApp(silent: Bool = false) async {
        guard !updating else { return }
        updating = true
        updateProgress = nil
        updateMessage = L.t("Yeni sürüm aranıyor…")
        publish()
        let reporter = makeProgressReporter()
        let work = FileManager.default.temporaryDirectory.appendingPathComponent("wecommander-update-" + UUID().uuidString)
        do {
            guard let data = await releasesJSON(), let latest = AppUpdate.latest(data) else {
                throw AgentError(L.t("Yayımlanmış bir sürüm bulunamadı."))
            }
            latestApp = latest
            if let current = appBuild, latest.build <= current {
                updateMessage = L.f("Uygulama güncel ({0}).", AppVersion.of(current))
                reporter?.send("failed", message: UpdateProgressReport.alreadyUpToDate)
                updating = false
                updateProgress = nil
                publish()
                return
            }
            // Download 0–85 %, check 85–90 %, unpack 90–98 %.
            updateMessage = L.f("{0} indiriliyor…", AppVersion.of(latest.build))
            updateProgress = 0
            publish()
            try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
            reporter?.downloading(0)
            var shown = -1
            let (zipFile, zipResponse) = try await Self.download(latest.zipURL) { [weak self] fraction in
                guard let self, self.updating else { return }
                let percent = Int(fraction * 100)
                guard percent != shown else { return }
                shown = percent
                self.updateProgress = fraction * 0.85
                self.updateMessage = L.f("{0} indiriliyor… %{1}", AppVersion.of(latest.build), percent)
                reporter?.downloading(percent)
                self.publish()
            }
            guard (zipResponse as? HTTPURLResponse)?.statusCode == 200 else { throw AgentError(L.t("Paket indirilemedi.")) }
            let zip = work.appendingPathComponent(AppUpdate.zipAsset)
            try FileManager.default.moveItem(at: zipFile, to: zip)
            updateProgress = 0.85
            updateMessage = L.t("İndirildi. Doğrulanıyor…")
            publish()
            reporter?.downloading(100)
            reporter?.send("installing", percent: 0)
            let (sumsData, _) = try await URLSession.shared.data(from: latest.sumsURL)
            guard let expected = AppUpdate.expectedHash(String(decoding: sumsData, as: UTF8.self), asset: AppUpdate.zipAsset) else {
                throw AgentError(L.t("Sağlama listesinde bu paket yok; güncelleme durduruldu."))
            }
            // Off the main thread, so the panel keeps drawing while it hashes.
            let actual = try await Task.detached { SHA256.hash(data: try Data(contentsOf: zip)).map { String(format: "%02x", $0) }.joined() }.value
            guard actual == expected else {
                throw AgentError(L.t("İndirilen paket doğrulanamadı (SHA-256 uyuşmuyor); güncelleme durduruldu."))
            }
            updateMessage = L.t("SHA-256 doğrulandı. Dosyalar açılıyor…")
            updateProgress = 0.9
            publish()
            reporter?.send("installing", percent: 50)
            let unpacked = work.appendingPathComponent("app")
            let (code, _) = await ProcessRunner().run("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path])
            let newApp = unpacked.appendingPathComponent("WECOMMANDER Center.app")
            guard code == 0,
                  FileManager.default.isExecutableFile(atPath: newApp.appendingPathComponent("Contents/MacOS/\(EmbeddedAgent.executableName)").path)
            else { throw AgentError(L.t("Paket açılamadı ya da içinde ajan yok; güncelleme durduruldu.")) }
            let script = work.appendingPathComponent("swap.sh")
            try AppUpdate.swapScript(appPath: Bundle.main.bundlePath, newAppPath: newApp.path, pid: getpid(), silent: silent)
                .write(to: script, atomically: true, encoding: .utf8)
            let helper = Process()
            helper.executableURL = URL(fileURLWithPath: "/bin/sh")
            helper.arguments = [script.path]
            helper.standardOutput = FileHandle.nullDevice
            helper.standardError = FileHandle.nullDevice
            try helper.run()
            updateMessage = L.t("Uygulama yeniden başlatılıyor…")
            updateProgress = 1
            publish()
            if !silent { notifier.showPlain("WECOMMANDER", L.t("Güncelleme kuruluyor; uygulama birkaç saniye içinde yeniden açılacak.")) }
            reporter?.send("restarting")
            await reporter?.flush(seconds: 4)
            try? await Task.sleep(nanoseconds: 500_000_000)
            NSApp.terminate(nil)
        } catch {
            try? FileManager.default.removeItem(at: work)
            updating = false
            updateProgress = nil
            updateMessage = error.localizedDescription
            reporter?.send("failed", message: error.localizedDescription)
            ErrorReporter.record(error, "AppModel.updateApp")
            if !silent { notifier.showPlain("WECOMMANDER", L.t("Güncelleme tamamlanamadı; ayrıntı Ayarlar → Bu bilgisayar'da.")) }
            publish()
        }
    }

    /// Downloads to a file of its own, reporting 0–1 on the main actor as it goes.
    nonisolated private static func download(_ url: URL, progress: @escaping @MainActor (Double) -> Void) async throws -> (URL, URLResponse) {
        try await withCheckedThrowingContinuation { continuation in
            var observation: NSKeyValueObservation?
            let task = URLSession.shared.downloadTask(with: url) { file, response, error in
                observation?.invalidate()
                if let error { continuation.resume(throwing: error); return }
                guard let file, let response else { continuation.resume(throwing: AgentError(L.t("Paket indirilemedi."))); return }
                // The system removes `file` when this returns: keep it first.
                let kept = FileManager.default.temporaryDirectory.appendingPathComponent("wecommander-download-" + UUID().uuidString)
                do {
                    try FileManager.default.moveItem(at: file, to: kept)
                    continuation.resume(returning: (kept, response))
                } catch { continuation.resume(throwing: error) }
            }
            observation = task.progress.observe(\.fractionCompleted) { value, _ in
                let fraction = value.fractionCompleted
                Task { @MainActor in progress(fraction) }
            }
            task.resume()
        }
    }
}
