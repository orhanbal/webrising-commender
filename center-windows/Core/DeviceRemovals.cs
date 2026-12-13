using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

/// <summary>One AI proposal to remove a stale device record (GET /api/device-removals).</summary>
public sealed class DeviceRemovalItem
{
    public string Id { get; set; } = "";
    public string DeviceId { get; set; } = "";
    public string? DeviceName { get; set; }
    public string? Hostname { get; set; }
    public string? Platform { get; set; }
    public DateTimeOffset? LastSeenAt { get; set; }
    public bool Online { get; set; }
    public string Reason { get; set; } = "";
    public string CreatedBy { get; set; } = "";
    public string State { get; set; } = "";
    public DateTimeOffset? CreatedAt { get; set; }
    public DateTimeOffset? ExpiresAt { get; set; }
    public string? DecidedBy { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }
    public string? DecisionReason { get; set; }
}

/// <summary>The reply of GET /api/device-removals: open ones first, whether this person may approve.</summary>
public sealed class DeviceRemovalPage
{
    public List<DeviceRemovalItem> Items { get; set; } = [];
    public int PendingCount { get; set; }
    /// <summary>An admin or owner signed in here: "Onayla ve kaldır" is shown (hidden otherwise, never a 403).</summary>
    public bool CanApprove { get; set; }

    public static DeviceRemovalPage Empty => new();
}

/// <summary>New proposals since the last read, for one notification each (the desktop app has no push).</summary>
public sealed class DeviceRemovalWatcher
{
    private readonly HashSet<string> _seen = new(StringComparer.Ordinal);
    private bool _primed;

    public void Reset()
    {
        _seen.Clear();
        _primed = false;
    }

    public List<DeviceRemovalItem> Apply(IEnumerable<DeviceRemovalItem> items, DateTimeOffset now)
    {
        var fresh = new List<DeviceRemovalItem>();
        foreach (var item in items)
        {
            if (!_seen.Add(item.Id)) continue;
            var young = now - (item.CreatedAt ?? DateTimeOffset.MinValue) <= Remediations.FreshFor;
            if (item.State == DeviceRemovals.Proposed && (_primed || young)) fresh.Add(item);
        }
        _primed = true;
        return fresh;
    }
}

/// <summary>
/// AI device-removal proposals (docs/DEVICE_IDENTITY.md): an AI may propose
/// removing a device record that has been offline for a while; nothing is
/// removed until an admin presses "Onayla ve kaldır" here (after a
/// confirmation). The server checks again that the device is offline. Shown
/// in Öneriler above the remediation proposals.
/// </summary>
public static partial class DeviceRemovals
{
    public const string Proposed = "PROPOSED";
    public const string Removed = "REMOVED";
    public const string Rejected = "REJECTED";
    public const string Expired = "EXPIRED";

    public const string ListPath = "/api/device-removals";

    [GeneratedRegex("^[0-9a-fA-F-]{36}$")]
    private static partial Regex Uuid();

    /// <summary>approve or reject; null for an id or action the server would refuse.</summary>
    public static string? ActionPath(string id, string action) =>
        action is "approve" or "reject" && Uuid().IsMatch(id) ? $"{ListPath}/{id.ToLowerInvariant()}/{action}" : null;

    /// <summary>Waiting for a decision and not expired.</summary>
    public static bool IsPending(DeviceRemovalItem item, DateTimeOffset now) =>
        item.State == Proposed && (item.ExpiresAt is not { } e || e > now);

    public static List<DeviceRemovalItem> Pending(IEnumerable<DeviceRemovalItem> items, DateTimeOffset now) =>
        items.Where(i => IsPending(i, now)).ToList();

    // ---- reading ----

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    private static DateTimeOffset? Time(JsonNode? node) =>
        Str(node) is { } s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    private static string? NonEmpty(string? s) => string.IsNullOrEmpty(s) ? null : s;

