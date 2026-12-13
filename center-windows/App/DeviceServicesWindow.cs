using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Servisler: an agent device's (systemd or Windows) or a shared SSH server's systemd services, read
/// over the gateway (GET /api/devices/{id}/services, or
/// /api/ssh-targets/{target_id}/services: Core/DeviceSubject.cs), failed ones first, with chips (Tümü /
/// Çalışan / Hatalı / Durmuş) and a search box. Each row has "Loglar" (its
/// own window) and, for admins and owners when the agent has root or
/// password-less sudo and the unit is not protected, Başlat / Durdur /
/// Yeniden başlat / Açılışta başlat / Açılışta başlatma (POST
/// …/services/action, after a confirmation). Opened next to Konteynerler:
/// the device's İzleme card menu, its card under Sunucular and its line in
/// the panel; an SSH server's İzleme card and its card under Sunucular when it
/// is shared. One window per device or server. An SSH server reads "Loglar"
/// through /api/ssh-targets/{target_id} like a device; one shared read-only
/// shows a line saying so and no change buttons. Reads every 5 s while the window is shown
/// and not minimized, and stops when it closes. The device's own refusal (no
/// systemd, not Linux) is the empty state; other errors replace the list.
/// Reading, filters, order and the texts are Core/DeviceServices.cs.
/// </summary>
public sealed class DeviceServicesWindow : Window
{
    private static readonly Dictionary<string, DeviceServicesWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Opens the device's Servisler window (a second call brings it forward).</summary>
    public static void OpenFor(string deviceId, string deviceName, string? platform = null) => OpenFor(DeviceSubject.Device(deviceId, deviceName, platform));

    /// <summary>Opens the device's or SSH server's Servisler window (a second call brings it forward).</summary>
    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new DeviceServicesWindow(subject);
            OpenWindows[subject.Key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        window.Resume();
    }

