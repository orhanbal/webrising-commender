using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

/// <summary>Tümü / Onay bekleyen (PROPOSED) / Süren (APPROVED, RUNNING, VERIFYING) / Biten.</summary>
public enum RemediationFilter { All, Pending, Running, Finished }

/// <summary>One step's outcome as the worker wrote it (SKIPPED: not run because an earlier step stopped the run).</summary>
public sealed class RemediationStepResult
{
    public string State { get; set; } = "";
    public string? OperationId { get; set; }
    public string? Error { get; set; }
    public string? RunId { get; set; }
}

/// <summary>One step: a typed tool call with exact arguments and the AI's reason.</summary>
public sealed class RemediationStep
{
    public string Tool { get; set; } = "";
    /// <summary>The arguments as "key: value" pairs, in the server's order.</summary>
    public List<(string Key, string Value)> Args { get; set; } = [];
    public string Why { get; set; } = "";
    public string Risk { get; set; } = "";
    public RemediationStepResult? Result { get; set; }
}

public sealed class RemediationCheckResult
{
    public bool Ok { get; set; }
    public string Observed { get; set; } = "";
}

/// <summary>One read-only verification check run after the steps.</summary>
public sealed class RemediationCheck
{
    public string Kind { get; set; } = "";
    public List<(string Key, string Value)> Args { get; set; } = [];
    public string Expect { get; set; } = "";
    public RemediationCheckResult? Result { get; set; }
}

/// <summary>A proposal of GET /api/remediations; the detail (GET /api/remediations/{id}) fills the rest.</summary>
public sealed class RemediationItem
{
    public string Id { get; set; } = "";
    public string? DeviceId { get; set; }
    public string? DeviceName { get; set; }
    public string TargetKind { get; set; } = "agent";
    public string? AlertId { get; set; }
    public string Title { get; set; } = "";
    public string Risk { get; set; } = "";
    public string State { get; set; } = "";
    public string CreatedBy { get; set; } = "";
    public DateTimeOffset? CreatedAt { get; set; }
    public DateTimeOffset? ExpiresAt { get; set; }
    public string? DecidedBy { get; set; }
    public DateTimeOffset? FinishedAt { get; set; }

    // ---- the detail only ----
    public bool IsDetail { get; set; }
    public string Diagnosis { get; set; } = "";
    public List<RemediationStep> Steps { get; set; } = [];
    public List<RemediationCheck> Verify { get; set; } = [];
    public int? WaitSeconds { get; set; }
    /// <summary>sha256 of the steps the person sees; Onayla sends it back unchanged.</summary>
    public string? StepsHash { get; set; }
    public DateTimeOffset? DecidedAt { get; set; }
    public string? DecisionReason { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset? UpdatedAt { get; set; }
    public string? Error { get; set; }
    public string? Message { get; set; }
    /// <summary>The detail's canApprove: this person may approve (admin, in an app). An older server does not send it: true.</summary>
    public bool ViewerCanApprove { get; set; } = true;

    public bool IsSsh => TargetKind == "ssh";
    public OperationTone Tone => Remediations.Tone(State);
}

/// <summary>The reply of GET /api/remediations: newest first, and how many wait for a decision.</summary>
public sealed class RemediationPage
{
    public List<RemediationItem> Items { get; set; } = [];
    public int PendingCount { get; set; }
    /// <summary>An admin or owner signed in here: Onayla is shown. Missing (an older server): true.</summary>
    public bool CanApprove { get; set; } = true;
    public DateTimeOffset? ObservedAt { get; set; }
}

/// <summary>What the background read found worth a notification.</summary>
public sealed record RemediationNotice(RemediationItem Item, bool IsNew);

/// <summary>
/// Remembers the states of the proposals the app has seen, so a new proposal
/// and a run that ended each give one notification (the desktop app has no push).
/// The first read only remembers, except proposals younger than <see cref="Remediations.FreshFor"/>.
/// </summary>
public sealed class RemediationWatcher
{
    private readonly Dictionary<string, string> _states = new(StringComparer.Ordinal);
    private bool _primed;

    public void Reset()
    {
        _states.Clear();
        _primed = false;
    }

