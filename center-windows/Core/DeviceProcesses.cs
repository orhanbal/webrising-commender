using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Süreçler screen: an agent device's processes over the gateway
// (GET /api/devices/{id}/processes) and ending one
// (POST /api/devices/{id}/processes/kill {pid, startTime, name}). The window
// is App/DeviceProcessesWindow.cs; reading, order, search and the texts are
// here and tested.

/// <summary>One process of a device. Unknown values stay null (shown as "—"), never a false 0.</summary>
/// <param name="Cpu">Percent of the whole machine (0–100) over the agent's short sample.</param>
/// <param name="Memory">Bytes.</param>
/// <param name="StartTime">Unix seconds; the kill request sends it back so a reused PID is refused.</param>
public sealed record DeviceProcess(long Pid, string Name, string? Exe, double? Cpu, ulong? Memory, string? User, long? StartTime)
{
    /// <summary>The server ends only a listed process with its start time (and never PID 0 or 1).</summary>
    public bool CanEnd => Pid >= 2 && StartTime is > 0;
}

/// <summary>A device's process list as the gateway answered it.</summary>
public sealed record DeviceProcessList(IReadOnlyList<DeviceProcess> Items, int? CpuSampleMs, DateTimeOffset? ObservedAt);

public enum DeviceProcessOrder { Cpu, Memory, Name }

public static class DeviceProcesses
{
    /// <summary>The screen refreshes every 5 s while it is on screen.</summary>
    public static readonly TimeSpan RefreshEvery = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Reads the reply; tolerant of missing or odd fields. An item without a
    /// usable PID is left out; a missing name falls back to the executable's
    /// file name. Null when the reply has no <c>items</c> list at all.
    /// </summary>
    public static DeviceProcessList? Parse(JsonNode? node)
    {
        if (node is not JsonObject root || root["items"] is not JsonArray items) return null;
        var list = new List<DeviceProcess>(items.Count);
        foreach (var entry in items)
        {
            if (entry is not JsonObject o) continue;
            if (Number(o["pid"]) is not { } pidValue || pidValue < 0 || pidValue != Math.Floor(pidValue)) continue;
            var pid = (long)pidValue;
            var exe = Text(o["exe"]);
            var name = Text(o["name"]);
            if (string.IsNullOrWhiteSpace(name)) name = string.IsNullOrWhiteSpace(exe) ? "" : FileName(exe);
            var cpu = Number(o["cpu"]) is { } c && c >= 0 ? Math.Min(c, 100) : (double?)null;
            var memory = Number(o["memory"]) is { } m && m >= 0 ? (ulong)m : (ulong?)null;
            var start = Number(o["startTime"]) is { } s && s > 0 ? (long)s : (long?)null;
            var user = Text(o["user"]);
            list.Add(new DeviceProcess(pid, name ?? "", exe, cpu, memory, string.IsNullOrWhiteSpace(user) ? null : user, start));
        }
        var sample = Number(root["cpuSampleMs"]) is { } ms && ms >= 0 ? (int)ms : (int?)null;
        DateTimeOffset? observed = Text(root["observedAt"]) is { } at
            && DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;
        return new DeviceProcessList(list, sample, observed);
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

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>The last part of a Windows or Unix path.</summary>
    private static string FileName(string path)
    {
        var cut = path.TrimEnd('/', '\\');
        var i = cut.LastIndexOfAny(['/', '\\']);
        return i >= 0 ? cut[(i + 1)..] : cut;
    }

    /// <summary>Processes whose name, user or PID contain <paramref name="query"/> (case-insensitive).</summary>
    public static IEnumerable<DeviceProcess> Filter(IEnumerable<DeviceProcess> items, string? query)
    {
        var q = (query ?? "").Trim();
        if (q.Length == 0) return items;
        return items.Where(p => p.Name.Contains(q, StringComparison.OrdinalIgnoreCase)
            || (p.User?.Contains(q, StringComparison.OrdinalIgnoreCase) ?? false)
            || p.Pid.ToString(CultureInfo.InvariantCulture).Contains(q, StringComparison.Ordinal));
    }

    /// <summary>CPU and memory: highest first (unknown last); name: A–Z. Ties by PID.</summary>
    public static List<DeviceProcess> Sort(IEnumerable<DeviceProcess> items, DeviceProcessOrder order) => order switch
    {
        DeviceProcessOrder.Memory => items.OrderBy(p => p.Memory is null).ThenByDescending(p => p.Memory ?? 0).ThenBy(p => p.Pid).ToList(),
        DeviceProcessOrder.Name => items.OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase).ThenBy(p => p.Pid).ToList(),
        _ => items.OrderBy(p => p.Cpu is null).ThenByDescending(p => p.Cpu ?? 0).ThenByDescending(p => p.Memory ?? 0).ThenBy(p => p.Pid).ToList(),
    };

    /// <summary>The rows shown: search, then order.</summary>
    public static List<DeviceProcess> View(IEnumerable<DeviceProcess> items, string? query, DeviceProcessOrder order) =>
        Sort(Filter(items, query), order);

