using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "İzleme": one card per device of the account with CPU, memory, disk,
/// network, load and uptime (App.Fleet.cs reads them). Refreshed every 5 s
/// while the page is on screen; paused while the window is hidden or
/// minimized (every 3 s while an update runs). The agent version, the one
/// update button ("Güncelleme var" / "Güncel") and a running update's bar
/// are on each card. Cards are sorted by importance (FleetView: problems,
/// warnings, healthy, offline), with chips (Tümü / Sorunlu / Çevrimiçi /
/// Çevrimdışı, remembered in the settings) and a search box over them. An
/// online device's card has "Süreçler", "Terminal" (admins and owners) and
/// "Dosyalar" buttons (DeviceProcessesWindow, DeviceTerminalWindow,
/// DeviceFilesWindow). Saved SSH servers shared through one of the person's
/// computers get the same card with an "SSH" badge and "(computer) üzerinden",
/// "Dosyalar" (always; read-only shares only browse and read) and "Terminal"
/// (admins and owners, online and not shared read-only), and without
/// Süreçler, update, agent version, latency or network speed. Every card's "…" menu
/// (and right click) opens its "Yapay zekâ yetkileri" (AiPermissionsWindow), and
/// for an online agent device or SSH server "Konteynerler" (DeviceContainersWindow)
/// and "Servisler" (DeviceServicesWindow; an SSH server's fleet id is its gateway
/// target id). The second tab,
/// "Canlı Akış", is in ServersWindow.Live.cs.
/// </summary>
public sealed partial class ServersWindow
{
    private int _monitorVisit;
    private DispatcherQueueTimer? _monitorTimer;
    private readonly Dictionary<string, MonitorCard> _monitorCards = [];
    private VariableSizedWrapGrid? _monitorGrid;
    private TextBlock? _monitorStatus;
    private Button? _monitorUpdateAll;
    private bool _monitorUpdating;
    /// <summary>"2 cihaz güncelleniyor" under the page title while updates run.</summary>
    private TextBlock? _monitorUpdatesText;
    private bool _monitorAnyUpdate;
    /// <summary>The chip chosen over the cards (saved in Settings.MonitorFilter) and the search box's text (kept in memory).</summary>
    private FleetFilter _monitorFilter;
    private string _monitorQuery = "";