    public List<RemediationNotice> Apply(IEnumerable<RemediationItem> items, DateTimeOffset now)
    {
        var notices = new List<RemediationNotice>();
        foreach (var item in items)
        {
            var known = _states.TryGetValue(item.Id, out var before);
            _states[item.Id] = item.State;
            if (!known)
            {
                var fresh = now - (item.CreatedAt ?? DateTimeOffset.MinValue) <= Remediations.FreshFor;
                if (item.State == Remediations.Proposed && (_primed || fresh)) notices.Add(new(item, true));
            }
            else if (before != item.State && Remediations.Outcome.Contains(item.State))
            {
                notices.Add(new(item, false));
            }
        }
        _primed = true;
        return notices;
    }
}

/// <summary>
/// Öneriler (P6b, INF-23): multi-step fixes an AI proposed. Nothing runs until
/// a person approves the exact steps here (Onayla sends the stepsHash of the
/// detail on screen), whatever the device's trust level (docs/REMEDIATION.md).
/// Reading, filters, texts and the approve/reject/cancel bodies.
/// </summary>
public static partial class Remediations
{
    public const string Proposed = "PROPOSED";
    public const string Approved = "APPROVED";
    public const string Rejected = "REJECTED";
    public const string Expired = "EXPIRED";
    public const string Cancelled = "CANCELLED";
    public const string Running = "RUNNING";
    public const string Verifying = "VERIFYING";
    public const string Succeeded = "SUCCEEDED";
    public const string Failed = "FAILED";
    public const string Partial = "PARTIAL";
    public const string VerifyFailed = "VERIFY_FAILED";
    public const string Skipped = "SKIPPED";

    public static readonly IReadOnlySet<string> InProgress = new HashSet<string> { Approved, Running, Verifying };
    public static readonly IReadOnlySet<string> Final = new HashSet<string> { Rejected, Expired, Cancelled, Succeeded, Failed, Partial, VerifyFailed };
    /// <summary>A run ended: these get a notification.</summary>
    public static readonly IReadOnlySet<string> Outcome = new HashSet<string> { Succeeded, Failed, Partial, VerifyFailed };

    public static readonly RemediationFilter[] Filters = [RemediationFilter.All, RemediationFilter.Pending, RemediationFilter.Running, RemediationFilter.Finished];

    public const int Limit = 100;
    public const int ReasonMax = 500;
    public static readonly TimeSpan OpenEvery = TimeSpan.FromSeconds(5);
    public static readonly TimeSpan BadgeEvery = TimeSpan.FromSeconds(30);
    /// <summary>On the first read after sign-in only proposals this young are announced.</summary>
    public static readonly TimeSpan FreshFor = TimeSpan.FromMinutes(10);

    [GeneratedRegex("^[0-9a-fA-F-]{36}$")]
    private static partial Regex Uuid();

    [GeneratedRegex("^[0-9a-f]{64}$")]
    private static partial Regex Hash();

    public static OperationTone Tone(string state) => state switch
    {
        Succeeded => OperationTone.Success,
        Failed or VerifyFailed => OperationTone.Failed,
        Proposed or Partial => OperationTone.Attention,
        Approved or Running or Verifying => OperationTone.InProgress,
        _ => OperationTone.NotRun,
    };

    public static bool Matches(string state, RemediationFilter filter) => filter switch
    {
        RemediationFilter.Pending => state == Proposed,
        RemediationFilter.Running => InProgress.Contains(state),
        RemediationFilter.Finished => Final.Contains(state),
        _ => true,
    };

    public static List<RemediationItem> Filter(IEnumerable<RemediationItem> items, RemediationFilter filter) =>
        items.Where(i => Matches(i.State, filter)).ToList();

    [GeneratedRegex("^([0-9a-fA-F-]{36}|ssh-[0-9a-f]{24})$")]
    private static partial Regex DeviceFilterId();

    /// <summary>"/api/remediations?limit=100", with the device (a GUID or ssh-…) when given and valid (the device card's Öneriler).</summary>
    public static string ListPath(string? deviceId = null, int limit = Limit)
    {
        var path = "/api/remediations?limit=" + Math.Clamp(limit, 1, 200).ToString(CultureInfo.InvariantCulture);
        return deviceId is { Length: > 0 } d && DeviceFilterId().IsMatch(d) ? path + "&deviceId=" + d.ToLowerInvariant() : path;
    }

    /// <summary>canApprove of the list and the detail: only an explicit false hides Onayla (an older server sends none).</summary>
    public static bool Flag(JsonNode? node) => !(node is JsonValue v && v.GetValueKind() == JsonValueKind.False);

    public static string? ItemPath(string id) => Uuid().IsMatch(id) ? "/api/remediations/" + id.ToLowerInvariant() : null;

