using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Test ortamları (sandboxes, docs/WECOMMANDER_SANDBOX_P0.md): the workspace's
// isolated Linux environments on one device, over the gateway
// (GET /api/devices/{id}/sandboxes, GET …/sandboxes/storage, POST …/sandboxes
// to create, POST …/sandboxes/{sandboxId}/{start|stop|reset|delete}, and
// PUT /api/sandboxes/{sandboxId}/autonomy). The person's click is the approval
// of that one action; commands are never run from here (AI runs them through
// sandbox_exec). The window is App/DeviceSandboxesWindow.cs; reading, the
// texts, which buttons apply and the request parts are here and tested. The
// texts are the web panel's (gateway/ui/src/pages/DeviceSandboxes.tsx).

/// <summary>A sandbox's resource limits.</summary>
public sealed record SandboxLimits(int Cpus, int MemoryMb, int DiskGb, int Pids);

/// <summary>One sandbox as the device listed it.</summary>
/// <param name="State">running, ready, stopped, creating, resetting, deleting or error (lower case).</param>
/// <param name="Network">"none" or "packages".</param>
/// <param name="Autonomy">"ask" or "inside_sandbox".</param>
/// <param name="CreatedBy">Who made it ("user:…", "oauth:claude", "token:…"); null when not known.</param>
public sealed record Sandbox(
    string Id, string Name, string Image, string State, string? StateDetail, SandboxLimits Limits, string Network,
    long? DiskUsedBytes, DateTimeOffset? CreatedAt, string Autonomy, string? CreatedBy)
{
    public bool IsRunning => State == "running";
    /// <summary>Not in the middle of creating, resetting or deleting.</summary>
    public bool IsSettled => State is "ready" or "stopped" or "running" or "error";
    /// <summary>AI may run commands inside without a per-command approval.</summary>
    public bool AutonomyOn => Autonomy == "inside_sandbox";
}

/// <summary>The plan's limits: how many sandboxes, how big each may be, and how many the workspace has.</summary>
public sealed record SandboxQuota(int Count, int DiskGb, int Used)
{
    public bool Full => Used >= Count;
    /// <summary>0..1 for the bar (full when the plan allows none).</summary>
    public double Fraction => Count > 0 ? Math.Min(1, (double)Used / Count) : 1;
}

/// <summary>A device's sandboxes as the gateway answered. <see cref="Enabled"/> false: the device cannot run them yet.</summary>
public sealed record SandboxList(bool Enabled, IReadOnlyList<Sandbox> Sandboxes, SandboxQuota? Quota, DateTimeOffset? ObservedAt);

/// <summary>A disk the device offers for sandboxes.</summary>
public sealed record SandboxStorage(string MountPoint, string FsType, long TotalBytes, long FreeBytes, bool Prepared, string? Refused)
{
    /// <summary>Prepared by the installer and not refused: offered in the create dialog.</summary>
    public bool Usable => Prepared && string.IsNullOrEmpty(Refused);
}

/// <summary>A size preset of the create dialog (the gateway's SANDBOX_SIZES).</summary>
public sealed record SandboxSize(string Key, int Cpus, int MemoryMb, int DiskGb);

/// <summary>POST …/sandboxes/install answered: the agent's install task.</summary>
public sealed record SandboxInstallStart(string TaskId, DateTimeOffset? StartedAt);

/// <summary>
/// GET …/sandboxes/install/{taskId} answered.
/// <paramref name="State"/> is "running", "succeeded" or "failed" (lower case; another value is read as running).
/// </summary>
public sealed record SandboxInstallStatus(string State, int? ExitCode, string Output, string? Error, bool Enabled)
{
    public bool IsRunning => State is not ("succeeded" or "failed");
    public bool Succeeded => State == "succeeded";
    public bool Failed => State == "failed";
}

public enum SandboxInstallPhase { Running, Succeeded, Failed }

/// <summary>
/// One device's install task as the app follows it: started here (the window
/// keeps these per device in memory, so closing and reopening it goes on
/// waiting), then each status read is put in with <see cref="Update"/>.
/// </summary>
public sealed class SandboxInstallTask(string taskId, DateTimeOffset startedAt)
{
    public string TaskId { get; } = taskId;
    /// <summary>When the person started it, on this computer's clock (the minutes shown count from here).</summary>
    public DateTimeOffset StartedAt { get; } = startedAt;
    /// <summary>The last status read; null before the first.</summary>
    public SandboxInstallStatus? Status { get; private set; }
    private string? _headline, _error;

    public SandboxInstallPhase Phase =>
        _headline is not null || Status is { Failed: true } ? SandboxInstallPhase.Failed
        : Status is { Succeeded: true } ? SandboxInstallPhase.Succeeded
        : SandboxInstallPhase.Running;

    public void Update(SandboxInstallStatus status) => Status = status;

    /// <summary>The wait ended without the task's own answer (the agent lost it, or the read was refused).</summary>
    public void Fail(string headline, string? error = null) { _headline = headline; _error = error; }

