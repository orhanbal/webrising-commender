import Foundation

/// "Otomatik güncelle": when a newer app (with the agent inside it) is
/// published, this copy installs it by itself, but only once the Mac has been
/// idle for a while and no terminal is open, so it never cuts into someone's
/// work. A version that was already tried is not tried again for six hours
/// (a failed attempt is reported the usual way). Same rules as Windows
/// (center-windows/Core/AutoUpdate.cs).
///
/// "Zorunlu güncelleme": when the gateway marks this Mac's agent as below the
/// minimum version (update_required), the update starts even if "Otomatik
/// güncelle" is off, at once: also while the Mac is in use or a terminal is
/// open (the platform admin decided it).
public enum AutoUpdatePolicy {
    /// No keyboard or mouse input for this long counts as idle.
    public static let idleNeeded: TimeInterval = 10 * 60
    /// The same version is not tried again sooner than this.
    public static let retryAfter: TimeInterval = 6 * 60 * 60

    public static func shouldStart(enabled: Bool, canUpdate: Bool, updating: Bool,
                                   current: Int?, latest: Int?,
                                   idle: TimeInterval, openTerminals: Int,
                                   lastTriedBuild: Int?, lastTriedAt: Date?, now: Date,
                                   required: Bool = false) -> Bool {
        guard enabled || required, canUpdate, !updating else { return false }
        guard let current, let latest, latest > current else { return false }
        guard required || (idle >= idleNeeded && openTerminals == 0) else { return false }
        if lastTriedBuild == latest, let at = lastTriedAt, now.timeIntervalSince(at) < retryAfter { return false }
        return true
    }
}