    /// <summary>approve, reject or cancel; null for an id or action the server would refuse.</summary>
    public static string? ActionPath(string id, string action) =>
        action is "approve" or "reject" or "cancel" && ItemPath(id) is { } p ? p + "/" + action : null;

    /// <summary>Onayla: possible while it waits and has not expired, with the hash of the steps on screen, for a person who may approve.</summary>
    public static bool CanApprove(RemediationItem item, DateTimeOffset now) =>
        item.ViewerCanApprove && item.State == Proposed && item.IsDetail && item.StepsHash is { } h && Hash().IsMatch(h) && (item.ExpiresAt is not { } e || e > now);

    public static bool CanReject(RemediationItem item, DateTimeOffset now) =>
        item.State == Proposed && (item.ExpiresAt is not { } e || e > now);

    /// <summary>İptal: before it starts or while it runs (the step in flight finishes; no later step starts).</summary>
    public static bool CanCancel(RemediationItem item) => item.State is Approved or Running;

    /// <summary>{"stepsHash":"…"} of exactly the detail the person looked at; null without one.</summary>
    public static JsonObject? ApproveBody(RemediationItem item) =>
        item.StepsHash is { } h && Hash().IsMatch(h) ? new JsonObject { ["stepsHash"] = h } : null;

    /// <summary>{} or {"reason":"…"} (trimmed, at most 500 characters).</summary>
    public static JsonObject RejectBody(string? reason)
    {
        var body = new JsonObject();
        if (reason?.Trim() is { Length: > 0 } r) body["reason"] = r.Length > ReasonMax ? r[..ReasonMax] : r;
        return body;
    }

    /// <summary>A step whose operation may have run (UNKNOWN / INTERRUPTED).</summary>
    public static bool StepUncertain(RemediationStep step) => step.Result?.State is Operations.Unknown or Operations.Interrupted;

    // ---- reading ----

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>()
        : node is JsonValue n && n.GetValueKind() == JsonValueKind.Number ? n.ToJsonString() : null;

    private static DateTimeOffset? Time(JsonNode? node) =>
        Str(node) is { } s && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var t) ? t : null;

    private static string? NonEmpty(string? s) => string.IsNullOrEmpty(s) ? null : s;

    /// <summary>A value as one line: a string as it is, anything else as compact JSON.</summary>
    public static string ValueText(JsonNode? node) => node switch
    {
        null => "null",
        JsonValue v when v.GetValueKind() == JsonValueKind.String => v.GetValue<string>(),
        _ => node.ToJsonString(),
    };

    public static List<(string Key, string Value)> Args(JsonNode? node) =>
        node is JsonObject o ? o.Select(p => (p.Key, ValueText(p.Value))).ToList() : [];

    /// <summary>"unit: nginx · action: restart".</summary>
    public static string ArgsText(IEnumerable<(string Key, string Value)> args) => string.Join(" · ", args.Select(a => $"{a.Key}: {a.Value}"));

    public static RemediationItem? Item(JsonNode? node)
    {
        if (node is not JsonObject o || NonEmpty(Str(o["id"])) is not { } id) return null;
        var item = new RemediationItem
        {
            Id = id,
            DeviceId = NonEmpty(Str(o["deviceId"])),
            DeviceName = NonEmpty(Str(o["deviceName"])),
            TargetKind = Str(o["targetKind"]) ?? "agent",
            AlertId = NonEmpty(Str(o["alertId"])),
            Title = Str(o["title"]) ?? "",
            Risk = Str(o["risk"]) ?? "",
            State = Str(o["state"]) ?? "",
            CreatedBy = Str(o["createdBy"]) ?? "",
            CreatedAt = Time(o["createdAt"]),
            ExpiresAt = Time(o["expiresAt"]),
            DecidedBy = NonEmpty(Str(o["decidedBy"])),
            FinishedAt = Time(o["finishedAt"]),
        };
        if (o["steps"] is JsonArray steps)
        {
            item.IsDetail = true;
            item.Diagnosis = Str(o["diagnosis"]) ?? "";
            item.Steps = steps.OfType<JsonObject>().Select(s => new RemediationStep
            {
                Tool = Str(s["tool"]) ?? "",
                Args = Args(s["args"]),
                Why = Str(s["why"]) ?? "",
                Risk = Str(s["risk"]) ?? "",
                Result = s["result"] is JsonObject r ? new RemediationStepResult
                {
                    State = Str(r["state"]) ?? "",
                    OperationId = NonEmpty(Str(r["operationId"])),
                    Error = NonEmpty(Str(r["error"])),
                    RunId = NonEmpty(Str(r["runId"])),
                } : null,
            }).ToList();
            item.Verify = (o["verify"] as JsonArray ?? []).OfType<JsonObject>().Select(c => new RemediationCheck
            {
                Kind = Str(c["kind"]) ?? "",
                Args = Args(c["args"]),
                Expect = Str(c["expect"]) ?? "",
                Result = c["result"] is JsonObject r ? new RemediationCheckResult
                {
                    Ok = r["ok"] is JsonValue ok && ok.GetValueKind() == JsonValueKind.True,
                    Observed = Str(r["observed"]) ?? "",
                } : null,
            }).ToList();
            item.WaitSeconds = o["waitSeconds"] is JsonValue w && w.GetValueKind() == JsonValueKind.Number ? w.GetValue<int>() : null;
            item.StepsHash = NonEmpty(Str(o["stepsHash"]));
            item.DecidedAt = Time(o["decidedAt"]);
            item.DecisionReason = NonEmpty(Str(o["decisionReason"]));
            item.StartedAt = Time(o["startedAt"]);
            item.UpdatedAt = Time(o["updatedAt"]);
            item.Error = NonEmpty(Str(o["error"]));
            item.Message = NonEmpty(Str(o["message"]));
        }
        return item;
    }