    private DeviceSubject _subject;
    private readonly TextBlock _readOnly = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, Text = DeviceSubject.ReadOnlyNote };
    private readonly TextBlock _summary = new() { VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap };
    private readonly StackPanel _notes = new() { Spacing = 2 };
    private readonly TextBlock _error = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, IsTextSelectionEnabled = true };
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false };
    private readonly Button _refresh = new();
    private readonly TextBox _search = new() { MinWidth = 220, MaxWidth = 320, VerticalAlignment = VerticalAlignment.Center };
    private readonly StackPanel _rows = new();
    private readonly Border _listCard;
    private readonly TextBlock _empty = new() { Margin = new Thickness(12, 12, 12, 12), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Visibility = Visibility.Collapsed };
    private readonly DispatcherQueueTimer _timer;
    private readonly DispatcherQueueTimer _infoTimer;
    private DeviceServiceList? _list;
    private ServiceFilter _filter = ServiceFilter.All;
    private string _shownKey = "";
    private bool _reading, _acting, _dialogOpen, _closed;
    private int _readSeq;

    /// <summary>A Windows device: its platform says so, or its list does (start types and wording differ).</summary>
    private bool IsWindows => _subject.IsWindows || _list?.IsWindows == true;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Transition = ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x34, 0xD3, 0x99);
    private static readonly Windows.UI.Color MutedSuccess = ColorHelper.FromArgb(255, 0x86, 0xB8, 0xA4);

    private DeviceServicesWindow(DeviceSubject subject)
    {
        _subject = subject;
        var deviceName = subject.Name;
        Title = DeviceServices.Title(deviceName);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1040, 740));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = DeviceServices.Title(deviceName), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        _summary.Foreground = Secondary;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        _readOnly.Foreground = new SolidColorBrush(Warning);
        head.Children.Add(_readOnly);
        head.Children.Add(_notes);
        root.Children.Add(head);

        Grid.SetRow(_info, 1);
        root.Children.Add(_info);

        // Yenile, the chips (one always on) and the search box.
        var tools = new Grid { ColumnSpacing = 12 };
        tools.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        tools.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        tools.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var left = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Refresh();
        _refresh.Margin = new Thickness(0, 0, 6, 0);
        left.Children.Add(_refresh);
        var chips = new List<(ToggleButton Chip, ServiceFilter Filter)>();
        foreach (var filter in Enum.GetValues<ServiceFilter>())
        {
            var chip = new ToggleButton { Content = DeviceServices.FilterName(filter), IsChecked = filter == _filter, Padding = new Thickness(12, 4, 12, 5), VerticalAlignment = VerticalAlignment.Center };
            chips.Add((chip, filter));
            left.Children.Add(chip);
            chip.Click += (_, _) => Guard(() =>
            {
                foreach (var (c, f) in chips) c.IsChecked = f == filter;
                if (_filter == filter) return;
                _filter = filter;
                Render();
            });
        }
        tools.Children.Add(left);
        _search.PlaceholderText = L.T("Servis adı veya açıklama ara");
        _search.TextChanged += (_, _) => Guard(Render);
        Grid.SetColumn(_search, 2);
        tools.Children.Add(_search);
        Grid.SetRow(tools, 2);
        root.Children.Add(tools);

        _error.Foreground = new SolidColorBrush(Danger);
        Grid.SetRow(_error, 3);
        root.Children.Add(_error);

        var body = new StackPanel();
        body.Children.Add(_rows);
        _empty.Foreground = Secondary;
        body.Children.Add(_empty);
        _listCard = new Border
        {
            Child = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto },
            CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
            Visibility = Visibility.Collapsed,
        };
        Grid.SetRow(_listCard, 4);
        root.Children.Add(_listCard);
        Content = root;

        _timer = DispatcherQueue.CreateTimer();
        _timer.Interval = DeviceServices.RefreshEvery;
        _timer.Tick += (_, _) =>
        {
            // Hidden or minimized: no reads until it is on screen again.
            if (OnScreen) _ = Refresh();
        };
        _infoTimer = DispatcherQueue.CreateTimer();
        _infoTimer.Interval = TimeSpan.FromSeconds(4);
        _infoTimer.IsRepeating = false;
        _infoTimer.Tick += (_, _) => { if (!_closed) _info.IsOpen = false; };
        VisibilityChanged += (_, e) => Guard(() =>
        {
            if (e.Visible) Resume();
            else _timer.Stop();
        });
        Closed += (_, _) =>
        {
            _closed = true;
            _timer.Stop();
            _infoTimer.Stop();
            OpenWindows.Remove(_subject.Key);
        };
        ShowReadOnly();
        if (subject.IsSsh) _ = LoadPreset();
    }

    /// <summary>An SSH server: whether it is shared read-only (/api/ssh-targets), so the change buttons are hidden up front.</summary>
    private async Task LoadPreset()
    {
        if (App.Current.Credentials() is not { } c) return;
        try
        {
            var target = (await c.Gateway.SshTargetsAsync(c.Token)).FirstOrDefault(t => t.TargetId == _subject.Id);
            if (_closed || target is null) return;
            SetSubject(_subject.WithPreset(target.Preset));
        }
        catch (Exception e)
        {
            // Not known: the buttons stay and the server refuses a change (readonly_preset).
            if (e is not GatewayException) App.LogCrash(e);
        }
    }

    private void SetSubject(DeviceSubject subject)
    {
        if (_closed || subject == _subject) return;
        _subject = subject;
        ShowReadOnly();
        Render();
    }

    private void ShowReadOnly() => _readOnly.Visibility = _subject.ReadOnly ? Visibility.Visible : Visibility.Collapsed;

    private bool OnScreen =>
        !_closed && AppWindow.IsVisible
        && AppWindow.Presenter is not Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized };

    /// <summary>Reads now and every 5 s after.</summary>
    private void Resume()
    {
        if (_closed) return;
        if (!_timer.IsRunning) _timer.Start();
        _ = Refresh();
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private static StackPanel IconText(IconName icon, string text)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        panel.Children.Add(Icons.Make(icon, size: 14));
        panel.Children.Add(new TextBlock { Text = text });
        return panel;
    }

    // ---- reading ----

    private string? _thisDeviceId;
    private bool _installingHelper;

    /// <summary>The device is this Windows computer (its agent's pairing names it).</summary>
    private bool IsThisPc => IsWindows && !_subject.IsSsh
        && string.Equals(_thisDeviceId ??= App.Current.ThisDeviceId ?? "", _subject.Id, StringComparison.OrdinalIgnoreCase);

    private Button InstallHelperButton()
    {
        var button = new Button { Content = AdminHelper.OfferAccept, IsEnabled = !_installingHelper, Margin = new Thickness(0, 4, 0, 0) };
        button.Click += async (_, _) =>
        {
            if (_installingHelper) return;
            _installingHelper = true;
            button.IsEnabled = false;
            try
            {
                if (await App.Current.SetAdminHelperInstalledAsync(true) is { } why) Show(why, InfoBarSeverity.Error);
                else
                {
                    App.Current.Settings.AdminHelperOfferAnswered = true;
                    App.Current.SaveSettings();
                }
            }
            catch (Exception e) { App.LogCrash(e); Show(e.Message, InfoBarSeverity.Error); }
            finally { _installingHelper = false; }
            _shownKey = "";
            await Refresh();
        };
        return button;
    }

    private async Task Refresh()
    {
        if (_reading || _closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Servisleri görmek için oturum aç."));
            return;
        }
        _reading = true;
        var seq = ++_readSeq;
        try
        {
            var list = await c.Gateway.ServicesAsync(c.Token, _subject);
            if (_closed || seq != _readSeq) return;
            _list = list;
            _error.Visibility = Visibility.Collapsed;
            _listCard.Visibility = Visibility.Visible;
            Render();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _readSeq) return;
            if (DeviceServices.IsDeviceRefusal(e)) ShowEmpty(DeviceServices.ListError(e, _subject.IsSsh));
            else ShowError(DeviceServices.ListError(e, _subject.IsSsh));
        }
        finally { _reading = false; }
    }

    /// <summary>An error instead of the list: nothing old stays on screen as if it were current.</summary>
    private void ShowError(string text)
    {
        _list = null;
        _shownKey = "";
        _error.Text = text;
        _error.Visibility = Visibility.Visible;
        _listCard.Visibility = Visibility.Collapsed;
        _notes.Children.Clear();
        _summary.Text = L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
    }

    /// <summary>The device's own answer (no systemd, not Linux) as the screen's empty state.</summary>
    private void ShowEmpty(string text)
    {
        _list = null;
        _shownKey = "";
        _error.Visibility = Visibility.Collapsed;
        _notes.Children.Clear();
        _rows.Children.Clear();
        _empty.Text = text;
        _empty.Visibility = Visibility.Visible;
        _listCard.Visibility = Visibility.Visible;
        _summary.Text = L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
    }

    // ---- list ----

    private void Render()
    {
        if (_closed || _list is not { } list) return;
        RenderSummary(list);

        _notes.Children.Clear();
        if (list.Truncated) _notes.Children.Add(Note(DeviceServices.TruncatedNote, Warning));
        if (!list.CanChange && !_subject.ReadOnly)
        {
            // This computer: the Yönetici yardımcısı can be installed from here (one UAC prompt).
            if (IsThisPc)
            {
                _notes.Children.Add(Note(DeviceServices.ThisPcNoPrivilegeNote, Warning));
                _notes.Children.Add(InstallHelperButton());
            }
            else _notes.Children.Add(Note(DeviceServices.NoPrivilegeNoteFor(_subject.IsSsh, IsWindows), Warning));
        }

        var query = _search.Text ?? "";
        var items = DeviceServices.Visible(list.Items, _filter, query);
        // Admins and owners change services; never on a server shared read-only.
        var isAdmin = _subject.CanChange(DeviceServices.IsAdmin(App.Current.Me?.Role));
        var now = DateTimeOffset.UtcNow;
        // Rebuilt only when what is shown changed (an open dialog or a press is never pulled from under the pointer).
        var key = string.Join("\n", items.Select(s =>
            $"{s.Unit}|{s.Description}|{s.ActiveState}|{s.SubState}|{s.UnitFileState}|{s.Protected}|{DeviceServices.Detail(s, now)}"))
            + $"|{isAdmin}|{_acting}|{list.Privilege}|{IsWindows}|{_filter}|{query}";
        if (key == _shownKey) return;
        _shownKey = key;

        _rows.Children.Clear();
        foreach (var item in items) _rows.Children.Add(Row(item, isAdmin, list.Privilege, now));
        _empty.Text = list.Items.Count == 0 ? DeviceServices.NoServicesFor(_subject.IsSsh) : DeviceServices.NoMatches;
        _empty.Visibility = items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void RenderSummary(DeviceServiceList list)
    {
        _summary.Inlines.Clear();
        _summary.Inlines.Add(new Run { Text = DeviceServices.SummaryText(list.Summary) });
        if (DeviceServices.FailedText(list.Summary) is { } failed)
        {
            _summary.Inlines.Add(new Run { Text = " · " });
            _summary.Inlines.Add(new Run { Text = failed, Foreground = new SolidColorBrush(Danger) });
        }
        _summary.Inlines.Add(new Run { Text = " · " + DeviceServices.ReadAt(list.ObservedAt ?? DateTimeOffset.Now) });
    }

    private static TextBlock Note(string text, Windows.UI.Color color) => new()
    {
        Text = text,
        TextWrapping = TextWrapping.Wrap,
        IsTextSelectionEnabled = true,
        Foreground = new SolidColorBrush(color),
    };

    private static Brush ToneBrush(ContainerTone tone) => tone switch
    {
        ContainerTone.Success => new SolidColorBrush(Success),
        ContainerTone.Warning => new SolidColorBrush(Transition),
        ContainerTone.Danger => new SolidColorBrush(Danger),
        _ => Secondary,
    };

    private static Border Badge(string text, Brush brush) => new()
    {
        CornerRadius = new CornerRadius(4),
        BorderBrush = brush,
        BorderThickness = new Thickness(1),
        Padding = new Thickness(6, 1, 6, 2),
        VerticalAlignment = VerticalAlignment.Center,
        Child = new TextBlock { Text = text, FontSize = 11, Foreground = brush },
    };

    private static Button SmallButton(string text) =>
        new() { Content = text, Padding = new Thickness(10, 2, 10, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };

    private UIElement Row(SystemdService s, bool isAdmin, string privilege, DateTimeOffset now)
    {
        var grid = new Grid { Padding = new Thickness(12, 6, 12, 6), ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var text = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        var top = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var name = new TextBlock { Text = s.ShortName, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true };
        ToolTipService.SetToolTip(name, s.Unit);
        top.Children.Add(name);
        if (s.Description.Length > 0)
        {
            var description = new TextBlock { Text = s.Description, Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 380 };
            ToolTipService.SetToolTip(description, s.Description);
            top.Children.Add(description);
        }
        text.Children.Add(top);
        var detail = DeviceServices.Detail(s, now);
        if (detail.Length > 0)
            text.Children.Add(new TextBlock { Text = detail, Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true });
        grid.Children.Add(text);

        var badges = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        var stateBrush = DeviceServices.IsActiveIdle(s) ? new SolidColorBrush(MutedSuccess) : ToneBrush(DeviceServices.StateTone(s));
        badges.Children.Add(Badge(DeviceServices.StateText(s), stateBrush));
        if (DeviceServices.UnitFileText(s.UnitFileState, IsWindows) is { } boot)
            badges.Children.Add(Badge(boot, Secondary));
        if (s.Protected)
            badges.Children.Add(Badge(DeviceServices.ProtectedText, new SolidColorBrush(Warning)));
        Grid.SetColumn(badges, 1);
        grid.Children.Add(badges);

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        var logs = SmallButton(L.T("Loglar"));
        logs.Click += (_, _) => Guard(() => DeviceServiceLogsWindow.OpenFor(_subject, s.Unit));
        actions.Children.Add(logs);
        foreach (var action in DeviceServices.ActionsFor(s, isAdmin, privilege))
        {
            var button = SmallButton(DeviceServices.ActionLabel(action, IsWindows));
            button.IsEnabled = !_acting;
            button.Click += async (_, _) =>
            {
                try { await Act(s, action); }
                catch (Exception e) { App.LogCrash(e); }
            };
            actions.Children.Add(button);
        }
        Grid.SetColumn(actions, 2);
        grid.Children.Add(actions);
        return grid;
    }

    // ---- actions ----

    private async Task Act(SystemdService s, ServiceAction action)
    {
        if (_acting || _dialogOpen || _closed) return;
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = DeviceServices.ConfirmTitle(action, s.Unit, IsWindows),
            Content = new TextBlock { Text = DeviceServices.ConfirmText(action, IsWindows), TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = DeviceServices.ActionLabel(action, IsWindows),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        ContentDialogResult answer;
        _dialogOpen = true;
        try { answer = await dialog.ShowAsync(); }
        catch (Exception) { return; }
        finally { _dialogOpen = false; }
        if (answer != ContentDialogResult.Primary || _closed) return;
        if (App.Current.Credentials() is not { } cred) { Show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        _acting = true;
        Render();
        try
        {
            var result = await cred.Gateway.ServiceActionAsync(cred.Token, _subject, s, action);
            Show(DeviceServices.Done(result, IsWindows), InfoBarSeverity.Success, brief: true);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(DeviceServices.ActionError(e, _subject.IsSsh), InfoBarSeverity.Error);
            // Shared read-only after all: no more change buttons.
            if (_subject.IsSsh && DeviceSubject.IsReadOnlyRefusal(e)) SetSubject(_subject with { ReadOnly = true });
        }
        finally
        {
            _acting = false;
            if (!_closed)
            {
                Render();
                await Refresh();
            }
        }
    }

    private void Show(string text, InfoBarSeverity severity, bool brief = false)
    {
        if (_closed) return;
        _infoTimer.Stop();
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
        if (brief) _infoTimer.Start();
    }
}

/// <summary>
/// Loglar: one unit's journal, or a Windows service's Event Log lines (GET {device or SSH server}/services/logs), oldest at the top and
/// scrolled to the end, with the time window (15 dk / 1 saat / 24 saat /
/// 7 gün), the level (Tümü / Hata / Uyarı ve üstü), a filter that hides lines
/// without the text, Yenile and Kopyala. Errors red, warnings orange; folded
/// repeats at the top. One window per unit.
/// </summary>
public sealed class DeviceServiceLogsWindow : Window
{
    private static readonly Dictionary<string, DeviceServiceLogsWindow> OpenWindows = new(StringComparer.Ordinal);

    public static void OpenFor(DeviceSubject subject, string unit)
    {
        var key = $"{subject.Key}|{unit}";
        if (!OpenWindows.TryGetValue(key, out var window))
        {
            window = new DeviceServiceLogsWindow(key, subject, unit);
            OpenWindows[key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Load();
    }

    private readonly DeviceSubject _subject;
    private readonly string _unit;
    private readonly ComboBox _since = new() { Width = 140 };
    private readonly ComboBox _level = new() { Width = 160 };
    private readonly TextBox _filter = new() { Width = 240 };
    private readonly Button _refresh = new();
    private readonly Button _copy = new();
    private readonly StackPanel _notes = new() { Spacing = 2 };
    private readonly TextBlock _error = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, IsTextSelectionEnabled = true };
    private readonly TextBlock _text = new()
    {
        FontFamily = new FontFamily("Cascadia Mono, Consolas"),
        FontSize = 12,
        IsTextSelectionEnabled = true,
        TextWrapping = TextWrapping.NoWrap,
        Margin = new Thickness(12, 10, 12, 10),
    };
    private readonly ScrollViewer _scroll;
    private ServiceLogs? _logs;
    private bool _closed;
    private int _seq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Orange = ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C);

    /// <summary>The platform that picks the logs' title: an SSH server is Linux.</summary>
    private static string? LogsPlatform(DeviceSubject subject) => subject.IsSsh ? "linux" : subject.Platform;

    private DeviceServiceLogsWindow(string key, DeviceSubject subject, string unit)
    {
        _subject = subject;
        _unit = unit;
        Title = DeviceServices.LogsTitle(unit, LogsPlatform(subject));
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1040, 700));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 4; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = DeviceServices.LogsTitle(unit, LogsPlatform(subject)), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        if (DeviceServices.LogsSubtitle(unit, LogsPlatform(subject)) is { } subtitle)
            head.Children.Add(new TextBlock { Text = subtitle, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        root.Children.Add(head);

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        foreach (var minutes in DeviceServices.SinceChoices)
            _since.Items.Add(new ComboBoxItem { Content = DeviceServices.SinceLabel(minutes), Tag = minutes });
        _since.SelectedIndex = Array.IndexOf(DeviceServices.SinceChoices, DeviceServices.DefaultSinceMinutes);
        _since.SelectionChanged += (_, _) => _ = Load();
        foreach (var level in DeviceServices.LevelChoices)
            _level.Items.Add(new ComboBoxItem { Content = DeviceServices.LevelLabel(level), Tag = level ?? "" });
        _level.SelectedIndex = 0;
        _level.SelectionChanged += (_, _) => _ = Load();
        _filter.PlaceholderText = L.T("Süz (metin içeren satırlar)");
        _filter.TextChanged += (_, _) => Guard(ShowText);
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Load();
        _copy.Content = L.T("Kopyala");
        _copy.Click += (_, _) => Guard(() =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(DeviceServices.LogText(Shown()));
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
        });
        tools.Children.Add(_since);
        tools.Children.Add(_level);
        tools.Children.Add(_filter);
        tools.Children.Add(_refresh);
        tools.Children.Add(_copy);
        Grid.SetRow(tools, 1);
        root.Children.Add(tools);

        Grid.SetRow(_notes, 2);
        root.Children.Add(_notes);

        _error.Foreground = new SolidColorBrush(Danger);
        Grid.SetRow(_error, 3);
        root.Children.Add(_error);

        _scroll = new ScrollViewer
        {
            Content = _text,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Auto,
        };
        var card = new Border
        {
            Child = _scroll,
            CornerRadius = new CornerRadius(8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
        };
        Grid.SetRow(card, 4);
        root.Children.Add(card);
        Content = root;

        Closed += (_, _) =>
        {
            _closed = true;
            OpenWindows.Remove(key);
        };
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private static StackPanel IconText(IconName icon, string text)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        panel.Children.Add(Icons.Make(icon, size: 14));
        panel.Children.Add(new TextBlock { Text = text });
        return panel;
    }

    private int SinceMinutes => (_since.SelectedItem as ComboBoxItem)?.Tag is int n ? n : DeviceServices.DefaultSinceMinutes;

    private string? Level => (_level.SelectedItem as ComboBoxItem)?.Tag is string s && s.Length > 0 ? s : null;

    private async Task Load()
    {
        if (_closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        // The newest request wins (a new window or level while one is in flight): older replies are dropped.
        var seq = ++_seq;
        _refresh.IsEnabled = false;
        try
        {
            var logs = await c.Gateway.ServiceLogsAsync(c.Token, _subject, _unit, SinceMinutes, Level);
            if (_closed || seq != _seq) return;
            _logs = logs;
            _error.Visibility = Visibility.Collapsed;
            ShowNotes(logs);
            ShowText();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (!_closed && seq == _seq)
            {
                // A refusal (system logs off on the agent) is the device's own sentence;
                // an SSH server not found / its computer offline is mapped to the SSH sentences.
                _logs = null;
                _notes.Children.Clear();
                _text.Inlines.Clear();
                ShowError(DeviceServices.LogsError(e, _subject.IsSsh));
            }
        }
        finally
        {
            if (!_closed && seq == _seq) _refresh.IsEnabled = true;
        }
    }

    private void ShowError(string text)
    {
        _error.Text = text;
        _error.Visibility = Visibility.Visible;
    }

    /// <summary>Folded repeats, "Daha eski kayıtlar gösterilmiyor." and the device's limitations.</summary>
    private void ShowNotes(ServiceLogs logs)
    {
        _notes.Children.Clear();
        foreach (var repeat in logs.Repeated)
            _notes.Children.Add(new TextBlock { Text = DeviceServices.RepeatText(repeat), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, FontSize = 12 });
        if (logs.Truncated)
            _notes.Children.Add(new TextBlock { Text = DeviceServices.LogsTruncatedNote, TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(Warning) });
        foreach (var limitation in logs.Limitations)
            _notes.Children.Add(new TextBlock { Text = limitation, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, FontSize = 11, Foreground = Secondary });
    }

    private List<ServiceLogEntry> Shown() => _logs is { } logs ? DeviceServices.FilterLog(logs.Entries, _filter.Text) : [];

    /// <summary>The (filtered) lines, coloured by level, scrolled to the newest one.</summary>
    private void ShowText()
    {
        if (_closed) return;
        _text.Inlines.Clear();
        if (_logs is null) return;
        var lines = Shown();
        if (lines.Count == 0)
        {
            _text.Inlines.Add(new Run { Text = DeviceServices.NoLogLines, Foreground = Secondary });
            return;
        }
        var now = DateTimeOffset.Now;
        for (var i = 0; i < lines.Count; i++)
        {
            if (i > 0) _text.Inlines.Add(new LineBreak());
            var run = new Run { Text = DeviceServices.LogLine(lines[i], now) };
            switch (DeviceServices.LevelTone(lines[i].Level))
            {
                case ContainerTone.Danger: run.Foreground = new SolidColorBrush(Danger); break;
                case ContainerTone.Warning: run.Foreground = new SolidColorBrush(Orange); break;
            }
            _text.Inlines.Add(run);
        }
        _scroll.UpdateLayout();
        _scroll.ChangeView(null, _scroll.ScrollableHeight, null, true);
    }
}
