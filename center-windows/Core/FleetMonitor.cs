using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>The dashboard numbers of one device, as GET /api/fleet/health sends them (null: not known).</summary>
public sealed class FleetHealth
{
    [JsonPropertyName("cpuPercent")] public double? CpuPercent { get; set; }
    [JsonPropertyName("memoryPercent")] public double? MemoryPercent { get; set; }
    [JsonPropertyName("memoryTotalBytes")] public double? MemoryTotalBytes { get; set; }
    [JsonPropertyName("diskPercent")] public double? DiskPercent { get; set; }
    [JsonPropertyName("diskMount")] public string? DiskMount { get; set; }
    [JsonPropertyName("diskTotalBytes")] public double? DiskTotalBytes { get; set; }
    [JsonPropertyName("diskAvailableBytes")] public double? DiskAvailableBytes { get; set; }
    /// <summary>Totals since boot; the rate is the change between two samples.</summary>
    [JsonPropertyName("networkReceivedBytes")] public double? NetworkReceivedBytes { get; set; }
    [JsonPropertyName("networkTransmittedBytes")] public double? NetworkTransmittedBytes { get; set; }
    [JsonPropertyName("load1")] public double? Load1 { get; set; }
    [JsonPropertyName("uptimeSeconds")] public double? UptimeSeconds { get; set; }
    [JsonPropertyName("processCount")] public double? ProcessCount { get; set; }
    /// <summary>When the agent took the sample (ISO, as sent).</summary>
    [JsonPropertyName("observedAt")] public string? ObservedAt { get; set; }
}

/// <summary>One device of the account on the İzleme page.</summary>
public sealed class FleetItem
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("platform")] public string? Platform { get; set; }
    [JsonPropertyName("agentVersion")] public string? AgentVersion { get; set; }
    [JsonPropertyName("online")] public bool Online { get; set; }
    [JsonPropertyName("health")] public FleetHealth? Health { get; set; }
    /// <summary>null, "timeout", "offline" or a short text.</summary>
    [JsonPropertyName("error")] public string? Error { get; set; }
    /// <summary>The running or just finished update (null: none).</summary>
    [JsonPropertyName("update")] public DeviceUpdate? Update { get; set; }
}

public sealed class FleetReply
{
    [JsonPropertyName("items")] public List<FleetItem> Items { get; set; } = [];
    [JsonPropertyName("observedAt")] public string? ObservedAt { get; set; }
}

/// <summary>The reply of POST /api/devices/{id}/update: "requested" (the app there updates itself) or "started" (Linux installer).</summary>
public sealed class DeviceUpdateReply
{
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("status")] public string Status { get; set; } = "";
    [JsonPropertyName("via")] public string? Via { get; set; }
}

public enum FleetLevel { Normal, Warning, Danger }

/// <summary>How often the İzleme data is read, and the colours of its values.</summary>
public static class FleetMonitor
{
    /// <summary>While the İzleme page is on screen.</summary>
    public static readonly TimeSpan VisibleEvery = TimeSpan.FromSeconds(5);
    /// <summary>While an update runs on any device: its bar moves every 3 s.</summary>
    public static readonly TimeSpan UpdatingEvery = TimeSpan.FromSeconds(3);
    /// <summary>In the background, only for the monitoring history.</summary>
    public static readonly TimeSpan HistoryEvery = TimeSpan.FromSeconds(60);
    /// <summary>About ten minutes of 5 s polls for the CPU and memory lines.</summary>
    public const int HistoryPoints = 120;
    public const double WarningAt = 75;
    public const double DangerAt = 90;

    /// <summary>The poll interval: 5 s while the page is visible, 60 s for the history, never otherwise.</summary>
    public static TimeSpan? PollInterval(bool visible, bool history) =>
        visible ? VisibleEvery : history ? HistoryEvery : null;

    /// <summary>The İzleme page's refresh: every 3 s while an update runs, else every 5 s.</summary>
    public static TimeSpan VisibleInterval(bool updating) => updating ? UpdatingEvery : VisibleEvery;

    public static FleetLevel Level(double? percent) =>
        percent is not { } p || double.IsNaN(p) ? FleetLevel.Normal
        : p >= DangerAt ? FleetLevel.Danger
        : p >= WarningAt ? FleetLevel.Warning
        : FleetLevel.Normal;