    public static RemediationPage? Parse(string json) => JsonNode.Parse(json) is JsonObject o ? From(o) : null;

    public static RemediationPage From(JsonObject o)
    {
        var items = (o["items"] as JsonArray ?? []).Select(Item).OfType<RemediationItem>()
            .OrderByDescending(i => i.CreatedAt ?? DateTimeOffset.MinValue).ThenByDescending(i => i.Id, StringComparer.Ordinal).ToList();
        var pending = o["pendingCount"] is JsonValue p && p.GetValueKind() == JsonValueKind.Number
            ? p.GetValue<int>() : items.Count(i => i.State == Proposed);
        return new RemediationPage { Items = items, PendingCount = pending, CanApprove = Flag(o["canApprove"]), ObservedAt = Time(o["observedAt"]) };
    }

    /// <summary>GET /api/remediations/{id} ({item:{…}, canApprove}) and the approve/reject/cancel replies ({item:{…}}).</summary>
    public static RemediationItem? Detail(JsonObject o)
    {
        if (Item(o["item"]) is not { } item) return null;
        item.ViewerCanApprove = Flag(o["canApprove"]);
        return item;
    }

    // ---- texts ----

    public static string MenuText => L.T("Öneriler");

    /// <summary>The window's title: every device, or one device opened from its card.</summary>
    public static string Title(string? deviceName) => deviceName is { Length: > 0 } n ? L.F("Öneriler · {0}", n) : L.T("Öneriler");

    /// <summary>The device card's entry.</summary>
    public static string DeviceButtonTip => L.T("Bu cihaz için yapay zekânın önerdiği düzeltmeler");

    public static string ButtonTip => L.T("Yapay zekânın önerdiği düzeltmeler: siz onaylamadan hiçbiri çalışmaz");

    /// <summary>The entry on the approvals panel, with the count of proposals that wait for a decision.</summary>
    public static string EntryText(int pending) => pending > 0 ? L.F("Öneriler ({0} onay bekliyor)", pending) : L.T("Öneriler");

    public static string FilterText(RemediationFilter filter) => filter switch
    {
        RemediationFilter.Pending => L.T("Onay bekleyen"),
        RemediationFilter.Running => L.T("Süren"),
        RemediationFilter.Finished => L.T("Biten"),
        _ => L.T("Tümü"),
    };

    public static string StateText(string state) => state switch
    {
        Proposed => L.T("Onay bekliyor"),
        Approved => L.T("Onaylandı"),
        Rejected => L.T("Reddedildi"),
        Expired => L.T("Süresi doldu"),
        Cancelled => L.T("İptal edildi"),
        Running => L.T("Çalışıyor"),
        Verifying => L.T("Doğrulanıyor"),
        Succeeded => L.T("Başarılı"),
        Failed => L.T("Başarısız"),
        Partial => L.T("Kısmen çalıştı"),
        VerifyFailed => L.T("Doğrulama başarısız"),
        _ => state,
    };

    /// <summary>A step's state: the operation states, and Atlandı for a step that never ran.</summary>
    public static string StepStateText(string state) => state == Skipped ? L.T("Atlandı") : Operations.StateText(state);

    public static string RiskText(string risk) => risk switch
    {
        "low" => L.T("Düşük risk"),
        "medium" => L.T("Orta risk"),
        "high" => L.T("Yüksek risk"),
        _ => risk,
    };

