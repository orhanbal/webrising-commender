using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Servisler screen: an agent device's services over the gateway
// (GET /api/devices/{id}/services), a unit's journal (GET …/services/logs) and
// start / stop / restart / enable / disable (POST …/services/action {unit,
// action}). The windows are App/DeviceServicesWindow.cs; reading, filters,
// order, which actions apply, the request parts, the texts and the error
// mapping are here and tested (the same way as Core/DeviceContainers.cs).
// Linux devices answer with systemd units (name.service) and their journal;
// Windows devices with Service Control Manager services (Spooler) in the same
// shapes: privilege "admin", start types enabled (automatic) / manual /
// disabled / static, and logs from the Windows Event Log; macOS devices with
// launchd daemons (org.nginx.nginx) in the same shapes, privilege "root" or
// "sudo" like Linux, logs from the unified log.
// The device's platform decides wherever it is known.

/// <summary>One systemd unit or Windows service as the device listed it. Unknown values stay null or "".</summary>
/// <param name="ActiveState">active, inactive, failed, activating, deactivating or reloading (lower case).</param>
/// <param name="SubState">running, dead, exited, …; on Windows running, stopped, paused, start-pending, stop-pending, ….</param>
/// <param name="UnitFileState">enabled, disabled, masked, static, … (lower case); on Windows enabled (automatic), manual, disabled or static.</param>
/// <param name="Since">When the unit last changed state (from the reply's Unix seconds).</param>
public sealed record SystemdService(
    string Unit, string Description, string LoadState, string ActiveState, string SubState, string UnitFileState,
    long? MainPid, long? MemoryBytes, DateTimeOffset? Since, int? Restarts, bool Protected)
{
    public bool IsRunning => ActiveState == "active" && SubState == "running";
    public bool IsFailed => ActiveState == "failed";
    public bool IsStopped => ActiveState == "inactive";
    /// <summary>The unit without ".service" (the full name is kept for actions); a Windows service name stays as it is.</summary>
    public string ShortName => Unit.EndsWith(".service", StringComparison.Ordinal) && Unit.Length > 8 ? Unit[..^8] : Unit;
}

public sealed record ServiceSummary(int Total, int Running, int Failed);

/// <summary>A device's services as the gateway answered.</summary>
/// <param name="Privilege">"root", "sudo", "admin" (Windows), or "" when the agent cannot change services.</param>
public sealed record DeviceServiceList(string Privilege, IReadOnlyList<SystemdService> Items, ServiceSummary Summary, bool Truncated, DateTimeOffset? ObservedAt)
{
    public bool CanChange => Privilege.Length > 0;

    /// <summary>
    /// The reply came from a Windows device: only a Windows agent says "admin".
    /// (Names alone cannot tell: macOS labels have no ".service" either.)
    /// </summary>
    public bool IsWindows => Privilege == "admin";

    /// <summary>The reply came from a Mac: launchd lists Apple's own daemons (com.apple.*).</summary>
    public bool IsMacos => Items.Any(s => s.Unit.StartsWith("com.apple.", StringComparison.OrdinalIgnoreCase));
}

/// <summary>Where a service's logs come from: the systemd journal, the Windows Event Log or the macOS unified log.</summary>
public enum ServiceLogSource { Journal, EventLog, UnifiedLog }

/// <summary>One journal line.</summary>
public sealed record ServiceLogEntry(DateTimeOffset? Time, string Level, string Unit, string Message);

/// <summary>A line the device folded because it repeated.</summary>
public sealed record ServiceLogRepeat(int Count, string Sample);

/// <summary>A unit's journal, oldest first (the reply is newest first).</summary>
public sealed record ServiceLogs(IReadOnlyList<ServiceLogEntry> Entries, IReadOnlyList<ServiceLogRepeat> Repeated, IReadOnlyList<string> Limitations, int Matched, bool Truncated, DateTimeOffset? ObservedAt);

