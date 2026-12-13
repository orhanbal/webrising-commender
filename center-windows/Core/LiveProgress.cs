using System.Globalization;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>
/// A device's update as the gateway tracks it (<c>update</c> in GET
/// /api/devices and /api/fleet/health); null on the device when there is
/// nothing to show.
/// </summary>
public sealed class DeviceUpdate
{
    /// <summary>waiting_app, starting, downloading, installing, restarting, done or failed.</summary>
    [JsonPropertyName("stage")] public string Stage { get; set; } = "";
    /// <summary>0–100 over the whole update; null: not known (an animated bar).</summary>
    [JsonPropertyName("percent")] public double? Percent { get; set; }
    /// <summary>For failed: "app_not_responding", "timeout" or a short text.</summary>
    [JsonPropertyName("message")] public string? Message { get; set; }
    [JsonPropertyName("startedAt")] public string? StartedAt { get; set; }
    [JsonPropertyName("updatedAt")] public string? UpdatedAt { get; set; }
    [JsonPropertyName("fromVersion")] public string? FromVersion { get; set; }
    [JsonPropertyName("toVersion")] public string? ToVersion { get; set; }
}

/// <summary>The colour of an update's bar: accent while it runs, success when done, danger when failed.</summary>
public enum UpdateTone { Running, Done, Failed }

/// <summary>
/// The one update button of a device (İzleme cards and device lists):
/// <see cref="Update"/> "Güncelleme var" (clickable), <see cref="Retry"/>
/// "Tekrar dene" after a failure whose availability is unknown,
/// <see cref="AvailableLocked"/> "Güncelleme var" but disabled (the role may
/// not update), <see cref="UpToDate"/> a muted, disabled "Güncel",
/// <see cref="StoreUpToDate"/> the same for a Microsoft Store copy ("Store'da
/// güncel": the Store reports no update), and <see cref="Hidden"/> nothing
/// (unknown, or an update is running: its bar shows).
/// </summary>
public enum UpdateButton { Hidden, Update, Retry, UpToDate, AvailableLocked, StoreUpToDate }

/// <summary>The progress bar and status line under each machine (İzleme cards and device lists).</summary>
public static class UpdateProgress
{
    public const string WaitingApp = "waiting_app", Starting = "starting", Downloading = "downloading",
        Installing = "installing", Restarting = "restarting", Done = "done", Failed = "failed";

    /// <summary>Still running: not done and not failed.</summary>
    public static bool IsRunning(DeviceUpdate? update) =>
        update is { Stage.Length: > 0 } u && u.Stage is not (Done or Failed);

    public static UpdateTone Tone(DeviceUpdate update) => update.Stage switch
    {
        Done => UpdateTone.Done,
        Failed => UpdateTone.Failed,
        _ => UpdateTone.Running,
    };

    /// <summary>The bar shows only while the update runs; done and failed are a coloured line of text.</summary>
    public static bool ShowBar(DeviceUpdate? update) => IsRunning(update);

    /// <summary>The bar animates (no number) while running without a percent.</summary>
    public static bool Indeterminate(DeviceUpdate update) => IsRunning(update) && update.Percent is null;

    /// <summary>The bar's value: the percent, full when done, empty otherwise.</summary>
    public static double BarValue(DeviceUpdate update) =>
        update.Stage == Done ? 100 : update.Percent is { } p && !double.IsNaN(p) ? Math.Clamp(p, 0, 100) : 0;

    /// <summary>How many devices are updating right now ("2 cihaz güncelleniyor").</summary>
    public static int CountRunning(IEnumerable<DeviceUpdate?> updates) => updates.Count(IsRunning);

    public static bool AnyRunning(IEnumerable<Device> devices) => devices.Any(d => d.RevokedAt is null && IsRunning(d.Update));

    /// <summary>The fresher of two reports of the same device's update (İzleme reads it from two calls).</summary>
    public static DeviceUpdate? Latest(DeviceUpdate? a, DeviceUpdate? b)
    {
        if (a is null) return b;
        if (b is null) return a;
        return Time(b.UpdatedAt) > Time(a.UpdatedAt) ? b : a;
    }