    public static string ToolText(string tool) => tool switch
    {
        "service_action" => L.T("Servis işlemi"),
        "docker_container_action" => L.T("Konteyner işlemi"),
        "server_restart_owner" => L.T("Sahip süreci yeniden başlat"),
        "server_process_signal" => L.T("Sürece sinyal"),
        "server_cleanup_run" => L.T("Sunucu temizliği"),
        "process_kill" => L.T("Süreci sonlandır"),
        "fs_delete" => L.T("Dosya sil"),
        "scheduled_task_run_now" => L.T("Zamanlanmış görevi şimdi çalıştır"),
        "machine_power" => L.T("Makineyi yeniden başlat"),
        _ => tool,
    };

    public static string CheckText(string kind) => kind switch
    {
        "service_active" => L.T("Servis durumu"),
        "container_running" => L.T("Konteyner çalışıyor mu"),
        "disk_below" => L.T("Disk doluluğu sınırın altında mı"),
        "endpoint_ok" => L.T("Uç nokta yanıt veriyor mu"),
        "alert_resolved" => L.T("Alarm düzeldi mi"),
        "metric_below" => L.T("Ölçüm sınırın altında mı"),
        _ => kind,
    };

    /// <summary>The warning of a run that did not end well; null for the others.</summary>
    public static string? Warning(RemediationItem item)
    {
        var text = item.State switch
        {
            Partial => L.T("Bazı adımlar çalıştı ya da çalışmış olabilir; kalan adımlar çalışmadı. Cihazı kontrol edin; hiçbir şey kendiliğinden yeniden denenmez."),
            VerifyFailed => L.T("Adımlar çalıştı ama bir doğrulama geçmedi. Hiçbir şey kendiliğinden yeniden denenmez; sonuçlara bakın."),
            Failed => L.T("Bir adım başarısız oldu; kalan adımlar çalışmadı. Hiçbir şey yeniden denenmez."),
            _ => null,
        };
        if (item.Steps.Any(StepUncertain))
        {
            var uncertain = L.T("Bir adımın sonucu belirsiz: çalışmış olabilir. Cihazı kontrol edin.");
            text = text is null ? uncertain : text + " " + uncertain;
        }
        return text;
    }

    /// <summary>Under a waiting proposal: what Onayla means.</summary>
    /// <summary>Under a waiting proposal, for a person who may not approve (operator): no Onayla.</summary>
    public static string AdminOnlyText => L.T("Öneriyi yalnız yönetici onaylayabilir; siz reddedebilirsiniz.");

    public static string PendingHint => L.T("Onaylarsanız aşağıdaki adımlar sırayla, tam olarak gösterildiği gibi çalışır. Cihaz tam güvende olsa da bu onay gerekir.");

    public static string Empty(bool filtered) => filtered ? L.T("Bu filtreye uyan öneri yok.") : L.T("Henüz yapay zekâ önerisi yok.");

    public static string Unsupported => L.T("Bu sunucu önerileri henüz göstermiyor.");

    public static string ProposedByText(string who) => L.F("Öneren: {0}", who);

    public static string ExpiresText(DateTimeOffset? expiresAt, DateTimeOffset now) =>
        expiresAt is { } e && e > now ? L.F("Son onay: {0}", IncidentContexts.TimeText(e, now)) : L.T("Süresi doldu");

    /// <summary>"1. Servis işlemi — unit: nginx · action: restart (Orta risk)", one line per step.</summary>
    public static string StepLine(RemediationStep step, int index)
    {
        var line = $"{index + 1}. {ToolText(step.Tool)}";
        if (step.Args.Count > 0) line += " — " + ArgsText(step.Args);
        if (step.Risk.Length > 0) line += $" ({RiskText(step.Risk)})";
        return line;
    }

    /// <summary>The confirmation of Onayla: the steps, exactly as they will run.</summary>
    public static string ConfirmText(RemediationItem item)
    {
        var lines = new List<string> { L.F("Şu {0} adım sırayla çalışacak:", item.Steps.Count) };
        lines.AddRange(item.Steps.Select(StepLine));
        if (item.Verify.Count > 0) lines.Add(L.F("Ardından {0} doğrulama yapılacak.", item.Verify.Count));
        lines.Add(L.T("Hiçbir adım kendiliğinden yeniden denenmez."));
        return string.Join("\n", lines);
    }

