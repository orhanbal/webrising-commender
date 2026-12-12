using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Alarmlar": the server's alerts (App.Alerts.cs reads them every 30 s).
/// The first tab lists the open ones (critical first, newest first) and the
/// ones resolved in the last 24 hours, with "Onayla" and a click that opens
/// the device's İzleme card, Servisler or Konteynerler. The second tab,
/// "Alarm ayarları", has the person's own notification choices, the mutes
/// (the whole workspace or one device, 1 h / 8 h / 24 h / custom) and the
/// rules of the workspace or of one device ("Varsayılana dön"); rules and
/// mutes are for admins, everyone else sees them read-only. The nav item
/// carries the open count.
/// </summary>
public sealed partial class ServersWindow
{
    private readonly NavigationViewItem _alertsItem = new() { Content = L.T("Alarmlar"), Tag = "alerts", Icon = Icons.Make(IconName.Notification) };
    private readonly InfoBadge _alertsBadge = new() { Visibility = Visibility.Collapsed };
    private int _alertsVisit;
    private bool _alertsSettingsTab;
    private StackPanel? _alertsList;
    private TextBlock? _alertsStatus;
    private StackPanel? _alertSettingsPanel;
    /// <summary>The page's own read of the last day (also resolved ones from before the app started).</summary>
    private readonly Dictionary<string, AlertItem> _alertsPageItems = [];
    /// <summary>The settings scope picked on the page: "" the workspace, "d:{id}" or "s:{id}".</summary>
    private string _alertRuleScope = "";
    private string _alertMuteScope = "";

    private void InitAlerts()
    {
        _alertsItem.InfoBadge = _alertsBadge;
        App.Current.AlertsChanged += OnAlertsChanged;
        SyncAlertsBadge();
    }

    /// <summary>From a notification, the panel or the tray: the Alarmlar page.</summary>
    public void OpenAlerts() => Navigate("alerts");

