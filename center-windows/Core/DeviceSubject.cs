namespace Wecommander.Center.Core;

// What the Konteynerler, Servisler, Dosyalar and Terminal screens are about:
// an agent device (/api/devices/{id}/…) or one of the person's shared SSH
// servers (/api/ssh-targets/{target_id}/…). The gateway serves the same routes
// and reply shapes under both base paths; an SSH server has no service journal
// yet, and one shared read-only refuses every change and every shell.

/// <summary>An agent device or a shared SSH server, as the Konteynerler, Servisler, Dosyalar and Terminal screens see it.</summary>
/// <param name="Id">The device's id (a GUID), or the SSH server's gateway target id ("ssh-" + 24 hex).</param>
/// <param name="ReadOnly">An SSH server shared read-only (preset "readonly"): reads work, changes are refused.</param>
/// <param name="Platform">The device's platform ("linux", "windows", …) when known; SSH servers are Linux.</param>
public sealed record DeviceSubject(bool IsSsh, string Id, string Name, bool ReadOnly = false, string? Platform = null)
{
    public static DeviceSubject Device(string deviceId, string name, string? platform = null) => new(false, deviceId, name, Platform: platform);

    /// <summary>A Windows agent device (its services are the Service Control Manager's, its logs the Event Log).</summary>
    public bool IsWindows => !IsSsh && DeviceServices.IsWindowsPlatform(Platform);

    /// <summary>A Mac agent device (its services are launchd daemons, its logs the unified log).</summary>
    public bool IsMacos => !IsSsh && DeviceServices.IsMacosPlatform(Platform);

    /// <summary>An SSH server by its target id (an İzleme item's id of kind "ssh", or <see cref="AiPermissions.TargetIdFor"/>).</summary>
    public static DeviceSubject Ssh(string targetId, string name, string? preset = null) => new(true, targetId, name, IsReadOnlyPreset(preset));

    /// <summary>"readonly" from /api/ssh-targets.</summary>
    public static bool IsReadOnlyPreset(string? preset) => string.Equals(preset?.Trim(), "readonly", StringComparison.OrdinalIgnoreCase);

    /// <summary>The same subject with the preset /api/ssh-targets says (a device stays as it is).</summary>
    public DeviceSubject WithPreset(string? preset) => IsSsh ? this with { ReadOnly = IsReadOnlyPreset(preset) } : this;

    /// <summary>"/api/devices/{guid}" or "/api/ssh-targets/ssh-…"; null when the id is not one.</summary>
    public string? BasePath => IsSsh
        ? AiPermissions.IsSshTargetId(Id) ? "/api/ssh-targets/" + Id : null
        : Guid.TryParse(Id, out var guid) ? $"/api/devices/{guid:D}" : null;

    /// <summary>One window per subject: a device and an SSH server never share one.</summary>
    public string Key => (IsSsh ? "ssh:" : "device:") + Id;

    /// <summary>Start / stop / … buttons: admins and owners, never on a server shared read-only.</summary>
    public bool CanChange(bool isAdmin) => isAdmin && !ReadOnly;

    /// <summary>The line under the title of a server shared read-only.</summary>
    public static string ReadOnlyNote => L.T("Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz.");

    // ---- errors (both screens) ----

    /// <summary>
    /// The SSH-only failures: the computer that reaches the server is offline
    /// (409 connector_offline), the server is not this person's or not shared
    /// (404), or it is shared read-only (403 or 422 readonly_preset: the
    /// gateway's own text when it sends one). Null for anything else (the screens' usual mapping applies).
    /// </summary>
    public static string? SshErrorText(Exception e, bool ssh) => e switch
    {
        GatewayException { Code: "connector_offline" } => L.T("Bu sunucuya bağlanan bilgisayar çevrimdışı."),
        GatewayException { Code: "target_not_found" } => NotFoundText,
        GatewayException { Status: 404 } when ssh => NotFoundText,
        GatewayException { Code: "readonly_preset" } g => !string.IsNullOrWhiteSpace(g.ServerMessage) ? g.ServerMessage : ReadOnlyNote,
        _ => null,
    };

    /// <summary>The refusal that says the server is shared read-only (the screen then hides its change buttons).</summary>
    public static bool IsReadOnlyRefusal(Exception e) => e is GatewayException { Code: "readonly_preset" };

    private static string NotFoundText => L.T("Bu sunucu bulunamadı ya da paylaşılmıyor.");
}
