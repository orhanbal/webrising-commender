using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Shapes;
using Windows.Graphics;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The Management Center panel (approvals, autonomous mode, this computer,
/// settings). The same panel is the tray window (MainWindow) and the right
/// side of the main window, like the two halves of the Windows Start menu.
/// </summary>
public sealed partial class CenterPanel : UserControl
{
    private static App Center => App.Current;
    private readonly DispatcherTimer _clock = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly List<(TextBlock Text, DateTimeOffset ExpiresAt)> _countdowns = [];
    private bool _rendering, _dialogOpen;

    /// <summary>The close button or Esc: the tray window hides itself.</summary>
    public event Action? CloseRequested;
    /// <summary>A dialog of the panel is open (the tray window stays open meanwhile).</summary>
    public bool DialogOpen => _dialogOpen;

    public CenterPanel()
    {
        InitializeComponent();
        XamlText.Apply(this);
        CloseButton.Content = Icons.Make(IconName.Close, size: 12);
        Root.KeyDown += (_, e) =>
        {
            if (e.Key == Windows.System.VirtualKey.Escape) CloseRequested?.Invoke();
        };
        Root.ActualThemeChanged += (_, _) => UpdateWordmark();
        UpdateWordmark();

        ServerBox.Text = Center.Settings.Server;
        NameBox.Text = Environment.MachineName;
        ErrorBar.Closed += (_, _) => Center.Error = null;
        _clock.Tick += (_, _) =>
        {
            foreach (var (text, expiresAt) in _countdowns) text.Text = Texts.Remaining(expiresAt, DateTimeOffset.UtcNow);
            UpdateStatus();
        };
        _clock.Start();
        Center.Changed += Render;
        Unloaded += (_, _) => Center.Changed -= Render;
        Loaded += (_, _) => { Center.Changed -= Render; Center.Changed += Render; };
        Render();
    }

    /// <summary>In the main window: no header of its own (the bottom bar shows the account, sign out and close).</summary>
    /// <summary>Beside the main window there is no close button (like the Start menu's right side); it comes and goes with the main window.</summary>
    public bool ShowClose { set => CloseButton.Visibility = value ? Visibility.Visible : Visibility.Collapsed; }

    public bool Docked
    {
        set
        {
            Header.Visibility = value ? Visibility.Collapsed : Visibility.Visible;
            Root.Padding = value ? new Thickness(16, 16, 16, 8) : new Thickness(16, 12, 16, 8);
        }
    }

    private void UpdateWordmark()
    {
        var dark = Root.ActualTheme == ElementTheme.Dark;
        var file = dark ? "wordmark-light-text.png" : "wordmark-dark-text.png";
        Wordmark.Source = new BitmapImage(new Uri(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", file)));
    }

    public void Refresh() => Render();

    private void RenderUpdateBar()
    {
        var running = Center.Embedded && Center.InstallerRunning && Center.UpdatePercent is not null;
        UpdateBar.IsOpen = Center.ShowUpdateOffer || running;
        UpdateBar.Title = running ? L.T("Güncelleniyor") : L.T("Yeni sürüm var");
        UpdateBar.Message = running
            ? (Center.InstallerLog.Count > 0 ? Center.InstallerLog[^1] : "")
            : L.F("WECOMMANDER {0} yayımlandı (sendeki: {1}). Güncelleme bir dakikadan kısa sürer; uygulama kendiliğinden yeniden açılır.", AppVersion.Of(Center.LatestAppBuild), AppVersion.Of(Center.AppBuild));
        UpdateBarButton.Visibility = running ? Visibility.Collapsed : Visibility.Visible;
        UpdateBarProgress.Visibility = running ? Visibility.Visible : Visibility.Collapsed;
        if (Center.UpdatePercent is { } percent) UpdateBarProgress.Value = percent;
    }

    public void SelectApprovals() => Tabs.SelectedItem = ApprovalsTab;
    public void SelectDevices() => Tabs.SelectedItem = DevicesTab;
    public void SelectSettings() => Tabs.SelectedItem = SettingsTab;

    // ---- rendering ----

    private static Brush ThemeBrush(string key) => (Brush)Application.Current.Resources[key];

    private void Render()
    {
        _rendering = true;
        try
        {
            var phase = Center.Phase;
            SignedOutPanel.Visibility = phase == Phase.SignedOut ? Visibility.Visible : Visibility.Collapsed;
            LinkingPanel.Visibility = phase == Phase.Linking ? Visibility.Visible : Visibility.Collapsed;
            SignedInPanel.Visibility = phase == Phase.SignedIn ? Visibility.Visible : Visibility.Collapsed;
            SignOutLink.Visibility = phase == Phase.SignedIn ? Visibility.Visible : Visibility.Collapsed;
            AccountText.Text = phase == Phase.SignedIn && Center.Me is { } me
                ? $"{me.Email}{(me.OrganizationName is { } org ? " · " + org : "")}"
                : "";
            ErrorBar.Message = Center.Error ?? "";
            ErrorBar.IsOpen = Center.Error is not null;
            RenderUpdateBar();
            NotificationBar.IsOpen = phase == Phase.SignedIn && Center.NotificationsBlocked;
            NotificationBar.Message = Texts.NotificationBlockedMessage(Center.NotificationSetting.ToString());
            AutonomyBar.IsOpen = phase == Phase.SignedIn && Center.Autonomy.Count > 0;
            AutonomyBar.Message = L.F("{0} cihazda onay istenmiyor.", Center.Autonomy.Count);
            if (phase == Phase.SignedIn)
            {
                RenderPending();
                RenderAutonomy();
                RenderDevices();
                RenderAgent();
                NotifySwitch.IsOn = Center.Settings.Notifications;
                OpenSwitch.IsOn = Center.Settings.OpenOnRequest;
                AutostartSwitch.IsOn = LocalStore.AutostartEnabled;
                AboutText.Text = L.F("Sürüm {0}", AppVersion.Of(Center.AppBuild) ?? typeof(App).Assembly.GetName().Version?.ToString(3)) +
                                 (Center.Me is { } m ? L.F(" · bu merkez: {0}", m.Name) : "") + $" · {Center.Settings.Server}";
                ApprovalsTab.Text = Center.Pending.Count > 0 ? L.F("Onaylar ({0})", Center.Pending.Count) : L.T("Onaylar");
            }
            UpdateStatus();
        }
        finally { _rendering = false; }
    }

    private void RenderAgent()
    {
        var agent = Center.Agent;
        var busy = Center.AgentBusy;
        AgentStateText.Text = busy ? L.T("İşleniyor…") : Texts.AgentStateLabel(agent);
        AgentDot.Fill = new SolidColorBrush(agent switch
        {
            { State: AgentRunState.Running } => Microsoft.UI.Colors.SeaGreen,
            { State: AgentRunState.NotInstalled } or null => Microsoft.UI.Colors.Gray,
            _ => Microsoft.UI.Colors.IndianRed,
        });
        AgentProgress.IsActive = busy;
        AgentSwitch.IsOn = agent?.Running ?? Center.Settings.AgentKeepRunning;
        AgentSwitch.IsEnabled = !busy && agent is not null && agent.State != AgentRunState.NotInstalled;
        AgentHelpText.Text = agent switch
        {
            { Mode: AgentMode.Embedded, State: AgentRunState.NotInstalled } => Center.Pairing ? L.T("Bu bilgisayar hesabına bağlanıyor…") : Texts.EmbeddedNotPaired,
            { Mode: AgentMode.Embedded, Running: true } => Texts.EmbeddedRunning,
            { State: AgentRunState.NotInstalled } => Texts.AgentNotInstalled,
            { Mode: AgentMode.Service } => L.T("Ajan bir Windows hizmeti olarak kurulu: açıp kapatmak yönetici onayı ister. Durursa bildirim gelir."),
            { Running: true } => L.T("Açıkken ajan durursa Yönetim Merkezi onu kendiliğinden yeniden başlatır ve bildirim gösterir."),
            _ => Texts.AgentOffWarning,
        };
        var update = Center.AgentUpdateAvailable;
        if (Center.Embedded)
        {
            // The agent ships with the app: one version, one update button.
            var current = Center.AppBuild is { } b ? AppVersion.Of(b) : Center.AgentVersion ?? L.T("geliştirici sürümü");
            AgentVersionText.Text = L.T("Sürüm: ") + current + (update ? L.F(" · yeni sürüm: {0}", AppVersion.Of(Center.LatestAppBuild)) : Center.LatestAppBuild is not null ? L.T(" · güncel") + (Center.LastReleaseRead is { } read ? $" (son denetim {read:HH:mm})" : "") : "");
            AgentUpdateButton.Content = update ? L.T("Yeni sürüm var — Uygulamayı güncelle") : L.T("Güncellemeleri denetle");
            if (Packaging.IsPackaged)
            {
                AgentVersionText.Text = L.T("Sürüm: ") + current + L.T(" · güncellemeler Microsoft Store'dan gelir");
                AgentUpdateButton.Content = L.T("Güncellemeleri denetle");
                update = false;
            }
        }
        else
        {
            AgentVersionText.Text = Center.AgentVersion is { } v
                ? L.T("Kurulu sürüm: ") + v + (update ? L.F(" · yeni sürüm: {0}", AppVersion.Of(Center.LatestAgentBuild)) : Center.LatestAgentBuild is not null ? L.T(" · güncel") : "")
                : "";
            AgentUpdateButton.Content = agent is { State: AgentRunState.NotInstalled } ? L.T("Ajanı kur")
                : update ? L.T("Yeni sürüm var — Ajanı güncelle") : L.T("Ajanı güncelle");
        }
        // Accent (blue) button while an update is waiting, like Windows Update.
        AgentUpdateButton.Style = update || (!Center.Embedded && agent is { State: AgentRunState.NotInstalled })
            ? (Style)Application.Current.Resources["AccentButtonStyle"]
            : null;
        AgentUpdateButton.IsEnabled = !busy && !Center.InstallerRunning;
        var log = Center.InstallerLog;
        InstallerPanel.Visibility = log.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        var text = string.Join("\n", log);
        if (InstallerText.Text != text)
        {
            InstallerText.Text = text;
            InstallerScroll.UpdateLayout();
            InstallerScroll.ChangeView(null, InstallerScroll.ScrollableHeight, null, true);
        }
        InstallerCloseButton.Visibility = Center.InstallerRunning ? Visibility.Collapsed : Visibility.Visible;
        // A real bar while an update runs: the percent while it downloads and unpacks, moving while it waits.
        InstallerProgress.Visibility = Center.InstallerRunning ? Visibility.Visible : Visibility.Collapsed;
        InstallerProgress.IsIndeterminate = Center.InstallerRunning && Center.UpdatePercent is null;
        if (Center.UpdatePercent is { } percent) InstallerProgress.Value = percent;
        if (Center.InstallerRunning) AgentProgress.IsActive = true;
        var down = agent is { Running: false, State: AgentRunState.Stopped } && !busy;
        AgentBar.IsOpen = Center.Phase == Phase.SignedIn && down;
        AgentBar.Title = agent is { Enabled: false } ? L.T("Bu bilgisayardaki ajan kapalı") : L.T("Bu bilgisayardaki ajan çalışmıyor");
        AgentBar.Message = Texts.AgentOffWarning;
        UpdateFoldersCard();
    }

    private async void AgentSwitch_Toggled(object sender, RoutedEventArgs e)
    {
        if (_rendering) return;
        var on = AgentSwitch.IsOn;
        if (!on && !await ConfirmAsync(L.T("Ajan kapatılsın mı?"),
                Texts.AgentOffWarning + L.T(" Yeniden açana kadar oturum açılışında da başlamaz."), L.T("Ajanı kapat")))
        {
            Render();
            return;
        }
        await Center.SetAgentEnabledAsync(on);
    }

    private async void StartAgent_Click(object sender, RoutedEventArgs e) => await Center.SetAgentEnabledAsync(true);

    private void UpdateAgent_Click(object sender, RoutedEventArgs e) => Center.UpdateAgent();

    private void InstallerClose_Click(object sender, RoutedEventArgs e) => Center.ClearInstallerLog();

    private void UpdateStatus()
    {
        StatusText.Text = Center.Phase == Phase.SignedIn && Center.LastSync is { } last
            ? L.F("Son eşitleme: {0} sn önce", (int)(DateTime.UtcNow - last).TotalSeconds)
            : "";
    }

    private void RenderPending()
    {
        _countdowns.Clear();
        PendingList.Children.Clear();
        PendingEmpty.Visibility = Center.Pending.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        var names = Center.Devices.ToDictionary(d => d.Id, d => d.Name);
        foreach (var item in Center.Pending)
        {
            var device = item.PlaceName(names);
            var expired = item.ExpiresAt <= DateTimeOffset.UtcNow;
            var time = new TextBlock
            {
                Text = Texts.Remaining(item.ExpiresAt, DateTimeOffset.UtcNow),
                Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"],
                Foreground = ThemeBrush("TextFillColorSecondaryBrush"),
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center,
            };
            _countdowns.Add((time, item.ExpiresAt));
            var header = new Grid { ColumnSpacing = 8 };
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            header.Children.Add(new TextBlock { Text = device, FontWeight = FontWeights.SemiBold });
            var kind = new TextBlock { Text = Texts.KindLabel(item.ActionKind), Foreground = ThemeBrush("TextFillColorSecondaryBrush") };
            Grid.SetColumn(kind, 1);
            header.Children.Add(kind);
            Grid.SetColumn(time, 2);
            header.Children.Add(time);

            var body = new StackPanel { Spacing = 8 };
            body.Children.Add(header);
            if (!string.IsNullOrEmpty(item.Summary))
            {
                body.Children.Add(new Border
                {
                    Background = ThemeBrush("SubtleFillColorSecondaryBrush"),
                    CornerRadius = new CornerRadius(4),
                    Padding = new Thickness(8, 6, 8, 6),
                    Child = new TextBlock
                    {
                        Text = item.Summary,
                        FontFamily = new FontFamily("Cascadia Mono, Consolas"),
                        FontSize = 12,
                        TextWrapping = TextWrapping.Wrap,
                        IsTextSelectionEnabled = true,
                    },
                });
            }
            var approve = new Button { Content = L.T("Onayla"), Style = (Style)Application.Current.Resources["AccentButtonStyle"], IsEnabled = !expired };
            var deny = new Button { Content = L.T("Reddet"), IsEnabled = !expired };
            approve.Click += async (_, _) => await ConfirmDecisionAsync(item, device, true);
            deny.Click += async (_, _) => await ConfirmDecisionAsync(item, device, false);
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            buttons.Children.Add(approve);
            buttons.Children.Add(deny);
            body.Children.Add(buttons);

            PendingList.Children.Add(new Border
            {
                Background = ThemeBrush("CardBackgroundFillColorDefaultBrush"),
                BorderBrush = ThemeBrush("CardStrokeColorDefaultBrush"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12),
                Child = body,
            });
        }
    }

    private async Task<bool> ConfirmAsync(string title, string text, string primary)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = Root.XamlRoot,
            Title = title,
            Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = primary,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        _dialogOpen = true;
        try { return await dialog.ShowAsync() == ContentDialogResult.Primary; }
        finally { _dialogOpen = false; }
    }

    private async Task ConfirmDecisionAsync(ApprovalRequest item, string device, bool approve)
    {
        var what = string.IsNullOrEmpty(item.Summary) ? Texts.KindLabel(item.ActionKind) : item.Summary;
        var ok = await ConfirmAsync(
            approve ? L.T("Bu işlemi onayla?") : L.T("Bu işlemi reddet?"),
            $"{device}\n{what}\n\n" + (approve ? L.T("Onay yalnız bu işlem için ve bir kez geçerlidir.") : L.T("Yapay zekâ bu işlemi çalıştıramaz.")),
            approve ? L.T("Onayla") : L.T("Reddet"));
        if (!ok) return;
        await RunAsync(() => Center.DecideAsync(item.Id, approve));
    }

    private void RenderAutonomy()
    {
        AutonomyActive.Visibility = Center.Autonomy.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        AutonomyList.Children.Clear();
        foreach (var a in Center.Autonomy)
            AutonomyList.Children.Add(new TextBlock { Text = $"{a.Name} · {Texts.Until(a.TrustFullUntil)}" });
        var selected = ScopeDevices.Children.OfType<CheckBox>().Where(c => c.IsChecked == true).Select(c => (string)c.Tag).ToHashSet();
        ScopeDevices.Children.Clear();
        foreach (var d in Center.Devices)
        {
            var box = new CheckBox { Content = d.Name, Tag = d.Id, IsChecked = selected.Contains(d.Id) };
            box.Click += (_, _) => UpdateStartButton();
            ScopeDevices.Children.Add(box);
        }
        UpdateStartButton();
    }

    private IReadOnlyList<string>? SelectedDevices() => ScopeRadios.SelectedIndex == 0
        ? null
        : ScopeDevices.Children.OfType<CheckBox>().Where(c => c.IsChecked == true).Select(c => (string)c.Tag).ToList();

    private void UpdateStartButton()
    {
        var devices = SelectedDevices();
        StartAutonomyButton.IsEnabled = AutonomyPassword.Password.Length > 0 && (devices is null || devices.Count > 0);
    }

    private void RenderDevices()
    {
        DevicesPanel.Children.Clear();
        if (Center.Devices.Count == 0)
        {
            DevicesPanel.Children.Add(new TextBlock { Text = L.T("Henüz cihaz yok."), Foreground = ThemeBrush("TextFillColorSecondaryBrush") });
            return;
        }
        foreach (var d in Center.Devices)
        {
            var platform = d.Platform switch { "windows" => "Windows", "macos" => "macOS", "linux" => "Linux", var p => p ?? "" };
            var trust = d.TrustLevel switch
            {
                "full" => $"{L.T("otonom")} ({Texts.Until(d.TrustFullUntil)})",
                "strict" => L.T("sıkı"),
                _ => L.T("standart"),
            };
            if (d.RunAs == "root") trust += " · root";
            if (d.SafetyNet == false) trust += " · " + L.T("güvenlik ağı kapalı");
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            row.Children.Add(new Ellipse
            {
                Width = 8,
                Height = 8,
                VerticalAlignment = VerticalAlignment.Center,
                Fill = d.Online ? ThemeBrush("SystemFillColorSuccessBrush") : ThemeBrush("ControlStrongFillColorDisabledBrush"),
            });
            var text = new StackPanel();
            text.Children.Add(new TextBlock { Text = d.Name, FontWeight = FontWeights.SemiBold });
            text.Children.Add(new TextBlock
            {
                Text = string.Join(" · ", new[] { platform, d.Online ? L.T("çevrimiçi") : L.T("çevrimdışı"), trust }.Where(s => s.Length > 0)),
                Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"],
                Foreground = ThemeBrush("TextFillColorSecondaryBrush"),
            });
            // The agent's version; the one button next to it ("Güncelleme var" / "Güncel") is İzleme's too.
            var version = FleetUpdateUi.VersionLine(d.AgentVersion, d);
            if (version.Length > 0)
                text.Children.Add(new TextBlock
                {
                    Text = version,
                    Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"],
                    Foreground = ThemeBrush("TextFillColorSecondaryBrush"),
                });
            // A running or just finished update: its bar and status line (refreshed with each sync, every 3 s while it runs).
            if (d.Update is not null)
            {
                var progress = UpdateProgressView.For(d.Update);
                progress.Root.MinWidth = 200;
                progress.Root.MaxWidth = 240;
                progress.Root.Margin = new Thickness(0, 4, 0, 0);
                text.Children.Add(progress.Root);
            }
            row.Children.Add(text);
            // AI permissions (trust, run as root, safety net) are changed right here; widening asks for the password.
            var device = d;
            if (FleetUpdateUi.Button(device) is var button && button != UpdateButton.Hidden)
                row.Children.Add(FleetUpdateUi.MakeButton(button, () => UpdateDeviceAsync(device)));
            var permissions = new HyperlinkButton { Content = L.T("Agent Yetkilendirme"), VerticalAlignment = VerticalAlignment.Center, Padding = new Thickness(6, 2, 6, 2) };
            permissions.Click += async (_, _) => await EditPermissionsAsync(device);
            row.Children.Add(permissions);
            // Süreçler, Terminal and Dosyalar: the device in the app's own windows (online devices only).
            if (device.Online)
            {
                void Link(string text, Action open)
                {
                    var link = new HyperlinkButton { Content = text, VerticalAlignment = VerticalAlignment.Center, Padding = new Thickness(6, 2, 6, 2) };
                    link.Click += (_, _) =>
                    {
                        try { open(); }
                        catch (Exception e) { App.LogCrash(e); }
                    };
                    row.Children.Add(link);
                }
                Link(L.T("Süreçler"), () => DeviceProcessesWindow.OpenFor(device.Id, device.Name));
                Link(L.T("Terminal"), () => DeviceTerminalWindow.OpenFor(device.Id, device.Name));
                Link(L.T("Dosyalar"), () => DeviceFilesWindow.OpenFor(device.Id, device.Name));
            }
            DevicesPanel.Children.Add(new Border
            {
                Background = ThemeBrush("CardBackgroundFillColorDefaultBrush"),
                BorderBrush = ThemeBrush("CardStrokeColorDefaultBrush"),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12, 10, 12, 10),
                Child = row,
            });
        }
    }

    /// <summary>"Güncelleme var" on a device: confirm, request, and say what happened (success as a notification, an error in a dialog).</summary>
    private async Task UpdateDeviceAsync(Device device)
    {
        if (_dialogOpen) return;
        async Task<ContentDialogResult> Show(ContentDialog dialog)
        {
            _dialogOpen = true;
            try { return await dialog.ShowAsync(); }
            finally { _dialogOpen = false; }
        }
        try
        {
            var result = await FleetUpdateUi.ConfirmAndRequestAsync(Root.XamlRoot, Show, device.Id, device.Name);
            if (result is not { } r) return;
            if (r.Severity is InfoBarSeverity.Success or InfoBarSeverity.Informational) Center.Toast(r.Text);
            // Warning: the sudo command was just shown. An error gets its own dialog (the panel's bar clears on the next sync).
            else if (r.Severity == InfoBarSeverity.Error)
                await Show(new ContentDialog
                {
                    XamlRoot = Root.XamlRoot,
                    Title = L.T("Güncelleme başlatılamadı"),
                    Content = new TextBlock { Text = r.Text, TextWrapping = TextWrapping.Wrap },
                    CloseButtonText = L.T("Kapat"),
                });
            Center.RequestSync();
        }
        catch (Exception e)
        {
            // Never silent: whatever went wrong is said.
            App.LogCrash(e);
            Center.Toast(FleetText.UpdateFailure(e));
        }
    }

    private static readonly int?[] TrustDurations = [60, 8 * 60, 24 * 60, 7 * 24 * 60, null];

    private static string DurationLabel(int? minutes) => minutes switch
    {
        60 => L.T("1 saat"),
        480 => L.T("8 saat"),
        1440 => L.T("24 saat"),
        10080 => L.T("7 gün"),
        _ => L.T("Süresiz"),
    };

    /// <summary>Agent permissions of one device, edited in the app (docs/AI_PERMISSIONS.md).</summary>
    private async Task EditPermissionsAsync(Device device)
    {
        if (_dialogOpen) return;
        var order = new Dictionary<string, int> { ["strict"] = 0, ["standard"] = 1, ["full"] = 2 };
        var currentLevel = device.TrustLevel is "full" && device.TrustFullUntil is { } until && until <= DateTimeOffset.UtcNow
            ? "standard"
            : device.TrustLevel is "strict" or "full" ? device.TrustLevel : "standard";
        var wasRoot = device.RunAs == "root";
        var hadNet = device.SafetyNet != false;

        var levels = new RadioButtons { Header = L.T("Onay düzeyi") };
        levels.Items.Add(new RadioButton { Content = L.T("Sıkı: okuma dahil her işlem onay ister"), Tag = "strict" });
        levels.Items.Add(new RadioButton { Content = L.T("Standart: okuma serbest, değişiklikler onay ister"), Tag = "standard" });
        levels.Items.Add(new RadioButton { Content = L.T("Otonom: onay istenmez"), Tag = "full" });
        levels.SelectedIndex = order[currentLevel];
        var duration = new ComboBox { Header = L.T("Otonom süresi"), MinWidth = 200 };
        foreach (var m in TrustDurations) duration.Items.Add(new ComboBoxItem { Content = DurationLabel(m), Tag = m });
        duration.SelectedIndex = 0;
        var root = new ToggleSwitch
        {
            Header = L.T("Komutları root olarak çalıştır"),
            IsOn = wasRoot,
            IsEnabled = wasRoot || device.RootCapable == true,
        };
        var rootNote = new TextBlock
        {
            Text = L.T("Bu bilgisayarda root izni verilmemiş. Önce o makinede ajan root izniyle kurulmalı."),
            TextWrapping = TextWrapping.Wrap,
            Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"],
            Foreground = ThemeBrush("TextFillColorSecondaryBrush"),
            Visibility = root.IsEnabled ? Visibility.Collapsed : Visibility.Visible,
        };
        var net = new ToggleSwitch { Header = L.T("Güvenlik ağı (yıkıcı komutları her zaman engeller)"), IsOn = hadNet };
        var password = new PasswordBox { Header = L.T("Hesap şifren (yetkiyi genişletmek için)"), Visibility = Visibility.Collapsed };
        var error = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = ThemeBrush("SystemFillColorCriticalBrush"), Visibility = Visibility.Collapsed };
        var web = new HyperlinkButton { Content = L.T("Web panelinde aç"), Padding = new Thickness(0) };
        web.Click += (_, _) => App.OpenUrl(Center.Settings.Server + "/devices?permissions=" + Uri.EscapeDataString(device.Id));

        string SelectedLevel() => (levels.SelectedItem as RadioButton)?.Tag as string ?? currentLevel;
        var durationTouched = false;
        bool TrustChanged() => SelectedLevel() != currentLevel || (SelectedLevel() == "full" && durationTouched);
        bool Widens()
        {
            var level = SelectedLevel();
            return (TrustChanged() && (level == "full" || order[level] > order[currentLevel]))
                || (!wasRoot && root.IsOn) || (hadNet && !net.IsOn);
        }

        var dialog = new ContentDialog
        {
            XamlRoot = Root.XamlRoot,
            Title = $"{L.T("Agent Yetkilendirme")} · {device.Name}",
            PrimaryButtonText = L.T("Kaydet"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        void Update()
        {
            duration.Visibility = SelectedLevel() == "full" ? Visibility.Visible : Visibility.Collapsed;
            password.Visibility = Widens() ? Visibility.Visible : Visibility.Collapsed;
            var changed = TrustChanged() || root.IsOn != wasRoot || net.IsOn != hadNet;
            dialog.IsPrimaryButtonEnabled = changed && (!Widens() || password.Password.Length > 0);
        }
        levels.SelectionChanged += (_, _) => Update();
        duration.SelectionChanged += (_, _) => { durationTouched = true; Update(); };
        root.Toggled += (_, _) => Update();
        net.Toggled += (_, _) => Update();
        password.PasswordChanged += (_, _) => { error.Visibility = Visibility.Collapsed; Update(); };

        var body = new StackPanel { Spacing = 12, MinWidth = 380 };
        body.Children.Add(levels);
        body.Children.Add(duration);
        body.Children.Add(root);
        body.Children.Add(rootNote);
        body.Children.Add(net);
        body.Children.Add(password);
        body.Children.Add(error);
        body.Children.Add(web);
        dialog.Content = new ScrollViewer { Content = body };
        Update();

        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try
            {
                var level = TrustChanged() ? SelectedLevel() : null;
                var minutes = (duration.SelectedItem as ComboBoxItem)?.Tag as int?;
                await Center.SetDevicePermissionsAsync(device, level, minutes, root.IsOn, net.IsOn,
                    Widens() ? password.Password : null);
            }
            catch (GatewayException e)
            {
                error.Text = e.Message;
                error.Visibility = Visibility.Visible;
                args.Cancel = true;
            }
            finally { deferral.Complete(); }
        };
        _dialogOpen = true;
        try { await dialog.ShowAsync(); }
        finally { _dialogOpen = false; }
    }

    // ---- actions ----

    private async Task RunAsync(Func<Task> action)
    {
        try
        {
            await action();
            Center.Error = null;
        }
        catch (GatewayException e) { Center.Error = e.Message; }
        catch (ArgumentException e) { Center.Error = e.Message; }
        Center.Publish();
    }

    private async void Connect_Click(object sender, RoutedEventArgs e) =>
        await RunAsync(() => Center.StartLinkAsync(ServerBox.Text, NameBox.Text));

    private void OpenLink_Click(object sender, RoutedEventArgs e)
    {
        if (Center.ApproveUrl is { } url) App.OpenUrl(url);
    }

    private void CancelLink_Click(object sender, RoutedEventArgs e) => Center.CancelLink();

    private void Close_Click(object sender, RoutedEventArgs e) => CloseRequested?.Invoke();

    private async void SignOut_Click(object sender, RoutedEventArgs e)
    {
        if (await ConfirmAsync(L.T("Oturum kapatılsın mı?"),
                L.T("Bu bilgisayar onay bildirimlerini almayı bırakır. Yeniden açmak için tarayıcıda onay gerekir."), L.T("Oturumu kapat")))
            await RunAsync(Center.SignOutAsync);
    }

    private void Tabs_SelectionChanged(SelectorBar sender, SelectorBarSelectionChangedEventArgs args)
    {
        var selected = sender.SelectedItem;
        ApprovalsPanel.Visibility = selected == ApprovalsTab ? Visibility.Visible : Visibility.Collapsed;
        AutonomyPanel.Visibility = selected == AutonomyTab ? Visibility.Visible : Visibility.Collapsed;
        DevicesTabPanel.Visibility = selected == DevicesTab ? Visibility.Visible : Visibility.Collapsed;
        SettingsPanel.Visibility = selected == SettingsTab ? Visibility.Visible : Visibility.Collapsed;
    }

    private void Scope_SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ScopeDevices.Visibility = ScopeRadios.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        UpdateStartButton();
    }

    private void AutonomyInput_Changed(object sender, RoutedEventArgs e) => UpdateStartButton();

    private async void StartAutonomy_Click(object sender, RoutedEventArgs e)
    {
        int? minutes = DurationRadios.SelectedIndex switch
        {
            0 => 30,
            1 => 60,
            2 => 240,
            3 => Durations.MinutesUntilNine(DateTime.Now),
            _ => null,
        };
        var password = AutonomyPassword.Password;
        await RunAsync(() => Center.StartAutonomyAsync(minutes, SelectedDevices(), password));
        if (Center.Error is null) AutonomyPassword.Password = "";
    }

    private async void StopAll_Click(object sender, RoutedEventArgs e) => await RunAsync(Center.StopAutonomyAsync);

    private void Settings_Toggled(object sender, RoutedEventArgs e)
    {
        if (_rendering) return;
        Center.Settings.Notifications = NotifySwitch.IsOn;
        Center.Settings.OpenOnRequest = OpenSwitch.IsOn;
        Center.SaveSettings();
        Center.Publish();
    }

    private void Autostart_Toggled(object sender, RoutedEventArgs e)
    {
        if (_rendering) return;
        LocalStore.AutostartEnabled = AutostartSwitch.IsOn;
    }

    private void Dashboard_Click(object sender, RoutedEventArgs e) => Center.OpenDashboard();

    private void AllowNotifications_Click(object sender, RoutedEventArgs e) => App.OpenNotificationSettings();

    private void TestNotification_Click(object sender, RoutedEventArgs e) => Center.SendTestNotification();
}
