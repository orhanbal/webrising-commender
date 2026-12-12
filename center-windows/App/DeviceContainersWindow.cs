using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Konteynerler: an agent device's or a shared SSH server's Docker containers,
/// read over the gateway (GET /api/devices/{id}/containers, or
/// /api/ssh-targets/{target_id}/containers: Core/DeviceSubject.cs), grouped by compose project (then
/// "Diğer konteynerler"), troubled ones first. Each row has "Loglar" (its own
/// window) and, for admins and owners, Başlat / Durdur / Yeniden başlat
/// (POST …/containers/action, after a confirmation). Opened next to Süreçler:
/// the device's İzleme card menu, its card under Sunucular and its line in
/// the panel; an SSH server's İzleme card and its card under Sunucular when it
/// is shared. One window per device or server. A server shared read-only
/// (preset "readonly" in /api/ssh-targets) shows a line saying so and no
/// change buttons. Reads every 5 s while the window is shown
/// and not minimized, and stops when it closes. The device's own refusal (no
/// Docker, not Linux) is the empty state; other errors replace the list.
/// Reading, groups, order and the texts are Core/DeviceContainers.cs.
/// </summary>
public sealed class DeviceContainersWindow : Window
{
    private static readonly Dictionary<string, DeviceContainersWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Opens the device's Konteynerler window (a second call brings it forward).</summary>
    public static void OpenFor(string deviceId, string deviceName) => OpenFor(DeviceSubject.Device(deviceId, deviceName));

