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
    // Newer gateways only; missing from older ones (null / empty, never a false 0).
    /// <summary>null on Windows.</summary>
    [JsonPropertyName("load5")] public double? Load5 { get; set; }
    /// <summary>null on Windows.</summary>
    [JsonPropertyName("load15")] public double? Load15 { get; set; }
    [JsonPropertyName("cpuCount")] public double? CpuCount { get; set; }
    /// <summary>null when the device has no swap.</summary>
    [JsonPropertyName("swapPercent")] public double? SwapPercent { get; set; }
    [JsonPropertyName("swapTotalBytes")] public double? SwapTotalBytes { get; set; }
    /// <summary>Receive and send errors since the interfaces came up (null: not known).</summary>
    [JsonPropertyName("networkErrors")] public double? NetworkErrors { get; set; }
    /// <summary>Up to four IP addresses (may be empty).</summary>
    [JsonPropertyName("addresses")] public List<string>? Addresses { get; set; }
    [JsonPropertyName("hostname")] public string? Hostname { get; set; }
    /// <summary>"Linux 24.04 Ubuntu", "Windows 11 Pro", "Ubuntu 24.04 LTS" (null: not known, or an older gateway).</summary>
    [JsonPropertyName("osVersion")] public string? OsVersion { get; set; }
    /// <summary>The graphics cards (at most 16; null or empty: none, not known, or an older agent).</summary>
    [JsonPropertyName("gpus")] public List<FleetGpu>? Gpus { get; set; }
    /// <summary>The hottest CPU sensor (null: not known, or an older agent).</summary>
    [JsonPropertyName("temperatures")] public FleetTemperatures? Temperatures { get; set; }
}

/// <summary>One graphics card of a device (each number null when not known).</summary>
public sealed class FleetGpu
{
    [JsonPropertyName("index")] public int Index { get; set; }
    [JsonPropertyName("name")] public string? Name { get; set; }
    /// <summary>nvidia, amd, intel, apple or other.</summary>
    [JsonPropertyName("vendor")] public string? Vendor { get; set; }
    /// <summary>0..100.</summary>
    [JsonPropertyName("utilization")] public double? Utilization { get; set; }
    [JsonPropertyName("memoryUsedMb")] public double? MemoryUsedMb { get; set; }
    [JsonPropertyName("memoryTotalMb")] public double? MemoryTotalMb { get; set; }
    [JsonPropertyName("temperatureC")] public double? TemperatureC { get; set; }
    [JsonPropertyName("powerW")] public double? PowerW { get; set; }
}

/// <summary>The device's temperatures (°C; null when not known).</summary>
public sealed class FleetTemperatures
{
    [JsonPropertyName("cpuC")] public double? CpuC { get; set; }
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
    /// <summary>"online", "unresponsive" or "offline"; older gateways omit it (<see cref="FleetView.StatusOf"/> derives it).</summary>
    [JsonPropertyName("status")] public string? Status { get; set; }
    /// <summary>The last WebSocket ping round trip to the gateway, in ms (null: not known).</summary>
    [JsonPropertyName("rttMs")] public double? RttMs { get; set; }
    /// <summary>When the device was last connected (ISO, as sent; null: never or not known).</summary>
    [JsonPropertyName("lastSeenAt")] public string? LastSeenAt { get; set; }
    /// <summary>"agent" (a device with the WECOMMANDER agent) or "ssh" (a saved SSH server shared through one of the person's computers); older gateways omit it (agent).</summary>
    [JsonPropertyName("kind")] public string? Kind { get; set; }
    /// <summary>SSH servers only: the computer whose WECOMMANDER app reaches the server ("Orhan's MacBook").</summary>
    [JsonPropertyName("via")] public string? Via { get; set; }
    /// <summary>The agent refuses a reused PID when ending a process. Missing (older gateway) and every SSH server: false.</summary>
    [JsonPropertyName("canEndProcesses")] public bool? CanEndProcesses { get; set; }
    /// <summary>Yeniden başlat / Kapat may be offered: an agent that can do it, or an SSH server not shared read-only. Missing (older gateway): false.</summary>
    [JsonPropertyName("canPower")] public bool? CanPower { get; set; }
    /// <summary>The restart or shutdown the gateway follows for this card (null: none to show).</summary>
    [JsonPropertyName("powerOperation")] public PowerOperation? PowerOperation { get; set; }
    /// <summary>P6b: "ok" or "corrupt" (a corrupt journal blocks new high-risk actions); null: an older agent or an SSH server.</summary>
    [JsonPropertyName("operationJournal")] public string? OperationJournal { get; set; }
    /// <summary>An old record of a machine that enrolled again: the newer record's id (docs/DEVICE_IDENTITY.md); null: none.</summary>
    [JsonPropertyName("supersededBy")] public string? SupersededBy { get; set; }
    /// <summary>An update request waits for this long-offline device.</summary>
    [JsonPropertyName("updateOffline")] public bool UpdateOffline { get; set; }
    /// <summary>Agents: "online", "booted" (on, no one signed in: Core/DevicePresence.cs) or "offline"; <see cref="Status"/> stays "offline" while booted.</summary>
    [JsonPropertyName("state")] public string? State { get; set; }
    /// <summary>The Windows helper's report while "booted" (null otherwise).</summary>
    [JsonPropertyName("presence")] public PresenceInfo? Presence { get; set; }

