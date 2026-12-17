using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Çöz" of an alert (Ana sayfa and the alert's Ayrıntılar window), in
/// dialogs over <c>root</c>: a full disk is scanned and the chosen safe
/// categories are cleaned; a stopped service or container is restarted; high
/// CPU or memory lists the busiest programs to end; an offline device restarts
/// this computer's agent or shows the steps for another one; anything else is
/// handed to the person's AI over MCP (never a link out of the app), whose fix
/// comes back as a proposal to approve in Onaylar. Every change waits for the
/// person's click.
/// <c>show</c> puts a line in the caller's info bar; an empty text closes it.
/// Decisions and texts: Core/AlertFix.cs.
/// </summary>
public static class AlertFixUi
{
    private static bool _busy;

    /// <summary>The fix for this alert, from the device's platform as the app knows it.</summary>
    public static AlertFixKind KindFor(AlertItem alert)
    {
        var platform = App.Current.Devices.FirstOrDefault(d => string.Equals(d.Id, alert.DeviceId, StringComparison.OrdinalIgnoreCase))?.Platform;
        return AlertFix.For(alert, platform);
    }

    /// <summary>What "Çöz" does for this alert, in one line.</summary>
    public static string Explain(AlertItem alert) => AlertFix.Explain(KindFor(alert), alert, App.Current.IsThisComputer(alert.DeviceId));

    /// <summary>The "Çöz" button (accent) for an alert.</summary>
    public static Button Button(AlertItem alert, Func<XamlRoot?> root, Action<string, InfoBarSeverity> show)
    {
        var button = CenterUi.IconButton(L.T("Çöz"), KindFor(alert) == AlertFixKind.Ai ? IconName.Ai : IconName.Check,
            () => _ = Run(alert, root(), show), accent: true);
        ToolTipService.SetToolTip(button, Explain(alert));
        return button;
    }

    /// <summary>"Yapay zekâma bırak", for when the app's own fix is not what the person wants.</summary>
    public static Button AskAiButton(AlertItem alert, Func<XamlRoot?> root, Action<string, InfoBarSeverity> show) =>
        CenterUi.IconButton(L.T("Yapay zekâma bırak"), IconName.Ai, () => _ = Guarded(() => AskAi(alert, root(), show), show));