    private static DateTimeOffset Time(string? iso) =>
        DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : DateTimeOffset.MinValue;

    private static string Number(double? percent) =>
        percent is { } p && !double.IsNaN(p) ? Math.Round(Math.Clamp(p, 0, 100), MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) : "";

    /// <summary>The status line of an update, in the app's language.</summary>
    public static string Status(DeviceUpdate update)
    {
        var p = Number(update.Percent);
        return update.Stage switch
        {
            WaitingApp => L.T("Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…"),
            Starting => L.T("Güncelleme başlatılıyor…"),
            Downloading => p.Length > 0 ? L.F("Yeni sürüm indiriliyor… %{0}", p) : L.T("Yeni sürüm indiriliyor…"),
            Installing => p.Length > 0 ? L.F("Kuruluyor… %{0}", p) : L.T("Kuruluyor…"),
            Restarting => L.T("Yeniden başlatılıyor…"),
            Done => update switch
            {
                { FromVersion.Length: > 0, ToVersion.Length: > 0 } => L.F("Güncellendi: {0} → {1}", update.FromVersion!, update.ToVersion!),
                { ToVersion.Length: > 0 } => L.F("Güncellendi: {0}", update.ToVersion!),
                _ => L.T("Güncellendi"),
            },
            Failed => update.Message switch
            {
                "app_not_responding" => L.T("Bu bilgisayardaki uygulama yanıt vermedi. Uygulama kapalı ya da eski bir sürüm; o bilgisayarda WECOMMANDER'ı bir kez açıp güncelleyin."),
                "timeout" => L.T("Güncelleme 15 dakikada bitmedi."),
                { Length: > 0 } m => L.F("Güncelleme başarısız: {0}", m),
                _ => L.T("Güncelleme başarısız."),
            },
            _ => L.T("Güncelleme sürüyor…"),
        };
    }

    /// <summary>"45 sn", "1 dk 20 sn", "1 sa 5 dk".</summary>
    public static string Elapsed(TimeSpan time)
    {
        if (time < TimeSpan.Zero) time = TimeSpan.Zero;
        var t = TimeSpan.FromSeconds(Math.Floor(time.TotalSeconds));
        if (t.TotalHours >= 1) return L.F("{0} sa {1} dk", (int)t.TotalHours, t.Minutes);
        if (t.TotalMinutes >= 1) return L.F("{0} dk {1} sn", (int)t.TotalMinutes, t.Seconds);
        return L.F("{0} sn", t.Seconds);
    }

    /// <summary>How long it ran: until now while running, until the last report once finished. Empty without a start time.</summary>
    public static string ElapsedText(DeviceUpdate update, DateTimeOffset now)
    {
        var start = Time(update.StartedAt);
        if (start == DateTimeOffset.MinValue) return "";
        var end = IsRunning(update) ? now : Time(update.UpdatedAt) is var u && u != DateTimeOffset.MinValue ? u : now;
        return Elapsed(end - start);
    }

    /// <summary>The whole line under the bar: "Kuruluyor… %70 · 1 dk 20 sn"; just the result once finished ("Güncellendi: a → b").</summary>
    public static string Line(DeviceUpdate update, DateTimeOffset now)
    {
        if (!IsRunning(update)) return Status(update);
        var elapsed = ElapsedText(update, now);
        var status = Status(update);
        return elapsed.Length == 0 ? status : status + " · " + elapsed;
    }

