import AppKit
import CenterCore
import Foundation

/// One device on the İzleme page: the latest numbers, the network rates and
/// about ten minutes of CPU and memory for the small history lines.
struct FleetCard: Identifiable, Equatable {
    var item: FleetItem
    var rx: Double?
    var tx: Double?
    var cpuHistory: [Double] = []
    var memoryHistory: [Double] = []
    var id: String { item.id }
}

/// İzleme (FleetPage.swift): reads GET /api/fleet/health every 5 seconds while
/// the page is on screen, every minute in the background while the monitoring
/// history is recorded, and never otherwise. Each reply feeds the cards, the
/// alerts (one notification per device and value until it clears) and, once a
/// minute, the history CSV in the Kayıtlar folder (FleetHistory in CenterCore).
@MainActor
final class FleetMonitor: ObservableObject {
    static let liveEvery: TimeInterval = 5
    /// 10 minutes of 5-second polls.
    static let historyPoints = 120

    @Published private(set) var cards: [FleetCard] = []
    @Published private(set) var loaded = false
    /// Why the last read failed; nil when it worked.
    @Published private(set) var errorText: String?
    @Published private(set) var lastUpdate: Date?
    /// The monitoring history: the last write, or why it failed.
    @Published private(set) var lastHistoryWrite: Date?
    @Published private(set) var historyError: String?

    /// The main window is on screen (set by AppDelegate); the page alone is not enough.
    var windowVisible: @MainActor () -> Bool = { false }
    private var pageShown = false
    private var running = false
    private var lastFetch = Date.distantPast
    private var lastHistory = Date.distantPast
    private var lastPurge = Date.distantPast
    private var liveRates = FleetRateTracker()
    private var historyRates = FleetRateTracker()
    private var alerts = FleetAlertTracker()

    /// Devices whose update is running: the page is read every 3 seconds meanwhile.
    var updatingCount: Int { UpdateProgressText.runningCount(cards.map { $0.item }) }

    /// The cards İzleme shows for a chip and a search, most important first (FleetSort).
    func visibleCards(filter: FleetFilter, query: String) -> [FleetCard] {
        let byId = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return FleetSort.visible(cards.map(\.item), filter: filter, query: query).compactMap { byId[$0.id] }
    }

    /// The page is on screen in a visible window: poll every 5 seconds.
    var live: Bool { pageShown && windowVisible() }

    /// The İzleme page appeared or went away.
    func setShown(_ shown: Bool) {
        if shown && !pageShown { lastFetch = .distantPast }
        pageShown = shown
    }

    /// Switched on, or the folder changed: write on the next read.
    func restartHistory() {
        lastHistory = .distantPast
        lastPurge = .distantPast
        historyError = nil
        historyRates = FleetRateTracker()
    }

    /// Signed out: nothing of the old account stays on screen.
    func reset() {
        cards = []
        loaded = false
        errorText = nil
        lastUpdate = nil
        liveRates = FleetRateTracker()
        historyRates = FleetRateTracker()
        alerts = FleetAlertTracker()
    }

    /// Called every second from AppModel's tick.
    func tick(settings: CenterSettings, token: String?, notifier: Notifier) {
        guard let token, !running else { return }
        let recording = Self.recording(settings)
        let every: TimeInterval
        if live { every = updatingCount > 0 ? UpdateProgressText.refreshEvery : Self.liveEvery } else if recording { every = FleetHistory.interval } else { return }
        guard Date().timeIntervalSince(lastFetch) >= every else { return }
        lastFetch = Date()
        running = true
        let server = settings.server
        Task {
            await fetch(server: server, token: token, settings: settings, notifier: notifier)
            running = false
        }
    }

    static func recording(_ settings: CenterSettings) -> Bool {
        settings.monitorHistoryEnabled && !(settings.aiLogFolder ?? "").isEmpty
    }

    private func fetch(server: String, token: String, settings: CenterSettings, notifier: Notifier) async {
        let now = Date()
        let items: [FleetItem]
        do {
            items = try await GatewayClient(baseURL: server).fleetHealth(token: token)
        } catch let e as GatewayError {
            errorText = e.message
            return
        } catch {
            errorText = error.localizedDescription
            return
        }
        errorText = nil
        apply(items, at: now)
        // Evaluated on every reply, so switching alerts on later does not raise old ones at once.
        let raised = alerts.evaluate(items)
        if settings.monitorAlerts {
            for alert in raised.prefix(5) { notifier.showPlain("WECOMMANDER", alert.text) }
        }
        if Self.recording(settings), now.timeIntervalSince(lastHistory) >= FleetHistory.interval - 1 {
            lastHistory = now
            await writeHistory(items, at: now, settings: settings)
        }
    }

    private func apply(_ items: [FleetItem], at now: Date) {
        // Not watched for a while: an old history line would join across the gap.
        let stale = lastUpdate.map { now.timeIntervalSince($0) > Double(Self.historyPoints) * Self.liveEvery } ?? true
        var next: [FleetCard] = []
        for item in items {
            var card = cards.first { $0.id == item.id } ?? FleetCard(item: item)
            card.item = item
            if stale { card.cpuHistory = []; card.memoryHistory = [] }
            let health = item.online ? item.health : nil
            // SSH servers have no network counters: no speed is tracked for them.
            let rates = liveRates.update(id: item.id, health: item.rateHealth, at: now)
            card.rx = rates.rx
            card.tx = rates.tx
            if let cpu = health?.cpuPercent { Self.push(cpu, to: &card.cpuHistory) }
            if let memory = health?.memoryPercent { Self.push(memory, to: &card.memoryHistory) }
            next.append(card)
        }
        liveRates.keep(only: Set(items.map(\.id)))
        cards = next
        loaded = true
        lastUpdate = now
    }

    private static func push(_ value: Double, to history: inout [Double]) {
        history.append(value)
        if history.count > historyPoints { history.removeFirst(history.count - historyPoints) }
    }

    private func writeHistory(_ items: [FleetItem], at now: Date, settings: CenterSettings) async {
        guard let path = settings.aiLogFolder, !path.isEmpty else { return }
        let folder = URL(fileURLWithPath: path, isDirectory: true)
        let rows = FleetHistory.rows(items, at: now, rates: &historyRates)
        let failure = await Task.detached { FleetHistory.write(rows, to: folder) }.value
        if let failure {
            historyError = L.f("Klasöre yazılamadı: {0}. Bağlantı gelince kaldığı yerden devam eder.", failure.localizedDescription)
            return
        }
        historyError = nil
        lastHistoryWrite = now
        let days = settings.aiLogRetentionDays
        if days > 0, now.timeIntervalSince(lastPurge) >= 24 * 3600 {
            lastPurge = now
            _ = await Task.detached { AiOperationLog.purge(folder: folder, days: days) }.value
        }
    }
}
