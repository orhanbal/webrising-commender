using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>One server-side alert (GET /api/alerts). state: open, acknowledged or resolved.</summary>
public sealed class AlertItem
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("deviceId")] public string? DeviceId { get; set; }
    [JsonPropertyName("sshTargetId")] public string? SshTargetId { get; set; }
    [JsonPropertyName("targetName")] public string TargetName { get; set; } = "";
    [JsonPropertyName("rule")] public string Rule { get; set; } = "";
    [JsonPropertyName("subject")] public string Subject { get; set; } = "";
    [JsonPropertyName("severity")] public string Severity { get; set; } = "warning";
    [JsonPropertyName("state")] public string State { get; set; } = "open";
    [JsonPropertyName("openedAt")] public DateTimeOffset OpenedAt { get; set; }
    [JsonPropertyName("acknowledgedAt")] public DateTimeOffset? AcknowledgedAt { get; set; }
    [JsonPropertyName("acknowledgedBy")] public string? AcknowledgedBy { get; set; }
    [JsonPropertyName("resolvedAt")] public DateTimeOffset? ResolvedAt { get; set; }
    /// <summary>Handed to the person's AI ("Yapay zekâma bırak"); absent from older servers.</summary>
    [JsonPropertyName("aiRequestedAt")] public DateTimeOffset? AiRequestedAt { get; set; }
    [JsonPropertyName("value")] public double? Value { get; set; }
    /// <summary>The server's Turkish text, used only for a rule this app does not know.</summary>
    [JsonPropertyName("message")] public string Message { get; set; } = "";
    [JsonPropertyName("updatedAt")] public DateTimeOffset UpdatedAt { get; set; }
    /// <summary>"endpoint" for an endpoint check's alert (P5b); absent from older servers.</summary>
    [JsonPropertyName("targetKind")] public string? TargetKind { get; set; }
    /// <summary>The endpoint check an alert is about (P5b; its subject is the same id).</summary>
    [JsonPropertyName("endpointCheckId")] public string? EndpointCheckId { get; set; }

    [JsonIgnore] public bool IsOpen => State != Alerts.Resolved;
    /// <summary>An endpoint check's alert: <see cref="Subject"/> is the check's id.</summary>
    [JsonIgnore] public bool IsEndpoint => EndpointCheckId is not null || TargetKind == "endpoint" || Alerts.EndpointRules.Contains(Rule);
    /// <summary>The check whose details a click opens.</summary>
    [JsonIgnore] public string EndpointId => EndpointCheckId is { Length: > 0 } id ? id : Subject;
    [JsonIgnore] public bool IsCritical => Severity == Alerts.Critical;
    [JsonIgnore] public string Name => TargetName.Length > 0 ? TargetName : DeviceId ?? SshTargetId ?? EndpointCheckId ?? "";
}

public sealed class AlertList
{
    [JsonPropertyName("items")] public List<AlertItem> Items { get; set; } = [];
    [JsonPropertyName("observedAt")] public string ObservedAt { get; set; } = "";
}

/// <summary>A rule as it applies (defaults, then the workspace, then the target).</summary>
public sealed class AlertRuleView
{
    [JsonPropertyName("rule")] public string Rule { get; set; } = "";
    [JsonPropertyName("severity")] public string Severity { get; set; } = "warning";
    /// <summary>percent, count or state (state rules have no threshold).</summary>
    [JsonPropertyName("kind")] public string Kind { get; set; } = "state";
    [JsonPropertyName("enabled")] public bool Enabled { get; set; } = true;
    [JsonPropertyName("threshold")] public double? Threshold { get; set; }
    [JsonPropertyName("clearBelow")] public double? ClearBelow { get; set; }
    [JsonPropertyName("samples")] public int Samples { get; set; } = 1;
    /// <summary>default, workspace or target.</summary>
    [JsonPropertyName("source")] public string Source { get; set; } = "default";
}