    /// <summary>A saved SSH server (no agent: no processes, update, version, ping or network speed).</summary>
    [JsonIgnore] public bool IsSsh => string.Equals(Kind, "ssh", StringComparison.OrdinalIgnoreCase);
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

    /// <summary>A GPU this hot is orange on the card, and red from <see cref="GpuTempDangerAt"/> (the gpu_temp_high rule's levels).</summary>
    public const double GpuTempWarningAt = 85;
    public const double GpuTempDangerAt = 95;
    /// <summary>A CPU this hot is orange on the card (the cpu_temp_high rule's level).</summary>
    public const double CpuTempWarningAt = 90;
    /// <summary>The cards show this many GPUs, then "+N".</summary>
    public const int ShownGpus = 2;

    /// <summary>The colour level of a GPU temperature: orange from 85 °C, red from 95 °C.</summary>
    public static FleetLevel GpuTempLevel(double? celsius) =>
        celsius is not { } c || double.IsNaN(c) ? FleetLevel.Normal
        : c >= GpuTempDangerAt ? FleetLevel.Danger
        : c >= GpuTempWarningAt ? FleetLevel.Warning
        : FleetLevel.Normal;

    /// <summary>The colour level of a CPU temperature: orange from 90 °C.</summary>
    public static FleetLevel CpuTempLevel(double? celsius) =>
        celsius is { } c && !double.IsNaN(c) && c >= CpuTempWarningAt ? FleetLevel.Warning : FleetLevel.Normal;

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
        devices.Where(d => d.RevokedAt is null && d.SupersededBy is null && d.UpdateAvailable == true && d.Online && string.IsNullOrEmpty(d.UpdateRequestedAt)
            && !UpdateProgress.IsRunning(d.Update)).ToList();

