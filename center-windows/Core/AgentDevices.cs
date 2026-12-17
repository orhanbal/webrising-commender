namespace Wecommander.Center.Core;

/// <summary>
/// The account's agent devices in the Servers list ("Agent ile bağlı"): the
/// machines connected through the WECOMMANDER agent, next to the saved SSH
/// hosts. Their terminal and files open in the app's own windows
/// (DeviceTerminalWindow, DeviceFilesWindow), AI permissions in AiPermissionsWindow; a
/// device can also be saved as an SSH host with its name and address filled in.
/// </summary>
public static class AgentDevices
{
    /// <summary>Not revoked, matching the search (name, host name, platform); online first, then by name.</summary>
    public static IReadOnlyList<Device> Visible(IEnumerable<Device> devices, string? query)
    {
        var q = (query ?? "").Trim();
        return devices
            .Where(d => d.RevokedAt is null)
            .Where(d => q.Length == 0
                || d.Name.Contains(q, StringComparison.OrdinalIgnoreCase)
                || (d.Hostname ?? "").Contains(q, StringComparison.OrdinalIgnoreCase)
                || PlatformName(d.Platform).Contains(q, StringComparison.OrdinalIgnoreCase))
            .OrderByDescending(d => d.Online)
            .ThenBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
    }

    public static string PlatformName(string? platform)
    {
        var p = (platform ?? "").ToLowerInvariant();
        // "darwin" contains "win": macOS is checked first.
        if (p.Contains("mac") || p.Contains("darwin")) return "macOS";
        if (p.Contains("win")) return "Windows";
        if (p.Contains("linux")) return "Linux";
        return platform ?? "";
    }

    /// <summary>The logo of a device's operating system (Windows, Apple, Linux's Tux); null when unknown.</summary>
    public static IconName? PlatformIcon(string? platform) => PlatformName(platform) switch
    {
        "Windows" => IconName.OsWindows,
        "macOS" => IconName.OsApple,
        "Linux" => IconName.OsLinux,
        _ => null,
    };

    /// <summary>The dark rounded tile behind a device's logo (the same in light and dark mode).</summary>
    public const uint LogoTile = 0xFF0F0F10;

    /// <summary>
    /// A device's operating system logo as coloured layers, drawn in order on
    /// <see cref="LogoTile"/>: Windows 11's four panes in their light-to-deep blue,
    /// Apple in white, Tux in black, white and yellow. Null when the platform is unknown (a generic glyph instead).
    /// </summary>
    public static IReadOnlyList<LogoLayer>? PlatformLogo(string? platform) => PlatformIcon(platform) switch
    {
        IconName.OsWindows => [new(IconName.OsWindowsLogo, false, 0xFF7CDCFF, 0xFF0A9BFF)],
        IconName.OsApple => [new(IconName.OsAppleLogo, false, 0xFFFFFFFF)],
        IconName.OsLinux => [new(IconName.OsLinux, false, 0xFF000000), new(IconName.OsLinuxLight, false, 0xFFFFFFFF),
            new(IconName.OsLinuxAccent, false, 0xFFF5BD0C)],
        _ => null,
    };

    /// <summary>The address to prefill when saving the device as an SSH host: its host name, else its name.</summary>
    public static string Address(Device device) =>
        string.IsNullOrWhiteSpace(device.Hostname) ? device.Name.Trim() : device.Hostname.Trim();

    /// <summary>A saved SSH/Mosh host already points at this device (address, short name or label equals its name or host name).</summary>
    public static bool HasSavedHost(Device device, IEnumerable<CoreHost> hosts)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var n in new[] { device.Name, device.Hostname })
            if (!string.IsNullOrWhiteSpace(n)) { names.Add(n.Trim()); names.Add(Short(n.Trim())); }
        return hosts.Where(h => h.IsSsh).Any(h =>
            new[] { h.Host, h.Label }.Any(v => !string.IsNullOrWhiteSpace(v) && (names.Contains(v.Trim()) || names.Contains(Short(v.Trim())))));
    }

    private static string Short(string name)
    {
        var dot = name.IndexOf('.');
        return dot > 0 && !char.IsDigit(name[0]) ? name[..dot] : name;
    }

    /// <summary>What the list shows, to redraw only when it changed (the panel syncs every few seconds).</summary>
    public static string Signature(IEnumerable<Device> devices) =>
        string.Join("|", devices.Where(d => d.RevokedAt is null).OrderBy(d => d.Id, StringComparer.Ordinal)
            .Select(d => $"{d.Id}:{d.Name}:{d.Hostname}:{d.Platform}:{d.Online}:{d.AgentVersion}:{d.UpdateAvailable}:{d.UpdateRequestedAt}:{d.Update?.Stage}:{d.Update?.Percent}:{d.Update?.Message}:{d.SupersededBy}:{d.UpdateOffline}:{d.AppStore}:{d.LastSeenAt}"));
}

/// <summary>
/// One layer of a logo: the icon, its Bold variant or not, and its colour (ARGB);
/// with <paramref name="ArgbEnd"/>, a gradient from the top left to the bottom right.
/// </summary>
public sealed record LogoLayer(IconName Icon, bool Bold, uint Argb, uint? ArgbEnd = null);