    /// <summary>"Kurulum tamamlanamadı.", or why the task could not be followed.</summary>
    public string Headline => _headline ?? DeviceSandboxes.InstallFailed;
    /// <summary>The installer's last lines ("" for none).</summary>
    public string Tail => _headline is null ? DeviceSandboxes.OutputTail(Status?.Output) : "";
    /// <summary>The task's or the read's error; null for none.</summary>
    public string? Error => _headline is null ? Status?.Error : _error;
    /// <summary>The Windows installer found no WSL: the how-to is shown.</summary>
    public bool WslMissing => _headline is null && Status is { } s && DeviceSandboxes.IsWslMissing(s);

    /// <summary>"Kuruluyor… 3 dk".</summary>
    public string RunningText(DateTimeOffset now) => DeviceSandboxes.InstallRunning(now - StartedAt);
}

public enum SandboxAction { Start, Stop, Reset, Delete }

/// <summary>The colour a state badge is drawn in.</summary>
public enum SandboxTone { Success, Info, Neutral, Warning, Danger }

/// <summary>A button of a sandbox's card: what it does and whether it can be pressed now.</summary>
public sealed record SandboxButton(SandboxAction Action, bool Enabled);

public static class DeviceSandboxes
{
    /// <summary>The device capability that says the sandbox service is installed.</summary>
    public const string Capability = "sandbox";

    /// <summary>The platforms with sandbox support: Linux (rootless Podman), Windows (a WSL2 distro), macOS (a Lima VM).</summary>
    public enum SandboxPlatform { Linux, Windows, MacOS }

    public const string LinuxEnableCommand = "curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash";
    public const string MacEnableCommand = "curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash";
    public const string WindowsEnableCommand = "irm https://wecommander.app/install/sandbox.ps1 | iex";

    /// <summary>The agent's platform string ("linux", "windows", "macos"; "darwin"/"mac…" read as macOS) as a sandbox platform; null for any other.</summary>
    public static SandboxPlatform? PlatformOf(string? platform)
    {
        var p = platform ?? "";
        if (p.Contains("mac", StringComparison.OrdinalIgnoreCase) || p.Contains("darwin", StringComparison.OrdinalIgnoreCase)) return SandboxPlatform.MacOS;
        if (p.Contains("windows", StringComparison.OrdinalIgnoreCase)) return SandboxPlatform.Windows;
        if (p.Contains("linux", StringComparison.OrdinalIgnoreCase)) return SandboxPlatform.Linux;
        return null;
    }

    /// <summary>What the machine's owner runs once on that machine to turn sandboxes on (Linux's when the platform is not known).</summary>
    public static string EnableCommand(string? platform) => PlatformOf(platform) switch
    {
        SandboxPlatform.Windows => WindowsEnableCommand,
        SandboxPlatform.MacOS => MacEnableCommand,
        _ => LinuxEnableCommand,
    };

    /// <summary>"Bu cihazda kur" exists for Windows (a WSL2 distro) and macOS (a Lima VM); Linux keeps only its command.</summary>
    public static bool CanInstall(string? platform) => PlatformOf(platform) is SandboxPlatform.Windows or SandboxPlatform.MacOS;

    /// <summary>
    /// The one-click install is offered when the device cannot run sandboxes
    /// yet, is a Windows or macOS device, the person is an admin or owner (an
    /// unknown role is let through; the server decides) and the device is not
    /// known to be offline (<paramref name="online"/> null: not known).
    /// </summary>
    public static bool ShowsInstall(SandboxList list, string? platform, bool isAdmin, bool? online) =>
        !list.Enabled && isAdmin && online != false && CanInstall(platform);

    /// <summary>The short requirement note under the command.</summary>
    public static string EnableNote(string? platform) => PlatformOf(platform) switch
    {
        SandboxPlatform.Windows => L.T("Komutu PowerShell'de, yönetici olarak değil kendi kullanıcınızla çalıştırın.") + " "
            + L.T("Windows 10 (2004 veya sonrası) ya da Windows 11, WSL2 ve BIOS'ta sanallaştırma gerekir. Komut test ortamlarının duracağı diski sorar; WSL kurulu değilse nasıl kurulacağını söyler."),
        SandboxPlatform.MacOS => L.T("macOS 13 veya sonrası gerekir (Apple Silicon önerilir). Komut Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur; Mac'inizdeki klasörler bu makineye bağlanmaz."),
        _ => L.T("Ubuntu 24.04, Debian 12 veya daha yenisi gerekir; test ortamları rootless Podman ile çalışır."),
    };

    /// <summary>The templates, in the create dialog's order.</summary>
    public static readonly string[] Images = ["generic-debian", "node-lts", "python", "rust"];
    public const string DefaultImage = "node-lts";

    public static readonly SandboxSize Small = new("small", 1, 2048, 10);
    public static readonly SandboxSize Medium = new("medium", 2, 4096, 20);
    public static readonly SandboxSize[] Sizes = [Small, Medium];

    public static readonly string[] Networks = ["none", "packages"];

    public const int MaxNameLength = 80;

    /// <summary>The window reads again every 10 s while it is on screen (creating and resetting take a while).</summary>
    public static readonly TimeSpan RefreshEvery = TimeSpan.FromSeconds(10);

    // ---- where it is shown ----