    /// <summary>Opens the device's or SSH server's Konteynerler window (a second call brings it forward).</summary>
    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new DeviceContainersWindow(subject);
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
    private readonly StackPanel _rows = new();
    private readonly Border _listCard;
    private readonly TextBlock _empty = new() { Margin = new Thickness(12, 12, 12, 12), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Visibility = Visibility.Collapsed };
    private readonly DispatcherQueueTimer _timer;
    private readonly DispatcherQueueTimer _infoTimer;
    private DeviceContainerList? _list;
    private string _shownKey = "";
    private bool _reading, _acting, _dialogOpen, _closed;
    private int _readSeq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x34, 0xD3, 0x99);

    private DeviceContainersWindow(DeviceSubject subject)
    {
        _subject = subject;
        var deviceName = subject.Name;
        Title = DeviceContainers.Title(deviceName);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1000, 720));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = DeviceContainers.Title(deviceName), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        _summary.Foreground = Secondary;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        _readOnly.Foreground = new SolidColorBrush(Warning);
        head.Children.Add(_readOnly);
        head.Children.Add(_notes);
        root.Children.Add(head);

        Grid.SetRow(_info, 1);
        root.Children.Add(_info);

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Refresh();
        tools.Children.Add(_refresh);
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
        _timer.Interval = DeviceContainers.RefreshEvery;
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

    private async Task Refresh()
    {
        if (_reading || _closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Konteynerleri görmek için oturum aç."));
            return;
        }
        _reading = true;
        var seq = ++_readSeq;
        try
        {
            var list = await c.Gateway.ContainersAsync(c.Token, _subject);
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
            if (DeviceContainers.IsDeviceRefusal(e)) ShowEmpty(DeviceContainers.ListError(e, _subject.IsSsh));
            else ShowError(DeviceContainers.ListError(e, _subject.IsSsh));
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

    /// <summary>The device's own answer (no Docker, not Linux) as the screen's empty state.</summary>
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
        if (_list is not { } list) return;
        RenderSummary(list);

        _notes.Children.Clear();
        foreach (var d in list.Daemons)
        {
            if (d.Error.Length > 0) _notes.Children.Add(Note(DeviceContainers.DaemonError(d), Danger));
            if (d.Truncated) _notes.Children.Add(Note(DeviceContainers.TruncatedNote, Warning));
        }

        var groups = DeviceContainers.Group(list);
        // Admins and owners change containers; never on a server shared read-only.
        var isAdmin = _subject.CanChange(DeviceContainers.IsAdmin(App.Current.Me?.Role));
        // Rebuilt only when what is shown changed (an open dialog or a press is never pulled from under the pointer).
        var key = string.Join("\n", groups.SelectMany(g => g.Items.Select(i =>
            $"{g.Title}|{g.Daemon}|{i.Id}|{i.Name}|{i.Image}|{i.State}|{i.Health}|{i.Status}|{i.Ports}|{i.RestartCount}")))
            + $"|{isAdmin}|{_acting}|{list.DockerInstalled}";
        if (key == _shownKey) return;
        _shownKey = key;

        _rows.Children.Clear();
        foreach (var group in groups)
        {
            _rows.Children.Add(new TextBlock
            {
                Text = group.Title,
                FontWeight = FontWeights.SemiBold,
                Margin = new Thickness(12, 12, 12, 4),
                TextTrimming = TextTrimming.CharacterEllipsis,
            });
            foreach (var item in group.Items) _rows.Children.Add(Row(group.Daemon, item, isAdmin));
        }
        _empty.Text = !list.DockerInstalled ? DeviceContainers.NotInstalledFor(_subject.IsSsh) : DeviceContainers.NoContainersFor(_subject.IsSsh);
        _empty.Visibility = groups.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void RenderSummary(DeviceContainerList list)
    {
        _summary.Inlines.Clear();
        if (!list.DockerInstalled)
        {
            _summary.Inlines.Add(new Run { Text = DeviceContainers.ReadAt(list.ObservedAt ?? DateTimeOffset.Now) });
            return;
        }
        _summary.Inlines.Add(new Run { Text = DeviceContainers.SummaryText(list.Summary) });
        foreach (var warning in DeviceContainers.SummaryWarnings(list.Summary))
        {
            _summary.Inlines.Add(new Run { Text = " · " });
            _summary.Inlines.Add(new Run { Text = warning, Foreground = new SolidColorBrush(Warning) });
        }
        _summary.Inlines.Add(new Run { Text = " · " + DeviceContainers.ReadAt(list.ObservedAt ?? DateTimeOffset.Now) });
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
        ContainerTone.Warning => new SolidColorBrush(Warning),
        ContainerTone.Danger => new SolidColorBrush(Danger),
        _ => Secondary,
    };

    private static Border Badge(string text, ContainerTone tone)
    {
        var brush = ToneBrush(tone);
        return new Border
        {
            CornerRadius = new CornerRadius(4),
            BorderBrush = brush,
            BorderThickness = new Thickness(1),
            Padding = new Thickness(6, 1, 6, 2),
            VerticalAlignment = VerticalAlignment.Center,
            Child = new TextBlock { Text = text, FontSize = 11, Foreground = brush },
        };
    }

    private static Button SmallButton(string text) =>
        new() { Content = text, Padding = new Thickness(10, 2, 10, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };

    private UIElement Row(string daemon, DockerContainer c, bool isAdmin)
    {
        var grid = new Grid { Padding = new Thickness(12, 6, 12, 6), ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var text = new StackPanel { Spacing = 1, VerticalAlignment = VerticalAlignment.Center };
        var top = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        top.Children.Add(new TextBlock { Text = c.Name, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true });
        if (c.Image.Length > 0)
        {
            var image = new TextBlock { Text = c.Image, Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 360 };
            ToolTipService.SetToolTip(image, c.Image);
            top.Children.Add(image);
        }
        text.Children.Add(top);
        var detail = DeviceContainers.Detail(c);
        if (detail.Length > 0)
            text.Children.Add(new TextBlock { Text = detail, Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, IsTextSelectionEnabled = true });
        grid.Children.Add(text);

        var badges = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        badges.Children.Add(Badge(DeviceContainers.StateText(c.State), DeviceContainers.StateTone(c.State)));
        if (DeviceContainers.HealthText(c.Health) is { } health)
            badges.Children.Add(Badge(health, DeviceContainers.HealthTone(c.Health)));
        Grid.SetColumn(badges, 1);
        grid.Children.Add(badges);

        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        var logs = SmallButton(L.T("Loglar"));
        logs.Click += (_, _) => Guard(() => DeviceContainerLogsWindow.OpenFor(_subject, daemon, c.Id, c.Name));
        actions.Children.Add(logs);
        foreach (var action in DeviceContainers.ActionsFor(c, isAdmin))
        {
            var button = SmallButton(DeviceContainers.ActionLabel(action));
            button.IsEnabled = !_acting;
            button.Click += async (_, _) =>
            {
                try { await Act(daemon, c, action); }
                catch (Exception e) { App.LogCrash(e); }
            };
            actions.Children.Add(button);
        }
        Grid.SetColumn(actions, 2);
        grid.Children.Add(actions);
        return grid;
    }

    // ---- actions ----

    private async Task Act(string daemon, DockerContainer c, ContainerAction action)
    {
        if (_acting || _dialogOpen || _closed) return;
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = DeviceContainers.ConfirmTitle(action, c.Name),
            Content = new TextBlock { Text = DeviceContainers.ConfirmText(action), TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = DeviceContainers.ActionLabel(action),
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
            var result = await cred.Gateway.ContainerActionAsync(cred.Token, _subject, daemon, c, action);
            Show(DeviceContainers.Done(result), InfoBarSeverity.Success, brief: true);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(DeviceContainers.ActionError(e, _subject.IsSsh), InfoBarSeverity.Error);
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
/// Loglar: one container's last lines (GET …/containers/logs), monospaced and
/// scrolled to the end, with the line count (100 / 300 / 1000), a filter that
/// hides lines without the text, Yenile and Kopyala. One window per container.
/// </summary>
public sealed class DeviceContainerLogsWindow : Window
{
    private static readonly Dictionary<string, DeviceContainerLogsWindow> OpenWindows = new(StringComparer.Ordinal);

    public static void OpenFor(DeviceSubject subject, string daemon, string containerId, string name)
    {
        var key = $"{subject.Key}|{daemon}|{containerId}";
        if (!OpenWindows.TryGetValue(key, out var window))
        {
            window = new DeviceContainerLogsWindow(key, subject, daemon, containerId, name);
            OpenWindows[key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Load();
    }

    private readonly DeviceSubject _subject;
    private readonly string _daemon, _containerId;
    private readonly ComboBox _tail = new() { Width = 120 };
    private readonly TextBox _filter = new() { Width = 260 };
    private readonly Button _refresh = new();
    private readonly Button _copy = new();
    private readonly TextBlock _note = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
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
    private string _raw = "";
    private bool _closed;
    private int _seq;

    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);

    private DeviceContainerLogsWindow(string key, DeviceSubject subject, string daemon, string containerId, string name)
    {
        _subject = subject;
        _daemon = daemon;
        _containerId = containerId;
        Title = DeviceContainers.LogsTitle(name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1000, 680));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 4; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        root.Children.Add(new TextBlock { Text = DeviceContainers.LogsTitle(name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        foreach (var n in DeviceContainers.TailChoices)
            _tail.Items.Add(new ComboBoxItem { Content = L.F("{0} satır", n), Tag = n });
        _tail.SelectedIndex = Array.IndexOf(DeviceContainers.TailChoices, DeviceContainers.DefaultTail);
        _tail.SelectionChanged += (_, _) => _ = Load();
        _filter.PlaceholderText = L.T("Süz (metin içeren satırlar)");
        _filter.TextChanged += (_, _) => Guard(ShowText);
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Load();
        _copy.Content = L.T("Kopyala");
        _copy.Click += (_, _) => Guard(() =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(_text.Text ?? "");
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
        });
        tools.Children.Add(_tail);
        tools.Children.Add(_filter);
        tools.Children.Add(_refresh);
        tools.Children.Add(_copy);
        Grid.SetRow(tools, 1);
        root.Children.Add(tools);

        _note.Text = DeviceContainers.LogsTruncatedNote;
        _note.Foreground = new SolidColorBrush(Warning);
        Grid.SetRow(_note, 2);
        root.Children.Add(_note);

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

    private int Tail => (_tail.SelectedItem as ComboBoxItem)?.Tag is int n ? n : DeviceContainers.DefaultTail;

    private async Task Load()
    {
        if (_closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        // The newest request wins (a new line count while one is in flight): older replies are dropped.
        var seq = ++_seq;
        _refresh.IsEnabled = false;
        try
        {
            var logs = await c.Gateway.ContainerLogsAsync(c.Token, _subject, _daemon, _containerId, Tail);
            if (_closed || seq != _seq) return;
            _raw = logs.Text;
            _error.Visibility = Visibility.Collapsed;
            _note.Visibility = logs.Truncated ? Visibility.Visible : Visibility.Collapsed;
            ShowText();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (!_closed && seq == _seq) ShowError(DeviceContainers.LogsError(e, _subject.IsSsh));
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

    /// <summary>The (filtered) text, scrolled to the newest line.</summary>
    private void ShowText()
    {
        if (_closed) return;
        _text.Text = DeviceContainers.FilterLog(_raw, _filter.Text);
        _scroll.UpdateLayout();
        _scroll.ChangeView(null, _scroll.ScrollableHeight, null, true);
    }
}