public sealed class AlertTargetSettings
{
    /// <summary>agent or ssh.</summary>
    [JsonPropertyName("kind")] public string Kind { get; set; } = "agent";
    [JsonPropertyName("deviceId")] public string? DeviceId { get; set; }
    [JsonPropertyName("sshTargetId")] public string? SshTargetId { get; set; }
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("rules")] public List<AlertRuleView> Rules { get; set; } = [];
    [JsonPropertyName("mutedUntil")] public DateTimeOffset? MutedUntil { get; set; }
}

public sealed class AlertMute
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("deviceId")] public string? DeviceId { get; set; }
    [JsonPropertyName("sshTargetId")] public string? SshTargetId { get; set; }
    [JsonPropertyName("targetName")] public string TargetName { get; set; } = "";
    [JsonPropertyName("until")] public DateTimeOffset? Until { get; set; }
    [JsonPropertyName("createdBy")] public string? CreatedBy { get; set; }
    /// <summary>One endpoint check (Uç noktalar): <see cref="TargetName"/> is the check's name.</summary>
    [JsonPropertyName("endpointCheckId")] public string? EndpointCheckId { get; set; }

    [JsonIgnore] public bool IsWorkspace => DeviceId is null && SshTargetId is null && EndpointCheckId is null;
    [JsonIgnore] public bool IsEndpoint => EndpointCheckId is not null;
}

public sealed class AlertPreferences
{
    [JsonPropertyName("push")] public bool Push { get; set; } = true;
    [JsonPropertyName("email")] public bool Email { get; set; }
    /// <summary>warning (everything) or critical.</summary>
    [JsonPropertyName("minSeverity")] public string MinSeverity { get; set; } = "warning";
}

/// <summary>GET /api/alert-settings.</summary>
public sealed class AlertSettings
{
    [JsonPropertyName("rules")] public List<AlertRuleView> Rules { get; set; } = [];
    [JsonPropertyName("targets")] public List<AlertTargetSettings> Targets { get; set; } = [];
    [JsonPropertyName("mutes")] public List<AlertMute> Mutes { get; set; } = [];
    [JsonPropertyName("workspaceMutedUntil")] public DateTimeOffset? WorkspaceMutedUntil { get; set; }
    [JsonPropertyName("preferences")] public AlertPreferences Preferences { get; set; } = new();
    [JsonPropertyName("canEdit")] public bool CanEdit { get; set; }

    public AlertTargetSettings? TargetOf(AlertItem item) =>
        Targets.FirstOrDefault(t => (item.DeviceId is { } d && string.Equals(t.DeviceId, d, StringComparison.OrdinalIgnoreCase))
                                    || (item.SshTargetId is { } s && t.SshTargetId == s));
}

/// <summary>Where a click on an alert goes: the device's İzleme card, its Servisler or its Konteynerler.</summary>
public enum AlertDestination { Monitor, Services, Containers, Endpoint }

public enum AlertChange { Opened, Resolved }

/// <summary>A change a poll found: a new alert, or one that went back to normal.</summary>
public sealed record AlertNotice(AlertItem Item, AlertChange Change);

/// <summary>
/// Alarmlar (server-side alerts, P3): the rule texts, the list order, the
/// request bodies and the notification filter. The gateway decides when an
/// alert opens or resolves; the apps only show and notify.
/// </summary>
public static class Alerts
{
    public const string Open = "open", Acknowledged = "acknowledged", Resolved = "resolved";
    public const string Warning = "warning", Critical = "critical";
    public static readonly string[] Rules = ["disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies", "gpu_temp_high", "cpu_temp_high"];
    /// <summary>The temperature rules (INF-14): the threshold and the alert's value are °C.</summary>
    public static readonly string[] TemperatureRules = ["gpu_temp_high", "cpu_temp_high"];
    /// <summary>The temperature thresholds the server takes (°C).</summary>
    public const double MinTemperature = 30, MaxTemperature = 130;
    /// <summary>The endpoint checks' rules (P5b): the subject is the check's id, the target name its name.</summary>
    public static readonly string[] EndpointRules = ["endpoint_down", "endpoint_slow", "tls_expiry"];
    /// <summary>Resolved alerts stay in the list this long.</summary>
    public static readonly TimeSpan RecentResolved = TimeSpan.FromHours(24);
    /// <summary>The "Sessize al" choices in minutes (1 h, 8 h, 24 h).</summary>
    public static readonly int[] MuteChoices = [60, 480, 1440];
    /// <summary>The longest mute the server takes (30 days).</summary>
    public const int MaxMuteMinutes = 43_200;

