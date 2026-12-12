using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Konteynerler screen: an agent device's Docker containers over the gateway
// (GET /api/devices/{id}/containers), their logs (GET …/containers/logs) and
// start / stop / restart (POST …/containers/action {daemon, container, action,
// name}). The windows are App/DeviceContainersWindow.cs; reading, grouping,
// order, which actions apply, the request parts, the texts and the error
// mapping are here and tested.

/// <summary>One container as the device listed it. Unknown values stay null or "".</summary>
/// <param name="State">running, exited, created, paused, restarting, removing or dead (lower case).</param>
/// <param name="Status">Docker's own status text ("Up 5 minutes").</param>
/// <param name="Health">healthy, unhealthy, starting, or null when the container has no health check.</param>
public sealed record DockerContainer(
    string Id, string Name, string Image, string State, string Status, string Created, string Ports,
    int? RestartCount, string? ComposeProject, string? ComposeService, string? Health)
{
    public bool IsRunning => State == "running";
    /// <summary>Needs attention: unhealthy or restarting.</summary>
    public bool IsTroubled => Health == "unhealthy" || State == "restarting";
}

/// <summary>One Docker daemon of the device (the system one, or a user's rootless one).</summary>
/// <param name="Error">"" when the daemon answered; otherwise why it could not be read.</param>
public sealed record ContainerDaemon(
    string Daemon, string Kind, string Label, string User, string Socket, bool Truncated, string Error,
    IReadOnlyList<DockerContainer> Containers);

public sealed record ContainerSummary(int Total, int Running, int Stopped, int Unhealthy, int Restarting);

/// <summary>A device's containers as the gateway answered.</summary>
public sealed record DeviceContainerList(bool DockerInstalled, IReadOnlyList<ContainerDaemon> Daemons, ContainerSummary Summary, DateTimeOffset? ObservedAt);

/// <summary>One shown group: a compose project, or "Diğer konteynerler", of one daemon.</summary>
public sealed record ContainerGroup(string Title, string Daemon, IReadOnlyList<DockerContainer> Items);

/// <summary>A container's last log lines (oldest first).</summary>
public sealed record ContainerLogs(string Daemon, string Container, string Name, string Text, int Lines, bool Truncated);

/// <summary>What the device answered to an action: the container's state after it.</summary>
public sealed record ContainerActionResult(string Name, string State);

public enum ContainerAction { Start, Stop, Restart }

/// <summary>The colour a badge is drawn in.</summary>
public enum ContainerTone { Success, Neutral, Warning, Danger }

public static class DeviceContainers
{
    /// <summary>The screen refreshes every 5 s while it is on screen (as Süreçler).</summary>
    public static readonly TimeSpan RefreshEvery = TimeSpan.FromSeconds(5);

    /// <summary>The log line counts offered; 300 is the default.</summary>
    public static readonly int[] TailChoices = [100, 300, 1000];
    public const int DefaultTail = 300;

    // ---- reading ----

    /// <summary>
    /// Reads the list reply; tolerant of missing or odd fields. A container
    /// without an id is left out. Null when the reply has no <c>daemons</c>
    /// list and does not say Docker is missing.
    /// </summary>
    public static DeviceContainerList? Parse(JsonNode? node)
    {
        if (node is not JsonObject root) return null;
        var installed = Bool(root["dockerInstalled"]);
        if (root["daemons"] is not JsonArray daemons)
        {
            if (installed == false) return new DeviceContainerList(false, [], new ContainerSummary(0, 0, 0, 0, 0), Observed(root));
            return null;
        }
        var list = new List<ContainerDaemon>(daemons.Count);
        foreach (var entry in daemons)
        {
            if (entry is not JsonObject d) continue;
            var items = new List<DockerContainer>();
            if (d["containers"] is JsonArray containers)
                foreach (var c in containers)
                    if (c is JsonObject o && ParseContainer(o) is { } parsed) items.Add(parsed);
            var daemon = Text(d["daemon"]) ?? "";
            var label = Text(d["label"]);
            list.Add(new ContainerDaemon(
                daemon,
                Text(d["kind"]) ?? "",
                string.IsNullOrWhiteSpace(label) ? daemon : label,
                Text(d["user"]) ?? "",
                Text(d["socket"]) ?? "",
                Bool(d["truncated"]) == true,
                (Text(d["error"]) ?? "").Trim(),
                items));
        }
        var summary = root["summary"] is JsonObject s
            ? new ContainerSummary(Int(s["total"]), Int(s["running"]), Int(s["stopped"]), Int(s["unhealthy"]), Int(s["restarting"]))
            : Summarize(list.SelectMany(d => d.Containers));
        return new DeviceContainerList(installed ?? true, list, summary, Observed(root));
    }