/// <summary>What the device answered to an action: the unit's states after it.</summary>
public sealed record ServiceActionResult(string Unit, ServiceAction Action, string ActiveState, string SubState, string UnitFileState, string Output);

public enum ServiceAction { Start, Stop, Restart, Enable, Disable }

/// <summary>The chips over the list.</summary>
public enum ServiceFilter { All, Running, Failed, Stopped }

public static class DeviceServices
{
    /// <summary>The screen refreshes every 5 s while it is on screen (as Konteynerler).</summary>
    public static readonly TimeSpan RefreshEvery = TimeSpan.FromSeconds(5);

    /// <summary>The log windows offered, in minutes; 60 is the default.</summary>
    public static readonly int[] SinceChoices = [15, 60, 1440, 10080];
    public const int DefaultSinceMinutes = 60;
    /// <summary>The log levels offered: all, "error", "warning" (and above).</summary>
    public static readonly string?[] LevelChoices = [null, "error", "warning"];
    /// <summary>How many log lines are asked for.</summary>
    public const int DefaultLogLimit = 500;

    /// <summary>A Windows device by its platform ("windows", "win32", …; never macOS's "darwin").</summary>
    public static bool IsWindowsPlatform(string? platform) => AgentDevices.PlatformName(platform) == "Windows";

    /// <summary>A Mac by its platform ("macos", "darwin").</summary>
    public static bool IsMacosPlatform(string? platform) => AgentDevices.PlatformName(platform) == "macOS";

    /// <summary>A launchd label (org.nginx.nginx): dotted, not a systemd unit.</summary>
    public static bool IsLaunchdLabel(string unit) =>
        !unit.EndsWith(".service", StringComparison.OrdinalIgnoreCase) && unit.Contains('.');

    /// <summary>
    /// A Windows service name (Spooler) rather than a systemd unit or a launchd
    /// label: no ".service" suffix and no dots. Only a fallback for when the
    /// device's platform is unknown.
    /// </summary>
    public static bool IsWindowsServiceName(string unit) =>
        !unit.EndsWith(".service", StringComparison.OrdinalIgnoreCase) && !IsLaunchdLabel(unit);

    /// <summary>
    /// Where a service's logs come from, as the gateway picks it: by the device's
    /// platform when known, else by the name (".service" → journal, a dotted
    /// label → unified log, a bare name → Event Log).
    /// </summary>
    public static ServiceLogSource LogSource(string unit, string? platform = null)
    {
        if (IsMacosPlatform(platform)) return ServiceLogSource.UnifiedLog;
        if (IsWindowsPlatform(platform)) return ServiceLogSource.EventLog;
        if (AgentDevices.PlatformName(platform) == "Linux" || unit.EndsWith(".service", StringComparison.OrdinalIgnoreCase))
            return ServiceLogSource.Journal;
        return IsLaunchdLabel(unit) ? ServiceLogSource.UnifiedLog : ServiceLogSource.EventLog;
    }

    // ---- reading ----

    /// <summary>
    /// Reads the list reply; tolerant of missing or odd fields. A unit without
    /// a name is left out. Null when the reply has no <c>items</c> list.
    /// </summary>
    public static DeviceServiceList? Parse(JsonNode? node)
    {
        if (node is not JsonObject root) return null;
        if (root["data"] is JsonObject data && root["items"] is null) root = data;
        if (root["items"] is not JsonArray items) return null;
        var list = new List<SystemdService>(items.Count);
        foreach (var entry in items)
            if (entry is JsonObject o && ParseService(o) is { } parsed) list.Add(parsed);
        var privilege = (Text(root["privilege"]) ?? "").Trim().ToLowerInvariant();
        if (privilege is not ("root" or "sudo" or "admin")) privilege = "";
        // A Windows agent that is not elevated but has the admin helper (WECOMMANDER-Helper) changes services through it.
        if (privilege.Length == 0 && Bool(root["windowsHelper"]) == true) privilege = "admin";
        var summary = root["summary"] is JsonObject s
            ? new ServiceSummary(Int(s["total"]), Int(s["running"]), Int(s["failed"]))
            : Summarize(list);
        return new DeviceServiceList(privilege, list, summary, Bool(root["truncated"]) == true, Observed(root));
    }

