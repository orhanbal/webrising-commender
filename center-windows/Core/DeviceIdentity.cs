using System.Globalization;

namespace Wecommander.Center.Core;

/// <summary>
/// One machine, one device record (docs/DEVICE_IDENTITY.md); a port of
/// center-macos/Sources/CenterCore/DeviceIdentity.swift.
///
/// The server marks an old record of a machine that enrolled again
/// (<c>supersededBy</c>: the newer record) and says when an update request
/// waits for a device that has been offline for more than 10 minutes
/// (<c>updateOffline</c>). A card never shows a "waiting for the update" bar
/// for either: an old record gets "Bu cihaz yeniden kaydedilmiş — eski kayıt"
/// with "Eski kaydı kaldır", a long-offline device one line saying the update
/// runs when it connects. Older servers still send a running stage for such a
/// device, so the app also hides it by itself.
/// </summary>
public static class DeviceIdentity
{
    /// <summary>No update progress is shown for a device offline longer than this.</summary>
    public static readonly TimeSpan OfflineUpdate = TimeSpan.FromSeconds(600);

    public enum Kind { Normal, OfflineWaiting, Superseded }

    /// <summary>What a device card shows about its update; <see cref="Progress"/> only for <see cref="Kind.Normal"/>.</summary>
    public readonly record struct Shown(Kind Kind, DeviceUpdate? Progress = null)
    {
        public static Shown Normal(DeviceUpdate? progress) => new(Kind.Normal, progress);
        public static readonly Shown OfflineWaiting = new(Kind.OfflineWaiting);
        public static readonly Shown Superseded = new(Kind.Superseded);
    }

    public static string SupersededText => L.T("Bu cihaz yeniden kaydedilmiş — eski kayıt");
    public static string RemoveButton => L.T("Eski kaydı kaldır");
    public static string RemoveTitle(string name) => L.F("{0} eski kaydı kaldırılsın mı?", name);
    public static string RemoveText => L.T("Bilgisayar yeni kaydıyla bağlı; bu eski kayıt bir günden uzun süredir çevrimdışı. Kaldırınca eski kaydın erişimi iptal edilir (geçmişi denetim kaydında kalır). Bilgisayarın kendisi etkilenmez.");
    public static string RemovedText => L.T("Eski kayıt kaldırıldı.");
    public static string OfflineUpdateText => L.T("Çevrimdışı — güncelleme bağlanınca yapılacak");

    /// <summary>Not connected, and last seen (or never seen) more than <see cref="OfflineUpdate"/> ago.</summary>
    public static bool OfflineTooLong(bool online, DateTimeOffset? lastSeenAt, DateTimeOffset now)
    {
        if (online) return false;
        if (lastSeenAt is not { } seen) return true;
        return now - seen > OfflineUpdate;
    }

    /// <inheritdoc cref="OfflineTooLong(bool, DateTimeOffset?, DateTimeOffset)"/>
    public static bool OfflineTooLong(bool online, string? lastSeenAt, DateTimeOffset now) =>
        OfflineTooLong(online, Time(lastSeenAt), now);

    public static Shown Show(string? supersededBy, bool updateOffline, DeviceUpdate? progress, bool online, DateTimeOffset? lastSeenAt, DateTimeOffset now)
    {
        if (!string.IsNullOrEmpty(supersededBy)) return Shown.Superseded;
        var longOffline = OfflineTooLong(online, lastSeenAt, now);
        if (updateOffline || (longOffline && UpdateProgress.IsRunning(progress))) return Shown.OfflineWaiting;
        return Shown.Normal(progress);
    }

    public static Shown Show(Device device, DateTimeOffset now) =>
        Show(device.SupersededBy, device.UpdateOffline, device.Update, device.Online, device.LastSeenAt, now);

    /// <summary>An İzleme card: the health item, with the device list's fields when the health item lacks them (older gateways).</summary>
    public static Shown Show(FleetItem item, Device? device, DeviceUpdate? progress, DateTimeOffset now) =>
        Show(item.SupersededBy ?? device?.SupersededBy, item.UpdateOffline || device?.UpdateOffline == true, progress, item.Online,
            Time(item.LastSeenAt) ?? device?.LastSeenAt, now);

    public static DateTimeOffset? Time(string? iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    /// <summary>The message after a failed "Eski kaydı kaldır".</summary>
    public static string RemoveErrorText(Exception e) => e switch
    {
        GatewayException { Code: "device_online" } => L.T("Bu cihaz yeniden bağlandı; kaldırılmadı."),
        GatewayException g => g.Message,
        _ => L.T("Eski kayıt kaldırılamadı."),
    };
}