    private static string Percent(double? value) =>
        value is { } v && !double.IsNaN(v) ? Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) : "?";

    /// <summary>"Disk %92 dolu", "Servis durdu: nginx.service", "Çevrimdışı", "Konteyner durdu: web".</summary>
    public static string RuleText(AlertItem item) => item.Rule switch
    {
        "disk_full" => L.F("Disk %{0} dolu", Percent(item.Value)),
        "cpu_high" => L.F("İşlemci %{0}", Percent(item.Value)),
        "memory_high" => L.F("Bellek %{0} dolu", Percent(item.Value)),
        "offline" => L.T("Çevrimdışı"),
        "service_failed" => L.F("Servis durdu: {0}", item.Subject),
        "container_down" => L.F("Konteyner durdu: {0}", item.Subject),
        "zombies" => L.F("Zombi süreç: {0}", Percent(item.Value)),
        "gpu_temp_high" => L.F("GPU sıcaklığı {0} °C", Percent(item.Value)),
        "cpu_temp_high" => L.F("İşlemci sıcaklığı {0} °C", Percent(item.Value)),
        "restart_failed" => L.T("Yeniden başlatma sonrası dönmedi"),
        "endpoint_down" => L.F("Uç nokta erişilemiyor: {0}", item.Name),
        "endpoint_slow" => L.F("Uç nokta yavaş: {0} ({1} ms)", item.Name, Percent(item.Value)),
        "tls_expiry" => item.Value is { } days && !double.IsNaN(days) && days <= 0
            ? L.F("TLS sertifikasının süresi doldu: {0}", item.Name)
            : L.F("TLS sertifikası {0} gün içinde bitiyor: {1}", Percent(item.Value), item.Name),
        _ => item.Message.Length > 0 ? item.Message : item.Rule,
    };

    /// <summary>The rule's name in the settings.</summary>
    public static string RuleName(string rule) => rule switch
    {
        "disk_full" => L.T("Disk doluluğu"),
        "cpu_high" => L.T("İşlemci kullanımı"),
        "memory_high" => L.T("Bellek kullanımı"),
        "offline" => L.T("Çevrimdışı"),
        "service_failed" => L.T("Duran servis"),
        "container_down" => L.T("Duran konteyner"),
        "zombies" => L.T("Zombi süreçler"),
        "gpu_temp_high" => L.T("GPU sıcaklığı"),
        "cpu_temp_high" => L.T("İşlemci sıcaklığı"),
        "restart_failed" => L.T("Dönmeyen yeniden başlatma"),
        "endpoint_down" => L.T("Erişilemeyen uç nokta"),
        "endpoint_slow" => L.T("Yavaş uç nokta"),
        "tls_expiry" => L.T("Biten TLS sertifikası"),
        _ => rule,
    };

    /// <summary>A temperature rule: by name, or by the kind a newer server sends.</summary>
    public static bool IsTemperature(string rule, string? kind = null) =>
        TemperatureRules.Contains(rule) || kind is "celsius" or "temperature" or "temp";

    /// <summary>The threshold box's header in the settings: "Eşik (%)", "Eşik (°C)", "Eşik (ms)", "Eşik (gün)" or "Eşik (adet)".</summary>
    public static string ThresholdHeader(string rule, string kind) =>
        IsTemperature(rule, kind) ? L.T("Eşik (°C)")
        : kind switch { "percent" => L.T("Eşik (%)"), "ms" => L.T("Eşik (ms)"), "days" => L.T("Eşik (gün)"), _ => L.T("Eşik (adet)") };

    /// <summary>The threshold box's lowest value.</summary>
    public static double ThresholdMinimum(string rule, string kind) => IsTemperature(rule, kind) ? MinTemperature : 1;

    /// <summary>The threshold box's highest value.</summary>
    public static double ThresholdMaximum(string rule, string kind) =>
        IsTemperature(rule, kind) ? MaxTemperature : kind == "percent" ? 100 : 100_000;

    public static string StateText(string state) => state switch
    {
        Acknowledged => L.T("Onaylandı"),
        Resolved => L.T("Düzeldi"),
        _ => L.T("Açık"),
    };

    public static string SeverityText(string severity) => severity == Critical ? L.T("Kritik") : L.T("Uyarı");

    public static string SourceText(string source) => source switch
    {
        "target" => L.T("bu cihaza özel"),
        "workspace" => L.T("çalışma alanı"),
        _ => L.T("varsayılan"),
    };

    /// <summary>"1 saat", "8 saat", "24 saat", "90 dk".</summary>
    public static string MuteChoiceText(int minutes) =>
        minutes % 60 == 0 ? L.F("{0} saat", minutes / 60) : L.F("{0} dk", minutes);

    /// <summary>"sessiz · bitiş: 14:30" today, with the date otherwise.</summary>
    public static string MutedUntilText(DateTimeOffset until, DateTimeOffset now)
    {
        var local = until.ToLocalTime();
        var text = local.Date == now.ToLocalTime().Date ? local.ToString("t", L.Culture) : local.ToString("g", L.Culture);
        return L.F("sessiz · bitiş: {0}", text);
    }

    /// <summary>The opened time: "5 dk önce".</summary>
    public static string When(AlertItem item, DateTimeOffset now) =>
        FleetView.Ago(item.OpenedAt > now ? now : item.OpenedAt, now);

    /// <summary>The notification: title "venture" with "Disk %92 dolu", or "venture: düzeldi" with the rule text.</summary>
    public static (string Title, string Text) Notification(AlertNotice notice) => notice.Change == AlertChange.Resolved
        ? (L.F("{0}: düzeldi", notice.Item.Name), RuleText(notice.Item))
        : ((notice.Item.IsCritical ? L.T("Kritik alarm") : L.T("Alarm")) + " · " + notice.Item.Name, RuleText(notice.Item));

    public static AlertDestination Destination(string rule) => rule switch
    {
        "service_failed" => AlertDestination.Services,
        "container_down" => AlertDestination.Containers,
        "endpoint_down" or "endpoint_slow" or "tls_expiry" => AlertDestination.Endpoint,
        _ => AlertDestination.Monitor,
    };

    /// <summary>Where a click on this alert goes (an endpoint alert from a newer server may carry a rule this app does not know).</summary>
    public static AlertDestination Destination(AlertItem item) => item.IsEndpoint ? AlertDestination.Endpoint : Destination(item.Rule);

    /// <summary>
    /// The list: open (and acknowledged) alerts first, critical before
    /// warning, newest first; then the ones resolved in the last 24 hours,
    /// most recently resolved first.
    /// </summary>
    public static List<AlertItem> Order(IEnumerable<AlertItem> items, DateTimeOffset now)
    {
        var all = items.GroupBy(i => i.Id).Select(g => g.MaxBy(i => i.UpdatedAt)!).ToList();
        var open = all.Where(i => i.IsOpen)
            .OrderByDescending(i => i.IsCritical).ThenByDescending(i => i.OpenedAt).ThenBy(i => i.Id, StringComparer.Ordinal);
        var resolved = all.Where(i => !i.IsOpen && (i.ResolvedAt ?? i.UpdatedAt) >= now - RecentResolved)
            .OrderByDescending(i => i.ResolvedAt ?? i.UpdatedAt).ThenBy(i => i.Id, StringComparer.Ordinal);
        return [.. open, .. resolved];
    }

    public static int OpenCount(IEnumerable<AlertItem> items) => items.Count(i => i.IsOpen);

    // ---- requests ----

    /// <summary>GET /api/alerts: state open|all, since the previous observedAt, at most 500.</summary>
    public static string ListPath(string state, string? since, int limit = 500)
    {
        var path = $"/api/alerts?state={state}&limit={Math.Clamp(limit, 1, 500).ToString(CultureInfo.InvariantCulture)}";
        return string.IsNullOrEmpty(since) ? path : path + "&since=" + Uri.EscapeDataString(since);
    }

    private static void Scope(JsonObject body, string? deviceId, string? sshTargetId)
    {
        if (deviceId is not null) body["deviceId"] = deviceId;
        else if (sshTargetId is not null) body["sshTargetId"] = sshTargetId;
    }

    /// <summary>PUT /api/alert-settings/rules: only the fields given change; no device or server: the workspace.</summary>
    public static JsonObject RuleBody(string rule, string? deviceId, string? sshTargetId, bool? enabled = null, double? threshold = null, int? samples = null)
    {
        var body = new JsonObject();
        Scope(body, deviceId, sshTargetId);
        body["rule"] = rule;
        if (enabled is { } e) body["enabled"] = e;
        if (threshold is { } t) body["threshold"] = t;
        if (samples is { } s) body["samples"] = s;
        return body;
    }

    /// <summary>"Varsayılana dön": the override goes, the rule inherits again.</summary>
    public static JsonObject ResetBody(string rule, string? deviceId, string? sshTargetId)
    {
        var body = new JsonObject();
        Scope(body, deviceId, sshTargetId);
        body["rule"] = rule;
        body["reset"] = true;
        return body;
    }

    /// <summary>POST /api/alert-settings/mutes: no device or server: the whole workspace.</summary>
    public static JsonObject MuteBody(string? deviceId, string? sshTargetId, int minutes)
    {
        var body = new JsonObject();
        Scope(body, deviceId, sshTargetId);
        body["minutes"] = Math.Clamp(minutes, 1, MaxMuteMinutes);
        return body;
    }

    /// <summary>
    /// POST /api/alert-settings/mutes for one endpoint check: it keeps running and
    /// its alerts still open; only push and e-mail stay quiet until then.
    /// </summary>
    public static JsonObject EndpointMuteBody(string checkId, int minutes) => new()
    {
        ["endpointCheckId"] = checkId.ToLowerInvariant(),
        ["minutes"] = Math.Clamp(minutes, 1, MaxMuteMinutes),
    };

    /// <summary>The Alarm settings mute list's name: the whole workspace, an endpoint check or a device/server.</summary>
    public static string MuteName(AlertMute mute) =>
        mute.IsWorkspace ? L.T("Tüm çalışma alanı")
        : mute.IsEndpoint ? L.F("Uç nokta: {0}", mute.TargetName.Length > 0 ? mute.TargetName : L.T("Bu uç nokta artık yok."))
        : mute.TargetName;

    public static JsonObject PreferencesBody(bool? push = null, bool? email = null, string? minSeverity = null)
    {
        var body = new JsonObject();
        if (push is { } p) body["push"] = p;
        if (email is { } e) body["email"] = e;
        if (minSeverity is not null) body["minSeverity"] = minSeverity;
        return body;
    }

    // ---- notification filter ----

    /// <summary>Muted: the whole workspace or this device, server or endpoint check, until a time still ahead.</summary>
    public static bool IsMuted(AlertItem item, AlertSettings? settings, DateTimeOffset now)
    {
        if (settings is null) return false;
        if (settings.WorkspaceMutedUntil is { } w && w > now) return true;
        if (item.EndpointCheckId is { } check)
            return settings.Mutes.Any(m => m.Until is { } u && u > now && string.Equals(m.EndpointCheckId, check, StringComparison.OrdinalIgnoreCase));
        return settings.TargetOf(item)?.MutedUntil is { } t && t > now;
    }

    /// <summary>A notification is shown when the severity reaches the person's minimum and nothing mutes it.</summary>
    public static bool ShouldNotify(AlertItem item, AlertSettings? settings, DateTimeOffset now)
    {
        var min = settings?.Preferences.MinSeverity ?? Warning;
        if (min == Critical && !item.IsCritical) return false;
        return !IsMuted(item, settings, now);
    }

    public static List<AlertNotice> Filter(IEnumerable<AlertNotice> notices, AlertSettings? settings, DateTimeOffset now) =>
        notices.Where(n => ShouldNotify(n.Item, settings, now)).ToList();
}