    private static SystemdService? ParseService(JsonObject o)
    {
        var unit = (Text(o["unit"]) ?? "").Trim();
        if (unit.Length == 0) return null;
        var pid = Number(o["mainPid"]) is { } p && p > 0 ? (long)Math.Min(p, long.MaxValue) : (long?)null;
        var memory = Number(o["memoryBytes"]) is { } m && m >= 0 ? (long)Math.Min(m, long.MaxValue) : (long?)null;
        DateTimeOffset? since = null;
        if (Number(o["since"]) is { } sec && sec > 0 && sec < 253402300799) since = DateTimeOffset.FromUnixTimeSeconds((long)sec);
        var restarts = Number(o["restarts"]) is { } r && r >= 0 ? (int)Math.Min(r, int.MaxValue) : (int?)null;
        return new SystemdService(
            unit,
            (Text(o["description"]) ?? "").Trim(),
            Lower(o["loadState"]),
            Lower(o["activeState"]),
            Lower(o["subState"]),
            Lower(o["unitFileState"]),
            pid, memory, since, restarts,
            Bool(o["protected"]) == true);
    }

    /// <summary>The counts worked out from the rows (when the reply has no summary).</summary>
    public static ServiceSummary Summarize(IEnumerable<SystemdService> items)
    {
        var all = items.ToList();
        return new ServiceSummary(all.Count, all.Count(s => s.IsRunning), all.Count(s => s.IsFailed));
    }

    /// <summary>Reads the logs reply; entries come back oldest first. Null when it has no <c>entries</c>.</summary>
    public static ServiceLogs? ParseLogs(JsonNode? node)
    {
        if (node is not JsonObject o) return null;
        if (o["data"] is JsonObject data && o["entries"] is null) o = data;
        if (o["entries"] is not JsonArray entries) return null;
        var list = new List<ServiceLogEntry>(entries.Count);
        foreach (var e in entries)
        {
            if (e is not JsonObject line) continue;
            list.Add(new ServiceLogEntry(Time(line["time"]), Lower(line["level"]), Text(line["unit"]) ?? "", Text(line["message"]) ?? ""));
        }
        // The device sends the newest first; the screen reads top to bottom, oldest first.
        if (!string.Equals(Text(o["order"]), "oldest_first", StringComparison.Ordinal)) list.Reverse();
        var repeated = new List<ServiceLogRepeat>();
        if (o["repeated"] is JsonArray reps)
            foreach (var r in reps)
                if (r is JsonObject ro && Text(ro["sample"]) is { } sample && sample.Length > 0)
                    repeated.Add(new ServiceLogRepeat(Int(ro["count"]), sample));
        var limitations = new List<string>();
        if (o["limitations"] is JsonArray lims)
            foreach (var l in lims)
                if (Text(l) is { } t && !string.IsNullOrWhiteSpace(t)) limitations.Add(t.Trim());
        var matched = Number(o["matched"]) is { } m && m >= 0 ? (int)Math.Min(m, int.MaxValue) : list.Count;
        return new ServiceLogs(list, repeated, limitations, matched, Bool(o["truncated"]) == true, Observed(o));
    }

    /// <summary>
    /// Reads the action reply <c>{ok, data: {ok, unit, action, activeState, …}}</c>;
    /// throws a 422 with the device's own text when it says ok:false.
    /// </summary>
    public static ServiceActionResult ParseAction(JsonNode? node, string fallbackUnit, ServiceAction action)
    {
        if (node is not JsonObject root) throw BadResponse();
        Refused(root);
        var data = root["data"] as JsonObject;
        if (data is not null) Refused(data);
        var unit = Text(data?["unit"]);
        return new ServiceActionResult(
            string.IsNullOrWhiteSpace(unit) ? fallbackUnit : unit,
            action,
            Lower(data?["activeState"]),
            Lower(data?["subState"]),
            Lower(data?["unitFileState"]),
            Text(data?["output"]) ?? "");
    }

