using System.Globalization;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

/// <summary>Green succeeded, red failed, orange may-have-run, grey did not run, blue in progress.</summary>
public enum OperationTone { Success, Failed, Attention, NotRun, InProgress }

/// <summary>Tümü / Dikkat gerektiren (UNKNOWN + INTERRUPTED) / Süren / Biten.</summary>
public enum OperationFilter { All, Attention, Running, Finished }

/// <summary>One approved operation of GET /api/operations (and, with the detail, its result and the server's explanation).</summary>
public sealed class OperationItem
{
    public string Id { get; set; } = "";
    /// <summary>A device GUID or an SSH target id (ssh-…); null when the device was removed.</summary>
    public string? DeviceId { get; set; }
    public string? DeviceName { get; set; }
    /// <summary>agent or ssh.</summary>
    public string TargetKind { get; set; } = "agent";
    public string ActionKind { get; set; } = "";
    public string Summary { get; set; } = "";
    public string State { get; set; } = "";
    public string? Error { get; set; }
    public string RequestedBy { get; set; } = "";
    public DateTimeOffset? CreatedAt { get; set; }
    public DateTimeOffset? UpdatedAt { get; set; }
    public DateTimeOffset? FinishedAt { get; set; }
    /// <summary>The detail's result, indented and bounded; null when absent (or not shown to a viewer).</summary>
    public string? Result { get; set; }
    /// <summary>The detail's explanation of the state, from the server.</summary>
    public string? Message { get; set; }

    public bool IsSsh => TargetKind == "ssh";
    public OperationTone Tone => Operations.Tone(State);
    public bool NeedsAttention => Operations.Attention.Contains(State);
}

/// <summary>The reply of GET /api/operations: newest first.</summary>
public sealed class OperationPage
{
    public List<OperationItem> Items { get; set; } = [];
    public DateTimeOffset? ObservedAt { get; set; }
}

/// <summary>
/// İşlemler (V2 B03): every approval-gated high-risk action and its delivery
/// state (docs/OPERATION_STATE_MACHINE.md). Reading, filters, the badge count
/// and the texts. Nothing here re-sends an operation: a retry of UNKNOWN or
/// INTERRUPTED needs a new approval.
/// </summary>
public static partial class Operations
{
    public const string Approved = "APPROVED";
    public const string Dispatched = "DISPATCHED";
    public const string Accepted = "ACCEPTED";
    public const string Running = "RUNNING";
    public const string Succeeded = "SUCCEEDED";
    public const string Failed = "FAILED";
    public const string Interrupted = "INTERRUPTED";
    public const string Unknown = "UNKNOWN";
    public const string NotExecutedProven = "NOT_EXECUTED_PROVEN";
    public const string Denied = "DENIED";

    public static readonly IReadOnlySet<string> InProgress = new HashSet<string> { Approved, Dispatched, Accepted, Running };
    public static readonly IReadOnlySet<string> Final = new HashSet<string> { Succeeded, Failed, Interrupted, NotExecutedProven, Denied };
    public static readonly IReadOnlySet<string> Attention = new HashSet<string> { Unknown, Interrupted };

    /// <summary>The list asks for this many of the newest operations; the filters apply to them.</summary>
    public const int Limit = 200;

    /// <summary>The result is shown up to this many characters (the server keeps at most 64 KiB).</summary>
    public const int ResultMaxChars = 64 * 1024;

    /// <summary>The open list reads again this often; the badge every 30 s.</summary>
    public static readonly TimeSpan OpenEvery = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan BadgeEvery = TimeSpan.FromSeconds(30);

    /// <summary>INTERRUPTED counts on the badge for this long after its last change (it is final; UNKNOWN until reconciled).</summary>
    public static readonly TimeSpan AttentionKeep = TimeSpan.FromDays(7);

    public static readonly OperationFilter[] Filters = [OperationFilter.All, OperationFilter.Attention, OperationFilter.Running, OperationFilter.Finished];

    [GeneratedRegex("^([0-9a-fA-F-]{36}|ssh-[0-9a-f]{24})$")]
    private static partial Regex DeviceFilterId();

    [GeneratedRegex("^[0-9a-fA-F-]{36}$")]
    private static partial Regex OperationId();

