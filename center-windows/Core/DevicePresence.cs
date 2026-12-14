using System.Globalization;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>One disk in a pre-sign-in presence report.</summary>
public sealed class PresenceDisk
{
    [JsonPropertyName("mount")] public string Mount { get; set; } = "";
    [JsonPropertyName("usedBytes")] public double UsedBytes { get; set; }
    [JsonPropertyName("totalBytes")] public double TotalBytes { get; set; }
}

/// <summary>The basic health the Windows helper reports before anyone signs in.</summary>
public sealed class PresenceMetrics
{
    [JsonPropertyName("cpuPercent")] public double? CpuPercent { get; set; }
    [JsonPropertyName("memUsedBytes")] public double? MemUsedBytes { get; set; }
    [JsonPropertyName("memTotalBytes")] public double? MemTotalBytes { get; set; }
    [JsonPropertyName("disks")] public List<PresenceDisk>? Disks { get; set; }
}

/// <summary>A device's presence while it is "booted" (null otherwise).</summary>
public sealed class PresenceInfo
{
    /// <summary>The last report (ISO, as sent).</summary>
    [JsonPropertyName("at")] public string? At { get; set; }
    /// <summary>When the machine booted (ISO; null: not known).</summary>
    [JsonPropertyName("bootedAt")] public string? BootedAt { get; set; }
    [JsonPropertyName("metrics")] public PresenceMetrics? Metrics { get; set; }
}

/// <summary>
/// Pre-sign-in presence (docs/DEVICE_PRESENCE.md): a Windows PC that is on
/// while no one has signed in is "booted" — shown as "Açık, oturum açılmadı"
/// in amber, with its boot time, CPU, memory and disk, never as offline.
/// Nothing else can be done on it until someone signs in. Older gateways send
/// no <c>state</c>: then <c>online</c> decides as before.
/// </summary>
public static class DevicePresence
{
    public const string Online = "online";
    public const string Booted = "booted";
    public const string Offline = "offline";

    /// <summary>"online" (connected), "booted" or "offline"; connected always wins.</summary>
    public static string StateOf(bool online, string? state) =>
        online ? Online : state == Booted ? Booted : Offline;

    public static bool IsBooted(Device device) => StateOf(device.Online, device.State) == Booted;
    public static bool IsBooted(FleetItem item) => !item.IsSsh && StateOf(item.Online, item.State) == Booted;

    public static string Label => L.T("Açık, oturum açılmadı");
    /// <summary>The device detail's banner while booted.</summary>
    public static string Banner => L.T("Bu bilgisayar açık ama oturum açılmadı. Dosya, komut ve hizmet işlemleri oturum açılınca kullanılabilir.");

    /// <summary>Memory in use, 0-100 (null: not known).</summary>
    public static double? MemoryPercent(PresenceMetrics? m) =>
        m?.MemUsedBytes is { } used && m.MemTotalBytes is { } total && total > 0 ? Math.Clamp(used / total * 100, 0, 100) : null;

    /// <summary>The fullest disk and how full it is (null: none known).</summary>
    public static (string Mount, double Percent)? FullestDisk(PresenceMetrics? m)
    {
        (string, double)? best = null;
        foreach (var d in m?.Disks ?? [])
        {
            if (d is null || d.TotalBytes <= 0) continue;
            var pct = Math.Clamp(d.UsedBytes / d.TotalBytes * 100, 0, 100);
            if (best is null || pct > best.Value.Item2) best = (d.Mount, pct);
        }
        return best;
    }

    /// <summary>"Açılış: 43 dk önce · CPU %7 · Bellek %19 · Disk %24 (C:\)", each part when known.</summary>
    public static string Summary(PresenceInfo? presence, DateTimeOffset now)
    {
        if (presence is null) return "";
        var parts = new List<string>();
        if (DateTimeOffset.TryParse(presence.BootedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var boot))
            parts.Add(L.F("Açılış: {0}", FleetView.Ago(boot, now)));
        var m = presence.Metrics;
        if (m?.CpuPercent is { } cpu && !double.IsNaN(cpu)) parts.Add("CPU " + FleetText.Percent(Math.Clamp(cpu, 0, 100)));
        if (MemoryPercent(m) is { } mem) parts.Add(L.F("Bellek {0}", FleetText.Percent(mem)));
        if (FullestDisk(m) is { } disk)
            parts.Add(L.F("Disk {0}", FleetText.Percent(disk.Percent)) + (disk.Mount.Length > 0 ? $" ({disk.Mount})" : ""));
        return string.Join(" · ", parts);
    }

    /// <summary>The status line of a booted device: the label and its summary.</summary>
    public static string StatusLine(PresenceInfo? presence, DateTimeOffset now) =>
        string.Join(" · ", new[] { Label, Summary(presence, now) }.Where(s => s.Length > 0));
}