    public static string CheckLine(RemediationCheck check)
    {
        var line = CheckText(check.Kind);
        if (check.Args.Count > 0) line += " — " + ArgsText(check.Args);
        if (check.Expect.Length > 0) line += " · " + L.F("beklenen: {0}", check.Expect);
        return line;
    }

    /// <summary>The notification: a new proposal, or how a run ended.</summary>
    public static (string Title, string Text) Notification(RemediationNotice notice)
    {
        var item = notice.Item;
        var place = item.DeviceName ?? Operations.UnknownDevice;
        var title = notice.IsNew ? L.F("Yapay zekâ önerisi onay bekliyor · {0}", place) : $"{StateText(item.State)} · {place}";
        return (title, item.Title);
    }

    /// <summary>The server's refusal in words.</summary>
    public static string ErrorText(Exception e) => e switch
    {
        GatewayException { Status: 404, Code.Length: 0 } => Unsupported,
        GatewayException { Code: "remediation_not_found" } => L.T("Bu öneri bulunamadı."),
        GatewayException { Code: "remediation_expired" } => L.T("Önerinin süresi doldu; hiçbir şey çalışmadı."),
        GatewayException { Code: "remediation_not_pending" } => L.T("Bu öneri artık onay beklemiyor; başka biri karar vermiş olabilir."),
        GatewayException { Code: "steps_hash_mismatch" } => L.T("Adımlar siz bakarken değişti; hiçbir şey çalışmadı. Güncel adımlara bakıp yeniden karar verin."),
        GatewayException { Code: "remediation_not_cancellable" } => L.T("Bu öneri artık iptal edilemez."),
        GatewayException { Code: "human_approval_required" } => L.T("Bunu yalnız oturum açmış bir kişi uygulamadan yapabilir."),
        GatewayException { Code: "forbidden" } or GatewayException { Status: 403 } => L.T("Rolün buna yetmiyor: onay için yönetici, ret ve iptal için operatör rolü gerekir."),
        GatewayException g => g.Message,
        _ => L.T("Öneriler şu an okunamadı."),
    };
}

/// <summary>
/// The device's operation journal (P6b): "corrupt" blocks new high-risk actions
/// until a person resets it here ("Günlüğü sıfırla"). Absent: an older agent.
/// </summary>
public static partial class OperationJournal
{
    public const string Ok = "ok";
    public const string Corrupt = "corrupt";

    [GeneratedRegex("^[0-9a-fA-F-]{36}$")]
    private static partial Regex Uuid();

    public static bool IsCorrupt(string? state) => state == Corrupt;

    public static string? ResetPath(string deviceId) =>
        Uuid().IsMatch(deviceId) ? $"/api/devices/{deviceId.ToLowerInvariant()}/operation-journal/reset" : null;

    public static string WarningText => L.T("İşlem günlüğü bozuk");

    public static string WarningHelp => L.T("Bu cihaz yüksek riskli yeni işlemleri, günlüğü sıfırlanana kadar reddeder.");

    public static string ButtonText => L.T("Günlüğü sıfırla");

    public static string ConfirmTitle(string device) => L.F("{0} işlem günlüğü sıfırlansın mı?", device);

    public static string ConfirmText => L.T("Bozuk günlük dosyası silinmez, yanına taşınır (en son üçü saklanır) ve yeni, boş bir günlük başlar. Eski işlemlerin kaydı bu cihazda artık okunmaz; yeniden oynatma korumasına dokunulmaz. Sıfırlamadan önce bozulmanın nedenine (dolu disk, ani kapanma) bakmanız iyi olur.");

    public static string Done => L.T("İşlem günlüğü sıfırlandı.");

    public static string ErrorText(Exception e) => e switch
    {
        GatewayException { Code: "agent_update_required" } => L.T("Bu cihazın ajanı günlüğü sıfırlayamıyor; önce ajanı güncelleyin."),
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı; çevrimiçi olunca yeniden deneyin."),
        GatewayException { Code: "journal_not_corrupt" } => L.T("Günlük zaten sağlam; sıfırlamaya gerek yok."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Code: "human_approval_required" } => L.T("Bunu yalnız oturum açmış bir kişi uygulamadan yapabilir."),
        GatewayException { Status: 403 } => L.T("Rolün buna yetmiyor: operatör rolü gerekir."),
        GatewayException { Status: 422, Code: { Length: > 0 } detail } => L.F("Günlük sıfırlanamadı: {0}", detail),
        GatewayException g => g.Message,
        _ => L.T("Günlük sıfırlanamadı."),
    };
}