    /// <summary>The time a sample was taken: the agent's own, else when it was read here.</summary>
    public static DateTimeOffset SampleTime(FleetHealth health, DateTimeOffset fallback) =>
        DateTimeOffset.TryParse(health.ObservedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) ? at : fallback;

    /// <summary>
    /// The devices with an agent update to start from "Tümünü güncelle":
    /// update available, online, and not already requested.
    /// </summary>
    public static IReadOnlyList<Device> UpdateCandidates(IEnumerable<Device> devices) =>
        devices.Where(d => d.RevokedAt is null && d.UpdateAvailable == true && d.Online && string.IsNullOrEmpty(d.UpdateRequestedAt)
            && !UpdateProgress.IsRunning(d.Update)).ToList();

    /// <summary>"Tümünü güncelle" is offered when two or more devices have an update.</summary>
    public static bool OfferUpdateAll(IEnumerable<Device> devices) =>
        devices.Count(d => d.RevokedAt is null && d.UpdateAvailable == true && string.IsNullOrEmpty(d.UpdateRequestedAt)
            && !UpdateProgress.IsRunning(d.Update)) >= 2;

    /// <summary>The update button is for owner and admin; an unknown role is left to the server (403).</summary>
    public static bool CanUpdate(string? role) => string.IsNullOrEmpty(role) || role is "owner" or "admin";
}

/// <summary>
/// Network rates from the byte totals of two samples. The server caches a
/// reply for a few seconds: the same sample read twice keeps the last rate
/// instead of turning blank. A counter that went down (reboot) gives no rate.
/// </summary>
public sealed class NetRates
{
    private readonly Dictionary<string, (double? Rx, double? Tx, DateTimeOffset At, double? RxRate, double? TxRate)> _last = [];

    public static double? Rate(double? before, double? now, double seconds) =>
        before is not { } b || now is not { } n || seconds <= 0 || n < b || double.IsNaN(n) || double.IsNaN(b) ? null : (n - b) / seconds;

    /// <summary>The bytes per second received and sent since the device's previous sample (null on the first).</summary>
    public (double? Rx, double? Tx) Update(string id, double? rx, double? tx, DateTimeOffset at)
    {
        if (rx is null && tx is null) { _last.Remove(id); return (null, null); }
        double? rxRate = null, txRate = null;
        if (_last.TryGetValue(id, out var prev))
        {
            if (prev.At == at && prev.Rx == rx && prev.Tx == tx) return (prev.RxRate, prev.TxRate);
            var seconds = (at - prev.At).TotalSeconds;
            rxRate = Rate(prev.Rx, rx, seconds);
            txRate = Rate(prev.Tx, tx, seconds);
        }
        _last[id] = (rx, tx, at, rxRate, txRate);
        return (rxRate, txRate);
    }

    /// <summary>The device is offline or gave no numbers: the next sample starts again without a rate.</summary>
    public void Forget(string id) => _last.Remove(id);
}

/// <summary>The last ~10 minutes of CPU and memory per device for the small lines on the cards.</summary>
public sealed class FleetHistory(int capacity = FleetMonitor.HistoryPoints)
{
    private readonly Dictionary<string, (List<double> Cpu, List<double> Memory, string? Last)> _series = [];

    /// <summary>Adds a sample once (the same cached sample read again is not added twice).</summary>
    public void Add(string id, FleetHealth health, string sampleKey)
    {
        if (!_series.TryGetValue(id, out var s)) _series[id] = s = ([], [], null);
        if (s.Last == sampleKey) return;
        Push(s.Cpu, health.CpuPercent);
        Push(s.Memory, health.MemoryPercent);
        _series[id] = (s.Cpu, s.Memory, sampleKey);
    }

    private void Push(List<double> list, double? value)
    {
        if (value is not { } v || double.IsNaN(v)) return;
        list.Add(Math.Clamp(v, 0, 100));
        while (list.Count > capacity) list.RemoveAt(0);
    }

    public IReadOnlyList<double> Cpu(string id) => _series.TryGetValue(id, out var s) ? s.Cpu : [];
    public IReadOnlyList<double> Memory(string id) => _series.TryGetValue(id, out var s) ? s.Memory : [];
}

/// <summary>A notification the İzleme alerts want to show.</summary>
public sealed record FleetAlert(string DeviceId, string Metric, string Text);

