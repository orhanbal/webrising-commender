using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

// "Yapay zekâ yetkileri" (docs/AI_PERMISSIONS.md) in the app, never the web
// panel: trust level with an optional time limit, run as user/root, the
// safety net and the command allowlist of an agent device
// (/api/devices/{id}/…) or a shared SSH server (/api/ssh-targets/{target_id}/…).
// The window is App/AiPermissionsWindow.cs; the rules (what changed, when the
// password is needed, the requests, the error texts) are here and tested.
// The texts follow the web dialog gateway/ui/src/pages/AiPermissions.tsx.

public enum AiPermissionKind { Device, Ssh }

/// <summary>A saved SSH server shared with remote AI through one of the person's computers (GET /api/ssh-targets).</summary>
public sealed class SshTarget
{
    [JsonPropertyName("target_id")] public string TargetId { get; set; } = "";
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    [JsonPropertyName("center_id")] public string? CenterId { get; set; }
    [JsonPropertyName("center_name")] public string? CenterName { get; set; }
    [JsonPropertyName("online")] public bool Online { get; set; }
    /// <summary>"readonly" or "approval".</summary>
    [JsonPropertyName("preset")] public string? Preset { get; set; }
    /// <summary>"never" or "sudoers".</summary>
    [JsonPropertyName("sudo")] public string? Sudo { get; set; }
    [JsonPropertyName("trust_level")] public string? TrustLevel { get; set; }
    [JsonPropertyName("trust_full_until")] public DateTimeOffset? TrustFullUntil { get; set; }
    [JsonPropertyName("run_as")] public string? RunAs { get; set; }
    [JsonPropertyName("root_capable")] public bool? RootCapable { get; set; }
    [JsonPropertyName("safety_net")] public bool? SafetyNet { get; set; }
    [JsonPropertyName("safety_net_allow_power")] public bool? SafetyNetAllowPower { get; set; }
}

/// <summary>One allowed command (a prefix that runs without approval on the standard level).</summary>
public sealed record AllowlistEntry(string Id, string Pattern);

/// <summary>What the screen edits, as the server has it now.</summary>
public sealed record AiPermissionSubject(
    AiPermissionKind Kind, string Id, string Name, string Trust, DateTimeOffset? FullUntil,
    bool Root, bool RootCapable, bool SafetyNet, bool AllowPower,
    bool AgentRoot = false, string? Preset = null, string? CenterName = null, string? Platform = null)
{
    public bool IsSsh => Kind == AiPermissionKind.Ssh;

    public static AiPermissionSubject From(Device d) => new(
        AiPermissionKind.Device, d.Id, d.Name, AiPermissions.NormalizeTrust(d.TrustLevel), d.TrustFullUntil,
        d.RunAs == "root", d.RootCapable == true, d.SafetyNet != false, d.SafetyNetAllowPower == true,
        AgentRoot: d.AgentRoot == true, Platform: d.Platform);

    public static AiPermissionSubject From(SshTarget t) => new(
        AiPermissionKind.Ssh, t.TargetId, t.Name, AiPermissions.NormalizeTrust(t.TrustLevel), t.TrustFullUntil,
        t.RunAs == "root", t.RootCapable ?? t.Sudo == "sudoers", t.SafetyNet != false, t.SafetyNetAllowPower == true,
        Preset: t.Preset, CenterName: t.CenterName);
}

/// <summary>
/// The choices on the screen. <paramref name="Duration"/>: an index into
/// <see cref="AiPermissions.Durations"/>, or null to keep the time limit of a
/// subject already on full trust (a raise to full without a choice is 1 hour).
/// </summary>
public sealed record AiPermissionDraft(string Trust, int? Duration, bool Root, bool SafetyNet, bool AllowPower)
{
    /// <summary>The screen as it opens: what the server has.</summary>
    public static AiPermissionDraft Of(AiPermissionSubject s) => new(s.Trust, null, s.Root, s.SafetyNet, s.AllowPower);
}

/// <summary>One request of a save: method, path and JSON body.</summary>
public sealed record AiPermissionRequest(string Method, string Path, JsonObject Body);

public static class AiPermissions
{
    public const string Strict = "strict";
    public const string Standard = "standard";
    public const string Full = "full";
    public static readonly string[] Levels = [Strict, Standard, Full];

