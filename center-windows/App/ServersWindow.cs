using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.Web.WebView2.Core;
using Wecommander.Center.Core;
using Windows.Storage.Pickers;

namespace Wecommander.Center;

/// <summary>
/// The main window of the WECOMMANDER app (Termius-class): a left menu with
/// Sunucular (host cards in groups, search, quick connect), Terminaller
/// (tabs with xterm.js in WebView2, SFTP files, tunnels), Parçacıklar (saved
/// commands), Tüneller, Bilinen sunucular and Geçmiş; Onaylar and this
/// computer's agent open the Management Center panel. SSH itself runs in
/// wecommander-core (Rust).
/// </summary>
public sealed partial class ServersWindow : Window
{
    private readonly ServersController _c;
    private readonly NavigationView _nav = new();
    private readonly TabView _tabs = new();
    private readonly Grid _filesPane = new() { Width = 340, Visibility = Visibility.Collapsed };
    private readonly ListView _fileList = new() { SelectionMode = ListViewSelectionMode.Single };
    private readonly TextBlock _filesPath = new() { VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly StackPanel _transfers = new() { Spacing = 4, Margin = new Thickness(8) };
    private readonly InfoBar _info = new() { IsClosable = true };
    private readonly AppBarToggleButton _filesButton = new() { Label = L.T("Dosyalar"), Icon = Icons.Make(IconName.Folder) };
    private readonly AppBarButton _serverButton = new() { Label = L.T("Sunucu yönetimi"), Icon = Icons.Make(IconName.Activity) };
    private readonly Dictionary<string, ServerWindow> _serverWindows = [];
    private readonly Border _messageHost = new()
    {
        Visibility = Visibility.Collapsed,
        HorizontalAlignment = HorizontalAlignment.Left,
        VerticalAlignment = VerticalAlignment.Bottom,
        Margin = new Thickness(16),
        Padding = new Thickness(16),
        CornerRadius = new CornerRadius(12),
        BorderThickness = new Thickness(1),
        Background = (Brush)Application.Current.Resources["AcrylicInAppFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["SurfaceStrokeColorDefaultBrush"],
        Shadow = new ThemeShadow(),
        Translation = new System.Numerics.Vector3(0, 0, 32),
    };
    private readonly AppBarButton _tunnelsButton = new() { Label = L.T("Tüneller"), Icon = Icons.Make(IconName.Tunnel) };
    private readonly AppBarButton _snippetButton = new() { Label = L.T("Parçacık"), Icon = Icons.Make(IconName.Snippet) };
    private readonly AppBarButton _splitButton = new() { Label = L.T("Böl"), Icon = Icons.Make(IconName.Split) };
    private readonly AppBarToggleButton _broadcastButton = new() { Label = L.T("Tümüne yaz"), Icon = Icons.Make(IconName.Broadcast) };
    private readonly AppBarButton _shareButton = new() { Label = L.T("Ekiple paylaş"), Icon = Icons.Make(IconName.Share) };
    private readonly StackPanel _empty = new() { Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
    private readonly Grid _terminals = new();
    // The Sunucular page is built on every visit, like the other pages, with
    // its own search box and host list (nothing moves between parents).
    private AutoSuggestBox _search = NewSearchBox();
    private StackPanel _hostGroups = new() { Spacing = 18 };
    /// <summary>The agent devices last drawn in the Servers list (redrawn only when they change).</summary>
    private string _agentSignature = "";
    private Grid? _hostsPage;

    private static AutoSuggestBox NewSearchBox() =>
        new() { PlaceholderText = L.T("Ara ya da kullanıcı@adres"), QueryIcon = Icons.Make(IconName.Search, size: 12), MinWidth = 220 };
    private readonly NavigationViewItem _hostsItem = new() { Content = L.T("Sunucular"), Tag = "hosts", Icon = Icons.Make(IconName.Server) };
    private readonly NavigationViewItem _terminalsItem = new() { Content = L.T("Terminaller"), Tag = "terminals", Icon = Icons.Make(IconName.Terminal) };
    private readonly InfoBadge _terminalsBadge = new() { Visibility = Visibility.Collapsed };
    private RemoteListing? _listing;
    private List<Snippet> _snippets = [];

    public ServersWindow(ServersController controller)
    {
        _c = controller;
        Title = "WECOMMANDER";
        // See-through like the Windows Start menu: the desktop shows, blurred, behind both halves.
        SystemBackdrop = new DesktopAcrylicBackdrop();
        ExtendsContentIntoTitleBar = true;
        SizeToScreen();
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico"));

        _nav.PaneDisplayMode = NavigationViewPaneDisplayMode.Left;
        _nav.IsBackButtonVisible = NavigationViewBackButtonVisible.Collapsed;
        _nav.IsSettingsVisible = false;
        _nav.PaneTitle = ""; // the title bar already says WECOMMANDER
        _nav.OpenPaneLength = 240;
        _terminalsItem.InfoBadge = _terminalsBadge;
        _nav.MenuItems.Add(_hostsItem);
        _nav.MenuItems.Add(_terminalsItem);
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("İzleme"), Tag = "monitor", Icon = Icons.Make(IconName.Activity) });
        InitAlerts();
        _nav.MenuItems.Add(_alertsItem);
        _nav.MenuItems.Add(_endpointsItem);
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Anahtarlar"), Tag = "keys", Icon = Icons.Make(IconName.Key) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Kimlikler"), Tag = "identities", Icon = Icons.Make(IconName.Identity) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Parçacıklar"), Tag = "snippets", Icon = Icons.Make(IconName.Snippet) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Tüneller"), Tag = "tunnels", Icon = Icons.Make(IconName.Tunnel) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Bilinen sunucular"), Tag = "known", Icon = Icons.Make(IconName.KnownHosts) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Geçmiş"), Tag = "history", Icon = Icons.Make(IconName.History) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = L.T("Zamanlanmış görevler"), Tag = "scheduled", Icon = Icons.Make(IconName.Calendar) });
        _nav.MenuItems.Add(new NavigationViewItem { Content = AiAccessText.PageTitle, Tag = "ai", Icon = Icons.Make(IconName.Ai) });
        // Approvals, autonomous mode and this computer are the panel on the
        // right; settings, the account and quitting are in the bottom bar.
        _nav.ItemInvoked += (_, e) => OnNavInvoked(e.InvokedItemContainer?.Tag);
        // The selected page's icon is Bold; the settings button's while settings are shown.
        Icons.FollowSelection(_nav);
        _nav.SelectionChanged += (_, e) => { if (e.SelectedItem is not null) Icons.SetActive(_settingsIcon, false); };
        Icons.FollowChecked(_filesButton);
        Icons.FollowChecked(_broadcastButton);

        _tabs.IsAddTabButtonVisible = true;
        _tabs.AddTabButtonClick += (_, _) =>
        {
            Navigate("hosts");
            DispatcherQueue.TryEnqueue(() => Show(L.T("Yeni terminal için bir sunucuya tıkla (ya da arama kutusuna kullanıcı@adres yazıp Enter'a bas)."), InfoBarSeverity.Informational));
        };
        _tabs.TabWidthMode = TabViewWidthMode.SizeToContent;
        // The tab view sized itself to its tab strip (40 px), so the terminal
        // under it got no height at all: a blank tab. It fills the page.
        _tabs.VerticalAlignment = VerticalAlignment.Stretch;
        _tabs.HorizontalAlignment = HorizontalAlignment.Stretch;
        _tabs.TabCloseRequested += (_, e) => { if (e.Tab.Tag is TabPage page) ClosePage(page); };
        _tabs.SelectionChanged += (_, _) => { SyncTabIcons(); SyncCommands(); if (_filesPane.Visibility == Visibility.Visible) _ = LoadFiles(null); };

        _filesButton.Click += (_, _) =>
        {
            _filesPane.Visibility = _filesButton.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
            if (_filesButton.IsChecked == true) _ = LoadFiles(null);
        };
        _tunnelsButton.Click += async (_, _) => await ShowTunnels();
        _serverButton.Click += (_, _) => OpenServerWindow();
        ToolTipService.SetToolTip(_serverButton, L.T("Bu sunucunun disk, bellek, süreç ve temizlik ekranı"));
        _snippetButton.Click += async (_, _) => await PickSnippet();
        var closeButton = new AppBarButton { Label = L.T("Terminali kapat"), Icon = Icons.Make(IconName.Close) };
        closeButton.Click += (_, _) => { if (Current is { } t) CloseTab(t); };
        _splitButton.Flyout = SplitMenu();
        ToolTipService.SetToolTip(_splitButton, L.T("Bu sekmeye yan yana ya da alt alta ikinci bir terminal ekle"));
        _broadcastButton.Click += (_, _) => { if (CurrentPage is { } page) page.Broadcast = _broadcastButton.IsChecked == true; };
        ToolTipService.SetToolTip(_broadcastButton, L.T("Yazdığın her şey bu sekmedeki tüm terminallere gider"));
        var bar = new CommandBar { DefaultLabelPosition = CommandBarDefaultLabelPosition.Right, IsOpen = false };
        _shareButton.Flyout = ShareMenu();
        ToolTipService.SetToolTip(_shareButton, L.T("Bu terminali ekipten birine canlı göster (uçtan uca şifreli)"));
        bar.PrimaryCommands.Add(_serverButton);
        bar.PrimaryCommands.Add(_shareButton);
        bar.PrimaryCommands.Add(_splitButton);
        bar.PrimaryCommands.Add(_broadcastButton);
        bar.PrimaryCommands.Add(_snippetButton);
        bar.PrimaryCommands.Add(_tunnelsButton);
        bar.PrimaryCommands.Add(_filesButton);
        bar.PrimaryCommands.Add(closeButton);

        _empty.Children.Add(Icons.Make(IconName.Terminal, size: 40, foreground: Secondary));
        _empty.Children.Add(new TextBlock { Text = L.T("Açık terminal yok"), Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], HorizontalAlignment = HorizontalAlignment.Center });
        _empty.Children.Add(new TextBlock { Text = L.T("Sunucular'dan birine tıkla; terminal burada, sekme olarak açılır."), Foreground = Secondary });

        BuildFilesPane();

        _terminals.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _terminals.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _terminals.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        _terminals.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        Grid.SetColumnSpan(bar, 2);
        _terminals.Children.Add(bar);
        Grid.SetRow(_tabs, 1);
        _terminals.Children.Add(_tabs);
        Grid.SetRow(_empty, 1);
        _terminals.Children.Add(_empty);
        Grid.SetRow(_filesPane, 1); Grid.SetColumn(_filesPane, 1);
        _terminals.Children.Add(_filesPane);


        Action onChanged = () => DispatcherQueue.TryEnqueue(() => { RenderHosts(); });
        Action<string> onNotice = text => DispatcherQueue.TryEnqueue(() => Show(text, InfoBarSeverity.Warning));
        Action<McpActivity> onActivity = _ => DispatcherQueue.TryEnqueue(RenderAiActivity);
        _c.Changed += onChanged;
        _c.Notice += onNotice;
        _c.McpActivityAdded += onActivity;
        Closed += (_, e) =>
        {
            // Closing only hides it; a language change closes it for real and builds a new one.
            if (!_closingForLanguage) { e.Handled = true; AppWindow.Hide(); return; }
            _c.Changed -= onChanged;
            _c.Notice -= onNotice;
            _c.McpActivityAdded -= onActivity;
        };
        // The window shows the navigation (menu + current section).
        // Pages never move between parents (WinUI may still hold an element in
        // its old parent: blank page or "already the child of another
        // element"). The page host stays the navigation content; the message
        // bar sits on top of every page.
        _info.Margin = new Thickness(28, 12, 28, 0);
        _pageHost.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _pageHost.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _pageHost.Children.Add(_info);
        _nav.Content = _pageHost;
        // Marketing messages and surveys sit bottom left, over the pages.
        var app = new Grid();
        app.Children.Add(_nav);
        app.Children.Add(_messageHost);
        _coach = new Coach(app);
        Content = BuildShell(app);
        SetTitleBar(_titleBar);
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, async () =>
        {
            await Task.Delay(TimeSpan.FromSeconds(6));
            await MessageCard.ShowNextAsync(_messageHost);
        });
        RenderHosts();
        Navigate("hosts");
        SyncCommands();
        // CI only: a terminal tab without a server, to check that it is laid out.
        if (Environment.GetEnvironmentVariable("WECOMMANDER_DEBUG_TAB") == "1")
            DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () =>
                AddTab(new CoreHost("debug", "Debug", "debug", "key", false, null, null, null), "debug-session"));
    }

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];

    // ---- shell: the app on the left, the Management Center panel on the right ----

    /// <summary>The tray panel opens as its own window next to this one (like the two halves of the Start menu); this button hides or shows it.</summary>
    private bool _panelWanted = true;
    private readonly PersonPicture _avatar = new() { Width = 32, Height = 32 };
    private readonly TextBlock _accountName = new() { TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock _accountDetail = new() { TextTrimming = TextTrimming.CharacterEllipsis, FontSize = 12 };
    private readonly MenuFlyoutItem _signOutItem = new() { Text = L.T("Oturumu kapat"), Icon = Icons.Make(IconName.SignOut) };
    private readonly Button _panelButton = new();
    private IconElement? _settingsIcon;
    private readonly Button _updateButton = new()
    {
        Visibility = Visibility.Collapsed,
        Margin = new Thickness(0, 0, 8, 0),
        VerticalAlignment = VerticalAlignment.Center,
        Style = (Style)Application.Current.Resources["AccentButtonStyle"],
    };

    private static Brush Res(string key) => (Brush)Application.Current.Resources[key];


    private static Button BarButton(IconName icon, string tip)
    {
        var button = new Button
        {
            Content = Icons.Make(icon),
            Width = 40, Height = 40, Padding = new Thickness(0),
            Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent),
            BorderThickness = new Thickness(0),
        };
        ToolTipService.SetToolTip(button, tip);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, tip);
        return button;
    }

    private UIElement BuildShell(UIElement app)
    {
        // The navigation sits on the card itself (no panes of its own colour).
        foreach (var key in new[] { "NavigationViewExpandedPaneBackground", "NavigationViewDefaultPaneBackground", "NavigationViewTopPaneBackground",
                     "NavigationViewContentBackground", "NavigationViewContentGridBorderBrush", "NavigationViewMinimalPaneBackground" })
            _nav.Resources[key] = new SolidColorBrush(Microsoft.UI.Colors.Transparent);

        // Title bar: the drag area; the window buttons stay where Windows draws them.
        var title = new Grid { Height = 40, Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent) };
        var titleRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Margin = new Thickness(16, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        titleRow.Children.Add(new Image { Width = 16, Height = 16, Source = new Microsoft.UI.Xaml.Media.Imaging.BitmapImage(new Uri(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.png"))) });
        titleRow.Children.Add(new TextBlock { Text = "WECOMMANDER", Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"] });
        title.Children.Add(titleRow);
        _titleBar = title;

        // Bottom bar, like the Start menu's: who is signed in on the left; the panel, settings and power on the right.
        var bar = new Grid { Padding = new Thickness(16, 8, 8, 8), ColumnSpacing = 12, BorderThickness = new Thickness(0, 1, 0, 0),
            BorderBrush = Res("CardStrokeColorDefaultBrush"), Background = Res("LayerOnAcrylicFillColorDefaultBrush") };
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var who = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        _accountDetail.Foreground = Secondary;
        who.Children.Add(_accountName);
        who.Children.Add(_accountDetail);
        var account = new Button
        {
            Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent), BorderThickness = new Thickness(0),
            Padding = new Thickness(8, 4, 12, 4), HorizontalAlignment = HorizontalAlignment.Left, MaxWidth = 420,
        };
        var accountRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        accountRow.Children.Add(_avatar);
        accountRow.Children.Add(who);
        account.Content = accountRow;
        ToolTipService.SetToolTip(account, L.T("Hesap"));
        var accountMenu = new MenuFlyout();
        var web = new MenuFlyoutItem { Text = L.T("Hesabı tarayıcıda aç"), Icon = Icons.Make(IconName.Globe) };
        web.Click += (_, _) => App.Current.OpenDashboard();
        _signOutItem.Click += async (_, _) => await SignOutAsync();
        accountMenu.Items.Add(web);
        accountMenu.Items.Add(_signOutItem);
        account.Flyout = accountMenu;
        Grid.SetColumnSpan(account, 2);
        bar.Children.Add(account);

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
        // A new version: an accent button in the bar, so it is seen without opening a tab.
        _updateButton.Click += (_, _) => App.Current.UpdateAgent();
        actions.Children.Add(_updateButton);
        _panelButton.Content = Icons.Make(IconName.SidePanel, active: _panelWanted);
        _panelButton.Width = 40; _panelButton.Height = 40; _panelButton.Padding = new Thickness(0);
        _panelButton.Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        _panelButton.BorderThickness = new Thickness(0);
        _panelButton.Click += (_, _) =>
        {
            _panelWanted = !_panelWanted;
            // Maximized there is no room beside it: back to the normal size, then the panel.
            if (_panelWanted && AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Maximized } p) p.Restore();
            SyncPanel();
        };
        var settings = BarButton(IconName.Settings, L.T("Ayarlar"));
        _settingsIcon = settings.Content as IconElement;
        settings.Click += (_, _) => { _nav.SelectedItem = null; ShowSettings(); };
        var power = BarButton(IconName.Power, L.T("Kapat"));
        var powerMenu = new MenuFlyout { Placement = FlyoutPlacementMode.TopEdgeAlignedRight };
        var hide = new MenuFlyoutItem { Text = L.T("Pencereyi kapat (tepside çalışmaya devam eder)"), Icon = Icons.Make(IconName.Minimize) };
        hide.Click += (_, _) => AppWindow.Hide();
        var quit = new MenuFlyoutItem { Text = L.T("WECOMMANDER'dan çık"), Icon = Icons.Make(IconName.Power) };
        quit.Click += (_, _) => App.Current.QuitApp();
        powerMenu.Items.Add(hide);
        powerMenu.Items.Add(quit);
        power.Flyout = powerMenu;
        var monitor = BarButton(IconName.Activity, L.T("Sunucularım (görev çubuğu izleyicisi)"));
        monitor.Click += (_, _) => App.Current.ToggleMonitorPanel();
        actions.Children.Add(monitor);
        actions.Children.Add(_panelButton);
        actions.Children.Add(settings);
        actions.Children.Add(power);
        Grid.SetColumn(actions, 2);
        bar.Children.Add(actions);

        var left = new Grid();
        left.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        left.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        left.Children.Add(app);
        Grid.SetRow(bar, 1);
        left.Children.Add(bar);
        // The app fills the window itself (no card inside it: that looked like
        // an app inside an app).
        var root = new Grid();
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.Children.Add(title);
        Grid.SetRow(left, 1);
        root.Children.Add(left);

        App.Current.Changed += RenderAccount;
        RenderAccount();
        // The panel syncs the account's agent devices every few seconds; the
        // Servers list redraws only when what it shows of them changed.
        App.Current.Changed += () =>
        {
            try
            {
                if (_hostsPage is not null && ReferenceEquals(_transientPage, _hostsPage) && _hostsPage.Visibility == Visibility.Visible
                    && AgentDevices.Signature(App.Current.Devices) != _agentSignature) RenderHosts();
            }
            catch (Exception e) { App.LogCrash(e); }
        };
        // The panel window follows this one: moved, resized, minimized, hidden.
        // Guarded: an exception that leaves a Microsoft.UI.Windowing callback ends the
        // process (fail-fast in Microsoft.UI.Windowing.dll), e.g. while this window or
        // the panel window is being closed.
        AppWindow.Changed += (_, e) =>
        {
            try
            {
                if (e.DidPositionChange || e.DidSizeChange || e.DidPresenterChange || e.DidVisibilityChange) SyncPanel();
            }
            catch (Exception ex) { App.LogCrash(ex); }
        };
        return root;
    }

    /// <summary>First size: room for this window and the panel window beside it, the pair centred on the screen.</summary>
    private void SizeToScreen()
    {
        try
        {
            var area = Microsoft.UI.Windowing.DisplayArea.GetFromWindowId(AppWindow.Id, Microsoft.UI.Windowing.DisplayAreaFallback.Primary).WorkArea;
            var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
            var scale = GetDpiForWindow(hwnd) / 96.0;
            var side = (int)Math.Round((MainWindow.DockedWidth + MainWindow.DockGap) * scale);
            var width = Math.Min((int)Math.Round(1240 * scale), area.Width - side - (int)Math.Round(48 * scale));
            // A small screen: the app gets the room (its pages need about 960 px); the panel opens from the bar button.
            if (width < (int)Math.Round(960 * scale) && Environment.GetEnvironmentVariable("WECOMMANDER_DEBUG_DOCK") != "1")
            {
                width = area.Width - (int)Math.Round(48 * scale);
                side = 0;
                _panelWanted = false;
                _narrow = true;
            }
            var height = Math.Min((int)Math.Round(860 * scale), area.Height - (int)Math.Round(48 * scale));
            var x = area.X + (area.Width - width - side) / 2;
            AppWindow.MoveAndResize(new Windows.Graphics.RectInt32(Math.Max(area.X, x), area.Y + (area.Height - height) / 2, width, height));
        }
        catch (Exception) { AppWindow.Resize(new Windows.Graphics.SizeInt32(1240, 800)); }
    }

    /// <summary>Shows the panel window beside this one, or hides it (this one minimized, maximized, hidden, or the owner turned it off).</summary>
    private void SyncPanel()
    {
        if (App.Current.PanelWindow is not { } panel) return;
        var state = (AppWindow.Presenter as Microsoft.UI.Windowing.OverlappedPresenter)?.State;
        var show = _panelWanted && AppWindow.IsVisible
            && state is not Microsoft.UI.Windowing.OverlappedPresenterState.Minimized
            && state is not Microsoft.UI.Windowing.OverlappedPresenterState.Maximized;
        App.DebugLayout($"sync: wanted={_panelWanted} mainVisible={AppWindow.IsVisible} state={state} -> show={show}");
        if (show) panel.ShowDocked(this);
        else panel.HideDocked();
        var tip = _panelWanted ? L.T("Onay panelini gizle") : L.T("Onay panelini göster");
        ToolTipService.SetToolTip(_panelButton, tip);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_panelButton, tip);
        Icons.SetActive(_panelButton.Content as IconElement, _panelWanted);
    }

    private bool _narrow;

    public void ShowPanelBeside()
    {
        _panelWanted = true;
        RenderAccount();
        SyncPanel();
    }

    /// <summary>The panel window's own close button: it stays closed until the button in the bar opens it.</summary>
    public void PanelDismissed()
    {
        _panelWanted = false;
        RenderAccount();
        SyncPanel();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);
    private UIElement? _titleBar;

    private void RenderAccount()
    {
        var center = App.Current;
        if (center.Phase == Phase.SignedIn && center.Me is { } me)
        {
            var name = string.IsNullOrWhiteSpace(me.Email) ? me.Name : me.Email!;
            _accountName.Text = name;
            _accountDetail.Text = me.OrganizationName ?? L.T("Oturum açık");
            _avatar.DisplayName = name;
            _signOutItem.Visibility = Visibility.Visible;
        }
        else
        {
            _accountName.Text = center.Phase == Phase.Linking ? L.T("Tarayıcıda onay bekleniyor") : L.T("Oturum açılmadı");
            _accountDetail.Text = L.T("Yandaki panelden oturum aç");
            _avatar.DisplayName = "";
            _signOutItem.Visibility = Visibility.Collapsed;
        }
        _updateButton.Visibility = center.ShowUpdateOffer && !center.InstallerRunning ? Visibility.Visible : Visibility.Collapsed;
        _updateButton.Content = L.F("Yeni sürüm: {0} · Güncelle", AppVersion.Of(center.LatestAppBuild));
        var pending = center.Phase == Phase.SignedIn ? center.Pending.Count : 0;
        _panelButton.Content = pending > 0 && !_panelWanted
            ? new InfoBadge { Value = pending }
            : Icons.Make(IconName.SidePanel, active: _panelWanted);
    }

    private async Task SignOutAsync()
    {
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.T("Oturum kapatılsın mı?"),
            Content = new TextBlock { Text = L.T("Bu bilgisayar onay bildirimlerini almayı bırakır. Yeniden açmak için tarayıcıda onay gerekir."), TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = L.T("Oturumu kapat"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        try { await App.Current.SignOutAsync(); }
        catch (Exception e) { Show(e.Message, InfoBarSeverity.Error); }
    }

    /// <summary>A new approval request while this window is open: the panel on the right, on its Approvals tab.</summary>
    public bool ShowApprovals()
    {
        if (!AppWindow.IsVisible) return false;
        _panelWanted = true;
        if (AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized or Microsoft.UI.Windowing.OverlappedPresenterState.Maximized } presenter)
            presenter.Restore();
        Activate();
        SyncPanel();
        App.Current.PanelWindow?.SelectApprovals();
        return true;
    }

    private TabPage? CurrentPage => (_tabs.SelectedItem as TabViewItem)?.Tag as TabPage;
    private TerminalTab? Current => CurrentPage?.Focused ?? CurrentPage?.Panes.FirstOrDefault();

    public void ShowWindow()
    {
        App.Current.CheckForUpdateSoon();
        // Opening the app always brings the panel back beside it (unless the screen is too small for both).
        if (!_narrow) _panelWanted = true;
        AppWindow.Show();
        Activate();
        SyncPanel();
        TutorialSoon();
    }

    private void Show(string text, InfoBarSeverity severity)
    {
        _info.ActionButton = null;
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
    }

    /// <summary>
    /// From the Dock's quick panel: the terminals page; with <paramref name="files"/>
    /// the files of the selected terminal open beside it (none: a hint to connect first).
    /// </summary>
    public void ShowTerminals(bool files)
    {
        Navigate("terminals");
        if (!files) return;
        if (Current is { Closed: false, Guest: null })
        {
            _filesButton.IsChecked = true;
            _filesPane.Visibility = Visibility.Visible;
            _ = LoadFiles(null);
        }
        else Show(L.T("Dosya yöneticisi açık bir terminalin bağlantısını kullanır: önce bir sunucuya bağlan."), InfoBarSeverity.Informational);
    }

    /// <summary>"Yapay zekâya root izni ver" on saved host <paramref name="hostId"/> (from the AI permissions window).</summary>
    public void StartRootSetup(string hostId)
    {
        if (_c.Hosts.FirstOrDefault(h => h.Id == hostId) is { } host) _ = RunRootSetup(host, allow: true);
    }

    /// <summary>Opens a terminal to saved host <paramref name="hostId"/> (from the taskbar panel).</summary>
    public void ConnectHost(string hostId)
    {
        if (_c.Hosts.FirstOrDefault(h => h.Id == hostId) is { } host) _ = OpenHost(host);
    }

    /// <summary>Server management for the current terminal (one window per terminal).</summary>
    private void OpenServerWindow()
    {
        App.DebugLayout($"server management: current={(Current is { } c ? c.Host.Label + " closed=" + c.Closed + " guest=" + (c.Guest is not null) : "none")}");
        if (Current is not { Closed: false, Guest: null } t)
        {
            Show(Current is null ? L.T("Önce bir sunucuya bağlan: sunucu yönetimi açık bir terminalin bağlantısını kullanır.")
                : Current.Closed ? L.T("Bu terminalin bağlantısı kapalı; sunucuya yeniden bağlan.") : L.T("Ortak bir terminalde sunucu yönetimi açılmaz."), InfoBarSeverity.Informational);
            return;
        }
        if (!_serverWindows.TryGetValue(t.SessionId, out var window))
        {
            window = new ServerWindow(_c, t.SessionId, t.Host.Label);
            window.Closed += (_, _) => _serverWindows.Remove(t.SessionId);
            _serverWindows[t.SessionId] = window;
        }
        window.Bring();
    }

    private void SyncCommands()
    {
        var t = Current;
        var live = t is not null && !t.Closed;
        var own = live && t!.Guest is null; // a teammate's shared terminal has no files or tunnels here
        _filesButton.IsEnabled = own;
        _tunnelsButton.IsEnabled = own;
        _serverButton.IsEnabled = own;
        _snippetButton.IsEnabled = live;
        _shareButton.IsEnabled = live && t!.Guest is null;
        _shareButton.Label = t?.Hosting is { } hs ? L.F("Paylaşılıyor ({0})", hs.Guests.Count) : L.T("Ekiple paylaş");
        var page = CurrentPage;
        _splitButton.IsEnabled = page is not null && page.Panes.Count < TabPage.MaxPanes;
        _broadcastButton.IsEnabled = page is { Panes.Count: > 1 };
        _broadcastButton.IsChecked = page?.Broadcast == true;
        _empty.Visibility = _tabs.TabItems.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        _terminalsBadge.Value = _tabs.TabItems.Count;
        _terminalsBadge.Visibility = _tabs.TabItems.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (!own) { _filesPane.Visibility = Visibility.Collapsed; _filesButton.IsChecked = false; }
    }

    // ---- sections ----

    private readonly Grid _pageHost = new();
    /// <summary>The section page built for this visit (Anahtarlar, Ayarlar, ...); replaced on the next one.</summary>
    private UIElement? _transientPage;

    /// <summary>Shows a page: the Sunucular and Terminaller pages are added
    /// once and only shown or hidden; other pages replace the previous one.</summary>
    private void SetPage(UIElement page)
    {
        // Visibility is set on the pages this window holds, never by walking
        // _pageHost.Children: the collection can hand back a different
        // wrapper for the same element, so "child == page" was false and the
        // page itself was collapsed (a blank window, no error).
        var persistent = ReferenceEquals(page, _terminals);
        if (_transientPage is not null && !ReferenceEquals(_transientPage, page))
        {
            _pageHost.Children.Remove(_transientPage);
            _transientPage = null;
        }
        if (!persistent) _transientPage = page;
        if (!_pageHost.Children.Contains(page))
        {
            Grid.SetRow((FrameworkElement)page, 1);
            _pageHost.Children.Add(page);
        }
        foreach (var held in new UIElement?[] { _terminals, _transientPage })
            if (held is not null) held.Visibility = ReferenceEquals(held, page) ? Visibility.Visible : Visibility.Collapsed;
        page.Visibility = Visibility.Visible;
        if (Environment.GetEnvironmentVariable("WECOMMANDER_DEBUG_LAYOUT") == "1")
            foreach (var delay in new[] { 400, 2000, 5000 })
                DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, () => _ = LogLayout(page, delay));
    }

    /// <summary>CI only (WECOMMANDER_DEBUG_LAYOUT=1): where the page host and its pages are.</summary>
    private static readonly object LayoutLogLock = new();

    private async Task LogLayout(UIElement shown, int delay)
    {
        await Task.Delay(delay);
        try
        {
            var lines = new List<string> { $"--- after {delay} ms shown={shown.GetType().Name} host={_pageHost.ActualWidth:0}x{_pageHost.ActualHeight:0} hostVis={_pageHost.Visibility} hostParent={(_pageHost.Parent as FrameworkElement)?.GetType().Name ?? _pageHost.Parent?.GetType().Name ?? "null"} navContentIsHost={ReferenceEquals(_nav.Content, _pageHost)}" };
            var n = 0;
            foreach (var child in _pageHost.Children)
            {
                var fe = child as FrameworkElement;
                lines.Add($"  [{n++}] {child.GetType().Name} vis={child.Visibility} size={fe?.ActualWidth:0}x{fe?.ActualHeight:0} row={(fe is null ? -1 : Grid.GetRow(fe))} isShown={ReferenceEquals(child, shown)} isTerminals={ReferenceEquals(child, _terminals)}");
            }
            if (ReferenceEquals(shown, _terminals))
            {
                lines.Add($"  tabs: size={_tabs.ActualWidth:0}x{_tabs.ActualHeight:0} valign={_tabs.VerticalAlignment} vis={_tabs.Visibility} items={_tabs.TabItems.Count} selected={_tabs.SelectedIndex} empty={_empty.Visibility}");
                if (CurrentPage is { } cp)
                {
                    lines.Add($"  pageRoot: size={cp.Root.ActualWidth:0}x{cp.Root.ActualHeight:0} parent={cp.Root.Parent?.GetType().Name ?? "null"} itemContentIsRoot={ReferenceEquals(cp.Item?.Content, cp.Root)}");
                    foreach (var pane in cp.Panes)
                        lines.Add($"  webview: size={pane.View.ActualWidth:0}x{pane.View.ActualHeight:0} vis={pane.View.Visibility} parent={(pane.View.Parent as FrameworkElement)?.ActualWidth:0}x{(pane.View.Parent as FrameworkElement)?.ActualHeight:0}");
                }
            }
            if (shown is FrameworkElement sf)
                lines.Add($"  shown: size={sf.ActualWidth:0}x{sf.ActualHeight:0} parentIsHost={ReferenceEquals(sf.Parent, _pageHost)} parent={sf.Parent?.GetType().Name ?? "null"} desired={sf.DesiredSize.Width:0}x{sf.DesiredSize.Height:0}");
            var file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WECOMMANDER", "layout.log");
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            // One writer at a time; CI reads the file meanwhile, so a busy
            // file only skips this entry (a debug log, not an app error).
            lock (LayoutLogLock) File.AppendAllLines(file, lines);
        }
        catch (IOException) { }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>A section page: title, optional actions, content; the notice bar on top.</summary>
    private UIElement Page(string title, string subtitle, UIElement body, params UIElement[] actions)
    {
        var grid = new Grid { Padding = new Thickness(28, 20, 28, 20), RowSpacing = 14 };
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        // Title on top, actions on their own row below it: side by side, wide
        // actions (Sunucular's search + three buttons) left the title column
        // no width, the subtitle wrapped one letter per line and the page grew
        // taller than the window with its top off screen (a blank page).
        var head = new StackPanel { Spacing = 12 };
        var titles = new StackPanel { Spacing = 2 };
        titles.Children.Add(new TextBlock { Text = title, Style = (Style)Application.Current.Resources["TitleTextBlockStyle"] });
        titles.Children.Add(new TextBlock { Text = subtitle, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        head.Children.Add(titles);
        if (actions.Length > 0)
        {
            var row = new Grid { ColumnSpacing = 8 };
            var i = 0;
            foreach (var a in actions)
            {
                var stretch = a is AutoSuggestBox;
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = stretch ? new GridLength(1, GridUnitType.Star) : GridLength.Auto });
                if (a is FrameworkElement fe) fe.VerticalAlignment = VerticalAlignment.Center;
                Grid.SetColumn((FrameworkElement)a, i++);
                row.Children.Add(a);
            }
            if (!actions.Any(a => a is AutoSuggestBox))
                row.HorizontalAlignment = HorizontalAlignment.Left;
            head.Children.Add(row);
        }
        grid.Children.Add(head);
        Grid.SetRow((FrameworkElement)body, 2);
        grid.Children.Add(body);
        return grid;
    }

    private static Button ActionButton(string text, IconName icon, Action click, bool accent = false)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        panel.Children.Add(Icons.Make(icon, size: 20));
        panel.Children.Add(new TextBlock { Text = text });
        var b = new Button { Content = panel };
        if (accent) b.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        b.Click += (_, _) => click();
        return b;
    }

    /// <summary>
    /// Switches the section after the current event finishes: a click inside the
    /// terminals view (the tab strip's "+", a snippet's button) must not pull its
    /// own control out of the window while WinUI is still handling it.
    /// </summary>
    private void Navigate(string section)
    {
        if (!DispatcherQueue.TryEnqueue(() =>
        {
            try { NavigateNow(section); }
            catch (Exception e) { App.LogCrash(e); Show(L.T("Sayfa açılamadı: ") + e.Message, InfoBarSeverity.Error); }
        })) NavigateNow(section);
    }

    private void NavigateNow(string section)
    {
        foreach (var item in _nav.MenuItems.OfType<NavigationViewItem>())
            if (item.Tag as string == section) _nav.SelectedItem = item;
        switch (section)
        {
            case "terminals":
                SetPage(_terminals);
                break;
            case "snippets": _ = ShowSnippets(); break;
            case "keys": _ = ShowKeys(); break;
            case "identities": _ = ShowIdentities(); break;
            case "tunnels": ShowTunnelsPage(); break;
            case "known": _ = ShowKnown(); break;
            case "history": _ = ShowHistory(); break;
            case "scheduled": _ = ShowScheduledTasks(); break;
            case "ai": _ = ShowAiPage(); break;
            case "monitor": ShowMonitorPage(); break;
            case "alerts": ShowAlertsPage(); break;
            case "endpoints": ShowEndpointsPage(); break;
            default:
                // A fresh page each visit (a page built once, before the
                // window was first shown, stayed collapsed with no size).
                var query = _search.Text ?? "";
                _search = NewSearchBox();
                _search.Text = query;
                _search.TextChanged += (_, e) => { if (e.Reason == AutoSuggestionBoxTextChangeReason.UserInput) RenderHosts(); };
                _search.QuerySubmitted += async (_, e) => await QuickConnect(e.QueryText);
                _hostGroups = new StackPanel { Spacing = 18 };
                RenderHosts();
                _hostsPage = (Grid)Page(L.T("Sunucular"), L.T("Bir sunucuya tıkla, terminal yeni sekmede açılsın. Sağ tık: düzenle, sil."),
                    new ScrollViewer { Content = _hostGroups },
                    _search,
                    ActionButton(L.T("Ortak terminaller"), IconName.Team, () => _ = ShowShares()),
                    ActionButton(L.T("İçe aktar"), IconName.Import, async () => Show(await _c.ImportSshConfig(), InfoBarSeverity.Informational)),
                    _newHostButton = ActionButton(L.T("Yeni sunucu"), IconName.Add, () => _ = EditHost(null), accent: true));
                SetPage(_hostsPage);
                TutorialSoon();
                break;
        }
    }

    private async void OnNavInvoked(object? tag)
    {
        switch (tag)
        {
            // After the click ends, so this window does not take the focus back.
            case "approvals":
                _panelWanted = true; SyncPanel(); App.Current.PanelWindow?.SelectApprovals();
                break;
            case "agent":
                _panelWanted = true; SyncPanel(); App.Current.PanelWindow?.SelectDevices();
                break;
            case "settings":
                ShowSettings();
                break;
            case string section: Navigate(section); break;
        }
        await Task.CompletedTask;
    }

    // ---- hosts ----

    private void RenderHosts()
    {
        _hostGroups.Children.Clear();
        _firstHostCard = null;
        TutorialSoon();
        var query = _search.Text?.Trim() ?? "";
        var hosts = _c.Hosts.Where(h => query.Length == 0
            || h.Label.Contains(query, StringComparison.OrdinalIgnoreCase)
            || h.Target.Contains(query, StringComparison.OrdinalIgnoreCase)
            || (h.Group ?? "").Contains(query, StringComparison.OrdinalIgnoreCase)).ToList();
        // Machines connected through the agent ("Agent ile bağlı"), after the saved SSH hosts.
        _agentSignature = AgentDevices.Signature(App.Current.Devices);
        var agents = AgentDevices.Visible(App.Current.Devices, query);
        if (_c.Hosts.Count == 0 && App.Current.Devices.Any(d => d.RevokedAt is null))
        {
            _hostGroups.Children.Add(new TextBlock { Text = L.T("Henüz SSH sunucusu yok. \"Yeni sunucu\" ile ekle ya da ~/.ssh/config dosyandan içe aktar."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
            RenderAgents(agents);
            return;
        }
        if (_c.Hosts.Count == 0)
        {
            var welcome = new StackPanel { Spacing = 10, Margin = new Thickness(0, 40, 0, 0), HorizontalAlignment = HorizontalAlignment.Center };
            welcome.Children.Add(Icons.Make(IconName.Server, size: 44, foreground: Secondary));
            welcome.Children.Add(new TextBlock { Text = L.T("Henüz sunucu yok"), Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], HorizontalAlignment = HorizontalAlignment.Center });
            welcome.Children.Add(new TextBlock { Text = L.T("\"Yeni sunucu\" ile ekle ya da ~/.ssh/config dosyandan içe aktar."), Foreground = Secondary, HorizontalAlignment = HorizontalAlignment.Center });
            _hostGroups.Children.Add(welcome);
            return;
        }
        if (hosts.Count == 0 && agents.Count == 0)
        {
            _hostGroups.Children.Add(new TextBlock { Text = query.Contains('@') ? L.T("Eşleşen sunucu yok. Enter'a basarsan bu adrese hızlı bağlanırım.") : L.T("Eşleşen sunucu yok."), Foreground = Secondary });
            return;
        }
        foreach (var group in hosts.GroupBy(h => h.GroupName).OrderBy(g => g.Key == CoreHost.NoGroup ? "\uFFFF" : g.Key, StringComparer.CurrentCultureIgnoreCase))
        {
            _hostGroups.Children.Add(new TextBlock { Text = $"{group.Key}  ·  {group.Count()}", Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            var wrap = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = 260, ItemHeight = 108 };
            foreach (var host in group.OrderBy(h => h.Label, StringComparer.CurrentCultureIgnoreCase))
            {
                var card = HostCard(host);
                _firstHostCard ??= card as FrameworkElement;
                wrap.Children.Add(card);
            }
            _hostGroups.Children.Add(wrap);
        }
        RenderAgents(agents);
    }

    /// <summary>The account's agent devices: terminal, files and processes open in the app's own windows.</summary>
    private void RenderAgents(IReadOnlyList<Device> agents)
    {
        if (agents.Count == 0) return;
        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = $"{L.T("Agent ile bağlı")}  ·  {agents.Count}", Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
        head.Children.Add(new TextBlock { Text = L.T("Bu makinelerde WECOMMANDER agent'ı çalışıyor. Tıkla: terminal açılır. Sağ tık: dosyalar, süreçler, konteynerler, yapay zekâ yetkileri ya da SSH sunucusu olarak ekle."), Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
        _hostGroups.Children.Add(head);
        // Taller cards while an update's bar or status line, or the update button, is shown.
        var height = 108 + (agents.Any(d => d.Update is not null) ? 48 : 0) + (agents.Any(d => FleetUpdateUi.Button(d) != UpdateButton.Hidden) ? 34 : 0);
        var wrap = new VariableSizedWrapGrid { Orientation = Orientation.Horizontal, ItemWidth = 260, ItemHeight = height };
        foreach (var device in agents) wrap.Children.Add(AgentCard(device));
        _hostGroups.Children.Add(wrap);
    }

    private UIElement AgentCard(Device device)
    {
        var saved = AgentDevices.HasSavedHost(device, _c.Hosts);
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var badge = new Border
        {
            Width = 40, Height = 40, CornerRadius = new CornerRadius(8),
            Background = device.Online
                ? (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"]
                : DevicePresence.IsBooted(device)
                    ? (Brush)Application.Current.Resources["SystemFillColorCautionBrush"]
                    : (Brush)Application.Current.Resources["ControlStrongFillColorDisabledBrush"],
            Child = Icons.Make(IconName.Monitor, size: 18, foreground: new SolidColorBrush(Microsoft.UI.Colors.White)),
        };
        grid.Children.Add(badge);
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 2 };
        text.Children.Add(new TextBlock { Text = device.Name, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        var platform = AgentDevices.PlatformName(device.Platform);
        var state = device.Online ? L.T("çevrimiçi") : DevicePresence.IsBooted(device) ? DevicePresence.Label : L.T("çevrimdışı");
        text.Children.Add(new TextBlock { Text = platform.Length == 0 ? state : $"{platform} · {state}", Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis });
        text.Children.Add(new TextBlock { Text = saved ? L.T("SSH sunucusu olarak da kayıtlı") : (device.Hostname ?? ""), Foreground = Secondary, FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis });
        // The agent's version (and "Güncelleme bekleniyor…"); the one button "Güncelleme var" / "Güncel" below it, as on İzleme.
        var version = FleetUpdateUi.VersionLine(device.AgentVersion, device);
        if (version.Length > 0) text.Children.Add(new TextBlock { Text = version, Foreground = Secondary, FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis });
        // An old record of a re-enrolled machine or a long-offline device: one line instead of the update row (docs/DEVICE_IDENTITY.md).
        var shown = DeviceIdentity.Show(device, DateTimeOffset.UtcNow);
        if (shown.Kind == DeviceIdentity.Kind.Superseded) text.Children.Add(DeviceIdentityUi.Superseded(null));
        else if (shown.Kind == DeviceIdentity.Kind.OfflineWaiting) text.Children.Add(DeviceIdentityUi.OfflineWaiting());
        else if (FleetUpdateUi.Button(device) is var updateState && updateState != UpdateButton.Hidden)
        {
            var updateButton = FleetUpdateUi.MakeButton(updateState, () => UpdateOneDevice(device.Id, device.Name));
            updateButton.HorizontalAlignment = HorizontalAlignment.Left;
            updateButton.Margin = new Thickness(0, 2, 0, 0);
            text.Children.Add(updateButton);
        }
        // A running or just finished update: its bar and status line (redrawn when the progress changes).
        if (shown.Kind == DeviceIdentity.Kind.Normal && shown.Progress is not null) text.Children.Add(UpdateProgressView.For(shown.Progress, fontSize: 11).Root);
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        var card = new Button
        {
            Content = grid,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Stretch,
            Margin = new Thickness(0, 0, 10, 10),
            Padding = new Thickness(12),
        };
        // Terminal and Dosyalar open in the app's own windows (online devices: the shell and folders are the agent's).
        var flyout = new MenuFlyout();
        if (device.Online)
        {
            ToolTipService.SetToolTip(card, L.T("Bu cihazda bir terminal aç"));
            card.Click += (_, _) => OpenDeviceWindow(() => DeviceTerminalWindow.OpenFor(device.Id, device.Name));
            flyout.Items.Add(Item(L.T("Terminal aç"), () => OpenDeviceWindow(() => DeviceTerminalWindow.OpenFor(device.Id, device.Name))));
            flyout.Items.Add(Item(L.T("Dosyalar"), () => OpenDeviceWindow(() => DeviceFilesWindow.OpenFor(device.Id, device.Name))));
            flyout.Items.Add(Item(L.T("Süreçler"), () => OpenDeviceWindow(() => DeviceProcessesWindow.OpenFor(device.Id, device.Name))));
            flyout.Items.Add(Item(L.T("Konteynerler"), () => OpenDeviceWindow(() => DeviceContainersWindow.OpenFor(device.Id, device.Name))));
            flyout.Items.Add(Item(L.T("Servisler"), () => OpenDeviceWindow(() => DeviceServicesWindow.OpenFor(device.Id, device.Name, device.Platform))));
            flyout.Items.Add(Item(DeviceNetwork.MenuText, () => OpenDeviceWindow(() => DeviceNetworkWindow.OpenFor(DeviceSubject.Device(device.Id, device.Name, device.Platform)))));
        }
        // On, no one signed in: the same banner as the device's detail.
        else ToolTipService.SetToolTip(card, DevicePresence.IsBooted(device) ? DevicePresence.Banner : L.T("Cihaz çevrimdışı."));
        flyout.Items.Add(Item(L.T("Yapay zekâ yetkileri…"), () => OpenDeviceWindow(() => AiPermissionsWindow.OpenForDevice(device.Id, device.Name))));
        flyout.Items.Add(Item(L.T("İzleme'de göster"), () => Navigate("monitor")));
        if (FleetUpdateUi.Button(device) is var button && UpdateProgress.Clickable(button))
            flyout.Items.Add(Item(button == UpdateButton.Retry ? L.T("Güncellemeyi tekrar dene…") : L.T("Ajanı güncelle…"), () => _ = UpdateOneDevice(device.Id, device.Name)));
        if (!saved)
        {
            flyout.Items.Add(new MenuFlyoutSeparator());
            flyout.Items.Add(Item(L.T("SSH sunucusu olarak ekle…"), () => _ = EditHost(null, device.Name.Trim(), AgentDevices.Address(device))));
        }
        card.ContextFlyout = flyout;
        return card;
    }

    private UIElement HostCard(CoreHost host)
    {
        var via = _c.Hosts.FirstOrDefault(h => h.Id == host.JumpId)?.Label;
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var badge = new Border
        {
            Width = 40, Height = 40, CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"],
            Child = Icons.Make(IconName.Server, size: 18, foreground: new SolidColorBrush(Microsoft.UI.Colors.White)),
        };
        grid.Children.Add(badge);
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 2 };
        text.Children.Add(new TextBlock { Text = host.Label, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        text.Children.Add(new TextBlock { Text = host.Target + (via is null ? "" : $" ↪ {via}"), Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis });
        text.Children.Add(new TextBlock { Text = (host.Team ? L.T("👥 Ekip · ") : "") + (host.CanConnectSilently ? (host.AuthKind == "password" ? L.T("Parola kayıtlı") : L.T("Anahtar hazır")) : L.T("Giriş bilgisi sorulacak")), Foreground = Secondary, FontSize = 11 });
        text.Children.Add(HostBadgeRow(host));
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        var card = new Button
        {
            Content = grid,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Stretch,
            Margin = new Thickness(0, 0, 10, 10),
            Padding = new Thickness(12),
        };
        ToolTipService.SetToolTip(card, host.Target + (host.TrustedKey is null ? "" : L.F("\nSunucu anahtarı: {0}", host.TrustedKey)) + "\n" + HostBadges.Explain(host));
        card.Click += async (_, _) => await OpenHost(host);
        var flyout = new MenuFlyout();
        flyout.Items.Add(Item(L.T("Bağlan"), () => _ = OpenHost(host)));
        flyout.Items.Add(Item(L.T("Düzenle…"), () => _ = EditHost(host)));
        flyout.Items.Add(Item(host.Team ? L.T("Ekipten çıkar (yalnız bende kalsın)") : L.T("Ekiple paylaş"), () => _ = ShareWithTeam("host", host.Id, !host.Team)));
        if (host.SavedSecret) flyout.Items.Add(Item(L.T("Kayıtlı giriş bilgisini unut"), () => _ = _c.ForgetSecret(host)));
        if (host.IsSsh)
        {
            var watched = App.Current.Monitor.IsWatched(host.Id);
            flyout.Items.Add(Item(watched ? L.T("Görev çubuğunda izlemeyi bırak") : L.T("Görev çubuğunda izle"), () =>
            {
                if (watched) App.Current.Monitor.Unwatch(host.Id);
                else
                {
                    App.Current.Monitor.Watch(host);
                    Show(L.F("{0} görev çubuğunda izleniyor: saatin yanındaki canlı simgeye tıkla.", host.Label), InfoBarSeverity.Success);
                }
                RenderHosts();
            }));
        }
        // Shared with remote AI: its permissions on wecommander.app (trust, run as, safety net, allowed commands), edited here.
        // Konteynerler and Servisler run over SSH on the computer that shares it (not shown for a host that is not shared).
        if (AiPermissions.TargetIdFor(host, App.Current.Me?.CenterId) is { } targetId && App.Current.Token is not null)
        {
            flyout.Items.Add(Item(L.T("Yapay zekâ yetkileri…"), () => OpenDeviceWindow(() => AiPermissionsWindow.OpenForSshTarget(targetId, host.Label))));
            flyout.Items.Add(Item(L.T("Konteynerler"), () => OpenDeviceWindow(() => DeviceContainersWindow.OpenFor(DeviceSubject.Ssh(targetId, host.Label)))));
            flyout.Items.Add(Item(L.T("Servisler"), () => OpenDeviceWindow(() => DeviceServicesWindow.OpenFor(DeviceSubject.Ssh(targetId, host.Label)))));
            flyout.Items.Add(Item(DeviceNetwork.MenuText, () => OpenDeviceWindow(() => DeviceNetworkWindow.OpenFor(DeviceSubject.Ssh(targetId, host.Label)))));
        }
        AddRootSetupItems(flyout, host);
        flyout.Items.Add(new MenuFlyoutSeparator());
        flyout.Items.Add(Item(L.T("Sil"), () => _ = ConfirmDelete(host)));
        card.ContextFlyout = flyout;
        return card;
    }

    /// <summary>"user@host[:port]" typed in the search box: saved as a host, then connected.</summary>
    private async Task QuickConnect(string text)
    {
        text = text.Trim();
        var match = _c.Hosts.FirstOrDefault(h => h.Label.Equals(text, StringComparison.OrdinalIgnoreCase) || h.Target.Equals(text, StringComparison.OrdinalIgnoreCase));
        if (match is not null) { await OpenHost(match); return; }
        var m = System.Text.RegularExpressions.Regex.Match(text, @"^(?<user>[^@\s]+)@(?<host>[^:\s]+)(:(?<port>\d{1,5}))?$");
        if (!m.Success) { RenderHosts(); return; }
        var port = m.Groups["port"].Success ? int.Parse(m.Groups["port"].Value) : 22;
        try
        {
            await _c.AddHost(m.Groups["host"].Value, m.Groups["host"].Value, port, m.Groups["user"].Value, "key", null);
            var added = _c.Hosts.LastOrDefault(h => h.Host == m.Groups["host"].Value && h.User == m.Groups["user"].Value && h.Port == port);
            _search.Text = "";
            RenderHosts();
            if (added is not null) await OpenHost(added);
        }
        catch (CoreException e) { Show(e.Message, InfoBarSeverity.Error); }
    }

    private async Task ShareWithTeam(string kind, string id, bool team)
    {
        await Guard(() => _c.SetTeam(kind, id, team));
        App.Current.RequestLibrarySync();
        Show(team
            ? L.T("Ekiple paylaşıldı. Ekipteki herkesin uygulamasına birkaç saniye içinde gelir; kayıtlı parolası da şifreli olarak paylaşılır.")
            : L.T("Artık yalnız sende. Ekipteki diğer uygulamalardan kaldırılır."), InfoBarSeverity.Success);
        if (kind == "snippet") await ShowSnippets();
    }

    private static void OpenDeviceWindow(Action open)
    {
        try { open(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private static MenuFlyoutItem Item(string text, Action action)
    {
        var item = new MenuFlyoutItem { Text = text };
        item.Click += (_, _) => action();
        return item;
    }

    private async Task ConfirmDelete(CoreHost host)
    {
        var dialog = Dialog($"{host.Label} silinsin mi?", new TextBlock { Text = L.T("Kasadaki giriş bilgisi de silinir.") }, L.T("Sil"));
        if (await ShowDialog(dialog) == ContentDialogResult.Primary) await _c.DeleteHost(host);
    }

    private ContentDialog Dialog(string title, UIElement content, string primary, string? close = null) => new()
    {
        Title = title,
        Content = content,
        PrimaryButtonText = primary,
        CloseButtonText = close ?? L.T("Vazgeç"),
        DefaultButton = ContentDialogButton.Primary,
        XamlRoot = Content.XamlRoot,
    };

    // ---- settings ----

    private static string TerminalSettingsJson() => TerminalSurface.SettingsJson();

    private void ApplyTerminalSettings()
    {
        App.Current.SaveSettings();
        var json = TerminalSettingsJson();
        foreach (var item in _tabs.TabItems.OfType<TabViewItem>())
            if (item.Tag is TabPage page)
                foreach (var t in page.Panes) t.Post(json);
    }

    private bool _settingsAtDock;
    private bool _closingForLanguage;

    /// <summary>Open terminal tabs (a language change does not close them without asking).</summary>
    public bool HasTerminals => _tabs.TabItems.Count > 0;

    /// <summary>The language changed while terminals are open: ask before rebuilding this window.</summary>
    public async void ShowLanguagePending()
    {
        try
        {
            var text = new TextBlock
            {
                TextWrapping = TextWrapping.Wrap,
                Text = L.T("Yeni dil tepside, panelde ve yeni açılan pencerelerde hemen geçerli. Bu pencereyi yeni dilde açmak için açık terminaller kapanır."),
            };
            var dialog = Dialog(L.T("Dil değişti"), text, L.T("Şimdi uygula"), L.T("Sonra"));
            if (await dialog.ShowAsync() == ContentDialogResult.Primary) App.Current.ReopenServersInLanguage(force: true);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private ScrollViewer? _settingsScroll;
    private UIElement? _settingsPage;

    /// <summary>Where the window was when the language changed: the new window opens there.</summary>
    public sealed record LanguagePlace(Windows.Graphics.RectInt32 Bounds, bool Visible, bool Maximized, bool OnSettings, double Offset);

    public LanguagePlace CaptureForLanguage()
    {
        var onSettings = _settingsPage is not null && ReferenceEquals(_transientPage, _settingsPage);
        return new LanguagePlace(
            new Windows.Graphics.RectInt32(AppWindow.Position.X, AppWindow.Position.Y, AppWindow.Size.Width, AppWindow.Size.Height),
            AppWindow.IsVisible,
            AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Maximized },
            onSettings,
            onSettings ? _settingsScroll?.VerticalOffset ?? 0 : 0);
    }

    /// <summary>Before it is shown: the old window's place and size.</summary>
    public void PlaceForLanguage(LanguagePlace place)
    {
        try
        {
            if (place.Bounds.Width > 200 && place.Bounds.Height > 200) AppWindow.MoveAndResize(place.Bounds);
            if (place.Maximized && AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter p) p.Maximize();
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>After it is shown: the settings page where the person was (the language list in view).</summary>
    public void ReturnAfterLanguage(LanguagePlace place)
    {
        _nav.SelectedItem = null;
        _settingsAtDock = false;
        ShowSettings();
        if (_settingsScroll is not { } scroll) return;
        var offset = place.OnSettings ? place.Offset : 0;
        void Scroll() { try { scroll.ChangeView(null, offset, null, disableAnimation: true); } catch (Exception) { } }
        scroll.Loaded += (_, _) => Scroll();
        // The sync and team sections fill in a moment later and change the height.
        DispatcherQueue.TryEnqueue(DispatcherQueuePriority.Low, async () => { await Task.Delay(250); Scroll(); await Task.Delay(600); Scroll(); });
    }

    /// <summary>Closes the window for real so a new one is built in the new language.</summary>
    public void CloseForLanguage()
    {
        _closingForLanguage = true;
        Close();
    }

    /// <summary>From the Dock: the settings page, scrolled to the Dock section.</summary>
    public void OpenSettings()
    {
        _nav.SelectedItem = null;
        _settingsAtDock = true;
        ShowSettings();
    }

    private void ShowSettings()
    {
        Icons.SetActive(_settingsIcon, true);
        var settings = App.Current.Settings;
        var font = new NumberBox { Header = L.T("Terminal yazı boyutu"), Value = settings.TerminalFontSize, Minimum = 8, Maximum = 32, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline, Width = 220, HorizontalAlignment = HorizontalAlignment.Left };
        font.ValueChanged += (_, e) =>
        {
            if (double.IsNaN(e.NewValue)) return;
            settings.TerminalFontSize = (int)Math.Clamp(e.NewValue, 8, 32);
            ApplyTerminalSettings();
        };
        var themes = new[] { ("dark", L.T("Koyu tema")), ("light", L.T("Açık tema")), ("solarized-dark", L.T("Solarized koyu")), ("solarized-light", L.T("Solarized açık")),
            ("nord", "Nord"), ("gruvbox", "Gruvbox"), ("monokai", "Monokai"), ("dracula", "Dracula") };
        var theme = new ComboBox { Header = L.T("Terminal teması"), ItemsSource = themes.Select(t => t.Item2).ToList(), MinWidth = 220,
            SelectedIndex = Math.Max(0, Array.FindIndex(themes, t => t.Item1 == settings.TerminalTheme)) };
        theme.SelectionChanged += (_, _) => { settings.TerminalTheme = themes[Math.Max(0, theme.SelectedIndex)].Item1; ApplyTerminalSettings(); };
        var keys = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Terminal kısayolları: Ctrl+F ara · Ctrl+= / Ctrl+- yazı boyutu · Ctrl+0 varsayılan boyut · seçiliyken Ctrl+C kopyala · Ctrl+V yapıştır."),
        };
        var center = new HyperlinkButton { Content = L.T("Bildirimler, otonom mod ve bu bilgisayarın ajanı: Yönetim Merkezi panelini aç") };
        center.Click += (_, _) => App.Current.ShowPanel();
        var ai = new HyperlinkButton { Content = L.T("Yapay zekâ: yerel MCP, bağlanan yapay zekâ uygulamaları ve kurulum") };
        ai.Click += (_, _) => Navigate("ai");
        var whatsNew = new HyperlinkButton { Content = L.T("Yenilikler: bu sürümde neler değişti") };
        whatsNew.Click += (_, _) => App.Current.ShowWhatsNew();
        var appDownloads = new HyperlinkButton { Content = L.T("Uygulamaları indir: diğer bilgisayarların ve telefonun için") };
        appDownloads.Click += (_, _) => AppDownloadsWindow.Show(App.Current.Settings.Server);
        var backupTitle = new TextBlock { Text = L.T("Yedekleme"), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };
        var backupHelp = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Sunucular, gruplar, tüneller, parçacıklar ve güvenilen sunucu anahtarları tek bir dosyaya yazılır. Parolalar ve özel anahtarlar dosyaya girmez; yeni bilgisayarda ilk bağlantıda bir kez sorulur. İçe aktarma var olanları değiştirmez, yalnız yenileri ekler."),
        };
        var backupRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        backupRow.Children.Add(ActionButton(L.T("Dışa aktar…"), IconName.Export, () => _ = ExportBackup()));
        backupRow.Children.Add(ActionButton(L.T("İçe aktar…"), IconName.Import, () => _ = ImportBackup()));
        var syncTitle = new TextBlock { Text = L.T("Eşitleme (bilgisayarların arasında)"), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };
        var syncPanel = new StackPanel { Spacing = 8 };
        _ = RenderSync(syncPanel);
        var teamTitle = new TextBlock { Text = L.T("Ekip"), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };
        var teamPanel = new StackPanel { Spacing = 8 };
        RenderTeam(teamPanel);
        var body = new StackPanel { Spacing = 18, MaxWidth = 640, HorizontalAlignment = HorizontalAlignment.Left };
        var logsButton = ActionButton(L.T("Oturum kayıtları klasörünü aç"), IconName.Folder, async () =>
        {
            if (await _c.LogsFolder() is not { } folder) { Show(L.T("Kayıt klasörü bulunamadı."), InfoBarSeverity.Warning); return; }
            Directory.CreateDirectory(folder);
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", "\"" + folder + "\"") { UseShellExecute = true });
        });
        var dock = DockSettingsPanel.Build();
        // Interface language: the Windows display language unless one is chosen.
        var languages = new List<(string? Code, string Name)> { (null, L.T("Windows ile aynı")) };
        languages.AddRange(L.Languages.Select(l => ((string?)l.Code, l.Name)));
        var language = new ComboBox
        {
            Header = L.T("Dil"),
            ItemsSource = languages.Select(l => l.Name).ToList(),
            SelectedIndex = Math.Max(0, languages.FindIndex(l => l.Code == settings.Language)),
            MinWidth = 260,
        };
        language.SelectionChanged += (_, _) =>
        {
            var chosen = languages[Math.Max(0, language.SelectedIndex)].Code;
            if (chosen == settings.Language) return;
            DispatcherQueue.TryEnqueue(() => App.Current.SetLanguage(chosen));
        };
        foreach (var e in new UIElement[] { language, font, theme, keys, logsButton, dock, syncTitle, syncPanel, teamTitle, teamPanel, backupTitle, backupHelp, backupRow, ai, center, whatsNew, appDownloads, AdminHelperSettings.Build() }) body.Children.Add(e);
        foreach (var e in AuditLogSettings()) body.Children.Add(e);
        foreach (var e in TutorialSettings()) body.Children.Add(e);
        var scroll = new ScrollViewer { Content = body };
        _settingsScroll = scroll;
        _settingsPage = Page(L.T("Ayarlar"), L.T("Terminal görünümü ve Dock; değişiklikler hemen uygulanır."), scroll);
        SetPage(_settingsPage);
        if (_settingsAtDock)
        {
            _settingsAtDock = false;
            dock.Loaded += (_, _) => dock.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = true, VerticalAlignmentRatio = 0 });
        }
    }

    private async Task RenderSync(StackPanel panel)
    {
        panel.Children.Clear();
        var status = await _c.SyncStatus();
        var help = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Sunucular, gruplar, tüneller, parçacıklar, kimlikler, anahtarlar ve kayıtlı parolalar aynı hesapla oturum açtığın tüm bilgisayarlarda aynı olur. ")
                + L.T("Her şey bu bilgisayarda, yalnız senin bildiğin eşitleme parolasıyla şifrelenir; WECOMMANDER sunucusu içeriği göremez. Parolayı unutursan eşitlenen kopya açılamaz."),
        };
        panel.Children.Add(help);
        var error = new TextBlock { Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        if (!status.Configured)
        {
            var pass = new PasswordBox { Header = L.T("Eşitleme parolası (en az 8 karakter)"), Width = 320, HorizontalAlignment = HorizontalAlignment.Left };
            var again = new PasswordBox { Header = L.T("Parolayı tekrar yaz"), Width = 320, HorizontalAlignment = HorizontalAlignment.Left };
            var note = new TextBlock { Text = L.T("Başka bir bilgisayarda eşitlemeyi zaten açtıysan oradaki parolayı gir."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap };
            var start = ActionButton(L.T("Eşitlemeyi aç"), IconName.Sync, async () =>
            {
                error.Text = "";
                if (pass.Password != again.Password) { error.Text = L.T("Parolalar aynı değil."); return; }
                try
                {
                    await App.Current.SetupLibrarySync(pass.Password);
                    Show(L.T("Eşitleme açıldı."), InfoBarSeverity.Success);
                    await RenderSync(panel);
                }
                catch (Exception e) when (e is CoreException or GatewayException) { error.Text = e.Message; }
            }, accent: true);
            foreach (var e in new UIElement[] { pass, again, note, start, error }) panel.Children.Add(e);
            return;
        }
        var last = _c.LastLibrarySync is { } t ? L.F("Son eşitleme: {0:HH:mm}", t) : L.T("Henüz eşitlenmedi");
        panel.Children.Add(new TextBlock { Text = L.T("● Eşitleme açık. ") + last + (status.Persistent ? "" : L.T(" (anahtar zinciri yok: eşitleme anahtarı uygulama kapanınca unutulur)")) });
        if (App.Current.LibrarySyncError is { } problem) error.Text = problem;
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(ActionButton(L.T("Şimdi eşitle"), IconName.Sync, async () =>
        {
            await App.Current.LibrarySyncAsync();
            await RenderSync(panel);
            if (App.Current.LibrarySyncError is null) Show(L.T("Eşitlendi."), InfoBarSeverity.Success);
        }));
        row.Children.Add(ActionButton(L.T("Bu bilgisayarda kapat"), IconName.CloseCircle, async () =>
        {
            var dialog = Dialog(L.T("Eşitleme bu bilgisayarda kapatılsın mı?"), new TextBlock { Text = L.T("Buradaki sunucular silinmez; yalnız artık diğer bilgisayarlarla eşitlenmez. Sunucudaki şifreli kopya kalır."), TextWrapping = TextWrapping.Wrap }, L.T("Kapat"));
            if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
            await Guard(() => _c.ForgetSync());
            await RenderSync(panel);
        }));
        panel.Children.Add(row);
        panel.Children.Add(error);
    }

    private void RenderTeam(StackPanel panel)
    {
        panel.Children.Clear();
        panel.Children.Add(new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Bir sunucuya ya da parçacığa sağ tıklayıp \"Ekiple paylaş\" dersen, çalışma alanındaki herkesin uygulamasında görünür (kayıtlı parolasıyla). ")
                + L.T("Ekip kütüphanesi ekip anahtarıyla uçtan uca şifrelenir; anahtar yalnız ekip üyelerinin uygulamalarına, onların açık anahtarıyla şifrelenerek verilir. ")
                + L.T("Üye eklemek ve rolleri değiştirmek panelde: Yönetim → Ekip. İzleyiciler ortak sunucuları kullanır ama değiştiremez."),
        });
        if (_c.TeamName is { } name)
        {
            var role = _c.TeamRole switch { "owner" => L.T("sahip"), "admin" => L.T("yönetici"), "operator" => L.T("operatör"), _ => L.T("izleyici") };
            panel.Children.Add(new TextBlock { Text = L.F("Çalışma alanı: {0} · rolün: {1}", name, role) });
            if (_c.TeamState == TeamSyncState.WaitingForKey)
                panel.Children.Add(new TextBlock { Text = L.T("Ekip anahtarı bekleniyor: ekipten operatör ya da üstü biri uygulamasını açtığında bu bilgisayara verilir."), TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(Microsoft.UI.Colors.DarkOrange) });
            foreach (var m in _c.TeamMembers)
                panel.Children.Add(new TextBlock { Text = $"{(m.HasKey ? "●" : "○")} {m.Email} · {m.CenterName}" + (m.HasKey ? "" : L.T(" (anahtar bekliyor)")), Foreground = Secondary, FontSize = 12 });
        }
        if (App.Current.TeamSyncError is { } problem)
            panel.Children.Add(new TextBlock { Text = problem, Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap });
        panel.Children.Add(ActionButton(L.T("Şimdi eşitle"), IconName.Sync, async () => { await App.Current.LibrarySyncAsync(); RenderTeam(panel); }));
    }

    private async Task ExportBackup()
    {
        try
        {
            var json = await _c.ExportLibrary();
            var picker = new FileSavePicker { SuggestedFileName = $"wecommander-yedek-{DateTime.Now:yyyy-MM-dd}", SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeChoices.Add(L.T("WECOMMANDER yedeği"), [".json"]);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var file = await picker.PickSaveFileAsync();
            if (file is null) return;
            await File.WriteAllTextAsync(file.Path, json);
            Show($"Yedek kaydedildi: {file.Path}", InfoBarSeverity.Success);
        }
        catch (Exception e) when (e is CoreException or IOException or UnauthorizedAccessException)
        {
            Show("Yedek kaydedilemedi: " + e.Message, InfoBarSeverity.Error);
        }
    }

    private async Task ImportBackup()
    {
        try
        {
            var picker = new FileOpenPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add(".json");
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var file = await picker.PickSingleFileAsync();
            if (file is null) return;
            var summary = await _c.ImportLibrary(await File.ReadAllTextAsync(file.Path));
            Show(L.F("İçe aktarıldı: {0} sunucu, {1} parçacık, {2} sunucu anahtarı", summary.Hosts, summary.Snippets, summary.KnownHosts)
                + (summary.Skipped > 0 ? L.F(" ({0} sunucu zaten vardı, atlandı).", summary.Skipped) : "."), InfoBarSeverity.Success);
            RenderHosts();
        }
        catch (Exception e) when (e is CoreException or IOException or UnauthorizedAccessException)
        {
            Show(L.T("Yedek içe aktarılamadı: ") + e.Message, InfoBarSeverity.Error);
        }
    }

    // ---- keys ----

    private async Task ShowKeys()
    {
        var keys = await _c.Keys();
        var list = new StackPanel { Spacing = 8 };
        if (keys.Count == 0)
            list.Children.Add(new TextBlock { Text = L.T("Henüz anahtar yok. \"Yeni anahtar\" ile oluştur; genel anahtarını sunucunun ~/.ssh/authorized_keys dosyasına ekle, sonra sunucuyu düzenleyip bu anahtarı seç."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        foreach (var k in keys)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var used = _c.Hosts.Where(h => h.KeyId == k.Id).Select(h => h.Label).ToList();
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = k.Label, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = $"{k.Algorithm}  ·  {k.Fingerprint}", FontFamily = new FontFamily("Cascadia Mono, Consolas"), Foreground = Secondary, IsTextSelectionEnabled = true, TextTrimming = TextTrimming.CharacterEllipsis });
            text.Children.Add(new TextBlock { Text = used.Count > 0 ? L.T("Kullanan: ") + string.Join(", ", used) : L.T("Henüz bir sunucuda kullanılmıyor"), Foreground = Secondary, FontSize = 12 });
            row.Children.Add(text);
            var copy = new Button { Content = L.T("Genel anahtarı kopyala") };
            copy.Click += (_, _) =>
            {
                var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
                package.SetText(k.PublicKey);
                Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
                Show(L.T("Genel anahtar kopyalandı. Sunucuda ~/.ssh/authorized_keys dosyasına ekle."), InfoBarSeverity.Success);
            };
            Grid.SetColumn(copy, 1); row.Children.Add(copy);
            var del = new Button { Content = Icons.Make(IconName.Delete, size: 20) };
            del.Click += async (_, _) =>
            {
                var dialog = Dialog($"{k.Label} silinsin mi?", new TextBlock { Text = used.Count > 0 ? L.T("Bu anahtarı kullanan sunucular bir dahaki bağlantıda giriş bilgisi ister.") : L.T("Özel anahtar kasadan da silinir."), TextWrapping = TextWrapping.Wrap }, L.T("Sil"));
                if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
                await Guard(() => _c.DeleteKey(k));
                await ShowKeys();
            };
            Grid.SetColumn(del, 2); row.Children.Add(del);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Anahtarlar"), L.T("SSH anahtarların. Özel anahtar Windows Kimlik Bilgisi Yöneticisi'nde saklanır; burada yalnız genel anahtar görünür."), new ScrollViewer { Content = list },
            ActionButton(L.T("İçe aktar"), IconName.Import, () => _ = ImportKey()),
            ActionButton(L.T("Yeni anahtar"), IconName.Add, () => _ = GenerateKey(), accent: true)));
    }

    private async Task GenerateKey()
    {
        var label = new TextBox { Header = L.T("Ad"), Text = Environment.MachineName + L.T(" anahtarı"), MinWidth = 360 };
        var dialog = Dialog(L.T("Yeni anahtar (Ed25519)"), label, L.T("Oluştur"));
        if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        await Guard(async () =>
        {
            await _c.GenerateKey(label.Text);
            Show(L.T("Anahtar oluşturuldu. \"Genel anahtarı kopyala\" ile sunucuya ekle."), InfoBarSeverity.Success);
        });
        await ShowKeys();
    }

    private async Task ImportKey()
    {
        var label = new TextBox { Header = L.T("Ad"), PlaceholderText = L.T("İş dizüstü anahtarı") };
        var pick = new Button { Content = L.T("Dosyadan seç…") };
        var key = new TextBox { Header = L.T("Özel anahtar"), AcceptsReturn = true, Height = 130, FontFamily = new FontFamily("Cascadia Mono, Consolas"), PlaceholderText = "-----BEGIN OPENSSH PRIVATE KEY-----", TextWrapping = TextWrapping.NoWrap };
        var passphrase = new PasswordBox { Header = L.T("Anahtar parolası (varsa)") };
        var error = new TextBlock { Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        pick.Click += async (_, _) =>
        {
            var picker = new FileOpenPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add("*");
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var file = await picker.PickSingleFileAsync();
            if (file is null) return;
            key.Text = await File.ReadAllTextAsync(file.Path);
            if (string.IsNullOrWhiteSpace(label.Text)) label.Text = file.Name;
        };
        var panel = new StackPanel { Spacing = 10, MinWidth = 460 };
        foreach (var e in new UIElement[] { label, pick, key, passphrase, error }) panel.Children.Add(e);
        var dialog = Dialog(L.T("Anahtarı içe aktar"), panel, L.T("İçe aktar"));
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try { await _c.ImportKey(label.Text, key.Text, string.IsNullOrEmpty(passphrase.Password) ? null : passphrase.Password); }
            catch (CoreException e) { error.Text = e.Message; args.Cancel = true; }
            finally { deferral.Complete(); }
        };
        if (await ShowDialog(dialog) == ContentDialogResult.Primary) await ShowKeys();
    }

    // ---- identities ----

    private async Task ShowIdentities()
    {
        var identities = await _c.Identities();
        var keys = await _c.Keys();
        var list = new StackPanel { Spacing = 8 };
        if (identities.Count == 0)
            list.Children.Add(new TextBlock { Text = L.T("Kimlik, bir kullanıcı adı ile anahtarı ya da parolasıdır; birçok sunucuda kullanılır. Örneğin \"deploy + ekip anahtarı\". Bir kez oluştur, sunucuyu düzenlerken seç; değiştirince hepsi güncellenir."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        foreach (var i in identities)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var used = _c.Hosts.Where(h => h.IdentityId == i.Id).Select(h => h.Label).ToList();
            var keyName = keys.FirstOrDefault(k => k.Id == i.KeyId)?.Label;
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = i.Label, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = i.User + "  ·  " + (i.AuthKind == "password" ? L.T("Parola") : keyName is null ? L.T("Anahtar seçilmemiş") : L.T("Anahtar: ") + keyName), Foreground = Secondary });
            text.Children.Add(new TextBlock { Text = used.Count > 0 ? L.T("Kullanan: ") + string.Join(", ", used) : L.T("Henüz bir sunucuda kullanılmıyor"), Foreground = Secondary, FontSize = 12 });
            row.Children.Add(text);
            var edit = new Button { Content = Icons.Make(IconName.Edit, size: 20) };
            edit.Click += async (_, _) => await EditIdentity(i);
            Grid.SetColumn(edit, 1); row.Children.Add(edit);
            var del = new Button { Content = Icons.Make(IconName.Delete, size: 20) };
            del.Click += async (_, _) =>
            {
                var dialog = Dialog($"{i.Label} silinsin mi?", new TextBlock { Text = used.Count > 0 ? L.T("Bu kimliği kullanan sunucular kendi giriş bilgilerine döner.") : L.T("Kayıtlı parolası da silinir."), TextWrapping = TextWrapping.Wrap }, L.T("Sil"));
                if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
                await Guard(() => _c.DeleteIdentity(i));
                await ShowIdentities();
            };
            Grid.SetColumn(del, 2); row.Children.Add(del);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Kimlikler"), L.T("Birçok sunucuda kullanılan kullanıcı + anahtar ya da parola. Parola Windows Kimlik Bilgisi Yöneticisi'nde saklanır."), new ScrollViewer { Content = list },
            ActionButton(L.T("Yeni kimlik"), IconName.Add, () => _ = EditIdentity(null), accent: true)));
    }

    private async Task EditIdentity(Identity? existing)
    {
        var keys = await _c.Keys();
        var label = new TextBox { Header = L.T("Ad"), Text = existing?.Label ?? "", PlaceholderText = L.T("Ekip deploy") };
        var user = new TextBox { Header = L.T("Kullanıcı"), Text = existing?.User ?? "" };
        var kind = new RadioButtons { Header = L.T("Giriş"), ItemsSource = new[] { L.T("Anahtar"), L.T("Parola") }, SelectedIndex = existing?.AuthKind == "password" ? 1 : 0, MaxColumns = 2 };
        var keyNames = keys.Select(k => k.Label).ToList();
        var key = new ComboBox { Header = L.T("Anahtar"), ItemsSource = keyNames, SelectedIndex = existing?.KeyId is { } kid ? keys.FindIndex(k => k.Id == kid) : keys.Count > 0 ? 0 : -1, HorizontalAlignment = HorizontalAlignment.Stretch, PlaceholderText = keys.Count == 0 ? L.T("Önce Anahtarlar'dan bir anahtar oluştur") : "" };
        var password = new PasswordBox { Header = existing is null ? L.T("Parola") : L.T("Parola (boş bırakırsan kayıtlı parola kalır)") };
        var error = new TextBlock { Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        void Sync()
        {
            key.Visibility = kind.SelectedIndex == 0 ? Visibility.Visible : Visibility.Collapsed;
            password.Visibility = kind.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        }
        kind.SelectionChanged += (_, _) => Sync();
        Sync();
        var panel = new StackPanel { Spacing = 10, MinWidth = 420 };
        foreach (var e in new UIElement[] { label, user, kind, key, password, error }) panel.Children.Add(e);
        var dialog = Dialog(existing is null ? L.T("Yeni kimlik") : L.T("Kimliği düzenle"), panel, L.T("Kaydet"));
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try
            {
                var authKind = kind.SelectedIndex == 1 ? "password" : "key";
                var keyId = authKind == "key" && key.SelectedIndex >= 0 ? keys[key.SelectedIndex].Id : null;
                await _c.SaveIdentity(existing?.Id, label.Text, user.Text, authKind, keyId, authKind == "password" && password.Password.Length > 0 ? password.Password : null);
                await _c.Reload();
            }
            catch (CoreException e) { error.Text = e.Message; args.Cancel = true; }
            finally { deferral.Complete(); }
        };
        if (await ShowDialog(dialog) == ContentDialogResult.Primary) await ShowIdentities();
    }

    // ---- snippets ----

    private async Task ShowSnippets()
    {
        _snippets = await _c.Snippets();
        var list = new StackPanel { Spacing = 8 };
        if (_snippets.Count == 0)
            list.Children.Add(new TextBlock { Text = L.T("Sık kullandığın komutları burada sakla; açık terminale tek tıkla gönder."), Foreground = Secondary });
        foreach (var s in _snippets)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = s.Label, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = s.Command, FontFamily = new FontFamily("Cascadia Mono, Consolas"), Foreground = Secondary, TextTrimming = TextTrimming.CharacterEllipsis });
            row.Children.Add(text);
            var run = new Button { Content = L.T("Terminale gönder"), IsEnabled = Current is { Closed: false } };
            run.Click += (_, _) => { SendSnippet(s); Navigate("terminals"); };
            Grid.SetColumn(run, 1); row.Children.Add(run);
            text.Children.Add(new TextBlock { Text = s.Team ? L.T("👥 Ekiple paylaşılıyor") : "", Foreground = Secondary, FontSize = 11, Visibility = s.Team ? Visibility.Visible : Visibility.Collapsed });
            var edit = new Button { Content = Icons.Make(IconName.Edit, size: 20) };
            edit.Click += async (_, _) => { await EditSnippet(s); };
            var shareMenu = new MenuFlyout();
            shareMenu.Items.Add(Item(s.Team ? L.T("Ekipten çıkar") : L.T("Ekiple paylaş"), () => _ = ShareWithTeam("snippet", s.Id, !s.Team)));
            edit.ContextFlyout = shareMenu;
            ToolTipService.SetToolTip(edit, L.T("Düzenle (sağ tık: ekiple paylaş)"));
            Grid.SetColumn(edit, 2); row.Children.Add(edit);
            var del = new Button { Content = Icons.Make(IconName.Delete, size: 20) };
            del.Click += async (_, _) => { await Guard(async () => _snippets = await _c.DeleteSnippet(s)); await ShowSnippets(); };
            Grid.SetColumn(del, 3); row.Children.Add(del);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Parçacıklar"), L.T("Kayıtlı komutlar. Açık terminale gönderilir; Enter ile çalışır."), new ScrollViewer { Content = list },
            ActionButton(L.T("Yeni parçacık"), IconName.Add, () => _ = EditSnippet(null), accent: true)));
    }

    private async Task EditSnippet(Snippet? snippet)
    {
        var label = new TextBox { Header = L.T("Ad"), Text = snippet?.Label ?? "", PlaceholderText = L.T("Disk kullanımı") };
        var command = new TextBox { Header = L.T("Komut"), Text = snippet?.Command ?? "", AcceptsReturn = true, Height = 120, FontFamily = new FontFamily("Cascadia Mono, Consolas"), PlaceholderText = "df -h" };
        var error = new TextBlock { Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        var panel = new StackPanel { Spacing = 10, MinWidth = 420 };
        foreach (var e in new UIElement[] { label, command, error }) panel.Children.Add(e);
        var dialog = Dialog(snippet is null ? L.T("Yeni parçacık") : L.T("Parçacığı düzenle"), panel, L.T("Kaydet"));
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            try { _snippets = await _c.SaveSnippet(snippet?.Id, label.Text, command.Text); }
            catch (CoreException e) { error.Text = e.Message; args.Cancel = true; }
            finally { deferral.Complete(); }
        };
        if (await ShowDialog(dialog) == ContentDialogResult.Primary) await ShowSnippets();
    }

    private void SendSnippet(Snippet s)
    {
        if (Current is not { Closed: false } tab) return;
        var text = s.Command.Replace("\r\n", "\r").Replace('\n', '\r') + "\r";
        if (tab.Page is { Broadcast: true } page)
            foreach (var pane in page.Panes) _c.Write(pane, text);
        else
            _c.Write(tab, text);
    }

    private async Task PickSnippet()
    {
        _snippets = await _c.Snippets();
        if (_snippets.Count == 0) { Navigate("snippets"); return; }
        var menu = new MenuFlyout();
        foreach (var s in _snippets) menu.Items.Add(Item(s.Label, () => SendSnippet(s)));
        menu.ShowAt(_snippetButton);
    }

    // ---- tunnels, trusted keys, history ----

    private void ShowTunnelsPage()
    {
        var list = new StackPanel { Spacing = 8 };
        if (_c.SavedTunnels.Count == 0)
            list.Children.Add(new TextBlock { Text = L.T("Kayıtlı tünel yok. Bir terminalde \"Tüneller\" ile açıp \"kaydet\"i işaretle."), Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        foreach (var t in _c.SavedTunnels)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = $"{(t.Running ? "● " : "○ ")}{t.HostLabel}", Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = $"{KindLabel(t.Kind)}   {t.Local}  →  {t.Remote}", FontFamily = new FontFamily("Cascadia Mono, Consolas"), Foreground = Secondary });
            row.Children.Add(text);
            var toggle = new ToggleSwitch { IsOn = t.Running, OnContent = L.T("Açık"), OffContent = L.T("Kapalı") };
            toggle.Toggled += async (_, _) => { await _c.ToggleTunnel(t); ShowTunnelsPage(); };
            Grid.SetColumn(toggle, 1); row.Children.Add(toggle);
            var del = new Button { Content = Icons.Make(IconName.Delete, size: 20) };
            del.Click += async (_, _) => { await _c.DeleteTunnel(t); ShowTunnelsPage(); };
            Grid.SetColumn(del, 2); row.Children.Add(del);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Tüneller"), L.T("Kayıtlı tüneller: yerel (ssh -L), uzak (ssh -R) ve SOCKS proxy (ssh -D). Uygulama açıkken arka planda çalışır."), new ScrollViewer { Content = list }));
    }

    private async Task ShowKnown()
    {
        var known = await _c.KnownHosts();
        var list = new StackPanel { Spacing = 8 };
        if (known.Count == 0) list.Children.Add(new TextBlock { Text = L.T("Henüz güvenilen sunucu anahtarı yok."), Foreground = Secondary });
        foreach (var k in known)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = k.Target + (k.Labels.Count > 0 ? "  ·  " + string.Join(", ", k.Labels) : ""), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = k.Fingerprint, FontFamily = new FontFamily("Cascadia Mono, Consolas"), Foreground = Secondary, IsTextSelectionEnabled = true });
            row.Children.Add(text);
            var forget = new Button { Content = L.T("Unut") };
            ToolTipService.SetToolTip(forget, L.T("Bir sonraki bağlantıda anahtar yeniden sorulur."));
            forget.Click += async (_, _) => { await Guard(() => _c.ForgetKnownHost(k)); await ShowKnown(); };
            Grid.SetColumn(forget, 1); row.Children.Add(forget);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Bilinen sunucular"), L.T("Güvendiğin sunucu anahtarları (known_hosts). Anahtar değişirse bağlanmadan önce uyarılırsın."), new ScrollViewer { Content = list }));
    }

    private async Task ShowHistory()
    {
        var history = await _c.History();
        var list = new StackPanel { Spacing = 6 };
        if (history.Count == 0) list.Children.Add(new TextBlock { Text = L.T("Henüz bağlantı yok."), Foreground = Secondary });
        foreach (var h in history)
        {
            var row = new Grid { ColumnSpacing = 8, Padding = new Thickness(12, 8, 12, 8), CornerRadius = new CornerRadius(6), Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"] };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.Children.Add(new TextBlock { Text = $"{h.Label}  ·  {h.Target}", VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis });
            var when = new TextBlock { Text = h.When.ToLocalTime().ToString("dd.MM.yyyy HH:mm"), Foreground = Secondary, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(when, 1); row.Children.Add(when);
            var host = _c.Hosts.FirstOrDefault(x => x.Id == h.HostId);
            var again = new Button { Content = L.T("Bağlan"), IsEnabled = host is not null };
            again.Click += async (_, _) => { if (host is not null) await OpenHost(host); };
            Grid.SetColumn(again, 2); row.Children.Add(again);
            list.Children.Add(row);
        }
        SetPage(Page(L.T("Geçmiş"), L.T("Son bağlantıların (en yenisi üstte)."), new ScrollViewer { Content = list },
            ActionButton(L.T("Temizle"), IconName.Delete, async () => { await Guard(() => _c.ClearHistory()); await ShowHistory(); })));
    }

    // ---- add / edit host ----

    /// <param name="newLabel">A new host's name, filled in (an agent device saved as an SSH host).</param>
    /// <param name="newAddress">A new host's address, filled in.</param>
    private async Task EditHost(CoreHost? existing, string? newLabel = null, string? newAddress = null)
    {
        var protocols = new[] { ("ssh", "SSH"), ("mosh", L.T("Mosh (SSH ile giriş, UDP ile kesintisiz)")), ("telnet", "Telnet"), ("serial", L.T("Seri port")) };
        var protocol = new ComboBox
        {
            Header = L.T("Bağlantı türü"),
            ItemsSource = protocols.Select(p => p.Item2).ToList(),
            SelectedIndex = Math.Max(0, Array.FindIndex(protocols, p => p.Item1 == (existing?.Protocol ?? "ssh"))),
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
        var label = new TextBox { Header = L.T("Ad"), PlaceholderText = "Prod web", Text = existing?.Label ?? newLabel ?? "" };
        var host = new TextBox { Header = L.T("Adres"), PlaceholderText = L.T("sunucu.ornek.com"), Text = existing?.Host ?? newAddress ?? "" };
        var user = new TextBox { Header = L.T("Kullanıcı"), Text = existing?.User ?? "" };
        var port = new NumberBox { Header = "Port", Value = existing?.Port ?? 22, Minimum = 1, Maximum = 65535 };
        var groups = _c.Hosts.Select(h => h.Group).Where(g => !string.IsNullOrWhiteSpace(g)).Distinct().ToList();
        var group = new AutoSuggestBox { Header = L.T("Grup (isteğe bağlı)"), Text = existing?.Group ?? "", PlaceholderText = "Production", ItemsSource = groups };
        var kind = new ComboBox { Header = L.T("Giriş"), ItemsSource = new[] { L.T("Özel anahtar"), L.T("Parola") }, SelectedIndex = existing?.AuthKind == "password" ? 1 : 0, HorizontalAlignment = HorizontalAlignment.Stretch };
        var candidates = _c.Hosts.Where(h => h.Id != existing?.Id).ToList();
        var jumpNames = new List<string> { L.T("Doğrudan bağlan") };
        jumpNames.AddRange(candidates.Select(h => h.Label + L.T(" üzerinden")));
        var jumpIndex = existing?.JumpId is { } j ? candidates.FindIndex(h => h.Id == j) + 1 : 0;
        var jump = new ComboBox { Header = L.T("Atlama sunucusu"), ItemsSource = jumpNames, SelectedIndex = Math.Max(0, jumpIndex), HorizontalAlignment = HorizontalAlignment.Stretch };
        var appKeys = await _c.Keys();
        var keyNames = new List<string> { L.T("Bağlanırken sor / anahtar dosyası") };
        keyNames.AddRange(appKeys.Select(k => k.Label));
        var keyIndex = existing?.KeyId is { } kid ? appKeys.FindIndex(k => k.Id == kid) + 1 : 0;
        var keyChoice = new ComboBox { Header = L.T("Anahtar"), ItemsSource = keyNames, SelectedIndex = Math.Max(0, keyIndex), HorizontalAlignment = HorizontalAlignment.Stretch };
        var identities = await _c.Identities();
        var identityNames = new List<string> { L.T("Yok (bu sunucunun kendi kullanıcısı ve giriş bilgisi)") };
        identityNames.AddRange(identities.Select(i => $"{i.Label} ({i.User})"));
        var identityIndex = existing?.IdentityId is { } iid ? identities.FindIndex(i => i.Id == iid) + 1 : 0;
        var identity = new ComboBox { Header = L.T("Kimlik"), ItemsSource = identityNames, SelectedIndex = Math.Max(0, identityIndex), HorizontalAlignment = HorizontalAlignment.Stretch };
        ToolTipService.SetToolTip(identity, L.T("Seçersen kullanıcı adı ve giriş bilgisi kimlikten gelir."));
        void SyncIdentity()
        {
            var own = identity.SelectedIndex <= 0;
            kind.IsEnabled = keyChoice.IsEnabled = own;
            user.IsEnabled = own;
            if (!own) user.Text = identities[identity.SelectedIndex - 1].User;
        }
        identity.SelectionChanged += (_, _) => SyncIdentity();
        SyncIdentity();
        var startup = new TextBox { Header = L.T("Bağlanınca çalışacak komut (isteğe bağlı)"), Text = existing?.StartupCommand ?? "", PlaceholderText = "cd /var/www && git status", FontFamily = new FontFamily("Cascadia Mono, Consolas") };
        var envText = new TextBox
        {
            Header = L.T("Ortam değişkenleri (her satıra AD=değer)"),
            Text = existing?.Env is { Count: > 0 } env ? string.Join("\r", env.Select(kv => $"{kv.Key}={kv.Value}")) : "",
            PlaceholderText = "LANG=tr_TR.UTF-8",
            AcceptsReturn = true, Height = 80, FontFamily = new FontFamily("Cascadia Mono, Consolas"),
        };
        var agent = new CheckBox { Content = L.T("SSH agent yönlendirme (ssh -A): sunucu, bu bilgisayardaki ssh-agent anahtarlarını kullanabilsin"), IsChecked = existing?.AgentForwarding == true };
        ToolTipService.SetToolTip(agent, L.T("Yalnız güvendiğin sunucularda aç: sunucuda yönetici yetkisi olan biri, bağlantı açıkken agent'taki anahtarlarını kullanabilir."));
        var sessionLog = new CheckBox { Content = L.T("Oturumu kaydet: terminalde görünenler bir metin dosyasına yazılır (Ayarlar → Oturum kayıtları)"), IsChecked = existing?.SessionLog == true };
        var terminalOptions = new Expander
        {
            Header = L.T("Terminal seçenekleri"),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            IsExpanded = !string.IsNullOrEmpty(existing?.StartupCommand) || existing?.Env is { Count: > 0 } || existing?.AgentForwarding == true || existing?.SessionLog == true,
        };
        var optionsPanel = new StackPanel { Spacing = 10 };
        foreach (var e in new UIElement[] { startup, envText, agent, sessionLog }) optionsPanel.Children.Add(e);
        terminalOptions.Content = optionsPanel;
        var error = new TextBlock { Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), TextWrapping = TextWrapping.Wrap };
        // Serial line settings.
        var serialNow = existing?.Serial;
        var serialDevice = new ComboBox { Header = L.T("Seri port"), IsEditable = true, ItemsSource = await _c.SerialPorts(), Text = serialNow?.Device ?? "", PlaceholderText = "COM3", HorizontalAlignment = HorizontalAlignment.Stretch };
        var bauds = new List<string> { "1200", "2400", "4800", "9600", "19200", "38400", "57600", "115200", "230400", "460800", "921600" };
        var baud = new ComboBox { Header = L.T("Hız (baud)"), IsEditable = true, ItemsSource = bauds, Text = (serialNow?.Baud ?? 9600).ToString(), HorizontalAlignment = HorizontalAlignment.Stretch };
        var dataBits = new ComboBox { Header = L.T("Veri bitleri"), ItemsSource = new[] { "8", "7", "6", "5" }, SelectedItem = (serialNow?.DataBits ?? 8).ToString(), HorizontalAlignment = HorizontalAlignment.Stretch };
        var parities = new[] { ("none", L.T("Yok")), ("even", L.T("Çift")), ("odd", L.T("Tek")) };
        var parity = new ComboBox { Header = L.T("Eşlik"), ItemsSource = parities.Select(x => x.Item2).ToList(), SelectedIndex = Math.Max(0, Array.FindIndex(parities, x => x.Item1 == (serialNow?.Parity ?? "none"))), HorizontalAlignment = HorizontalAlignment.Stretch };
        var stopBits = new ComboBox { Header = L.T("Durdurma bitleri"), ItemsSource = new[] { "1", "2" }, SelectedItem = (serialNow?.StopBits ?? 1).ToString(), HorizontalAlignment = HorizontalAlignment.Stretch };
        var flows = new[] { ("none", L.T("Yok")), ("hardware", L.T("Donanım (RTS/CTS)")), ("software", L.T("Yazılım (XON/XOFF)")) };
        var flow = new ComboBox { Header = L.T("Akış denetimi"), ItemsSource = flows.Select(x => x.Item2).ToList(), SelectedIndex = Math.Max(0, Array.FindIndex(flows, x => x.Item1 == (serialNow?.Flow ?? "none"))), HorizontalAlignment = HorizontalAlignment.Stretch };
        var serialPanel = new StackPanel { Spacing = 10 };
        foreach (var e in new UIElement[] { serialDevice, baud, dataBits, parity, stopBits, flow }) serialPanel.Children.Add(e);
        // Telnet logs in inside the terminal; a serial port has no address at all.
        void SyncProtocol()
        {
            var chosenKind = protocols[Math.Max(0, protocol.SelectedIndex)].Item1;
            // Mosh logs in with SSH, so it keeps the login fields (not the jump host: UDP cannot go through it).
            var ssh = chosenKind is "ssh" or "mosh";
            var isSerial = chosenKind == "serial";
            foreach (var e in new UIElement[] { user, identity, kind, keyChoice, startup, envText, agent })
                e.Visibility = ssh ? Visibility.Visible : Visibility.Collapsed;
            jump.Visibility = chosenKind == "ssh" ? Visibility.Visible : Visibility.Collapsed;
            host.Visibility = port.Visibility = isSerial ? Visibility.Collapsed : Visibility.Visible;
            serialPanel.Visibility = isSerial ? Visibility.Visible : Visibility.Collapsed;
            if (chosenKind == "telnet" && port.Value == 22) port.Value = 23;
            if (ssh && port.Value == 23) port.Value = 22;
        }
        protocol.SelectionChanged += (_, _) => SyncProtocol();
        SyncProtocol();
        // The connection method comes first, each with what it does and needs:
        // SSH (nothing installed), the agent (its own install flow) or another protocol.
        var method = BuildMethodChooser(existing?.Protocol);
        var fields = new StackPanel { Spacing = 10 };
        foreach (var e in new UIElement[] { protocol, label, host, serialPanel, user, port, group, identity, kind, keyChoice, jump, terminalOptions }) fields.Children.Add(e);
        var panel = new StackPanel { Spacing = 10, MinWidth = 400 };
        foreach (var e in new UIElement[] { method.View, method.AgentPanel, fields, error }) panel.Children.Add(e);
        var dialog = Dialog(existing is null ? L.T("Yeni sunucu") : L.T("Sunucuyu düzenle"), new ScrollViewer { Content = panel, MaxHeight = 560 }, L.T("Kaydet"));
        void SyncMethod()
        {
            var agentChosen = method.Agent.IsChecked == true;
            fields.Visibility = agentChosen ? Visibility.Collapsed : Visibility.Visible;
            method.AgentPanel.Visibility = agentChosen ? Visibility.Visible : Visibility.Collapsed;
            protocol.Visibility = method.Other.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
            if (method.Ssh.IsChecked == true && protocol.SelectedIndex != 0) protocol.SelectedIndex = 0;
            if (method.Other.IsChecked == true && protocol.SelectedIndex <= 0) protocol.SelectedIndex = 1;
            // The agent is not saved here: it is installed on the server with its own flow.
            dialog.IsPrimaryButtonEnabled = !agentChosen;
        }
        foreach (var choice in new[] { method.Ssh, method.Agent, method.Other }) choice.Checked += (_, _) => SyncMethod();
        protocol.SelectionChanged += (_, _) => { if (protocol.SelectedIndex == 0 && method.Other.IsChecked == true) method.Ssh.IsChecked = true; };
        SyncMethod();
        // AI access: off until the owner turns it on, per host; fixes run after the dialog closes.
        Func<Task>? afterClose = null;
        (UIElement View, Func<CoreHost, Task> Save)? aiEditor = null;
        if (existing is not null)
        {
            aiEditor = BuildAiAccessEditor(existing, dialog, fix => afterClose = fix, () => method.Ssh.IsChecked = true);
            fields.Children.Add(aiEditor.Value.View);
        }
        else
        {
            fields.Children.Add(new TextBlock
            {
                Text = L.T("Yapay zekâ erişimi kapalı başlar: hiçbir yapay zekâ bu sunucuyu göremez. Kaydedip bir kez bağlandıktan sonra Düzenle… → Yapay zekâ erişimi'nden açabilirsin."),
                TextWrapping = TextWrapping.Wrap,
                Foreground = Secondary,
                FontSize = 12,
            });
        }
        dialog.PrimaryButtonClick += async (d, args) =>
        {
            var deferral = args.GetDeferral();
            try
            {
                var chosen = protocols[Math.Max(0, protocol.SelectedIndex)].Item1;
                var ssh = chosen is "ssh" or "mosh";
                if (!ssh && string.IsNullOrWhiteSpace(user.Text)) user.Text = chosen;
                SerialSettings? serialSettings = null;
                if (chosen == "serial")
                {
                    var device = (serialDevice.Text ?? serialDevice.SelectedItem as string ?? "").Trim();
                    if (device.Length == 0) throw new CoreException(L.T("Seri portu seç ya da yaz (ör. COM3)."));
                    if (!int.TryParse((baud.Text ?? baud.SelectedItem as string ?? "").Trim(), out var baudValue)) throw new CoreException(L.T("Hız (baud) bir sayı olmalı."));
                    serialSettings = new SerialSettings(device, baudValue, int.Parse((string)dataBits.SelectedItem), parities[Math.Max(0, parity.SelectedIndex)].Item1,
                        int.Parse((string)stopBits.SelectedItem), flows[Math.Max(0, flow.SelectedIndex)].Item1);
                    // The profile still needs an address; the port is the real target.
                    host.Text = "serial";
                    port.Value = 1;
                }
                var jumpId = chosen == "ssh" && jump.SelectedIndex > 0 ? candidates[jump.SelectedIndex - 1].Id : null;
                var keyId = keyChoice.SelectedIndex > 0 ? appKeys[keyChoice.SelectedIndex - 1].Id : null;
                var authKind = keyId is not null ? "key" : kind.SelectedIndex == 1 ? "password" : "key";
                if (existing is null)
                {
                    await _c.AddHost(label.Text.Trim(), host.Text.Trim(), (int)port.Value, user.Text.Trim(), authKind, jumpId);
                    // The new host is the last one; give it its group.
                    var added = _c.Hosts.LastOrDefault();
                    if (added is not null && !string.IsNullOrWhiteSpace(group.Text))
                        await _c.UpdateHost(added, added.Label, added.Host, added.Port, added.User, added.AuthKind, added.JumpId, group.Text.Trim());
                }
                else
                {
                    await _c.UpdateHost(existing, label.Text.Trim(), host.Text.Trim(), (int)port.Value, user.Text.Trim(), authKind, jumpId, group.Text.Trim());
                }
                var saved = existing is null ? _c.Hosts.LastOrDefault() : _c.Hosts.FirstOrDefault(h => h.Id == existing.Id);
                if (saved is not null && ((saved.Protocol ?? "ssh") != chosen || saved.Serial != serialSettings))
                {
                    await _c.SetHostConnection(saved, chosen, serialSettings);
                    saved = _c.Hosts.FirstOrDefault(h => h.Id == saved.Id) ?? saved;
                }
                var identityId = identity.SelectedIndex > 0 ? identities[identity.SelectedIndex - 1].Id : null;
                if (identityId is null && saved is not null && saved.KeyId != keyId) await _c.SetHostKey(saved, keyId);
                if (saved is not null && saved.IdentityId != identityId) await _c.SetHostIdentity(saved, identityId);
                if (saved is not null)
                {
                    var vars = new Dictionary<string, string>();
                    foreach (var line in envText.Text.Split('\r', '\n'))
                    {
                        var t = line.Trim();
                        if (t.Length == 0 || t.StartsWith('#')) continue;
                        var eq = t.IndexOf('=');
                        if (eq <= 0) throw new CoreException(L.F("Ortam değişkeni AD=değer biçiminde olmalı: {0}", t));
                        vars[t[..eq].Trim()] = t[(eq + 1)..];
                    }
                    var cmd = startup.Text.Trim();
                    var old = saved.Env ?? new Dictionary<string, string>();
                    var changed = (saved.StartupCommand ?? "") != cmd || saved.AgentForwarding != (agent.IsChecked == true)
                        || saved.SessionLog != (sessionLog.IsChecked == true)
                        || old.Count != vars.Count || old.Any(kv => !vars.TryGetValue(kv.Key, out var v) || v != kv.Value);
                    if (changed) await _c.SetHostOptions(saved, cmd.Length == 0 ? null : cmd, vars, agent.IsChecked == true, sessionLog.IsChecked == true);
                }
                // Last, so the host's new protocol and login count for its pre-conditions.
                if (aiEditor is { } ai && saved is not null) await ai.Save(_c.Hosts.FirstOrDefault(h => h.Id == saved.Id) ?? saved);
            }
            catch (CoreException e)
            {
                error.Text = e.Message;
                args.Cancel = true;
            }
            finally { deferral.Complete(); }
        };
        await ShowDialog(dialog);
        RenderHosts();
        if (afterClose is not null) await afterClose();
    }

    // ---- connect ----

    /// <summary>
    /// Windows allows one ContentDialog at a time; a second one (a double
    /// click on a host, a dialog over a dialog) throws inside XAML and closes
    /// the app. Every dialog goes through here and waits its turn.
    /// </summary>
    private readonly SemaphoreSlim _dialogGate = new(1, 1);
    private readonly HashSet<string> _connecting = [];

    private async Task<ContentDialogResult> ShowDialog(ContentDialog dialog, Func<bool>? stillWanted = null)
    {
        await _dialogGate.WaitAsync();
        try
        {
            // A prompt that waited for another dialog may have been answered meanwhile (a notification).
            if (stillWanted is not null && !stillWanted()) return ContentDialogResult.None;
            dialog.XamlRoot ??= Content.XamlRoot;
            return await dialog.ShowAsync();
        }
        catch (Exception e)
        {
            App.LogCrash(e);
            Show(L.T("Pencere açılamadı: ") + e.Message, InfoBarSeverity.Error);
            return ContentDialogResult.None;
        }
        finally { _dialogGate.Release(); }
    }

    public async Task OpenHost(CoreHost host)
    {
        // A second click while this host is still connecting does nothing.
        if (!_connecting.Add(host.Id)) return;
        try { await OpenHostOnce(host); }
        catch (Exception e)
        {
            App.LogCrash(e);
            Show($"{host.Label}: {e.Message}", InfoBarSeverity.Error);
        }
        finally { _connecting.Remove(host.Id); }
    }

    private async Task OpenHostOnce(CoreHost host)
    {
        // Telnet, serial and Mosh hosts have no SSH login to ask for.
        if (!host.IsSsh)
        {
            await Connect(host, new { kind = "password", secret = "", remember = false }, null, askOnCredentialError: false);
            return;
        }
        if (host.CanConnectSilently)
        {
            await Connect(host, new { kind = host.AuthKind, secret = "", remember = false }, null, askOnCredentialError: true);
            return;
        }
        // Nothing saved: this computer's own keys (~/.ssh, the SSH agent) are
        // tried first, like the ssh command; the login is asked only when
        // none of them opens the server.
        await Connect(host, new { kind = "key", secret = "", remember = false }, null, askOnCredentialError: true,
            silentKeyTry: host.AuthKind == "password");
    }

    private async Task Connect(CoreHost host, object auth, string? accept, bool askOnCredentialError, bool silentKeyTry = false)
    {
        try
        {
            var result = await _c.Connect(host, auth, accept);
            if (result.NeedsHostKeyApproval)
            {
                if (await ApproveHostKey(host, result)) await Connect(host, auth, result.Fingerprint, askOnCredentialError, silentKeyTry);
                return;
            }
            if (result.SessionId is { } sid) AddTab(host, sid);
        }
        catch (CoreException e)
        {
            var credential = e.Raw.Contains("no saved credential") || e.Raw.Contains("authentication failed")
                || e.Raw.Contains("private key could not be used") || e.Raw.StartsWith("key file ");
            // After the silent try of this computer's keys only a key-only
            // server's message is worth showing; else the login form opens clean.
            var message = e.Raw.Contains("no saved credential") || (silentKeyTry && !e.Message.StartsWith(CoreClient.KeyOnlyLogin, StringComparison.Ordinal)) ? null : e.Message;
            if (credential && askOnCredentialError) await AskCredentials(host, message);
            else Show($"{host.Label}: {e.Message}", InfoBarSeverity.Error);
        }
    }

    private async Task<bool> ApproveHostKey(CoreHost host, ConnectResult result)
    {
        var changed = result.Status == "hostKeyChanged";
        var panel = new StackPanel { Spacing = 10, MaxWidth = 460 };
        panel.Children.Add(new InfoBar
        {
            IsOpen = true,
            IsClosable = false,
            Severity = changed ? InfoBarSeverity.Error : InfoBarSeverity.Informational,
            Title = changed ? L.T("Bu sunucunun anahtarı değişti") : L.T("Bu sunucuya ilk kez bağlanıyorsun"),
            Message = changed
                ? L.F("Güvendiğin anahtar {0} idi. Sunucuyu yeniden kurmadıysan bağlanma; araya biri girmiş olabilir.", result.Trusted)
                : L.F("{0} anahtarının parmak izi aşağıda. Sunucu yöneticisinden aldığın değerle aynıysa güven.", result.Algorithm),
        });
        panel.Children.Add(new TextBox { Text = result.Fingerprint ?? "", IsReadOnly = true, FontFamily = new FontFamily("Cascadia Mono, Consolas") });
        var dialog = Dialog($"{host.Label} · {host.Target}", panel, changed ? L.T("Yeni anahtara yine de güven") : L.T("Güven ve bağlan"));
        return await ShowDialog(dialog) == ContentDialogResult.Primary;
    }

    private async Task AskCredentials(CoreHost host, string? message)
    {
        var useKey = new RadioButtons { ItemsSource = new[] { L.T("Özel anahtar"), L.T("Parola") }, SelectedIndex = host.AuthKind == "password" ? 1 : 0, MaxColumns = 2 };
        string? keyPath = host.KeyPath;
        var keyPathText = new TextBlock { Text = keyPath ?? L.T("ya da anahtarı aşağıya yapıştır"), Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"], TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        var pick = new Button { Content = L.T("Anahtar dosyası seç…") };
        var key = new TextBox { AcceptsReturn = true, Height = 110, FontFamily = new FontFamily("Cascadia Mono, Consolas"), PlaceholderText = "-----BEGIN OPENSSH PRIVATE KEY-----", TextWrapping = TextWrapping.NoWrap };
        var passphrase = new PasswordBox { PlaceholderText = L.T("Anahtar parolası (varsa)") };
        var password = new PasswordBox { PlaceholderText = L.T("Parola") };
        var remember = new CheckBox { Content = L.T("Windows Kimlik Bilgisi Yöneticisi'nde sakla"), IsChecked = true };
        var installKey = new CheckBox { Content = L.T("Bir dahaki sefere parola sorma (bu bilgisayarın anahtarını sunucuya ekle)"), IsChecked = true };
        var keyRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        keyRow.Children.Add(pick);
        keyRow.Children.Add(keyPathText);
        void Sync()
        {
            var k = useKey.SelectedIndex == 0;
            keyRow.Visibility = k ? Visibility.Visible : Visibility.Collapsed;
            key.Visibility = k && keyPath is null ? Visibility.Visible : Visibility.Collapsed;
            passphrase.Visibility = k ? Visibility.Visible : Visibility.Collapsed;
            password.Visibility = k ? Visibility.Collapsed : Visibility.Visible;
            installKey.Visibility = k ? Visibility.Collapsed : Visibility.Visible;
        }
        useKey.SelectionChanged += (_, _) => Sync();
        pick.Click += async (_, _) =>
        {
            var picker = new FileOpenPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add("*");
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var file = await picker.PickSingleFileAsync();
            if (file is null) return;
            keyPath = file.Path;
            keyPathText.Text = keyPath;
            Sync();
        };
        Sync();
        var panel = new StackPanel { Spacing = 10, MinWidth = 440 };
        if (message is not null) panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Error, Message = message });
        foreach (var e in new UIElement[] { useKey, keyRow, key, passphrase, password, installKey, remember }) panel.Children.Add(e);
        // A server that takes keys only: this computer's key and the one line
        // that puts it on the server (the hosting panel's web console works too).
        var keyOnly = message is not null && message.StartsWith(CoreClient.KeyOnlyLogin, StringComparison.Ordinal);
        KeyMeta? appKey = null;
        if (keyOnly)
        {
            try { appKey = await AppKey(); }
            catch (CoreException e) { Show(e.Message, InfoBarSeverity.Error); }
        }
        if (appKey is not null)
        {
            var line = $"mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '{appKey.PublicKey.Trim()}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys";
            var steps = new StackPanel { Spacing = 8 };
            steps.Children.Add(new TextBlock
            {
                TextWrapping = TextWrapping.Wrap,
                Text = L.T("Bir kez yapılır: aşağıdaki satırı sunucuda çalıştır (sunucu sağlayıcının web konsolundan ya da sunucuya girebilen başka bir kullanıcıyla), sonra \"Bu bilgisayarın anahtarıyla bağlan\"a bas."),
            });
            steps.Children.Add(new TextBox { Text = line, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontFamily = new FontFamily("Cascadia Mono, Consolas") });
            var copy = new Button { Content = L.T("Satırı kopyala") };
            copy.Click += (_, _) =>
            {
                var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
                package.SetText(line);
                Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
                copy.Content = L.T("Kopyalandı");
            };
            steps.Children.Add(copy);
            panel.Children.Insert(1, new Expander { Header = L.T("Bu bilgisayarın anahtarını sunucuya ekle"), Content = steps, IsExpanded = true, HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch });
            useKey.SelectedIndex = 0;
        }
        var dialog = Dialog($"{host.Label} · {host.Target}", panel, L.T("Bağlan"));
        if (appKey is not null) dialog.SecondaryButtonText = L.T("Bu bilgisayarın anahtarıyla bağlan");
        var choice = await ShowDialog(dialog);
        if (choice == ContentDialogResult.Secondary && appKey is not null)
        {
            await _c.SetHostKey(host, appKey.Id);
            var keyed = _c.Hosts.FirstOrDefault(h => h.Id == host.Id) ?? host;
            await Connect(keyed, new { kind = "key", secret = "", remember = false }, null, askOnCredentialError: true);
            return;
        }
        if (choice != ContentDialogResult.Primary) return;
        object auth = useKey.SelectedIndex == 0
            ? new { kind = "key", secret = key.Text, passphrase = passphrase.Password, remember = remember.IsChecked == true, keyPath = string.IsNullOrEmpty(key.Text) ? keyPath : null }
            : new { kind = "password", secret = password.Password, passphrase = (string?)null, remember = remember.IsChecked == true, keyPath = (string?)null, installKey = installKey.IsChecked == true };
        await Connect(host, auth, null, askOnCredentialError: true);
    }

    /// <summary>This computer's own key ("WECOMMANDER &lt;computer&gt;"), made the first time.</summary>
    private async Task<KeyMeta> AppKey()
    {
        var label = "WECOMMANDER " + Environment.MachineName;
        var found = (await _c.Keys()).FirstOrDefault(k => k.Label == label);
        return found ?? (await _c.GenerateKey(label)).First(k => k.Label == label);
    }

    // ---- terminals ----

    /// <summary>Set while picking a host for a split: the next terminal opens in this tab.</summary>
    private (TabPage Page, bool Vertical)? _splitTarget;

    private void AddTab(CoreHost host, string sessionId)
    {
        var view = new Microsoft.UI.Xaml.Controls.WebView2();
        var tab = new TerminalTab(sessionId, host, view);
        tab.Exited = () => { tab.Caption.Text = host.Label + L.T(" (kapandı)"); if (tab.Page is { } p && p.Item is not null) p.Item.Header = p.Title; SyncCommands(); };
        view.GotFocus += (_, _) => { if (tab.Page is { } p) { p.Focused = tab; SyncCommands(); } };
        _c.Register(tab, DispatcherQueue);
        if (!sessionId.StartsWith("share:", StringComparison.Ordinal)) SendPendingCommand(host, tab);
        TutorialTerminalOpened();
        if (_splitTarget is { } target && _tabs.TabItems.Contains(target.Page.Item) && target.Page.Panes.Count < TabPage.MaxPanes)
        {
            _splitTarget = null;
            target.Page.Vertical = target.Vertical;
            AddPane(target.Page, tab);
            _tabs.SelectedItem = target.Page.Item;
        }
        else
        {
            _splitTarget = null;
            var page = new TabPage();
            // The icon is in the header, not an IconSource: a PathIconSource
            // hands its one geometry to every icon the tab makes from it, and
            // WinUI does not let two elements share a geometry.
            var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            var icon = Icons.Make(IconName.Terminal);
            icon.VerticalAlignment = VerticalAlignment.Center;
            header.Children.Add(icon);
            header.Children.Add(new TextBlock { Text = host.Label, VerticalAlignment = VerticalAlignment.Center });
            var item = new TabViewItem
            {
                Header = header,
                Content = page.Root,
                Tag = page,
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(item, host.Label);
            page.Icon = icon;
            page.Item = item;
            AddPane(page, tab);
            _tabs.TabItems.Add(item);
            _tabs.SelectedItem = item;
        }
        Navigate("terminals");
        SyncCommands();
        _ = InitTerminal(tab);
    }

    /// <summary>The selected terminal tab's icon is Bold (only its geometry changes; nothing is added or removed).</summary>
    private void SyncTabIcons()
    {
        try
        {
            foreach (var item in _tabs.TabItems.OfType<TabViewItem>())
                if (item.Tag is TabPage { Icon: { } icon })
                    Icons.SetActive(icon, ReferenceEquals(item, _tabs.SelectedItem));
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void AddPane(TabPage page, TerminalTab tab)
    {
        tab.Page = page;
        tab.Item = page.Item;
        page.Panes.Add(tab);
        page.Focused = tab;
        LayoutPage(page);
    }

    /// <summary>Lays the panes out side by side (or one above the other), each with a small header when split.</summary>
    private void LayoutPage(TabPage page)
    {
        var root = page.Root;
        foreach (var child in root.Children.OfType<Grid>()) child.Children.Clear();
        root.Children.Clear();
        root.RowDefinitions.Clear();
        root.ColumnDefinitions.Clear();
        var split = page.Panes.Count > 1;
        for (var i = 0; i < page.Panes.Count; i++)
        {
            var pane = page.Panes[i];
            if (page.Vertical) root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            else root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var cell = new Grid { Margin = split ? new Thickness(i == 0 || page.Vertical ? 0 : 2, i == 0 || !page.Vertical ? 0 : 2, 0, 0) : new Thickness(0) };
            cell.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            cell.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            if (split)
            {
                var head = new Grid { Padding = new Thickness(8, 2, 2, 2), ColumnSpacing = 4, Background = (Brush)Application.Current.Resources["LayerFillColorDefaultBrush"] };
                head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                head.Children.Add(pane.Caption);
                var close = new Button { Content = Icons.Make(IconName.Close, size: 20), Padding = new Thickness(4), Background = new SolidColorBrush(Microsoft.UI.Colors.Transparent), BorderThickness = new Thickness(0) };
                ToolTipService.SetToolTip(close, L.T("Bu bölmeyi kapat"));
                close.Click += (_, _) => CloseTab(pane);
                Grid.SetColumn(close, 1); head.Children.Add(close);
                cell.Children.Add(head);
            }
            if (pane.View.Parent is Panel old) old.Children.Remove(pane.View);
            Grid.SetRow(pane.View, 1);
            cell.Children.Add(pane.View);
            if (page.Vertical) Grid.SetRow(cell, i); else Grid.SetColumn(cell, i);
            root.Children.Add(cell);
        }
        if (page.Item is not null) page.Item.Header = page.Title;
    }

    private MenuFlyout SplitMenu()
    {
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            if (CurrentPage is not { } page) return;
            foreach (var (vertical, title) in new[] { (false, L.T("Yan yana")), (true, L.T("Alt alta")) })
            {
                var sub = new MenuFlyoutSubItem { Text = title };
                if (Current is { } cur) sub.Items.Add(Item(L.F("Aynı sunucu ({0})", cur.Host.Label), () => Split(page, vertical, cur.Host)));
                if (sub.Items.Count > 0) sub.Items.Add(new MenuFlyoutSeparator());
                foreach (var h in _c.Hosts.OrderBy(h => h.Label, StringComparer.CurrentCultureIgnoreCase).Take(30))
                    sub.Items.Add(Item(h.Label, () => Split(page, vertical, h)));
                menu.Items.Add(sub);
            }
        };
        return menu;
    }

    private MenuFlyout ShareMenu()
    {
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            if (Current is not { Closed: false } tab) return;
            if (tab.Hosting is { } share)
            {
                var allow = new ToggleMenuFlyoutItem { Text = L.T("Misafirler yazabilsin"), IsChecked = share.AllowInput };
                allow.Click += (_, _) => share.AllowInput = allow.IsChecked;
                menu.Items.Add(allow);
                menu.Items.Add(new MenuFlyoutSeparator());
                if (share.Guests.Count == 0) menu.Items.Add(new MenuFlyoutItem { Text = L.T("Henüz izleyen yok"), IsEnabled = false });
                foreach (var (id, email) in share.Guests.ToList())
                    menu.Items.Add(Item(L.F("Çıkar: {0}", email), () => _ = share.KickAsync(id)));
                menu.Items.Add(new MenuFlyoutSeparator());
                menu.Items.Add(Item(L.T("Paylaşmayı durdur"), async () => { await _c.StopSharing(tab); SyncCommands(); Show(L.T("Paylaşım durduruldu."), InfoBarSeverity.Informational); }));
                return;
            }
            menu.Items.Add(Item(L.T("Paylaş: yalnız izlesinler"), () => _ = StartShare(tab, false)));
            menu.Items.Add(Item(L.T("Paylaş: yazabilsinler de"), () => _ = StartShare(tab, true)));
        };
        return menu;
    }

    private async Task StartShare(TerminalTab tab, bool allowInput)
    {
        try
        {
            await _c.StartSharing(tab, allowInput);
            tab.Hosting!.GuestsChanged += () => DispatcherQueue.TryEnqueue(() =>
            {
                SyncCommands();
                Show(L.F("Bu terminali izleyen: {0} kişi.", tab.Hosting?.Guests.Count ?? 0), InfoBarSeverity.Informational);
            });
            SyncCommands();
            Show(L.T("Terminal ekiple paylaşılıyor. Ekiptekiler Sunucular → \"Ortak terminaller\"den katılabilir."), InfoBarSeverity.Success);
        }
        catch (Exception e) when (e is CoreException or GatewayException or System.Net.WebSockets.WebSocketException)
        {
            Show(L.T("Paylaşılamadı: ") + e.Message, InfoBarSeverity.Error);
        }
    }

    /// <summary>Teammates' shared terminals; joining opens a tab here.</summary>
    private async Task ShowShares()
    {
        List<ShareInfo> shares;
        try { shares = await _c.Shares(); }
        catch (GatewayException e) { Show(e.Message, InfoBarSeverity.Error); return; }
        var list = new StackPanel { Spacing = 8, MinWidth = 420 };
        if (shares.Count == 0) list.Children.Add(new TextBlock { Text = L.T("Şu an ekipte paylaşılan terminal yok. Bir terminalde \"Ekiple paylaş\" ile başlatılır."), TextWrapping = TextWrapping.Wrap, Foreground = Secondary });
        var dialog = Dialog(L.T("Ortak terminaller"), list, L.T("Kapat"), L.T("Vazgeç"));
        dialog.PrimaryButtonText = "";
        dialog.CloseButtonText = L.T("Kapat");
        foreach (var s in shares)
        {
            var row = new Grid { ColumnSpacing = 8 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel();
            text.Children.Add(new TextBlock { Text = s.Title, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
            text.Children.Add(new TextBlock { Text = $"{s.HostEmail} · {s.Guests} izleyen", Foreground = Secondary, FontSize = 12 });
            row.Children.Add(text);
            var join = new Button { Content = L.T("Katıl") };
            join.Click += async (_, _) => { dialog.Hide(); await JoinShare(s); };
            Grid.SetColumn(join, 1); row.Children.Add(join);
            list.Children.Add(row);
        }
        await ShowDialog(dialog);
    }

    private async Task JoinShare(ShareInfo info)
    {
        try
        {
            var share = await _c.JoinShare(info);
            var host = new CoreHost("share:" + info.Id, $"{info.Title} · {info.HostEmail}", info.HostEmail, "key", false, null, null, null);
            AddTab(host, "share:" + info.Id);
            var tab = CurrentPage?.Panes.LastOrDefault(p => p.SessionId == "share:" + info.Id);
            if (tab is null) { await share.DisposeAsync(); return; }
            tab.Guest = share;
            share.Output += b64 => DispatcherQueue.TryEnqueue(() => tab.Post(JsonSerializer.Serialize(new { type = "output", data = b64 })));
            share.Ended += reason => DispatcherQueue.TryEnqueue(() =>
            {
                tab.Closed = true;
                tab.Post(JsonSerializer.Serialize(new { type = "text", data = $"\r\n\u001b[90m[{reason}]\u001b[0m\r\n" }));
                tab.Caption.Text = tab.Host.Label + " (bitti)";
                SyncCommands();
            });
        }
        catch (Exception e) when (e is CoreException or GatewayException or System.Net.WebSockets.WebSocketException)
        {
            Show(L.T("Katılamadın: ") + e.Message, InfoBarSeverity.Error);
        }
    }

    private void Split(TabPage page, bool vertical, CoreHost host)
    {
        if (page.Panes.Count >= TabPage.MaxPanes) return;
        _splitTarget = (page, vertical);
        _ = OpenHost(host).ContinueWith(_ => DispatcherQueue.TryEnqueue(() => _splitTarget = null));
    }

    /// <summary>The terminal page (xterm.js in WebView2); typing goes to every pane of a broadcasting tab.</summary>
    private Task InitTerminal(TerminalTab tab) => TerminalSurface.InitAsync(tab, _c, DispatcherQueue, (t, input) =>
    {
        if (t.Page is { Broadcast: true } bp)
            foreach (var pane in bp.Panes) _c.Write(pane, input);
        else
            _c.Write(t, input);
    });

    /// <summary>Closes one terminal; the tab goes when its last pane does.</summary>
    private void CloseTab(TerminalTab tab)
    {
        _c.Close(tab);
        if (tab.Page is { } page)
        {
            page.Panes.Remove(tab);
            if (page.Focused == tab) page.Focused = page.Panes.FirstOrDefault();
            if (page.Panes.Count == 0)
            {
                if (page.Item is not null) _tabs.TabItems.Remove(page.Item);
            }
            else
            {
                if (page.Panes.Count == 1) page.Broadcast = false;
                LayoutPage(page);
            }
        }
        tab.View.Close();
        SyncCommands();
    }

    private void ClosePage(TabPage page)
    {
        foreach (var pane in page.Panes.ToList()) CloseTab(pane);
    }

    // ---- files (SFTP) ----

    // Two-pane mode: this computer's folder on the left, the server on the right.
    private readonly Grid _localPane = new() { Visibility = Visibility.Collapsed };
    private readonly ListView _localList = new() { SelectionMode = ListViewSelectionMode.Extended };
    private readonly TextBox _localPath = new() { VerticalAlignment = VerticalAlignment.Center };
    private readonly AppBarToggleButton _twoPane = new() { Label = L.T("İki panel"), Icon = Icons.Make(IconName.Split), LabelPosition = CommandBarLabelPosition.Collapsed };
    private string _localDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    private void BuildFilesPane()
    {
        _filesPane.Background = (Brush)Application.Current.Resources["LayerFillColorDefaultBrush"];
        _filesPane.BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"];
        _filesPane.BorderThickness = new Thickness(1, 0, 0, 0);
        _filesPane.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        _filesPane.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var remote = new Grid();
        Grid.SetColumn(remote, 1);
        remote.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        remote.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        remote.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var up = new Button { Content = Icons.Make(IconName.ArrowUp, size: 20) };
        ToolTipService.SetToolTip(up, L.T("Üst klasör"));
        up.Click += (_, _) => _ = LoadFiles(_listing?.Parent);
        var refresh = new Button { Content = Icons.Make(IconName.Refresh, size: 20) };
        refresh.Click += (_, _) => _ = LoadFiles(_listing?.Path);
        var upload = new Button { Content = Icons.Make(IconName.Upload, size: 20) };
        ToolTipService.SetToolTip(upload, L.T("Dosya yükle"));
        upload.Click += async (_, _) => await UploadPicked();
        var mkdir = new Button { Content = Icons.Make(IconName.FolderAdd, size: 20) };
        ToolTipService.SetToolTip(mkdir, L.T("Yeni klasör"));
        mkdir.Click += async (_, _) => await NewFolder();
        ToolTipService.SetToolTip(_twoPane, L.T("Bu bilgisayarı yanında göster (yerel ↔ sunucu)"));
        _twoPane.Click += (_, _) => SetTwoPane(_twoPane.IsChecked == true);
        Icons.FollowChecked(_twoPane);
        var head = new Grid { Padding = new Thickness(8), ColumnSpacing = 6 };
        for (var i = 0; i < 6; i++) head.ColumnDefinitions.Add(new ColumnDefinition { Width = i == 1 ? new GridLength(1, GridUnitType.Star) : GridLength.Auto });
        head.Children.Add(up);
        Grid.SetColumn(_filesPath, 1); head.Children.Add(_filesPath);
        Grid.SetColumn(refresh, 2); head.Children.Add(refresh);
        Grid.SetColumn(upload, 3); head.Children.Add(upload);
        Grid.SetColumn(mkdir, 4); head.Children.Add(mkdir);
        Grid.SetColumn(_twoPane, 5); head.Children.Add(_twoPane);
        remote.Children.Add(head);
        Grid.SetRow(_fileList, 1);
        _fileList.DoubleTapped += (_, _) =>
        {
            if (_fileList.SelectedItem is ListViewItem { Tag: RemoteEntry e } && (e.IsFolder || e.Kind == "link")) _ = LoadFiles(e.Path);
        };
        _fileList.AllowDrop = true;
        _fileList.DragOver += (_, e) => e.AcceptedOperation = Windows.ApplicationModel.DataTransfer.DataPackageOperation.Copy;
        _fileList.Drop += async (_, e) =>
        {
            // From the local pane: paths as text, one per line.
            if (e.DataView.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.Text) && !e.DataView.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.StorageItems))
            {
                var text = await e.DataView.GetTextAsync();
                foreach (var path in text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                    if (File.Exists(path)) await Upload(path);
                return;
            }
            if (!e.DataView.Contains(Windows.ApplicationModel.DataTransfer.StandardDataFormats.StorageItems)) return;
            foreach (var item in await e.DataView.GetStorageItemsAsync())
                if (item is Windows.Storage.StorageFile f) await Upload(f.Path);
        };
        remote.Children.Add(_fileList);
        Grid.SetRow(_transfers, 2);
        remote.Children.Add(_transfers);
        _filesPane.Children.Add(remote);
        BuildLocalPane();
        _filesPane.Children.Add(_localPane);
    }

    private void BuildLocalPane()
    {
        _localPane.Width = 340;
        _localPane.BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"];
        _localPane.BorderThickness = new Thickness(0, 0, 1, 0);
        _localPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _localPane.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _localPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var up = new Button { Content = Icons.Make(IconName.ArrowUp, size: 20) };
        ToolTipService.SetToolTip(up, L.T("Üst klasör"));
        up.Click += (_, _) => { if (Directory.GetParent(_localDir) is { } parent) LoadLocal(parent.FullName); };
        _localPath.KeyDown += (_, e) => { if (e.Key == Windows.System.VirtualKey.Enter) LoadLocal(_localPath.Text.Trim()); };
        var head = new Grid { Padding = new Thickness(8), ColumnSpacing = 6 };
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.Children.Add(up);
        Grid.SetColumn(_localPath, 1); head.Children.Add(_localPath);
        _localPane.Children.Add(head);
        Grid.SetRow(_localList, 1);
        _localList.DoubleTapped += (_, _) =>
        {
            if (_localList.SelectedItem is ListViewItem { Tag: FileSystemInfo { } info } && info is DirectoryInfo d) LoadLocal(d.FullName);
        };
        _localList.CanDragItems = true;
        _localList.DragItemsStarting += (_, e) =>
        {
            var paths = e.Items.OfType<ListViewItem>().Select(i => i.Tag).OfType<FileInfo>().Select(f => f.FullName).ToList();
            if (paths.Count == 0) { e.Cancel = true; return; }
            e.Data.SetText(string.Join("\n", paths));
            e.Data.RequestedOperation = Windows.ApplicationModel.DataTransfer.DataPackageOperation.Copy;
        };
        _localList.AllowDrop = true;
        _localList.DragOver += (_, e) =>
        {
            if (e.DataView.Properties.TryGetValue("wc-remote", out _)) e.AcceptedOperation = Windows.ApplicationModel.DataTransfer.DataPackageOperation.Copy;
        };
        _localList.Drop += async (_, e) =>
        {
            if (Current is not { Closed: false } tab || !e.DataView.Properties.TryGetValue("wc-remote", out var value) || value is not string remotePaths) return;
            foreach (var path in remotePaths.Split('\n', StringSplitOptions.RemoveEmptyEntries))
                await DownloadHere(tab, path, path[(path.LastIndexOf('/') + 1)..]);
        };
        _localPane.Children.Add(_localList);
        var send = new Button { Content = L.T("Seçilenleri sunucuya yükle →"), HorizontalAlignment = HorizontalAlignment.Stretch, Margin = new Thickness(8) };
        send.Click += async (_, _) =>
        {
            foreach (var f in _localList.SelectedItems.OfType<ListViewItem>().Select(i => i.Tag).OfType<FileInfo>().ToList())
                await Upload(f.FullName);
        };
        Grid.SetRow(send, 2);
        _localPane.Children.Add(send);
        _fileList.CanDragItems = true;
        _fileList.SelectionMode = ListViewSelectionMode.Extended;
        _fileList.DragItemsStarting += (_, e) =>
        {
            var paths = e.Items.OfType<ListViewItem>().Select(i => i.Tag).OfType<RemoteEntry>().Where(r => !r.IsFolder).Select(r => r.Path).ToList();
            if (paths.Count == 0) { e.Cancel = true; return; }
            e.Data.Properties["wc-remote"] = string.Join("\n", paths);
            e.Data.RequestedOperation = Windows.ApplicationModel.DataTransfer.DataPackageOperation.Copy;
        };
    }

    private void SetTwoPane(bool on)
    {
        _twoPane.IsChecked = on;
        _localPane.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
        _filesPane.Width = on ? 720 : 340;
        if (on) LoadLocal(_localDir);
    }

    private void LoadLocal(string dir)
    {
        _localList.Items.Clear();
        try
        {
            var info = new DirectoryInfo(dir);
            var entries = info.EnumerateFileSystemInfos()
                .Where(e => !e.Attributes.HasFlag(FileAttributes.Hidden) && !e.Attributes.HasFlag(FileAttributes.System))
                .OrderBy(e => e is FileInfo).ThenBy(e => e.Name, StringComparer.CurrentCultureIgnoreCase)
                .Take(2000).ToList();
            _localDir = info.FullName;
            _localPath.Text = _localDir;
            foreach (var e in entries)
            {
                var row = new Grid { ColumnSpacing = 8 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.Children.Add(Icons.Make(e is DirectoryInfo ? IconName.Folder : IconName.File));
                var name = new TextBlock { Text = e.Name, TextTrimming = TextTrimming.CharacterEllipsis };
                Grid.SetColumn(name, 1); row.Children.Add(name);
                var size = new TextBlock { Text = e is FileInfo f ? Size((ulong)f.Length) : "", Foreground = Secondary, FontSize = 12 };
                Grid.SetColumn(size, 2); row.Children.Add(size);
                var item = new ListViewItem { Content = row, Tag = e };
                if (e is FileInfo file)
                {
                    var menu = new MenuFlyout();
                    menu.Items.Add(Item(L.T("Sunucuya yükle →"), () => _ = Upload(file.FullName)));
                    item.ContextFlyout = menu;
                }
                _localList.Items.Add(item);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.Security.SecurityException or ArgumentException)
        {
            _localPath.Text = _localDir;
            _localList.Items.Add(new ListViewItem { Content = new TextBlock { Text = L.T("Klasör açılamadı: ") + e.Message, TextWrapping = TextWrapping.Wrap }, IsEnabled = false });
        }
    }

    /// <summary>Downloads a server file into the folder open in the local pane.</summary>
    private async Task DownloadHere(TerminalTab tab, string remotePath, string name)
    {
        var target = Path.Combine(_localDir, name);
        if (File.Exists(target))
        {
            var dialog = Dialog(L.F("{0} zaten var", name), new TextBlock { Text = L.T("Bu bilgisayardaki dosyanın üzerine yazılsın mı?") }, L.T("Üzerine yaz"));
            if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        }
        await Transfer($"⬇ {name}", id => _c.FilesAction(tab, "files.download", new { sessionId = tab.SessionId, remote = remotePath, local = target, transferId = id }));
        LoadLocal(_localDir);
    }

    private async Task LoadFiles(string? path)
    {
        if (Current is not { Closed: false } tab) return;
        try
        {
            _listing = await _c.ListFiles(tab, path);
            _filesPath.Text = _listing.Path;
            _fileList.Items.Clear();
            foreach (var e in _listing.Entries) _fileList.Items.Add(FileRow(tab, e));
        }
        catch (CoreException e)
        {
            _fileList.Items.Clear();
            _fileList.Items.Add(new ListViewItem { Content = new TextBlock { Text = e.Message, TextWrapping = TextWrapping.Wrap }, IsEnabled = false });
        }
    }

    private ListViewItem FileRow(TerminalTab tab, RemoteEntry e)
    {
        var row = new Grid { ColumnSpacing = 8 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(Icons.Make(e.IsFolder ? IconName.Folder : e.Kind == "link" ? IconName.Link : IconName.File));
        var name = new TextBlock { Text = e.Name, TextTrimming = TextTrimming.CharacterEllipsis };
        Grid.SetColumn(name, 1); row.Children.Add(name);
        var size = new TextBlock { Text = e.IsFolder ? "" : Size(e.Size), Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"], FontSize = 12 };
        Grid.SetColumn(size, 2); row.Children.Add(size);
        var item = new ListViewItem { Content = row, Tag = e };
        ToolTipService.SetToolTip(item, $"{e.Permissions}  {e.Path}");
        var menu = new MenuFlyout();
        if (!e.IsFolder) menu.Items.Add(Item(L.T("İndir…"), () => _ = Download(tab, e)));
        if (!e.IsFolder) menu.Items.Add(Item(L.T("← Açık yerel klasöre indir"), () => { if (_localPane.Visibility != Visibility.Visible) SetTwoPane(true); _ = DownloadHere(tab, e.Path, e.Name); }));
        menu.Items.Add(Item(L.T("Yeniden adlandır…"), () => _ = Rename(tab, e)));
        menu.Items.Add(Item(L.T("Sil"), () => _ = Delete(tab, e)));
        item.ContextFlyout = menu;
        return item;
    }

    private static string Size(ulong n)
    {
        string[] u = ["B", "KB", "MB", "GB", "TB"];
        double v = n; var i = 0;
        while (v >= 1024 && i < u.Length - 1) { v /= 1024; i++; }
        return i == 0 ? $"{n} B" : $"{v:0.#} {u[i]}";
    }

    private static string Join(string dir, string name) => dir.EndsWith('/') ? dir + name : dir + "/" + name;

    private async Task<string?> AskText(string title, string value)
    {
        var box = new TextBox { Text = value, MinWidth = 320 };
        var dialog = Dialog(title, box, L.T("Tamam"));
        return await ShowDialog(dialog) == ContentDialogResult.Primary ? box.Text.Trim() : null;
    }

    private async Task NewFolder()
    {
        if (Current is not { } tab || _listing is null) return;
        var name = await AskText(L.T("Yeni klasör"), "");
        if (string.IsNullOrEmpty(name)) return;
        await Guard(() => _c.FilesAction(tab, "files.mkdir", new { sessionId = tab.SessionId, path = Join(_listing.Path, name) }));
        await LoadFiles(_listing.Path);
    }

    private async Task Rename(TerminalTab tab, RemoteEntry e)
    {
        if (_listing is null) return;
        var name = await AskText(L.T("Yeniden adlandır"), e.Name);
        if (string.IsNullOrEmpty(name) || name == e.Name) return;
        await Guard(() => _c.FilesAction(tab, "files.rename", new { sessionId = tab.SessionId, from = e.Path, to = Join(_listing.Path, name) }));
        await LoadFiles(_listing.Path);
    }

    private async Task Delete(TerminalTab tab, RemoteEntry e)
    {
        var dialog = Dialog($"{e.Name} silinsin mi?", new TextBlock { Text = e.IsFolder ? L.T("Yalnızca boş klasörler silinebilir.") : L.T("Bu işlem geri alınamaz.") }, L.T("Sil"));
        if (await ShowDialog(dialog) != ContentDialogResult.Primary) return;
        await Guard(() => _c.FilesAction(tab, "files.delete", new { sessionId = tab.SessionId, path = e.Path }));
        await LoadFiles(_listing?.Path);
    }

    private async Task Guard(Func<Task> action)
    {
        try { await action(); }
        catch (CoreException e) { Show(e.Message, InfoBarSeverity.Error); }
    }

    private async Task Download(TerminalTab tab, RemoteEntry e)
    {
        var picker = new FileSavePicker { SuggestedFileName = e.Name, SuggestedStartLocation = PickerLocationId.Downloads };
        picker.FileTypeChoices.Add(L.T("Dosya"), [Path.GetExtension(e.Name) is { Length: > 0 } ext ? ext : "."]);
        WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
        var file = await picker.PickSaveFileAsync();
        if (file is null) return;
        await Transfer($"⬇ {e.Name}", id => _c.FilesAction(tab, "files.download", new { sessionId = tab.SessionId, remote = e.Path, local = file.Path, transferId = id }));
    }

    private async Task UploadPicked()
    {
        var picker = new FileOpenPicker();
        picker.FileTypeFilter.Add("*");
        WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
        var files = await picker.PickMultipleFilesAsync();
        foreach (var f in files) await Upload(f.Path);
    }

    private async Task Upload(string local)
    {
        if (Current is not { } tab || _listing is null) return;
        var dir = _listing.Path;
        await Transfer($"⬆ {Path.GetFileName(local)}", id => _c.FilesAction(tab, "files.upload", new { sessionId = tab.SessionId, local, remoteDir = dir, transferId = id }));
        await LoadFiles(dir);
    }

    private async Task Transfer(string label, Func<string, Task> run)
    {
        var id = Guid.NewGuid().ToString();
        var bar = new ProgressBar { Maximum = 1, Value = 0 };
        var row = new StackPanel { Spacing = 2 };
        row.Children.Add(new TextBlock { Text = label, FontSize = 12 });
        row.Children.Add(bar);
        _transfers.Children.Add(row);
        _c.Progress[id] = (done, total) => DispatcherQueue.TryEnqueue(() => { bar.Maximum = Math.Max(1, total); bar.Value = done; });
        try { await run(id); }
        catch (CoreException e) { Show($"{label}: {e.Message}", InfoBarSeverity.Error); }
        finally
        {
            _c.Progress.TryRemove(id, out _);
            _transfers.Children.Remove(row);
        }
    }

    // ---- tunnels ----

    private static string KindLabel(string kind) => kind switch
    {
        "remote" => "Uzak (-R)",
        "dynamic" => "SOCKS (-D)",
        _ => "Yerel (-L)",
    };

    private async Task ShowTunnels()
    {
        if (Current is not { Closed: false } tab) return;
        var list = new StackPanel { Spacing = 6 };
        async Task Render(List<ForwardInfo> forwards)
        {
            list.Children.Clear();
            foreach (var f in forwards)
            {
                var row = new Grid { ColumnSpacing = 8 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.Children.Add(new TextBlock { Text = KindLabel(f.Kind), Foreground = Secondary, VerticalAlignment = VerticalAlignment.Center });
                var text = new TextBlock { Text = $"{f.Local}  →  {f.Remote}", FontFamily = new FontFamily("Cascadia Mono, Consolas"), VerticalAlignment = VerticalAlignment.Center, IsTextSelectionEnabled = true };
                Grid.SetColumn(text, 1); row.Children.Add(text);
                var stop = new Button { Content = L.T("Kapat") };
                stop.Click += async (_, _) => await Render(await _c.StopForward(tab, f.StopId));
                Grid.SetColumn(stop, 2); row.Children.Add(stop);
                list.Children.Add(row);
            }
            await Task.CompletedTask;
        }
        await Render(await _c.Forwards(tab));
        var kind = new RadioButtons { Header = L.T("Tünel türü"), ItemsSource = new[] { "Yerel (-L)", "Uzak (-R)", "SOCKS proxy (-D)" }, SelectedIndex = 0, MaxColumns = 3 };
        var help = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
        var local = new NumberBox { Header = L.T("Bu bilgisayardaki port (0 = boş port)"), Value = 0, Minimum = 0, Maximum = 65535 };
        var localHost = new TextBox { Header = L.T("Bu taraftaki adres"), Text = "127.0.0.1" };
        var remoteHost = new TextBox { Header = L.T("Uzak adres (sunucudan görüldüğü gibi)"), Text = "127.0.0.1" };
        var remotePort = new NumberBox { Header = L.T("Uzak port"), Minimum = 0, Maximum = 65535 };
        var save = new CheckBox { Content = L.T("Bu tüneli kaydet (Tüneller sayfasından ve tepsi simgesinden açılır)") };
        var status = new TextBlock { TextWrapping = TextWrapping.Wrap };
        void Sync()
        {
            switch (kind.SelectedIndex)
            {
                case 1:
                    help.Text = L.T("Sunucu bir port açar; oraya gelen bağlantılar bu bilgisayardaki bir servise (örneğin yerel web sunucun) gelir (ssh -R). Sunucu varsayılan olarak yalnız kendi içinden (localhost) dinler.");
                    local.Header = L.T("Bu bilgisayardaki servis portu");
                    remoteHost.Header = L.T("Sunucunun dinleyeceği adres");
                    remoteHost.Text = remoteHost.Text is "127.0.0.1" or "" ? "localhost" : remoteHost.Text;
                    remotePort.Header = L.T("Sunucunun dinleyeceği port (0 = sunucu seçsin)");
                    localHost.Visibility = Visibility.Visible;
                    remoteHost.Visibility = remotePort.Visibility = Visibility.Visible;
                    break;
                case 2:
                    help.Text = L.T("Bu bilgisayarda bir SOCKS5 proxy açar; tarayıcını ya da bir uygulamayı bu proxy'ye yönlendirirsen trafik sunucunun ağından çıkar (ssh -D). Yalnızca bu bilgisayardan (127.0.0.1) erişilebilir.");
                    local.Header = L.T("Proxy portu (0 = boş port)");
                    localHost.Visibility = remoteHost.Visibility = remotePort.Visibility = Visibility.Collapsed;
                    break;
                default:
                    help.Text = L.T("Bu bilgisayardaki bir portu, sunucunun erişebildiği bir adrese bağlar (ssh -L). Yalnızca bu bilgisayardan (127.0.0.1) erişilebilir.");
                    local.Header = L.T("Bu bilgisayardaki port (0 = boş port)");
                    remoteHost.Header = L.T("Uzak adres (sunucudan görüldüğü gibi)");
                    remoteHost.Text = remoteHost.Text is "localhost" or "" ? "127.0.0.1" : remoteHost.Text;
                    remotePort.Header = L.T("Uzak port");
                    localHost.Visibility = Visibility.Collapsed;
                    remoteHost.Visibility = remotePort.Visibility = Visibility.Visible;
                    break;
            }
        }
        kind.SelectionChanged += (_, _) => Sync();
        Sync();
        var panel = new StackPanel { Spacing = 10, MinWidth = 460 };
        foreach (var e in new UIElement[] { list, kind, help, local, localHost, remoteHost, remotePort, save, status }) panel.Children.Add(e);
        var dialog = Dialog(L.F("Tüneller · {0}", tab.Host.Label), new ScrollViewer { Content = panel, MaxHeight = 600 }, L.T("Tünel aç"), L.T("Kapat"));
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            args.Cancel = true; // stay open to show the list
            var deferral = args.GetDeferral();
            try
            {
                var k = kind.SelectedIndex switch { 1 => "remote", 2 => "dynamic", _ => "local" };
                var request = new TunnelRequest(k, (int)Num(local), remoteHost.Text.Trim(), (int)Num(remotePort), k == "remote" ? localHost.Text.Trim() : null);
                var forwards = await _c.StartForward(tab, request, save.IsChecked == true);
                await Render(forwards);
                var last = forwards.Count > 0 ? forwards[^1] : null;
                status.Text = last is null ? "" : k switch
                {
                    "remote" => L.F("Açıldı: sunucuda {0} → bu bilgisayarda {1}.", last.Local, last.Remote),
                    "dynamic" => L.F("Açıldı: uygulamanda SOCKS5 proxy olarak {0} adresini kullan.", last.Local),
                    _ => L.F("Açıldı: {0} adresine bağlan.", last.Local),
                };
            }
            catch (CoreException e) { status.Text = e.Message; }
            finally { deferral.Complete(); }
        };
        await ShowDialog(dialog);
    }

    private static double Num(NumberBox box) => double.IsNaN(box.Value) ? 0 : box.Value;
}

/// <summary>One terminal tab; output before the page is ready is buffered.</summary>
public sealed class TerminalTab(string sessionId, CoreHost host, Microsoft.UI.Xaml.Controls.WebView2 view)
{
    public string SessionId { get; } = sessionId;
    public CoreHost Host { get; } = host;
    public Microsoft.UI.Xaml.Controls.WebView2 View { get; } = view;
    public TabViewItem? Item { get; set; }
    /// <summary>A27: this terminal is shared with the team (host side).</summary>
    public TerminalShare? Hosting { get; set; }
    /// <summary>A27: a teammate's shared terminal watched here (guest side).</summary>
    public TerminalShare? Guest { get; set; }
    /// <summary>The tab page this terminal is a pane of.</summary>
    public TabPage? Page { get; set; }
    /// <summary>Pane header (host name) shown when a tab is split.</summary>
    public TextBlock Caption { get; } = new() { Text = host.Label, FontSize = 12, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
    /// <summary>Set by the window: runs on the UI thread when the connection closes.</summary>
    public Action? Exited { get; set; }
    public bool Ready { get; set; }
    public bool Closed { get; set; }
    private readonly List<string> _pending = [];

    public void Post(string json)
    {
        if (Ready && View.CoreWebView2 is not null) View.CoreWebView2.PostWebMessageAsString(json);
        else _pending.Add(json);
    }

    public void Flush()
    {
        foreach (var json in _pending) View.CoreWebView2?.PostWebMessageAsString(json);
        _pending.Clear();
    }
}

/// <summary>
/// One tab of the Terminaller section: one terminal, or up to four side by
/// side / one above the other (split view). Typing can go to every pane at
/// once (broadcast).
/// </summary>
public sealed class TabPage
{
    public const int MaxPanes = 4;
    public List<TerminalTab> Panes { get; } = [];
    public TerminalTab? Focused { get; set; }
    public bool Vertical { get; set; }
    public bool Broadcast { get; set; }
    public Grid Root { get; } = new();
    public TabViewItem? Item { get; set; }
    /// <summary>The terminal icon in the tab's header (Bold while the tab is selected).</summary>
    public IconElement? Icon { get; set; }
    public string Title => Panes.Count switch
    {
        0 => "",
        1 => Panes[0].Host.Label + (Panes[0].Closed ? L.T(" (kapandı)") : ""),
        _ => string.Join(" | ", Panes.Select(p => p.Host.Label)),
    };
}