/// <summary>
/// İzleme alerts: CPU, memory or disk at 90 % or more for three polls in a
/// row, or an online device going offline, gives one notification. The same
/// device and metric is not announced again until the value is back under
/// 85 % (or the device is back online).
/// </summary>
public sealed class FleetAlerts
{
    public const int Streak = 3;
    public const double RaiseAt = 90;
    public const double ClearBelow = 85;
    public const string Cpu = "cpu", Memory = "memory", Disk = "disk", Offline = "offline";

    private readonly Dictionary<(string, string), int> _streak = [];
    private readonly HashSet<(string, string)> _fired = [];
    private readonly Dictionary<string, bool> _online = [];

    public List<FleetAlert> Observe(IEnumerable<FleetItem> items)
    {
        var alerts = new List<FleetAlert>();
        foreach (var item in items)
        {
            var id = item.Id;
            var name = item.Name.Length > 0 ? item.Name : id;
            var seen = _online.TryGetValue(id, out var wasOnline);
            if (!item.Online)
            {
                if (seen && wasOnline && _fired.Add((id, Offline)))
                    alerts.Add(new FleetAlert(id, Offline, L.F("{0}: çevrimdışı oldu", name)));
            }
            else _fired.Remove((id, Offline));
            _online[id] = item.Online;
            Check(alerts, id, name, Cpu, item.Online ? item.Health?.CpuPercent : null);
            Check(alerts, id, name, Memory, item.Online ? item.Health?.MemoryPercent : null);
            Check(alerts, id, name, Disk, item.Online ? item.Health?.DiskPercent : null);
        }
        return alerts;
    }

    private void Check(List<FleetAlert> alerts, string id, string name, string metric, double? value)
    {
        var key = (id, metric);
        if (value is not { } v || double.IsNaN(v))
        {
            // No number this time: the streak starts again; an alert already shown stays shown.
            _streak[key] = 0;
            return;
        }
        if (v >= RaiseAt)
        {
            var n = _streak.GetValueOrDefault(key) + 1;
            _streak[key] = n;
            if (n >= Streak && _fired.Add(key)) alerts.Add(new FleetAlert(id, metric, Text(metric, name, v)));
            return;
        }
        _streak[key] = 0;
        if (v < ClearBelow) _fired.Remove(key);
    }

    private static string Text(string metric, string name, double value)
    {
        var p = Math.Round(value, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture);
        return metric switch
        {
            Cpu => L.F("{0}: CPU %{1}", name, p),
            Memory => L.F("{0}: bellek %{1} dolu", name, p),
            _ => L.F("{0}: disk %{1} dolu", name, p),
        };
    }
}

/// <summary>Texts of the İzleme cards and the update buttons.</summary>
public static class FleetText
{
    /// <summary>The one command that updates a Linux agent installed without root (shown with a copy button).</summary>
    public const string SudoCommand = "curl -fsSL https://wecommander.app/install.sh | sudo bash";