/// <summary>
/// The background alert poll (every 30 s while the app runs and is signed
/// in). The first read takes the open alerts as they are, without notifying;
/// after that each read asks for what changed since the previous
/// observedAt (the server repeats the last 10 s: deduped by id and state)
/// and answers which alerts opened and which resolved.
/// </summary>
public sealed class AlertPoller
{
    public static readonly TimeSpan Every = TimeSpan.FromSeconds(30);
    /// <summary>The settings (mutes, minimum severity) are read again this often.</summary>
    public static readonly TimeSpan SettingsEvery = TimeSpan.FromMinutes(5);

    private readonly Dictionary<string, AlertItem> _known = [];
    private string? _since;

    /// <summary>The previous observedAt (null before the first read).</summary>
    public string? Since => _since;

    /// <summary>Open and acknowledged alerts as last known, for the badge.</summary>
    public int OpenCount => Alerts.OpenCount(_known.Values);

    public IReadOnlyCollection<AlertItem> Known => _known.Values;

    /// <summary>The next request: all open ones first, then the changes.</summary>
    public string NextPath() => _since is null ? Alerts.ListPath(Alerts.Open, null) : Alerts.ListPath("all", _since);

    /// <summary>Signed out or another server: start over.</summary>
    public void Reset()
    {
        _known.Clear();
        _since = null;
    }

