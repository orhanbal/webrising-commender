using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// What took over the old Management Center panel inside this window: the
/// menu in two views (Basit / Uzman), the problem bars above every page, and
/// the pages Ana sayfa, Onaylar, the sign-in page and the merged Ayarlar.
/// </summary>
public sealed partial class ServersWindow
{
    private static App CenterApp => App.Current;

    // ---- the menu ----

    private readonly NavigationViewItem _homeItem = new() { Content = L.T("Ana sayfa"), Tag = "home", Icon = Icons.Make(IconName.App) };
    private readonly NavigationViewItem _approvalsItem = new() { Content = L.T("Onaylar"), Tag = "approvals", Icon = Icons.Make(IconName.Approvals) };
    private readonly InfoBadge _approvalsBadge = new() { Visibility = Visibility.Collapsed };
    private readonly NavigationViewItem _monitorItem = new() { Content = L.T("İzleme"), Tag = "monitor", Icon = Icons.Make(IconName.Activity) };
    private readonly NavigationViewItem _keysItem = new() { Content = L.T("Anahtarlar"), Tag = "keys", Icon = Icons.Make(IconName.Key) };
    private readonly NavigationViewItem _identitiesItem = new() { Content = L.T("Kimlikler"), Tag = "identities", Icon = Icons.Make(IconName.Identity) };
    private readonly NavigationViewItem _snippetsItem = new() { Content = L.T("Parçacıklar"), Tag = "snippets", Icon = Icons.Make(IconName.Snippet) };
    private readonly NavigationViewItem _tunnelsItem = new() { Content = L.T("Tüneller"), Tag = "tunnels", Icon = Icons.Make(IconName.Tunnel) };
    private readonly NavigationViewItem _knownItem = new() { Content = L.T("Bilinen sunucular"), Tag = "known", Icon = Icons.Make(IconName.KnownHosts) };
    private readonly NavigationViewItem _historyItem = new() { Content = L.T("Geçmiş"), Tag = "history", Icon = Icons.Make(IconName.History) };
    private readonly NavigationViewItem _scheduledItem = new() { Content = L.T("Zamanlanmış görevler"), Tag = "scheduled", Icon = Icons.Make(IconName.Calendar) };
    private readonly NavigationViewItem _aiItem = new() { Content = AiAccessText.PageTitle, Tag = "ai", Icon = Icons.Make(IconName.Ai) };
    private readonly NavigationViewItem _advancedItem = new() { Content = L.T("Gelişmiş araçlar"), Icon = Icons.Make(IconName.MoreCircle), SelectsOnInvoked = false };
    private readonly NavigationViewItem _settingsItem = new() { Content = L.T("Ayarlar"), Tag = "settings", Icon = Icons.Make(IconName.Settings) };
    private FrameworkElement? _paneSwitch;
    private bool _navHooked;

    /// <summary>The page shown now ("home", "hosts", "approvals", ...).</summary>
    private string _section = "";
    private Phase? _lastPhase;

    private bool Simple => CenterApp.ViewMode == ViewModes.Simple;

    /// <summary>Sunucular in Uzman, Cihazlarım in Basit.</summary>
    private string HostsTitle => Simple ? L.T("Cihazlarım") : L.T("Sunucular");

    /// <summary>The tools that are only in Uzman's main list (and under "Gelişmiş araçlar" in Basit).</summary>
    private IEnumerable<NavigationViewItem> ToolItems() =>
        [_endpointsItem, _keysItem, _identitiesItem, _knownItem, _snippetsItem, _tunnelsItem, _scheduledItem, _historyItem];

    private IEnumerable<NavigationViewItem> AllNavItems() =>
        _nav.MenuItems.OfType<NavigationViewItem>()
            .Concat(_advancedItem.MenuItems.OfType<NavigationViewItem>())
            .Concat(_nav.FooterMenuItems.OfType<NavigationViewItem>());

    /// <summary>
    /// Builds the menu for the chosen view. Uzman: the main pages, then
    /// "Altyapı &amp; araçlar" with the tools a bit smaller. Basit: Ana sayfa,
    /// Cihazlarım, Alarmlar, Onaylar, Yapay zekâ and the rest folded under
    /// "Gelişmiş araçlar". Ayarlar and the view switch are at the bottom.
    /// </summary>
    private void BuildNav()
    {
        // An element has one parent: every list is emptied before the items go back in.
        _nav.MenuItems.Clear();
        _advancedItem.MenuItems.Clear();
        _nav.FooterMenuItems.Clear();
        _approvalsItem.InfoBadge = _approvalsBadge;
        var simple = Simple;
        _hostsItem.Content = HostsTitle;
        var small = new List<NavigationViewItem> { _terminalsItem, _monitorItem };
        small.AddRange(ToolItems());
        small.Add(_aiItem);
        foreach (var item in small) item.FontSize = simple ? 14 : 13;
        _terminalsItem.FontSize = 14;
        _monitorItem.FontSize = 14;
        _aiItem.FontSize = 14;
        if (simple)
        {
            _nav.MenuItems.Add(_homeItem);
            _nav.MenuItems.Add(_hostsItem);
            _nav.MenuItems.Add(_alertsItem);
            _nav.MenuItems.Add(_approvalsItem);
            _nav.MenuItems.Add(_aiItem);
            _advancedItem.MenuItems.Add(_terminalsItem);
            _advancedItem.MenuItems.Add(_monitorItem);
            foreach (var item in ToolItems()) _advancedItem.MenuItems.Add(item);
            _advancedItem.IsExpanded = false;
            _nav.MenuItems.Add(_advancedItem);
        }
        else
        {
            _nav.MenuItems.Add(_hostsItem);
            _nav.MenuItems.Add(_terminalsItem);
            _nav.MenuItems.Add(_monitorItem);
            _nav.MenuItems.Add(_alertsItem);
            _nav.MenuItems.Add(_approvalsItem);
            _nav.MenuItems.Add(new NavigationViewItemSeparator());
            _nav.MenuItems.Add(new NavigationViewItemHeader { Content = L.T("Altyapı & araçlar").ToUpperInvariant(), FontSize = 11 });
            foreach (var item in ToolItems()) _nav.MenuItems.Add(item);
            _aiItem.FontSize = 13;
            _nav.MenuItems.Add(_aiItem);
        }
        _nav.FooterMenuItems.Add(_settingsItem);
        _paneSwitch ??= ModeSwitch(compact: true);
        _paneSwitch.Margin = new Thickness(12, 4, 12, 8);
        _nav.PaneFooter = _paneSwitch;
        if (!_navHooked)
        {
            _navHooked = true;
            // The folded tools show their Bold icon too when selected.
            _nav.SelectionChanged += (_, _) =>
            {
                try
                {
                    foreach (var child in _advancedItem.MenuItems.OfType<NavigationViewItem>())
                        Icons.SetActive(child.Icon, ReferenceEquals(child, _nav.SelectedItem));
                }
                catch (Exception e) { App.LogCrash(e); }
            };
            // The switch needs the open pane's width; with the pane folded it is hidden.
            _nav.PaneOpening += (_, _) => { if (_paneSwitch is { } s) s.Visibility = Visibility.Visible; };
            _nav.PaneClosing += (_, _) => { if (_paneSwitch is { } s) s.Visibility = Visibility.Collapsed; };
        }
    }