    /// <summary>The longest allowed command the server takes.</summary>
    public const int MaxPattern = 512;

    /// <summary>What the person on a Linux machine runs once so root can be turned on.</summary>
    public const string RootInstallCommand = "curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root";

    /// <summary>Full trust durations in minutes; null: no limit.</summary>
    public static readonly int?[] Durations = [60, 240, 1440, 10080, null];

    public static string DurationLabel(int index) => Durations[index] switch
    {
        60 => L.T("1 saat"),
        240 => L.T("4 saat"),
        1440 => L.T("24 saat"),
        10080 => L.T("7 gün"),
        _ => L.T("Süre sınırı yok"),
    };

    /// <summary>"strict", "standard" or "full"; anything else (missing) is standard.</summary>
    public static string NormalizeTrust(string? level) => level is Strict or Full ? level : Standard;

    private static int Rank(string level) => level switch { Strict => 0, Full => 2, _ => 1 };

    // ---- the rules ----

    /// <summary>The highlighted duration: the choice, else none on a subject already on full, else 1 hour.</summary>
    public static int? DurationIndex(AiPermissionSubject s, AiPermissionDraft d) =>
        d.Duration ?? (s.Trust == Full ? null : 0);

    public static bool SendsTrust(AiPermissionSubject s, AiPermissionDraft d) =>
        d.Trust != s.Trust || (d.Trust == Full && d.Duration is not null);

    public static bool RunAsChanged(AiPermissionSubject s, AiPermissionDraft d) => d.Root != s.Root;

    public static bool SafetyChanged(AiPermissionSubject s, AiPermissionDraft d) =>
        d.SafetyNet != s.SafetyNet || d.AllowPower != s.AllowPower;

    public static bool Changed(AiPermissionSubject s, AiPermissionDraft d) =>
        SendsTrust(s, d) || RunAsChanged(s, d) || SafetyChanged(s, d);

    private static bool TrustWidens(AiPermissionSubject s, AiPermissionDraft d) =>
        SendsTrust(s, d) && (d.Trust == Full || Rank(d.Trust) > Rank(s.Trust));

    private static bool SafetyWidens(AiPermissionSubject s, AiPermissionDraft d) =>
        (!d.SafetyNet && s.SafetyNet) || (d.AllowPower && !s.AllowPower);

    /// <summary>
    /// Widening needs the current password (the app signs in as a Center, so
    /// every trust raise does, strict → standard too): a raise or a new full
    /// duration, run as root, the safety net off, shutdown/reboot allowed.
    /// Narrowing needs none.
    /// </summary>
    public static bool NeedsPassword(AiPermissionSubject s, AiPermissionDraft d) =>
        TrustWidens(s, d) || (d.Root && !s.Root) || SafetyWidens(s, d);

    public static bool CanSave(AiPermissionSubject s, AiPermissionDraft d, string? password, bool busy = false) =>
        !busy && Changed(s, d) && (!NeedsPassword(s, d) || !string.IsNullOrEmpty(password));

    /// <summary>The base path of the subject's routes; null for an id the routes would never take.</summary>
    public static string? BasePath(AiPermissionKind kind, string id) => kind switch
    {
        AiPermissionKind.Ssh when IsSshTargetId(id) => "/api/ssh-targets/" + id,
        AiPermissionKind.Device when Guid.TryParse(id, out var g) => $"/api/devices/{g:D}",
        _ => null,
    };

    public static string? BasePath(AiPermissionSubject s) => BasePath(s.Kind, s.Id);

    public static bool IsSshTargetId(string? id) => id is not null && Regex.IsMatch(id, "^ssh-[0-9a-f]{24}$");

