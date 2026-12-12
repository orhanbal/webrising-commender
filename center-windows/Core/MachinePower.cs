using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>
/// A restart or shutdown the gateway follows (powerOperation of a fleet item,
/// GET/POST /api/devices/{id}/power and /api/ssh-targets/{id}/power).
/// State: scheduled, went_down, back, failed or timed_out.
/// </summary>
public sealed class PowerOperation
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("action")] public string Action { get; set; } = "";
    [JsonPropertyName("state")] public string State { get; set; } = "";
    [JsonPropertyName("delaySeconds")] public int? DelaySeconds { get; set; }
    [JsonPropertyName("scheduledAt")] public string? ScheduledAt { get; set; }
    [JsonPropertyName("deadlineAt")] public string? DeadlineAt { get; set; }
    [JsonPropertyName("wentDownAt")] public string? WentDownAt { get; set; }
    [JsonPropertyName("backAt")] public string? BackAt { get; set; }
    [JsonPropertyName("bootTime")] public string? BootTime { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
}

public enum PowerAction { Restart, Shutdown }

/// <summary>
/// Yeniden başlat / Kapat on a device card: who sees it, the dialog (type the
/// exact name), the request body, the card's state line and the errors.
/// </summary>
public static class MachinePower
{
    public const int DefaultDelay = 5, MaxDelay = 300;

    public static string Key(PowerAction action) => action == PowerAction.Shutdown ? "shutdown" : "restart";

    /// <summary>
    /// The menu entries: admins and owners only, for an agent that can do it
    /// or an SSH server not shared read-only (the gateway's canPower says
    /// both), and only while it can be reached. <paramref name="isAdmin"/>: <see cref="FleetMonitor.CanUpdate"/> of the role.
    /// </summary>
    public static bool Shows(FleetItem item, bool isAdmin) =>
        isAdmin && item.CanPower == true && FleetView.StatusOf(item) == FleetStatus.Online
        && item.PowerOperation is not { State: "scheduled" or "went_down" };

    /// <summary>The typed name must be the record's name exactly (case-sensitive; spaces around it ignored).</summary>
    public static bool ConfirmMatches(string? typed, string? name)
    {
        var expected = name?.Trim() ?? "";
        return expected.Length > 0 && string.Equals(typed?.Trim() ?? "", expected, StringComparison.Ordinal);
    }

    /// <summary>A delay box's text to seconds (0-300); null when it is not a whole number in range.</summary>
    public static int? ParseDelay(string? text)
    {
        var t = text?.Trim() ?? "";
        if (t.Length == 0) return DefaultDelay;
        return int.TryParse(t, NumberStyles.None, CultureInfo.InvariantCulture, out var s) && s <= MaxDelay ? s : null;
    }

    /// <summary>The POST body: {"action":"restart","confirmName":"web-1","delaySeconds":5}.</summary>
    public static JsonObject Body(PowerAction action, string confirmName, int delaySeconds) => new()
    {
        ["action"] = Key(action),
        ["confirmName"] = confirmName.Trim(),
        ["delaySeconds"] = Math.Clamp(delaySeconds, 0, MaxDelay),
    };

    public static string MenuText(PowerAction action) => action == PowerAction.Shutdown ? L.T("Kapat…") : L.T("Yeniden başlat…");

    public static string Title(PowerAction action, string name) =>
        action == PowerAction.Shutdown ? L.F("{0} kapatılsın mı?", name) : L.F("{0} yeniden başlatılsın mı?", name);

    public static string Warning(PowerAction action) => action == PowerAction.Shutdown
        ? L.T("Bağlantı kesilecek; açık oturumlar ve kaydedilmemiş işler kaybolabilir.") + " " + L.T("Kapatılan makineyi buradan yeniden açamazsın.")
        : L.T("Bağlantı kesilecek; açık oturumlar ve kaydedilmemiş işler kaybolabilir.");

    public static string Prompt(string name) => L.F("Onaylamak için adını aynen yaz: {0}", name);

    public static string ButtonText(PowerAction action) => action == PowerAction.Shutdown ? L.T("Makineyi kapat") : L.T("Yeniden başlat");

    /// <summary>
    /// The card's line: "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)",
    /// "15 dk içinde dönmedi" (critical), "Kapatılıyor…", "Kapatıldı",
    /// "Kapanmadı"; "" when there is nothing to say.
    /// </summary>
    public static string StateText(PowerOperation? op, TimeZoneInfo? zone = null)
    {
        if (op is null) return "";
        var shutdown = op.Action == "shutdown";
        return op.State switch
        {
            "scheduled" => shutdown ? L.T("Kapatılıyor…") : L.T("Yeniden başlatılıyor…"),
            "went_down" => shutdown ? L.T("Kapatıldı") : L.T("Yeniden başlatılıyor…"),
            "back" => Clock(op.BootTime ?? op.BackAt, zone) is { } at ? L.F("Geri geldi (açılış {0})", at) : L.T("Geri geldi"),
            "timed_out" => L.T("15 dk içinde dönmedi"),
            "failed" => shutdown ? L.T("Kapanmadı") : L.T("Dönmedi"),
            _ => "",
        };
    }

    /// <summary>Red: a restart that did not come back, or a shutdown that did not happen.</summary>
    public static bool IsCritical(PowerOperation? op) => op?.State is "timed_out" or "failed";

    /// <summary>Under way: the menu entries wait until it ends.</summary>
    public static bool IsPending(PowerOperation? op) => op?.State is "scheduled" or "went_down";

    private static string? Clock(string? iso, TimeZoneInfo? zone)
    {
        if (!DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)) return null;
        var local = TimeZoneInfo.ConvertTime(at, zone ?? TimeZoneInfo.Local);
        return local.ToString("HH:mm", CultureInfo.InvariantCulture);
    }

    /// <summary>What went wrong, in the person's words.</summary>
    public static string ErrorText(Exception e) => e switch
    {
        GatewayException { Code: "confirm_name_mismatch" } => L.T("Ad eşleşmedi."),
        GatewayException { Code: "power_pending" } => L.T("Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor."),
        GatewayException { Code: "agent_update_required" } => L.T("Ajanı güncelle; bu sürüm makineyi yeniden başlatamıyor."),
        GatewayException { Code: "readonly_preset" } => L.T("Bu sunucu salt okunur paylaşılıyor."),
        GatewayException { Code: "device_offline" or "connector_offline" } => L.T("Makineye şu an ulaşılamıyor."),
        GatewayException { Code: "forbidden" } g => g.Message,
        GatewayException { Code.Length: > 0 } g when g.ServerMessage is { Length: > 0 } m => m,
        GatewayException { Code.Length: > 0 } g when g.Code.Contains(' ') => g.Code,
        GatewayException g => g.Message,
        _ => e.Message,
    };

    /// <summary>The reply of POST …/power: the operation the gateway now follows.</summary>
    public static PowerOperation? Parse(JsonNode? node)
    {
        if (node?["ok"]?.GetValueKind() == JsonValueKind.False)
        {
            var error = node["error"]?.GetValueKind() == JsonValueKind.String ? node["error"]!.GetValue<string>() : "";
            throw new GatewayException(GatewayErrorKind.Http, 200, error, error);
        }
        var op = node?["operation"];
        if (op is null || op.GetValueKind() != JsonValueKind.Object) return null;
        return op.Deserialize<PowerOperation>();
    }
}