    /// <summary>
    /// The Test ortamları entry is shown for Linux, Windows and macOS devices and
    /// devices that report the "sandbox" capability (as the web panel's device page).
    /// </summary>
    public static bool ShowsFor(string? platform, JsonElement? capabilities) =>
        HasCapability(capabilities, Capability) || PlatformOf(platform) is not null;

    /// <summary>Whether the device's capability list (a JSON array of strings) has <paramref name="capability"/>.</summary>
    public static bool HasCapability(JsonElement? capabilities, string capability) =>
        capabilities is { ValueKind: JsonValueKind.Array } list
        && list.EnumerateArray().Any(v => v.ValueKind == JsonValueKind.String && v.GetString() == capability);

    // ---- roles ----

    /// <summary>Create, reset, delete and the autonomy switch: admins and owners; an unknown role is let through and the server decides (403).</summary>
    public static bool IsAdmin(string? role) => string.IsNullOrEmpty(role) || role is "owner" or "admin";

    /// <summary>Start and stop: operators and up; an unknown role is let through and the server decides (403).</summary>
    public static bool IsOperator(string? role) => string.IsNullOrEmpty(role) || role is "owner" or "admin" or "operator";

    /// <summary>
    /// The card's buttons, as the web: Başlat (operator, not running; only when
    /// settled and not in error) or Durdur (operator, running); Sıfırla (admin;
    /// only when settled) and Sil (admin).
    /// </summary>
    public static IReadOnlyList<SandboxButton> ButtonsFor(Sandbox s, bool isOperator, bool isAdmin)
    {
        var buttons = new List<SandboxButton>();
        if (isOperator)
            buttons.Add(s.IsRunning ? new SandboxButton(SandboxAction.Stop, true) : new SandboxButton(SandboxAction.Start, s.IsSettled && s.State != "error"));
        if (isAdmin)
        {
            buttons.Add(new SandboxButton(SandboxAction.Reset, s.IsSettled));
            buttons.Add(new SandboxButton(SandboxAction.Delete, true));
        }
        return buttons;
    }

    /// <summary>"Yeni test ortamı" is offered to admins when sandboxes are on; it is off while the plan's limit is reached.</summary>
    public static bool ShowsCreate(SandboxList list, bool isAdmin) => list.Enabled && isAdmin;
    public static bool CanCreate(SandboxList list) => list.Quota is not { Full: true };

    // ---- reading ----

    /// <summary>
    /// Reads the list reply; tolerant of missing or odd fields. A sandbox
    /// without an id is left out. Null when the reply says neither
    /// <c>enabled</c> nor has a <c>sandboxes</c> list.
    /// </summary>
    public static SandboxList? Parse(JsonNode? node)
    {
        if (node is not JsonObject root) return null;
        var enabled = Bool(root["enabled"]);
        var quota = root["limits"] is JsonObject l ? new SandboxQuota(Int(l["count"]), Int(l["diskGb"]), Int(l["used"])) : null;
        if (enabled == false) return new SandboxList(false, [], quota, Observed(root));
        if (root["sandboxes"] is not JsonArray items)
            return enabled == true ? new SandboxList(true, [], quota, Observed(root)) : null;
        var list = new List<Sandbox>(items.Count);
        foreach (var entry in items)
            if (entry is JsonObject o && ParseSandbox(o) is { } parsed) list.Add(parsed);
        return new SandboxList(true, list, quota, Observed(root));
    }

    private static Sandbox? ParseSandbox(JsonObject o)
    {
        var id = Text(o["id"]);
        if (string.IsNullOrWhiteSpace(id)) return null;
        var name = (Text(o["name"]) ?? "").Trim();
        var limits = o["limits"] as JsonObject;
        var created = Number(o["createdAt"]) is { } at && at > 0 && at < 253402300800 ? DateTimeOffset.FromUnixTimeSeconds((long)at) : (DateTimeOffset?)null;
        var used = Number(o["diskUsedBytes"]) is { } u && u >= 0 ? (long)Math.Min(u, long.MaxValue) : (long?)null;
        var detail = Text(o["stateDetail"]);
        var creator = Text(o["createdBy"]);
        return new Sandbox(
            id,
            name.Length > 0 ? name : id,
            (Text(o["image"]) ?? "").Trim(),
            (Text(o["state"]) ?? "").Trim().ToLowerInvariant(),
            string.IsNullOrWhiteSpace(detail) ? null : detail.Trim(),
            new SandboxLimits(Int(limits?["cpus"]), Int(limits?["memoryMb"]), Int(limits?["diskGb"]), Int(limits?["pids"])),
            Text(o["network"]) == "packages" ? "packages" : "none",
            used,
            created,
            Text(o["autonomy"]) == "inside_sandbox" ? "inside_sandbox" : "ask",
            string.IsNullOrWhiteSpace(creator) ? null : creator.Trim());
    }

    /// <summary>Reads the disks reply <c>{candidates:[…]}</c>; null when it has no list.</summary>
    public static List<SandboxStorage>? ParseStorage(JsonNode? node)
    {
        if (node is not JsonObject root || root["candidates"] is not JsonArray items) return null;
        var list = new List<SandboxStorage>(items.Count);
        foreach (var entry in items)
        {
            if (entry is not JsonObject o || Text(o["mountPoint"]) is not { Length: > 0 } mount) continue;
            var refused = Text(o["refused"]);
            list.Add(new SandboxStorage(
                mount,
                Text(o["fsType"]) ?? "",
                Long(o["totalBytes"]),
                Long(o["freeBytes"]),
                Bool(o["prepared"]) == true,
                string.IsNullOrWhiteSpace(refused) ? null : refused));
        }
        return list;
    }