    /// <summary>
    /// The one button, from the server's <c>update_available</c> (never a local
    /// build comparison): hidden while an update runs or was just requested,
    /// "Güncelleme var" when one is there, a muted "Güncel" when there is
    /// none, nothing when unknown. "Tekrar dene" after a failure only when
    /// availability is unknown.
    /// </summary>
    public static UpdateButton Button(Device? device, DeviceUpdate? update, bool canUpdate)
    {
        if (device is null || IsRunning(update)) return UpdateButton.Hidden;
        // Requested, the server has no progress yet: "Güncelleme bekleniyor…" shows instead.
        if (update is null && !string.IsNullOrEmpty(device.UpdateRequestedAt)) return UpdateButton.Hidden;
        return device.UpdateAvailable switch
        {
            true => canUpdate ? UpdateButton.Update : UpdateButton.AvailableLocked,
            false => device.AppStore ? UpdateButton.StoreUpToDate : UpdateButton.UpToDate,
            null when canUpdate && update?.Stage == Failed => UpdateButton.Retry,
            null => UpdateButton.Hidden,
        };
    }

    /// <summary>The button can be pressed (the other states are shown disabled or not at all).</summary>
    public static bool Clickable(UpdateButton button) => button is UpdateButton.Update or UpdateButton.Retry;

    /// <summary>"Güncelleme var", "Tekrar dene", "Güncel", "Store'da güncel"; empty when hidden.</summary>
    public static string ButtonText(UpdateButton button) => button switch
    {
        UpdateButton.Update or UpdateButton.AvailableLocked => L.T("Güncelleme var"),
        UpdateButton.Retry => L.T("Tekrar dene"),
        UpdateButton.UpToDate => L.T("Güncel"),
        UpdateButton.StoreUpToDate => L.T("Store'da güncel"),
        _ => "",
    };
}

/// <summary>
/// This app's own update reports (POST /api/devices/{id}/update-progress):
/// a new stage always goes out; a new percent of the same stage at most every
/// 2 s, except 0 and 100 which always go out (once).
/// </summary>
public sealed class UpdateProgressThrottle(TimeSpan? every = null)
{
    public static readonly TimeSpan DefaultEvery = TimeSpan.FromSeconds(2);
    private readonly TimeSpan _every = every ?? DefaultEvery;
    private string? _stage;
    private int? _percent;
    private DateTime _at = DateTime.MinValue;

    public void Reset()
    {
        _stage = null;
        _percent = null;
        _at = DateTime.MinValue;
    }

    /// <summary>True when this report should be sent now (and it is then counted as sent).</summary>
    public bool ShouldSend(string stage, int? percent, DateTime now)
    {
        var send = stage != _stage
            || (percent != _percent && (percent is 0 or 100 || now - _at >= _every));
        if (!send) return false;
        _stage = stage;
        _percent = percent;
        _at = now;
        return true;
    }

    /// <summary>The percent sent for a fraction of the work: whole numbers, 0–100.</summary>
    public static int? Percent(double? value) =>
        value is { } v && !double.IsNaN(v) ? (int)Math.Round(Math.Clamp(v, 0, 100), MidpointRounding.AwayFromZero) : null;
}

// ---- Canlı Akış ----

/// <summary>One line of GET /api/live/activity: a tool call starting, how it ended, or an event (an update step).</summary>
public sealed class LiveLine
{
    [JsonPropertyName("seq")] public long Seq { get; set; }
    [JsonPropertyName("at")] public string? At { get; set; }
    /// <summary>"start", "done" or "event" (tool "agent_update": outcome is the stage, "success" or "error"; summary is a ready sentence). Others render as plain lines.</summary>
    [JsonPropertyName("kind")] public string? Kind { get; set; } = "";
    [JsonPropertyName("callId")] public string? CallId { get; set; }
    [JsonPropertyName("deviceId")] public string? DeviceId { get; set; }
    [JsonPropertyName("tool")] public string? Tool { get; set; } = "";
    /// <summary>null, success, error, denied, approval_pending, …</summary>
    [JsonPropertyName("outcome")] public string? Outcome { get; set; }
    [JsonPropertyName("risk")] public string? Risk { get; set; }
    [JsonPropertyName("summary")] public string? Summary { get; set; }
    [JsonPropertyName("durationMs")] public double? DurationMs { get; set; }
    [JsonPropertyName("actor")] public string? Actor { get; set; }
    [JsonPropertyName("via")] public string? Via { get; set; }
}

