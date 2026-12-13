import AppKit
import CenterCore
import UserNotifications

/// macOS notifications through UNUserNotificationCenter. An approval request
/// is a notification with Onayla / Reddet actions (category "approval"); the
/// actions call the gateway in-process, so no URL scheme or other program can
/// approve. macOS cannot update a delivered notification in place, so the
/// deadline is written into it and the menu bar and panel count down.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let approvalCategory = "approval"
    static let approveAction = "approve"
    static let denyAction = "deny"

    /// Authorization as the panel shows it: "authorized", "denied", "notDetermined", "noAlerts".
    private(set) var state = "authorized"

    var onDecision: ((_ id: String, _ device: String, _ approve: Bool) -> Void)?
    var onOpen: (() -> Void)?
    /// A server alert's notification was clicked: Alarmlar opens.
    var onOpenAlerts: (() -> Void)?
    /// A remediation proposal's notification was clicked: Öneriler opens on it.
    var onOpenRemediation: ((String) -> Void)?
    var onStateChange: (() -> Void)?

    private var center: UNUserNotificationCenter { .current() }

    func start() {
        center.delegate = self
        let approve = UNNotificationAction(identifier: Self.approveAction, title: L.t("Onayla"), options: [])
        let deny = UNNotificationAction(identifier: Self.denyAction, title: L.t("Reddet"), options: [.destructive])
        let category = UNNotificationCategory(
            identifier: Self.approvalCategory, actions: [approve, deny], intentIdentifiers: [],
            options: [.customDismissAction])
        center.setNotificationCategories([category])
        refresh()
    }

    /// Asks for permission when macOS has not asked yet; afterwards it only reads the state.
    func requestPermission(then done: (() -> Void)? = nil) {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] _, _ in
            DispatchQueue.main.async {
                self?.refresh()
                done?()
            }
        }
    }

    func refresh() {
        center.getNotificationSettings { [weak self] settings in
            let next: String
            switch settings.authorizationStatus {
            case .denied: next = "denied"
            case .notDetermined: next = "notDetermined"
            default: next = settings.alertSetting == .disabled || settings.alertStyle == UNAlertStyle.none ? "noAlerts" : "authorized"
            }
            DispatchQueue.main.async {
                guard let self, self.state != next else { return }
                self.state = next
                self.onStateChange?()
            }
        }
    }

    var blocked: Bool { state == "denied" || state == "noAlerts" }

    func showApproval(_ item: ApprovalRequest, device: String) {
        let content = UNMutableNotificationContent()
        let what = item.summary.isEmpty ? Texts.kindLabel(item.actionKind) : item.summary
        content.title = L.f("Onay bekliyor · {0}", device)
        content.subtitle = what
        content.body = L.f("{0} · yalnız bu işlem, bir kez\n", Texts.kindLabel(item.actionKind)) +
            Texts.deadline(item.expiresAt, now: Date())
        content.sound = .default
        content.categoryIdentifier = Self.approvalCategory
        content.threadIdentifier = "approvals"
        content.interruptionLevel = .active
        content.userInfo = ["id": item.id, "device": device]
        center.add(UNNotificationRequest(identifier: item.id, content: content, trigger: nil))
    }

    func showPlain(_ title: String, _ body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.threadIdentifier = "info"
        center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    /// A server alert opened or resolved; a click opens Alarmlar.
    func showAlert(_ title: String, _ body: String, id: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.threadIdentifier = "alerts"
        content.sound = .default
        content.userInfo = ["alert": id]
        center.add(UNNotificationRequest(identifier: "alert-" + id + "-" + UUID().uuidString, content: content, trigger: nil))
    }

    /// A new remediation proposal waiting for a decision, or the end of one; a click opens it in Öneriler.
    /// Only the id and the title: the steps are read and approved in the window.
    func showRemediation(_ notice: RemediationNotice) {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.threadIdentifier = "remediations"
        content.sound = .default
        content.interruptionLevel = .active
        content.userInfo = ["remediation": notice.id]
        center.add(UNNotificationRequest(identifier: "remediation-" + notice.id + "-" + notice.state, content: content, trigger: nil))
    }

    /// An AI proposal to remove an old, offline device; a click opens Öneriler, where it is decided.
    func showDeviceRemoval(_ item: DeviceRemovalItem) {
        let content = UNMutableNotificationContent()
        content.title = DeviceRemovals.notificationTitle(item)
        content.body = item.reason
        content.threadIdentifier = "remediations"
        content.sound = .default
        content.interruptionLevel = .active
        // An empty remediation id: the window opens on its list, the removals on top.
        content.userInfo = ["remediation": ""]
        center.add(UNNotificationRequest(identifier: "device-removal-" + item.id, content: content, trigger: nil))
    }

    func remove(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        center.removeDeliveredNotifications(withIdentifiers: ids)
        center.removePendingNotificationRequests(withIdentifiers: ids)
    }

    func removeAllApprovals() {
        center.getDeliveredNotifications { [weak self] delivered in
            let ids = delivered.filter { $0.request.content.categoryIdentifier == Self.approvalCategory }
                .map { $0.request.identifier }
            self?.remove(ids)
        }
    }

    /// Settings, Notifications, WECOMMANDER Yönetim Merkezi.
    static func openSettings() {
        let urls = [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=app.wecommander.center",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ]
        for text in urls {
            if let url = URL(string: text), NSWorkspace.shared.open(url) { return }
        }
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        let id = info["id"] as? String ?? ""
        let device = info["device"] as? String ?? ""
        // A remediation notice of this app ({remediation: id}) or a push of the gateway ({type: "remediation", id, state}).
        // A device-removal push ({type: "device_removal", id, state}) opens Öneriler on its list.
        let remediation = info["remediation"] as? String ?? (info["type"] as? String == "remediation" ? id : nil)
            ?? (info["type"] as? String == "device_removal" ? "" : nil)
        DispatchQueue.main.async { [weak self] in
            switch response.actionIdentifier {
            case UNNotificationDefaultActionIdentifier where remediation != nil: self?.onOpenRemediation?(remediation ?? "")
            case Self.approveAction where !id.isEmpty: self?.onDecision?(id, device, true)
            case Self.denyAction where !id.isEmpty: self?.onDecision?(id, device, false)
            case UNNotificationDefaultActionIdentifier where info["alert"] != nil: self?.onOpenAlerts?()
            case UNNotificationDefaultActionIdentifier: self?.onOpen?()
            default: break
            }
            completionHandler()
        }
    }
}
