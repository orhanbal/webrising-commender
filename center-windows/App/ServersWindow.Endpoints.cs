using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Uç noktalar" (INF-16): HTTP, TCP and TLS checks the gateway runs on a
/// schedule (or an agent device, for targets on its own network). The list
/// shows each check's state (down first), last latency, TLS days left and
/// 24 h uptime, and is read again every 30 s while shown; a click opens the
/// details: the recent results, the certificate, and for owner and admin
/// "Şimdi dene", "Duraklat/Sürdür", "Düzenle" and "Sil". The editor's "Dene"
/// runs the unsaved check once. Viewers only read. Logic: Core/Endpoints.cs.
/// </summary>
public sealed partial class ServersWindow
{
    private readonly NavigationViewItem _endpointsItem = new() { Content = L.T("Uç noktalar"), Tag = "endpoints", Icon = Icons.Make(IconName.Globe) };
    private int _endpointsVisit;
    private DispatcherQueueTimer? _endpointsTimer;
    /// <summary>A check to open once the list is read (a click on an endpoint alert).</summary>
    private string? _endpointsOpenId;
    /// <summary>The check whose details are shown (null: the list).</summary>
    private string? _endpointDetailsId;
    private List<EndpointCheck> _endpointChecks = [];

    /// <summary>From an endpoint alert: the Uç noktalar page with that check's details.</summary>
    public void OpenEndpoint(string checkId)
    {
        _endpointsOpenId = checkId;
        Navigate("endpoints");
    }

    private static string EndpointsReadOnly =>
        L.T("Uç noktaları yalnız sahip ve yöneticiler değiştirebilir; sen yalnız görüntüleyebilirsin.");

    private static bool CanEditEndpoints =>
        App.Current.Me is not { Role: { Length: > 0 } role } || role is "owner" or "admin";

    private static string EndpointError(GatewayException e) => e.Status switch
    {
        403 => EndpointsReadOnly,
        404 when e.Code.Length == 0 => L.T("Bu sunucu uç nokta kontrollerini henüz desteklemiyor."),
        400 or 409 when e.Code.Length > 0 => Endpoints.SaveErrorText(e.Code, e.Field),
        _ => e.Message,
    };

    private bool OnEndpointsPage(int visit) =>
        visit == _endpointsVisit && (_nav.SelectedItem as NavigationViewItem)?.Tag as string == "endpoints";

    private async Task Endpoint(Func<Task> action)
    {
        try { await action(); }
        catch (GatewayException e) { Show(EndpointError(e), InfoBarSeverity.Error); }
        catch (Exception e) { App.LogCrash(e); Show(L.T("İşlem yapılamadı: ") + e.Message, InfoBarSeverity.Error); }
    }

    private static Windows.UI.Color EndpointColor(string state) => state switch
    {
        Endpoints.Up => FleetSuccess,
        Endpoints.Down => FleetDanger,
        _ => Microsoft.UI.Colors.Gray,
    };

    private static Ellipse StateDot(string state) => new()
    {
        Width = 12,
        Height = 12,
        Fill = new SolidColorBrush(EndpointColor(state)),
        VerticalAlignment = VerticalAlignment.Center,
    };

    private static Border KindBadge(string kind) => new()
    {
        CornerRadius = new CornerRadius(4),
        Padding = new Thickness(6, 1, 6, 2),
        VerticalAlignment = VerticalAlignment.Center,
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorSecondaryBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
        BorderThickness = new Thickness(1),
        Child = new TextBlock { Text = Endpoints.KindText(kind), FontSize = 11, FontWeight = FontWeights.SemiBold },
    };

    /// <summary>"Sessizde": no push or e-mail for this check's alerts until the mute ends.</summary>
    private static Border MutedBadge(EndpointCheck check)
    {
        var badge = new Border
        {
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(6, 1, 6, 2),
            VerticalAlignment = VerticalAlignment.Center,
            BorderBrush = new SolidColorBrush(FleetWarning),
            BorderThickness = new Thickness(1),
            Child = new TextBlock { Text = L.T("Sessizde"), FontSize = 11, FontWeight = FontWeights.SemiBold, Foreground = new SolidColorBrush(FleetWarning) },
        };
        if (check.MutedUntil is { } until) ToolTipService.SetToolTip(badge, Alerts.MutedUntilText(until, DateTimeOffset.UtcNow));
        return badge;
    }

