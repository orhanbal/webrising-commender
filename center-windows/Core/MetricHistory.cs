using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

/// <summary>
/// One bucket of GET …/metrics (INF-15): its start, the share of samples that
/// were online (0…1) and each series' value (null when the bucket did not have it).
/// </summary>
public sealed record MetricPoint(DateTimeOffset T, double? Online, IReadOnlyDictionary<string, double?> Values)
{
    public double? this[string series] => Values.TryGetValue(series, out var v) ? v : null;
}

/// <summary>The reply of GET /api/devices/{id}/metrics or /api/ssh-targets/{id}/metrics.</summary>
public sealed class MetricHistory
{
    /// <summary>device or ssh.</summary>
    public string TargetKind { get; set; } = "device";
    public string TargetId { get; set; } = "";
    public string TargetName { get; set; } = "";
    public string Range { get; set; } = MetricHistories.DefaultRange;
    public int StepSeconds { get; set; } = 300;
    public DateTimeOffset? From { get; set; }
    public DateTimeOffset? To { get; set; }
    /// <summary>Oldest first; buckets without samples are left out by the server.</summary>
    public List<MetricPoint> Points { get; set; } = [];
    /// <summary>The series this app draws, in chart order, that have at least one value.</summary>
    public List<string> Series { get; set; } = [];
}

/// <summary>One unbroken run of a line: consecutive points closer than 1.5 × step, each with a value.</summary>
public sealed record MetricSegment(IReadOnlyList<(DateTimeOffset T, double V)> Points);

/// <summary>A stretch where the machine was mostly offline (online &lt; 0.5): shaded on every chart.</summary>
public sealed record MetricSpan(DateTimeOffset From, DateTimeOffset To);

/// <summary>
/// "Geçmiş" (INF-15): reading the history reply, the ranges, the line breaks at
/// gaps, the offline stretches, the axes and the texts of the history view.
/// </summary>
public static class MetricHistories
{
    public const string DefaultRange = "24h";

    /// <summary>The ranges of the picker, shortest first.</summary>
    public static readonly string[] Ranges = ["1h", "6h", "24h", "7d", "30d", "90d", "1y"];

    /// <summary>Every series this app knows, in the order the charts stack.</summary>
    public static readonly string[] KnownSeries = ["cpu", "mem", "disk", "load1", "swap", "gpuTemp", "gpuUtil", "gpuMem", "cpuTemp"];

    /// <summary>The series drawn faintly beside another (the bucket's highest value).</summary>
    public static string? MaxSeriesOf(string series) => series switch
    {
        "cpu" => "cpuMax",
        "mem" => "memMax",
        _ => null,
    };

    private static readonly string[] Fields = ["cpu", "cpuMax", "mem", "memMax", "disk", "load1", "swap", "gpuTemp", "gpuUtil", "gpuMem", "cpuTemp"];

    public static bool IsRange(string? range) => range is not null && Array.IndexOf(Ranges, range) >= 0;

    /// <summary>How long a range is.</summary>
    public static TimeSpan Duration(string range) => range switch
    {
        "1h" => TimeSpan.FromHours(1),
        "6h" => TimeSpan.FromHours(6),
        "7d" => TimeSpan.FromDays(7),
        "30d" => TimeSpan.FromDays(30),
        "90d" => TimeSpan.FromDays(90),
        "1y" => TimeSpan.FromDays(365),
        _ => TimeSpan.FromHours(24),
    };

    /// <summary>The bucket size the server uses for a range (when its reply does not say).</summary>
    public static int StepFor(string range) => range switch
    {
        "1h" or "6h" => 60,
        "7d" => 3600,
        "30d" => 6 * 3600,
        "90d" or "1y" => 86400,
        _ => 300,
    };

    /// <summary>Times on the axis as HH:mm up to a day, as dd.MM beyond.</summary>
    public static bool ShowsClock(string range) => Duration(range) <= TimeSpan.FromHours(24);