    private void SyncAlertsBadge()
    {
        var count = App.Current.OpenAlertCount;
        _alertsBadge.Value = count;
        _alertsBadge.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private bool OnAlertsPage(int visit) =>
        visit == _alertsVisit && (_nav.SelectedItem as NavigationViewItem)?.Tag as string == "alerts";

    private void OnAlertsChanged()
    {
        try
        {
            SyncAlertsBadge();
            if (!OnAlertsPage(_alertsVisit)) return;
            foreach (var item in App.Current.KnownAlerts) MergeAlert(item);
            RenderAlertList();
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void MergeAlert(AlertItem item)
    {
        if (_alertsPageItems.TryGetValue(item.Id, out var known) && known.UpdatedAt > item.UpdatedAt) return;
        _alertsPageItems[item.Id] = item;
    }

    private static Windows.UI.Color AlertColor(AlertItem item) =>
        !item.IsOpen ? FleetSuccess : item.IsCritical ? FleetDanger : FleetWarning;

    private void ShowAlertsPage()
    {
        var visit = ++_alertsVisit;
        var title = L.T("Alarmlar");
        var subtitle = L.T("Sunucunun izlediği sorunlar: dolan disk, yüksek işlemci ya da bellek, çevrimdışı cihaz, duran servis ya da konteyner. 30 saniyede bir yenilenir.");
        if (App.Current.Credentials() is null)
        {
            var signedOut = new TextBlock { Text = L.T("Alarmları görmek için oturum aç."), TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
            SetPage(Page(title, subtitle, signedOut, ActionButton(L.T("Oturum aç…"), IconName.SignIn, () => App.Current.ShowPanel(), accent: true)));
            return;
        }
        _alertsStatus = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary, Text = L.T("Yükleniyor…") };
        _alertsList = new StackPanel { Spacing = 8 };
        var listBody = new StackPanel { Spacing = 10 };
        listBody.Children.Add(_alertsStatus);
        listBody.Children.Add(_alertsList);
        var listView = new ScrollViewer { Content = listBody };
        _alertSettingsPanel = new StackPanel { Spacing = 14, MaxWidth = 820, HorizontalAlignment = HorizontalAlignment.Left };
        var settingsView = new ScrollViewer { Content = _alertSettingsPanel };

        var tabs = new SelectorBar();
        var listTab = new SelectorBarItem { Text = L.T("Alarmlar"), Icon = Icons.Make(IconName.Notification) };
        var settingsTab = new SelectorBarItem { Text = L.T("Alarm ayarları"), Icon = Icons.Make(IconName.Settings) };
        tabs.Items.Add(listTab);
        tabs.Items.Add(settingsTab);
        var content = new Grid { RowSpacing = 10 };
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        content.Children.Add(tabs);
        Grid.SetRow(listView, 1);
        Grid.SetRow(settingsView, 1);
        content.Children.Add(listView);
        content.Children.Add(settingsView);
        void ShowTab()
        {
            listView.Visibility = _alertsSettingsTab ? Visibility.Collapsed : Visibility.Visible;
            settingsView.Visibility = _alertsSettingsTab ? Visibility.Visible : Visibility.Collapsed;
            if (_alertsSettingsTab) _ = LoadAlertSettings(visit);
        }
        tabs.SelectionChanged += (_, _) =>
        {
            try
            {
                var settings = ReferenceEquals(tabs.SelectedItem, settingsTab);
                if (settings == _alertsSettingsTab) return;
                _alertsSettingsTab = settings;
                ShowTab();
            }
            catch (Exception e) { App.LogCrash(e); }
        };
        Icons.FollowSelection(tabs);
        var refresh = ActionButton(L.T("Yenile"), IconName.Refresh, () =>
        {
            App.Current.RequestAlerts(settings: true);
            _ = LoadAlertList(visit);
            if (_alertsSettingsTab) _ = LoadAlertSettings(visit);
        });
        SetPage(Page(title, subtitle, content, refresh));
        tabs.SelectedItem = _alertsSettingsTab ? settingsTab : listTab;
        ShowTab();
        _alertsPageItems.Clear();
        foreach (var item in App.Current.KnownAlerts) MergeAlert(item);
        RenderAlertList();
        _ = LoadAlertList(visit);
    }

    /// <summary>All open alerts and everything that changed in the last day.</summary>
    private async Task LoadAlertList(int visit)
    {
        if (App.Current.Credentials() is not { } c) return;
        try
        {
            var since = DateTimeOffset.UtcNow - Alerts.RecentResolved;
            var open = await c.Gateway.AlertsAsync(c.Token, Alerts.ListPath(Alerts.Open, null));
            var recent = await c.Gateway.AlertsAsync(c.Token, Alerts.ListPath("all", since.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture)));
            if (!OnAlertsPage(visit)) return;
            foreach (var item in open.Items.Concat(recent.Items)) MergeAlert(item);
            if (_alertsStatus is not null) _alertsStatus.Tag = null;
            RenderAlertList();
        }
        catch (GatewayException e)
        {
            if (!OnAlertsPage(visit) || _alertsStatus is null) return;
            _alertsStatus.Tag = e.Status == 404 && e.Code.Length == 0 ? L.T("Bu sunucu alarmları henüz desteklemiyor.") : e.Message;
            RenderAlertList();
        }
    }

    private void RenderAlertList()
    {
        if (_alertsList is null || _alertsStatus is null) return;
        var now = DateTimeOffset.UtcNow;
        var items = Alerts.Order(_alertsPageItems.Values, now);
        var open = Alerts.OpenCount(items);
        var error = _alertsStatus.Tag as string ?? App.Current.AlertsError;
        _alertsStatus.Text = error is not null ? error
            : items.Count == 0 ? L.T("Açık alarm yok. Son 24 saatte düzelen de yok.")
            : open == 0 ? L.T("Açık alarm yok.")
            : L.F("{0} açık alarm", open);
        _alertsList.Children.Clear();
        var resolvedHeader = false;
        foreach (var item in items)
        {
            if (!item.IsOpen && !resolvedHeader)
            {
                resolvedHeader = true;
                _alertsList.Children.Add(new TextBlock { Text = L.T("Son 24 saatte düzelenler"), FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 10, 0, 0) });
            }
            _alertsList.Children.Add(AlertRow(item, now));
        }
    }

    private UIElement AlertRow(AlertItem item, DateTimeOffset now)
    {
        var color = AlertColor(item);
        var row = new Grid
        {
            ColumnSpacing = 12,
            Padding = new Thickness(14, 10, 14, 10),
            CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
        };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var icon = Icons.Make(item.IsOpen ? IconName.Error : IconName.Check, size: 20, foreground: new SolidColorBrush(color));
        icon.VerticalAlignment = VerticalAlignment.Center;
        row.Children.Add(icon);

        var text = new StackPanel { Spacing = 2 };
        var head = new TextBlock { TextWrapping = TextWrapping.Wrap };
        head.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = item.Name, FontWeight = FontWeights.SemiBold });
        head.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + Alerts.RuleText(item) });
        text.Children.Add(head);
        var meta = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var badge = new Border
        {
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(6, 1, 6, 2),
            Background = new SolidColorBrush(Microsoft.UI.ColorHelper.FromArgb(48, color.R, color.G, color.B)),
            Child = new TextBlock { Text = Alerts.StateText(item.State), FontSize = 12 },
        };
        meta.Children.Add(badge);
        if (item.IsOpen) meta.Children.Add(new TextBlock { Text = Alerts.SeverityText(item.Severity), FontSize = 12, Foreground = new SolidColorBrush(color), VerticalAlignment = VerticalAlignment.Center });
        var when = item.IsOpen ? Alerts.When(item, now) : L.F("düzeldi {0}", FleetView.Ago(item.ResolvedAt ?? item.UpdatedAt, now));
        if (item.State == Alerts.Acknowledged && !string.IsNullOrEmpty(item.AcknowledgedBy)) when += " · " + L.F("onaylayan: {0}", item.AcknowledgedBy);
        meta.Children.Add(new TextBlock { Text = when, FontSize = 12, Foreground = Secondary, VerticalAlignment = VerticalAlignment.Center });
        text.Children.Add(meta);
        Grid.SetColumn(text, 1);
        row.Children.Add(text);

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        if (item.State == Alerts.Open)
        {
            var ack = new Button { Content = L.T("Onayla") };
            ToolTipService.SetToolTip(ack, L.T("Ekibe ilgilendiğini bildirir; cihazda hiçbir şey değişmez."));
            ack.Click += async (_, _) =>
            {
                ack.IsEnabled = false;
                try
                {
                    MergeAlert(await App.Current.AcknowledgeAlertAsync(item.Id));
                    RenderAlertList();
                }
                catch (GatewayException e)
                {
                    ack.IsEnabled = true;
                    Show(e.Code == "already_resolved" ? L.T("Bu alarm zaten düzelmiş.") : e.Message, InfoBarSeverity.Warning);
                    App.Current.RequestAlerts();
                }
            };
            actions.Children.Add(ack);
        }
        var details = new Button { Content = L.T("Ayrıntılar") };
        ToolTipService.SetToolTip(details, L.T("Alarm anındaki ölçümler, olaylar ve log satırları; yalnız okunur."));
        details.Click += (_, _) =>
        {
            try { AlertContextWindow.OpenFor(item); }
            catch (Exception e) { App.LogCrash(e); }
        };
        actions.Children.Add(details);
        var openButton = new Button { Content = AlertDestinationText(item) };
        openButton.Click += (_, _) => OpenAlertDestination(item);
        actions.Children.Add(openButton);
        Grid.SetColumn(actions, 2);
        row.Children.Add(actions);
        return row;
    }

    private static string AlertDestinationText(AlertItem item) => Alerts.Destination(item) switch
    {
        AlertDestination.Endpoint => L.T("Uç noktayı göster"),
        AlertDestination.Services => L.T("Servisler"),
        AlertDestination.Containers => L.T("Konteynerler"),
        _ => L.T("İzleme'de göster"),
    };

    private void OpenAlertDestination(AlertItem item)
    {
        DeviceSubject? subject = item.DeviceId is { } d
            ? DeviceSubject.Device(d, item.Name, App.Current.Fleet.FirstOrDefault(f => string.Equals(f.Id, d, StringComparison.OrdinalIgnoreCase))?.Platform)
            : item.SshTargetId is { } s ? DeviceSubject.Ssh(s, item.Name) : null;
        switch (Alerts.Destination(item))
        {
            case AlertDestination.Endpoint when item.EndpointId.Length > 0:
                OpenEndpoint(item.EndpointId);
                break;
            case AlertDestination.Services when subject is { } services:
                OpenDeviceWindow(() => DeviceServicesWindow.OpenFor(services));
                break;
            case AlertDestination.Containers when subject is { } containers:
                OpenDeviceWindow(() => DeviceContainersWindow.OpenFor(containers));
                break;
            default:
                OpenMonitorFor(item.Name);
                break;
        }
    }

    // ---- Alarm ayarları ----

    private async Task LoadAlertSettings(int visit)
    {
        if (App.Current.Credentials() is not { } c || _alertSettingsPanel is null) return;
        if (App.Current.AlertSettings is { } cached) RenderAlertSettings(cached);
        else
        {
            _alertSettingsPanel.Children.Clear();
            _alertSettingsPanel.Children.Add(new TextBlock { Text = L.T("Yükleniyor…"), Foreground = Secondary });
        }
        try
        {
            var settings = await c.Gateway.AlertSettingsAsync(c.Token);
            App.Current.SetAlertSettings(settings);
            if (OnAlertsPage(visit) && _alertsSettingsTab) RenderAlertSettings(settings);
        }
        catch (GatewayException e)
        {
            if (!OnAlertsPage(visit) || _alertSettingsPanel is null) return;
            if (App.Current.AlertSettings is null)
            {
                _alertSettingsPanel.Children.Clear();
                _alertSettingsPanel.Children.Add(new TextBlock { Text = e.Message, TextWrapping = TextWrapping.Wrap, Foreground = Secondary });
            }
            else Show(e.Message, InfoBarSeverity.Warning);
        }
    }

    /// <summary>Runs one settings change, then reads the settings again and redraws them.</summary>
    private async Task ChangeAlertSettings(Func<GatewayClient, string, Task> change, string? done = null)
    {
        if (App.Current.Credentials() is not { } c) return;
        var visit = _alertsVisit;
        try
        {
            await change(c.Gateway, c.Token);
            if (done is not null) Show(done, InfoBarSeverity.Success);
        }
        catch (GatewayException e)
        {
            Show(e.ServerMessage is { Length: > 0 } m && e.Status == 400 ? m : e.Message, InfoBarSeverity.Error);
        }
        await LoadAlertSettings(visit);
    }

    private static TextBlock SectionTitle(string text) =>
        new() { Text = text, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };

    private static string ScopeKey(string? deviceId, string? sshTargetId) =>
        deviceId is not null ? "d:" + deviceId : sshTargetId is not null ? "s:" + sshTargetId : "";

    private ComboBox ScopePicker(AlertSettings settings, string selected, string workspaceText, Action<string> changed)
    {
        var box = new ComboBox { MinWidth = 280 };
        box.Items.Add(new ComboBoxItem { Content = workspaceText, Tag = "" });
        foreach (var t in settings.Targets)
            box.Items.Add(new ComboBoxItem { Content = t.Kind == "ssh" ? L.F("{0} (SSH)", t.Name) : t.Name, Tag = ScopeKey(t.DeviceId, t.SshTargetId) });
        box.SelectedItem = box.Items.OfType<ComboBoxItem>().FirstOrDefault(i => (string)i.Tag == selected) ?? box.Items[0];
        box.SelectionChanged += (_, _) =>
        {
            try { if (box.SelectedItem is ComboBoxItem { Tag: string key }) changed(key); }
            catch (Exception e) { App.LogCrash(e); }
        };
        return box;
    }

    private void RenderAlertSettings(AlertSettings settings)
    {
        if (_alertSettingsPanel is null) return;
        var panel = _alertSettingsPanel;
        panel.Children.Clear();
        var now = DateTimeOffset.UtcNow;

        // ---- my notifications ----
        panel.Children.Add(SectionTitle(L.T("Bildirimlerim")));
        var local = new ToggleSwitch { Header = L.T("Bu bilgisayarda bildirim göster"), IsOn = App.Current.Settings.MonitorAlerts };
        local.Toggled += (_, _) => { App.Current.Settings.MonitorAlerts = local.IsOn; App.Current.SaveSettings(); };
        panel.Children.Add(local);
        var prefs = settings.Preferences;
        var push = new ToggleSwitch { Header = L.T("Telefona anlık bildirim"), IsOn = prefs.Push };
        push.Toggled += (_, _) => _ = ChangeAlertSettings((g, t) => g.PutAlertPreferencesAsync(t, Alerts.PreferencesBody(push: push.IsOn)));
        panel.Children.Add(push);
        var email = new ToggleSwitch { Header = L.T("E-posta"), IsOn = prefs.Email };
        email.Toggled += (_, _) => _ = ChangeAlertSettings((g, t) => g.PutAlertPreferencesAsync(t, Alerts.PreferencesBody(email: email.IsOn)));
        panel.Children.Add(email);
        var severity = new ComboBox { Header = L.T("En düşük önem"), MinWidth = 280 };
        severity.Items.Add(new ComboBoxItem { Content = L.T("Tüm alarmlar (uyarı ve kritik)"), Tag = Alerts.Warning });
        severity.Items.Add(new ComboBoxItem { Content = L.T("Yalnız kritik alarmlar"), Tag = Alerts.Critical });
        severity.SelectedIndex = prefs.MinSeverity == Alerts.Critical ? 1 : 0;
        severity.SelectionChanged += (_, _) =>
        {
            if (severity.SelectedItem is ComboBoxItem { Tag: string level } && level != prefs.MinSeverity)
                _ = ChangeAlertSettings((g, t) => g.PutAlertPreferencesAsync(t, Alerts.PreferencesBody(minSeverity: level)));
        };
        panel.Children.Add(severity);

        if (!settings.CanEdit)
            panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Informational, Message = L.T("Kuralları ve sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir.") });

        // ---- mutes ----
        panel.Children.Add(SectionTitle(L.T("Sessize alma")));
        panel.Children.Add(new TextBlock { Text = L.T("Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        if (settings.Mutes.Count == 0)
            panel.Children.Add(new TextBlock { Text = L.T("Sessize alınmış bir şey yok."), Foreground = Secondary });
        foreach (var mute in settings.Mutes)
        {
            var line = new Grid { ColumnSpacing = 12 };
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var who = mute.IsWorkspace ? L.T("Tüm çalışma alanı") : mute.TargetName;
            line.Children.Add(new TextBlock
            {
                Text = who + " · " + (mute.Until is { } u ? Alerts.MutedUntilText(u, now) : ""),
                VerticalAlignment = VerticalAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
            });
            if (settings.CanEdit)
            {
                var remove = new Button { Content = L.T("Kaldır") };
                var id = mute.Id;
                remove.Click += (_, _) => _ = ChangeAlertSettings((g, t) => g.RemoveAlertMuteAsync(t, id), L.T("Sessize alma kaldırıldı."));
                Grid.SetColumn(remove, 1);
                line.Children.Add(remove);
            }
            panel.Children.Add(line);
        }
        if (settings.CanEdit)
        {
            var scope = ScopePicker(settings, _alertMuteScope, L.T("Tüm çalışma alanı"), key => _alertMuteScope = key);
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            buttons.Children.Add(scope);
            void Mute(int minutes)
            {
                var target = settings.Targets.FirstOrDefault(t => ScopeKey(t.DeviceId, t.SshTargetId) == _alertMuteScope);
                _ = ChangeAlertSettings((g, t) => g.AddAlertMuteAsync(t, Alerts.MuteBody(target?.DeviceId, target?.SshTargetId, minutes)),
                    L.F("{0} sessize alındı.", target?.Name ?? L.T("Tüm çalışma alanı")));
            }
            foreach (var minutes in Alerts.MuteChoices)
            {
                var b = new Button { Content = Alerts.MuteChoiceText(minutes) };
                b.Click += (_, _) => Mute(minutes);
                buttons.Children.Add(b);
            }
            var custom = new NumberBox { Value = 2, Minimum = 1, Maximum = Alerts.MaxMuteMinutes / 60, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact, Width = 96, VerticalAlignment = VerticalAlignment.Center };
            ToolTipService.SetToolTip(custom, L.T("Saat (en çok 720)"));
            var customButton = new Button { Content = L.T("saat sessize al") };
            customButton.Click += (_, _) => { if (!double.IsNaN(custom.Value)) Mute((int)Math.Round(custom.Value) * 60); };
            buttons.Children.Add(custom);
            buttons.Children.Add(customButton);
            panel.Children.Add(new ScrollViewer { Content = buttons, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled });
        }

        // ---- rules ----
        panel.Children.Add(SectionTitle(L.T("Kurallar")));
        panel.Children.Add(new TextBlock { Text = L.T("Çalışma alanının kuralları tüm cihazlara uygulanır; bir cihaz seçip yalnız ona özel değer verebilirsin."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        if (_alertRuleScope.Length > 0 && settings.Targets.All(t => ScopeKey(t.DeviceId, t.SshTargetId) != _alertRuleScope)) _alertRuleScope = "";
        panel.Children.Add(ScopePicker(settings, _alertRuleScope, L.T("Çalışma alanı (tüm cihazlar)"), key =>
        {
            _alertRuleScope = key;
            RenderAlertSettings(settings);
        }));
        var scopeTarget = settings.Targets.FirstOrDefault(t => ScopeKey(t.DeviceId, t.SshTargetId) == _alertRuleScope);
        var rules = scopeTarget?.Rules ?? settings.Rules;
        foreach (var rule in rules) panel.Children.Add(RuleRow(rule, scopeTarget, settings.CanEdit));
    }

    private UIElement RuleRow(AlertRuleView rule, AlertTargetSettings? target, bool canEdit)
    {
        var card = new StackPanel
        {
            Spacing = 8,
            Padding = new Thickness(14, 10, 14, 12),
            CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
        };
        var head = new TextBlock { TextWrapping = TextWrapping.Wrap };
        head.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = Alerts.RuleName(rule.Rule), FontWeight = FontWeights.SemiBold });
        head.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + Alerts.SeverityText(rule.Severity) + " · " + Alerts.SourceText(rule.Source) });
        card.Children.Add(head);
        var controls = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        var enabled = new ToggleSwitch { IsOn = rule.Enabled, IsEnabled = canEdit, OnContent = L.T("Açık"), OffContent = L.T("Kapalı"), MinWidth = 0, VerticalAlignment = VerticalAlignment.Bottom };
        controls.Children.Add(enabled);
        NumberBox? threshold = null;
        if (rule.Kind != "state" || Alerts.IsTemperature(rule.Rule))
        {
            threshold = new NumberBox
            {
                Header = Alerts.ThresholdHeader(rule.Rule, rule.Kind),
                Value = rule.Threshold ?? double.NaN,
                Minimum = Alerts.ThresholdMinimum(rule.Rule, rule.Kind),
                Maximum = Alerts.ThresholdMaximum(rule.Rule, rule.Kind),
                IsEnabled = canEdit,
                Width = 130,
                SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact,
            };
            controls.Children.Add(threshold);
        }
        var samples = new NumberBox
        {
            Header = L.T("Art arda ölçüm"),
            Value = rule.Samples,
            Minimum = 1,
            Maximum = rule.Rule switch
            {
                "service_failed" or "container_down" or "zombies" or "tls_expiry" => 1,
                "endpoint_down" or "endpoint_slow" => 10,
                _ => 60,
            },
            IsEnabled = canEdit,
            Width = 130,
            SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Compact,
        };
        ToolTipService.SetToolTip(samples, L.T("Alarm açılmadan önce kaç ölçüm (dakikada bir) üst üste eşiği aşmalı."));
        controls.Children.Add(samples);
        card.Children.Add(new ScrollViewer { Content = controls, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled });
        if (canEdit)
        {
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            var save = new Button { Content = L.T("Kaydet"), Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
            save.Click += (_, _) =>
            {
                double? t = threshold is { } box && !double.IsNaN(box.Value) && box.Value != rule.Threshold ? box.Value : null;
                int? s = !double.IsNaN(samples.Value) && (int)samples.Value != rule.Samples ? (int)samples.Value : null;
                bool? e = enabled.IsOn != rule.Enabled ? enabled.IsOn : null;
                if (t is null && s is null && e is null) return;
                _ = ChangeAlertSettings((g, token) => g.PutAlertRuleAsync(token,
                    Alerts.RuleBody(rule.Rule, target?.DeviceId, target?.SshTargetId, e, t, s)), L.T("Kural kaydedildi."));
            };
            buttons.Children.Add(save);
            var own = target is null ? rule.Source == "workspace" : rule.Source == "target";
            if (own)
            {
                var reset = new Button { Content = L.T("Varsayılana dön") };
                ToolTipService.SetToolTip(reset, target is null
                    ? L.T("Çalışma alanının değeri kalkar, kural varsayılan değerlere döner.")
                    : L.T("Bu cihaza özel değer kalkar, çalışma alanının kuralı geçerli olur."));
                reset.Click += (_, _) => _ = ChangeAlertSettings((g, token) => g.PutAlertRuleAsync(token,
                    Alerts.ResetBody(rule.Rule, target?.DeviceId, target?.SshTargetId)), L.T("Kural varsayılana döndü."));
                buttons.Children.Add(reset);
            }
            card.Children.Add(buttons);
        }
        return card;
    }
}