    /// <summary>Reads <c>{taskId, startedAt}</c>; null without a taskId.</summary>
    public static SandboxInstallStart? ParseInstallStart(JsonNode? node)
    {
        if (node is not JsonObject root || Text(root["taskId"]) is not { } id || string.IsNullOrWhiteSpace(id)) return null;
        DateTimeOffset? started = Text(root["startedAt"]) is { } at
            && DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;
        return new SandboxInstallStart(id.Trim(), started);
    }

    /// <summary>Reads <c>{state, exitCode?, output, error?, enabled}</c>; null without a state.</summary>
    public static SandboxInstallStatus? ParseInstallStatus(JsonNode? node)
    {
        if (node is not JsonObject root || Text(root["state"]) is not { } state || string.IsNullOrWhiteSpace(state)) return null;
        var exit = Number(root["exitCode"]) is { } n && n >= int.MinValue && n <= int.MaxValue ? (int)n : (int?)null;
        var error = Text(root["error"]);
        return new SandboxInstallStatus(
            state.Trim().ToLowerInvariant(),
            exit,
            Text(root["output"]) ?? "",
            string.IsNullOrWhiteSpace(error) ? null : error.Trim(),
            Bool(root["enabled"]) == true);
    }

    /// <summary>The disks offered in the create dialog (prepared, not refused), in the device's order.</summary>
    public static List<SandboxStorage> Usable(IEnumerable<SandboxStorage> candidates) => candidates.Where(c => c.Usable).ToList();

    /// <summary>
    /// Checks an action reply <c>{ok, data}</c>; throws a 422 with the
    /// device's own text when it (or its data) says ok:false.
    /// </summary>
    public static void CheckReply(JsonNode? node)
    {
        if (node is not JsonObject root) return;
        Refused(root);
        if (root["data"] is JsonObject data) Refused(data);
    }

    private static void Refused(JsonObject o)
    {
        if (o["ok"]?.GetValueKind() != JsonValueKind.False) return;
        var error = Text(o["error"]) ?? "";
        throw new GatewayException(GatewayErrorKind.Http, 422, error, error.Length > 0 ? error : L.T("Sunucudan beklenmeyen yanıt."));
    }

    private static DateTimeOffset? Observed(JsonObject root) =>
        Text(root["observedAt"]) is { } at
        && DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;

    private static double? Number(JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        switch (v.GetValueKind())
        {
            case JsonValueKind.Number:
                return v.TryGetValue<double>(out var d) && !double.IsNaN(d) && !double.IsInfinity(d) ? d : null;
            case JsonValueKind.String:
                return double.TryParse(v.GetValue<string>(), NumberStyles.Float, CultureInfo.InvariantCulture, out var p) && !double.IsNaN(p) && !double.IsInfinity(p) ? p : null;
            default:
                return null;
        }
    }

    private static int Int(JsonNode? node) => Number(node) is { } n && n >= 0 ? (int)Math.Min(n, int.MaxValue) : 0;
    private static long Long(JsonNode? node) => Number(node) is { } n && n >= 0 ? (long)Math.Min(n, long.MaxValue) : 0;

    private static bool? Bool(JsonNode? node) => node?.GetValueKind() switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    // ---- requests ----

    private static string? Guid(string id) => System.Guid.TryParse(id, out var g) ? g.ToString("D") : null;

    /// <summary>"/api/devices/{id}/sandboxes"; null for an id that is not a UUID.</summary>
    public static string? ListPath(string deviceId) => Guid(deviceId) is { } d ? $"/api/devices/{d}/sandboxes" : null;

    public static string? StoragePath(string deviceId) => ListPath(deviceId) is { } p ? p + "/storage" : null;

    /// <summary>"/api/devices/{id}/sandboxes/{sandboxId}/start" etc.; null when either id is not a UUID.</summary>
    public static string? ActionPath(string deviceId, string sandboxId, SandboxAction action) =>
        ListPath(deviceId) is { } p && Guid(sandboxId) is { } s ? $"{p}/{s}/{ActionKey(action)}" : null;

    /// <summary>"/api/devices/{id}/sandboxes/install"; null for an id that is not a UUID.</summary>
    public static string? InstallPath(string deviceId) => ListPath(deviceId) is { } p ? p + "/install" : null;

    /// <summary>"/api/devices/{id}/sandboxes/install/{taskId}"; null when either id is not a UUID.</summary>
    public static string? InstallStatusPath(string deviceId, string taskId) =>
        InstallPath(deviceId) is { } p && Guid(taskId) is { } t ? $"{p}/{t}" : null;

    public static string? AutonomyPath(string sandboxId) => Guid(sandboxId) is { } s ? $"/api/sandboxes/{s}/autonomy" : null;