    public static string Percent(double? value) =>
        value is { } v && !double.IsNaN(v) ? "%" + Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) : "–";

    /// <summary>"3 g 4 sa", "5 sa 12 dk", "7 dk".</summary>
    public static string Uptime(double? seconds)
    {
        if (seconds is not { } s || s < 0 || double.IsNaN(s)) return "";
        var t = TimeSpan.FromSeconds(Math.Floor(Math.Min(s, TimeSpan.MaxValue.TotalSeconds - 1)));
        if (t.TotalDays >= 1) return L.F("{0} g {1} sa", (int)t.TotalDays, t.Hours);
        if (t.TotalHours >= 1) return L.F("{0} sa {1} dk", (int)t.TotalHours, t.Minutes);
        return L.F("{0} dk", (int)t.TotalMinutes);
    }

    /// <summary>A size: "512 B", "3.4 MB", "120 GB" (1024-based, the language's decimal mark).</summary>
    public static string Bytes(double bytes, CultureInfo? culture = null)
    {
        culture ??= L.Culture;
        string[] units = ["B", "KB", "MB", "GB", "TB", "PB"];
        var v = Math.Max(0, bytes);
        var u = 0;
        while (v >= 1024 && u < units.Length - 1) { v /= 1024; u++; }
        return (u == 0 || v >= 10 ? Math.Round(v).ToString("0", culture) : v.ToString("0.#", culture)) + " " + units[u];
    }

    /// <summary>"1.2 MB/s"; empty when there is no rate yet.</summary>
    public static string Rate(double? bytesPerSecond, CultureInfo? culture = null) =>
        bytesPerSecond is { } r && !double.IsNaN(r) ? Bytes(r, culture) + "/s" : "";

    /// <summary>"C:\ · 120 GB boş".</summary>
    public static string Disk(FleetHealth health)
    {
        var parts = new List<string>();
        if (!string.IsNullOrEmpty(health.DiskMount)) parts.Add(health.DiskMount);
        if (health.DiskAvailableBytes is { } free) parts.Add(L.F("{0} boş", Bytes(free)));
        return string.Join(" · ", parts);
    }

    /// <summary>The error of a card: "Yanıt vermedi" for a timeout, the text otherwise.</summary>
    public static string Error(string? error) => error switch
    {
        null or "" => "",
        "timeout" => L.T("Yanıt vermedi"),
        "offline" => L.T("Çevrimdışı"),
        _ => error,
    };

    /// <summary>The message after a successful update request.</summary>
    public static string UpdateResult(DeviceUpdateReply reply) => reply.Status == "started"
        ? L.T("Güncelleme başladı. Sunucu yaklaşık bir dakika içinde yeni sürümle yeniden bağlanır.")
        : L.T("Güncelleme istendi. O bilgisayarda WECOMMANDER açıksa kendini güncelleyecek.");

    /// <summary>Why an update request failed, for the person who clicked.</summary>
    public static string UpdateError(GatewayException e) => e switch
    {
        { Code: "update_running" } => L.T("Güncelleme zaten sürüyor"),
        { Code: "needs_root" } => L.T("Bu sunucuda güncelleme için bir kez sudo izni gerekiyor"),
        { Code: "device_offline" } => L.T("Cihaz çevrimdışı; güncelleme başlatılamadı."),
        { Status: 403 } => L.T("Bunun için yönetici veya sahip rolü gerekir"),
        { Status: 422 } when e.Code.Length > 0 => L.T("Güncelleme başlatılamadı: ") + e.Code,
        _ when !string.IsNullOrWhiteSpace(e.Message) => e.Message,
        // Never an empty message: at least the status and the code.
        _ => StatusAndCode(e) is { Length: > 0 } detail ? L.T("Güncelleme başlatılamadı: ") + detail : L.T("Güncelleme başlatılamadı"),
    };

    private static string StatusAndCode(GatewayException e) =>
        string.Join(" ", new[] { e.Status > 0 ? "HTTP " + e.Status.ToString(System.Globalization.CultureInfo.InvariantCulture) : "", e.Code ?? "" }.Where(s => s.Length > 0));

    /// <summary>Any other failure of the update request (network, timeout, …): its own text, never empty.</summary>
    public static string UpdateFailure(Exception e) => e switch
    {
        GatewayException g => UpdateError(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => L.T("Güncelleme başlatılamadı: ") + e.Message,
        _ => L.T("Güncelleme başlatılamadı"),
    };
}

/// <summary>
/// The monitoring history: one CSV row per online device every minute in
/// <c>&lt;folder&gt;/&lt;device&gt;/&lt;YYYY-MM-DD&gt; izleme.csv</c>, next to the AI
/// operation log (same folder, device folders and retention).
/// </summary>
public static class MonitorHistory
{
    public const string FileSuffix = " izleme.csv";
    public const string Header = "time,cpu_percent,memory_percent,disk_percent,disk_mount,net_rx_bytes_per_s,net_tx_bytes_per_s,load1,uptime_seconds";