    /// <summary>Takes one answer of <see cref="NextPath"/>; returns the changes to announce.</summary>
    public List<AlertNotice> Apply(AlertList list, DateTimeOffset now)
    {
        var first = _since is null;
        var notices = new List<AlertNotice>();
        foreach (var item in list.Items.Where(i => i.Id.Length > 0))
        {
            _known.TryGetValue(item.Id, out var previous);
            // The overlap sends the same version again: nothing new.
            if (previous is not null && previous.UpdatedAt > item.UpdatedAt) continue;
            _known[item.Id] = item;
            if (first) continue;
            if (item.IsOpen && previous is null) notices.Add(new(item, AlertChange.Opened));
            else if (!item.IsOpen && previous is { IsOpen: true }) notices.Add(new(item, AlertChange.Resolved));
        }
        // Resolved ones are kept a day (the list shows them), then forgotten.
        foreach (var gone in _known.Values.Where(i => !i.IsOpen && (i.ResolvedAt ?? i.UpdatedAt) < now - Alerts.RecentResolved).Select(i => i.Id).ToList())
            _known.Remove(gone);
        if (list.ObservedAt.Length > 0) _since = list.ObservedAt;
        return notices;
    }

    /// <summary>An alert the person acknowledged here, so the list and the badge follow at once.</summary>
    public void Update(AlertItem item)
    {
        if (_known.TryGetValue(item.Id, out var previous) && previous.UpdatedAt > item.UpdatedAt) return;
        if (_since is not null) _known[item.Id] = item;
    }
}

/// <summary>Reads the alert JSON the same way the gateway client does (used by the tests too).</summary>
public static class AlertJson
{
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);
    public static AlertList? List(string json) => JsonSerializer.Deserialize<AlertList>(json, Web);
    public static AlertSettings? Settings(string json) => JsonSerializer.Deserialize<AlertSettings>(json, Web);
    public static AlertItem? Item(string json) => JsonSerializer.Deserialize<AlertItem>(json, Web);
}