public sealed class LiveReply
{
    [JsonPropertyName("items")] public List<LiveLine> Items { get; set; } = [];
    [JsonPropertyName("last")] public long Last { get; set; }
    /// <summary>Changes when the gateway restarted: its numbering starts again.</summary>
    [JsonPropertyName("bootId")] public string? BootId { get; set; }
}

/// <summary>
/// Where the long poll continues: after the newest line received. A new
/// <c>bootId</c> means the gateway restarted: the view is cleared and reading
/// starts again from 0 (the lines of that reply are dropped and read again).
/// </summary>
public sealed class LiveCursor
{
    public long After { get; private set; }
    public string? BootId { get; private set; }

    /// <summary>Reset: clear the view and ask again from 0. Otherwise the new lines, oldest first.</summary>
    public (bool Reset, IReadOnlyList<LiveLine> Lines) Accept(LiveReply reply)
    {
        if (BootId is not null && !string.IsNullOrEmpty(reply.BootId) && reply.BootId != BootId)
        {
            BootId = reply.BootId;
            After = 0;
            return (true, []);
        }
        if (!string.IsNullOrEmpty(reply.BootId)) BootId = reply.BootId;
        var lines = reply.Items.Where(l => l.Seq > After).OrderBy(l => l.Seq).ToList();
        if (lines.Count > 0) After = lines[^1].Seq;
        return (false, lines);
    }
}

/// <summary>The last 1000 lines kept in memory (never written to disk).</summary>
public sealed class LiveBuffer(int capacity = LiveBuffer.Capacity)
{
    public const int Capacity = 1000;
    private readonly List<LiveLine> _lines = [];

    public IReadOnlyList<LiveLine> Lines => _lines;

    /// <summary>Adds lines; returns how many old lines were dropped from the top.</summary>
    public int Add(IEnumerable<LiveLine> lines)
    {
        _lines.AddRange(lines);
        var drop = Math.Max(0, _lines.Count - capacity);
        if (drop > 0) _lines.RemoveRange(0, drop);
        return drop;
    }

    public void Clear() => _lines.Clear();
}

/// <summary>The colour of a line's mark: ▶ accent, ✓ success, ✗ danger, ⏸ warning, • muted; ⤓ an update step (accent while it runs).</summary>
public enum LiveTone { Start, Success, Danger, Warning, Muted, Event }

/// <summary>One formatted line: "14:02:11  venture         ▶ fs_read  C:\x.txt".</summary>
public sealed record LiveRow(string Time, string Device, string Mark, string Tool, string Detail, LiveTone Tone)
{
    public string Text => $"{Time}  {Device}  {Mark} {Tool}" + (Detail.Length > 0 ? "  " + Detail : "");
}

/// <summary>Formatting and filtering of the Canlı Akış lines.</summary>
public static class LiveFormat
{
    public const int DeviceWidth = 16;
    /// <summary>The long poll waits up to ~25 s on the server; the HTTP call must outlast it.</summary>
    public static readonly TimeSpan HttpTimeout = TimeSpan.FromSeconds(40);
    public static readonly TimeSpan RetryAfter = TimeSpan.FromSeconds(3);

    /// <summary>The device's name, else the first 8 characters of its id, else "—"; padded to one width.</summary>
    public static string Device(string? deviceId, IReadOnlyDictionary<string, string> names)
    {
        string name;
        if (string.IsNullOrEmpty(deviceId)) name = "—";
        else if (names.TryGetValue(deviceId, out var n) && !string.IsNullOrWhiteSpace(n)) name = n.Trim();
        else name = deviceId.Length > 8 ? deviceId[..8] : deviceId;
        if (name.Length > DeviceWidth) name = name[..(DeviceWidth - 1)] + "…";
        return name.PadRight(DeviceWidth);
    }