    public static string OrderKey(DeviceProcessOrder order) => order switch
    {
        DeviceProcessOrder.Memory => "memory",
        DeviceProcessOrder.Name => "name",
        _ => "cpu",
    };

    public static DeviceProcessOrder ParseOrder(string? key) => key switch
    {
        "memory" => DeviceProcessOrder.Memory,
        "name" => DeviceProcessOrder.Name,
        _ => DeviceProcessOrder.Cpu,
    };

    public static string OrderName(DeviceProcessOrder order) => order switch
    {
        DeviceProcessOrder.Memory => L.T("Belleğe göre"),
        DeviceProcessOrder.Name => L.T("Ada göre"),
        _ => L.T("İşlemciye göre"),
    };

    /// <summary>The body of the kill request: that row's PID, start time and name.</summary>
    public static JsonObject KillBody(DeviceProcess p) => new()
    {
        ["pid"] = p.Pid,
        ["startTime"] = p.StartTime,
        ["name"] = p.Name.Length > 256 ? p.Name[..256] : p.Name,
    };

    // ---- texts ----

    /// <summary>"web-01 · Süreçler".</summary>
    public static string Title(string deviceName) => $"{deviceName} · {L.T("Süreçler")}";

    /// <summary>"%12,5" (one decimal), "—" when not known.</summary>
    public static string Cpu(double? percent, CultureInfo? culture = null) =>
        percent is { } p ? "%" + p.ToString("0.0", culture ?? L.Culture) : "—";

    /// <summary>"512 MB", "—" when not known.</summary>
    public static string Memory(ulong? bytes) => bytes is { } b ? Sizes.Bytes(b) : "—";

    public static string User(string? user) => string.IsNullOrWhiteSpace(user) ? "—" : user;

    /// <summary>"az önce", "3 sa önce" within a day; the local date and time after that; "—" when not known.</summary>
    public static string Started(long? startTime, DateTimeOffset now)
    {
        if (startTime is not { } s || s <= 0) return "—";
        DateTimeOffset at;
        try { at = DateTimeOffset.FromUnixTimeSeconds(s); }
        catch (ArgumentOutOfRangeException) { return "—"; }
        // A clock a little ahead of ours is still "az önce".
        if (at > now) return L.T("az önce");
        return now - at < TimeSpan.FromDays(1) ? FleetView.Ago(at, now) : at.ToLocalTime().ToString("g", L.Culture);
    }

    /// <summary>"42 süreç", or "8 / 42 süreç" while a search hides some.</summary>
    public static string Count(int shown, int total) =>
        shown == total ? L.F("{0} süreç", total) : L.F("{0} / {1} süreç", shown, total);

    /// <summary>The confirmation's question.</summary>
    public static string ConfirmEnd(DeviceProcess p) => L.F("{0} (PID {1}) ve alt süreçleri sonlandırılsın mı?", p.Name, p.Pid);

    /// <summary>Why the list could not be read, never empty.</summary>
    public static string ListError(Exception e) => e switch
    {
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı; süreçler okunamıyor."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Status: 403 } => L.T("Bu cihazın süreçlerini görme iznin yok."),
        GatewayException { Status: 422 } g => L.T("Süreçler okunamadı: ") + ServerText(g),
        GatewayException g => L.T("Süreçler okunamadı: ") + Detail(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => L.T("Süreçler okunamadı: ") + e.Message,
        _ => L.T("Süreçler okunamadı."),
    };

    /// <summary>The hint over the list when the device's agent cannot end a process safely (its Sonlandır buttons are off).</summary>
    public static string OldAgentHint => L.T("Bu cihazın ajanı eski; süreç sonlandırmak için ajanı güncelleyin.");

    /// <summary>Why ending failed: the server's own text (e.g. the PID was reused), never empty.</summary>
    public static string EndError(Exception e) => e switch
    {
        // The agent is too old to refuse a reused PID: the server's own sentence, never the code.
        GatewayException { Code: "agent_update_required" } g => g.ServerMessage is { } m && !string.IsNullOrWhiteSpace(m)
            ? m : L.T("Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin."),
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı; süreç sonlandırılamadı."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Status: 403 } => L.T("Bunun için yönetici veya sahip rolü gerekir"),
        GatewayException { Status: 422 } g => L.T("Süreç sonlandırılamadı: ") + ServerText(g),
        GatewayException g => L.T("Süreç sonlandırılamadı: ") + Detail(g),
        _ when !string.IsNullOrWhiteSpace(e.Message) => L.T("Süreç sonlandırılamadı: ") + e.Message,
        _ => L.T("Süreç sonlandırılamadı."),
    };

    /// <summary>A 422's <c>message</c> (else its <c>error</c>, the device's own sentence): shown as sent.</summary>
    private static string ServerText(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.ServerMessage) ? g.ServerMessage : !string.IsNullOrWhiteSpace(g.Code) ? g.Code : Detail(g);

    private static string Detail(GatewayException g) =>
        !string.IsNullOrWhiteSpace(g.Message) ? g.Message
        : g.Status > 0 ? "HTTP " + g.Status.ToString(CultureInfo.InvariantCulture) : g.Code;
}