    // The brand palette of the phone apps: accent, success, warning, danger.
    private static readonly Windows.UI.Color FleetAccent = ColorHelper.FromArgb(255, 0x60, 0xCD, 0xFF);
    private static readonly Windows.UI.Color FleetSuccess = ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);
    private static readonly Windows.UI.Color FleetWarning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color FleetDanger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);

    private static Windows.UI.Color FleetColor(double percent) => FleetMonitor.Level(percent) switch
    {
        FleetLevel.Danger => FleetDanger,
        FleetLevel.Warning => FleetWarning,
        _ => FleetAccent,
    };

    /// <summary>From the Dock, the tray or a device's menu: the İzleme page.</summary>
    public void OpenMonitor() => Navigate("monitor");

    /// <summary>The search text (and the "Tümü" chip) the next İzleme visit starts with, from an alert.</summary>
    private string? _monitorFocus;

    /// <summary>From an alert: the İzleme page with that device's card found.</summary>
    public void OpenMonitorFor(string name)
    {
        _monitorFocus = name;
        _monitorLiveTab = false;
        Navigate("monitor");
    }

    private bool OnMonitorPage(int visit) =>
        visit == _monitorVisit && (_nav.SelectedItem as NavigationViewItem)?.Tag as string == "monitor";

    /// <summary>On screen: the window is shown and not minimized (polling pauses otherwise).</summary>
    private bool MonitorOnScreen =>
        AppWindow.IsVisible && AppWindow.Presenter is not Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized };

    private void ShowMonitorPage()
    {
        var visit = ++_monitorVisit;
        var title = L.T("İzleme");
        var subtitle = L.T("Hesabındaki cihazların canlı durumu: işlemci, bellek, disk ve ağ. Sayfa açıkken 5 saniyede bir yenilenir.");
        _monitorCards.Clear();
        if (App.Current.Credentials() is null)
        {
            _monitorTimer?.Stop();
            StopLive();
            _monitorGrid = null;
            _monitorStatus = null;
            var signedOut = new TextBlock { Text = L.T("Cihazlarını izlemek için oturum aç."), TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
            SetPage(Page(title, subtitle, signedOut, ActionButton(L.T("Oturum aç…"), IconName.SignIn, () => Navigate("signin"), accent: true)));
            return;
        }
        _monitorStatus = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary, Text = L.T("Yükleniyor…") };
        _monitorUpdatesText = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(FleetAccent), FontWeight = FontWeights.SemiBold, Visibility = Visibility.Collapsed };
        _monitorGrid = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = 340, ItemHeight = MonitorCardHeight(false) };
        var body = new StackPanel { Spacing = 12 };
        body.Children.Add(MonitorFilterBar());
        body.Children.Add(_monitorUpdatesText);
        body.Children.Add(_monitorStatus);
        body.Children.Add(_monitorGrid);
        _monitorUpdateAll = ActionButton(L.T("Tümünü güncelle"), IconName.ArrowUp, () => _ = UpdateAllDevices());
        _monitorUpdateAll.Visibility = Visibility.Collapsed;
        var settings = App.Current.Settings;
        var alerts = new ToggleSwitch
        {
            IsOn = settings.MonitorAlerts,
            OnContent = L.T("Alarm bildirimleri açık"),
            OffContent = L.T("Alarm bildirimleri kapalı"),
            MinWidth = 0,
        };
        ToolTipService.SetToolTip(alerts, L.T("Sunucu bir alarm açtığında ya da alarm düzeldiğinde bu bilgisayarda bildirim gösterilir. Kurallar Alarmlar sayfasında."));
        alerts.Toggled += (_, _) =>
        {
            settings.MonitorAlerts = alerts.IsOn;
            App.Current.SaveSettings();
        };
        var refresh = ActionButton(L.T("Yenile"), IconName.Refresh, () => _ = MonitorRefresh(visit));
        // Two tabs: the device cards, and Canlı Akış (what the AI does right now, line by line).
        var devicesView = new ScrollViewer { Content = body };
        var liveView = BuildLivePanel();
        var tabs = new SelectorBar();
        var devicesTab = new SelectorBarItem { Text = L.T("Cihazlar"), Icon = Icons.Make(IconName.Monitor), Tag = "devices" };
        var liveTab = new SelectorBarItem { Text = L.T("Canlı Akış"), Icon = Icons.Make(IconName.Activity), Tag = "live" };
        tabs.Items.Add(devicesTab);
        tabs.Items.Add(liveTab);
        var content = new Grid { RowSpacing = 10 };
        content.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        content.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        content.Children.Add(tabs);
        Grid.SetRow(devicesView, 1);
        Grid.SetRow(liveView, 1);
        content.Children.Add(devicesView);
        content.Children.Add(liveView);
        void ShowTab()
        {
            var live = _monitorLiveTab;
            devicesView.Visibility = live ? Visibility.Collapsed : Visibility.Visible;
            liveView.Visibility = live ? Visibility.Visible : Visibility.Collapsed;
            // The page's buttons are about the devices.
            refresh.Visibility = alerts.Visibility = live ? Visibility.Collapsed : Visibility.Visible;
            if (live)
            {
                if (_monitorUpdateAll is not null) _monitorUpdateAll.Visibility = Visibility.Collapsed;
                StartLive(visit);
                return;
            }
            StopLive();
            // Whatever was read before (the page or tab was left and opened again) shows at once.
            if (App.Current.Fleet.Count > 0) RenderMonitor();
            _ = MonitorRefresh(visit);
        }
        tabs.SelectionChanged += (_, _) =>
        {
            try
            {
                var live = ReferenceEquals(tabs.SelectedItem, liveTab);
                if (live == _monitorLiveTab && (live ? liveView : devicesView).Visibility == Visibility.Visible) return;
                _monitorLiveTab = live;
                ShowTab();
            }
            catch (Exception e) { App.LogCrash(e); }
        };
        Icons.FollowSelection(tabs);
        SetPage(Page(title, subtitle, content, refresh, _monitorUpdateAll, alerts));
        tabs.SelectedItem = _monitorLiveTab ? liveTab : devicesTab;
        ShowTab();
        if (_monitorTimer is null)
        {
            _monitorTimer = DispatcherQueue.CreateTimer();
            _monitorTimer.Interval = FleetMonitor.VisibleEvery;
            _monitorTimer.Tick += async (_, _) =>
            {
                try
                {
                    if (!OnMonitorPage(_monitorVisit)) { _monitorTimer.Stop(); StopLive(); return; }
                    if (MonitorOnScreen && !_monitorLiveTab) await MonitorRefresh(_monitorVisit);
                    // Every 3 s while an update runs, so its bar moves; every 5 s otherwise.
                    var every = FleetMonitor.VisibleInterval(_monitorAnyUpdate);
                    if (_monitorTimer.Interval != every) { _monitorTimer.Stop(); _monitorTimer.Interval = every; _monitorTimer.Start(); }
                }
                catch (Exception e) { App.LogCrash(e); }
            };
        }
        _monitorTimer.Start();
    }

    /// <summary>A card's height: taller while an update's bar and status line are on it.</summary>
    private static double MonitorCardHeight(bool withUpdate) => withUpdate ? 362 : 302;

    /// <summary>The chips (Tümü / Sorunlu / Çevrimiçi / Çevrimdışı) and the search box over the cards.</summary>
    private Grid MonitorFilterBar()
    {
        var settings = App.Current.Settings;
        _monitorFilter = _monitorFocus is null ? FleetView.ParseFilter(settings.MonitorFilter) : FleetFilter.All;
        _monitorQuery = _monitorFocus ?? "";
        _monitorFocus = null;
        var chips = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        var all = new List<(ToggleButton Chip, FleetFilter Filter)>();
        foreach (var filter in Enum.GetValues<FleetFilter>())
        {
            var chip = new ToggleButton { Content = FleetView.FilterName(filter), IsChecked = filter == _monitorFilter, Padding = new Thickness(12, 4, 12, 5) };
            all.Add((chip, filter));
            chips.Children.Add(chip);
            chip.Click += (_, _) =>
            {
                try
                {
                    // One chip is always on: pressing the chosen one keeps it.
                    foreach (var (c, f) in all) c.IsChecked = f == filter;
                    if (_monitorFilter == filter) return;
                    _monitorFilter = filter;
                    settings.MonitorFilter = FleetView.Key(filter);
                    App.Current.SaveSettings();
                    RenderMonitor();
                }
                catch (Exception e) { App.LogCrash(e); }
            };
        }
        var search = new TextBox { PlaceholderText = L.T("Ad, ana makine adı, IP veya sistem ara"), MinWidth = 200, MaxWidth = 320, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        search.Text = _monitorQuery;
        search.TextChanged += (_, _) =>
        {
            try
            {
                _monitorQuery = search.Text ?? "";
                RenderMonitor();
            }
            catch (Exception e) { App.LogCrash(e); }
        };
        var bar = new Grid { ColumnSpacing = 12 };
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        bar.Children.Add(chips);
        Grid.SetColumn(search, 1);
        bar.Children.Add(search);
        return bar;
    }

    private async Task MonitorRefresh(int visit)
    {
        if (!OnMonitorPage(visit)) return;
        await App.Current.PollFleetAsync();
        if (!OnMonitorPage(visit)) return;
        RenderMonitor();
    }

    private void RenderMonitor()
    {
        if (_monitorGrid is null || _monitorStatus is null) return;
        var app = App.Current;
        var fleet = app.Fleet;
        var devices = app.Devices.ToDictionary(d => d.Id, StringComparer.OrdinalIgnoreCase);
        // The cards shown: the chip and the search, the most important first.
        var visible = FleetView.Apply(fleet, _monitorFilter, _monitorQuery);
        _monitorStatus.Foreground = app.FleetError is null ? Secondary : new SolidColorBrush(FleetDanger);
        _monitorStatus.Text = app.FleetError
            ?? (fleet.Count == 0 ? L.T("Bu hesapta henüz cihaz yok.")
            : (app.FleetReadAt is { } at ? L.F("{0} cihaz · {1} çevrimiçi · son okuma {2}", fleet.Count, fleet.Count(f => f.Online), at.ToString("T", L.Culture)) : "")
                + (visible.Count == 0 ? " · " + L.T("Eşleşen cihaz yok.") : ""));
        // Cards are kept per device and only updated (and moved when the order changes), so the lines keep their place.
        var ids = visible.Select(f => f.Id).ToList();
        if (!ids.SequenceEqual(_monitorCards.Keys) || _monitorGrid.Children.Count != ids.Count)
        {
            var kept = new Dictionary<string, MonitorCard>(_monitorCards);
            _monitorCards.Clear();
            _monitorGrid.Children.Clear();
            foreach (var id in ids)
            {
                var card = kept.TryGetValue(id, out var old) ? old : new MonitorCard(this);
                _monitorCards[id] = card;
                _monitorGrid.Children.Add(card.Root);
            }
        }
        var canUpdate = FleetMonitor.CanUpdate(app.Me?.Role);
        // The update of each device from the fresher of the two reads (fleet and device list).
        var updates = fleet.Select(f => UpdateProgress.Latest(f.Update, devices.GetValueOrDefault(f.Id)?.Update)).ToList();
        var updateOf = new Dictionary<string, DeviceUpdate?>();
        for (var i = 0; i < fleet.Count; i++) updateOf[fleet[i].Id] = updates[i];
        var running = UpdateProgress.CountRunning(updates);
        _monitorAnyUpdate = running > 0 || UpdateProgress.AnyRunning(app.Devices);
        if (_monitorUpdatesText is not null)
        {
            _monitorUpdatesText.Text = running > 0 ? L.F("{0} cihaz güncelleniyor", running) : "";
            _monitorUpdatesText.Visibility = running > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        var height = MonitorCardHeight(visible.Any(f => updateOf.GetValueOrDefault(f.Id) is not null));
        if (_monitorGrid.ItemHeight != height) _monitorGrid.ItemHeight = height;
        var now = DateTimeOffset.Now;
        foreach (var item in visible)
            _monitorCards[item.Id].Update(item, devices.GetValueOrDefault(item.Id), updateOf.GetValueOrDefault(item.Id), app.FleetRate(item.Id), app.FleetHistory, canUpdate, now);
        if (_monitorUpdateAll is not null)
            _monitorUpdateAll.Visibility = !_monitorLiveTab && canUpdate && !_monitorUpdating && FleetMonitor.OfferUpdateAll(app.Devices) ? Visibility.Visible : Visibility.Collapsed;
    }

    private async Task UpdateOneDevice(string id, string name)
    {
        try
        {
            var result = await FleetUpdateUi.ConfirmAndRequestAsync(Content.XamlRoot, d => ShowDialog(d), id, name);
            if (result is { } r) Show(r.Text, r.Severity);
        }
        catch (Exception e) { App.LogCrash(e); Show(L.T("İşlem yapılamadı: ") + e.Message, InfoBarSeverity.Error); }
    }

    /// <summary>"Tümünü güncelle": one confirmation, then a request per online device with an update.</summary>
    private async Task UpdateAllDevices()
    {
        if (_monitorUpdating) return;
        var targets = FleetMonitor.UpdateCandidates(App.Current.Devices);
        if (targets.Count == 0) { Show(L.T("Güncellenecek çevrimiçi cihaz yok."), InfoBarSeverity.Informational); return; }
        var dialog = Dialog(L.F("{0} cihaz güncellensin mi?", targets.Count),
            new TextBlock { Text = L.T("Cihazlardaki WECOMMANDER kısa bir süre yeniden başlayacak. Çevrimdışı cihazlar atlanır."), TextWrapping = TextWrapping.Wrap },
            L.T("Tümünü güncelle"));
        if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        _monitorUpdating = true;
        RenderMonitor();
        try
        {
            var done = 0;
            var needsRoot = new List<string>();
            var failed = new List<string>();
            foreach (var device in targets)
            {
                var (text, severity, root) = await FleetUpdateUi.RequestAsync(device.Id);
                if (root) needsRoot.Add(device.Name);
                else if (severity == InfoBarSeverity.Success) done++;
                else failed.Add($"{device.Name}: {text}");
            }
            var message = L.F("{0} cihaz için güncelleme istendi.", done);
            if (failed.Count > 0) message += " " + string.Join(" · ", failed);
            Show(message, failed.Count > 0 || needsRoot.Count > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
            if (needsRoot.Count > 0) await FleetUpdateUi.ShowSudoAsync(Content.XamlRoot, d => ShowDialog(d), string.Join(", ", needsRoot));
        }
        finally
        {
            _monitorUpdating = false;
            App.Current.RequestSync();
            RenderMonitor();
        }
    }

    /// <summary>One device's card on the İzleme page.</summary>
    /// <summary>
    /// Yeniden başlat / Kapat: the person types the exact name (the button
    /// stays off until it matches) and may set a delay; the click is the approval.
    /// </summary>
    private async Task ConfirmPower(DeviceSubject subject, PowerAction action)
    {
        if (_powerDialogOpen || Content?.XamlRoot is null) return;
        var name = subject.Name;
        var typed = new TextBox { PlaceholderText = name, MinWidth = 320 };
        var delay = new TextBox { Text = MachinePower.DefaultDelay.ToString(System.Globalization.CultureInfo.InvariantCulture), Header = L.T("Bekleme (saniye, 0-300)"), MaxLength = 3, Width = 160, HorizontalAlignment = HorizontalAlignment.Left };
        var panel = new StackPanel { Spacing = 10, MaxWidth = 520 };
        panel.Children.Add(new TextBlock { Text = MachinePower.Warning(action), TextWrapping = TextWrapping.Wrap });
        panel.Children.Add(new TextBlock { Text = MachinePower.Prompt(name), TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold });
        panel.Children.Add(typed);
        panel.Children.Add(delay);
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = MachinePower.Title(action, name),
            Content = panel,
            PrimaryButtonText = MachinePower.ButtonText(action),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
            IsPrimaryButtonEnabled = false,
        };
        void Check() => dialog.IsPrimaryButtonEnabled = MachinePower.ConfirmMatches(typed.Text, name) && MachinePower.ParseDelay(delay.Text) is not null;
        typed.TextChanged += (_, _) => Check();
        delay.TextChanged += (_, _) => Check();
        ContentDialogResult answer;
        _powerDialogOpen = true;
        try { answer = await dialog.ShowAsync(); }
        catch (Exception) { return; }
        finally { _powerDialogOpen = false; }
        if (answer != ContentDialogResult.Primary || MachinePower.ParseDelay(delay.Text) is not { } seconds) return;
        if (App.Current.Credentials() is not { } cred) { Show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        try
        {
            await cred.Gateway.PowerAsync(cred.Token, subject, action, typed.Text, seconds);
            Show(action == PowerAction.Shutdown ? L.T("Kapatma istendi.") : L.T("Yeniden başlatma istendi."), InfoBarSeverity.Success);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(MachinePower.ErrorText(e), InfoBarSeverity.Error);
        }
        await MonitorRefresh(_monitorVisit);
    }

    private bool _powerDialogOpen;

    /// <summary>"Günlüğü sıfırla" on a card: confirm, reset, and say what happened in the page's message bar.</summary>
    private async Task ResetJournal(string deviceId, string deviceName)
    {
        if (_powerDialogOpen || Content?.XamlRoot is null || deviceId.Length == 0) return;
        _powerDialogOpen = true;
        try
        {
            if (await JournalResetUi.ConfirmAndResetAsync(Content.XamlRoot, d => ShowDialog(d), deviceId, deviceName) is not { } r) return;
            Show(r.Text, r.Ok ? InfoBarSeverity.Success : InfoBarSeverity.Error);
        }
        finally { _powerDialogOpen = false; }
        await MonitorRefresh(_monitorVisit);
    }

    /// <summary>"Eski kaydı kaldır" on a card: confirm, revoke the old record, and say what happened in the page's message bar.</summary>
    private async Task RemoveOldRecord(string deviceId, string deviceName)
    {
        if (_powerDialogOpen || Content?.XamlRoot is null || deviceId.Length == 0) return;
        _powerDialogOpen = true;
        try
        {
            if (await DeviceIdentityUi.ConfirmAndRemoveAsync(Content.XamlRoot, d => ShowDialog(d), deviceId, deviceName) is not { } r) return;
            Show(r.Text, r.Ok ? InfoBarSeverity.Success : InfoBarSeverity.Error);
        }
        finally { _powerDialogOpen = false; }
        await MonitorRefresh(_monitorVisit);
    }

    private sealed class MonitorCard
    {
        private readonly ServersWindow _owner;
        private readonly Ellipse _dot = new() { Width = 9, Height = 9, VerticalAlignment = VerticalAlignment.Center };
        private readonly TextBlock _name = new() { FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis };
        private readonly TextBlock _info = new() { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis };
        // The OS version ("Ubuntu 24.04 LTS"), when known.
        private readonly TextBlock _os = new() { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis };
        // "SSH": a saved SSH server reached through one of the person's computers.
        private readonly Border _ssh = new()
        {
            Padding = new Thickness(5, 0, 5, 1),
            CornerRadius = new CornerRadius(4),
            BorderThickness = new Thickness(1),
            VerticalAlignment = VerticalAlignment.Center,
            Visibility = Visibility.Collapsed,
            Child = new TextBlock { Text = "SSH", FontSize = 10, FontWeight = FontWeights.SemiBold },
        };
        private readonly TextBlock _error = new() { FontSize = 12, TextWrapping = TextWrapping.Wrap };
        private readonly LiveMeter _cpu = new("CPU", width: 140, height: 30, points: FleetMonitor.HistoryPoints, level: FleetColor);
        private readonly LiveMeter _memory = new(L.T("Bellek"), width: 140, height: 30, points: FleetMonitor.HistoryPoints, level: FleetColor);
        private readonly LiveMeter _disk = new("Disk", width: 140, height: 30, level: FleetColor);
        private readonly TextBlock _diskText = new() { FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis, MaxWidth = 140 };
        private readonly TextBlock _net = new() { FontSize = 12 };
        // "CPU 72 °C" under the CPU line (orange from 90 °C), only when the device sends it.
        private readonly TextBlock _cpuTemp = new() { FontSize = 11, Visibility = Visibility.Collapsed };
        // One line per GPU (at most two, then "+N"): name · use · VRAM · temperature (orange from 85 °C, red from 95 °C).
        private readonly TextBlock[] _gpuLines =
        [
            new TextBlock { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis },
            new TextBlock { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis },
        ];
        private readonly StackPanel _gpus = new() { Spacing = 2, Visibility = Visibility.Collapsed };
        // Swap, load, latency and network errors (each only when known), and the first IP address (click: copy).
        private readonly TextBlock _details = new() { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        private readonly HyperlinkButton _address = new() { FontSize = 12, Padding = new Thickness(0), MinHeight = 0, VerticalAlignment = VerticalAlignment.Center };
        private readonly StackPanel _detailsRow = new() { Orientation = Orientation.Horizontal, Spacing = 10 };
        private readonly TextBlock _version = new() { FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        // One button: "Güncelleme var" (press to update), a muted "Güncel", or nothing (unknown, or running: the bar shows).
        private readonly Button _update = new() { Padding = new Thickness(10, 3, 10, 4), FontSize = 12, Visibility = Visibility.Collapsed };
        private readonly TextBlock _waiting = new() { Text = L.T("Güncelleme bekleniyor…"), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
        private readonly StackPanel _meters;
        private readonly UpdateProgressView _progress = new();
        // Süreçler: the device's processes in their own window (online devices only).
        private readonly Button _processes = new() { Padding = new Thickness(8, 2, 8, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
        // Terminal and Dosyalar, in the app's own windows: FleetView.ShowsTerminal / ShowsFiles (agent devices and SSH servers).
        private readonly Button _terminal = new() { Padding = new Thickness(8, 2, 8, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
        private readonly Button _files = new() { Padding = new Thickness(8, 2, 8, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
        // Konteynerler: in the card's menu (no room for a fourth button), with the same gating as Süreçler.
        private readonly MenuFlyoutItem _containers = new() { Visibility = Visibility.Collapsed };
        // Servisler: next to Konteynerler in the card's menu, with the same gating.
        private readonly MenuFlyoutItem _services = new() { Visibility = Visibility.Collapsed };
        // Test ortamları: after Konteynerler for agent devices that are Linux, Windows or macOS or report the sandbox service (DeviceSandboxes.ShowsFor).
        private readonly MenuFlyoutItem _sandboxes = new() { Visibility = Visibility.Collapsed };
        // Ağ ve güvenlik (read-only): next to Servisler, with the same gating.
        private readonly MenuFlyoutItem _network = new() { Visibility = Visibility.Collapsed };
        // Yeniden başlat… / Kapat…: admins, an agent that can or an SSH server not shared read-only (MachinePower.Shows).
        private readonly MenuFlyoutItem _remediations = new() { Visibility = Visibility.Collapsed };
        private readonly MenuFlyoutItem _restart = new() { Visibility = Visibility.Collapsed };
        private readonly MenuFlyoutItem _shutdown = new() { Visibility = Visibility.Collapsed };
        private readonly MenuFlyoutSeparator _powerSeparator = new() { Visibility = Visibility.Collapsed };
        // "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi" (red), "Kapatıldı".
        private readonly TextBlock _power = new() { FontSize = 12, TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        // P6b: "İşlem günlüğü bozuk" with "Günlüğü sıfırla" (agent devices whose journal is corrupt).
        private readonly StackPanel _journal = new() { Visibility = Visibility.Collapsed };
        // An old record of a re-enrolled machine (orange) or an update that waits for a long-offline device (muted):
        // one line instead of the update row (docs/DEVICE_IDENTITY.md), and "Eski kaydı kaldır" for admins.
        private readonly TextBlock _identity = new() { FontSize = 12, TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        private readonly Button _removeOld = new() { Padding = new Thickness(10, 3, 10, 4), FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
        // "…": the card's menu (Yapay zekâ yetkileri, for devices and SSH servers alike); also on right click.
        private readonly Button _more = new() { Padding = new Thickness(6, 2, 6, 3), VerticalAlignment = VerticalAlignment.Center };
        private string _id = "", _deviceName = "";
        private string? _platform;
        private bool _clickable, _canEnd, _isSsh, _sshReadOnly;
        private string? _filesTip;

        public Border Root { get; }

        public MonitorCard(ServersWindow owner)
        {
            _owner = owner;
            var secondary = Secondary;
            _info.Foreground = secondary;
            _os.Foreground = secondary;
            _ssh.BorderBrush = new SolidColorBrush(FleetAccent);
            ((TextBlock)_ssh.Child).Foreground = new SolidColorBrush(FleetAccent);
            _diskText.Foreground = secondary;
            _version.Foreground = secondary;
            _waiting.Foreground = secondary;
            _details.Foreground = secondary;
            _error.Foreground = new SolidColorBrush(FleetDanger);
            ToolTipService.SetToolTip(_address, L.T("IP adresini kopyala"));
            _address.Click += (_, _) =>
            {
                try
                {
                    if (_address.Content is not string ip || ip.Length == 0) return;
                    var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
                    package.SetText(ip);
                    Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
                    _owner.Show(L.F("{0} kopyalandı", ip), InfoBarSeverity.Success);
                }
                catch (Exception e) { App.LogCrash(e); }
            };
            _detailsRow.Children.Add(_address);
            _detailsRow.Children.Add(_details);
            _disk.SetLine(false);
            var title = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            title.Children.Add(_dot);
            title.Children.Add(_name);
            title.Children.Add(_ssh);
            var processesLabel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5 };
            processesLabel.Children.Add(Icons.Make(IconName.Cpu, size: 12));
            processesLabel.Children.Add(new TextBlock { Text = L.T("Süreçler"), FontSize = 12 });
            _processes.Content = processesLabel;
            ToolTipService.SetToolTip(_processes, L.T("Bu cihazın süreçlerini gör ve sonlandır"));
            _processes.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceProcessesWindow.OpenFor(_id, _deviceName, canEnd: _canEnd); }
                catch (Exception e) { App.LogCrash(e); }
            };
            _terminal.Content = CardButtonLabel(IconName.Terminal, L.T("Terminal"));
            _terminal.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceTerminalWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            _files.Content = CardButtonLabel(IconName.Folder, L.T("Dosyalar"));
            _files.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceFilesWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            var menu = new MenuFlyout();
            var permissions = new MenuFlyoutItem { Text = L.T("Yapay zekâ yetkileri…") };
            permissions.Click += (_, _) =>
            {
                try
                {
                    if (_id.Length == 0) return;
                    // An SSH server's fleet id is its gateway target id.
                    if (_isSsh) AiPermissionsWindow.OpenForSshTarget(_id, _deviceName);
                    else AiPermissionsWindow.OpenForDevice(_id, _deviceName);
                }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(permissions);
            _containers.Text = L.T("Konteynerler");
            _containers.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceContainersWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_containers);
            _sandboxes.Text = DeviceSandboxes.MenuText;
            _sandboxes.Click += (_, _) =>
            {
                try { if (_id.Length > 0 && !_isSsh) DeviceSandboxesWindow.OpenFor(_id, _deviceName, _platform); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_sandboxes);
            _services.Text = L.T("Servisler");
            _services.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceServicesWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_services);
            _network.Text = DeviceNetwork.MenuText;
            _network.Click += (_, _) =>
            {
                try { if (_id.Length > 0) DeviceNetworkWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_network);
            // Geçmiş (INF-15): the server's metric history; every device and SSH server, online or not.
            var history = new MenuFlyoutItem { Text = MetricHistories.MenuText };
            ToolTipService.SetToolTip(history, MetricHistories.ButtonTip);
            history.Click += (_, _) =>
            {
                try { if (_id.Length > 0) MetricHistoryWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(history);
            // İşlemler (V2 B03): this machine's approved operations and their delivery state.
            var operations = new MenuFlyoutItem { Text = Operations.MenuText };
            ToolTipService.SetToolTip(operations, Operations.ButtonTip);
            operations.Click += (_, _) =>
            {
                try { if (_id.Length > 0) OperationsWindow.OpenFor(Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(operations);
            // Öneriler (P6b): the AI's remediation proposals for this device (agent devices only:
            // a proposal cannot target an SSH server).
            _remediations.Text = Remediations.MenuText;
            ToolTipService.SetToolTip(_remediations, Remediations.DeviceButtonTip);
            _remediations.Click += (_, _) =>
            {
                try { if (_id.Length > 0 && !_isSsh) RemediationsWindow.OpenFor(subject: Subject); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_remediations);
            menu.Items.Add(_powerSeparator);
            _restart.Text = MachinePower.MenuText(PowerAction.Restart);
            _restart.Click += (_, _) =>
            {
                try { if (_id.Length > 0) _ = _owner.ConfirmPower(Subject, PowerAction.Restart); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_restart);
            _shutdown.Text = MachinePower.MenuText(PowerAction.Shutdown);
            _shutdown.Click += (_, _) =>
            {
                try { if (_id.Length > 0) _ = _owner.ConfirmPower(Subject, PowerAction.Shutdown); }
                catch (Exception e) { App.LogCrash(e); }
            };
            menu.Items.Add(_shutdown);
            _more.Content = Icons.Make(IconName.More, size: 12);
            _more.Flyout = menu;
            ToolTipService.SetToolTip(_more, L.T("Diğer işlemler"));
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
            actions.Children.Add(_processes);
            actions.Children.Add(_terminal);
            actions.Children.Add(_files);
            actions.Children.Add(_more);
            var head = new Grid { ColumnSpacing = 8 };
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(title);
            Grid.SetColumn(actions, 1);
            head.Children.Add(actions);
            var left = new StackPanel { Spacing = 6 };
            left.Children.Add(_cpu.Root);
            left.Children.Add(_cpuTemp);
            left.Children.Add(_memory.Root);
            var right = new StackPanel { Spacing = 6 };
            right.Children.Add(_disk.Root);
            right.Children.Add(_diskText);
            right.Children.Add(_net);
            _meters = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 16 };
            _meters.Children.Add(left);
            _meters.Children.Add(right);
            _update.Click += async (_, _) =>
            {
                _update.IsEnabled = false; // one request per press; the next render sets it again
                try { await _owner.UpdateOneDevice(_id, _deviceName); }
                finally { _update.IsEnabled = _clickable; }
            };
            _removeOld.Content = DeviceIdentity.RemoveButton;
            _removeOld.Click += async (_, _) =>
            {
                _removeOld.IsEnabled = false;
                try { await _owner.RemoveOldRecord(_id, _deviceName); }
                catch (Exception e) { App.LogCrash(e); }
                finally { _removeOld.IsEnabled = true; }
            };
            var foot = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            foot.Children.Add(_version);
            foot.Children.Add(_update);
            foot.Children.Add(_waiting);
            foot.Children.Add(_removeOld);
            var content = new StackPanel { Spacing = 6 };
            content.Children.Add(head);
            content.Children.Add(_info);
            content.Children.Add(_os);
            content.Children.Add(_error);
            content.Children.Add(_power);
            _journal.Children.Add(JournalResetUi.Warning(() => _owner.ResetJournal(_id, _deviceName)));
            content.Children.Add(_journal);
            content.Children.Add(_meters);
            foreach (var line in _gpuLines) _gpus.Children.Add(line);
            content.Children.Add(_gpus);
            content.Children.Add(_detailsRow);
            content.Children.Add(_identity);
            content.Children.Add(foot);
            content.Children.Add(_progress.Root);
            Root = new Border
            {
                Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
                BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(14, 12, 14, 12),
                Margin = new Thickness(0, 0, 10, 10),
                Child = content,
                ContextFlyout = menu,
            };
        }

        /// <summary>
        /// The card's device, or its SSH server (whose fleet id is its gateway
        /// target id). Each window learns a read-only share itself (/api/ssh-targets,
        /// fileWrites, or the gateway's refusal).
        /// </summary>
        private DeviceSubject Subject => _isSsh ? DeviceSubject.Ssh(_id, _deviceName) : DeviceSubject.Device(_id, _deviceName, _platform);

        private static StackPanel CardButtonLabel(IconName icon, string text)
        {
            var label = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5 };
            label.Children.Add(Icons.Make(icon, size: 12));
            label.Children.Add(new TextBlock { Text = text, FontSize = 12 });
            return label;
        }

        /// <summary>The CPU temperature and the GPU lines, each only when the device sends them (INF-14).</summary>
        private void ShowTemperatures(FleetItem item)
        {
            var cpu = FleetView.CpuTemperature(item);
            _cpuTemp.Text = FleetText.CpuTemperature(cpu);
            _cpuTemp.Foreground = FleetMonitor.CpuTempLevel(cpu) == FleetLevel.Warning ? new SolidColorBrush(FleetWarning) : Secondary;
            _cpuTemp.Visibility = _cpuTemp.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            var (shown, more) = FleetView.Gpus(item);
            for (var i = 0; i < _gpuLines.Length; i++)
            {
                var line = _gpuLines[i];
                line.Inlines.Clear();
                if (i >= shown.Count) { line.Visibility = Visibility.Collapsed; continue; }
                var gpu = shown[i];
                line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "GPU  " + FleetText.GpuSummary(gpu), Foreground = Secondary });
                if (FleetText.Temperature(gpu.TemperatureC) is { Length: > 0 } temp)
                {
                    line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = " · ", Foreground = Secondary });
                    line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run
                    {
                        Text = temp,
                        Foreground = FleetMonitor.GpuTempLevel(gpu.TemperatureC) switch
                        {
                            FleetLevel.Danger => new SolidColorBrush(FleetDanger),
                            FleetLevel.Warning => new SolidColorBrush(FleetWarning),
                            _ => Secondary,
                        },
                    });
                }
                if (i == shown.Count - 1 && FleetText.MoreGpus(more) is { Length: > 0 } extra)
                    line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + extra, Foreground = Secondary });
                line.Visibility = Visibility.Visible;
            }
            _gpus.Visibility = shown.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        }

        public void Update(FleetItem item, Device? device, DeviceUpdate? update, (double? Rx, double? Tx) rate, FleetHistory history, bool canUpdate, DateTimeOffset now)
        {
            _id = item.Id;
            _deviceName = item.Name;
            _platform = item.Platform ?? device?.Platform;
            _name.Text = item.Name;
            var status = FleetView.StatusOf(item);
            var ssh = item.IsSsh;
            _isSsh = ssh;
            _ssh.Visibility = ssh ? Visibility.Visible : Visibility.Collapsed;
            _remediations.Visibility = ssh ? Visibility.Collapsed : Visibility.Visible;
            _canEnd = FleetView.CanEndProcesses(item);
            _processes.Visibility = FleetView.ShowsProcesses(item) ? Visibility.Visible : Visibility.Collapsed;
            // An SSH server's canPower is false exactly when it is shared read-only (or its preset is not known): the tooltip says "gör".
            _sshReadOnly = ssh && item.CanPower != true;
            _terminal.Visibility = FleetView.ShowsTerminal(item, canUpdate) ? Visibility.Visible : Visibility.Collapsed;
            _files.Visibility = FleetView.ShowsFiles(item) ? Visibility.Visible : Visibility.Collapsed;
            var filesTip = ssh
                ? (_sshReadOnly ? L.T("Bu sunucunun dosyalarını gör") : L.T("Bu sunucunun dosyalarını gör ve düzenle"))
                : L.T("Bu cihazın dosyalarını gör ve düzenle");
            // Set only when it changes: the card is redrawn every few seconds.
            if (filesTip != _filesTip)
            {
                _filesTip = filesTip;
                ToolTipService.SetToolTip(_files, filesTip);
                ToolTipService.SetToolTip(_terminal, ssh ? L.T("Bu sunucuda bir terminal aç") : L.T("Bu cihazda bir terminal aç"));
            }
            _containers.Visibility = FleetView.ShowsContainers(item) ? Visibility.Visible : Visibility.Collapsed;
            _services.Visibility = _containers.Visibility;
            _sandboxes.Visibility = !ssh && _containers.Visibility == Visibility.Visible
                && DeviceSandboxes.ShowsFor(item.Platform ?? device?.Platform, device?.Capabilities) ? Visibility.Visible : Visibility.Collapsed;
            _network.Visibility = _containers.Visibility;
            _restart.Visibility = MachinePower.Shows(item, canUpdate) ? Visibility.Visible : Visibility.Collapsed;
            _shutdown.Visibility = _powerSeparator.Visibility = _restart.Visibility;
            _power.Text = MachinePower.StateText(item.PowerOperation);
            _power.Foreground = MachinePower.IsCritical(item.PowerOperation) ? new SolidColorBrush(FleetDanger)
                : item.PowerOperation?.State == "back" ? new SolidColorBrush(FleetSuccess) : new SolidColorBrush(FleetWarning);
            _power.FontWeight = MachinePower.IsCritical(item.PowerOperation) ? FontWeights.SemiBold : FontWeights.Normal;
            _power.Visibility = _power.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            _journal.Visibility = !ssh && OperationJournal.IsCorrupt(item.OperationJournal) ? Visibility.Visible : Visibility.Collapsed;
            _dot.Fill = status switch
            {
                FleetStatus.Online => new SolidColorBrush(FleetSuccess),
                FleetStatus.Unresponsive => new SolidColorBrush(FleetWarning),
                // On, no one signed in: amber, not the grey of offline.
                _ when DevicePresence.IsBooted(item) => new SolidColorBrush(FleetWarning),
                _ => (Brush)Application.Current.Resources["ControlStrongFillColorDisabledBrush"],
            };
            var platform = AgentDevices.PlatformName(item.Platform);
            var h = status == FleetStatus.Offline ? null : item.Health;
            var info = new List<string>();
            if (platform.Length > 0) info.Add(platform);
            // "çevrimiçi", or "Son görülme: 5 dk önce" / "Çevrimdışı"; "Yanıt vermiyor" is the amber line below.
            if (status != FleetStatus.Unresponsive) info.Add(status == FleetStatus.Online ? L.T("çevrimiçi") : FleetView.StatusText(item, now));
            if (h?.UptimeSeconds is { } up) info.Add(L.T("açık: ") + FleetText.Uptime(up));
            _info.Text = string.Join(" · ", info);
            var os = FleetView.OsVersion(item);
            _os.Text = os;
            _os.Visibility = os.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            // Unresponsive: "Yanıt vermiyor · zaman aşımı" in amber; online: the gateway's error, in red.
            var error = status switch
            {
                FleetStatus.Unresponsive => string.Join(" · ", new[] { FleetView.StatusText(item, now), FleetView.UnresponsiveReason(item.Error) }.Where(t => t.Length > 0)),
                FleetStatus.Online => FleetText.Error(item.Error),
                _ => "",
            };
            _error.Foreground = new SolidColorBrush(status == FleetStatus.Unresponsive ? FleetWarning : FleetDanger);
            _error.Text = error;
            _error.Visibility = error.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            _meters.Visibility = h is null ? Visibility.Collapsed : Visibility.Visible;
            if (h is not null)
            {
                _cpu.Show(h.CpuPercent, history.Cpu(item.Id), fresh: false, animate: false);
                _memory.Show(h.MemoryPercent, history.Memory(item.Id), fresh: false, animate: false);
                _disk.Show(h.DiskPercent, [], fresh: false, animate: false);
                _diskText.Text = FleetText.Disk(h);
                // SSH servers: no network speed at all (nothing, never 0).
                _net.Visibility = ssh ? Visibility.Collapsed : Visibility.Visible;
                var rx = FleetText.Rate(rate.Rx);
                var tx = FleetText.Rate(rate.Tx);
                _net.Text = ssh ? "" : rx.Length == 0 && tx.Length == 0 ? L.T("Ağ: ölçülüyor…") : $"↓ {rx}   ↑ {tx}";
            }
            ShowTemperatures(item);
            var address = FleetView.FirstAddress(h);
            _address.Content = address ?? "";
            _address.Visibility = address is null ? Visibility.Collapsed : Visibility.Visible;
            _details.Text = string.Join(" · ", FleetView.Details(item));
            _details.Visibility = _details.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            _detailsRow.Visibility = address is null && _details.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            if (ssh)
            {
                // No agent: "Orhan's MacBook üzerinden" where the version is, and no update.
                _version.Text = FleetView.ViaText(item);
                _update.Visibility = Visibility.Collapsed;
                _clickable = false;
                _waiting.Visibility = Visibility.Collapsed;
                _identity.Visibility = _removeOld.Visibility = Visibility.Collapsed;
                _progress.Show(null);
                return;
            }
            var version = item.AgentVersion ?? device?.AgentVersion;
            _version.Text = string.IsNullOrEmpty(version) ? "" : L.F("Ajan {0}", version);
            var shown = DeviceIdentity.Show(item, device, update, now);
            if (shown.Kind != DeviceIdentity.Kind.Normal)
            {
                // Old record: orange line, no version button or bar; admins may remove it. Long offline: one muted line.
                var superseded = shown.Kind == DeviceIdentity.Kind.Superseded;
                _identity.Text = superseded ? DeviceIdentity.SupersededText : DeviceIdentity.OfflineUpdateText;
                _identity.Foreground = superseded ? new SolidColorBrush(DeviceIdentityUi.Orange) : Secondary;
                _identity.Visibility = Visibility.Visible;
                _removeOld.Visibility = superseded && canUpdate ? Visibility.Visible : Visibility.Collapsed;
                _update.Visibility = Visibility.Collapsed;
                _clickable = false;
                _waiting.Visibility = Visibility.Collapsed;
                _progress.Show(null);
                return;
            }
            _identity.Visibility = _removeOld.Visibility = Visibility.Collapsed;
            // "Güncelleme bekleniyor…" only from a server without progress; otherwise the bar says it.
            var pending = device is { UpdateRequestedAt.Length: > 0 } && update is null;
            // The server's update_available decides (never a local build comparison: Macs have their own series).
            var state = UpdateProgress.Button(device, update, canUpdate);
            var reachable = item.Online || device?.UpdateVia == "app";
            FleetUpdateUi.Apply(_update, state, enabled: reachable);
            _clickable = UpdateProgress.Clickable(state) && reachable;
            _waiting.Visibility = pending ? Visibility.Visible : Visibility.Collapsed;
            _progress.Show(update);
        }
    }
}