    public static DeviceRemovalItem? Item(JsonNode? node)
    {
        if (node is not JsonObject o || NonEmpty(Str(o["id"])) is not { } id || NonEmpty(Str(o["deviceId"])) is not { } deviceId) return null;
        return new DeviceRemovalItem
        {
            Id = id,
            DeviceId = deviceId,
            DeviceName = NonEmpty(Str(o["deviceName"])),
            Hostname = NonEmpty(Str(o["hostname"])),
            Platform = NonEmpty(Str(o["platform"])),
            LastSeenAt = Time(o["lastSeenAt"]),
            Online = o["online"] is JsonValue on && on.GetValueKind() == JsonValueKind.True,
            Reason = Str(o["reason"]) ?? "",
            CreatedBy = Str(o["createdBy"]) ?? "",
            State = Str(o["state"]) ?? "",
            CreatedAt = Time(o["createdAt"]),
            ExpiresAt = Time(o["expiresAt"]),
            DecidedBy = NonEmpty(Str(o["decidedBy"])),
            DecidedAt = Time(o["decidedAt"]),
            DecisionReason = NonEmpty(Str(o["decisionReason"])),
        };
    }

    public static DeviceRemovalPage From(JsonObject o)
    {
        var items = (o["items"] as JsonArray ?? []).Select(Item).OfType<DeviceRemovalItem>().ToList();
        var pending = o["pendingCount"] is JsonValue p && p.GetValueKind() == JsonValueKind.Number
            ? p.GetValue<int>() : items.Count(i => i.State == Proposed);
        return new DeviceRemovalPage
        {
            Items = items,
            PendingCount = pending,
            CanApprove = o["canApprove"] is JsonValue c && c.GetValueKind() == JsonValueKind.True,
        };
    }

    public static DeviceRemovalPage? Parse(string json) => JsonNode.Parse(json) is JsonObject o ? From(o) : null;

    /// <summary>{} or {"reason":"…"} (trimmed, at most 500 characters).</summary>
    public static JsonObject RejectBody(string? reason) => Remediations.RejectBody(reason);

    // ---- texts ----

    public static string SectionTitle => L.T("Cihaz kaldırma önerileri");

    public static string ApproveButton => L.T("Onayla ve kaldır");

    public static string Name(DeviceRemovalItem item) => item.DeviceName ?? item.Hostname ?? Operations.UnknownDevice;

    /// <summary>"Son görülme: 14:30", or "Hiç bağlanmadı".</summary>
    public static string LastSeenText(DeviceRemovalItem item, DateTimeOffset now) =>
        item.LastSeenAt is { } seen ? L.F("Son görülme: {0}", IncidentContexts.TimeText(seen, now)) : L.T("Hiç bağlanmadı");

    public static string ConfirmTitle(DeviceRemovalItem item) => L.F("{0} kaldırılsın mı?", Name(item));

    public static string ConfirmText => L.T("Bu cihaz kaydı kaldırılır: erişimi iptal edilir, geçmişi denetim kaydında kalır. Cihaz bu arada yeniden bağlandıysa kaldırılmaz.");

    public static string RemovedText => L.T("Cihaz kaldırıldı.");

    public static string RejectedText => L.T("Öneri reddedildi; cihaz kaldırılmadı.");

    /// <summary>Under the buttons for someone who may not approve (an operator or viewer).</summary>
    public static string AdminOnlyText => L.T("Kaldırmayı yalnız yönetici onaylayabilir.");

    public static string NotificationTitle(DeviceRemovalItem item) => L.F("Yapay zekâ bir cihazın kaldırılmasını öneriyor · {0}", Name(item));

    public static string ErrorText(Exception e) => e switch
    {
        GatewayException { Code: "device_online" } => L.T("Bu cihaz yeniden bağlandı; kaldırılmadı."),
        GatewayException { Code: "human_approval_required" } => L.T("Bunu yalnız oturum açmış bir kişi uygulamadan yapabilir."),
        GatewayException { Status: 403 } => L.T("Kaldırmayı yalnız yönetici onaylayabilir."),
        GatewayException g => g.Message,
        _ => L.T("Öneriler şu an okunamadı."),
    };
}