    /// <summary>"/api/devices/{guid}/metrics?range=24h" or "/api/ssh-targets/ssh-…/metrics?range=…"; null when the id is not one.</summary>
    public static string? Path(DeviceSubject subject, string range) =>
        subject.BasePath is { } b ? b + "/metrics?range=" + (IsRange(range) ? range : DefaultRange) : null;

    /// <summary>The device or SSH server an alert is about (its history can open from the alert); null for an endpoint check's alert.</summary>
    public static DeviceSubject? SubjectOf(AlertItem alert)
    {
        if (alert.IsEndpoint) return null;
        if (alert.DeviceId is { Length: > 0 } device && Guid.TryParse(device, out _)) return DeviceSubject.Device(device, alert.Name);
        if (alert.SshTargetId is { Length: > 0 } ssh && AiPermissions.IsSshTargetId(ssh)) return DeviceSubject.Ssh(ssh, alert.Name);
        return null;
    }

    /// <summary>Percent series share a fixed 0–100 axis; load and temperatures scale to their values.</summary>
    public static bool IsPercent(string series) => series is "cpu" or "mem" or "disk" or "swap" or "gpuUtil" or "gpuMem";

    public static bool IsTemperature(string series) => series is "gpuTemp" or "cpuTemp";

    // ---- reading ----

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>()
        : node is JsonValue n && n.GetValueKind() == JsonValueKind.Number ? n.ToJsonString() : null;

