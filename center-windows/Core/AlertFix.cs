using System.Text;

namespace Wecommander.Center.Core;

/// <summary>What "Çöz" does for an alert.</summary>
public enum AlertFixKind
{
    /// <summary>A full disk on a Linux or Windows agent device: scan, then clean the chosen safe categories.</summary>
    Cleanup,
    /// <summary>A stopped service on an agent device: restart it.</summary>
    RestartService,
    /// <summary>A stopped or unhealthy container on an agent device: restart it.</summary>
    RestartContainer,
    /// <summary>Anything else: hand it to the person's AI, whose fix comes back as a proposal to approve.</summary>
    Ai,
}

/// <summary>
/// The "Çöz" button of an alert (Ana sayfa and the alert's Ayrıntılar
/// window): the fix the app can do itself, or a request for the person's
/// AI. Nothing runs without the person's click on the confirmation, and an
/// AI's fix is a proposal they approve in Onaylar.
/// </summary>
public static class AlertFix
{
    /// <summary>The fix for an alert on a device of <paramref name="platform"/> (null when unknown).</summary>
    public static AlertFixKind For(AlertItem alert, string? platform)
    {
        var device = !string.IsNullOrEmpty(alert.DeviceId) && !alert.IsEndpoint;
        var os = AgentDevices.PlatformName(platform);
        return alert.Rule switch
        {
            "disk_full" when device && (os is "Linux" or "Windows") => AlertFixKind.Cleanup,
            "service_failed" when device && alert.Subject.Length > 0 => AlertFixKind.RestartService,
            "container_down" when device && IsContainerName(alert.Subject) => AlertFixKind.RestartContainer,
            _ => AlertFixKind.Ai,
        };
    }

    private static bool IsContainerName(string name) =>
        name.Length is > 0 and <= 128 && char.IsAsciiLetterOrDigit(name[0])
        && name.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '-');

    /// <summary>One line under the button: what "Çöz" will do.</summary>
    public static string Explain(AlertFixKind kind, AlertItem alert) => kind switch
    {
        AlertFixKind.Cleanup => L.T("Güvenle silinebilecek dosyaları bulur; ne silineceğini sen seçersin."),
        AlertFixKind.RestartService => L.F("{0} hizmetini yeniden başlatır.", alert.Subject),
        AlertFixKind.RestartContainer => L.F("{0} konteynerini yeniden başlatır.", alert.Subject),
        _ => L.T("Yapay zekân sorunu inceler ve bir çözüm önerir. Sen onaylamadan hiçbir şey çalışmaz."),
    };

    /// <summary>
    /// The request for the person's AI app (connected to WECOMMANDER over
    /// MCP): look at the alert and propose a fix to approve, never run one.
    /// No secrets: the alert's id, rule, device and sentence only.
    /// </summary>
    public static string AiPrompt(AlertItem alert)
    {
        var text = new StringBuilder();
        text.AppendLine(L.T("WECOMMANDER'daki bu alarmı çözmeme yardım et."));
        text.AppendLine();
        text.AppendLine(L.F("Alarm: {0}", HomeStatus.AlertSentence(alert)));
        text.AppendLine(L.F("Alarm kimliği (alert_id): {0}", alert.Id));
        if (!string.IsNullOrEmpty(alert.DeviceId)) text.AppendLine(L.F("Cihaz: {0} (device_id: {1})", alert.Name, alert.DeviceId));
        else if (!string.IsNullOrEmpty(alert.SshTargetId)) text.AppendLine(L.F("Sunucu: {0} (target: {1})", alert.Name, alert.SshTargetId));
        text.AppendLine();
        text.AppendLine(L.T("Önce WECOMMANDER'ın incident_context aracıyla nedenini bul ve bana sade bir dille anlat. Sonra çözümü remediation_propose ile bir öneri olarak gönder; ben uygulamada onaylamadan hiçbir şeyi değiştirme."));
        return text.ToString().TrimEnd();
    }

    /// <summary>Claude with the request already typed (claude.ai/new?q=…); the request is also copied for other AI apps.</summary>
    public static Uri ClaudeUri(string prompt) => new("https://claude.ai/new?q=" + Uri.EscapeDataString(prompt));

    /// <summary>The cleanup's choices preselected: what frees space and has no warning (the Recycle Bin is the person's call).</summary>
    public static bool PreselectCleanup(CleanupItem item) => item.Kb > 0 && string.IsNullOrEmpty(item.Warning) && string.IsNullOrEmpty(item.Group);

    /// <summary>After a cleanup: how it went, in one sentence.</summary>
    public static string CleanupDone(IReadOnlyList<CleanupResult> results, ulong estimateKb)
    {
        var failed = results.Where(r => !r.Ok).ToList();
        if (failed.Count == 0) return L.F("Temizlik bitti; yaklaşık {0} yer açıldı.", Sizes.Kb(estimateKb));
        return L.F("Temizliğin bir kısmı yapılamadı: {0}", string.Join(" ", failed.Select(f => f.Message).Where(m => m.Length > 0)));
    }
}