    public static string ActionKey(SandboxAction action) => action switch
    {
        SandboxAction.Stop => "stop",
        SandboxAction.Reset => "reset",
        SandboxAction.Delete => "delete",
        _ => "start",
    };

    /// <summary>The autonomy a click on the switch asks for: the other one.</summary>
    public static string NextAutonomy(Sandbox s) => s.AutonomyOn ? "ask" : "inside_sandbox";

    public static JsonObject AutonomyBody(string autonomy) => new() { ["autonomy"] = autonomy == "inside_sandbox" ? "inside_sandbox" : "ask" };

    /// <summary>The name is sent trimmed; 1–80 characters without control characters.</summary>
    public static bool NameValid(string? name)
    {
        var n = (name ?? "").Trim();
        return n.Length is > 0 and <= MaxNameLength && !n.Any(char.IsControl);
    }

    /// <summary>The create button is on with a valid name and a disk chosen.</summary>
    public static bool CanSubmit(string? name, string? storageRoot) => NameValid(name) && !string.IsNullOrWhiteSpace(storageRoot);

    /// <summary>The body of the create request.</summary>
    public static JsonObject CreateBody(string name, string image, string storageRoot, string size, string network) => new()
    {
        ["name"] = name.Trim(),
        ["image"] = Images.Contains(image) ? image : DefaultImage,
        ["storageRoot"] = storageRoot,
        ["size"] = size == Small.Key ? Small.Key : Medium.Key,
        ["network"] = network == "packages" ? "packages" : "none",
    };

    /// <summary>Whether a size fits the plan's disk limit per sandbox.</summary>
    public static bool SizeAllowed(SandboxSize size, int maxDiskGb) => size.DiskGb <= maxDiskGb;

    /// <summary>Orta when the plan allows 20 GB per sandbox, else Küçük (as the web).</summary>
    public static SandboxSize DefaultSize(int maxDiskGb) => maxDiskGb >= Medium.DiskGb ? Medium : Small;

    /// <summary>The plan's disk limit per sandbox; 20 GB when the reply did not say.</summary>
    public static int MaxDiskGb(SandboxList? list) => list?.Quota is { DiskGb: > 0 } q ? q.DiskGb : Medium.DiskGb;

    // ---- texts ----

    /// <summary>"Test ortamları — web-01".</summary>
    public static string Title(string deviceName) => L.T("Test ortamları") + " — " + deviceName;

    public static string MenuText => L.T("Test ortamları");
    public static string Intro => L.T("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar.");

    public static string ImageText(string image) => image switch
    {
        "generic-debian" => L.T("Genel (Debian)"),
        "node-lts" => "Node.js LTS",
        "python" => "Python",
        "rust" => "Rust",
        _ => image,
    };

    public static string ImageHint(string image) => image switch
    {
        "generic-debian" => L.T("Temel Linux araçları"),
        "node-lts" => L.T("Web ve JavaScript"),
        "python" => L.T("Betikler ve veri"),
        "rust" => L.T("Derlenen projeler"),
        _ => "",
    };

    public static string StateText(string state) => state switch
    {
        "running" => L.T("Çalışıyor"),
        "ready" => L.T("Hazır"),
        "stopped" => L.T("Durdu"),
        "creating" => L.T("Oluşturuluyor…"),
        "resetting" => L.T("Sıfırlanıyor…"),
        "deleting" => L.T("Siliniyor…"),
        "error" => L.T("Hata"),
        "" => "—",
        _ => state,
    };

    public static SandboxTone StateTone(string state) => state switch
    {
        "running" => SandboxTone.Success,
        "ready" => SandboxTone.Info,
        "creating" or "resetting" or "deleting" => SandboxTone.Warning,
        "error" => SandboxTone.Danger,
        _ => SandboxTone.Neutral,
    };

    public static string NetworkText(string network) =>
        network == "packages" ? L.T("İnternet: yalnızca paket kurulumu") : L.T("İnternet: kapalı");

    /// <summary>"Kapalı" / "Paket kurulumu için açık" and their hints, for the create dialog.</summary>
    public static string NetworkChoice(string network) => network == "packages" ? L.T("Paket kurulumu için açık") : L.T("Kapalı");
    public static string NetworkHint(string network) => network == "packages" ? L.T("npm, pip, apt gibi") : L.T("En güvenlisi");

    public static string SizeLabel(SandboxSize size) => size.Key == Small.Key ? L.T("Küçük") : L.T("Orta");

    /// <summary>"2 CPU · 4 GB · 20 GB disk".</summary>
    public static string SizeText(SandboxSize size) => L.F("{0} CPU · {1} · {2} GB disk", size.Cpus, Gb(size.MemoryMb), size.DiskGb);

    /// <summary>Memory in GB with at most one decimal: "2 GB", "1,5 GB".</summary>
    public static string Gb(int memoryMb) => (memoryMb / 1024.0).ToString("0.#", L.Culture) + " GB";

    public static string CpuText(Sandbox s) => L.F("{0} CPU", s.Limits.Cpus);
    public static string MemoryText(Sandbox s) => Gb(s.Limits.MemoryMb);

    /// <summary>"1.2 GB / 20 GB" ("—" when the use is not known).</summary>
    public static string DiskText(Sandbox s) =>
        (s.DiskUsedBytes is { } used ? FleetText.Bytes(used) : "—") + " / " + s.Limits.DiskGb.ToString(CultureInfo.InvariantCulture) + " GB";

