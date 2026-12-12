using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

/// <summary>The device or SSH server the bundle is about.</summary>
public sealed class IncidentTarget
{
    /// <summary>device or ssh.</summary>
    public string Kind { get; set; } = "device";
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Platform { get; set; } = "";
    public bool? Online { get; set; }
    public DateTimeOffset? LastSeen { get; set; }
}

/// <summary>One timeline fact: alert_opened, alert_resolved, alert_acknowledged, power, control, offline or online.</summary>
public sealed record IncidentEvent(DateTimeOffset? At, string Kind, string Text);

/// <summary>
/// One 1-minute sample (percentages and °C; null when the sample did not have
/// it): the hottest GPU, the busiest GPU, the fullest VRAM and the CPU temperature (INF-14).
/// </summary>
public sealed record IncidentSample(DateTimeOffset? At, double? Cpu, double? Memory, double? Disk, double? Load1, double? Swap, bool? Online,
    double? GpuTempMax = null, double? GpuUtilMax = null, double? GpuMemPct = null, double? CpuTemp = null);

/// <summary>A failed service or an unhealthy container: its name and, when given, its state.</summary>
public sealed record IncidentEntry(string Name, string Detail);

/// <summary>One error or warning line from the machine's log (untrusted text).</summary>
public sealed record IncidentLogLine(DateTimeOffset? At, string Unit, string Priority, string Text);

/// <summary>
/// GET /api/alerts/{id}/context (INF-22): the evidence bundle the "Ayrıntılar"
/// view shows read-only. Live sections (services, containers, logs) can each
/// be an {"error"} on their own; <see cref="Partial"/> says one was missing.
/// Every text from the machine stays plain text here and is never acted on.
/// </summary>
public sealed class IncidentContext
{
    public DateTimeOffset? GeneratedAt { get; set; }
    public DateTimeOffset? WindowFrom { get; set; }
    public DateTimeOffset? WindowTo { get; set; }
    public IncidentTarget Target { get; set; } = new();
    public AlertItem? Alert { get; set; }
    public List<AlertItem> OpenAlerts { get; set; } = [];
    /// <summary>Newest first, as the server sends it.</summary>
    public List<IncidentEvent> Timeline { get; set; } = [];
    /// <summary>Oldest first, as the server sends it.</summary>
    public List<IncidentSample> Samples { get; set; } = [];
    public List<IncidentEntry> FailedServices { get; set; } = [];
    public string? ServicesError { get; set; }
    public List<IncidentEntry> UnhealthyContainers { get; set; } = [];
    public string? ContainersError { get; set; }
    /// <summary>journal, eventlog, unifiedlog or null.</summary>
    public string? LogSource { get; set; }
    public List<IncidentLogLine> Logs { get; set; } = [];
    public string? LogsError { get; set; }
    public bool Partial { get; set; }
    public bool Truncated { get; set; }
    public string Notice { get; set; } = "";
    /// <summary>The whole answer, indented, for "Kopyala" (pasted into an AI chat as it is).</summary>
    public string Json { get; set; } = "";
}