    private static DockerContainer? ParseContainer(JsonObject o)
    {
        var id = Text(o["id"]);
        if (string.IsNullOrWhiteSpace(id)) return null;
        var name = (Text(o["name"]) ?? "").TrimStart('/');
        if (name.Length == 0) name = id.Length > 12 ? id[..12] : id;
        var restarts = Number(o["restartCount"]) is { } r && r >= 0 ? (int)Math.Min(r, int.MaxValue) : (int?)null;
        var project = Text(o["composeProject"]);
        var service = Text(o["composeService"]);
        var health = (Text(o["health"]) ?? "").Trim().ToLowerInvariant();
        return new DockerContainer(
            id, name,
            Text(o["image"]) ?? "",
            (Text(o["state"]) ?? "").Trim().ToLowerInvariant(),
            Text(o["status"]) ?? "",
            Text(o["created"]) ?? (Number(o["created"]) is { } n ? n.ToString(CultureInfo.InvariantCulture) : ""),
            Text(o["ports"]) ?? "",
            restarts,
            string.IsNullOrWhiteSpace(project) ? null : project.Trim(),
            string.IsNullOrWhiteSpace(service) ? null : service.Trim(),
            health is "healthy" or "unhealthy" or "starting" ? health : null);
    }

    /// <summary>The counts worked out from the rows (when the reply has no summary).</summary>
    public static ContainerSummary Summarize(IEnumerable<DockerContainer> items)
    {
        var all = items.ToList();
        return new ContainerSummary(
            all.Count,
            all.Count(c => c.IsRunning),
            all.Count(c => c.State is "exited" or "dead" or "created"),
            all.Count(c => c.Health == "unhealthy"),
            all.Count(c => c.State == "restarting"));
    }

    /// <summary>Reads the logs reply; null when it has no <c>text</c>.</summary>
    public static ContainerLogs? ParseLogs(JsonNode? node)
    {
        if (node is not JsonObject o) return null;
        if (o["data"] is JsonObject data && o["text"] is null) o = data;
        if (Text(o["text"]) is not { } text) return null;
        var lines = Number(o["lines"]) is { } l && l >= 0 ? (int)l : SplitLines(text).Count;
        return new ContainerLogs(Text(o["daemon"]) ?? "", Text(o["container"]) ?? "", Text(o["name"]) ?? "", text, lines, Bool(o["truncated"]) == true);
    }

    /// <summary>
    /// Reads the action reply <c>{ok, data: {ok, name, state}}</c>; throws a 422
    /// with the device's own text when it says ok:false.
    /// </summary>
    public static ContainerActionResult ParseAction(JsonNode? node, string fallbackName)
    {
        if (node is not JsonObject root) throw BadResponse();
        Refused(root);
        var data = root["data"] as JsonObject;
        if (data is not null) Refused(data);
        var name = Text(data?["name"]);
        return new ContainerActionResult(string.IsNullOrWhiteSpace(name) ? fallbackName : name, (Text(data?["state"]) ?? "").Trim().ToLowerInvariant());
    }