    /// <summary>"HH:MM:SS" in the given zone (the computer's own by default).</summary>
    public static string Time(string? at, TimeZoneInfo? zone = null)
    {
        if (!DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t)) return "--:--:--";
        return TimeZoneInfo.ConvertTime(t, zone ?? TimeZoneInfo.Local).ToString("HH:mm:ss", CultureInfo.InvariantCulture);
    }

    /// <summary>"120 ms", "2.4 s".</summary>
    public static string Duration(double? ms)
    {
        if (ms is not { } v || double.IsNaN(v) || v < 0) return "";
        return v < 1000
            ? Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) + " ms"
            : (v / 1000).ToString("0.0", CultureInfo.InvariantCulture) + " s";
    }

    /// <summary>A failed call, or a failed update step ("Sadece hatalar").</summary>
    public static bool IsError(LiveLine line) =>
        (line.Kind == "done" && line.Outcome is "error" or "denied") || (line.Kind == "event" && line.Outcome == "error");

    /// <summary>The mark of an update step (kind "event").</summary>
    public const string EventMark = "⤓";

    public static LiveRow Row(LiveLine line, IReadOnlyDictionary<string, string> names, TimeZoneInfo? zone = null)
    {
        var time = Time(line.At, zone);
        var device = Device(line.DeviceId, names);
        var tool = string.IsNullOrEmpty(line.Tool) ? "?" : line.Tool;
        var summary = (line.Summary ?? "").ReplaceLineEndings(" ").Trim();
        switch (line.Kind)
        {
            case "start":
                return new LiveRow(time, device, "▶", tool, summary, LiveTone.Start);
            case "event":
            {
                // The summary is a ready sentence ("venture: yeni sürüm indiriliyor · %34").
                var text = summary.Length > 0 ? summary : string.IsNullOrEmpty(line.Outcome) ? tool : $"{tool} {line.Outcome}";
                var tone = line.Outcome switch { "success" => LiveTone.Success, "error" => LiveTone.Danger, _ => LiveTone.Event };
                return new LiveRow(time, device, EventMark, text, "", tone);
            }
            case "done":
                break;
            default:
                // A kind this app does not know yet: a plain line.
                return new LiveRow(time, device, "•", tool, summary, LiveTone.Muted);
        }
        return line.Outcome switch
        {
            null or "" or "success" => new LiveRow(time, device, "✓", tool, Duration(line.DurationMs), LiveTone.Success),
            "error" or "denied" => new LiveRow(time, device, "✗", tool, summary.Length > 0 ? $"{line.Outcome}: {summary}" : line.Outcome, LiveTone.Danger),
            "approval_pending" => new LiveRow(time, device, "⏸", tool, L.T("onay bekliyor"), LiveTone.Warning),
            var other => new LiveRow(time, device, "•", tool, other, LiveTone.Muted),
        };
    }

    /// <summary>The lines shown: one device (null: all) and, when asked, only errors.</summary>
    public static IEnumerable<LiveLine> Visible(IEnumerable<LiveLine> lines, string? deviceId, bool onlyErrors) =>
        lines.Where(l => (deviceId is null || string.Equals(l.DeviceId, deviceId, StringComparison.OrdinalIgnoreCase))
            && (!onlyErrors || IsError(l)));

    /// <summary>The lines as drawn: newest at the top.</summary>
    public static IReadOnlyList<LiveLine> NewestFirst(IEnumerable<LiveLine> lines) =>
        lines.OrderByDescending(l => l.Seq).ToList();

    /// <summary>The visible lines as plain text for "Kopyala" (oldest first, like a log).</summary>
    public static string Copy(IEnumerable<LiveLine> lines, IReadOnlyDictionary<string, string> names, TimeZoneInfo? zone = null) =>
        string.Join(Environment.NewLine, lines.Select(l => Row(l, names, zone).Text));

    /// <summary>Why the stream cannot be read: the role (403), else the error's own text.</summary>
    public static string Error(GatewayException e) => e.Status == 403
        ? L.T("Canlı Akış için yönetici veya sahip rolü gerekir.")
        : e.Status == 404 && e.Code.Length == 0 ? L.T("Bu sunucu Canlı Akış'ı henüz desteklemiyor.")
        : e.Message;
}
