import Foundation
import UIKit
import CenterCore

/// The tabs of the signed-in app (a notification can switch to Alarmlar).
enum MainTab: Hashable { case approvals, alerts, endpoints, fleet, devices, autonomy, settings }

/// The iPhone app's state: sign-in through the browser, the pending
/// approvals, devices and autonomous mode. Same gateway calls and wording as
/// the Mac app (CenterCore); refreshed every few seconds while the app is open.
@MainActor
final class AppModel: ObservableObject {
    enum Phase { case signedOut, linking, signedIn }

    @Published private(set) var token: String?
    @Published private(set) var me: CenterMe?
    @Published private(set) var pending: [ApprovalRequest] = []
    @Published private(set) var devices: [Device] = []
    @Published private(set) var autonomy: [AutonomyItem] = []
    @Published private(set) var link: (id: String, secret: String, url: String, deadline: Date)?
    @Published private(set) var lastSync: Date?
    @Published private(set) var busy = false
    @Published var error: String?
    @Published var now = Date()

    // Settings, kept in UserDefaults (the token is in the keychain).
    private static let defaults = UserDefaults.standard
    @Published var server = UserDefaults.standard.string(forKey: "server") ?? CenterSettings.defaultServer {
        didSet { Self.defaults.set(server, forKey: "server") }
    }
    @Published var confirmWithBiometrics = UserDefaults.standard.object(forKey: "confirmWithBiometrics") as? Bool ?? true {
        didSet { Self.defaults.set(confirmWithBiometrics, forKey: "confirmWithBiometrics") }
    }
    @Published var notifications = UserDefaults.standard.object(forKey: "notifications") as? Bool ?? true {
        didSet { Self.defaults.set(notifications, forKey: "notifications") }
    }
    @Published private(set) var language = UserDefaults.standard.string(forKey: "language") ?? "system" {
        didSet { Self.defaults.set(language, forKey: "language") }
    }

    /// İzleme's chip ("Tümü", "Sorunlu"…), remembered on this phone.
    @Published var fleetFilter = FleetFilter(saved: UserDefaults.standard.string(forKey: "fleetFilter")) {
        didSet { Self.defaults.set(fleetFilter.rawValue, forKey: "fleetFilter") }
    }

    // İzleme (FleetView.swift): read every 5 seconds while that tab is on screen.
    @Published private(set) var fleet: [FleetItem] = []
    @Published private(set) var fleetRates: [String: (rx: Double?, tx: Double?)] = [:]
    @Published private(set) var fleetLoaded = false
    @Published private(set) var fleetError: String?
    /// The İzleme tab is on screen (set by the tab); the loop runs only in the foreground.
    var fleetVisible = false {
        didSet { if fleetVisible && !oldValue { lastFleet = .distantPast } }
    }
    private var lastFleet = Date.distantPast
    private var fleetFetching = false
    private var fleetRateTracker = FleetRateTracker()
    private static let fleetEvery: TimeInterval = 5

    // "Güncelle": the device(s) waiting for confirmation, the last result, the requests being sent.
    @Published var updateConfirm: FleetUpdateTarget?
    @Published var updateOutcome: FleetUpdateOutcome?
    @Published private(set) var updatesInFlight = Set<String>()

    @Published var tab = MainTab.approvals

    // Alarmlar (PhoneAlertsView.swift, PhoneAlerts.swift): polled every 30 seconds while the app is open.
    @Published private(set) var alerts: [PhoneAlerts.Item] = []
    @Published private(set) var alertsLoaded = false
    @Published private(set) var alertsError: String?
    @Published private(set) var alertSettings: PhoneAlerts.Settings?
    @Published var alertSettingsError: String?
    @Published private(set) var alertSaving = false
    @Published private(set) var acknowledging = Set<String>()
    private var alertFeed = PhoneAlerts.Feed()
    private var lastAlerts = Date.distantPast
    private var lastAlertSettings = Date.distantPast
    private var alertsFetching = false
    /// The badge on Alarmlar.
    var openAlertCount: Int { alerts.filter(\.isOpen).count }