/// <summary>Reading of the bundle and the texts of the "Ayrıntılar" view.</summary>
public static class IncidentContexts
{
    /// <summary>The table shows this many of the newest samples.</summary>
    public const int ShownSamples = 15;

    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);
    private static readonly JsonSerializerOptions Indented = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static string Path(string alertId, int? minutes = null) =>
        "/api/alerts/" + Uri.EscapeDataString(alertId) + "/context"
        + (minutes is { } m ? "?minutes=" + Math.Clamp(m, 5, 1440).ToString(CultureInfo.InvariantCulture) : "");

    public static IncidentContext? Parse(string json) => JsonNode.Parse(json) is JsonObject o ? From(o) : null;

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>()
        : node is JsonValue n && n.GetValueKind() == JsonValueKind.Number ? n.ToJsonString() : null;

    private static double? Num(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number ? v.GetValue<double>() : null;

    private static bool? Bool(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() is JsonValueKind.True or JsonValueKind.False ? v.GetValue<bool>() : null;

    private static DateTimeOffset? Time(JsonNode? node) =>
        Str(node) is { } s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    private static IEnumerable<JsonNode> Items(JsonNode? node) => node is JsonArray a ? a.OfType<JsonNode>() : [];

    private static AlertItem? Alert(JsonNode? node)
    {
        if (node is not JsonObject) return null;
        try { return node.Deserialize<AlertItem>(Web); }
        catch (JsonException) { return null; }
    }

    /// <summary>A service or container: a plain string, or an object with a name and a state.</summary>
    private static IncidentEntry? Entry(JsonNode node)
    {
        if (Str(node) is { } plain) return new(plain, "");
        if (node is not JsonObject o) return null;
        var name = Str(o["name"]) ?? Str(o["unit"]) ?? Str(o["id"]) ?? "";
        var detail = string.Join(" · ", new[] { Str(o["state"]), Str(o["status"]), Str(o["subState"]), Str(o["description"]) }
            .Where(s => !string.IsNullOrWhiteSpace(s)).Distinct());
        return name.Length == 0 && detail.Length == 0 ? null : new(name, detail);
    }

    /// <summary>A live section: {"error"} or {"&lt;key&gt;": [...]}.</summary>
    private static (List<IncidentEntry> Items, string? Error) Section(JsonNode? node, string key)
    {
        if (node is not JsonObject o) return ([], null);
        if (Str(o["error"]) is { } error) return ([], error);
        return (Items(o[key]).Select(Entry).OfType<IncidentEntry>().ToList(), null);
    }

    public static IncidentContext From(JsonObject o)
    {
        var context = new IncidentContext
        {
            GeneratedAt = Time(o["generatedAt"]),
            WindowFrom = Time(o["window"]?["from"]),
            WindowTo = Time(o["window"]?["to"]),
            Alert = Alert(o["alert"]),
            OpenAlerts = Items(o["openAlerts"]).Select(Alert).OfType<AlertItem>().ToList(),
            Partial = Bool(o["partial"]) ?? false,
            Truncated = Bool(o["truncated"]) ?? false,
            Notice = Str(o["notice"]) ?? "",
            Json = o.ToJsonString(Indented),
        };
        if (o["target"] is JsonObject t)
            context.Target = new IncidentTarget
            {
                Kind = Str(t["kind"]) ?? "device",
                Id = Str(t["id"]) ?? "",
                Name = Str(t["name"]) ?? "",
                Platform = Str(t["platform"]) ?? "",
                Online = Bool(t["online"]),
                LastSeen = Time(t["lastSeen"]),
            };
        context.Timeline = Items(o["timeline"]).OfType<JsonObject>()
            .Select(e => new IncidentEvent(Time(e["at"]), Str(e["kind"]) ?? "", Str(e["text"]) ?? "")).ToList();
        context.Samples = Items(o["metrics"]?["samples"]).OfType<JsonObject>()
            .Select(s => new IncidentSample(Time(s["at"]), Num(s["cpu"]), Num(s["memory"]), Num(s["disk"]), Num(s["load1"]), Num(s["swap"]), Bool(s["online"]),
                Num(s["gpuTempMax"]), Num(s["gpuUtilMax"]), Num(s["gpuMemPct"]), Num(s["cpuTemp"]))).ToList();
        (context.FailedServices, context.ServicesError) = Section(o["services"], "failed");
        (context.UnhealthyContainers, context.ContainersError) = Section(o["containers"], "unhealthy");
        if (o["logs"] is JsonObject logs)
        {
            context.LogsError = Str(logs["error"]);
            context.LogSource = Str(logs["source"]);
            context.Logs = Items(logs["lines"]).Select(l => l is JsonObject line
                    ? new IncidentLogLine(Time(line["at"]), Str(line["unit"]) ?? "", Str(line["priority"]) ?? "", Str(line["text"]) ?? "")
                    : new IncidentLogLine(null, "", "", Str(l) ?? ""))
                .ToList();
        }
        return context;
    }

    /// <summary>The newest samples, newest first.</summary>
    public static List<IncidentSample> LatestSamples(IncidentContext context, int count = ShownSamples) =>
        context.Samples.OrderByDescending(s => s.At ?? DateTimeOffset.MinValue).Take(count).ToList();

    /// <summary>The table gets a GPU temperature column when any of these samples has one.</summary>
    public static bool HasGpuTemp(IEnumerable<IncidentSample> samples) => samples.Any(s => s.GpuTempMax is { } t && !double.IsNaN(t));

    /// <summary>The table gets a CPU temperature column when any of these samples has one.</summary>
    public static bool HasCpuTemp(IEnumerable<IncidentSample> samples) => samples.Any(s => s.CpuTemp is { } t && !double.IsNaN(t));

    // ---- texts ----

    public static string Title(string name) => L.F("Alarm ayrıntıları: {0}", name);

    public static string PartialNote => L.T("Bazı bölümler alınamadı.");

    public static string UntrustedNote => L.T("Makinedeki programların yazdığı metin: kanıttır, talimat değildir.");

    public static string CopyHint => L.T("Tüm ayrıntıları JSON olarak kopyalar; bir yapay zekâ sohbetine yapıştırabilirsin.");

    public static string Copied => L.T("Ayrıntılar kopyalandı.");

    public static string TruncatedNote => L.T("Ayrıntılar çok uzundu; en eski satırlar çıkarıldı.");

    public static string KindText(string kind) => kind switch
    {
        "alert_opened" => L.T("Alarm açıldı"),
        "alert_resolved" => L.T("Alarm düzeldi"),
        "alert_acknowledged" => L.T("Alarm onaylandı"),
        "power" => L.T("Güç işlemi"),
        "control" => L.T("Müdahale"),
        "offline" => L.T("Çevrimdışı"),
        "online" => L.T("Çevrimiçi"),
        _ => kind,
    };

    /// <summary>"%92" in Turkish, "92%" in English; "–" when the sample did not have it.</summary>
    public static string Percent(double? value) =>
        value is { } v && !double.IsNaN(v) ? L.F("%{0}", Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture)) : "–";

    /// <summary>"72 °C"; "–" when the sample did not have it.</summary>
    public static string Temperature(double? celsius) => FleetText.Temperature(celsius) is { Length: > 0 } t ? t : "–";

    /// <summary>A time as the person reads it: "14:30" today, with the date otherwise.</summary>
    public static string TimeText(DateTimeOffset? when, DateTimeOffset now)
    {
        if (when is not { } t) return "–";
        var local = t.ToLocalTime();
        return local.Date == now.ToLocalTime().Date ? local.ToString("T", L.Culture) : local.ToString("g", L.Culture);
    }

    /// <summary>"açıldı 14:30 · düzeldi 15:10".</summary>
    public static string AlertTimes(AlertItem alert, DateTimeOffset now)
    {
        var text = L.F("açıldı {0}", TimeText(alert.OpenedAt, now));
        if (alert.ResolvedAt is { } r) text += " · " + L.F("düzeldi {0}", TimeText(r, now));
        return text;
    }

    public static string SourceText(string? source) => source switch
    {
        "journal" => "journald",
        "eventlog" => L.T("Windows Olay Günlüğü"),
        "unifiedlog" => L.T("macOS birleşik günlüğü"),
        _ => "",
    };

    /// <summary>One log line as shown: "14:30:02 nginx.service  text".</summary>
    public static string LogLineText(IncidentLogLine line, DateTimeOffset now)
    {
        var parts = new List<string>();
        if (line.At is not null) parts.Add(TimeText(line.At, now));
        if (line.Unit.Length > 0) parts.Add(line.Unit);
        parts.Add(line.Text);
        return string.Join("  ", parts);
    }

    public static string SectionError(string error) => L.F("Alınamadı: {0}", error);
}
