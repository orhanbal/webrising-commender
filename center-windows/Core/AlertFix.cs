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
    /// <summary>High CPU or memory on an agent device: the busiest programs, and ending the one the person picks.</summary>
    Processes,
    /// <summary>An agent device that stopped answering: this computer restarts its own agent; another device gets the steps.</summary>
    Offline,
    /// <summary>Anything else: handed to the person's AI over MCP (marked on the server), whose fix comes back as a proposal to approve.</summary>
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
            "cpu_high" or "memory_high" when device => AlertFixKind.Processes,
            "offline" when device => AlertFixKind.Offline,
            _ => AlertFixKind.Ai,
        };
    }

    private static bool IsContainerName(string name) =>
        name.Length is > 0 and <= 128 && char.IsAsciiLetterOrDigit(name[0])
        && name.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '-');

    /// <summary>One line under the button: what "Çöz" will do. <paramref name="own"/>: the alert is about this computer.</summary>
    public static string Explain(AlertFixKind kind, AlertItem alert, bool own = false) => kind switch
    {
        AlertFixKind.Cleanup => L.T("Güvenle silinebilecek dosyaları bulur; ne silineceğini sen seçersin."),
        AlertFixKind.RestartService => L.F("{0} hizmetini yeniden başlatır.", alert.Subject),
        AlertFixKind.RestartContainer => L.F("{0} konteynerini yeniden başlatır.", alert.Subject),
        AlertFixKind.Processes when alert.Rule == "cpu_high" => L.T("En çok işlemci kullanan programları gösterir; kapatılacak olanı sen seçersin."),
        AlertFixKind.Processes => L.T("En çok bellek kullanan programları gösterir; kapatılacak olanı sen seçersin."),
        AlertFixKind.Offline when own => L.T("Bu bilgisayardaki ajanı yeniden başlatır."),
        AlertFixKind.Offline => L.T("Cihazı yeniden bağlamak için ne yapacağını adım adım gösterir."),
        _ => L.T("Uyarıyı yapay zekâna bırakır. WECOMMANDER'a bağlı yapay zekân inceler ve bir çözüm önerir; sen onaylamadan hiçbir şey çalışmaz."),
    };

    /// <summary>How the processes are ordered for this alert: by CPU for cpu_high, by memory otherwise.</summary>
    public static DeviceProcessOrder ProcessOrder(AlertItem alert) => alert.Rule == "cpu_high" ? DeviceProcessOrder.Cpu : DeviceProcessOrder.Memory;

    /// <summary>The busiest programs for the alert: at most <paramref name="count"/>, only ones that can be ended.</summary>
    public static IReadOnlyList<DeviceProcess> BusiestProcesses(AlertItem alert, IEnumerable<DeviceProcess> items, int count = 8)
    {
        var byCpu = ProcessOrder(alert) == DeviceProcessOrder.Cpu;
        return items.Where(p => p.CanEnd && (byCpu ? p.Cpu is > 0 : p.Memory is > 0))
            .OrderByDescending(p => byCpu ? p.Cpu ?? 0 : p.Memory ?? 0)
            .Take(count).ToList();
    }

    /// <summary>Another device is offline: what the person does there, by its platform (null when unknown).</summary>
    public static IReadOnlyList<string> OfflineSteps(string? platform)
    {
        var os = AgentDevices.PlatformName(platform);
        var steps = new List<string> { L.T("Cihazın açık ve internete bağlı olduğundan emin ol.") };
        if (os is "Windows" or "macOS")
        {
            steps.Add(L.T("O bilgisayarda WECOMMANDER uygulamasını aç; kapalıysa ajanı kendisi başlatır."));
            steps.Add(L.T("Hâlâ bağlanmıyorsa Ayarlar'daki Ajan kartında \"Ajanı yeniden başlat\"a bas."));
        }
        else if (os == "Linux")
        {
            steps.Add(L.T("Sunucuya bağlanıp ajanı yeniden başlat: sudo systemctl restart webrising-commender"));
        }
        else
        {
            steps.Add(L.T("O cihazda WECOMMANDER'ı yeniden başlat."));
        }
        steps.Add(L.T("Cihaz bağlanınca bu uyarı kendiliğinden kapanır."));
        return steps;
    }

    /// <summary>What the person says to their AI app (connected to WECOMMANDER over MCP) after handing alerts over.</summary>
    public static string AiAsk => L.T("WECOMMANDER uyarılarını çöz");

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