    private static void Refused(JsonObject o)
    {
        if (o["ok"]?.GetValueKind() != JsonValueKind.False) return;
        var error = Text(o["error"]) ?? "";
        throw new GatewayException(GatewayErrorKind.Http, 422, error, error.Length > 0 ? error : L.T("Sunucudan beklenmeyen yanıt."));
    }

    private static GatewayException BadResponse() =>
        new(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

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

    private static bool? Bool(JsonNode? node) => node?.GetValueKind() switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    // ---- groups and order ----

    /// <summary>Unhealthy or restarting first, then running, then the rest; then by name.</summary>
    public static List<DockerContainer> Sort(IEnumerable<DockerContainer> items) =>
        items.OrderBy(c => c.IsTroubled ? 0 : c.IsRunning ? 1 : 2)
            .ThenBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(c => c.Id, StringComparer.Ordinal)
            .ToList();

    /// <summary>
    /// The shown groups, daemon by daemon in the reply's order: each compose
    /// project (A–Z), then "Diğer konteynerler". When more than one daemon has
    /// containers, each title starts with that daemon's label.
    /// </summary>
    public static List<ContainerGroup> Group(DeviceContainerList list)
    {
        var groups = new List<ContainerGroup>();
        var prefix = list.Daemons.Count(d => d.Containers.Count > 0) > 1;
        foreach (var daemon in list.Daemons)
        {
            if (daemon.Containers.Count == 0) continue;
            string Titled(string title) => prefix ? $"{daemon.Label} · {title}" : title;
            foreach (var project in daemon.Containers.Where(c => c.ComposeProject is not null)
                         .GroupBy(c => c.ComposeProject!, StringComparer.Ordinal)
                         .OrderBy(g => g.Key, StringComparer.OrdinalIgnoreCase))
                groups.Add(new ContainerGroup(Titled(project.Key), daemon.Daemon, Sort(project)));
            var rest = daemon.Containers.Where(c => c.ComposeProject is null).ToList();
            if (rest.Count > 0) groups.Add(new ContainerGroup(Titled(L.T("Diğer konteynerler")), daemon.Daemon, Sort(rest)));
        }
        return groups;
    }

    /// <summary>The actions a row offers (besides Loglar, which everyone has); none for viewers.</summary>
    public static IReadOnlyList<ContainerAction> ActionsFor(DockerContainer c, bool isAdmin)
    {
        if (!isAdmin) return [];
        return c.State switch
        {
            "running" or "restarting" or "paused" => [ContainerAction.Stop, ContainerAction.Restart],
            "removing" => [],
            _ => [ContainerAction.Start],
        };
    }

    /// <summary>Admins (and owners) act on containers; an unknown role is let through and the server decides (403).</summary>
    public static bool IsAdmin(string? role) => FleetMonitor.CanUpdate(role);

    // ---- requests ----

    public static string ActionKey(ContainerAction action) => action switch
    {
        ContainerAction.Stop => "stop",
        ContainerAction.Restart => "restart",
        _ => "start",
    };

    /// <summary>The body of the action request.</summary>
    public static JsonObject ActionBody(string daemon, DockerContainer c, ContainerAction action) => new()
    {
        ["daemon"] = daemon,
        ["container"] = c.Id,
        ["action"] = ActionKey(action),
        ["name"] = c.Name.Length > 256 ? c.Name[..256] : c.Name,
    };

    /// <summary>Kept within 1–2000 lines.</summary>
    public static int ClampTail(int tail) => Math.Clamp(tail, 1, 2000);

    /// <summary>"?daemon=…&amp;container=…&amp;tail=…" for the logs request.</summary>
    public static string LogsQuery(string daemon, string containerId, int tail) =>
        "?daemon=" + Uri.EscapeDataString(daemon)
        + "&container=" + Uri.EscapeDataString(containerId)
        + "&tail=" + ClampTail(tail).ToString(CultureInfo.InvariantCulture);

    // ---- logs ----

    public static List<string> SplitLines(string text)
    {
        var lines = text.Replace("\r\n", "\n").Split('\n').ToList();
        if (lines.Count > 0 && lines[^1].Length == 0) lines.RemoveAt(lines.Count - 1);
        return lines;
    }

    /// <summary>The lines that contain <paramref name="query"/> (case-insensitive); all when it is empty.</summary>
    public static string FilterLog(string text, string? query)
    {
        var q = (query ?? "").Trim();
        var lines = SplitLines(text);
        return string.Join("\n", q.Length == 0 ? lines : lines.Where(l => l.Contains(q, StringComparison.OrdinalIgnoreCase)));
    }

    // ---- texts ----

    /// <summary>"Konteynerler — web-01".</summary>
    public static string Title(string deviceName) => L.F("Konteynerler — {0}", deviceName);

    /// <summary>"Loglar — api".</summary>
    public static string LogsTitle(string containerName) => L.F("Loglar — {0}", containerName);

    /// <summary>"3 çalışıyor · 1 durdu".</summary>
    public static string SummaryText(ContainerSummary s) =>
        L.F("{0} çalışıyor", s.Running) + " · " + L.F("{0} durdu", s.Stopped);

    /// <summary>The parts shown in the warning colour: "1 sağlıksız", "2 yeniden başlıyor" (only those above 0).</summary>
    public static List<string> SummaryWarnings(ContainerSummary s)
    {
        var parts = new List<string>();
        if (s.Unhealthy > 0) parts.Add(L.F("{0} sağlıksız", s.Unhealthy));
        if (s.Restarting > 0) parts.Add(L.F("{0} yeniden başlıyor", s.Restarting));
        return parts;
    }

    /// <summary>"Son okuma: 14:03:12" in local time.</summary>
    public static string ReadAt(DateTimeOffset at) => L.F("Son okuma: {0}", at.ToLocalTime().ToString("T", L.Culture));

    public static string NotInstalled => L.T("Bu cihazda Docker kurulu değil.");
    public static string NoContainers => L.T("Bu cihazda konteyner yok.");
    /// <summary>"…kurulu değil" for the device or the SSH server.</summary>
    public static string NotInstalledFor(bool ssh) => ssh ? L.T("Bu sunucuda Docker kurulu değil.") : NotInstalled;
    public static string NoContainersFor(bool ssh) => ssh ? L.T("Bu sunucuda konteyner yok.") : NoContainers;
    public static string TruncatedNote => L.T("İlk 500 konteyner gösteriliyor.");
    public static string LogsTruncatedNote => L.T("Daha eski satırlar kırpıldı.");

    /// <summary>"Rootless (kullanıcı orhan): permission denied".</summary>
    public static string DaemonError(ContainerDaemon d) => $"{d.Label}: {d.Error}";

    public static string StateText(string state) => state switch
    {
        "running" => L.T("Çalışıyor"),
        "exited" or "dead" => L.T("Durdu"),
        "restarting" => L.T("Yeniden başlıyor"),
        "paused" => L.T("Duraklatıldı"),
        "created" => L.T("Oluşturuldu"),
        "removing" => L.T("Kaldırılıyor"),
        "" => "—",
        _ => state,
    };

    public static ContainerTone StateTone(string state) => state switch
    {
        "running" => ContainerTone.Success,
        "dead" => ContainerTone.Danger,
        "restarting" => ContainerTone.Warning,
        _ => ContainerTone.Neutral,
    };

    /// <summary>The health badge's text; null when the container has no health check.</summary>
    public static string? HealthText(string? health) => health switch
    {
        "healthy" => L.T("Sağlıklı"),
        "unhealthy" => L.T("Sağlıksız"),
        "starting" => L.T("Başlıyor"),
        _ => null,
    };

    public static ContainerTone HealthTone(string? health) => health switch
    {
        "healthy" => ContainerTone.Success,
        "unhealthy" => ContainerTone.Danger,
        "starting" => ContainerTone.Warning,
        _ => ContainerTone.Neutral,
    };

    /// <summary>The row's second line: Docker's status, the ports, "Yeniden başlatma: 3" (each when known).</summary>
    public static string Detail(DockerContainer c)
    {
        var parts = new List<string>();
        if (!string.IsNullOrWhiteSpace(c.Status)) parts.Add(c.Status.Trim());
        if (!string.IsNullOrWhiteSpace(c.Ports)) parts.Add(c.Ports.Trim());
        if (c.RestartCount is > 0) parts.Add(L.F("Yeniden başlatma: {0}", c.RestartCount));
        return string.Join(" · ", parts);
    }

    /// <summary>The button and menu text of an action.</summary>
    public static string ActionLabel(ContainerAction action) => action switch
    {
        ContainerAction.Stop => L.T("Durdur"),
        ContainerAction.Restart => L.T("Yeniden başlat"),
        _ => L.T("Başlat"),
    };

    /// <summary>"Durdur: api?".</summary>
    public static string ConfirmTitle(ContainerAction action, string name) => action switch
    {
        ContainerAction.Stop => L.F("Durdur: {0}?", name),
        ContainerAction.Restart => L.F("Yeniden başlat: {0}?", name),
        _ => L.F("Başlat: {0}?", name),
    };

    public static string ConfirmText(ContainerAction action) => action switch
    {
        ContainerAction.Stop => L.T("Bu konteyner durdurulacak. Bu işlem kayda geçer."),
        ContainerAction.Restart => L.T("Bu konteyner yeniden başlatılacak. Bu işlem kayda geçer."),
        _ => L.T("Bu konteyner başlatılacak. Bu işlem kayda geçer."),
    };

    /// <summary>"api: Çalışıyor" after an action.</summary>
    public static string Done(ContainerActionResult r) => $"{r.Name}: {StateText(r.State)}";

    // ---- errors ----

    /// <summary>
    /// The device refused with its own sentence (Docker missing, not Linux,
    /// a protected container): shown as the screen's empty state, not as a failure.
    /// </summary>
    public static bool IsDeviceRefusal(Exception e) => e is GatewayException { Status: 422 };

    /// <summary>Why the list could not be read, never empty.</summary>
    public static string ListError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Konteynerler okunamadı: "), L.T("Konteynerler okunamadı."));

    /// <summary>Why the logs could not be read, never empty.</summary>
    public static string LogsError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Loglar okunamadı: "), L.T("Loglar okunamadı."));

    /// <summary>Why an action failed, never empty.</summary>
    public static string ActionError(Exception e, bool ssh = false) => Error(e, ssh, L.T("Konteyner işlemi yapılamadı: "), L.T("Konteyner işlemi yapılamadı."));

    private static string Error(Exception e, bool ssh, string prefix, string bare) => e switch
    {
        _ when DeviceSubject.SshErrorText(e, ssh) is { } sshText => sshText,
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Status: 403 } => L.T("Bu işlem için yönetici yetkisi gerekir."),
        GatewayException { Status: 400 } => L.T("Geçersiz istek."),
        GatewayException { Status: 422 } g => ServerText(g),
        GatewayException g => prefix + Detail(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => prefix + e.Message,
        _ => bare,
    };

    /// <summary>A 422's <c>message</c> (else its <c>error</c>, the device's own sentence): shown as sent.</summary>
    private static string ServerText(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.ServerMessage) ? g.ServerMessage
        : !string.IsNullOrWhiteSpace(g.Code) ? g.Code
        : !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : L.T("Konteyner işlemi yapılamadı.");

    private static string Detail(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : g.Status > 0 ? "HTTP " + g.Status.ToString(CultureInfo.InvariantCulture) : g.Code;
}
