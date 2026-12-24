using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.Storage.Pickers;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// What the old Management Center panel's "Cihazlar" and "Ayarlar" tabs held,
/// now cards on the main window's Ayarlar page: Görünüm (Basit / Uzman),
/// Bildirimler, Bu bilgisayar (the agent switch and state, its version and
/// update with the installer output, the folders the AI may use, the admin
/// helper), Başlangıç, Hesap and the account's devices with their AI
/// permissions and update. Values follow App.Changed while the page is shown.
/// </summary>
internal sealed class CenterSettings
{
    private static App Center => App.Current;
    private bool _rendering;
    private readonly Action _signIn;

    private readonly ToggleSwitch _notify = new() { Header = L.T("Yeni onay isteğinde Windows bildirimi (Onayla / Reddet)") };
    private readonly ToggleSwitch _open = new() { Header = L.T("Yeni onay isteğinde Onaylar'ı kendiliğinden aç") };
    private readonly ToggleSwitch _autostart = new() { Header = L.T("Windows oturum açılışında başlat") };

    private readonly Ellipse _agentDot = new() { Width = 10, Height = 10, VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _agentState = new() { VerticalAlignment = VerticalAlignment.Center };
    private readonly ProgressRing _agentProgress = new() { Width = 14, Height = 14, IsActive = false };
    private readonly ToggleSwitch _agentSwitch = new() { Header = L.T("Ajan çalışsın"), OnContent = L.T("Açık"), OffContent = L.T("Kapalı") };
    private readonly TextBlock _agentHelp = CenterUi.Caption("");
    private readonly TextBlock _agentLink = new() { TextWrapping = TextWrapping.Wrap, FontSize = 12 };
    private readonly Button _agentRestart = new() { Margin = new Thickness(0, 4, 0, 0) };
    private readonly TextBlock _agentVersion = CenterUi.Caption("");
    private readonly Button _agentUpdate = new() { Margin = new Thickness(0, 4, 0, 0) };
    private readonly ToggleSwitch _autoUpdate = new() { Header = L.T("Otomatik güncelle"), Margin = new Thickness(0, 8, 0, 0) };
    private readonly TextBlock _autoUpdateHelp = CenterUi.Caption(L.T("Yeni sürüm çıkınca uygulama ve içindeki ajan kendiliğinden güncellenir. Bilgisayar 10 dakika boşta kalınca ve açık terminal yokken yapılır; işini bölmez."));
    private readonly Border _installer = new()
    {
        Visibility = Visibility.Collapsed,
        Margin = new Thickness(0, 8, 0, 0),
        Padding = new Thickness(8),
        CornerRadius = new CornerRadius(6),
        BorderThickness = new Thickness(1),
    };
    private readonly ProgressBar _installerProgress = new() { Maximum = 100, Visibility = Visibility.Collapsed };
    private readonly ScrollViewer _installerScroll = new() { MaxHeight = 180, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
    private readonly TextBlock _installerText = new() { FontFamily = new FontFamily("Consolas"), FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
    private readonly HyperlinkButton _installerClose = new() { Content = L.T("Kapat"), Padding = new Thickness(0) };

    private readonly StackPanel _foldersHost = new() { Spacing = 6 };
    private readonly Border _foldersBox = new() { Visibility = Visibility.Collapsed, Margin = new Thickness(0, 8, 0, 0) };
    private IReadOnlyList<AllowedFolder>? _folders;
    private bool _foldersBusy;
    private string? _foldersError;

    private readonly PersonPicture _avatar = new() { Width = 40, Height = 40 };
    private readonly TextBlock _accountName = new() { TextTrimming = TextTrimming.CharacterEllipsis, FontWeight = FontWeights.SemiBold };
    private readonly TextBlock _accountDetail = CenterUi.Caption("");
    private readonly StackPanel _accountButtons = new() { Orientation = Orientation.Horizontal, Spacing = 8 };
    private readonly Button _signInButton;
    private readonly TextBlock _about = CenterUi.Caption("");

    private readonly StackPanel _devices = new() { Spacing = 6 };

    public Border Appearance { get; }
    public Border Notifications { get; }
    public Border Computer { get; }
    public Border Startup { get; }
    public Border Account { get; }
    public Border Devices { get; }

    /// <summary><paramref name="modeSwitch"/>: the Basit / Uzman switch; <paramref name="signIn"/> opens the sign-in page.</summary>
    public CenterSettings(UIElement modeSwitch, Action signIn)
    {
        _signIn = signIn;

        var appearance = new StackPanel { Spacing = 10 };
        appearance.Children.Add(CenterUi.Heading(IconName.App, L.T("Görünüm")));
        appearance.Children.Add(CenterUi.Caption(L.T("Basit görünüm sade bir menü ve sade bir dil kullanır; Uzman görünümde tüm araçlar açıktır.")));
        appearance.Children.Add(modeSwitch);
        Appearance = CenterUi.Card(appearance);

        var notifications = new StackPanel { Spacing = 6 };
        notifications.Children.Add(CenterUi.Heading(IconName.Notification, L.T("Bildirimler")));
        notifications.Children.Add(_notify);
        notifications.Children.Add(_open);
        var notifyButtons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        notifyButtons.Children.Add(CenterUi.TextButton(L.T("Test bildirimi gönder"), Center.SendTestNotification));
        notifyButtons.Children.Add(CenterUi.TextButton(L.T("Bildirim ayarlarını aç"), App.OpenNotificationSettings));
        notifications.Children.Add(notifyButtons);
        notifications.Children.Add(CenterUi.Caption(L.T("Test bildirimi sağ altta görünmüyorsa: Windows izin sorduysa 'İzin ver'e bas; Bildirim ayarlarında WECOMMANDER Yönetim Merkezi için 'Bildirim başlıklarını göster' açık olsun.")));
        Notifications = CenterUi.Card(notifications);
        _notify.Toggled += (_, _) => SettingsToggled();
        _open.Toggled += (_, _) => SettingsToggled();

        var startup = new StackPanel { Spacing = 6 };
        startup.Children.Add(CenterUi.Heading(IconName.Settings, L.T("Başlangıç")));
        startup.Children.Add(_autostart);
        startup.Children.Add(CenterUi.Caption(L.T("Açılışta tepside küçük bir simge olarak bekler; pencereyi kapatınca da tepside çalışmaya devam eder.")));
        Startup = CenterUi.Card(startup);
        _autostart.Toggled += (_, _) => { if (!_rendering) LocalStore.AutostartEnabled = _autostart.IsOn; };

        var computer = new StackPanel { Spacing = 4 };
        computer.Children.Add(CenterUi.Heading(IconName.Monitor, L.T("Bu bilgisayar")));
        var state = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        state.Children.Add(_agentDot);
        state.Children.Add(_agentState);
        state.Children.Add(_agentProgress);
        computer.Children.Add(state);
        computer.Children.Add(_agentLink);
        computer.Children.Add(_agentSwitch);
        computer.Children.Add(_agentHelp);
        computer.Children.Add(_agentRestart);
        _agentVersion.Margin = new Thickness(0, 4, 0, 0);
        computer.Children.Add(_agentVersion);
        computer.Children.Add(_agentUpdate);
        computer.Children.Add(_autoUpdate);
        computer.Children.Add(_autoUpdateHelp);
        _installer.Background = CenterUi.Res("SolidBackgroundFillColorBaseBrush");
        _installer.BorderBrush = CenterUi.Res("CardStrokeColorDefaultBrush");
        _installerScroll.Content = _installerText;
        var installer = new StackPanel { Spacing = 6 };
        installer.Children.Add(_installerProgress);
        installer.Children.Add(_installerScroll);
        installer.Children.Add(_installerClose);
        _installer.Child = installer;
        computer.Children.Add(_installer);
        _foldersBox.Child = _foldersHost;
        computer.Children.Add(_foldersBox);
        var helper = AdminHelperSettings.Build();
        helper.Margin = new Thickness(0, 12, 0, 0);
        computer.Children.Add(helper);
        Computer = CenterUi.Card(computer);
        _agentSwitch.Toggled += async (_, _) => await AgentToggledAsync();
        _agentRestart.Click += async (_, _) =>
        {
            try { await CenterUi.RunAsync(Center.RestartAgentAsync); }
            catch (Exception e) { App.LogCrash(e); }
        };
        _agentUpdate.Click += (_, _) => Center.UpdateAgent();
        _autoUpdate.Toggled += (_, _) =>
        {
            if (_rendering) return;
            Center.Settings.AutoUpdate = _autoUpdate.IsOn;
            Center.SaveSettings();
            Center.Publish();
        };
        _installerClose.Click += (_, _) => Center.ClearInstallerLog();

        var account = new StackPanel { Spacing = 10 };
        account.Children.Add(CenterUi.Heading(IconName.User, L.T("Hesap")));
        var who = new Grid { ColumnSpacing = 12 };
        who.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        who.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        who.Children.Add(_avatar);
        var names = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        names.Children.Add(_accountName);
        names.Children.Add(_accountDetail);
        Grid.SetColumn(names, 1);
        who.Children.Add(names);
        account.Children.Add(who);
        _accountButtons.Children.Add(CenterUi.IconButton(L.T("Paneli tarayıcıda aç"), IconName.Globe, Center.OpenDashboard));
        _accountButtons.Children.Add(CenterUi.IconButton(L.T("Oturumu kapat"), IconName.SignOut, () => _ = SignOutAsync()));
        account.Children.Add(_accountButtons);
        _signInButton = CenterUi.IconButton(L.T("Oturum aç…"), IconName.SignIn, () => _signIn(), accent: true);
        _signInButton.HorizontalAlignment = HorizontalAlignment.Left;
        account.Children.Add(_signInButton);
        account.Children.Add(_about);
        Account = CenterUi.Card(account);

        var devices = new StackPanel { Spacing = 10 };
        devices.Children.Add(CenterUi.Heading(IconName.Server, L.T("Cihazlar")));
        devices.Children.Add(CenterUi.Caption(L.T("Hesabındaki cihazlar: yapay zekâ yetkileri, ajan sürümü ve güncelleme.")));
        devices.Children.Add(_devices);
        Devices = CenterUi.Card(devices);

        Render();
    }

    /// <summary>Follows App.Changed while <paramref name="page"/> is shown.</summary>
    public void Hook(FrameworkElement page)
    {
        page.Loaded += (_, _) => { Center.Changed -= OnChanged; Center.Changed += OnChanged; Render(); };
        page.Unloaded += (_, _) => Center.Changed -= OnChanged;
    }

    private void OnChanged()
    {
        try { Render(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void Render()
    {
        _rendering = true;
        try
        {
            var signedIn = Center.Phase == Phase.SignedIn;
            _notify.IsOn = Center.Settings.Notifications;
            _open.IsOn = Center.Settings.OpenOnRequest;
            _autostart.IsOn = LocalStore.AutostartEnabled;
            _autoUpdate.IsOn = Center.Settings.AutoUpdate;
            // The Store copy is updated by the Store; a build without the agent inside cannot update itself.
            var auto = Center.Embedded && !Packaging.IsPackaged ? Visibility.Visible : Visibility.Collapsed;
            _autoUpdate.Visibility = auto;
            _autoUpdateHelp.Visibility = auto;
            if (signedIn && Center.Me is { } me)
            {
                var name = string.IsNullOrWhiteSpace(me.Email) ? me.Name : me.Email!;
                _accountName.Text = name;
                _avatar.DisplayName = name;
                _accountDetail.Text = me.OrganizationName ?? L.T("Oturum açık");
            }
            else
            {
                _accountName.Text = Center.Phase == Phase.Linking ? L.T("Tarayıcıda onay bekleniyor") : L.T("Oturum açılmadı");
                _avatar.DisplayName = "";
                _accountDetail.Text = "";
            }
            _accountButtons.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
            _signInButton.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
            _about.Text = L.F("Sürüm {0}", AppVersion.Of(Center.AppBuild) ?? typeof(App).Assembly.GetName().Version?.ToString(3)) +
                          (Center.Me is { } m ? L.F(" · bu merkez: {0}", m.Name) : "") + $" · {Center.Settings.Server}"
                          + (Center.LastSync is { } last ? " · " + L.F("Son eşitleme: {0} sn önce", (int)(DateTime.UtcNow - last).TotalSeconds) : "");
            RenderAgent();
            RenderDevices();
            Devices.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        }
        finally { _rendering = false; }
    }

    private void SettingsToggled()
    {
        if (_rendering) return;
        Center.Settings.Notifications = _notify.IsOn;
        Center.Settings.OpenOnRequest = _open.IsOn;
        Center.SaveSettings();
        Center.Publish();
    }

    // ---- this computer's agent (was the panel's "Cihazlar" tab) ----

    private void RenderAgent()
    {
        var agent = Center.Agent;
        var busy = Center.AgentBusy;
        _agentState.Text = busy ? L.T("İşleniyor…") : Texts.AgentStateLabel(agent);
        _agentDot.Fill = new SolidColorBrush(agent switch
        {
            { State: AgentRunState.Running } => Microsoft.UI.Colors.SeaGreen,
            { State: AgentRunState.NotInstalled } or null => Microsoft.UI.Colors.Gray,
            _ => Microsoft.UI.Colors.IndianRed,
        });
        _agentProgress.IsActive = busy;
        _agentSwitch.IsOn = agent?.Running ?? Center.Settings.AgentKeepRunning;
        // Running is not connected: the server's view of this computer, and one button to start it again.
        var link = agent is { Running: true } ? Center.AgentLink : AgentLinkState.Unknown;
        _agentLink.Text = link switch
        {
            AgentLinkState.Connected => L.T("Sunucuya bağlı"),
            AgentLinkState.Disconnected => L.T("Ajan çalışıyor ama sunucuya bağlanamıyor. Birkaç dakika sürerse uygulama onu kendiliğinden yeniden başlatır; beklemeden \"Ajanı yeniden başlat\"a basabilirsin."),
            _ => "",
        };
        _agentLink.Foreground = link == AgentLinkState.Disconnected ? CenterUi.ToneBrush(StatusTone.Warning) : CenterUi.Secondary;
        _agentLink.Visibility = link == AgentLinkState.Unknown ? Visibility.Collapsed : Visibility.Visible;
        var canRun = agent is not null && agent.State != AgentRunState.NotInstalled;
        _agentRestart.Content = agent?.Running == true ? L.T("Ajanı yeniden başlat") : L.T("Ajanı başlat");
        _agentRestart.Visibility = canRun ? Visibility.Visible : Visibility.Collapsed;
        _agentRestart.IsEnabled = !busy;
        if (link == AgentLinkState.Disconnected) _agentRestart.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        else _agentRestart.ClearValue(FrameworkElement.StyleProperty);
        _agentSwitch.IsEnabled = !busy && agent is not null && agent.State != AgentRunState.NotInstalled;
        _agentHelp.Text = agent switch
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
            _agentVersion.Text = L.T("Sürüm: ") + current + (update ? L.F(" · yeni sürüm: {0}", AppVersion.Of(Center.LatestAppBuild)) : Center.LatestAppBuild is not null ? L.T(" · güncel") + (Center.LastReleaseRead is { } read ? $" ({read:HH:mm})" : "") : "");
            _agentUpdate.Content = update ? L.T("Yeni sürüm var — Uygulamayı güncelle") : L.T("Güncellemeleri denetle");
            if (Packaging.IsPackaged)
            {
                _agentVersion.Text = L.T("Sürüm: ") + current + L.T(" · güncellemeler Microsoft Store'dan gelir");
                _agentUpdate.Content = L.T("Güncellemeleri denetle");
                update = false;
            }
        }
        else
        {
            _agentVersion.Text = Center.AgentVersion is { } v
                ? L.T("Kurulu sürüm: ") + v + (update ? L.F(" · yeni sürüm: {0}", AppVersion.Of(Center.LatestAgentBuild)) : Center.LatestAgentBuild is not null ? L.T(" · güncel") : "")
                : "";
            _agentUpdate.Content = agent is { State: AgentRunState.NotInstalled } ? L.T("Ajanı kur")
                : update ? L.T("Yeni sürüm var — Ajanı güncelle") : L.T("Ajanı güncelle");
        }
        // Accent (blue) button while an update is waiting, like Windows Update.
        _agentUpdate.Style = update || (!Center.Embedded && agent is { State: AgentRunState.NotInstalled })
            ? CenterUi.StyleOf("AccentButtonStyle")
            : null;
        _agentUpdate.IsEnabled = !busy && !Center.InstallerRunning;
        var log = Center.InstallerLog;
        _installer.Visibility = log.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        var text = string.Join("\n", log);
        if (_installerText.Text != text)
        {
            _installerText.Text = text;
            _installerScroll.UpdateLayout();
            _installerScroll.ChangeView(null, _installerScroll.ScrollableHeight, null, true);
        }
        _installerClose.Visibility = Center.InstallerRunning ? Visibility.Collapsed : Visibility.Visible;
        // A real bar while an update runs: the percent while it downloads and unpacks, moving while it waits.
        _installerProgress.Visibility = Center.InstallerRunning ? Visibility.Visible : Visibility.Collapsed;
        _installerProgress.IsIndeterminate = Center.InstallerRunning && Center.UpdatePercent is null;
        if (Center.UpdatePercent is { } percent) _installerProgress.Value = percent;
        if (Center.InstallerRunning) _agentProgress.IsActive = true;
        UpdateFoldersCard();
    }

    private async Task AgentToggledAsync()
    {
        if (_rendering) return;
        try
        {
            var on = _agentSwitch.IsOn;
            if (!on && !await CenterUi.ConfirmAsync(_agentSwitch.XamlRoot, L.T("Ajan kapatılsın mı?"),
                    Texts.AgentOffWarning + L.T(" Yeniden açana kadar oturum açılışında da başlamaz."), L.T("Ajanı kapat")))
            {
                Render();
                return;
            }
            await Center.SetAgentEnabledAsync(on);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task SignOutAsync()
    {
        try
        {
            if (await CenterUi.ConfirmAsync(Account.XamlRoot, L.T("Oturum kapatılsın mı?"),
                    L.T("Bu bilgisayar onay bildirimlerini almayı bırakır. Yeniden açmak için tarayıcıda onay gerekir."), L.T("Oturumu kapat")))
                await CenterUi.RunAsync(Center.SignOutAsync);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    // ---- the folders the AI may use on this computer (was CenterPanel.Folders.cs) ----

    /// <summary>Shown when this app's agent is paired; the list is read once.</summary>
    private void UpdateFoldersCard()
    {
        var can = Center.CanManageFolders;
        _foldersBox.Visibility = can ? Visibility.Visible : Visibility.Collapsed;
        if (!can) { _folders = null; return; }
        if (_folders is null && !_foldersBusy) _ = LoadFoldersAsync();
    }

    private async Task LoadFoldersAsync()
    {
        _foldersBusy = true;
        BuildFolders();
        var folders = await Center.AllowedFoldersAsync();
        _foldersBusy = false;
        _foldersError = folders is null ? Center.FoldersError : null;
        _folders = folders ?? [];
        BuildFolders();
    }

    private void BuildFolders()
    {
        var host = _foldersHost;
        host.Children.Clear();
        host.Children.Add(CenterUi.Strong(L.T("Yapay zekânın kullanabileceği klasörler")));
        host.Children.Add(CenterUi.Caption(L.T("Yapay zekâ bu bilgisayarda yalnız bu klasörlerdeki dosyaları okuyup değiştirebilir ve komutları bu klasörlerde çalıştırır. Değiştirince ajan yeniden başlar.")));
        if (_foldersError is { } error)
            host.Children.Add(new InfoBar { Message = error, Severity = InfoBarSeverity.Error, IsOpen = true, IsClosable = false });
        if (_folders is null)
        {
            host.Children.Add(new ProgressRing { IsActive = true, Width = 18, Height = 18, HorizontalAlignment = HorizontalAlignment.Left });
            return;
        }
        foreach (var folder in _folders)
        {
            var row = new Grid { ColumnSpacing = 8 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = folder.Path, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            var note = !folder.Exists ? L.T("Bu klasör artık yok; kaldırmazsan ajan başlayamaz.") : AllowedFolder.WarningText(folder.Warnings);
            if (note is not null)
                text.Children.Add(new TextBlock { Text = note, TextWrapping = TextWrapping.Wrap, Style = CenterUi.StyleOf("CaptionTextBlockStyle"), Foreground = CenterUi.Res("SystemFillColorCautionBrush") });
            row.Children.Add(text);
            var remove = new Button { Content = L.T("Kaldır"), VerticalAlignment = VerticalAlignment.Top, IsEnabled = !_foldersBusy && _folders.Count > 1 };
            ToolTipService.SetToolTip(remove, _folders.Count > 1 ? L.T("Yapay zekâ bu klasöre artık erişemez.") : L.T("En az bir klasör kalmalı."));
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(remove, L.T("Kaldır") + " · " + folder.Path);
            var path = folder.Path;
            remove.Click += async (_, _) => await RemoveFolderAsync(path);
            Grid.SetColumn(remove, 1);
            row.Children.Add(remove);
            host.Children.Add(row);
        }
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        var add = new Button { Content = L.T("Klasör ekle…"), IsEnabled = !_foldersBusy };
        add.Click += async (_, _) => await AddFolderAsync();
        buttons.Children.Add(add);
        var drives = WholeComputer();
        if (drives.Any(d => !_folders.Any(f => string.Equals(f.Path, d, StringComparison.OrdinalIgnoreCase))))
        {
            var all = new Button { Content = L.T("Tüm bilgisayara izin ver"), IsEnabled = !_foldersBusy };
            all.Click += async (_, _) => await AllowWholeComputerAsync(drives);
            buttons.Children.Add(all);
        }
        host.Children.Add(buttons);
    }

    /// <summary>Every local disk that is ready (C:\, D:\ …): "the whole computer".</summary>
    private static List<string> WholeComputer()
    {
        try
        {
            return DriveInfo.GetDrives()
                .Where(d => d.DriveType == DriveType.Fixed && d.IsReady)
                .Select(d => d.RootDirectory.FullName)
                .ToList();
        }
        catch (Exception) { return []; }
    }

    private async Task AllowWholeComputerAsync(IReadOnlyList<string> drives)
    {
        try
        {
            if (_folders is null || drives.Count == 0) return;
            if (!await CenterUi.ConfirmAsync(_foldersHost.XamlRoot, L.T("Tüm bilgisayara izin verilsin mi?"),
                    string.Join("  ", drives) + "\n\n" + L.T("Yapay zekâ bu disklerdeki tüm dosyaları okuyup değiştirebilir. WECOMMANDER'ın kendi ayarları ve anahtarları yine kapalı kalır; silme ve komut çalıştırma gibi işlemler yine onayına düşer."),
                    L.T("Tüm bilgisayara izin ver")))
                return;
            _foldersBusy = true;
            BuildFolders();
            try
            {
                var list = _folders.Select(f => f.Path)
                    .Concat(drives.Where(d => !_folders.Any(f => string.Equals(f.Path, d, StringComparison.OrdinalIgnoreCase))))
                    .ToList();
                await SaveFoldersAsync(list);
            }
            finally { _foldersBusy = false; BuildFolders(); }
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task AddFolderAsync()
    {
        try
        {
            var root = _foldersHost.XamlRoot;
            if (root is null) return;
            var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add("*");
            var hwnd = Microsoft.UI.Win32Interop.GetWindowFromWindowId(root.ContentIslandEnvironment.AppWindowId);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, hwnd);
            var picked = await picker.PickSingleFolderAsync();
            if (picked is null || _folders is null) return;
            var list = _folders.Select(f => f.Path).Append(picked.Path).ToList();
            _foldersBusy = true;
            BuildFolders();
            try
            {
                // The agent says what the new folder means before anything is saved.
                var check = await Center.CheckAllowedFoldersAsync(list);
                if (check is null) { _foldersError = Center.FoldersError; return; }
                var added = check.FirstOrDefault(f => !_folders.Any(o => string.Equals(o.Path, f.Path, StringComparison.OrdinalIgnoreCase)));
                if (added is null) { _foldersError = L.T("Bu klasör zaten listede."); return; }
                if (AllowedFolder.WarningText(added.Warnings) is { } warning
                    && !await CenterUi.ConfirmAsync(root, L.T("Bu klasöre izin verilsin mi?"), added.Path + "\n\n" + warning + L.T(" Silme ve komut çalıştırma gibi işlemler yine onayına düşer."), L.T("İzin ver")))
                    return;
                await SaveFoldersAsync(check.Select(f => f.Path).ToList());
            }
            finally { _foldersBusy = false; BuildFolders(); }
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task RemoveFolderAsync(string path)
    {
        try
        {
            if (_folders is null || _folders.Count <= 1) return;
            if (!await CenterUi.ConfirmAsync(_foldersHost.XamlRoot, L.T("Klasör kaldırılsın mı?"), path + "\n\n" + L.T("Yapay zekâ bu klasöre artık erişemez. Klasörün kendisi ve içindekiler silinmez."), L.T("Kaldır")))
                return;
            _foldersBusy = true;
            BuildFolders();
            try { await SaveFoldersAsync(_folders.Where(f => f.Path != path).Select(f => f.Path).ToList()); }
            finally { _foldersBusy = false; BuildFolders(); }
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task SaveFoldersAsync(IReadOnlyList<string> paths)
    {
        var saved = await Center.SetAllowedFoldersAsync(paths);
        _foldersError = saved is null ? Center.FoldersError : null;
        if (saved is not null) _folders = saved;
    }

    // ---- the account's devices (was the panel's device list) ----

    private void RenderDevices()
    {
        _devices.Children.Clear();
        if (Center.Devices.Count == 0)
        {
            _devices.Children.Add(new TextBlock { Text = L.T("Henüz cihaz yok."), Foreground = CenterUi.Secondary });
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
                Fill = d.Online ? CenterUi.Res("SystemFillColorSuccessBrush")
                    : DevicePresence.IsBooted(d) ? CenterUi.Res("SystemFillColorCautionBrush")
                    : CenterUi.Res("ControlStrongFillColorDisabledBrush"),
            });
            var text = new StackPanel();
            text.Children.Add(new TextBlock { Text = d.Name, FontWeight = FontWeights.SemiBold });
            text.Children.Add(CenterUi.Caption(string.Join(" · ", new[] { platform, d.Online ? L.T("çevrimiçi") : DevicePresence.IsBooted(d) ? DevicePresence.Label : L.T("çevrimdışı"), trust }.Where(s => s.Length > 0))));
            // On, no one signed in (docs/DEVICE_PRESENCE.md): its boot time and health, and why nothing can be done yet.
            if (DevicePresence.IsBooted(d))
            {
                var summary = DevicePresence.Summary(d.Presence, DateTimeOffset.UtcNow);
                if (summary.Length > 0) text.Children.Add(CenterUi.Caption(summary));
                var banner = CenterUi.Caption(DevicePresence.Banner);
                banner.MaxWidth = 360;
                banner.Foreground = CenterUi.Res("SystemFillColorCautionBrush");
                text.Children.Add(banner);
            }
            // The agent's version; the one button next to it ("Güncelleme var" / "Güncel") is İzleme's too.
            var version = FleetUpdateUi.VersionLine(d.AgentVersion, d);
            if (version.Length > 0) text.Children.Add(CenterUi.Caption(version));
            // An old record of a re-enrolled machine, or an update that waits for a long-offline device
            // (docs/DEVICE_IDENTITY.md): one line, no bar and no update button.
            var shown = DeviceIdentity.Show(d, DateTimeOffset.UtcNow);
            if (shown.Kind == DeviceIdentity.Kind.Superseded)
            {
                var old = d;
                text.Children.Add(DeviceIdentityUi.Superseded(
                    FleetMonitor.CanUpdate(Center.Me?.Role) ? () => RemoveOldRecordAsync(old) : null));
            }
            else if (shown.Kind == DeviceIdentity.Kind.OfflineWaiting)
                text.Children.Add(DeviceIdentityUi.OfflineWaiting());
            // A running or just finished update: its bar and status line (refreshed with each sync, every 3 s while it runs).
            else if (shown.Progress is not null)
            {
                var progress = UpdateProgressView.For(shown.Progress);
                progress.Root.MinWidth = 200;
                progress.Root.MaxWidth = 240;
                progress.Root.Margin = new Thickness(0, 4, 0, 0);
                text.Children.Add(progress.Root);
            }
            // P6b: a corrupt operation journal blocks new high-risk actions until a person resets it.
            if (OperationJournal.IsCorrupt(d.OperationJournal))
            {
                var corrupt = d;
                text.Children.Add(JournalResetUi.Warning(() => ResetJournalAsync(corrupt)));
            }
            row.Children.Add(text);
            // AI permissions (trust, run as root, safety net, allowed commands) in the app's own window; widening asks for the password.
            var device = d;
            if (shown.Kind == DeviceIdentity.Kind.Normal && FleetUpdateUi.Button(device) is var button && button != UpdateButton.Hidden)
                row.Children.Add(FleetUpdateUi.MakeButton(button, () => UpdateDeviceAsync(device)));
            void Link(string label, Action open)
            {
                var link = new HyperlinkButton { Content = label, VerticalAlignment = VerticalAlignment.Center, Padding = new Thickness(6, 2, 6, 2) };
                link.Click += (_, _) =>
                {
                    try { open(); }
                    catch (Exception e) { App.LogCrash(e); }
                };
                row.Children.Add(link);
            }
            Link(L.T("Yapay zekâ yetkileri"), () => AiPermissionsWindow.OpenForDevice(device.Id, device.Name));
            // Süreçler, Konteynerler, Servisler, Terminal and Dosyalar: the device in the app's own windows (online devices only).
            if (device.Online)
            {
                Link(L.T("Süreçler"), () => DeviceProcessesWindow.OpenFor(device.Id, device.Name));
                Link(L.T("Konteynerler"), () => DeviceContainersWindow.OpenFor(device.Id, device.Name));
                // Test ortamları: Linux, Windows and macOS devices and devices whose agent reports the sandbox service (as the web panel).
                if (DeviceSandboxes.ShowsFor(device.Platform, device.Capabilities))
                    Link(DeviceSandboxes.MenuText, () => DeviceSandboxesWindow.OpenFor(device.Id, device.Name, device.Platform));
                Link(L.T("Servisler"), () => DeviceServicesWindow.OpenFor(device.Id, device.Name, device.Platform));
                Link(L.T("Terminal"), () => DeviceTerminalWindow.OpenFor(device.Id, device.Name));
                Link(L.T("Dosyalar"), () => DeviceFilesWindow.OpenFor(device.Id, device.Name));
            }
            _devices.Children.Add(new Border
            {
                Background = CenterUi.Res("SubtleFillColorSecondaryBrush"),
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(12, 10, 12, 10),
                Child = new ScrollViewer
                {
                    Content = row,
                    HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                    VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
                    HorizontalScrollMode = ScrollMode.Auto,
                    VerticalScrollMode = ScrollMode.Disabled,
                },
            });
        }
    }

    private Task<ContentDialogResult> ShowDialog(ContentDialog dialog) => CenterUi.ShowAsync(dialog);

    private async Task MessageAsync(string title, string text)
    {
        if (_devices.XamlRoot is not { } root) return;
        await ShowDialog(new ContentDialog
        {
            XamlRoot = root,
            Title = title,
            Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap },
            CloseButtonText = L.T("Kapat"),
        });
    }

    /// <summary>"Eski kaydı kaldır": confirm, revoke the old record, and say what happened (success as a notification, an error in a dialog).</summary>
    private async Task RemoveOldRecordAsync(Device device)
    {
        try
        {
            if (_devices.XamlRoot is not { } root) return;
            if (await DeviceIdentityUi.ConfirmAndRemoveAsync(root, ShowDialog, device.Id, device.Name) is not { } r) return;
            if (r.Ok) Center.Toast(r.Text);
            else await MessageAsync(DeviceIdentity.RemoveButton, r.Text);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>"Günlüğü sıfırla": confirm, reset, and say what happened (success as a notification, an error in a dialog).</summary>
    private async Task ResetJournalAsync(Device device)
    {
        try
        {
            if (_devices.XamlRoot is not { } root) return;
            if (await JournalResetUi.ConfirmAndResetAsync(root, ShowDialog, device.Id, device.Name) is not { } r) return;
            if (r.Ok) Center.Toast(r.Text);
            else await MessageAsync(OperationJournal.ButtonText, r.Text);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>"Güncelleme var" on a device: confirm, request, and say what happened (success as a notification, an error in a dialog).</summary>
    private async Task UpdateDeviceAsync(Device device)
    {
        try
        {
            if (_devices.XamlRoot is not { } root) return;
            var result = await FleetUpdateUi.ConfirmAndRequestAsync(root, ShowDialog, device.Id, device.Name);
            if (result is not { } r) return;
            if (r.Severity is InfoBarSeverity.Success or InfoBarSeverity.Informational) Center.Toast(r.Text);
            // Warning: the sudo command was just shown. An error gets its own dialog.
            else if (r.Severity == InfoBarSeverity.Error) await MessageAsync(L.T("Güncelleme başlatılamadı"), r.Text);
            Center.RequestSync();
        }
        catch (Exception e)
        {
            // Never silent: whatever went wrong is said.
            App.LogCrash(e);
            Center.Toast(FleetText.UpdateFailure(e));
        }
    }
}