    public static string CpuCaption => L.T("işlemci sınırı");
    public static string MemoryCaption => L.T("bellek sınırı");
    public static string DiskCaption => L.T("disk");

    /// <summary>"Yapay zekâ (Claude)" for an AI client, the team's wording for people and API keys.</summary>
    public static string CreatorText(string createdBy)
    {
        if (createdBy.StartsWith("oauth:", StringComparison.Ordinal) && createdBy.Length > 6)
        {
            var client = createdBy[6..];
            return L.T("Yapay zekâ") + " (" + char.ToUpperInvariant(client[0]) + client[1..] + ")";
        }
        if (createdBy.StartsWith("token:", StringComparison.Ordinal)) return L.T("Yapay zekâ (API anahtarı)");
        if (createdBy.StartsWith("user:", StringComparison.Ordinal)) return L.T("Bir ekip üyesi");
        return createdBy;
    }

    /// <summary>"Oluşturan: Yapay zekâ (Claude) · 5 dk önce"; "" when neither is known.</summary>
    public static string CreatedLine(Sandbox s, DateTimeOffset now)
    {
        var parts = new List<string>();
        if (s.CreatedBy is { } by) parts.Add(L.F("Oluşturan: {0}", CreatorText(by)));
        if (s.CreatedAt is { } at) parts.Add(FleetView.Ago(at, now));
        return string.Join(" · ", parts);
    }

    /// <summary>"2 / 3 test ortamı kullanılıyor".</summary>
    public static string QuotaUsed(SandboxQuota q) => L.F("{0} / {1} test ortamı kullanılıyor", q.Used, q.Count);
    /// <summary>"ortam başına en çok 20 GB".</summary>
    public static string QuotaDisk(SandboxQuota q) => L.F("ortam başına en çok {0} GB", q.DiskGb);
    public static string QuotaText(SandboxQuota q) => QuotaUsed(q) + " · " + QuotaDisk(q);
    public static string FullNote => L.T("Planınızın sınırına ulaştınız; yenisi için birini silin ya da planınızı yükseltin.");

    public static string NoSandboxes => L.T("Bu cihazda henüz test ortamı yok.");
    public static string NoSandboxesHint => L.T("Yeni bir test ortamı oluşturabilir ya da yapay zekâdan isteyebilirsiniz; yapay zekânın isteği onayınıza gelir.");
    public static string IsolationNote => L.T("Ortamlar bilgisayarınızın dosyalarını görmez; içinde ne çalışırsa yalnızca o ortamı etkiler.");

    public static string NotEnabledTitle => L.T("Bu bilgisayarda test ortamları henüz açık değil");
    /// <summary>Above "Bu cihazda kur" (instead of <see cref="NotEnabledText"/>, which leads to the command).</summary>
    public static string NotEnabledInstallText => L.T("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır. Bu cihaza tek tıkla kurabilirsiniz.");
    public static string NotEnabledText => L.T("Test ortamları, yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlardır. Açmak için bilgisayarın sahibi bir kez şu komutu çalıştırır:");

    // The one-click install (Windows and macOS devices).

    /// <summary>The install task is read again this often while it runs.</summary>
    public static readonly TimeSpan InstallPollEvery = TimeSpan.FromSeconds(10);

    /// <summary>How many of the output's last lines a failed install shows.</summary>
    public const int InstallTailLines = 15;

    public static string InstallButton => L.T("Bu cihazda kur");
    public static string InstallConfirmTitle => L.T("Test ortamları bu cihaza kurulsun mu?");

    public static string InstallConfirmText(string? platform) => PlatformOf(platform) == SandboxPlatform.MacOS
        ? L.T("WECOMMANDER gerekirse Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur (Ubuntu ve Podman indirilir, birkaç GB). Mac'inizdeki klasörler bu makineye bağlanmaz. 10–20 dakika sürebilir.")
        : L.T("WECOMMANDER kendi WSL2 dağıtımını en çok boş alanı olan diske kurar ve içine Ubuntu ile Podman indirir (yaklaşık 1–2 GB). Windows sürücüleri bu dağıtıma bağlanmaz. Gerekirse WSL ayarlarında cgroup v2 açılır ve WSL yeniden başlatılır. 10–20 dakika sürebilir.");

    public static string InstallConfirmButton => L.T("Kur");

    /// <summary>The line above the command when the one-click install is offered.</summary>
    public static string InstallManual => L.T("Ya da bu komutu cihazda kendiniz çalıştırın:");

    /// <summary>"Kuruluyor… 3 dk": whole minutes since the install started (never negative).</summary>
    public static string InstallRunning(TimeSpan elapsed) =>
        L.F("Kuruluyor… {0} dk", (int)Math.Max(0, Math.Floor(elapsed.TotalMinutes)));