    /// <summary>The Basit / Uzman switch changed the view: the menu again, and the page when it looks different.</summary>
    public void ApplyViewMode()
    {
        BuildNav();
        var section = _section;
        if (section == "home" && !Simple) Navigate("hosts");
        else if (section is "hosts" or "approvals" or "home") Navigate(section);
        else SelectItem(section);
        RenderTopBars();
    }

    /// <summary>Opens a page of this window (from the tray, a notification, the Dock).</summary>
    public void OpenPage(string section) => Navigate(section);

    /// <summary>The sign-in finished: from the sign-in page to the start page.</summary>
    public void SignedIn()
    {
        if (_section is "signin" or "") Navigate(ViewModes.StartPage(CenterApp.ViewMode));
    }

    private void SelectItem(string section)
    {
        var match = AllNavItems().FirstOrDefault(i => i.Tag as string == section);
        if (match is not null && _advancedItem.MenuItems.Contains(match)) _advancedItem.IsExpanded = true;
        _nav.SelectedItem = match;
    }

    /// <summary>Two buttons side by side: Basit | Uzman.</summary>
    private static FrameworkElement ModeSwitch(bool compact)
    {
        var simple = new ToggleButton { Content = L.T("Basit"), HorizontalAlignment = HorizontalAlignment.Stretch, MinWidth = compact ? 0 : 110 };
        var expert = new ToggleButton { Content = L.T("Uzman"), HorizontalAlignment = HorizontalAlignment.Stretch, MinWidth = compact ? 0 : 110 };
        AutomationProperties.SetName(simple, L.T("Basit görünüm"));
        AutomationProperties.SetName(expert, L.T("Uzman görünüm"));
        var row = new Grid { ColumnSpacing = 4, HorizontalAlignment = compact ? HorizontalAlignment.Stretch : HorizontalAlignment.Left };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.Children.Add(simple);
        Grid.SetColumn(expert, 1);
        row.Children.Add(expert);
        void Sync()
        {
            var mode = CenterApp.ViewMode;
            simple.IsChecked = mode == ViewModes.Simple;
            expert.IsChecked = mode == ViewModes.Expert;
        }
        simple.Click += (_, _) => { CenterApp.SetViewMode(ViewModes.Simple); Sync(); };
        expert.Click += (_, _) => { CenterApp.SetViewMode(ViewModes.Expert); Sync(); };
        row.Loaded += (_, _) => { CenterApp.Changed -= Sync; CenterApp.Changed += Sync; Sync(); };
        row.Unloaded += (_, _) => CenterApp.Changed -= Sync;
        Sync();
        return row;
    }

    // ---- the problem bars above every page ----

    private readonly InfoBar _autonomyBar = new() { Severity = InfoBarSeverity.Warning, IsClosable = false, Title = L.T("Otonom mod açık") };
    private readonly InfoBar _errorBar = new() { Severity = InfoBarSeverity.Error, IsClosable = true };
    private readonly InfoBar _signInBar = new() { Severity = InfoBarSeverity.Informational, IsClosable = true, Title = L.T("Oturum açılmadı") };
    private readonly InfoBar _agentBar = new() { Severity = InfoBarSeverity.Error, IsClosable = false };
    private readonly InfoBar _notifyBar = new() { Severity = InfoBarSeverity.Warning, IsClosable = false, Title = L.T("Windows bildirimleri kapalı") };
    private readonly InfoBar _alarmBar = new() { Severity = InfoBarSeverity.Error, IsClosable = false };
    private readonly InfoBar _updateBar = new() { Severity = InfoBarSeverity.Success, IsClosable = false };
    private readonly Button _updateBarButton = new() { Content = L.T("Şimdi güncelle") };
    private readonly ProgressBar _updateBarProgress = new() { Maximum = 100, Margin = new Thickness(0, 0, 0, 8), Visibility = Visibility.Collapsed };
    private bool _signInBarClosed;