    public static string FileName(DateOnly date) => date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) + FileSuffix;

    /// <summary>The device folder (the AI log's naming) and the day's file.</summary>
    public static string RelativePath(string deviceName, DateOnly date) =>
        Path.Combine(AuditLog.SanitizeFolder(deviceName), FileName(date));

    /// <summary>ISO 8601 with the offset of the time given (local time in the app).</summary>
    public static string Time(DateTimeOffset time) => time.ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture);

    /// <summary>A number with '.' as decimal mark whatever the language; empty for null.</summary>
    public static string Number(double? value) =>
        value is { } v && !double.IsNaN(v) && !double.IsInfinity(v) ? Math.Round(v, 2).ToString("0.##", CultureInfo.InvariantCulture) : "";

    /// <summary>A text cell, quoted when it holds a comma, quote or line break.</summary>
    public static string Cell(string? text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        return text.IndexOfAny([',', '"', '\n', '\r']) >= 0 ? "\"" + text.Replace("\"", "\"\"") + "\"" : text;
    }

    public static string Line(DateTimeOffset time, FleetHealth h, double? rxPerSecond, double? txPerSecond) =>
        string.Join(",",
            Time(time), Number(h.CpuPercent), Number(h.MemoryPercent), Number(h.DiskPercent), Cell(h.DiskMount),
            Number(rxPerSecond), Number(txPerSecond), Number(h.Load1), Number(h.UptimeSeconds));

    /// <summary>
    /// The rows of one round: online devices with numbers only (an offline
    /// device leaves a gap). Rates come from the device's previous recorded
    /// sample in <paramref name="rates"/>; empty for its first one.
    /// </summary>
    public static List<(string Path, string Line)> Rows(IEnumerable<FleetItem> items, NetRates rates, DateTimeOffset now)
    {
        var rows = new List<(string, string)>();
        var date = DateOnly.FromDateTime(now.DateTime);
        foreach (var item in items)
        {
            if (!item.Online || item.Health is not { } h) { rates.Forget(item.Id); continue; }
            var (rx, tx) = rates.Update(item.Id, h.NetworkReceivedBytes, h.NetworkTransmittedBytes, FleetMonitor.SampleTime(h, now));
            rows.Add((RelativePath(item.Name, date), Line(now, h, rx, tx)));
        }
        return rows;
    }

    /// <summary>Appends a row under the chosen folder (which must exist), with the header when the file is new.</summary>
    public static void Append(string folder, string relativePath, string line)
    {
        var full = Path.Combine(folder, relativePath);
        var fresh = !File.Exists(full) || new FileInfo(full).Length == 0;
        AuditLog.AppendToFolder(folder, relativePath, (fresh ? Header + "\n" : "") + line + "\n");
    }
}

/// <summary>What the app does about a remote update request for its own agent.</summary>
public enum RemoteUpdateStep
{
    None,
    /// <summary>Requested, but no newer version is known here yet: read the releases now.</summary>
    CheckReleases,
    /// <summary>Install the update now, without asking (an admin confirmed it remotely).</summary>
    Start,
    /// <summary>A Store copy: install the Store's update now (Windows.Services.Store, App.StoreUpdate.cs).</summary>
    StoreUpdate,
}

/// <summary>
/// "Güncelle" pressed for this computer in another app: the request shows in
/// /api/devices on this computer's own device. Each request (its time) is
/// acted on once, also across a restart, so a failing update cannot loop.
/// </summary>
public static class RemoteUpdate
{
    public static (RemoteUpdateStep Step, string? Key) Decide(
        IEnumerable<Device> devices, string? ownDeviceId, string? handledKey, bool packaged, bool updateAvailable)
    {
        if (string.IsNullOrEmpty(ownDeviceId)) return (RemoteUpdateStep.None, null);
        var own = devices.FirstOrDefault(d => string.Equals(d.Id, ownDeviceId, StringComparison.OrdinalIgnoreCase));
        var key = own?.UpdateRequestedAt;
        if (string.IsNullOrEmpty(key) || key == handledKey) return (RemoteUpdateStep.None, key);
        if (packaged) return (RemoteUpdateStep.StoreUpdate, key);
        return (updateAvailable ? RemoteUpdateStep.Start : RemoteUpdateStep.CheckReleases, key);
    }

    /// <summary>
    /// This app reports its own update's progress only when a remote request
    /// for this computer exists (requested, or an update the gateway tracks as running).
    /// </summary>
    public static bool ShouldReport(IEnumerable<Device> devices, string? ownDeviceId)
    {
        if (string.IsNullOrEmpty(ownDeviceId)) return false;
        var own = devices.FirstOrDefault(d => string.Equals(d.Id, ownDeviceId, StringComparison.OrdinalIgnoreCase));
        return own is not null && (!string.IsNullOrEmpty(own.UpdateRequestedAt) || UpdateProgress.IsRunning(own.Update));
    }

    /// <summary>Only the device id of the embedded agent's agent.json (null when unreadable); nothing else is read out.</summary>
    public static string? DeviceIdFromConfig(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("deviceId", out var id) && id.ValueKind == JsonValueKind.String
                && id.GetString() is { Length: > 0 } value ? value : null;
        }
        catch (JsonException) { return null; }
    }
}