    // İşlemler (PhoneOperationsView.swift): UNKNOWN / INTERRUPTED operations of the last 24 hours,
    // counted on Onaylar; read every 30 seconds while the app is open.
    @Published private(set) var operationAttention = 0
    private var lastOperations = Date.distantPast
    private var operationsFetching = false

    // Öneriler (PhoneRemediationsView.swift): AI remediation proposals waiting for a decision, counted on
    // Onaylar; read every 30 seconds while the app is open. A new pending proposal and the end of one this
    // app saw running are notified here (no Apple push yet; the server pushes the same events to Android).
    @Published private(set) var remediationPending = 0
    /// A proposal to open on Onaylar (a tapped notification).
    @Published var remediationOpen: RemediationTarget?
    private var lastRemediations = Date.distantPast
    private var remediationsFetching = false
    /// The states of the last read; nil before the first one after sign-in.
    private var remediationStates: [String: String]?
    /// Öneriler's list (a tapped device-removal notification).
    @Published var remediationsListOpen = false
    /// Of `remediationPending`: the remediation proposals and the AI device-removal proposals (DeviceRemovals).
    private var proposalPending = 0
    private var removalPending = 0
    /// The removal proposals already seen pending; nil before the first read after sign-in.
    private var removalsKnown: Set<String>?

    // Uç noktalar (PhoneEndpointsView.swift): read when the tab opens and every 30 seconds while it is on screen.
    @Published private(set) var endpointChecks: [EndpointCheck] = []
    @Published private(set) var endpointsLoaded = false
    @Published var endpointsError: String?
    /// An endpoint alert was tapped: the check whose details open (PhoneEndpointsView reads and clears it).
    @Published var endpointFocus: String?
    private var endpointsFetching = false
    /// Admins and owners add, change, pause and delete checks; until the role is known the server decides (403).
    var canEditEndpoints: Bool { EndpointChecks.canEdit(role: me?.role) }

    /// Canlı Akış (LiveView.swift): the AI's tool calls as they happen, while that tab is on screen.
    let live = LiveActivityMonitor()

    let notifier = Notifier()
    private var seen = Set<String>()
    private var decidedHere = Set<String>()
    private var loop: Task<Void, Never>?
    private static let syncEvery: TimeInterval = 5

    var phase: Phase { token != nil ? .signedIn : (link != nil ? .linking : .signedOut) }
    var gateway: GatewayClient { GatewayClient(baseURL: server) }

    init() {
        L.use(L.resolve(language))
        token = Keychain.load(server: server)
        notifier.onDecision = { [weak self] id, approve in
            await self?.decideFromNotification(id: id, approve: approve)
        }
        notifier.onOpenAlerts = { [weak self] in
            await self?.openAlerts()
        }
        notifier.onOpenRemediation = { [weak self] id in
            await self?.openRemediation(id)
        }
    }

    // MARK: refresh loop (only while the app is in the foreground)

    func resume() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.tick()
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    func pause() {
        loop?.cancel()
        loop = nil
        live.stop()
    }

    private func tick() async {
        now = Date()
        live.tick(visible: true, server: server, token: token)
        if fleetVisible, token != nil, !fleetFetching, Date().timeIntervalSince(lastFleet) >= fleetInterval {
            lastFleet = Date()
            fleetFetching = true
            Task {
                await refreshFleet()
                fleetFetching = false
            }
        }
        if token != nil, !alertsFetching, Date().timeIntervalSince(lastAlerts) >= PhoneAlerts.pollEvery {
            lastAlerts = Date()
            Task { await refreshAlerts() }
        }
        if token != nil, !operationsFetching, Date().timeIntervalSince(lastOperations) >= ApprovedOperations.badgeEvery {
            lastOperations = Date()
            Task { await refreshOperationAttention() }
        }
        if token != nil, !remediationsFetching, Date().timeIntervalSince(lastRemediations) >= Remediations.badgeEvery {
            lastRemediations = Date()
            Task { await refreshRemediations() }
        }
        if link != nil {
            if Date().timeIntervalSince(lastSync ?? .distantPast) >= 2 { lastSync = Date(); await pollLink() }
        } else if token != nil, Date().timeIntervalSince(lastSync ?? .distantPast) >= syncInterval {
            await sync()
        }
    }