    private static void Refused(JsonObject o)
    {
        if (o["ok"]?.GetValueKind() != JsonValueKind.False) return;
        var error = Text(o["error"]) ?? "";
        throw new GatewayException(GatewayErrorKind.Http, 422, error, error.Length > 0 ? error : L.T("Sunucudan beklenmeyen yanıt."), Text(o["message"]));
    }

    private static GatewayException BadResponse() =>
        new(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    private static DateTimeOffset? Observed(JsonObject root) => Time(root["observedAt"]);

    /// <summary>An ISO time, or a Unix time in seconds (milliseconds when it is that large).</summary>
    private static DateTimeOffset? Time(JsonNode? node)
    {
        if (Text(node) is { } at)
            return DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;
        if (Number(node) is { } n && n > 0)
        {
            var ms = n > 1e11 ? n : n * 1000;
            return ms < 253402300799000 ? DateTimeOffset.FromUnixTimeMilliseconds((long)ms) : null;
        }
        return null;
    }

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

    private static bool? Bool(JsonNode? node) => node?.GetValueKind() switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    private static string Lower(JsonNode? node) => (Text(node) ?? "").Trim().ToLowerInvariant();

    // ---- filter and order ----

    /// <summary>Failed first, then running, then the rest; then by unit name.</summary>
    public static List<SystemdService> Sort(IEnumerable<SystemdService> items) =>
        items.OrderBy(s => s.IsFailed ? 0 : s.IsRunning ? 1 : 2)
            .ThenBy(s => s.Unit, StringComparer.OrdinalIgnoreCase)
            .ThenBy(s => s.Unit, StringComparer.Ordinal)
            .ToList();

    /// <summary>
    /// The shown rows: the chip's units whose name or description contains
    /// the search (case-insensitive), sorted. Units systemd could not find
    /// ("not-found") are hidden unless the search names them exactly.
    /// </summary>
    public static List<SystemdService> Visible(IEnumerable<SystemdService> items, ServiceFilter filter, string? query)
    {
        var q = (query ?? "").Trim();
        return Sort(items.Where(s =>
            Matches(s, filter)
            && (q.Length == 0 || s.Unit.Contains(q, StringComparison.OrdinalIgnoreCase) || s.Description.Contains(q, StringComparison.OrdinalIgnoreCase))
            && (s.LoadState != "not-found" || NamesExactly(s, q))));
    }

    private static bool NamesExactly(SystemdService s, string q) =>
        q.Length > 0 && (string.Equals(s.Unit, q, StringComparison.OrdinalIgnoreCase) || string.Equals(s.ShortName, q, StringComparison.OrdinalIgnoreCase));

    public static bool Matches(SystemdService s, ServiceFilter filter) => filter switch
    {
        ServiceFilter.Running => s.IsRunning,
        ServiceFilter.Failed => s.IsFailed,
        ServiceFilter.Stopped => s.IsStopped,
        _ => true,
    };

    public static string FilterName(ServiceFilter filter) => filter switch
    {
        ServiceFilter.Running => L.T("Çalışan"),
        ServiceFilter.Failed => L.T("Hatalı"),
        ServiceFilter.Stopped => L.T("Durmuş"),
        _ => L.T("Tümü"),
    };

    /// <summary>
    /// The actions a row offers (besides Loglar, which everyone has): none for
    /// viewers, when the agent cannot change services, or for a protected unit.
    /// </summary>
    public static IReadOnlyList<ServiceAction> ActionsFor(SystemdService s, bool isAdmin, string privilege)
    {
        if (!isAdmin || string.IsNullOrEmpty(privilege) || s.Protected) return [];
        var actions = new List<ServiceAction>();
        switch (s.ActiveState)
        {
            case "active" or "reloading" or "activating":
                actions.Add(ServiceAction.Stop);
                actions.Add(ServiceAction.Restart);
                break;
            case "inactive" or "failed":
                actions.Add(ServiceAction.Start);
                break;
        }
        // A Windows service started by hand can be set to start automatically or be disabled.
        if (s.UnitFileState == "enabled") actions.Add(ServiceAction.Disable);
        else if (s.UnitFileState == "disabled") actions.Add(ServiceAction.Enable);
        else if (s.UnitFileState == "manual")
        {
            actions.Add(ServiceAction.Enable);
            actions.Add(ServiceAction.Disable);
        }
        return actions;
    }

    /// <summary>Admins (and owners) act on services; an unknown role is let through and the server decides (403).</summary>
    public static bool IsAdmin(string? role) => FleetMonitor.CanUpdate(role);

    // ---- requests ----

    public static string ActionKey(ServiceAction action) => action switch
    {
        ServiceAction.Stop => "stop",
        ServiceAction.Restart => "restart",
        ServiceAction.Enable => "enable",
        ServiceAction.Disable => "disable",
        _ => "start",
    };

    /// <summary>The body of the action request (the full unit name).</summary>
    public static JsonObject ActionBody(SystemdService s, ServiceAction action) => new()
    {
        ["unit"] = s.Unit,
        ["action"] = ActionKey(action),
    };

    /// <summary>"?unit=…&amp;sinceMinutes=…&amp;limit=…[&amp;level=…]" for the logs request.</summary>
    public static string LogsQuery(string unit, int sinceMinutes, int limit = DefaultLogLimit, string? level = null)
    {
        var query = "?unit=" + Uri.EscapeDataString(unit)
            + "&sinceMinutes=" + Math.Clamp(sinceMinutes, 1, 10080).ToString(CultureInfo.InvariantCulture)
            + "&limit=" + Math.Clamp(limit, 1, 1000).ToString(CultureInfo.InvariantCulture);
        if (level is "error" or "warning" or "info" or "debug") query += "&level=" + level;
        return query;
    }

    // ---- logs ----

    /// <summary>"14:03:12" for today (local), the date and the time before that.</summary>
    public static string LogTime(DateTimeOffset? at, DateTimeOffset? now = null)
    {
        if (at is not { } t) return "--:--:--";
        var local = t.ToLocalTime();
        var today = (now ?? DateTimeOffset.Now).ToLocalTime().Date;
        var time = local.ToString("HH:mm:ss", CultureInfo.InvariantCulture);
        return local.Date == today ? time : local.ToString("d", L.Culture) + " " + time;
    }

    /// <summary>One shown line: "14:03:12  message".</summary>
    public static string LogLine(ServiceLogEntry e, DateTimeOffset? now = null) => LogTime(e.Time, now) + "  " + e.Message;

    /// <summary>The entries whose message or unit contains <paramref name="query"/> (case-insensitive); all when it is empty.</summary>
    public static List<ServiceLogEntry> FilterLog(IEnumerable<ServiceLogEntry> entries, string? query)
    {
        var q = (query ?? "").Trim();
        return q.Length == 0
            ? entries.ToList()
            : entries.Where(e => e.Message.Contains(q, StringComparison.OrdinalIgnoreCase) || e.Unit.Contains(q, StringComparison.OrdinalIgnoreCase)).ToList();
    }

    /// <summary>The text Kopyala puts on the clipboard: the shown lines, one per line.</summary>
    public static string LogText(IEnumerable<ServiceLogEntry> entries, DateTimeOffset? now = null) =>
        string.Join("\n", entries.Select(e => LogLine(e, now)));

    /// <summary>Errors in red, warnings in orange, the rest plain.</summary>
    public static ContainerTone LevelTone(string level) => level switch
    {
        "error" or "err" or "crit" or "critical" or "alert" or "emerg" or "emergency" or "fatal" => ContainerTone.Danger,
        "warning" or "warn" => ContainerTone.Warning,
        _ => ContainerTone.Neutral,
    };

    public static string SinceLabel(int minutes) => minutes switch
    {
        15 => L.T("Son 15 dk"),
        60 => L.T("Son 1 saat"),
        1440 => L.T("Son 24 saat"),
        _ => L.T("Son 7 gün"),
    };

    public static string LevelLabel(string? level) => level switch
    {
        "error" => L.T("Hata"),
        "warning" => L.T("Uyarı ve üstü"),
        _ => L.T("Tümü"),
    };

    /// <summary>"Tekrarlanan: 12× connection refused".</summary>
    public static string RepeatText(ServiceLogRepeat r) => L.F("Tekrarlanan: {0}× {1}", r.Count, r.Sample);

    // ---- texts ----

    /// <summary>"Servisler — web-01".</summary>
    public static string Title(string deviceName) => L.F("Servisler — {0}", deviceName);

    /// <summary>"Loglar — nginx.service"; "Olay Günlüğü — Spooler" for a Windows service; "Birleşik Günlük — org.nginx.nginx" on a Mac.</summary>
    public static string LogsTitle(string unit, string? platform = null) => LogSource(unit, platform) switch
    {
        ServiceLogSource.EventLog => L.F("Olay Günlüğü — {0}", unit),
        ServiceLogSource.UnifiedLog => L.F("Birleşik Günlük — {0}", unit),
        _ => L.F("Loglar — {0}", unit),
    };

    /// <summary>Where a Windows service's or a Mac daemon's lines come from (shown under the title); null for a systemd unit.</summary>
    public static string? LogsSubtitle(string unit, string? platform = null) => LogSource(unit, platform) switch
    {
        ServiceLogSource.EventLog => L.T("Windows Olay Günlüğü (Sistem ve Uygulama) kayıtları."),
        ServiceLogSource.UnifiedLog => L.T("macOS birleşik günlük kayıtları."),
        _ => null,
    };

    /// <summary>"12 çalışıyor · 80 servis".</summary>
    public static string SummaryText(ServiceSummary s) =>
        L.F("{0} çalışıyor", s.Running) + " · " + L.F("{0} servis", s.Total);

    /// <summary>"2 hatalı" (shown in red), or null when none failed.</summary>
    public static string? FailedText(ServiceSummary s) => s.Failed > 0 ? L.F("{0} hatalı", s.Failed) : null;

    /// <summary>"Son okuma: 14:03:12" in local time.</summary>
    public static string ReadAt(DateTimeOffset at) => DeviceContainers.ReadAt(at);

    public static string TruncatedNote => L.T("İlk 1000 servis gösteriliyor.");
    public static string NoPrivilegeNote => L.T("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.");
    public static string NoServices => L.T("Bu cihazda servis yok.");
    public static string NoServicesFor(bool ssh) => ssh ? L.T("Bu sunucuda servis yok.") : NoServices;
    /// <summary>Why nothing can be changed: the agent's rights, or the SSH user's.</summary>
    public static string NoPrivilegeNoteFor(bool ssh, bool windows = false) =>
        ssh ? L.T("Değişiklik için SSH kullanıcısının root ya da şifresiz sudo yetkisi olmalı.")
        : windows ? WindowsNoPrivilegeNote
        : NoPrivilegeNote;
    public static string WindowsNoPrivilegeNote => L.T("Değişiklik için yönetici yetkisi gerekiyor: o bilgisayardaki WECOMMANDER'da Ayarlar → Yönetici yardımcısı'nı kur.");
    /// <summary>The same note when the device is this computer (a "Kur" button goes with it).</summary>
    public static string ThisPcNoPrivilegeNote => L.T("Değişiklik için yönetici yetkisi gerekiyor. Yönetici yardımcısını kurarsan servisler her seferinde onay istemeden değişir.");
    public static string NoMatches => L.T("Bu süzgece uyan servis yok.");
    public static string LogsTruncatedNote => L.T("Daha eski kayıtlar gösterilmiyor.");
    public static string NoLogLines => L.T("Bu aralıkta kayıt yok.");
    public static string ProtectedText => L.T("Korunan");

    public static string StateText(SystemdService s) => StateText(s.ActiveState, s.SubState);

    public static string StateText(string activeState, string subState) => activeState switch
    {
        "active" when subState == "running" => L.T("Çalışıyor"),
        "active" => L.T("Etkin"),
        "failed" => L.T("Hatalı"),
        "inactive" when subState == "paused" => L.T("Duraklatıldı"),
        "activating" or "deactivating" or "reloading" => L.T("Geçişte"),
        "inactive" => L.T("Durmuş"),
        "" => "—",
        _ => activeState,
    };

    public static ContainerTone StateTone(SystemdService s) => s.ActiveState switch
    {
        "active" when s.SubState == "running" => ContainerTone.Success,
        "failed" => ContainerTone.Danger,
        "activating" or "deactivating" or "reloading" => ContainerTone.Warning,
        _ => ContainerTone.Neutral,
    };

    /// <summary>A muted green for "Etkin" (active but not running, e.g. exited one-shots).</summary>
    public static bool IsActiveIdle(SystemdService s) => s.ActiveState == "active" && s.SubState != "running";

    /// <summary>The boot badge's text; null for static and other states. Windows: the start type.</summary>
    public static string? UnitFileText(string unitFileState, bool windows = false) => windows
        ? unitFileState switch
        {
            "enabled" => L.T("Otomatik başlar"),
            "manual" => L.T("Elle başlatılır"),
            "disabled" => L.T("Devre dışı"),
            _ => null,
        }
        : unitFileState switch
        {
            "enabled" => L.T("Açılışta başlar"),
            "disabled" => L.T("Açılışta başlamaz"),
            "manual" => L.T("Elle başlatılır"),
            "masked" => L.T("Maskeli"),
            _ => null,
        };

    /// <summary>"5 sn", "3 dk", "2 sa", "4 gün".</summary>
    public static string Duration(TimeSpan d)
    {
        if (d < TimeSpan.Zero) d = TimeSpan.Zero;
        if (d < TimeSpan.FromMinutes(1)) return L.F("{0} sn", (int)d.TotalSeconds);
        if (d < TimeSpan.FromHours(1)) return L.F("{0} dk", (int)d.TotalMinutes);
        if (d < TimeSpan.FromDays(1)) return L.F("{0} sa", (int)d.TotalHours);
        return L.F("{0} gün", (int)d.TotalDays);
    }

    /// <summary>The row's second line: "PID 812 · 45 MB · 3 sa önce başladı · Yeniden başlatma: 2" (each when known).</summary>
    public static string Detail(SystemdService s, DateTimeOffset? now = null)
    {
        var parts = new List<string>();
        if (s.MainPid is > 0) parts.Add("PID " + s.MainPid.Value.ToString(CultureInfo.InvariantCulture));
        if (s.MemoryBytes is { } m) parts.Add(FleetText.Bytes(m));
        if (s.Since is { } since)
        {
            var ago = Duration((now ?? DateTimeOffset.UtcNow) - since);
            parts.Add(s.IsRunning ? L.F("{0} önce başladı", ago) : L.F("{0} önce değişti", ago));
        }
        if (s.Restarts is > 0) parts.Add(L.F("Yeniden başlatma: {0}", s.Restarts));
        return string.Join(" · ", parts);
    }

    /// <summary>The button text of an action. Windows: enable sets the start type to automatic, disable to disabled.</summary>
    public static string ActionLabel(ServiceAction action, bool windows = false) => action switch
    {
        ServiceAction.Enable when windows => L.T("Otomatik başlat"),
        ServiceAction.Disable when windows => L.T("Devre dışı bırak"),
        ServiceAction.Stop => L.T("Durdur"),
        ServiceAction.Restart => L.T("Yeniden başlat"),
        ServiceAction.Enable => L.T("Açılışta başlat"),
        ServiceAction.Disable => L.T("Açılışta başlatma"),
        _ => L.T("Başlat"),
    };

    /// <summary>"Durdur: nginx.service?".</summary>
    public static string ConfirmTitle(ServiceAction action, string unit, bool windows = false) => action switch
    {
        ServiceAction.Enable when windows => L.F("Otomatik başlat: {0}?", unit),
        ServiceAction.Disable when windows => L.F("Devre dışı bırak: {0}?", unit),
        ServiceAction.Stop => L.F("Durdur: {0}?", unit),
        ServiceAction.Restart => L.F("Yeniden başlat: {0}?", unit),
        ServiceAction.Enable => L.F("Açılışta başlat: {0}?", unit),
        ServiceAction.Disable => L.F("Açılışta başlatma: {0}?", unit),
        _ => L.F("Başlat: {0}?", unit),
    };

    public static string ConfirmText(ServiceAction action, bool windows = false) => action switch
    {
        ServiceAction.Enable when windows => L.T("Bu servis Windows açılışında otomatik başlayacak. Bu işlem kayda geçer."),
        ServiceAction.Disable when windows => L.T("Bu servis devre dışı bırakılacak; elle de başlatılamayacak. Bu işlem kayda geçer."),
        ServiceAction.Stop => L.T("Bu servis durdurulacak. Bu işlem kayda geçer."),
        ServiceAction.Restart => L.T("Bu servis yeniden başlatılacak. Bu işlem kayda geçer."),
        ServiceAction.Enable => L.T("Bu servis açılışta başlayacak. Bu işlem kayda geçer."),
        ServiceAction.Disable => L.T("Bu servis açılışta başlamayacak. Bu işlem kayda geçer."),
        _ => L.T("Bu servis başlatılacak. Bu işlem kayda geçer."),
    };

    /// <summary>"nginx.service: Çalışıyor" after an action ("… : Açılışta başlar" after enable / disable).</summary>
    public static string Done(ServiceActionResult r, bool windows = false)
    {
        var state = r.Action is ServiceAction.Enable or ServiceAction.Disable && UnitFileText(r.UnitFileState, windows) is { } boot
            ? boot
            : StateText(r.ActiveState, r.SubState);
        return $"{r.Unit}: {state}";
    }

    // ---- errors ----

    /// <summary>
    /// The device refused with its own sentence (not Linux, no systemd, system
    /// logs off, a protected unit): the list shows it as its empty state.
    /// </summary>
    public static bool IsDeviceRefusal(Exception e) => e is GatewayException { Status: 422 };

    /// <summary>Why the list could not be read, never empty.</summary>
    public static string ListError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Servisler okunamadı: "), L.T("Servisler okunamadı."));

    /// <summary>Why the logs could not be read, never empty.</summary>
    public static string LogsError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Loglar okunamadı: "), L.T("Loglar okunamadı."));

    /// <summary>Why an action failed, never empty.</summary>
    public static string ActionError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Servis işlemi yapılamadı: "), L.T("Servis işlemi yapılamadı."));

    private static string Error(Exception e, bool ssh, string prefix, string bare) => e switch
    {
        _ when DeviceSubject.SshErrorText(e, ssh) is { } sshText => sshText,
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Status: 403 } => L.T("Bu işlem için yönetici yetkisi gerekir."),
        GatewayException { Status: 400 } => L.T("Geçersiz istek."),
        GatewayException { Status: 422 } g => ServerText(g, bare),
        GatewayException g => prefix + Detail(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => prefix + e.Message,
        _ => bare,
    };

    /// <summary>A 422's <c>message</c> (else its <c>error</c>, the device's own sentence): shown as sent.</summary>
    private static string ServerText(GatewayException g, string bare) =>
        !string.IsNullOrWhiteSpace(g.ServerMessage) ? g.ServerMessage
        : !string.IsNullOrWhiteSpace(g.Code) ? g.Code
        : !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : bare;

    private static string Detail(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : g.Status > 0 ? "HTTP " + g.Status.ToString(CultureInfo.InvariantCulture) : g.Code;
}