    private UIElement BuildTopBars()
    {
        var stack = new StackPanel { Spacing = 6, Margin = new Thickness(28, 12, 28, 0) };
        _info.Margin = new Thickness(0);
        var stop = new Button { Content = L.T("Hepsini durdur") };
        stop.Click += async (_, _) => await CenterUi.RunAsync(CenterApp.StopAutonomyAsync);
        _autonomyBar.ActionButton = stop;
        _errorBar.CloseButtonClick += (_, _) => { CenterApp.Error = null; CenterApp.Publish(); };
        var signIn = new Button { Content = L.T("Oturum aç…") };
        signIn.Click += (_, _) => Navigate("signin");
        _signInBar.ActionButton = signIn;
        _signInBar.Message = L.T("Onay istekleri, alarmlar ve cihazların için oturum aç.");
        _signInBar.CloseButtonClick += (_, _) => _signInBarClosed = true;
        var agent = new Button { Content = L.T("Ajanı başlat") };
        agent.Click += async (_, _) => await CenterApp.SetAgentEnabledAsync(true);
        _agentBar.ActionButton = agent;
        _agentBar.Message = Texts.AgentOffWarning;
        var allow = new Button { Content = L.T("Bildirimlere izin ver") };
        allow.Click += (_, _) => App.OpenNotificationSettings();
        _notifyBar.ActionButton = allow;
        var alarms = new Button { Content = L.T("Alarmları aç") };
        alarms.Click += (_, _) => Navigate("alerts");
        _alarmBar.ActionButton = alarms;
        _updateBarButton.Style = CenterUi.StyleOf("AccentButtonStyle");
        _updateBarButton.Click += (_, _) => CenterApp.UpdateAgent();
        _updateBar.ActionButton = _updateBarButton;
        _updateBar.Content = _updateBarProgress;
        foreach (var bar in new UIElement[] { _autonomyBar, _errorBar, _agentBar, _notifyBar, _alarmBar, _updateBar, _signInBar, _info })
            stack.Children.Add(bar);
        return stack;
    }

    /// <summary>
    /// The bars and the Onaylar badge, after every change. Autonomous mode
    /// and an error show in both views; the rest only in Uzman (Basit shows
    /// them on Ana sayfa as plain status pills).
    /// </summary>
    private void RenderTopBars()
    {
        var center = CenterApp;
        var signedIn = center.Phase == Phase.SignedIn;
        var expert = !Simple;
        Open(_autonomyBar, signedIn && center.Autonomy.Count > 0);
        _autonomyBar.Message = L.F("{0} cihazda onay istenmiyor.", center.Autonomy.Count);
        _errorBar.Message = center.Error ?? "";
        Open(_errorBar, center.Error is not null);
        Open(_signInBar, !signedIn && !_signInBarClosed && _section is not ("home" or "signin" or "settings" or "approvals" or ""));
        var agent = center.Agent;
        Open(_agentBar, expert && signedIn && center.AgentDown);
        _agentBar.Title = agent is { Enabled: false } ? L.T("Bu bilgisayardaki ajan kapalı") : L.T("Bu bilgisayardaki ajan çalışmıyor");
        Open(_notifyBar, expert && signedIn && center.NotificationsBlocked);
        _notifyBar.Message = Texts.NotificationBlockedMessage(center.NotificationSetting.ToString());
        var openAlerts = signedIn ? center.OpenAlertCount : 0;
        Open(_alarmBar, expert && openAlerts > 0 && _section != "alerts");
        _alarmBar.Title = L.F("{0} açık alarm", openAlerts);
        var running = center.Embedded && center.InstallerRunning && center.UpdatePercent is not null;
        Open(_updateBar, expert && (center.ShowUpdateOffer || running));
        _updateBar.Title = running ? L.T("Güncelleniyor") : L.T("Yeni sürüm var");
        _updateBar.Message = running
            ? (center.InstallerLog.Count > 0 ? center.InstallerLog[^1] : "")
            : L.F("WECOMMANDER {0} yayımlandı (sendeki: {1}). Güncelleme bir dakikadan kısa sürer; uygulama kendiliğinden yeniden açılır.", AppVersion.Of(center.LatestAppBuild), AppVersion.Of(center.AppBuild));
        _updateBarButton.Visibility = running ? Visibility.Collapsed : Visibility.Visible;
        _updateBarProgress.Visibility = running ? Visibility.Visible : Visibility.Collapsed;
        if (center.UpdatePercent is { } percent) _updateBarProgress.Value = percent;

        var waiting = signedIn ? center.Pending.Count + center.RemediationsPending : 0;
        _approvalsBadge.Value = waiting;
        _approvalsBadge.Visibility = waiting > 0 ? Visibility.Visible : Visibility.Collapsed;

        // Signed in or out: the pages that show the account's things are built again.
        if (_lastPhase is { } last && last != center.Phase)
        {
            if (_section == "signin" && signedIn) Navigate(ViewModes.StartPage(center.ViewMode));
            else if (_section is "home" or "approvals" or "signin") Navigate(_section);
        }
        _lastPhase = center.Phase;
    }

    /// <summary>A closed bar is collapsed too, so the stack's spacing does not add up to an empty strip.</summary>
    private static void Open(InfoBar bar, bool open)
    {
        bar.IsOpen = open;
        bar.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
    }

    // ---- Ana sayfa ----

    private string _homeSignature = "";