    /// <summary>
    /// The requests of one save, narrowing ones first (so a refused widening
    /// leaves nothing wider than before). The password, when given, goes with
    /// every request.
    /// </summary>
    public static List<AiPermissionRequest> Requests(AiPermissionSubject s, AiPermissionDraft d, string? password)
    {
        var path = BasePath(s) ?? throw new ArgumentException("invalid id", nameof(s));
        var list = new List<(AiPermissionRequest Request, bool Widens)>();
        JsonObject Body(JsonObject body)
        {
            if (!string.IsNullOrEmpty(password)) body["currentPassword"] = password;
            return body;
        }
        if (SendsTrust(s, d))
        {
            var body = new JsonObject { ["level"] = d.Trust };
            if (d.Trust == Full && DurationIndex(s, d) is { } i && Durations[i] is { } minutes) body["minutes"] = minutes;
            list.Add((new("PUT", path + "/trust", Body(body)), TrustWidens(s, d)));
        }
        if (RunAsChanged(s, d))
            list.Add((new("PUT", path + "/run-as", Body(new JsonObject { ["runAs"] = d.Root ? "root" : "user" })), d.Root));
        if (SafetyChanged(s, d))
            list.Add((new("PUT", path + "/safety-net", Body(new JsonObject { ["enabled"] = d.SafetyNet, ["allowPower"] = d.AllowPower })), SafetyWidens(s, d)));
        return list.Where(r => !r.Widens).Concat(list.Where(r => r.Widens)).Select(r => r.Request).ToList();
    }

    // ---- the command allowlist ----

    /// <summary>"Ekle" works with a command and the password (adding widens).</summary>
    public static bool CanAdd(string? pattern, string? password) =>
        !string.IsNullOrWhiteSpace(pattern) && pattern.Trim().Length <= MaxPattern && !string.IsNullOrEmpty(password);

    public static AiPermissionRequest AddRequest(AiPermissionSubject s, string pattern, string password) =>
        new("POST", (BasePath(s) ?? throw new ArgumentException("invalid id", nameof(s))) + "/command-allowlist",
            new JsonObject { ["pattern"] = pattern.Trim(), ["currentPassword"] = password });

    /// <summary>Null for an entry id the route would never take.</summary>
    public static string? RemovePath(AiPermissionSubject s, string entryId) =>
        BasePath(s) is { } path && Guid.TryParse(entryId, out var g) ? $"{path}/command-allowlist/{g:D}" : null;

    /// <summary>The list in <c>{ items: [{ id, pattern, created_at }] }</c>; odd items are left out.</summary>
    public static List<AllowlistEntry> ParseAllowlist(JsonNode? node)
    {
        var list = new List<AllowlistEntry>();
        if (node?["items"] is not JsonArray items) return list;
        foreach (var item in items)
        {
            if (item is not JsonObject o) continue;
            if (Text(o["id"]) is not { Length: > 0 } id || Text(o["pattern"]) is not { Length: > 0 } pattern) continue;
            list.Add(new AllowlistEntry(id, pattern));
        }
        return list;
    }

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    // ---- errors ----

    /// <summary>What went wrong, in the person's words; never empty.</summary>
    public static string Error(Exception e) => e switch
    {
        GatewayException { Status: 403, Code: "reauthentication_failed" } => L.T("Şifre yanlış ya da gerekli."),
        GatewayException { Status: 403, Code: "forbidden" } => L.T("Bu işlem için yönetici yetkisi gerekir."),
        GatewayException { Code: "pattern_not_allowed" } => L.T("Bu komut eklenemez."),
        GatewayException { Code: "pattern_exists" } => L.T("Bu komut zaten listede."),
        GatewayException { Code: "allowlist_full" } => L.T("Liste dolu."),
        GatewayException { Kind: GatewayErrorKind.Http, ServerMessage: { Length: > 0 } m } => m,
        _ when !string.IsNullOrWhiteSpace(e.Message) => e.Message,
        _ => L.T("İşlem yapılamadı."),
    };

    // ---- SSH targets of saved hosts ----