    public static OperationTone Tone(string state) => state switch
    {
        Succeeded => OperationTone.Success,
        Failed => OperationTone.Failed,
        Unknown or Interrupted => OperationTone.Attention,
        Approved or Dispatched or Accepted or Running => OperationTone.InProgress,
        // NOT_EXECUTED_PROVEN, DENIED and a state this app does not know yet.
        _ => OperationTone.NotRun,
    };

    /// <summary>UNKNOWN is neither running nor finished: it shows under Tümü and Dikkat gerektiren.</summary>
    public static bool Matches(string state, OperationFilter filter) => filter switch
    {
        OperationFilter.Attention => Attention.Contains(state),
        OperationFilter.Running => InProgress.Contains(state),
        OperationFilter.Finished => Final.Contains(state),
        _ => true,
    };

    public static List<OperationItem> Filter(IEnumerable<OperationItem> items, OperationFilter filter) =>
        items.Where(i => Matches(i.State, filter)).ToList();

    /// <summary>The count on Onaylar: UNKNOWN, and INTERRUPTED of the last <see cref="AttentionKeep"/>.</summary>
    public static int AttentionCount(IEnumerable<OperationItem> items, DateTimeOffset now) => items.Count(i =>
        i.State == Unknown || (i.State == Interrupted && now - (i.UpdatedAt ?? i.CreatedAt ?? DateTimeOffset.MinValue) <= AttentionKeep));

    /// <summary>"/api/operations?limit=200", with the device (a GUID or ssh-…) when given and valid.</summary>
    public static string ListPath(string? deviceId = null, int limit = Limit)
    {
        var path = "/api/operations?limit=" + Math.Clamp(limit, 1, 200).ToString(CultureInfo.InvariantCulture);
        return deviceId is { Length: > 0 } d && DeviceFilterId().IsMatch(d) ? path + "&deviceId=" + d.ToLowerInvariant() : path;
    }

    /// <summary>"/api/operations/{id}"; null for an id the server would refuse.</summary>
    public static string? ItemPath(string id) => OperationId().IsMatch(id) ? "/api/operations/" + id.ToLowerInvariant() : null;

    // ---- reading ----

    private static readonly JsonSerializerOptions Indented = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>()
        : node is JsonValue n && n.GetValueKind() == JsonValueKind.Number ? n.ToJsonString() : null;

    private static DateTimeOffset? Time(JsonNode? node) =>
        Str(node) is { } s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    private static string? NonEmpty(string? s) => string.IsNullOrEmpty(s) ? null : s;

    /// <summary>The result as the detail shows it: JSON indented, a plain string as it is, cut at <paramref name="max"/> characters.</summary>
    public static string? ResultText(JsonNode? node, int max = ResultMaxChars)
    {
        var text = node switch
        {
            null => null,
            JsonValue v when v.GetValueKind() == JsonValueKind.Null => null,
            JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
            _ => node.ToJsonString(Indented),
        };
        if (text is null) return null;
        return text.Length > max ? text[..max] + "\n…" : text;
    }

    public static OperationItem? Item(JsonNode? node)
    {
        if (node is not JsonObject o || NonEmpty(Str(o["id"])) is not { } id) return null;
        return new OperationItem
        {
            Id = id,
            DeviceId = NonEmpty(Str(o["deviceId"])),
            DeviceName = NonEmpty(Str(o["deviceName"])),
            TargetKind = Str(o["targetKind"]) ?? "agent",
            ActionKind = Str(o["actionKind"]) ?? "",
            Summary = Str(o["summary"]) ?? "",
            State = Str(o["state"]) ?? "",
            Error = NonEmpty(Str(o["error"])),
            RequestedBy = Str(o["requestedBy"]) ?? "",
            CreatedAt = Time(o["createdAt"]),
            UpdatedAt = Time(o["updatedAt"]),
            FinishedAt = Time(o["finishedAt"]),
            Result = o.ContainsKey("result") ? ResultText(o["result"]) : null,
            Message = NonEmpty(Str(o["message"])),
        };
    }

    public static OperationPage? Parse(string json) => JsonNode.Parse(json) is JsonObject o ? From(o) : null;

    /// <summary>GET /api/operations: newest first (the server's order, kept even if a reply is out of order).</summary>
    public static OperationPage From(JsonObject o) => new()
    {
        Items = (o["items"] as JsonArray ?? []).Select(Item).OfType<OperationItem>()
            .OrderByDescending(i => i.CreatedAt ?? DateTimeOffset.MinValue).ThenByDescending(i => i.Id, StringComparer.Ordinal).ToList(),
        ObservedAt = Time(o["observedAt"]),
    };