    private void ShowHomePage()
    {
        var center = CenterApp;
        var top = new StackPanel { Spacing = 20 };
        var approvals = new StackPanel { Spacing = 10 };
        var mini = new ApprovalsView(ApprovalLook.Mini, 2)
        {
            EmptyText = L.T("Onayını bekleyen bir şey yok."),
            DetailsRequested = () => Navigate("approvals"),
        };
        var approvalsHead = new Grid();
        approvalsHead.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        approvalsHead.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        approvalsHead.Children.Add(CenterUi.Heading(IconName.Approvals, L.T("Onayını bekliyor")));
        var allApprovals = new HyperlinkButton { Content = L.T("Tümünü gör") };
        allApprovals.Click += (_, _) => Navigate("approvals");
        Grid.SetColumn(allApprovals, 1);
        approvalsHead.Children.Add(allApprovals);
        approvals.Children.Add(approvalsHead);
        approvals.Children.Add(mini);

        var quick = new StackPanel { Spacing = 10 };
        quick.Children.Add(CenterUi.Heading(IconName.Flash, L.T("Hızlı işlemler")));
        var buttons = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = 210, ItemHeight = 44 };
        foreach (var b in new[]
        {
            CenterUi.IconButton(L.T("Yeni cihaz ekle"), IconName.Add, () => AppDownloadsWindow.Show(CenterApp.Settings.Server)),
            CenterUi.IconButton(L.T("Yapay zekâyı bağla"), IconName.Ai, () => Navigate("ai")),
            CenterUi.IconButton(L.T("Nasıl çalışır?"), IconName.Info, RestartTutorial),
            CenterUi.IconButton(L.T("Yenilikler"), IconName.Flash, () => CenterApp.ShowWhatsNew()),
        })
        {
            b.HorizontalAlignment = HorizontalAlignment.Stretch;
            b.HorizontalContentAlignment = HorizontalAlignment.Left;
            b.Margin = new Thickness(0, 0, 8, 8);
            buttons.Children.Add(b);
        }
        quick.Children.Add(buttons);

        var body = new StackPanel { Spacing = 24, MaxWidth = 1000, HorizontalAlignment = HorizontalAlignment.Stretch, Padding = new Thickness(0, 0, 12, 12) };
        body.Children.Add(top);
        body.Children.Add(approvals);
        body.Children.Add(quick);
        var scroll = new ScrollViewer { Content = body };

        void Render(bool force)
        {
            var signedIn = center.Phase == Phase.SignedIn;
            var now = DateTimeOffset.UtcNow;
            var devices = signedIn ? HomeDevices(now) : new List<HomeDevice>();
            var alert = signedIn ? HomeStatus.MostImportant(center.KnownAlerts, now) : null;
            var signature = string.Join("|", center.Phase, L.Current, center.AgentDown, center.Agent?.Running, center.NotificationsBlocked,
                center.Settings.Notifications, center.ShowUpdateOffer, center.InstallerRunning, center.UpdatePercent, alert?.Id, alert?.Value,
                center.OpenAlertCount, string.Join(";", devices.Select(d => d.Device.Id + d.Device.Name + d.State.Text + d.State.Tone + d.Here + d.Alert?.Id)));
            approvals.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
            allApprovals.Visibility = center.Pending.Count > 2 ? Visibility.Visible : Visibility.Collapsed;
            if (!force && signature == _homeSignature) return;
            _homeSignature = signature;
            top.Children.Clear();
            if (!signedIn)
            {
                top.Children.Add(SignInCard());
                return;
            }
            top.Children.Add(HomePills());
            if (alert is not null) top.Children.Add(AttentionCard(alert, center.OpenAlertCount));
            top.Children.Add(DevicesSection(devices));
        }