    private static string ViaText(EndpointVia via)
    {
        if (!via.IsDevice) return L.T("Ağ geçidinden");
        var device = App.Current.Devices.FirstOrDefault(d => string.Equals(d.Id, via.Id, StringComparison.OrdinalIgnoreCase));
        return L.F("Cihazdan: {0}", device?.Name ?? L.T("bilinmeyen cihaz"));
    }

    private void StartEndpointsTimer(int visit)
    {
        _endpointsTimer?.Stop();
        _endpointsTimer = DispatcherQueue.CreateTimer();
        _endpointsTimer.Interval = AlertPoller.Every;
        _endpointsTimer.IsRepeating = true;
        _endpointsTimer.Tick += (timer, _) =>
        {
            if (!OnEndpointsPage(visit)) { timer.Stop(); return; }
            if (_endpointDetailsId is null) _ = LoadEndpoints(visit, quiet: true);
        };
        _endpointsTimer.Start();
    }

    private void ShowEndpointsPage()
    {
        var visit = ++_endpointsVisit;
        _endpointDetailsId = null;
        var title = L.T("Uç noktalar");
        var subtitle = L.T("Web sitelerin, API'lerin ve portların düzenli kontrolü: erişilemezse, yavaşlarsa ya da TLS sertifikası bitmek üzereyse alarm açılır.");
        if (App.Current.Credentials() is null)
        {
            var signedOut = new TextBlock { Text = L.T("Uç noktaları görmek için oturum aç."), TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
            SetPage(Page(title, subtitle, signedOut, ActionButton(L.T("Oturum aç…"), IconName.SignIn, () => App.Current.ShowPanel(), accent: true)));
            return;
        }
        SetPage(Page(title, subtitle, new ProgressRing { IsActive = true, Width = 32, Height = 32, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top }));
        StartEndpointsTimer(visit);
        _ = LoadEndpoints(visit, quiet: false);
    }

    private async Task LoadEndpoints(int visit, bool quiet)
    {
        if (App.Current.Credentials() is not { } c) return;
        try
        {
            var checks = await c.Gateway.EndpointChecksAsync(c.Token);
            if (!OnEndpointsPage(visit) || _endpointDetailsId is not null) return;
            _endpointChecks = checks;
            if (_endpointsOpenId is { } wanted)
            {
                _endpointsOpenId = null;
                var check = checks.FirstOrDefault(x => string.Equals(x.Id, wanted, StringComparison.OrdinalIgnoreCase));
                if (check is not null)
                {
                    ShowEndpointDetails(check);
                    return;
                }
                Show(L.T("Bu uç nokta artık yok."), InfoBarSeverity.Warning);
            }
            RenderEndpoints(null);
        }
        catch (GatewayException e)
        {
            _endpointsOpenId = null;
            if (!OnEndpointsPage(visit) || _endpointDetailsId is not null) return;
            if (quiet && _endpointChecks.Count > 0) return;
            RenderEndpoints(EndpointError(e));
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void RenderEndpoints(string? error)
    {
        var title = L.T("Uç noktalar");
        var subtitle = L.T("Web sitelerin, API'lerin ve portların düzenli kontrolü: erişilemezse, yavaşlarsa ya da TLS sertifikası bitmek üzereyse alarm açılır.");
        var canEdit = CanEditEndpoints;
        var list = new StackPanel { Spacing = 8 };
        if (error is not null)
            list.Children.Add(new TextBlock { Text = error, TextWrapping = TextWrapping.Wrap, Foreground = Secondary });
        if (!canEdit)
            list.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Informational, Message = EndpointsReadOnly });
        var checks = Endpoints.Order(_endpointChecks);
        if (error is null && checks.Count == 0)
            list.Children.Add(new TextBlock
            {
                Text = L.T("Henüz uç nokta yok. Bir web sitesi, API ya da port ekle; düzenli kontrol edilir ve sorun olunca alarm açılır."),
                Foreground = Secondary,
                TextWrapping = TextWrapping.Wrap,
            });
        var down = checks.Count(x => x.IsDown);
        if (checks.Count > 0)
            list.Children.Add(new TextBlock
            {
                Text = down > 0 ? L.F("{0} uç nokta erişilemiyor", down) : L.F("{0} uç nokta", checks.Count),
                Foreground = down > 0 ? new SolidColorBrush(FleetDanger) : Secondary,
            });
        var now = DateTimeOffset.UtcNow;
        foreach (var check in checks) list.Children.Add(EndpointRow(check, canEdit, now));
        var actions = new List<UIElement> { ActionButton(L.T("Yenile"), IconName.Refresh, () => _ = LoadEndpoints(_endpointsVisit, quiet: false)) };
        if (canEdit)
        {
            var add = ActionButton(L.T("Ekle"), IconName.Add, () => _ = Endpoint(() => EditEndpoint(null)), accent: true);
            add.IsEnabled = _endpointChecks.Count < Endpoints.MaxChecks;
            if (!add.IsEnabled) ToolTipService.SetToolTip(add, L.F("En çok {0} uç nokta eklenebilir.", Endpoints.MaxChecks));
            actions.Add(add);
        }
        SetPage(Page(title, subtitle, new ScrollViewer { Content = list }, actions.ToArray()));
    }

    private UIElement EndpointRow(EndpointCheck check, bool canEdit, DateTimeOffset now)
    {
        var row = new Grid
        {
            ColumnSpacing = 12,
            Padding = new Thickness(14, 10, 14, 10),
            CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = check.IsDown ? new SolidColorBrush(FleetDanger) : (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
        };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var dot = StateDot(check.State);
        ToolTipService.SetToolTip(dot, Endpoints.StateText(check.State));
        row.Children.Add(dot);

        var text = new StackPanel { Spacing = 2 };
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        head.Children.Add(new TextBlock { Text = check.Name, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center });
        head.Children.Add(KindBadge(check.Kind));
        if (check.IsMuted(now)) head.Children.Add(MutedBadge(check));
        text.Children.Add(head);
        text.Children.Add(new TextBlock { Text = check.Target, FontFamily = MonoFont, FontSize = 12, Foreground = Secondary, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true });
        var meta = new List<string> { Endpoints.StateText(check.State) };
        if (check.Last?.LatencyMs is not null) meta.Add(Endpoints.LatencyText(check.Last.LatencyMs));
        if (Endpoints.TlsText(check.Last, now) is { } tls) meta.Add(tls);
        meta.Add(L.F("24 saat: {0}", Endpoints.UptimeText(check.Uptime24h)));
        meta.Add(Endpoints.IntervalText(check.IntervalSeconds));
        if (check.Via.IsDevice) meta.Add(ViaText(check.Via));
        text.Children.Add(new TextBlock { Text = string.Join(" · ", meta), FontSize = 12, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        if (check.OpenAlert is { } alert)
            text.Children.Add(new TextBlock
            {
                Text = L.F("Açık alarm: {0}", Alerts.RuleName(alert.Rule)),
                FontSize = 12,
                Foreground = new SolidColorBrush(alert.Severity == Alerts.Critical ? FleetDanger : FleetWarning),
            });
        Grid.SetColumn(text, 1);
        row.Children.Add(text);

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        var details = new Button { Content = L.T("Ayrıntılar") };
        details.Click += (_, _) =>
        {
            try { ShowEndpointDetails(check); }
            catch (Exception e) { App.LogCrash(e); }
        };
        actions.Children.Add(details);
        if (canEdit)
        {
            var pause = IconAction(check.Enabled ? IconName.Stop : IconName.Play, check.Enabled ? L.T("Duraklat") : L.T("Sürdür"));
            pause.Click += async (_, _) => await Endpoint(() => SetEndpointEnabled(check, !check.Enabled));
            actions.Children.Add(pause);
            var edit = IconAction(IconName.Edit, L.T("Düzenle"));
            edit.Click += async (_, _) => await Endpoint(() => EditEndpoint(check));
            actions.Children.Add(edit);
            var del = IconAction(IconName.Delete, L.T("Sil"));
            del.Click += async (_, _) => await Endpoint(() => DeleteEndpoint(check));
            actions.Children.Add(del);
        }
        Grid.SetColumn(actions, 2);
        row.Children.Add(actions);
        return row;
    }

    private async Task SetEndpointEnabled(EndpointCheck check, bool enabled)
    {
        if (ScheduledCredentials() is not { } c) return;
        var saved = await c.Gateway.UpdateEndpointCheckAsync(c.Token, check.Id, Endpoints.EnabledBody(enabled));
        Show(enabled ? L.F("{0} sürdürüldü.", check.Name) : L.F("{0} duraklatıldı; kontrol edilmeyecek.", check.Name), InfoBarSeverity.Success);
        await AfterEndpointChange(saved.Id);
    }

    /// <summary>Sessize al: 1 / 8 / 24 saat or a custom number of hours; the check keeps running.</summary>
    private async Task MuteEndpoint(EndpointCheck check)
    {
        var content = new StackPanel { Spacing = 8 };
        content.Children.Add(new TextBlock
        {
            Text = L.T("Kontrol çalışmaya devam eder ve alarmları yine açılır; ama süre bitene kadar telefon bildirimi ve e-posta gönderilmez."),
            TextWrapping = TextWrapping.Wrap,
        });
        var choices = new RadioButtons();
        foreach (var minutes in Alerts.MuteChoices) choices.Items.Add(Alerts.MuteChoiceText(minutes));
        choices.Items.Add(L.T("Özel"));
        choices.SelectedIndex = 0;
        var custom = new NumberBox
        {
            Header = L.T("Saat (en çok 720)"), Value = 2, Minimum = 1, Maximum = Alerts.MaxMuteMinutes / 60,
            SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact, Width = 160, Visibility = Visibility.Collapsed,
        };
        choices.SelectionChanged += (_, _) => custom.Visibility = choices.SelectedIndex == Alerts.MuteChoices.Length ? Visibility.Visible : Visibility.Collapsed;
        content.Children.Add(choices);
        content.Children.Add(custom);
        var dialog = Dialog(L.F("{0} sessize alınsın", check.Name), content, L.T("Sessize al"));
        if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        int minutes;
        if (choices.SelectedIndex >= 0 && choices.SelectedIndex < Alerts.MuteChoices.Length) minutes = Alerts.MuteChoices[choices.SelectedIndex];
        else if (!double.IsNaN(custom.Value)) minutes = (int)Math.Round(custom.Value * 60);
        else return;
        if (ScheduledCredentials() is not { } c) return;
        await c.Gateway.AddAlertMuteAsync(c.Token, Alerts.EndpointMuteBody(check.Id, minutes));
        Show(L.F("{0} sessize alındı.", check.Name), InfoBarSeverity.Success);
        await AfterEndpointChange(check.Id);
    }

    /// <summary>Sessizliği kaldır.</summary>
    private async Task UnmuteEndpoint(EndpointCheck check)
    {
        if (check.MuteId is not { } muteId) return;
        if (ScheduledCredentials() is not { } c) return;
        await c.Gateway.RemoveAlertMuteAsync(c.Token, muteId);
        Show(L.F("{0} için sessizlik kaldırıldı.", check.Name), InfoBarSeverity.Success);
        await AfterEndpointChange(check.Id);
    }

    private async Task DeleteEndpoint(EndpointCheck check)
    {
        var dialog = Dialog(L.F("{0} silinsin mi?", check.Name), new TextBlock { Text = L.T("Kontrol ve sonuçları silinir; bu geri alınamaz."), TextWrapping = TextWrapping.Wrap }, L.T("Sil"));
        if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        if (ScheduledCredentials() is not { } c) return;
        await c.Gateway.DeleteEndpointCheckAsync(c.Token, check.Id);
        Show(L.F("{0} silindi.", check.Name), InfoBarSeverity.Success);
        _endpointDetailsId = null;
        await AfterEndpointChange(null);
    }

    /// <summary>After a change: the list again, or the same check's details when they were open.</summary>
    private async Task AfterEndpointChange(string? id)
    {
        var visit = _endpointsVisit;
        var reopen = id is not null && _endpointDetailsId is not null && string.Equals(_endpointDetailsId, id, StringComparison.OrdinalIgnoreCase);
        _endpointDetailsId = null;
        if (reopen) _endpointsOpenId = id;
        await LoadEndpoints(visit, quiet: false);
    }

    // ---- details ----

    private void ShowEndpointDetails(EndpointCheck check)
    {
        var visit = _endpointsVisit;
        _endpointDetailsId = check.Id;
        var canEdit = CanEditEndpoints;
        var now = DateTimeOffset.UtcNow;
        var body = new StackPanel { Spacing = 12, MaxWidth = 900, HorizontalAlignment = HorizontalAlignment.Left };

        var status = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        status.Children.Add(StateDot(check.State));
        status.Children.Add(new TextBlock { Text = Endpoints.StateText(check.State), FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        status.Children.Add(KindBadge(check.Kind));
        body.Children.Add(status);
        var facts = new List<string>
        {
            ViaText(check.Via),
            Endpoints.IntervalText(check.IntervalSeconds),
            L.F("Zaman aşımı: {0} sn", check.TimeoutMs / 1000),
            L.F("24 saat: {0}", Endpoints.UptimeText(check.Uptime24h)),
        };
        if (check.Last is { } last) facts.Add(L.F("Son sonuç: {0}", Endpoints.ResultSummary(last)));
        body.Children.Add(new TextBlock { Text = string.Join(" · ", facts), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        if (check.IsMuted(now) && check.MutedUntil is { } mutedUntil)
            body.Children.Add(new InfoBar
            {
                IsOpen = true,
                IsClosable = false,
                Severity = InfoBarSeverity.Warning,
                Message = L.F("{0} tarihine kadar sessizde: telefon bildirimi ve e-posta gitmez.", mutedUntil.ToLocalTime().ToString("g", L.Culture)),
            });
        if (check.OpenAlert is { } alert)
            body.Children.Add(new InfoBar
            {
                IsOpen = true,
                IsClosable = false,
                Severity = alert.Severity == Alerts.Critical ? InfoBarSeverity.Error : InfoBarSeverity.Warning,
                Message = L.F("Açık alarm: {0}", Alerts.RuleName(alert.Rule)),
            });
        var runResult = new TextBlock { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        body.Children.Add(runResult);

        // The certificate (kind tls and https URLs), from the newest result that has one.
        var tlsBox = new StackPanel { Spacing = 2 };
        body.Children.Add(tlsBox);
        void RenderTls(EndpointResult? r)
        {
            tlsBox.Children.Clear();
            if (r?.TlsExpiresAt is not { } expires) return;
            tlsBox.Children.Add(SectionTitle(L.T("TLS sertifikası")));
            tlsBox.Children.Add(new TextBlock { Text = L.F("Bitiş: {0}", expires.ToLocalTime().ToString("g", L.Culture)) + " · " + Endpoints.TlsText(r, now), TextWrapping = TextWrapping.Wrap });
            if (!string.IsNullOrEmpty(r.TlsSubject)) tlsBox.Children.Add(new TextBlock { Text = L.F("Konu: {0}", r.TlsSubject), Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            if (!string.IsNullOrEmpty(r.TlsIssuer)) tlsBox.Children.Add(new TextBlock { Text = L.F("Veren: {0}", r.TlsIssuer), Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        }
        RenderTls(check.Last);

        body.Children.Add(SectionTitle(L.T("Son sonuçlar")));
        var hours = new ComboBox { MinWidth = 200 };
        hours.Items.Add(new ComboBoxItem { Content = L.T("Son 24 saat"), Tag = 24 });
        hours.Items.Add(new ComboBoxItem { Content = L.T("Son 7 gün"), Tag = Endpoints.MaxResultHours });
        hours.SelectedIndex = 0;
        body.Children.Add(hours);
        var results = new StackPanel { Spacing = 4 };
        results.Children.Add(new TextBlock { Text = L.T("Yükleniyor…"), Foreground = Secondary });
        body.Children.Add(results);

        var seq = 0;
        async Task LoadResults()
        {
            if (App.Current.Credentials() is not { } c) return;
            var mine = ++seq;
            var span = hours.SelectedItem is ComboBoxItem { Tag: int h } ? h : 24;
            try
            {
                var list = await c.Gateway.EndpointResultsAsync(c.Token, check.Id, span);
                if (mine != seq || !OnEndpointsPage(visit) || _endpointDetailsId != check.Id) return;
                results.Children.Clear();
                if (list.Count == 0)
                    results.Children.Add(new TextBlock { Text = L.T("Bu sürede sonuç yok."), Foreground = Secondary });
                foreach (var r in list) results.Children.Add(ResultLine(r));
                RenderTls(list.FirstOrDefault(r => r.TlsExpiresAt is not null) ?? check.Last);
            }
            catch (GatewayException e)
            {
                if (mine != seq || !OnEndpointsPage(visit)) return;
                results.Children.Clear();
                results.Children.Add(new TextBlock { Text = EndpointError(e), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
            }
            catch (Exception e) { App.LogCrash(e); }
        }
        hours.SelectionChanged += (_, _) => _ = LoadResults();

        var actions = new List<UIElement>
        {
            ActionButton(L.T("Tüm uç noktalar"), IconName.ArrowRight, () => Navigate("endpoints")),
            ActionButton(L.T("Yenile"), IconName.Refresh, () => _ = LoadResults()),
        };
        if (canEdit)
        {
            Button? run = null;
            run = ActionButton(L.T("Şimdi dene"), IconName.Play, () => _ = Endpoint(async () =>
            {
                if (ScheduledCredentials() is not { } c) return;
                run!.IsEnabled = false;
                try
                {
                    var r = await c.Gateway.RunEndpointCheckAsync(c.Token, check.Id);
                    if (_endpointDetailsId != check.Id) return;
                    runResult.Text = L.F("Şimdi denendi: {0}", Endpoints.ResultSummary(r));
                    runResult.Foreground = new SolidColorBrush(r.Ok ? FleetSuccess : FleetDanger);
                    runResult.Visibility = Visibility.Visible;
                    await LoadResults();
                }
                finally { run!.IsEnabled = true; }
            }), accent: true);
            actions.Add(run);
            actions.Add(ActionButton(check.Enabled ? L.T("Duraklat") : L.T("Sürdür"), check.Enabled ? IconName.Stop : IconName.Play,
                () => _ = Endpoint(() => SetEndpointEnabled(check, !check.Enabled))));
            if (check.IsMuted(now) && check.MuteId is not null)
                actions.Add(ActionButton(L.T("Sessizliği kaldır"), IconName.Notification, () => _ = Endpoint(() => UnmuteEndpoint(check))));
            else
                actions.Add(ActionButton(L.T("Sessize al"), IconName.Clock, () => _ = Endpoint(() => MuteEndpoint(check))));
            actions.Add(ActionButton(L.T("Düzenle"), IconName.Edit, () => _ = Endpoint(() => EditEndpoint(check))));
            actions.Add(ActionButton(L.T("Sil"), IconName.Delete, () => _ = Endpoint(() => DeleteEndpoint(check))));
        }
        SetPage(Page(check.Name, check.Target, new ScrollViewer { Content = body }, actions.ToArray()));
        _ = LoadResults();
    }

    private UIElement ResultLine(EndpointResult r)
    {
        var line = new Grid { ColumnSpacing = 10 };
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(150) });
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        line.Children.Add(StateDot(r.Ok ? Endpoints.Up : Endpoints.Down));
        var when = new TextBlock { Text = r.At is { } at ? at.ToLocalTime().ToString("g", L.Culture) : "—", FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
        Grid.SetColumn(when, 1);
        line.Children.Add(when);
        var what = new TextBlock { Text = Endpoints.ResultSummary(r), FontSize = 12, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
        Grid.SetColumn(what, 2);
        line.Children.Add(what);
        return line;
    }

    // ---- editor ----

    private async Task EditEndpoint(EndpointCheck? existing, EndpointDraft? start = null, string? startError = null)
    {
        if (ScheduledCredentials() is not { } creds) return;
        var draft = start ?? (existing is null ? new EndpointDraft() : EndpointDraft.From(existing));

        // Via: the gateway, or an online agent device (the check's current device stays listed even when offline).
        var devices = App.Current.Devices.ToList();
        if (devices.Count == 0)
        {
            try { devices = await creds.Gateway.DevicesAsync(creds.Token); } catch (GatewayException) { }
        }
        var vias = new List<(string Label, string? DeviceId)> { (L.T("Ağ geçidinden (yalnız internetteki hedefler)"), null) };
        foreach (var d in Endpoints.ViaDevices(devices)) vias.Add((L.F("Cihazdan: {0}", d.Name), d.Id));
        if (draft.ViaDeviceId is { } current && !vias.Any(v => string.Equals(v.DeviceId, current, StringComparison.OrdinalIgnoreCase)))
        {
            var name = devices.FirstOrDefault(d => string.Equals(d.Id, current, StringComparison.OrdinalIgnoreCase))?.Name ?? L.T("bilinmeyen cihaz");
            vias.Add((L.F("Cihazdan: {0}", name) + L.T(" (çevrimdışı)"), current));
        }

        var nameBox = new TextBox { Header = L.T("Ad"), Text = draft.Name, MaxLength = Endpoints.MaxName, PlaceholderText = L.T("Web sitesi") };
        var kind = new ComboBox { Header = L.T("Tür"), ItemsSource = new List<string> { "HTTP", "TCP", "TLS" }, SelectedIndex = Math.Max(0, Array.IndexOf(Endpoints.Kinds, draft.Kind)), MinWidth = 200 };
        var target = new TextBox { Header = L.T("Hedef"), Text = draft.Target, FontFamily = MonoFont };
        var via = new ComboBox
        {
            Header = L.T("Nereden kontrol edilsin"),
            ItemsSource = vias.Select(v => v.Label).ToList(),
            SelectedIndex = Math.Max(0, vias.FindIndex(v => string.Equals(v.DeviceId, draft.ViaDeviceId, StringComparison.OrdinalIgnoreCase))),
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        var viaHint = new TextBlock { Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap };
        var interval = new ComboBox
        {
            Header = L.T("Sıklık"),
            ItemsSource = Endpoints.Intervals.Select(Endpoints.IntervalText).ToList(),
            SelectedIndex = Math.Max(0, Array.IndexOf(Endpoints.Intervals, draft.IntervalSeconds)),
            MinWidth = 200,
        };
        var timeout = new NumberBox { Header = L.T("Zaman aşımı (saniye, 1–30)"), Value = draft.TimeoutMs / 1000.0, Minimum = 1, Maximum = 30, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline, Width = 220, HorizontalAlignment = HorizontalAlignment.Left };

        var method = new ComboBox { Header = L.T("Yöntem"), ItemsSource = new List<string> { "GET", "HEAD" }, SelectedIndex = draft.Method == "HEAD" ? 1 : 0, MinWidth = 120 };
        var expectChoices = new List<string> { L.T("2xx (başarılı)"), L.T("2xx-3xx (yönlendirme de olur)"), L.T("Belirli bir kod") };
        var expectIndex = Array.IndexOf(Endpoints.ExpectChoices, draft.ExpectStatus);
        var expect = new ComboBox { Header = L.T("Beklenen durum"), ItemsSource = expectChoices, SelectedIndex = expectIndex >= 0 ? expectIndex : 2, MinWidth = 220 };
        var code = new NumberBox { Header = L.T("Kod"), Value = int.TryParse(draft.ExpectStatus, out var n) ? n : 200, Minimum = 100, Maximum = 599, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact, Width = 110 };
        var contains = new TextBox { Header = L.T("Yanıtta aranacak metin (isteğe bağlı)"), Text = draft.Contains, MaxLength = Endpoints.MaxContains };
        var follow = new CheckBox { Content = L.T("Yönlendirmeleri izle"), IsChecked = draft.FollowRedirects };
        var httpRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        httpRow.Children.Add(method);
        httpRow.Children.Add(expect);
        httpRow.Children.Add(code);
        var http = new StackPanel { Spacing = 8 };
        http.Children.Add(httpRow);
        http.Children.Add(contains);
        http.Children.Add(follow);
        var tlsWarn = new NumberBox { Header = L.T("TLS uyarısı: bitişe kaç gün kala (1–90)"), Value = draft.TlsWarnDays, Minimum = 1, Maximum = 90, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline, Width = 260, HorizontalAlignment = HorizontalAlignment.Left };
        var enabled = new CheckBox { Content = L.T("Etkin (düzenli kontrol edilsin)"), IsChecked = draft.Enabled };
        var error = new TextBlock { Text = startError ?? "", Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        var tryButton = new Button { Content = L.T("Dene") };
        ToolTipService.SetToolTip(tryButton, L.T("Kontrolü kaydetmeden bir kez çalıştırır."));
        var tryResult = new TextBlock { TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
        var tryRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        tryRow.Children.Add(tryButton);
        tryRow.Children.Add(tryResult);

        string KindNow() => Endpoints.Kinds[Math.Clamp(kind.SelectedIndex, 0, Endpoints.Kinds.Length - 1)];

        EndpointDraft Current() => new()
        {
            Name = nameBox.Text ?? "",
            Kind = KindNow(),
            Target = target.Text ?? "",
            ViaDeviceId = via.SelectedIndex >= 0 && via.SelectedIndex < vias.Count ? vias[via.SelectedIndex].DeviceId : null,
            IntervalSeconds = Endpoints.Intervals[Math.Clamp(interval.SelectedIndex, 0, Endpoints.Intervals.Length - 1)],
            TimeoutMs = (int)Math.Round(Num(timeout) * 1000),
            Enabled = enabled.IsChecked == true,
            Method = method.SelectedIndex == 1 ? "HEAD" : "GET",
            ExpectStatus = expect.SelectedIndex is 0 or 1 ? Endpoints.ExpectChoices[expect.SelectedIndex] : ((int)Num(code)).ToString(System.Globalization.CultureInfo.InvariantCulture),
            Contains = contains.Text ?? "",
            FollowRedirects = follow.IsChecked == true,
            TlsWarnDays = (int)Num(tlsWarn),
        };

        void Sync()
        {
            var k = KindNow();
            http.Visibility = k == "http" ? Visibility.Visible : Visibility.Collapsed;
            code.Visibility = expect.SelectedIndex == 2 ? Visibility.Visible : Visibility.Collapsed;
            var https = k == "tls" || (target.Text ?? "").TrimStart().StartsWith("https://", StringComparison.OrdinalIgnoreCase);
            tlsWarn.Visibility = https ? Visibility.Visible : Visibility.Collapsed;
            target.PlaceholderText = k switch
            {
                "tcp" => "db.example.com:5432",
                "tls" => "example.com:443",
                _ => "https://example.com/health",
            };
            var onDevice = via.SelectedIndex > 0;
            viaHint.Text = onDevice
                ? L.T("Kontrolü o cihazdaki ajan çalıştırır; cihazın görebildiği iç ağ adresleri de olur. Cihaz çevrimdışıyken sonuç hata olur.")
                : L.T("Kontrolü ağ geçidi çalıştırır; yalnız internetten erişilebilen adresler. İç ağ (192.168.x, 10.x, localhost) için bir cihaz seç.");
        }
        kind.SelectionChanged += (_, _) => Sync();
        expect.SelectionChanged += (_, _) => Sync();
        via.SelectionChanged += (_, _) => Sync();
        target.TextChanged += (_, _) => Sync();
        Sync();

        tryButton.Click += async (_, _) =>
        {
            var next = Current();
            if (next.Validate() is { } problem)
            {
                tryResult.Text = problem;
                tryResult.Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed);
                return;
            }
            tryButton.IsEnabled = false;
            tryResult.Text = L.T("Deneniyor…");
            tryResult.Foreground = Secondary;
            try
            {
                var r = await creds.Gateway.TestEndpointCheckAsync(creds.Token, next.ToJson());
                var line = Endpoints.ResultSummary(r);
                if (Endpoints.TlsText(r, DateTimeOffset.UtcNow) is { } tls) line += " · " + tls;
                tryResult.Text = line;
                tryResult.Foreground = new SolidColorBrush(r.Ok ? FleetSuccess : FleetDanger);
            }
            catch (GatewayException e)
            {
                tryResult.Text = EndpointError(e);
                tryResult.Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed);
            }
            catch (Exception e) { App.LogCrash(e); }
            finally { tryButton.IsEnabled = true; }
        };

        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(kind);
        row.Children.Add(interval);
        var panel = new StackPanel { Spacing = 10, MinWidth = 480 };
        foreach (var e in new UIElement[] { nameBox, row, target, via, viaHint, timeout, http, tlsWarn, enabled, tryRow, error })
            panel.Children.Add(e);

        EndpointDraft? result = null;
        var dialog = Dialog(existing is null ? L.T("Uç nokta ekle") : L.T("Uç noktayı düzenle"), new ScrollViewer { Content = panel, MaxHeight = 620 }, L.T("Kaydet"));
        dialog.PrimaryButtonClick += (_, args) =>
        {
            var next = Current();
            if (next.Validate() is { } problem)
            {
                error.Text = problem;
                args.Cancel = true;
                return;
            }
            result = next;
        };
        if (await ShowDialog(dialog) != ContentDialogResult.Primary || result is null) return;
        if (ScheduledCredentials() is not { } c) return;
        EndpointCheck saved;
        try
        {
            saved = existing is null
                ? await c.Gateway.CreateEndpointCheckAsync(c.Token, result.ToJson())
                : await c.Gateway.UpdateEndpointCheckAsync(c.Token, existing.Id, result.ToJson());
        }
        catch (GatewayException e) when (e.Status != 403 && e.Kind != GatewayErrorKind.Unauthorized)
        {
            await EditEndpoint(existing, result, EndpointError(e));
            return;
        }
        Show(existing is null ? L.F("{0} eklendi.", result.Name.Trim()) : L.F("{0} kaydedildi.", result.Name.Trim()), InfoBarSeverity.Success);
        await AfterEndpointChange(existing is null ? null : saved.Id);
    }
}