    /// <summary>GET /api/operations/{id}: {item:{…, result?, message}}.</summary>
    public static OperationItem? Detail(JsonObject o) => Item(o["item"]);

    // ---- texts ----

    public static string MenuText => L.T("İşlemler");

    public static string ButtonTip => L.T("Onaylanan yüksek riskli işlemler ve çalışıp çalışmadıkları");

    public static string Title(string? deviceName) => deviceName is { Length: > 0 } n ? L.F("İşlemler · {0}", n) : L.T("İşlemler");

    /// <summary>The entry on the approvals panel: "İşlemler", with the count when some need attention.</summary>
    public static string EntryText(int attention) => attention > 0 ? L.F("İşlemler ({0} dikkat gerektiriyor)", attention) : L.T("İşlemler");

    public static string FilterText(OperationFilter filter) => filter switch
    {
        OperationFilter.Attention => L.T("Dikkat gerektiren"),
        OperationFilter.Running => L.T("Süren"),
        OperationFilter.Finished => L.T("Biten"),
        _ => L.T("Tümü"),
    };

    public static string StateText(string state) => state switch
    {
        Approved => L.T("Onaylandı"),
        Dispatched => L.T("Gönderildi"),
        Accepted => L.T("Kabul edildi"),
        Running => L.T("Çalışıyor"),
        Succeeded => L.T("Başarılı"),
        Failed => L.T("Başarısız"),
        Interrupted => L.T("Yarıda kesildi"),
        Unknown => L.T("Belirsiz"),
        NotExecutedProven => L.T("Çalışmadı"),
        Denied => L.T("Reddedildi"),
        _ => state,
    };

    /// <summary>The warning under UNKNOWN, INTERRUPTED and NOT_EXECUTED_PROVEN; null for the others.</summary>
    public static string? Warning(string state) => state switch
    {
        Unknown => L.T("Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister."),
        Interrupted => L.T("Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister."),
        NotExecutedProven => L.T("Çalışmadı; onay iade edildi."),
        _ => null,
    };

    /// <summary>"Komut çalıştır (process_exec)"; the kind alone when the app has no label for it.</summary>
    public static string ActionText(string kind)
    {
        var label = Texts.KindLabel(kind);
        return label == kind || kind.Length == 0 ? kind : $"{label} ({kind})";
    }

    public static string RequestedByText(string who) => L.F("İsteyen: {0}", who);

    public static string Empty(bool filtered) => filtered ? L.T("Bu filtreye uyan işlem yok.") : L.T("Henüz onaylı işlem yok.");

    public static string Unsupported => L.T("Bu sunucu işlemleri henüz göstermiyor.");

    public static string NotFound => L.T("Bu işlem bulunamadı.");

    public static string NoResult => L.T("Kayıtlı sonuç yok ya da rolün sonucu göremiyor.");

    public static string UnknownDevice => L.T("Bilinmeyen cihaz");

    /// <summary>The detail's rows: label and value, in order; empty values left out.</summary>
    public static List<(string Label, string Value)> Fields(OperationItem item, DateTimeOffset now)
    {
        var rows = new List<(string, string)>
        {
            (L.T("Durum"), StateText(item.State)),
            (L.T("Cihaz veya sunucu"), string.Join(" · ", new[] { item.DeviceName, item.DeviceId }.OfType<string>()) is { Length: > 0 } d ? d : "–"),
            (L.T("İşlem"), ActionText(item.ActionKind)),
        };
        if (item.Summary.Length > 0) rows.Add((L.T("Özet"), item.Summary));
        if (item.RequestedBy.Length > 0) rows.Add((L.T("İsteyen"), item.RequestedBy));
        rows.Add((L.T("Oluşturuldu"), IncidentContexts.TimeText(item.CreatedAt, now)));
        rows.Add((L.T("Güncellendi"), IncidentContexts.TimeText(item.UpdatedAt, now)));
        if (item.FinishedAt is not null) rows.Add((L.T("Bitti"), IncidentContexts.TimeText(item.FinishedAt, now)));
        if (item.Error is { } e) rows.Add((L.T("Hata"), e));
        if (item.Message is { } m) rows.Add((L.T("Açıklama"), m));
        rows.Add((L.T("İşlem kimliği"), item.Id));
        return rows;
    }
}
