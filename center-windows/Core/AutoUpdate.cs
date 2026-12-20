namespace Wecommander.Center.Core;

/// <summary>
/// "Otomatik güncelle": when a newer app (with the agent inside it) is
/// published, this copy installs it by itself, but only once the computer
/// has been idle for a while and no terminal is open, so it never cuts into
/// someone's work. A version that was already tried is not tried again for
/// six hours (a failed attempt is reported the usual way). The Store copy is
/// updated by the Store and never by this.
///
/// "Zorunlu güncelleme": when the gateway marks this computer's agent as
/// below the minimum version (update_required), the update starts even if
/// "Otomatik güncelle" is off, at once: also while the computer is in use
/// or a terminal is open (the platform admin decided it).
/// </summary>
public static class AutoUpdate
{
    /// <summary>No keyboard or mouse input for this long counts as idle.</summary>
    public static readonly TimeSpan IdleNeeded = TimeSpan.FromMinutes(10);
    /// <summary>The same version is not tried again sooner than this.</summary>
    public static readonly TimeSpan RetryAfter = TimeSpan.FromHours(6);

    public static bool ShouldStart(
        bool enabled, bool canUpdate, bool updating,
        int? current, int? latest,
        TimeSpan idle, int openTerminals,
        int? lastTriedBuild, DateTime? lastTriedAt, DateTime now, bool required = false)
    {
        if (!(enabled || required) || !canUpdate || updating) return false;
        if (current is null || latest is null || latest <= current) return false;
        if (!required && (idle < IdleNeeded || openTerminals > 0)) return false;
        if (lastTriedBuild == latest && lastTriedAt is { } at && now - at < RetryAfter) return false;
        return true;
    }
}