    private static double? Num(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.Number && v.GetValue<double>() is var d && double.IsFinite(d) ? d : null;

    private static DateTimeOffset? Time(JsonNode? node) =>
        Str(node) is { } s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    public static MetricHistory? Parse(string json) => JsonNode.Parse(json) is JsonObject o ? From(o) : null;

    public static MetricHistory From(JsonObject o)
    {
        var range = Str(o["range"]) is { } r && IsRange(r) ? r : DefaultRange;
        var step = Num(o["stepSeconds"]) is { } s && s >= 1 ? (int)s : StepFor(range);
        var history = new MetricHistory
        {
            Range = range,
            StepSeconds = step,
            From = Time(o["from"]),
            To = Time(o["to"]),
        };
        if (o["target"] is JsonObject t)
        {
            history.TargetKind = Str(t["kind"]) ?? "device";
            history.TargetId = Str(t["id"]) ?? "";
            history.TargetName = Str(t["name"]) ?? "";
        }
        var points = new List<MetricPoint>();
        if (o["points"] is JsonArray array)
            foreach (var node in array)
            {
                if (node is not JsonObject p || Time(p["t"]) is not { } at) continue;
                var values = new Dictionary<string, double?>();
                foreach (var field in Fields) values[field] = Num(p[field]);
                points.Add(new MetricPoint(at, Num(p["online"]), values));
            }
        history.Points = points.OrderBy(p => p.T).ToList();
        // Only series this app draws, in chart order, and only those with a value (also when the server's list is missing).
        var listed = o["series"] is JsonArray names ? names.Select(Str).OfType<string>().ToHashSet() : null;
        history.Series = KnownSeries
            .Where(name => (listed is null || listed.Contains(name)) && history.Points.Any(p => p[name] is not null))
            .ToList();
        return history;
    }

    // ---- drawing ----

    /// <summary>Two points further apart than this are not joined: the line breaks.</summary>
    public static TimeSpan GapLimit(int stepSeconds) => TimeSpan.FromSeconds(1.5 * Math.Max(1, stepSeconds));

    /// <summary>
    /// The runs of <paramref name="series"/> to draw as lines: a bucket without
    /// the value, or a distance over 1.5 × step to the previous one, starts a new run.
    /// </summary>
    public static List<MetricSegment> Segments(MetricHistory history, string series)
    {
        var limit = GapLimit(history.StepSeconds);
        var segments = new List<MetricSegment>();
        var run = new List<(DateTimeOffset, double)>();
        DateTimeOffset? previous = null;
        foreach (var p in history.Points)
        {
            var v = p[series];
            if (v is null || (previous is { } prev && p.T - prev > limit))
            {
                if (run.Count > 0) segments.Add(new MetricSegment(run));
                run = [];
            }
            if (v is { } value) run.Add((p.T, value));
            previous = p.T;
        }
        if (run.Count > 0) segments.Add(new MetricSegment(run));
        return segments;
    }

    /// <summary>
    /// The stretches where most samples were offline: each such bucket covers
    /// its step (or up to the next bucket when that comes sooner); touching ones merge.
    /// </summary>
    public static List<MetricSpan> OfflineSpans(MetricHistory history)
    {
        var step = TimeSpan.FromSeconds(Math.Max(1, history.StepSeconds));
        var spans = new List<MetricSpan>();
        for (var i = 0; i < history.Points.Count; i++)
        {
            var p = history.Points[i];
            if (p.Online is not { } online || online >= 0.5) continue;
            var end = p.T + step;
            if (i + 1 < history.Points.Count && history.Points[i + 1].T < end) end = history.Points[i + 1].T;
            if (spans.Count > 0 && spans[^1].To >= p.T) spans[^1] = spans[^1] with { To = end };
            else spans.Add(new MetricSpan(p.T, end));
        }
        return spans;
    }

    /// <summary>The time span the charts show: the reply's from/to, else the points', else the range up to now.</summary>
    public static (DateTimeOffset From, DateTimeOffset To) Window(MetricHistory history, DateTimeOffset now)
    {
        var to = history.To ?? (history.Points.Count > 0 ? history.Points[^1].T.AddSeconds(history.StepSeconds) : now);
        var from = history.From ?? (history.Points.Count > 0 ? history.Points[0].T : to - Duration(history.Range));
        if (to <= from) to = from.AddSeconds(Math.Max(60, history.StepSeconds));
        return (from, to);
    }

    /// <summary>The vertical axis: 0–100 for percentages; otherwise a rounded span around the values.</summary>
    public static (double Min, double Max) Axis(MetricHistory history, string series)
    {
        if (IsPercent(series)) return (0, 100);
        var values = history.Points.Select(p => p[series]).OfType<double>()
            .Concat(MaxSeriesOf(series) is { } m ? history.Points.Select(p => p[m]).OfType<double>() : []).ToList();
        if (values.Count == 0) return (0, 1);
        var lo = values.Min();
        var hi = values.Max();
        if (IsTemperature(series))
        {
            var min = Math.Max(0, Math.Floor((lo - 5) / 10) * 10);
            var max = Math.Ceiling((hi + 5) / 10) * 10;
            return (min, Math.Max(max, min + 10));
        }
        // Load: from 0 to a little above the highest, at least 1.
        return (0, Math.Max(1, Math.Ceiling(hi * 1.2 * 10) / 10));
    }

    /// <summary>The point nearest to <paramref name="at"/> (hover / touch); null when there are none.</summary>
    public static MetricPoint? Nearest(MetricHistory history, DateTimeOffset at)
    {
        var points = history.Points;
        if (points.Count == 0) return null;
        int lo = 0, hi = points.Count - 1;
        while (lo < hi)
        {
            var mid = (lo + hi) / 2;
            if (points[mid].T < at) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0 && (at - points[lo - 1].T).Duration() <= (points[lo].T - at).Duration()) lo--;
        return points[lo];
    }

    /// <summary>About <paramref name="count"/> evenly spaced times for the horizontal axis labels.</summary>
    public static List<DateTimeOffset> Ticks(DateTimeOffset from, DateTimeOffset to, int count = 5)
    {
        count = Math.Max(2, count);
        var span = (to - from).Ticks;
        return Enumerable.Range(0, count).Select(i => from.AddTicks(span * i / (count - 1))).ToList();
    }

    // ---- texts ----

    public static string Title(string name) => L.F("Geçmiş: {0}", name);

    public static string MenuText => L.T("Geçmiş");

    public static string ButtonTip => L.T("Ölçümlerin geçmişi: son bir saatten bir yıla kadar.");

    public static string RangeText(string range) => range switch
    {
        "1h" => L.T("1 sa"),
        "6h" => L.T("6 sa"),
        "24h" => L.T("24 sa"),
        "7d" => L.T("7 gün"),
        "30d" => L.T("30 gün"),
        "90d" => L.T("90 gün"),
        "1y" => L.T("1 yıl"),
        _ => range,
    };

    public static string SeriesTitle(string series) => series switch
    {
        "cpu" => L.T("İşlemci %"),
        "mem" => L.T("Bellek %"),
        "disk" => L.T("Disk %"),
        "load1" => L.T("Yük (1 dk)"),
        "swap" => L.T("Swap %"),
        "gpuTemp" => L.T("GPU sıcaklığı °C"),
        "gpuUtil" => L.T("GPU kullanımı %"),
        "gpuMem" => L.T("GPU belleği %"),
        "cpuTemp" => L.T("İşlemci sıcaklığı °C"),
        _ => series,
    };

    public static string Empty => L.T("Bu aralıkta ölçüm yok.");

    public static string Unsupported => L.T("Bu sunucu ölçüm geçmişini henüz desteklemiyor.");

    public static string LoadFailed => L.T("Geçmiş şu an okunamadı.");

    public static string OfflineLegend => L.T("Gölgeli: çevrimdışı");

    public static string MaxLegend => L.T("Soluk çizgi: en yüksek");

    /// <summary>A value as the chart reads it: "%42", "1.25", "72 °C"; "–" when the bucket did not have it.</summary>
    public static string ValueText(string series, double? value, CultureInfo? culture = null)
    {
        if (value is not { } v || !double.IsFinite(v)) return "–";
        if (IsTemperature(series)) return FleetText.Temperature(v);
        if (IsPercent(series)) return L.F("%{0}", v.ToString("0.#", culture ?? L.Culture));
        return v.ToString("0.##", culture ?? L.Culture);
    }

    /// <summary>An axis label in the viewer's time: "14:30" up to a day, "12.12" beyond.</summary>
    public static string AxisText(DateTimeOffset at, string range, TimeZoneInfo? zone = null)
    {
        var local = TimeZoneInfo.ConvertTime(at, zone ?? TimeZoneInfo.Local);
        return local.ToString(ShowsClock(range) ? "HH:mm" : "dd.MM", CultureInfo.InvariantCulture);
    }

    /// <summary>The time of a hovered point: "14:30" up to a day, "12.12 14:00" for hourly buckets, "12.12.2026" for days.</summary>
    public static string PointTime(DateTimeOffset at, string range, int stepSeconds, TimeZoneInfo? zone = null)
    {
        var local = TimeZoneInfo.ConvertTime(at, zone ?? TimeZoneInfo.Local);
        var format = ShowsClock(range) ? "HH:mm" : stepSeconds >= 86400 ? "dd.MM.yyyy" : "dd.MM HH:mm";
        return local.ToString(format, CultureInfo.InvariantCulture);
    }

    /// <summary>"14:30 · %42 (en yüksek %60)" or "· çevrimdışı" when most samples were offline.</summary>
    public static string PointText(MetricHistory history, MetricPoint point, string series, TimeZoneInfo? zone = null)
    {
        var text = PointTime(point.T, history.Range, history.StepSeconds, zone) + " · " + ValueText(series, point[series]);
        if (MaxSeriesOf(series) is { } m && point[m] is { } max) text += " " + L.F("(en yüksek {0})", ValueText(series, max));
        if (point.Online is { } online && online < 0.5) text += " · " + L.T("çevrimdışı");
        return text;
    }

    /// <summary>The newest value of a series, for the chart's header.</summary>
    public static double? Latest(MetricHistory history, string series)
    {
        for (var i = history.Points.Count - 1; i >= 0; i--)
            if (history.Points[i][series] is { } v) return v;
        return null;
    }
}