        void OnChanged() => DispatcherQueue.TryEnqueue(() =>
        {
            try
            {
                if (_section != "home") return;
                Render(force: false);
                allApprovals.Visibility = center.Pending.Count > 2 ? Visibility.Visible : Visibility.Collapsed;
            }
            catch (Exception e) { App.LogCrash(e); }
        });
        var hello = HomeStatus.Greeting(DateTime.Now, HomeStatus.NameFromEmail(center.Me?.Email));
        var page = (FrameworkElement)Page(hello, L.T("Bilgisayarlarına bir göz atalım"), scroll);
        page.Loaded += (_, _) =>
        {
            center.Changed -= OnChanged; center.Changed += OnChanged;
            center.AlertsChanged -= OnChanged; center.AlertsChanged += OnChanged;
        };
        page.Unloaded += (_, _) => { center.Changed -= OnChanged; center.AlertsChanged -= OnChanged; };
        Render(force: true);
        SetPage(page);
    }

    private sealed record HomeDevice(Device Device, (string Text, StatusTone Tone) State, bool Here, AlertItem? Alert);

    /// <summary>The account's devices for Ana sayfa: this computer first, then those that are on, at most six.</summary>
    private static List<HomeDevice> HomeDevices(DateTimeOffset now)
    {
        var center = CenterApp;
        var alerts = center.KnownAlerts.ToList();
        var machine = Environment.MachineName;
        return center.Devices.Where(d => d.RevokedAt is null)
            .Select(d => new HomeDevice(d, HomeStatus.DeviceState(d, alerts, now),
                string.Equals(d.Hostname, machine, StringComparison.OrdinalIgnoreCase) || string.Equals(d.Name, machine, StringComparison.OrdinalIgnoreCase),
                HomeStatus.DeviceAlert(d, alerts)))
            .OrderByDescending(d => d.Here).ThenByDescending(d => d.Device.Online).ThenBy(d => d.Device.Name, StringComparer.CurrentCultureIgnoreCase)
            .Take(6).ToList();
    }

    /// <summary>Bu bilgisayar bağlı · Bildirimler açık · Uygulama güncel; amber or red with a button when not.</summary>
    private UIElement HomePills()
    {
        var center = CenterApp;
        var pills = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemHeight = 40, ItemWidth = 280 };
        Border agent;
        if (center.AgentDown)
            agent = CenterUi.Pill(StatusTone.Error, IconName.Error, L.T("Bu bilgisayar bağlı değil"), L.T("Başlat"), () => _ = CenterApp.SetAgentEnabledAsync(true));
        else if (center.Agent is { Running: true })
            agent = CenterUi.Pill(StatusTone.Ok, IconName.Check, L.T("Bu bilgisayar bağlı"));
        else
            agent = CenterUi.Pill(StatusTone.Neutral, IconName.Monitor, Texts.AgentStateLabel(center.Agent), L.T("Ayarlar"), () => Navigate("settings"));
        Border notify;
        if (center.NotificationsBlocked)
            notify = CenterUi.Pill(StatusTone.Warning, IconName.Warning, L.T("Bildirimler kapalı"), L.T("İzin ver"), App.OpenNotificationSettings);
        else if (!center.Settings.Notifications)
            notify = CenterUi.Pill(StatusTone.Warning, IconName.Warning, L.T("Bildirimler kapalı"), L.T("Aç"), () =>
            {
                CenterApp.Settings.Notifications = true;
                CenterApp.SaveSettings();
                CenterApp.Publish();
            });
        else
            notify = CenterUi.Pill(StatusTone.Ok, IconName.Notification, L.T("Bildirimler açık"));
        Border update;
        if (center.InstallerRunning)
            update = CenterUi.Pill(StatusTone.Neutral, IconName.Refresh, center.UpdatePercent is { } p ? L.F("Güncelleniyor… %{0}", p) : L.T("Güncelleniyor"));
        else if (center.ShowUpdateOffer)
            update = CenterUi.Pill(StatusTone.Warning, IconName.Refresh, L.T("Yeni sürüm var"), L.T("Güncelle"), CenterApp.UpdateAgent);
        else
            update = CenterUi.Pill(StatusTone.Ok, IconName.Check, L.T("Uygulama güncel"));
        foreach (var pill in new[] { agent, notify, update })
        {
            pill.HorizontalAlignment = HorizontalAlignment.Left;
            pill.Margin = new Thickness(0, 0, 8, 8);
            pills.Children.Add(pill);
        }
        return pills;
    }

    /// <summary>The most important open alert, in plain words, with "Çöz" (AlertFixUi) and "Ayrıntılar" (the alert's context window).</summary>
    private UIElement AttentionCard(AlertItem alert, int open)
    {
        var tone = alert.IsCritical ? StatusTone.Error : StatusTone.Warning;
        var panel = new StackPanel { Spacing = 8 };
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        head.Children.Add(Icons.Make(IconName.Warning, size: 18, foreground: CenterUi.ToneBrush(tone)));
        head.Children.Add(new TextBlock { Text = L.T("Bakman gereken bir şey var"), Style = CenterUi.StyleOf("BodyStrongTextBlockStyle"), VerticalAlignment = VerticalAlignment.Center });
        panel.Children.Add(head);
        panel.Children.Add(CenterUi.Body(HomeStatus.AlertSentence(alert)));
        if (open > 1) panel.Children.Add(CenterUi.Caption(L.F("Toplam {0} açık alarm var.", open)));
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        if (alert.IsOpen) row.Children.Add(AlertFixUi.Button(alert, () => Content?.XamlRoot, Show));
        row.Children.Add(CenterUi.IconButton(L.T("Ayrıntılar"), IconName.Info, () => AlertContextWindow.OpenFor(alert)));
        row.Children.Add(CenterUi.IconButton(L.T("Alarmlar"), IconName.Notification, () => Navigate("alerts")));
        panel.Children.Add(row);
        var card = CenterUi.Card(panel);
        card.BorderBrush = CenterUi.ToneBrush(tone);
        card.Background = CenterUi.ToneBackground(tone);
        return card;
    }

    private UIElement DevicesSection(List<HomeDevice> devices)
    {
        var section = new StackPanel { Spacing = 10 };
        var head = new Grid();
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.Children.Add(CenterUi.Heading(IconName.Server, L.T("Cihazların")));
        var all = new HyperlinkButton { Content = L.T("Tümünü gör") };
        all.Click += (_, _) => Navigate("hosts");
        Grid.SetColumn(all, 1);
        head.Children.Add(all);
        section.Children.Add(head);
        if (devices.Count == 0)
        {
            var empty = new StackPanel { Spacing = 8 };
            empty.Children.Add(CenterUi.Body(L.T("Henüz cihaz yok.")));
            empty.Children.Add(CenterUi.Caption(L.T("Bir bilgisayarı ya da sunucuyu eklemek için uygulamayı orada kur ve aynı hesapla oturum aç.")));
            var add = CenterUi.IconButton(L.T("Yeni cihaz ekle"), IconName.Add, () => AppDownloadsWindow.Show(CenterApp.Settings.Server), accent: true);
            add.HorizontalAlignment = HorizontalAlignment.Left;
            empty.Children.Add(add);
            section.Children.Add(CenterUi.Card(empty));
            return section;
        }
        var grid = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = 300, ItemHeight = 108 };
        foreach (var d in devices)
        {
            var card = new Grid { ColumnSpacing = 12 };
            card.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            card.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            // The operating system's own logo (Windows in its blue); a generic one when the platform is unknown.
            var logo = AgentDevices.PlatformIcon(d.Device.Platform);
            card.Children.Add(Icons.Make(logo ?? (d.Here ? IconName.Monitor : IconName.Server), size: 28,
                foreground: logo == IconName.OsWindows ? new SolidColorBrush(Microsoft.UI.ColorHelper.FromArgb(255, 0, 120, 212))
                    : logo is null ? CenterUi.Secondary : null));
            var text = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
            text.Children.Add(new TextBlock { Text = d.Device.Name, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
            var platform = AgentDevices.PlatformName(d.Device.Platform);
            text.Children.Add(CenterUi.Caption(d.Here ? L.T("Bu bilgisayar") + " · " + platform : platform));
            var state = CenterUi.ToneLine(d.State.Tone, d.State.Text);
            if (d.Alert is { } alert)
            {
                // The warning opens its alert: what is wrong, the evidence and "Çöz".
                var open = new HyperlinkButton { Content = state, Padding = new Thickness(0), Margin = new Thickness(0, 4, 0, 0) };
                ToolTipService.SetToolTip(open, L.T("Ayrıntılar ve çözüm"));
                open.Click += (_, _) => AlertContextWindow.OpenFor(alert);
                text.Children.Add(open);
            }
            else
            {
                state.Margin = new Thickness(0, 4, 0, 0);
                text.Children.Add(state);
            }
            Grid.SetColumn(text, 1);
            card.Children.Add(text);
            var border = CenterUi.Card(card, new Thickness(14));
            border.Margin = new Thickness(0, 0, 10, 10);
            border.HorizontalAlignment = HorizontalAlignment.Stretch;
            border.VerticalAlignment = VerticalAlignment.Stretch;
            grid.Children.Add(border);
        }
        section.Children.Add(grid);
        return section;
    }

    // ---- Onaylar ----

    private void ShowApprovalsPage()
    {
        var center = CenterApp;
        var simple = Simple;
        var subtitle = simple
            ? L.T("Yapay zekâ önemli bir şey yapmadan önce sana sorar. Sen “Evet” demeden hiçbir şey olmaz.")
            : L.T("Yapay zekânın onay bekleyen yüksek riskli işlemleri, otonom mod ve onaylanan işlemlerin sonucu.");
        if (center.Phase != Phase.SignedIn)
        {
            var signedOut = new ScrollViewer { Content = new StackPanel { MaxWidth = 640, HorizontalAlignment = HorizontalAlignment.Left, Children = { SignInCard() } } };
            SetPage(Page(L.T("Onaylar"), subtitle, signedOut));
            return;
        }

        var left = new StackPanel { Spacing = 14 };
        var entries = new Grid { ColumnSpacing = 8 };
        entries.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        entries.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var remediations = new Button { HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left };
        ToolTipService.SetToolTip(remediations, Remediations.ButtonTip);
        remediations.Click += (_, _) =>
        {
            try { RemediationsWindow.OpenFor(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        var operations = new Button { HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left };
        ToolTipService.SetToolTip(operations, Operations.ButtonTip);
        operations.Click += (_, _) =>
        {
            try { OperationsWindow.OpenFor(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        entries.Children.Add(remediations);
        Grid.SetColumn(operations, 1);
        entries.Children.Add(operations);
        left.Children.Add(entries);
        var view = new ApprovalsView(simple ? ApprovalLook.Simple : ApprovalLook.Expert)
        {
            EmptyText = simple
                ? L.T("Şu an onayını bekleyen bir şey yok. Yapay zekâ önemli bir şey yapmak istediğinde burada ve bildirimde sorar.")
                : L.T("Bekleyen onay yok. Yapay zekâ yüksek riskli bir işlem istediğinde Windows bildirimi gelir; oradan ya da buradan onaylarsın."),
        };
        left.Children.Add(view);
        var decisions = new StackPanel { Spacing = 8 };
        var decisionsCard = CenterUi.Card(decisions);
        left.Children.Add(decisionsCard);

        var right = new StackPanel { Spacing = 14 };
        var active = new StackPanel { Spacing = 8 };
        var activeCard = CenterUi.Card(active);
        right.Children.Add(activeCard);
        var (startForm, refreshForm) = AutonomyForm();
        if (simple)
        {
            var expander = new Expander
            {
                Header = L.T("Otonom mod (onay sormadan çalışsın)"),
                Content = startForm,
                IsExpanded = false,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch,
            };
            right.Children.Add(expander);
        }
        else
        {
            var form = new StackPanel { Spacing = 10 };
            form.Children.Add(CenterUi.Heading(IconName.Flash, L.T("Otonom modu başlat")));
            form.Children.Add(startForm);
            right.Children.Add(CenterUi.Card(form));
        }
        var how = new StackPanel { Spacing = 6 };
        how.Children.Add(CenterUi.Heading(IconName.Info, L.T("Nasıl çalışır?")));
        how.Children.Add(CenterUi.Caption(L.T("Yapay zekâ bir dosyayı silmek, bir komut çalıştırmak ya da bir hizmeti yeniden başlatmak gibi önemli bir şey yapmak istediğinde önce sana sorar. Sen onaylamazsan hiçbir şey olmaz; süresi dolan istekler kendiliğinden düşer.")));
        right.Children.Add(CenterUi.Card(how));

        void Render()
        {
            var attention = center.OperationsAttention;
            operations.Content = Operations.EntryText(attention);
            Outline(operations, attention > 0);
            var pending = center.RemediationsPending;
            remediations.Content = Remediations.EntryText(pending);
            Outline(remediations, pending > 0);

            active.Children.Clear();
            activeCard.Visibility = center.Autonomy.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
            active.Children.Add(CenterUi.Heading(IconName.Warning, L.T("Otonom mod açık")));
            foreach (var a in center.Autonomy)
                active.Children.Add(CenterUi.Body(a.Name + " · " + Texts.Until(a.TrustFullUntil)));
            var stopAll = CenterUi.IconButton(L.T("Hepsini durdur"), IconName.Stop, () => _ = CenterUi.RunAsync(CenterApp.StopAutonomyAsync));
            stopAll.HorizontalAlignment = HorizontalAlignment.Left;
            active.Children.Add(stopAll);
            refreshForm();

            decisions.Children.Clear();
            decisions.Children.Add(CenterUi.Heading(IconName.History, L.T("Son kararların")));
            if (center.RecentDecisions.Count == 0)
                decisions.Children.Add(CenterUi.Caption(L.T("Bu uygulamada henüz bir karar vermedin.")));
            var now = DateTimeOffset.UtcNow;
            foreach (var d in center.RecentDecisions)
            {
                var item = new StackPanel { Spacing = 2 };
                item.Children.Add(CenterUi.ToneLine(d.Approved ? StatusTone.Ok : StatusTone.Neutral, d.What, d.Approved ? IconName.Check : IconName.Close));
                item.Children.Add(CenterUi.Caption((d.Approved ? L.T("Onaylandı") : L.T("Reddedildi")) + " · " + d.Place + " · " + FleetView.Ago(d.At, now)));
                decisions.Children.Add(item);
            }
        }

        var columns = new Grid { ColumnSpacing = 16, RowSpacing = 16, MaxWidth = 1200, Padding = new Thickness(0, 0, 12, 12) };
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(360) });
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        columns.Children.Add(left);
        columns.Children.Add(right);
        var scroll = new ScrollViewer { Content = columns };
        Responsive(scroll, columns, right, new GridLength(360));

        void OnChanged() => DispatcherQueue.TryEnqueue(() =>
        {
            try { if (_section == "approvals") Render(); }
            catch (Exception e) { App.LogCrash(e); }
        });
        var page = (FrameworkElement)Page(L.T("Onaylar"), subtitle, scroll);
        page.Loaded += (_, _) => { center.Changed -= OnChanged; center.Changed += OnChanged; };
        page.Unloaded += (_, _) => center.Changed -= OnChanged;
        Render();
        SetPage(page);
    }

    private static void Outline(Button button, bool attention)
    {
        button.BorderBrush = attention
            ? new SolidColorBrush(Microsoft.UI.ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C))
            : CenterUi.Res("CardStrokeColorDefaultBrush");
        button.BorderThickness = new Thickness(attention ? 2 : 1);
    }

    /// <summary>Two columns on a wide window; on a narrow one the right column goes under the left.</summary>
    private static void Responsive(ScrollViewer scroll, Grid columns, FrameworkElement second, GridLength width)
    {
        void Layout(double available)
        {
            var wide = available >= 980;
            Grid.SetColumn(second, wide ? 1 : 0);
            Grid.SetRow(second, wide ? 0 : 1);
            columns.ColumnDefinitions[1].Width = wide ? width : new GridLength(0);
            columns.ColumnSpacing = wide ? 16 : 0;
        }
        scroll.SizeChanged += (_, e) => Layout(e.NewSize.Width);
        Layout(1200);
    }

    /// <summary>
    /// The old panel's "Otonom mod" form: scope (all devices or chosen
    /// ones), duration, the account password and the start button. The
    /// second item refreshes the device list (keeping the ticks).
    /// </summary>
    private static (UIElement Form, Action Refresh) AutonomyForm()
    {
        var center = CenterApp;
        var panel = new StackPanel { Spacing = 10 };
        panel.Children.Add(CenterUi.Caption(L.T("Seçilen cihazlarda yüksek riskli işlemler onay istemeden çalışır. Cihazın kendi sınırları (izinli klasörler, yazma/komut kapalı, sır gizleme) yine geçerlidir; her işlem denetim kaydına girer. Süre bitince onaylar kendiliğinden geri gelir.")));
        var scope = new RadioButtons { Header = L.T("Kapsam") };
        scope.Items.Add(L.T("Tüm cihazlar"));
        scope.Items.Add(L.T("Seçtiğim cihazlar"));
        scope.SelectedIndex = 0;
        var devices = new StackPanel { Visibility = Visibility.Collapsed };
        var duration = new RadioButtons { Header = L.T("Süre"), MaxColumns = 2 };
        duration.Items.Add(L.T("30 dakika"));
        duration.Items.Add(L.T("1 saat"));
        duration.Items.Add(L.T("4 saat"));
        duration.Items.Add(L.T("Yarın 09:00'a kadar"));
        duration.Items.Add(L.T("Süresiz"));
        duration.SelectedIndex = 1;
        var password = new PasswordBox { Header = L.T("Hesap şifren") };
        var start = new Button { Content = L.T("Otonom modu başlat"), HorizontalAlignment = HorizontalAlignment.Stretch, IsEnabled = false, Style = CenterUi.StyleOf("AccentButtonStyle") };
        var deviceSignature = "";

        IReadOnlyList<string>? Chosen() => scope.SelectedIndex == 0
            ? null
            : devices.Children.OfType<CheckBox>().Where(c => c.IsChecked == true).Select(c => (string)c.Tag).ToList();
        void UpdateStart()
        {
            var chosen = Chosen();
            start.IsEnabled = password.Password.Length > 0 && (chosen is null || chosen.Count > 0);
        }
        void Refresh()
        {
            var list = center.Devices.Where(d => d.RevokedAt is null).ToList();
            var signature = string.Join(";", list.Select(d => d.Id + "=" + d.Name));
            if (signature == deviceSignature) return;
            deviceSignature = signature;
            var ticked = devices.Children.OfType<CheckBox>().Where(c => c.IsChecked == true).Select(c => (string)c.Tag).ToHashSet();
            devices.Children.Clear();
            foreach (var d in list)
            {
                var box = new CheckBox { Content = d.Name, Tag = d.Id, IsChecked = ticked.Contains(d.Id) };
                box.Click += (_, _) => UpdateStart();
                devices.Children.Add(box);
            }
            UpdateStart();
        }
        scope.SelectionChanged += (_, _) =>
        {
            devices.Visibility = scope.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
            UpdateStart();
        };
        password.PasswordChanged += (_, _) => UpdateStart();
        start.Click += async (_, _) =>
        {
            int? minutes = duration.SelectedIndex switch
            {
                0 => 30,
                1 => 60,
                2 => 240,
                3 => Durations.MinutesUntilNine(DateTime.Now),
                _ => null,
            };
            var secret = password.Password;
            var chosen = Chosen();
            await CenterUi.RunAsync(() => CenterApp.StartAutonomyAsync(minutes, chosen, secret));
            if (CenterApp.Error is null) password.Password = "";
        };
        foreach (var e in new UIElement[] { scope, devices, duration, password, start }) panel.Children.Add(e);
        Refresh();
        return (panel, Refresh);
    }

    // ---- sign-in ----

    private void ShowSignInPage()
    {
        var host = new StackPanel { MaxWidth = 640, HorizontalAlignment = HorizontalAlignment.Left, Padding = new Thickness(0, 0, 12, 12) };
        host.Children.Add(SignInCard());
        SetPage(Page(L.T("Oturum aç"), L.T("Onay istekleri, alarmlar ve hesabındaki cihazlar için bu bilgisayarı hesabına bağla."), new ScrollViewer { Content = host }));
    }

    /// <summary>The old panel's sign-in: the server, this computer's name and the browser; then the wait for the browser.</summary>
    private UIElement SignInCard()
    {
        var center = CenterApp;
        var panel = new StackPanel { Spacing = 12 };
        if (center.Phase == Phase.Linking)
        {
            panel.Children.Add(CenterUi.Heading(IconName.Globe, L.T("Tarayıcıda onayla")));
            panel.Children.Add(CenterUi.Body(L.T("Açılan sayfada hesabınla giriş yap ve 'Bu Yönetim Merkezini bağla'ya bas. Onaylayınca burası kendiliğinden açılır.")));
            panel.Children.Add(new ProgressRing { IsActive = true, Width = 28, Height = 28, HorizontalAlignment = HorizontalAlignment.Left });
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            row.Children.Add(CenterUi.TextButton(L.T("Sayfayı yeniden aç"), () => { if (CenterApp.ApproveUrl is { } url) App.OpenUrl(url); }));
            row.Children.Add(CenterUi.TextButton(L.T("Vazgeç"), CenterApp.CancelLink));
            panel.Children.Add(row);
            return CenterUi.Card(panel, new Thickness(20));
        }
        if (center.Phase == Phase.SignedIn)
        {
            panel.Children.Add(CenterUi.Heading(IconName.Check, L.T("Oturum açık")));
            var go = CenterUi.IconButton(L.T("Devam et"), IconName.ArrowRight, () => Navigate(ViewModes.StartPage(CenterApp.ViewMode)), accent: true);
            go.HorizontalAlignment = HorizontalAlignment.Left;
            panel.Children.Add(go);
            return CenterUi.Card(panel, new Thickness(20));
        }
        panel.Children.Add(CenterUi.Heading(IconName.SignIn, L.T("Oturum aç")));
        panel.Children.Add(CenterUi.Caption(L.T("Bu bilgisayar tüm cihazlarındaki onay isteklerini Windows bildirimi olarak alır; onaylar, reddeder ve otonom modu yönetirsin. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın.")));
        var server = new TextBox { Header = L.T("Sunucu adresi"), Text = center.Settings.Server };
        var name = new TextBox { Header = L.T("Bu bilgisayarın adı"), Text = Environment.MachineName, MaxLength = 80 };
        panel.Children.Add(server);
        panel.Children.Add(name);
        var connect = CenterUi.IconButton(L.T("Tarayıcıda oturum aç"), IconName.SignIn,
            () => _ = CenterUi.RunAsync(() => CenterApp.StartLinkAsync(server.Text, name.Text)), accent: true);
        connect.HorizontalAlignment = HorizontalAlignment.Left;
        panel.Children.Add(connect);
        return CenterUi.Card(panel, new Thickness(20));
    }

    // ---- Ayarlar ----

    /// <summary>
    /// Ayarlar: the old panel's settings (Görünüm, Bildirimler, Bu bilgisayar,
    /// Başlangıç, Hesap, Cihazlar) beside this window's own (language,
    /// terminal, Dock, sync, team, backup, ...), in two columns when wide.
    /// </summary>
    private ScrollViewer SettingsLayout(UIElement appSettings)
    {
        var cards = new CenterSettings(ModeSwitch(compact: false), () => Navigate("signin"));
        var left = new StackPanel { Spacing = 16 };
        foreach (var card in new UIElement[] { cards.Appearance, cards.Notifications, cards.Computer, cards.Startup }) left.Children.Add(card);
        var right = new StackPanel { Spacing = 16 };
        var app = new StackPanel { Spacing = 18 };
        app.Children.Add(CenterUi.Heading(IconName.Settings, L.T("Uygulama")));
        app.Children.Add(appSettings);
        foreach (var card in new UIElement[] { cards.Account, cards.Devices, CenterUi.Card(app) }) right.Children.Add(card);
        var columns = new Grid { ColumnSpacing = 16, RowSpacing = 16, MaxWidth = 1300, Padding = new Thickness(0, 0, 12, 12) };
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        columns.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        columns.Children.Add(left);
        columns.Children.Add(right);
        var scroll = new ScrollViewer { Content = columns };
        Responsive(scroll, columns, right, new GridLength(1, GridUnitType.Star));
        cards.Hook(scroll);
        return scroll;
    }

    /// <summary>The tutorial from its first step (Ana sayfa's "Nasıl çalışır?", Ayarlar' "Baştan başlat").</summary>
    private void RestartTutorial()
    {
        App.Current.Settings.TutorialOff = false;
        TutorialStep = Tutorial.Restart(_c.Hosts.Count);
        App.Current.SaveSettings();
        _shownStep = -1;
        Navigate("hosts");
    }
}