    /// <summary>The gateway's id of a saved host published by connector <paramref name="centerId"/>: "ssh-" + sha256("center:host")[..24].</summary>
    public static string TargetId(string centerId, string hostId)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"{centerId}:{hostId}"));
        return "ssh-" + Convert.ToHexString(hash).ToLowerInvariant()[..24];
    }

    /// <summary>
    /// The SSH target of a saved host shared with remote AI: its connector
    /// (this computer's Center id for "this-computer"); null when it is not
    /// shared remotely or the connector is not known.
    /// </summary>
    public static string? TargetIdFor(CoreHost host, string? myCenterId)
    {
        var access = AiAccessRules.Of(host);
        if (!access.Remote) return null;
        var center = access.Connector == AiAccess.ThisComputer || string.IsNullOrWhiteSpace(access.Connector) ? myCenterId : access.Connector;
        return string.IsNullOrWhiteSpace(center) ? null : TargetId(center, host.Id);
    }

    // ---- texts ----

    /// <summary>"Yapay zekâ yetkileri — web-01".</summary>
    public static string Title(string name) => $"{L.T("Yapay zekâ yetkileri")} — {name}";

    public static string Description(AiPermissionSubject s) => s.IsSsh
        ? L.F("Yapay zekânın bu SSH sunucusunda ne yapabileceğini seç. Sunucuya şu bilgisayar üzerinden erişilir: {0}. Bu ayarları yapay zekâ istemcileri değiştiremez.", s.CenterName ?? "—")
        : L.T("Yapay zekânın bu cihazda ne yapabileceğini seç. Bu ayarları yalnızca yöneticiler değiştirebilir; yapay zekâ istemcileri değiştiremez.");

    public static string TrustTitle(string level) => NormalizeTrust(level) switch
    {
        Strict => L.T("Sıkı"),
        Full => L.T("Tam"),
        _ => L.T("Standart"),
    };

    public static string TrustText(string level, bool ssh) => NormalizeTrust(level) switch
    {
        Strict => L.T("Her yüksek riskli işlem onay ister; izinli komut listesi kullanılmaz."),
        Full when ssh => L.T("Yapay zekâ bu sunucuda komutları, dosya, Docker ve sunucu değişikliklerini onay beklemeden yapar."),
        Full => L.T("Yapay zekâ komutları, Docker işlemlerini ve zamanlanmış görev değişikliklerini onay beklemeden yapar."),
        _ => L.T("İzinli komutlar onaysız çalışır, diğer yüksek riskli işlemler onay ister."),
    };

    /// <summary>The badges line: trust, run as, safety net (Warn: shown in the warning color).</summary>
    public static List<(string Text, bool Warn)> Badges(AiPermissionSubject s)
    {
        var root = s.Root || s.AgentRoot;
        var list = new List<(string, bool)>
        {
            ($"{L.T("Güven")}: {TrustTitle(s.Trust)}", s.Trust == Full),
            (root ? L.T("Root olarak") : L.T("Kullanıcı olarak"), root),
        };
        if (!s.SafetyNet) list.Add((L.T("Güvenlik ağı kapalı"), true));
        return list;
    }

    /// <summary>"Tam güven bitişi: …" or "Tam güven süresiz açık."; null below full trust.</summary>
    public static string? FullUntilLine(AiPermissionSubject s) =>
        s.Trust != Full ? null
        : s.FullUntil is { } until ? $"{L.T("Tam güven bitişi")}: {until.ToLocalTime().ToString("g", L.Culture)}"
        : L.T("Tam güven süresiz açık.");

    public static bool ReadOnlyShare(AiPermissionSubject s) => s.IsSsh && s.Preset == AiAccess.ReadOnly;

    public static string UserText(bool ssh) => ssh
        ? L.T("Komutlar ve dosya yazmaları SSH kullanıcısıyla çalışır (önerilen).")
        : L.T("Komutlar, görevler, terminaller ve dosya yazmaları agent servis kullanıcısıyla çalışır (önerilen).");

    public static string RootText(bool ssh) => ssh
        ? L.T("Komutlar ve dosya yazmaları sunucuda sudo -n ile root olarak çalışır.")
        : L.T("Komutlar, görevler, terminaller ve dosya yazmaları sudo ile root olarak çalışır. Dosya araçları yine izinli klasörlerle sınırlıdır.");

    public static string RootOffTitle(bool ssh) => ssh ? L.T("Bu sunucuda sudo kapalı") : L.T("Bu cihazda root kapalı");

    public static string RootOffText(bool ssh) => ssh
        ? L.T("Root için önce o bilgisayarda izin verilmeli; buradan tek başına açılamaz. O bilgisayarda: WECOMMANDER → sunucu → Yapay zekâ erişimi → sudo: izinli (sudoers).")
        : L.T("Root yetkisi önce makinenin kendisinde açılmalı; buradan tek başına açılamaz. Makinedeki kişi şu komutu bir kez çalıştırsın, sonra burada açabilirsin:");
}
