import Foundation
import UserNotifications
import CenterCore

/// Approval notifications with Approve and Deny. Approve needs the phone to
/// be unlocked (and Face ID when the setting is on); Deny works from the
/// lock screen. Until Apple push is set up, they are shown while the app
/// is open.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let category = "approval"
    static let approve = "approve"
    static let deny = "deny"

    private let center = UNUserNotificationCenter.current()
    /// Called with (request id, approve) for a tapped action.
    var onDecision: ((String, Bool) async -> Void)?
    /// A tapped alert notification: open Alarmlar.
    var onOpenAlerts: (() async -> Void)?
    /// A tapped remediation proposal notification: Onaylar opens on it (PhoneRemediationsView.swift).
    var onOpenRemediation: ((String) async -> Void)?

    override init() {
        super.init()
        center.delegate = self
        let approve = UNNotificationAction(identifier: Self.approve, title: L.t("Onayla"),
                                           options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: Self.deny, title: L.t("Reddet"), options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.category, actions: [approve, deny], intentIdentifiers: []),
        ])
    }

    func requestPermission() {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func showApproval(_ item: ApprovalRequest, device: String) {
        let content = UNMutableNotificationContent()
        content.title = "\(Texts.kindLabel(item.actionKind)) · \(device)"
        content.body = item.summary.isEmpty ? L.t("Yapay zekâ onay bekliyor") : String(item.summary.prefix(300))
        content.sound = .default
        content.categoryIdentifier = Self.category
        content.userInfo = ["id": item.id]
        content.interruptionLevel = .timeSensitive
        center.add(UNNotificationRequest(identifier: item.id, content: content, trigger: nil))
    }

    /// An alert that opened or resolved: "Kritik alarm · web-01" / "Disk %92 dolu". The resolution
    /// replaces the open one (same identifier).
    func showAlert(_ item: PhoneAlerts.Item) {
        let content = UNMutableNotificationContent()
        let place = item.targetName.isEmpty ? L.t("Cihaz") : item.targetName
        if item.isOpen {
            content.title = (item.isCritical ? L.t("Kritik alarm") : L.t("Alarm")) + " · " + place
        } else {
            content.title = L.f("{0}: düzeldi", place)
        }
        content.body = PhoneAlerts.ruleText(item)
        if item.isOpen { content.sound = .default }
        content.userInfo = ["alert": item.id]
        content.threadIdentifier = "alerts"
        if item.isOpen && item.isCritical { content.interruptionLevel = .timeSensitive }
        center.add(UNNotificationRequest(identifier: "alert:" + item.id, content: content, trigger: nil))
    }

    /// A new remediation proposal waiting for a decision, or the end of one; a tap opens it. Only the
    /// title: the steps are read and approved in the app.
    func showRemediation(_ notice: RemediationNotice) {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        if notice.kind == .proposed {
            content.sound = .default
            content.interruptionLevel = .timeSensitive
        }
        content.userInfo = ["remediation": notice.id]
        content.threadIdentifier = "remediations"
        center.add(UNNotificationRequest(identifier: "remediation:" + notice.id + ":" + notice.state, content: content, trigger: nil))
    }

    /// An AI proposal to remove an old, offline device; a tap opens Öneriler, where it is decided.
    func showDeviceRemoval(_ item: DeviceRemovalItem) {
        let content = UNMutableNotificationContent()
        content.title = DeviceRemovals.notificationTitle(item)
        content.body = item.reason
        content.sound = .default
        // An empty remediation id: Öneriler's list, the removals on top.
        content.userInfo = ["remediation": ""]
        content.threadIdentifier = "remediations"
        center.add(UNNotificationRequest(identifier: "device-removal:" + item.id, content: content, trigger: nil))
    }

    func showPlain(_ title: String, _ body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    func remove(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        center.removeDeliveredNotifications(withIdentifiers: ids)
        center.removePendingNotificationRequests(withIdentifiers: ids)
    }

    func removeAll() {
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }

    func setBadge(_ count: Int) {
        center.setBadgeCount(count) { _ in }
    }

    // Shown as a banner even while the app is open.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
        -> UNNotificationPresentationOptions { [.banner, .sound, .list] }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        if info["alert"] != nil {
            await onOpenAlerts?()
            return
        }
        // This app's notice ({remediation: id}) or, once Apple push is set up, the gateway's {type: "remediation", id, state}.
        // A device-removal push ({type: "device_removal", id, state}) opens Öneriler's list.
        if let id = info["remediation"] as? String ?? (info["type"] as? String == "remediation" ? info["id"] as? String : nil)
            ?? (info["type"] as? String == "device_removal" ? "" : nil) {
            await onOpenRemediation?(id)
            return
        }
        guard let id = response.notification.request.content.userInfo["id"] as? String else { return }
        switch response.actionIdentifier {
        case Self.approve: await onDecision?(id, true)
        case Self.deny: await onDecision?(id, false)
        default: break
        }
    }
}