    public static string InstallSucceeded => L.T("Kurulum tamamlandı. Uygulama birkaç dakika içinde test ortamlarını gösterecek.");
    public static string InstallFailed => L.T("Kurulum tamamlanamadı.");
    public static string InstallRetry => L.T("Tekrar dene");
    public static string InstallTaskLost => L.T("Kurulum görevi bulunamadı (ajan yeniden başlamış olabilir). Tekrar deneyin.");
    public static string WslMissing => L.T("WSL bu bilgisayarda kurulu değil. Yönetici olarak açılmış PowerShell'de 'wsl --install --no-distribution' çalıştırıp bilgisayarı yeniden başlatın, sonra tekrar deneyin.");

    /// <summary>The installer's last <paramref name="lines"/> lines, trailing blank ones left out ("" for none); CRLF and CR read as line ends.</summary>
    public static string OutputTail(string? output, int lines = InstallTailLines)
    {
        var all = (output ?? "").Replace("\r\n", "\n").Replace('\r', '\n').TrimEnd('\n', ' ', '\t').Split('\n');
        if ((all.Length == 1 && all[0].Length == 0) || lines <= 0) return "";
        return string.Join("\n", all.Skip(Math.Max(0, all.Length - lines)));
    }

    /// <summary>The Windows installer said WSL itself is missing ("wsl_missing" in its output or error).</summary>
    public static bool IsWslMissing(string? output, string? error = null) =>
        (output ?? "").Contains("wsl_missing", StringComparison.OrdinalIgnoreCase)
        || (error ?? "").Contains("wsl_missing", StringComparison.OrdinalIgnoreCase);

    public static bool IsWslMissing(SandboxInstallStatus status) => IsWslMissing(status.Output, status.Error);

    /// <summary>The agent no longer knows the task (422 "task not found", e.g. after it restarted).</summary>
    public static bool IsTaskLost(Exception e) =>
        e is GatewayException { Status: 422 or 404 } g
        && ((g.Code ?? "").Contains("task not found", StringComparison.OrdinalIgnoreCase)
            || (g.ServerMessage ?? "").Contains("task not found", StringComparison.OrdinalIgnoreCase)
            || g.Code == "task_not_found");

    /// <summary>
    /// A failed status read that ends the wait: the server refused it for good
    /// (400/403/404/422). Network trouble, 409 (offline for a moment) and 5xx are
    /// tried again on the next round.
    /// </summary>
    public static bool InstallReadIsFinal(Exception e) =>
        e is GatewayException { Kind: GatewayErrorKind.Http, Status: >= 400 and < 500 and not 409 and not 429 };

    // The autonomy switch.

    public static string AutonomyTitle(bool on) => on
        ? L.T("Yapay zekâ bu ortamda onaysız komut çalıştırabilir")
        : L.T("Her komut için onay sorulur");

    public static string AutonomyDetail(bool on, bool isAdmin) =>
        (on
            ? L.T("Yalnızca bu ortamın içinde. Bilgisayarın dosyalarına erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister.")
            : L.T("Açarsanız yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırır."))
        + (isAdmin ? "" : " " + L.T("Bunu yalnızca yöneticiler değiştirebilir."));

    /// <summary>The confirmation's title when the switch is pressed (<paramref name="on"/>: it is on now).</summary>
    public static string AutonomyConfirmTitle(bool on) => on
        ? L.T("Her komut için onay sorulsun mu?")
        : L.T("Yapay zekâ bu ortamda onaysız komut çalıştırabilsin mi?");

    public static string AutonomyConfirmText(bool on) => on
        ? L.T("Yapay zekânın bu ortamdaki her komutu yine onayınıza gelir.")
        : L.T("Komutlar yalnızca bu ortamın içinde çalışır; bilgisayarınızın dosyalarına, diğer ortamlara ve ağa (izin vermediyseniz) erişemez. Oluşturma, sıfırlama ve silme her zaman onayınızı ister. İstediğiniz an kapatabilirsiniz.");

    public static string AutonomyConfirmButton(bool on) => on ? L.T("Onay sorulsun") : L.T("İzin ver");

    /// <summary>What the switch did (<paramref name="wasOn"/>: it was on before the click).</summary>
    public static string AutonomyDone(bool wasOn) => wasOn
        ? L.T("Artık her komut için onay sorulacak.")
        : L.T("Yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırabilir.");

    // The card's buttons.

    public static string ActionLabel(SandboxAction action) => action switch
    {
        SandboxAction.Stop => L.T("Durdur"),
        SandboxAction.Reset => L.T("Sıfırla"),
        SandboxAction.Delete => L.T("Sil"),
        _ => L.T("Başlat"),
    };

    public static string ConfirmTitle(SandboxAction action) => action switch
    {
        SandboxAction.Stop => L.T("Test ortamı durdurulsun mu?"),
        SandboxAction.Reset => L.T("Test ortamı sıfırlansın mı?"),
        SandboxAction.Delete => L.T("Test ortamı silinsin mi?"),
        _ => L.T("Test ortamı başlatılsın mı?"),
    };

    public static string ConfirmText(SandboxAction action) => action switch
    {
        SandboxAction.Stop => L.T("Ortamda çalışan her şey durur; dosyalar kalır."),
        SandboxAction.Reset => L.T("Ortamdaki bütün dosyalar silinir ve ortam oluşturulduğu haline döner. Bu geri alınamaz."),
        SandboxAction.Delete => L.T("Ortam ve içindeki bütün dosyalar silinir. Bu geri alınamaz."),
        _ => L.T("Ortam çalışmaya başlar; yapay zekâ içinde komut çalıştırabilir."),
    };

