import Foundation

/// One machine, one device record (docs/DEVICE_IDENTITY.md).
///
/// The server marks an old record of a machine that enrolled again
/// (`supersededBy`: the newer record) and says when an update request waits
/// for a device that has been offline for more than 10 minutes
/// (`updateOffline`). A card never shows a "waiting for the update" bar for
/// either: an old record gets "Bu cihaz yeniden kaydedilmiş — eski kayıt" with
/// "Eski kaydı kaldır", a long-offline device one line saying the update runs
/// when it connects. Older servers still send a running stage for such a
/// device, so the app also hides it by itself.
public enum DeviceIdentity {
    /// No update progress is shown for a device offline longer than this.
    public static let offlineUpdateSeconds: TimeInterval = 600

    public static var supersededText: String { L.t("Bu cihaz yeniden kaydedilmiş — eski kayıt") }
    public static var removeButton: String { L.t("Eski kaydı kaldır") }
    public static func removeTitle(_ name: String) -> String { L.f("{0} eski kaydı kaldırılsın mı?", name) }
    public static var removeText: String {
        L.t("Bilgisayar yeni kaydıyla bağlı; bu eski kayıt bir günden uzun süredir çevrimdışı. Kaldırınca eski kaydın erişimi iptal edilir (geçmişi denetim kaydında kalır). Bilgisayarın kendisi etkilenmez.")
    }
    public static var removedText: String { L.t("Eski kayıt kaldırıldı.") }
    public static var offlineUpdateText: String { L.t("Çevrimdışı — güncelleme bağlanınca yapılacak") }

    /// Not connected, and last seen (or never seen) more than `offlineUpdateSeconds` ago.
    public static func offlineTooLong(online: Bool, lastSeenAt: String?, now: Date) -> Bool {
        if online { return false }
        guard let text = lastSeenAt, let seen = GatewayDates.parse(text) else { return true }
        return now.timeIntervalSince(seen) > offlineUpdateSeconds
    }

    /// What a device card shows about its update.
    public enum Shown: Equatable, Sendable {
        /// The usual update row (the progress may be nil).
        case normal(DeviceUpdateProgress?)
        /// "Çevrimdışı — güncelleme bağlanınca yapılacak": no bar, no button.
        case offlineWaiting
        /// An old record: only the note and "Eski kaydı kaldır".
        case superseded
    }

    public static func shown(supersededBy: String?, updateOffline: Bool, progress: DeviceUpdateProgress?,
                             online: Bool, lastSeenAt: String?, now: Date) -> Shown {
        if let id = supersededBy, !id.isEmpty { return .superseded }
        let longOffline = offlineTooLong(online: online, lastSeenAt: lastSeenAt, now: now)
        if updateOffline || (longOffline && progress?.isRunning == true) { return .offlineWaiting }
        return .normal(progress)
    }

    /// The message after a failed "Eski kaydı kaldır".
    public static func removeErrorText(_ error: Error) -> String {
        if let e = error as? GatewayError {
            if e.code == "device_online" { return L.t("Bu cihaz yeniden bağlandı; kaldırılmadı.") }
            return e.message
        }
        return error.localizedDescription
    }
}
