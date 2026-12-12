import CenterCore
import Foundation

/// Alarmlar: the server's alerts (ServerAlerts in CenterCore). Read every 30
/// seconds while the app runs and is signed in, whether or not a window is
/// open; a notification for each alert that opens and each that resolves
/// ("düzeldi"), when "Alarm bildirimleri" is on, the severity reaches the
/// person's minimum and neither the workspace nor that device is muted (the
/// settings are read every 5 minutes). The open count is the sidebar badge
/// and the menu bar tooltip.
@MainActor
final class AlertMonitor: ObservableObject {
    @Published private(set) var openCount = 0
    /// Every open alert and the ones resolved since the app started (within a day).
    @Published private(set) var items: [ServerAlert] = []
    /// Why the last read failed; nil when it worked.
    @Published private(set) var errorText: String?
    @Published private(set) var settings: ServerAlertSettings?

    private var poller = ServerAlertPoller()
    private var running = false
    private var lastPoll = Date.distantPast
    private var lastSettings = Date.distantPast
    private var generation = 0

    /// Signed out: nothing of the old account stays.
    func reset() {
        generation += 1
        poller.reset()
        openCount = 0
        items = []
        errorText = nil
        settings = nil
        lastPoll = .distantPast
        lastSettings = .distantPast
    }

    /// Read on the next tick ("Yenile", after a change).
    func requestNow(settings readSettings: Bool = false) {
        lastPoll = .distantPast
        if readSettings { lastSettings = .distantPast }
    }

    /// Called every second from AppModel's tick.
    func tick(settings appSettings: CenterSettings, token: String?, notifier: Notifier) {
        guard let token, !running, Date().timeIntervalSince(lastPoll) >= ServerAlerts.pollEvery else { return }
        lastPoll = Date()
        running = true
        let readSettings = Date().timeIntervalSince(lastSettings) >= ServerAlerts.settingsEvery
        if readSettings { lastSettings = Date() }
        let gateway = GatewayClient(baseURL: appSettings.server)
        let path = poller.nextPath
        let round = generation
        let notify = appSettings.monitorAlerts
        Task {
            await poll(gateway: gateway, token: token, path: path, round: round, readSettings: readSettings,
                       notify: notify, notifier: notifier)
            running = false
        }
    }

    private func poll(gateway: GatewayClient, token: String, path: String, round: Int, readSettings: Bool,
                      notify: Bool, notifier: Notifier) async {
        var fresh: ServerAlertSettings?
        if readSettings {
            fresh = try? await gateway.serverAlertSettings(token: token)
            if fresh == nil { lastSettings = .distantPast }
        }
        do {
            let list = try await gateway.serverAlerts(token: token, path: path)
            guard round == generation else { return }
            if let fresh { settings = fresh }
            errorText = nil
            let now = Date()
            let notices = ServerAlerts.filter(poller.apply(list, now: now), settings: settings, now: now)
            publishItems()
            guard notify else { return }
            for notice in notices.prefix(5) {
                let text = ServerAlerts.notification(notice)
                notifier.showAlert(text.title, text.body, id: notice.item.id)
            }
        } catch let error as GatewayError {
            guard round == generation else { return }
            errorText = error.status == 404 && error.code.isEmpty ? L.t("Bu sunucu alarmları henüz desteklemiyor.") : error.message
        } catch {
            guard round == generation else { return }
            errorText = L.t("Alarmlar şu an okunamadı; birazdan yeniden denenecek.")
        }
    }

    private func publishItems() {
        items = poller.items
        openCount = poller.openCount
    }

    /// "Onayla" on an open alert. Throws the server's refusal (409 already_resolved).
    func acknowledge(gateway: GatewayClient, token: String, id: String) async throws -> ServerAlert {
        let item = try await gateway.acknowledgeServerAlert(token: token, id: id)
        poller.update(item)
        publishItems()
        return item
    }

    /// After a change on the settings tab: the page's copy is the newest.
    func setSettings(_ next: ServerAlertSettings) {
        settings = next
        lastSettings = Date()
    }
}