    /// Devices whose update is running (their progress bars move).
    var updatingCount: Int {
        max(UpdateProgressText.runningCount(devices), UpdateProgressText.runningCount(fleet))
    }

    /// Every 3 seconds while an update runs, otherwise every 5.
    private var syncInterval: TimeInterval { updatingCount > 0 ? UpdateProgressText.refreshEvery : Self.syncEvery }
    private var fleetInterval: TimeInterval { updatingCount > 0 ? UpdateProgressText.refreshEvery : Self.fleetEvery }

    func refresh() async {
        lastSync = nil
        await sync()
    }

    /// The count on Onaylar. A failed read keeps the last count (the İşlemler screen shows the error).
    func refreshOperationAttention() async {
        guard let token, !operationsFetching else { return }
        operationsFetching = true
        defer { operationsFetching = false }
        lastOperations = Date()
        guard let items = try? await gateway.approvedOperations(token: token) else { return }
        guard self.token != nil else { return }
        operationAttention = ApprovedOperations.attentionCount(items, now: Date())
    }

    /// The İşlemler screen just read the whole list (every device): the count follows it.
    func noteOperations(_ items: [ApprovedOperation]) {
        operationAttention = ApprovedOperations.attentionCount(items, now: Date())
    }

    /// The count on Onaylar and the notifications of Öneriler. A failed read (also an older server) keeps the count.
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
        if notifications {
            for item in fresh.prefix(5) { notifier.showDeviceRemoval(item) }
        }
    }

    /// A read of the whole list (here or on the Öneriler screen): the count follows it and what is new is notified.
    func noteRemediations(_ list: RemediationList) {
        let now = Date()
        proposalPending = list.pendingCount
        remediationPending = proposalPending + removalPending
        let notices = Remediations.notices(known: remediationStates ?? [:], items: list.items, now: now)
        remediationStates = Remediations.states(list.items, now: now)
        if notifications {
            for notice in notices.prefix(5) { notifier.showRemediation(notice) }
        }
    }

    /// A tapped proposal notification: Onaylar opens on that proposal.
    func openRemediation(_ id: String) {
        guard token != nil else { return }
        tab = .approvals
        // No id (a device-removal notification): Öneriler's list, the removals on top.
        if id.isEmpty {
            remediationsListOpen = true
            return
        }
        remediationOpen = RemediationTarget(id: id)
    }

    /// "Günlüğü sıfırla" on a device card; İzleme and Cihazlar read again afterwards.
    func resetOperationJournal(deviceId: String) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        try await gateway.resetOperationJournal(token: token, deviceId: deviceId)
        lastFleet = .distantPast
        lastSync = nil
    }

    /// "Eski kaydı kaldır" on an old record of a re-enrolled machine (CenterCore DeviceIdentity).
    func removeOldRecord(deviceId: String) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        try await gateway.revokeDevice(token: token, deviceId: deviceId)
        lastFleet = .distantPast
        lastSync = nil
    }

    func sync() async {
        guard let token else { return }
        let gateway = self.gateway
        do {
            if me == nil { me = try await gateway.me(token: token) }
            async let p = gateway.pending(token: token)
            async let d = gateway.devices(token: token)
            async let a = gateway.autonomy(token: token)
            let (newPending, newDevices, newAutonomy) = try await (p, d, a)
            let previous = Set(pending.map(\.id))
            pending = newPending.sorted { $0.createdAt < $1.createdAt }
            devices = newDevices
            autonomy = newAutonomy
            error = nil
            lastSync = Date()

            // Decided elsewhere or expired: its notification goes.
            notifier.remove(Array(previous.subtracting(newPending.map(\.id))))
            let fresh = newPending.filter { seen.insert($0.id).inserted }
            if notifications {
                for item in fresh.prefix(5) { notifier.showApproval(item, device: placeName(item)) }
            }
            notifier.setBadge(pending.count)
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError {
            error = e.message
            lastSync = Date()
        } catch {
            self.error = error.localizedDescription
            lastSync = Date()
        }
    }

    // MARK: sign in / out

    func connect() async {
        do {
            let origin = try ServerURL.normalize(server)
            if origin != server { server = origin }
            busy = true
            defer { busy = false }
            let start = try await gateway.linkStart(name: String(UIDevice.current.name.prefix(80)))
            link = (start.requestId, start.requestSecret, start.approveUrl,
                    Date().addingTimeInterval(TimeInterval(max(60, start.expiresInSeconds))))
            error = nil
            lastSync = nil
            openLink()
        } catch let e as ServerURL.Invalid {
            error = e.message
        } catch let e as GatewayError {
            error = e.message
        } catch {
            self.error = error.localizedDescription
        }
    }

    func openLink() {
        if let text = link?.url, let url = URL(string: text) { UIApplication.shared.open(url) }
    }

    func cancelLink() { link = nil }

    private func pollLink() async {
        guard let current = link else { return }
        if Date() > current.deadline {
            link = nil
            error = L.t("Tarayıcıdaki onay zaman aşımına uğradı. Yeniden oturum aç.")
            return
        }
        do {
            let result = try await gateway.linkPoll(id: current.id, secret: current.secret)
            switch result.status {
            case "approved":
                guard let center = result.centerToken else { return }
                Keychain.save(center, server: server)
                token = center
                link = nil
                me = nil
                seen.removeAll()
                error = nil
                lastSync = nil
                notifier.requestPermission()
            case "denied", "expired", "consumed":
                link = nil
                error = result.status == "denied" ? L.t("Bağlantı tarayıcıda reddedildi.")
                    : L.t("Bağlantı isteğinin süresi doldu. Yeniden oturum aç.")
            default:
                break
            }
        } catch let e as GatewayError where e.kind == .network {
            // keep waiting: the browser step can take a while
        } catch let e as GatewayError {
            link = nil
            error = e.message
        } catch {}
    }

    func signOut() async {
        if let token { try? await gateway.disconnect(token: token) }
        signOutLocally(message: nil)
    }

    private func signOutLocally(message: String?) {
        Keychain.delete(server: server)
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
        remediationsListOpen = false
        remediationOpen = nil
        lastRemediations = .distantPast
        remediationStates = nil
        seen.removeAll()
        decidedHere.removeAll()
        fleet = []
        fleetRates = [:]
        fleetLoaded = false
        fleetError = nil
        fleetRateTracker = FleetRateTracker()
        live.reset()
        alertFeed.reset()
        alerts = []
        alertsLoaded = false
        alertsError = nil
        alertSettings = nil
        alertSettingsError = nil
        acknowledging = []
        lastAlerts = .distantPast
        lastAlertSettings = .distantPast
        endpointChecks = []
        endpointsLoaded = false
        endpointsError = nil
        endpointFocus = nil
        tab = .approvals
        updateConfirm = nil
        error = message
        notifier.removeAll()
        notifier.setBadge(0)
    }

    // MARK: decisions and autonomy

    /// Approve asks for Face ID / the passcode first when the setting is on.
    func decide(_ item: ApprovalRequest, approve: Bool) async {
        if approve, confirmWithBiometrics,
           !(await Biometrics.confirm(L.t("Bu işlemi bir kez çalıştırmasına izin veriyor musun?"))) { return }
        do { try await send(id: item.id, approve: approve) }
        catch let e as GatewayError { error = e.message }
        catch { self.error = error.localizedDescription }
    }

    private func send(id: String, approve: Bool) async throws {
        guard let token else { throw GatewayError(.unauthorized, 401, "", L.t("Önce oturum aç.")) }
        decidedHere.insert(id)
        defer { lastSync = nil }
        do {
            try await gateway.decide(token: token, id: id, approve: approve)
            notifier.remove([id])
            pending.removeAll { $0.id == id }
            notifier.setBadge(pending.count)
        } catch {
            decidedHere.remove(id)
            throw error
        }
    }

    /// From the notification: iOS has already asked to unlock the phone for Approve.
    private func decideFromNotification(id: String, approve: Bool) async {
        let device = pending.first { $0.id == id }.map(placeName) ?? "WECOMMANDER"
        do {
            try await send(id: id, approve: approve)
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
        lastSync = nil
    }

    /// Reads devices again on the next tick (after "Yapay zekâ yetkileri" saved a change).
    func requestSync() { lastSync = nil }

    func stopAutonomy() async throws {
        guard let token else { return }
        try await gateway.setAutonomy(token: token, enable: false, minutes: nil, deviceIds: nil, password: nil)
        lastSync = nil
    }

    // MARK: İzleme and "Güncelle"

    func refreshFleet() async {
        guard let token else { return }
        let polled = Date()
        do {
            let items = try await gateway.fleetHealth(token: token)
            var rates: [String: (rx: Double?, tx: Double?)] = [:]
            for item in items {
                // SSH servers have no network counters (rateHealth is nil): no speed for them.
                rates[item.id] = fleetRateTracker.update(id: item.id, health: item.rateHealth, at: polled)
            }
            fleetRateTracker.keep(only: Set(items.map(\.id)))
            fleet = items
            fleetRates = rates
            fleetLoaded = true
            fleetError = nil
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError {
            fleetError = e.message
        } catch {
            fleetError = error.localizedDescription
        }
    }

    /// Admins and owners see "Güncelle"; until the role is known it is shown too (the server answers 403 otherwise).
    var canUpdateDevices: Bool { FleetUpdate.canUpdate(role: me?.role) }

    func askUpdate(_ device: Device) {
        updateConfirm = FleetUpdateTarget(devices: [(id: device.id, name: device.name)], all: false)
    }

    /// "Tümünü güncelle": every online device with an update, confirmed once.
    func askUpdateAll() {
        let targets = FleetUpdate.updateAllTargets(devices, inFlight: updatesInFlight)
        guard !targets.isEmpty else {
            updateOutcome = FleetUpdateOutcome(text: L.t("Güncellenecek çevrimiçi cihaz yok."), needsRoot: false)
            return
        }
        updateConfirm = FleetUpdateTarget(devices: targets.map { (id: $0.id, name: $0.name) }, all: true)
    }

    /// Posts the update for each device, one request per device at a time, then refreshes the list.
    func runUpdate(_ target: FleetUpdateTarget) async {
        guard let token else {
            updateOutcome = FleetUpdateOutcome(text: L.t("Önce oturum aç."), needsRoot: false)
            return
        }
        let gateway = self.gateway
        var lines: [String] = []
        var needsRoot = false
        for device in target.devices {
            guard updatesInFlight.insert(device.id).inserted else { continue }
            do {
                let result = try await gateway.requestAgentUpdate(token: token, deviceId: device.id)
                lines.append(FleetUpdate.resultText(result, name: device.name))
            } catch {
                if FleetUpdate.needsRoot(error) {
                    needsRoot = true
                    lines.append(device.name + ": " + FleetUpdate.errorText(error, name: device.name))
                } else {
                    lines.append(FleetUpdate.errorText(error, name: device.name))
                }
            }
            updatesInFlight.remove(device.id)
        }
        await sync()
        guard !lines.isEmpty else { return }
        updateOutcome = FleetUpdateOutcome(text: lines.joined(separator: "\n"), needsRoot: needsRoot)
    }

    // MARK: Alarmlar

    private var alertClient: PhoneAlerts.Client? {
        token.map { PhoneAlerts.Client(server: server, token: $0) }
    }

    /// A tapped alert notification.
    func openAlerts() async {
        tab = .alerts
        await refreshAlerts()
    }

    /// The first time: everything still open and what resolved in the last 24 hours; then only what
    /// changed since the last reply. New and resolved alerts are notified here (no Apple push yet).
    func refreshAlerts() async {
        guard let client = alertClient, !alertsFetching else { return }
        alertsFetching = true
        lastAlerts = Date()
        defer { alertsFetching = false }
        if alertSettings == nil || Date().timeIntervalSince(lastAlertSettings) >= PhoneAlerts.settingsEvery {
            await loadAlertSettings()
        }
        let now = Date()
        do {
            var changes = PhoneAlerts.Changes()
            if !alertFeed.loaded {
                let open = try await client.list(state: "open", since: nil)
                let recent = try await client.list(state: "all", since: PhoneAlerts.since(now.addingTimeInterval(-PhoneAlerts.resolvedKeep)))
                _ = alertFeed.apply(PhoneAlerts.Page(items: recent.items, observedAt: nil), now: now, baseline: true)
                _ = alertFeed.apply(open, now: now, baseline: true)
            } else {
                let page = try await client.list(state: "all", since: alertFeed.since)
                changes = alertFeed.apply(page, now: now)
            }
            guard token != nil else { return }
            alerts = alertFeed.items(now: now)
            alertsLoaded = true
            alertsError = nil
            if notifications {
                let shown = (changes.opened + changes.resolved).filter { PhoneAlerts.notifies($0, settings: alertSettings, now: now) }
                for item in shown.prefix(5) { notifier.showAlert(item) }
            }
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError {
            alertsError = e.message
            alertsLoaded = true
        } catch {
            alertsError = error.localizedDescription
            alertsLoaded = true
        }
    }

    func loadAlertSettings() async {
        guard let client = alertClient else { return }
        lastAlertSettings = Date()
        do {
            alertSettings = try await client.settings()
            alertSettingsError = nil
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError {
            alertSettingsError = e.message
        } catch {
            alertSettingsError = error.localizedDescription
        }
    }

    /// "Ayrıntılar": the evidence the server gathered around the alert (read-only). Throws the
    /// server's refusal as GatewayError; a lost session signs out as everywhere else.
    func alertContext(_ item: PhoneAlerts.Item) async throws -> ServerAlertContext {
        guard let client = alertClient else {
            throw GatewayError(.unauthorized, 401, "unauthorized", Texts.signedOutByServer)
        }
        do {
            return try await client.context(item.id)
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
            throw e
        }
    }

    /// "Onayla": someone is on it (changes nothing on the device).
    func acknowledge(_ item: PhoneAlerts.Item) async {
        guard let client = alertClient, acknowledging.insert(item.id).inserted else { return }
        defer { acknowledging.remove(item.id) }
        do {
            if let updated = try await client.acknowledge(item.id) {
                alertFeed.put(updated)
                alerts = alertFeed.items(now: Date())
            }
            notifier.remove(["alert:" + item.id])
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
        } catch let e as GatewayError where e.code == "already_resolved" {
            alertsError = L.t("Bu alarm zaten düzelmiş.")
            await refreshAlerts()
        } catch let e as GatewayError {
            alertsError = e.message
        } catch {
            alertsError = error.localizedDescription
        }
    }

    /// One settings change, then the settings read again (also after a failure: part may have gone through).
    private func changeAlertSettings(_ call: (PhoneAlerts.Client) async throws -> Void) async {
        guard let client = alertClient else { return }
        alertSaving = true
        defer { alertSaving = false }
        do {
            try await call(client)
            alertSettingsError = nil
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
            return
        } catch let e as GatewayError {
            alertSettingsError = e.status == 403 ? L.t("Kuralları ve sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir.")
                : (e.code == "invalid_request" ? (e.serverMessage ?? e.message) : e.message)
        } catch {
            alertSettingsError = error.localizedDescription
        }
        let error = alertSettingsError
        await loadAlertSettings()
        if error != nil { alertSettingsError = error }
    }

    func setAlertRule(_ scope: PhoneAlerts.Scope, rule: String, enabled: Bool? = nil, threshold: Int? = nil, samples: Int? = nil) async {
        await changeAlertSettings { try await $0.putRule(PhoneAlerts.ruleBody(scope, rule: rule, enabled: enabled, threshold: threshold, samples: samples)) }
    }

    func resetAlertRule(_ scope: PhoneAlerts.Scope, rule: String) async {
        await changeAlertSettings { try await $0.putRule(PhoneAlerts.resetBody(scope, rule: rule)) }
    }

    /// "Varsayılana dön" for every rule this device or server overrides.
    func resetAlertTarget(_ target: PhoneAlerts.Target) async {
        let rules = target.rules.filter { $0.source == "target" }.map(\.rule)
        guard !rules.isEmpty else { return }
        await changeAlertSettings { client in
            for rule in rules { try await client.putRule(PhoneAlerts.resetBody(target.scope, rule: rule)) }
        }
    }

    func muteAlerts(_ scope: PhoneAlerts.Scope, minutes: Int) async {
        await changeAlertSettings { try await $0.addMute(PhoneAlerts.muteBody(scope, minutes: minutes)) }
    }

    func unmuteAlerts(_ mute: PhoneAlerts.Mute) async {
        await changeAlertSettings { try await $0.removeMute(mute.id) }
    }

    func setAlertPreferences(push: Bool? = nil, email: Bool? = nil, minSeverity: String? = nil) async {
        await changeAlertSettings {
            try await $0.putPreferences(PhoneAlerts.preferencesBody(push: push, email: email, minSeverity: minSeverity))
        }
    }

    // MARK: Uç noktalar

    /// An endpoint alert: Uç noktalar with that check's details.
    func openEndpoint(_ id: String) {
        endpointFocus = id.isEmpty ? nil : id
        tab = .endpoints
    }

    func refreshEndpoints() async {
        guard let token, !endpointsFetching else { return }
        endpointsFetching = true
        defer { endpointsFetching = false }
        do {
            endpointChecks = try await gateway.endpointChecks(token: token)
            endpointsError = nil
        } catch let e as GatewayError where e.kind == .unauthorized {
            signOutLocally(message: e.message)
            return
        } catch let e as GatewayError {
            endpointsError = e.status == 404 && e.code.isEmpty ? L.t("Bu sunucu uç nokta denetimini henüz desteklemiyor.") : e.message
        } catch {
            endpointsError = error.localizedDescription
        }
        endpointsLoaded = true
    }

    /// The text for a refused endpoint request.
    func endpointErrorText(_ error: Error) -> String {
        if let e = error as? GatewayError {
            if e.kind == .unauthorized { signOutLocally(message: e.message) }
            return EndpointChecks.errorText(code: e.code, field: e.field, fallback: e.message)
        }
        return error.localizedDescription
    }

    /// Runs a change (pause, resume, delete, save), then reads the list again; nil on success, else the error text.
    func changeEndpoint(_ call: (GatewayClient, String) async throws -> Void) async -> String? {
        guard let token else { return L.t("Önce oturum aç.") }
        var failure: String?
        do {
            try await call(gateway, token)
        } catch {
            failure = endpointErrorText(error)
        }
        await refreshEndpoints()
        return failure
    }

    // MARK: helpers

    func placeName(_ item: ApprovalRequest) -> String {
        item.placeName(Dictionary(devices.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a }))
    }

    func setLanguage(_ code: String) {
        L.use(L.resolve(code))
        language = code
    }
}