    /// <summary>"web-test · web-01": the sandbox and the device, the first line of every confirmation.</summary>
    public static string ConfirmSubject(Sandbox s, string deviceName) => s.Name + " · " + deviceName;

    /// <summary>Reset and delete cannot be undone: their confirm button is drawn as a warning.</summary>
    public static bool IsDestructive(SandboxAction action) => action is SandboxAction.Reset or SandboxAction.Delete;

    public static string Done(SandboxAction action) => action switch
    {
        SandboxAction.Stop => L.T("Test ortamı durduruldu."),
        SandboxAction.Reset => L.T("Test ortamı ilk haline döndürüldü."),
        SandboxAction.Delete => L.T("Test ortamı silindi."),
        _ => L.T("Test ortamı başlatıldı."),
    };

    // The create dialog.

    public static string CreateTitle => L.T("Yeni test ortamı");
    public static string CreateSubtitle(string deviceName) => L.F("{0} üzerinde, yalıtılmış bir Linux ortamı", deviceName);
    public static string DefaultName => L.T("Test ortamım");
    public static string NoStorage => L.T("Hazırlanmış bir disk yok. Bilgisayarın sahibi kurulum komutunu --storage ile bir disk göstererek çalıştırmalı.");
    public static string CreateNote => L.T("Ortam bilgisayarınızın dosyalarını görmez. İçinde ne çalışırsa yalnızca bu ortamı etkiler; istediğiniz an sıfırlayabilir ya da silebilirsiniz.");
    public static string Created => L.T("Test ortamı oluşturuldu. Başlatınca kullanılabilir.");

    /// <summary>"/srv · 120 GB boş".</summary>
    public static string StorageText(SandboxStorage c) => c.MountPoint + " · " + L.F("{0} boş", FleetText.Bytes(c.FreeBytes));

    // ---- errors ----

    public static string FailedTitle => L.T("İşlem yapılamadı.");

    /// <summary>Why a read or an action failed, never empty.</summary>
    public static string ErrorText(Exception e) => e switch
    {
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Code: "sandbox_not_enabled" } => NotEnabledTitle,
        GatewayException { Code: "sandbox_limit_reached" } => FullNote,
        GatewayException { Code: "sandbox_disk_limit" } => L.T("Bu boyut planınızın ortam başına disk sınırını aşıyor."),
        GatewayException { Code: "sandbox_not_found" } => L.T("Bu test ortamı bulunamadı."),
        GatewayException { Code: "install_not_supported" } => L.T("Bu cihazda tek tıkla kurulum yapılamıyor; komutu cihazda kendiniz çalıştırın."),
        GatewayException { Code: "already_enabled" } => L.T("Test ortamları bu cihazda zaten açık."),
        GatewayException { Code: "center_scope" } g => g.Message,
        GatewayException { Code: "browser_session_required" } g => g.Message,
        GatewayException { Status: 403 } => L.T("Bu işlem için yönetici yetkisi gerekir."),
        GatewayException { Status: 400 } => L.T("Geçersiz istek."),
        GatewayException { Status: 422 } g => ServerText(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => e.Message,
        _ => L.T("İşlem yapılamadı."),
    };

    /// <summary>The device's own sentence of a 422 (<c>{ok:false, error}</c>), shown as sent.</summary>
    private static string ServerText(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.ServerMessage) ? g.ServerMessage
        : !string.IsNullOrWhiteSpace(g.Code) ? g.Code
        : !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : L.T("İşlem yapılamadı.");

    // ---- the main window's "Test ortamları" page (every device) ----

    /// <summary>What the page shows for one device: its sandboxes, or why it has none here.</summary>
    public enum PageState { Ready, Offline, NotSupported }

    /// <summary>Linux, Windows, macOS or the capability: Ready when online, Offline otherwise; any other platform: NotSupported.</summary>
    public static PageState PageStateFor(string? platform, JsonElement? capabilities, bool online) =>
        !ShowsFor(platform, capabilities) ? PageState.NotSupported : online ? PageState.Ready : PageState.Offline;

    public static string PageSubtitle => L.T("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar. Her cihazın test ortamları burada; birini yönetmek için cihazın Yönet düğmesine basın.");
    public static string PageNoDevices => L.T("Henüz bağlı cihaz yok. Bir bilgisayara WECOMMANDER ajanını kurunca burada görünür.");
    public static string PageSignedOut => L.T("Test ortamlarını görmek için oturum aç.");
    public static string PageManage => L.T("Yönet");
    public static string PageNotSupported => L.T("Test ortamları bu cihaz türünde desteklenmiyor.");
    public static string PageOffline => L.T("Cihaz çevrimdışı.");
    public static string PageNotEnabled => L.T("Bu cihazda test ortamları henüz açık değil; Yönet'e basınca kurulum komutu görünür.");
    public static string PageCount(int n) => n == 0 ? L.T("Bu cihazda henüz test ortamı yok.") : n == 1 ? L.T("1 test ortamı") : L.F("{0} test ortamı", n);
}