    /// <summary>"Tümünü güncelle" is offered when two or more devices have an update.</summary>
    public static bool OfferUpdateAll(IEnumerable<Device> devices) =>
        devices.Count(d => d.RevokedAt is null && d.SupersededBy is null && d.UpdateAvailable == true && string.IsNullOrEmpty(d.UpdateRequestedAt)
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

    /// <summary>"72 °C" (rounded); empty when not known.</summary>
    public static string Temperature(double? celsius) =>
        celsius is { } c && !double.IsNaN(c) && !double.IsInfinity(c)
            ? Math.Round(c, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) + " °C"
            : "";

    /// <summary>"CPU 72 °C"; empty when not known.</summary>
    public static string CpuTemperature(double? celsius) => Temperature(celsius) is { Length: > 0 } t ? "CPU " + t : "";

    /// <summary>Megabytes as gigabytes with one decimal ("8.0"), the language's decimal mark.</summary>
    public static string Gigabytes(double megabytes, CultureInfo? culture = null) =>
        (Math.Max(0, megabytes) / 1024).ToString("0.0", culture ?? L.Culture);

    /// <summary>VRAM: "3.2 / 8.0 GB", "8.0 GB" with the total alone, empty when neither is known.</summary>
    public static string Vram(double? usedMb, double? totalMb, CultureInfo? culture = null)
    {
        static bool Known(double? v) => v is { } x && !double.IsNaN(x) && !double.IsInfinity(x);
        if (Known(usedMb) && Known(totalMb)) return Gigabytes(usedMb!.Value, culture) + " / " + Gigabytes(totalMb!.Value, culture) + " GB";
        if (Known(totalMb)) return Gigabytes(totalMb!.Value, culture) + " GB";
        if (Known(usedMb)) return Gigabytes(usedMb!.Value, culture) + " GB";
        return "";
    }

    /// <summary>
    /// The GPU's short name: without the maker's words and trademarks
    /// ("NVIDIA GeForce RTX 4090" is "RTX 4090"), at most 24 characters;
    /// "GPU 0" when the name is not known.
    /// </summary>
    public static string GpuName(FleetGpu gpu)
    {
        var name = gpu.Name ?? "";
        foreach (var noise in new[] { "(R)", "(TM)", "(tm)", "®", "™", "Corporation", "NVIDIA", "GeForce", "Advanced Micro Devices, Inc.", "AMD", "Intel", "[", "]" })
            name = name.Replace(noise, " ", StringComparison.OrdinalIgnoreCase);
        name = string.Join(" ", name.Split(' ', StringSplitOptions.RemoveEmptyEntries));
        if (name.Length == 0) return "GPU " + gpu.Index.ToString(CultureInfo.InvariantCulture);
        return name.Length > 24 ? name[..23].TrimEnd() + "…" : name;
    }

    /// <summary>"RTX 4090 · %45 · 3,2 / 24,0 GB": name, use and VRAM, each when known (the temperature is shown on its own, coloured).</summary>
    public static string GpuSummary(FleetGpu gpu, CultureInfo? culture = null)
    {
        var parts = new List<string> { GpuName(gpu) };
        if (gpu.Utilization is { } u && !double.IsNaN(u)) parts.Add(Percent(Math.Clamp(u, 0, 100)));
        if (Vram(gpu.MemoryUsedMb, gpu.MemoryTotalMb, culture) is { Length: > 0 } vram) parts.Add(vram);
        return string.Join(" · ", parts);
    }

    /// <summary>"+1" when more GPUs than shown; empty otherwise.</summary>
    public static string MoreGpus(int more) => more > 0 ? "+" + more.ToString(CultureInfo.InvariantCulture) : "";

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
            // SSH servers send no network counters: no rate is kept for them.
            var (rx, tx) = item.IsSsh ? (null, null) : rates.Update(item.Id, h.NetworkReceivedBytes, h.NetworkTransmittedBytes, FleetMonitor.SampleTime(h, now));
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
        // An old record of this machine (docs/DEVICE_IDENTITY.md): its request is not this app's to answer.
        if (own is not null && !string.IsNullOrEmpty(own.SupersededBy)) return (RemoteUpdateStep.None, null);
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

/// <summary>A device's state on the İzleme page.</summary>
public enum FleetStatus { Online, Unresponsive, Offline }

/// <summary>The order of the İzleme cards: the most important first.</summary>
public enum FleetGroup
{
    /// <summary>Unresponsive, or online with CPU, memory or disk at the alert level (90 %).</summary>
    Problem = 0,
    /// <summary>Online with CPU, memory, disk or swap at 80 % or more.</summary>
    Warning = 1,
    Healthy = 2,
    Offline = 3,
}

/// <summary>The chips over the İzleme cards ("Sorunlu" is <see cref="FleetGroup.Problem"/> and <see cref="FleetGroup.Warning"/>).</summary>
public enum FleetFilter { All, Problems, Online, Offline }

/// <summary>
/// The İzleme cards' status, order, filter and search, as pure functions
/// (the page only shows what these return).
/// </summary>
public static class FleetView
{
    /// <summary>The problem level of the cards: the same as the server's default CPU, memory and disk alert rules.</summary>
    public const double AlertAt = 90;
    /// <summary>A device with any value from here on sorts before the healthy ones.</summary>
    public const double WarnAt = 80;

    /// <summary>The gateway's status; for an older gateway: online with numbers, connected without, or offline.</summary>
    public static FleetStatus StatusOf(FleetItem item) => item.Status switch
    {
        "online" => FleetStatus.Online,
        "unresponsive" => FleetStatus.Unresponsive,
        "offline" => FleetStatus.Offline,
        _ => item.Online ? (item.Health is not null ? FleetStatus.Online : FleetStatus.Unresponsive) : FleetStatus.Offline,
    };

    private static bool AtLeast(double? value, double limit) => value is { } v && !double.IsNaN(v) && v >= limit;

    public static FleetGroup GroupOf(FleetItem item)
    {
        var status = StatusOf(item);
        if (status == FleetStatus.Offline) return FleetGroup.Offline;
        if (status == FleetStatus.Unresponsive) return FleetGroup.Problem;
        if (item.Health is not { } h) return FleetGroup.Healthy;
        if (AtLeast(h.CpuPercent, AlertAt) || AtLeast(h.MemoryPercent, AlertAt) || AtLeast(h.DiskPercent, AlertAt)) return FleetGroup.Problem;
        if (AtLeast(h.CpuPercent, WarnAt) || AtLeast(h.MemoryPercent, WarnAt) || AtLeast(h.DiskPercent, WarnAt) || AtLeast(h.SwapPercent, WarnAt))
            return FleetGroup.Warning;
        return FleetGroup.Healthy;
    }

    /// <summary>By importance, then by name (ignoring case), then by id so the order never jumps.</summary>
    public static List<FleetItem> Sort(IEnumerable<FleetItem> items) =>
        items.OrderBy(GroupOf)
            .ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(i => i.Id, StringComparer.Ordinal)
            .ToList();

    public static bool Matches(FleetItem item, FleetFilter filter)
    {
        var group = GroupOf(item);
        return filter switch
        {
            FleetFilter.Problems => group is FleetGroup.Problem or FleetGroup.Warning,
            // Connected: online and unresponsive devices.
            FleetFilter.Online => group != FleetGroup.Offline,
            FleetFilter.Offline => group == FleetGroup.Offline,
            _ => true,
        };
    }

    /// <summary>The search box: part of the name, the host name, any address or the OS version, ignoring case. Empty matches all.</summary>
    public static bool Matches(FleetItem item, string? query)
    {
        var q = query?.Trim();
        if (string.IsNullOrEmpty(q)) return true;
        bool Has(string? text) => !string.IsNullOrEmpty(text) && text.Contains(q, StringComparison.OrdinalIgnoreCase);
        return Has(item.Name) || Has(item.Health?.Hostname) || (item.Health?.Addresses?.Any(Has) ?? false) || Has(item.Health?.OsVersion);
    }

    /// <summary>Ending processes is offered only when the agent refuses a reused PID; never for SSH servers or when not known.</summary>
    public static bool CanEndProcesses(FleetItem item) => !item.IsSsh && item.CanEndProcesses == true;

    /// <summary>Süreçler is an agent's: an online agent device only.</summary>
    public static bool ShowsProcesses(FleetItem item) => !item.IsSsh && StatusOf(item) == FleetStatus.Online;

    /// <summary>
    /// Konteynerler and Servisler: an online agent device, or an SSH server
    /// whose computer is online (the gateway runs them over SSH there).
    /// </summary>
    public static bool ShowsContainers(FleetItem item) => StatusOf(item) == FleetStatus.Online;

    /// <summary>
    /// Dosyalar: an online agent device, or any SSH server the person sees
    /// (one shared read-only only browses and reads; an offline computer says so).
    /// </summary>
    public static bool ShowsFiles(FleetItem item) => item.IsSsh || StatusOf(item) == FleetStatus.Online;

    /// <summary>
    /// Terminal: admins and owners, on an online agent device or an online SSH
    /// server not shared read-only (the gateway's canPower is false exactly for those).
    /// </summary>
    public static bool ShowsTerminal(FleetItem item, bool isAdmin) =>
        isAdmin && StatusOf(item) == FleetStatus.Online && (!item.IsSsh || item.CanPower == true);

    /// <summary>The network speed is measured for agent devices only.</summary>
    public static bool HasNetworkRate(FleetItem item) => !item.IsSsh;

    /// <summary>"Orhan's MacBook üzerinden" for an SSH server; "" otherwise or when not known.</summary>
    public static string ViaText(FleetItem item) =>
        item.IsSsh && !string.IsNullOrWhiteSpace(item.Via) ? L.F("{0} üzerinden", item.Via.Trim()) : "";

    /// <summary>The OS version line ("Ubuntu 24.04 LTS"), "" when not known or offline.</summary>
    public static string OsVersion(FleetItem item) =>
        StatusOf(item) != FleetStatus.Offline && item.Health?.OsVersion is { } os && !string.IsNullOrWhiteSpace(os) ? os.Trim() : "";

    /// <summary>The cards to show, in order.</summary>
    public static List<FleetItem> Apply(IEnumerable<FleetItem> items, FleetFilter filter, string? query) =>
        Sort(items.Where(i => Matches(i, filter) && Matches(i, query)));

    /// <summary>The setting's text for a chip ("all", "problems", "online", "offline").</summary>
    public static string Key(FleetFilter filter) => filter switch
    {
        FleetFilter.Problems => "problems",
        FleetFilter.Online => "online",
        FleetFilter.Offline => "offline",
        _ => "all",
    };

    /// <summary>A saved chip; anything unknown is "Tümü".</summary>
    public static FleetFilter ParseFilter(string? key) => key switch
    {
        "problems" => FleetFilter.Problems,
        "online" => FleetFilter.Online,
        "offline" => FleetFilter.Offline,
        _ => FleetFilter.All,
    };

    public static string FilterName(FleetFilter filter) => filter switch
    {
        FleetFilter.Problems => L.T("Sorunlu"),
        FleetFilter.Online => L.T("Çevrimiçi"),
        FleetFilter.Offline => L.T("Çevrimdışı"),
        _ => L.T("Tümü"),
    };

    /// <summary>"Yanıt vermiyor", "Açık, oturum açılmadı · …", "Son görülme: 5 dk önce", "Çevrimdışı" ("Bilgisayar çevrimdışı" for an SSH server) or "" for an online device.</summary>
    public static string StatusText(FleetItem item, DateTimeOffset now) => StatusOf(item) switch
    {
        FleetStatus.Unresponsive => L.T("Yanıt vermiyor"),
        FleetStatus.Offline when item.IsSsh => L.T("Bilgisayar çevrimdışı"),
        // On, no one signed in (docs/DEVICE_PRESENCE.md): not offline, nothing to do on it yet.
        FleetStatus.Offline when DevicePresence.IsBooted(item) => DevicePresence.StatusLine(item.Presence, now),
        FleetStatus.Offline => LastSeen(item.LastSeenAt, now),
        _ => "",
    };

    /// <summary>Why an unresponsive device did not answer, short ("zaman aşımı", or the gateway's text cut to 60 characters).</summary>
    public static string UnresponsiveReason(string? error) => error switch
    {
        null or "" or "offline" or "connector_offline" => "",
        "timeout" => L.T("zaman aşımı"),
        _ => error.Length > 60 ? error[..59].TrimEnd() + "…" : error,
    };

    /// <summary>"Son görülme: 5 dk önce", or "Çevrimdışı" when the time is not known.</summary>
    public static string LastSeen(string? lastSeenAt, DateTimeOffset now) =>
        DateTimeOffset.TryParse(lastSeenAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
            ? L.F("Son görülme: {0}", Ago(at, now))
            : L.T("Çevrimdışı");

    /// <summary>"az önce", "5 dk önce", "2 sa önce", "3 gün önce".</summary>
    public static string Ago(DateTimeOffset when, DateTimeOffset now)
    {
        var d = now - when;
        if (d < TimeSpan.FromMinutes(1)) return L.T("az önce");
        if (d < TimeSpan.FromHours(1)) return L.F("{0} dk önce", (int)d.TotalMinutes);
        if (d < TimeSpan.FromDays(1)) return L.F("{0} sa önce", (int)d.TotalHours);
        return L.F("{0} gün önce", (int)d.TotalDays);
    }

    /// <summary>"0.52 / 0.40 / 0.33" with all three, the 1-minute value alone otherwise, "" without (Windows).</summary>
    public static string Load(FleetHealth h, CultureInfo? culture = null)
    {
        culture ??= L.Culture;
        static bool Known(double? v) => v is { } x && !double.IsNaN(x);
        if (!Known(h.Load1)) return "";
        if (!Known(h.Load5) || !Known(h.Load15)) return h.Load1!.Value.ToString("0.00", culture);
        return string.Join(" / ", new[] { h.Load1, h.Load5, h.Load15 }.Select(v => v!.Value.ToString("0.00", culture)));
    }

    /// <summary>The GPUs a card shows (at most two, by index) and how many more there are; none for an offline device.</summary>
    public static (List<FleetGpu> Shown, int More) Gpus(FleetItem item)
    {
        if (StatusOf(item) == FleetStatus.Offline || item.Health?.Gpus is not { Count: > 0 } gpus) return ([], 0);
        var all = gpus.Where(g => g is not null).OrderBy(g => g.Index).ToList();
        return (all.Take(FleetMonitor.ShownGpus).ToList(), Math.Max(0, all.Count - FleetMonitor.ShownGpus));
    }

    /// <summary>The CPU temperature next to the CPU use (null: not known, or offline).</summary>
    public static double? CpuTemperature(FleetItem item) =>
        StatusOf(item) != FleetStatus.Offline && item.Health?.Temperatures?.CpuC is { } c && !double.IsNaN(c) ? c : null;

    /// <summary>The first IP address, or null.</summary>
    public static string? FirstAddress(FleetHealth? h) => h?.Addresses?.FirstOrDefault(a => !string.IsNullOrWhiteSpace(a));

    /// <summary>
    /// The card's small details, each only when known: swap (only with swap),
    /// load (not on Windows), latency, and network errors above zero. The
    /// address is shown on its own (it copies on click).
    /// </summary>
    public static List<string> Details(FleetItem item, CultureInfo? culture = null)
    {
        var parts = new List<string>();
        var h = StatusOf(item) == FleetStatus.Offline ? null : item.Health;
        if (h is not null)
        {
            if (h.SwapTotalBytes is > 0 && h.SwapPercent is { } swap && !double.IsNaN(swap)) parts.Add(L.F("Takas {0}", FleetText.Percent(swap)));
            if (Load(h, culture) is { Length: > 0 } load) parts.Add(L.F("Yük: {0}", load));
        }
        if (!item.IsSsh && StatusOf(item) != FleetStatus.Offline && item.RttMs is { } rtt && !double.IsNaN(rtt) && rtt >= 0)
            parts.Add(L.F("Gecikme {0} ms", Math.Round(rtt, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture)));
        if (h?.NetworkErrors is { } errors && errors > 0)
            parts.Add(L.F("Ağ hatası: {0}", Math.Round(errors).ToString("0", CultureInfo.InvariantCulture)));
        return parts;
    }
}