    private static async Task Guarded(Func<Task> work, Action<string, InfoBarSeverity> show)
    {
        try { await work(); }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            show(e is GatewayException g ? g.Message : L.T("Çözüm başlatılamadı."), InfoBarSeverity.Error);
        }
    }

    public static async Task Run(AlertItem alert, XamlRoot? root, Action<string, InfoBarSeverity> show)
    {
        if (root is null || _busy) return;
        _busy = true;
        try
        {
            switch (KindFor(alert))
            {
                case AlertFixKind.Cleanup: await Cleanup(alert, root, show); break;
                case AlertFixKind.RestartService: await RestartService(alert, root, show); break;
                case AlertFixKind.RestartContainer: await RestartContainer(alert, root, show); break;
                case AlertFixKind.Processes: await Processes(alert, root, show); break;
                case AlertFixKind.Offline: await Offline(alert, root, show); break;
                default: await AskAi(alert, root, show); break;
            }
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            show(e is GatewayException g ? g.Message : L.T("Çözüm başlatılamadı."), InfoBarSeverity.Error);
        }
        finally { _busy = false; }
    }

    private static ContentDialog Dialog(XamlRoot root, string title, UIElement content, string? primary, string close = "") => new()
    {
        XamlRoot = root,
        Title = title,
        Content = content,
        PrimaryButtonText = primary ?? "",
        CloseButtonText = close.Length > 0 ? close : L.T("Vazgeç"),
        DefaultButton = primary is null ? ContentDialogButton.Close : ContentDialogButton.Primary,
    };

    private static async Task<bool> Confirm(XamlRoot root, string title, string text, string primary)
    {
        var dialog = Dialog(root, title, CenterUi.Body(text), primary);
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }

    private static async Task Cleanup(AlertItem alert, XamlRoot root, Action<string, InfoBarSeverity> show)
    {
        if (App.Current.Credentials() is not { } c) { show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        show(L.T("Silinebilecek dosyalar hesaplanıyor…"), InfoBarSeverity.Informational);
        var scan = await c.Gateway.CleanupScanAsync(c.Token, alert.DeviceId!);
        var panel = new StackPanel { Spacing = 12, MinWidth = 420 };
        panel.Children.Add(CenterUi.Caption(L.T("Yalnız bilinen, yeniden oluşturulabilen dosyalar listelenir. Kişisel dosyalarına, programlara ve veritabanlarına dokunulmaz.")));
        if (scan.Disk is { } d && d.UsedKb + d.AvailKb > 0)
            panel.Children.Add(CenterUi.Body(L.F("Disk {0}: %{1} dolu, {2} boş.", d.Mount, Math.Round(d.UsedKb * 100.0 / (d.UsedKb + d.AvailKb)), Sizes.Kb(d.AvailKb))));
        var boxes = new List<(CheckBox Box, CleanupItem Item)>();
        var total = new TextBlock { FontWeight = FontWeights.SemiBold };
        void Sum() => total.Text = L.F("Seçilenler: {0}", Sizes.Kb((ulong)boxes.Where(b => b.Box.IsChecked == true).Sum(b => (decimal)b.Item.Kb)));
        // Docker cleanups go through the daemon itself; the rest need the rights the scan reports.
        var canChange = scan.Privilege is "user" or "root" or "sudo";
        if (!canChange) panel.Children.Add(CenterUi.ToneLine(StatusTone.Warning, L.T("Bu sunucuda temizlik için yetki yok; boyutlar eksik ölçülmüş olabilir.")));
        foreach (var item in CleanupLayout.Sections(scan).SelectMany(s => s.Items))
        {
            var allowed = canChange || !string.IsNullOrEmpty(item.Docker);
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = L.T(item.Title) + " · " + (item.Kb > 0 ? Sizes.Kb(item.Kb) : L.T("boş")), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            text.Children.Add(CenterUi.Caption(L.T(item.Detail)));
            if (!string.IsNullOrEmpty(item.Warning)) text.Children.Add(CenterUi.ToneLine(StatusTone.Warning, L.T(item.Warning)));
            var box = new CheckBox { Content = text, IsEnabled = allowed && item.Kb > 0, IsChecked = allowed && AlertFix.PreselectCleanup(item) };
            var group = item.Group;
            box.Checked += (_, _) =>
            {
                if (!string.IsNullOrEmpty(group))
                    foreach (var other in boxes.Where(b => b.Item.Group == group && !ReferenceEquals(b.Box, box))) other.Box.IsChecked = false;
                Sum();
            };
            box.Unchecked += (_, _) => Sum();
            boxes.Add((box, item));
            panel.Children.Add(box);
        }
        if (boxes.Count == 0) panel.Children.Add(CenterUi.Body(L.T("Güvenle silinebilecek bir şey bulunamadı.")));
        Sum();
        panel.Children.Add(total);
        var dialog = Dialog(root, L.F("{0}: disk temizliği", alert.Name), new ScrollViewer { Content = panel, MaxHeight = 520 },
            boxes.Count > 0 ? L.T("Temizle") : null, boxes.Count > 0 ? L.T("Vazgeç") : L.T("Kapat"));
        dialog.SecondaryButtonText = L.T("Yapay zekâma bırak");
        show("", InfoBarSeverity.Informational);
        var answer = await dialog.ShowAsync();
        if (answer == ContentDialogResult.Secondary) { await AskAi(alert, root, show); return; }
        if (answer != ContentDialogResult.Primary) return;
        var chosen = boxes.Where(b => b.Box.IsChecked == true).Select(b => b.Item).ToList();
        if (chosen.Count == 0) { show(L.T("Temizlenecek bir şey seçilmedi."), InfoBarSeverity.Informational); return; }
        show(L.T("Temizleniyor…"), InfoBarSeverity.Informational);
        var results = await c.Gateway.CleanupRunAsync(c.Token, alert.DeviceId!, chosen.Select(i => i.Id));
        var estimate = (ulong)chosen.Sum(i => (decimal)i.Kb);
        show(AlertFix.CleanupDone(results, estimate), results.All(r => r.Ok) ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
    }

    private static async Task RestartService(AlertItem alert, XamlRoot root, Action<string, InfoBarSeverity> show)
    {
        if (!await Confirm(root, L.T("Hizmeti yeniden başlat"), L.F("{0} üzerindeki {1} hizmeti yeniden başlatılsın mı?", alert.Name, alert.Subject), L.T("Yeniden başlat"))) return;
        if (App.Current.Credentials() is not { } c) { show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        var platform = App.Current.Devices.FirstOrDefault(d => string.Equals(d.Id, alert.DeviceId, StringComparison.OrdinalIgnoreCase))?.Platform;
        var subject = DeviceSubject.Device(alert.DeviceId!, alert.Name, platform);
        var service = new SystemdService(alert.Subject, "", "", "", "", "", null, null, null, null, false);
        show(L.T("Yeniden başlatılıyor…"), InfoBarSeverity.Informational);
        var result = await c.Gateway.ServiceActionAsync(c.Token, subject, service, ServiceAction.Restart);
        show(DeviceServices.Done(result, subject.IsWindows), InfoBarSeverity.Success);
    }

    private static async Task RestartContainer(AlertItem alert, XamlRoot root, Action<string, InfoBarSeverity> show)
    {
        if (!await Confirm(root, L.T("Konteyneri yeniden başlat"), L.F("{0} üzerindeki {1} konteyneri yeniden başlatılsın mı?", alert.Name, alert.Subject), L.T("Yeniden başlat"))) return;
        if (App.Current.Credentials() is not { } c) { show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        var container = new DockerContainer(alert.Subject, alert.Subject, "", "", "", "", "", null, null, null, null);
        show(L.T("Yeniden başlatılıyor…"), InfoBarSeverity.Informational);
        await c.Gateway.ContainerActionAsync(c.Token, DeviceSubject.Device(alert.DeviceId!, alert.Name), "system", container, ContainerAction.Restart);
        show(L.F("{0} yeniden başlatıldı.", alert.Subject), InfoBarSeverity.Success);
    }

    /// <summary>High CPU or memory: the busiest programs on the device; the person ends the one they pick.</summary>
    private static async Task Processes(AlertItem alert, XamlRoot root, Action<string, InfoBarSeverity> show)
    {
        if (App.Current.Credentials() is not { } c) { show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        show(L.T("Programlar okunuyor…"), InfoBarSeverity.Informational);
        var list = await c.Gateway.DeviceProcessesAsync(c.Token, alert.DeviceId!);
        var busiest = AlertFix.BusiestProcesses(alert, list.Items);
        var canEnd = FleetMonitor.CanUpdate(App.Current.Me?.Role);
        var byCpu = AlertFix.ProcessOrder(alert) == DeviceProcessOrder.Cpu;
        var panel = new StackPanel { Spacing = 10, MinWidth = 420 };
        panel.Children.Add(CenterUi.Caption(byCpu
            ? L.T("İşlemciyi en çok kullanan programlar. Kapatmak istediğini seç; kaydedilmemiş işi varsa kaybolabilir.")
            : L.T("Belleği en çok kullanan programlar. Kapatmak istediğini seç; kaydedilmemiş işi varsa kaybolabilir.")));
        if (!canEnd) panel.Children.Add(CenterUi.ToneLine(StatusTone.Warning, L.T("Bunun için yönetici veya sahip rolü gerekir")));
        var radios = new List<(RadioButton Radio, DeviceProcess Process)>();
        foreach (var p in busiest)
        {
            var radio = new RadioButton
            {
                GroupName = "busiest-" + alert.Id,
                IsEnabled = canEnd,
                Content = new TextBlock
                {
                    Text = $"{p.Name} · " + (byCpu ? DeviceProcesses.Cpu(p.Cpu) : DeviceProcesses.Memory(p.Memory)) + $" · PID {p.Pid}",
                    TextWrapping = TextWrapping.Wrap,
                },
            };
            radios.Add((radio, p));
            panel.Children.Add(radio);
        }
        if (radios.Count == 0) panel.Children.Add(CenterUi.Body(L.T("Kapatılabilecek bir program bulunamadı.")));
        var dialog = Dialog(root, byCpu ? L.F("{0}: işlemci yüksek", alert.Name) : L.F("{0}: bellek dolu", alert.Name),
            new ScrollViewer { Content = panel, MaxHeight = 520 }, radios.Count > 0 && canEnd ? L.T("Programı kapat") : null,
            radios.Count > 0 && canEnd ? L.T("Vazgeç") : L.T("Kapat"));
        dialog.SecondaryButtonText = L.T("Yapay zekâma bırak");
        show("", InfoBarSeverity.Informational);
        var answer = await dialog.ShowAsync();
        if (answer == ContentDialogResult.Secondary) { await AskAi(alert, root, show); return; }
        if (answer != ContentDialogResult.Primary) return;
        if (radios.FirstOrDefault(r => r.Radio.IsChecked == true).Process is not { } chosen)
        {
            show(L.T("Kapatılacak bir program seçilmedi."), InfoBarSeverity.Informational);
            return;
        }
        if (!await Confirm(root, L.T("Süreç sonlandırılsın mı?"), DeviceProcesses.ConfirmEnd(chosen), L.T("Sonlandır"))) return;
        try
        {
            await c.Gateway.EndDeviceProcessAsync(c.Token, alert.DeviceId!, chosen);
            show(L.F("{0} (PID {1}) sonlandırıldı.", chosen.Name, chosen.Pid), InfoBarSeverity.Success);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            show(DeviceProcesses.EndError(e), InfoBarSeverity.Error);
        }
    }

    /// <summary>An offline device: this computer restarts its own agent; another device gets the steps to do there.</summary>
    private static async Task Offline(AlertItem alert, XamlRoot root, Action<string, InfoBarSeverity> show)
    {
        if (App.Current.IsThisComputer(alert.DeviceId))
        {
            if (!await Confirm(root, L.T("Ajanı yeniden başlat"), L.T("Bu bilgisayardaki ajan yeniden başlatılsın mı? Birkaç saniye içinde yeniden bağlanır."), L.T("Yeniden başlat"))) return;
            show(L.T("Yeniden başlatılıyor…"), InfoBarSeverity.Informational);
            await App.Current.RestartAgentAsync();
            show(L.T("Ajan yeniden başlatıldı; bağlanınca uyarı kendiliğinden kapanır."), InfoBarSeverity.Success);
            return;
        }
        var platform = App.Current.Devices.FirstOrDefault(d => string.Equals(d.Id, alert.DeviceId, StringComparison.OrdinalIgnoreCase))?.Platform;
        var panel = new StackPanel { Spacing = 8, MinWidth = 420 };
        panel.Children.Add(CenterUi.Body(L.F("{0} sunucuya bağlanmıyor. Uzaktan ulaşılamadığı için şunları o cihazda yap:", alert.Name)));
        var n = 0;
        foreach (var step in AlertFix.OfflineSteps(platform))
            panel.Children.Add(new TextBlock { Text = $"{++n}. {step}", TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        show("", InfoBarSeverity.Informational);
        await Dialog(root, L.F("{0}: çevrimdışı", alert.Name), panel, null, L.T("Kapat")).ShowAsync();
    }

    /// <summary>
    /// "Yapay zekâma bırak": the alert is marked on the server for the person's
    /// AI (alerts_list ai_requested, MCP prompt fix_alerts); the dialog says how
    /// to ask it. Nothing opens outside the app.
    /// </summary>
    public static async Task AskAi(AlertItem alert, XamlRoot? root, Action<string, InfoBarSeverity> show)
    {
        if (root is null) return;
        if (App.Current.Credentials() is not { } c) { show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        await c.Gateway.HandAlertToAiAsync(c.Token, alert.Id);
        App.Current.RequestSync();
        var panel = new StackPanel { Spacing = 10, MinWidth = 420 };
        panel.Children.Add(CenterUi.Body(L.T("Uyarı yapay zekâna bırakıldı. WECOMMANDER'a bağlı yapay zekâ uygulamanda şunu yaz:")));
        panel.Children.Add(new TextBox { Text = AlertFix.AiAsk, IsReadOnly = true, FontWeight = FontWeights.SemiBold });
        panel.Children.Add(CenterUi.Caption(L.T("Komut listesi olan uygulamalarda \"WECOMMANDER uyarılarını çöz\" komutunu da seçebilirsin. Yapay zekân bu uyarıyı inceler ve bir çözüm önerir; öneri Onaylar'a gelir ve sen onaylamadan hiçbir şey çalışmaz.")));
        show("", InfoBarSeverity.Informational);
        await Dialog(root, L.T("Yapay zekâma bırak"), panel, null, L.T("Tamam")).ShowAsync();
    }
}
