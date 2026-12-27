using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Test ortamları: the workspace's sandboxes on one agent device, read over the
/// gateway (GET /api/devices/{id}/sandboxes). Each card shows the template,
/// internet, who made it, the CPU / memory / disk limits and the autonomy
/// switch (admins; after a confirmation). Başlat / Durdur for operators,
/// Sıfırla / Sil for admins, each after a confirmation whose click is the
/// approval of that one action; "Yeni test ortamı" (admins) asks for the name,
/// template, size, internet and disk. A device without the sandbox service
/// shows the one command its owner runs to turn it on; a Windows or macOS
/// device also offers "Bu cihazda kur" (admins, after a confirmation), whose
/// task is followed every 10 s and remembered per device while the app runs,
/// so closing and reopening the window goes on waiting. Opened next to
/// Konteynerler for Linux, Windows and macOS devices and devices that report
/// the "sandbox" capability (online devices only). One window per device. Reads every 10 s
/// while it is shown and not minimized. Reading and the texts are
/// Core/DeviceSandboxes.cs (the web panel's texts).
/// </summary>
public sealed class DeviceSandboxesWindow : Window
{
    private static readonly Dictionary<string, DeviceSandboxesWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>The one-click install started on each device, kept while the app runs (a reopened window goes on following it).</summary>
    private static readonly Dictionary<string, SandboxInstallTask> Installs = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Opens the device's Test ortamları window (a second call brings it forward).</summary>
    public static void OpenFor(string deviceId, string deviceName, string? platform)
    {
        if (!OpenWindows.TryGetValue(deviceId, out var window))
        {
            window = new DeviceSandboxesWindow(deviceId, deviceName, platform);
            OpenWindows[deviceId] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        window.Resume();
    }

    private readonly string _deviceId, _deviceName;
    private readonly string? _platform;
    private readonly TextBlock _summary = new() { VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap };
    private readonly TextBlock _error = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, IsTextSelectionEnabled = true };
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false };
    private readonly Button _refresh = new();
    private readonly Button _create = new() { Visibility = Visibility.Collapsed };
    private readonly StackPanel _body = new() { Spacing = 10 };
    private readonly ScrollViewer _scroll;
    private readonly DispatcherQueueTimer _timer;
    private readonly DispatcherQueueTimer _infoTimer;
    private SandboxList? _list;
    private string _shownKey = "";
    private bool _reading, _acting, _installing, _dialogOpen, _closed;
    private int _readSeq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x34, 0xD3, 0x99);
    private static readonly Windows.UI.Color Info = ColorHelper.FromArgb(255, 0x60, 0xA5, 0xFA);

    private DeviceSandboxesWindow(string deviceId, string deviceName, string? platform)
    {
        _deviceId = deviceId;
        _deviceName = deviceName;
        _platform = platform;
        Title = DeviceSandboxes.Title(deviceName);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(880, 760));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = DeviceSandboxes.Title(deviceName), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        head.Children.Add(new TextBlock { Text = DeviceSandboxes.Intro, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        _summary.Foreground = Secondary;
        _summary.FontSize = 12;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        root.Children.Add(head);

        Grid.SetRow(_info, 1);
        root.Children.Add(_info);

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Refresh();
        tools.Children.Add(_refresh);
        _create.Content = IconText(IconName.Add, DeviceSandboxes.CreateTitle);
        _create.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        _create.Click += async (_, _) =>
        {
            try { await Create(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        tools.Children.Add(_create);
        Grid.SetRow(tools, 2);
        root.Children.Add(tools);

        _error.Foreground = new SolidColorBrush(Danger);
        Grid.SetRow(_error, 3);
        root.Children.Add(_error);

        _scroll = new ScrollViewer { Content = _body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Visibility = Visibility.Collapsed };
        Grid.SetRow(_scroll, 4);
        root.Children.Add(_scroll);
        Content = root;

        _timer = DispatcherQueue.CreateTimer();
        _timer.Interval = DeviceSandboxes.RefreshEvery;
        _timer.Tick += (_, _) =>
        {
            // Hidden or minimized: no reads until it is on screen again.
            if (OnScreen) _ = Refresh();
        };
        _infoTimer = DispatcherQueue.CreateTimer();
        _infoTimer.Interval = TimeSpan.FromSeconds(5);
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
            OpenWindows.Remove(_deviceId);
        };
    }

    private bool OnScreen =>
        !_closed && AppWindow.IsVisible
        && AppWindow.Presenter is not Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized };

    /// <summary>Reads now and every 10 s after.</summary>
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

    private static bool IsAdmin => DeviceSandboxes.IsAdmin(App.Current.Me?.Role);
    private static bool IsOperator => DeviceSandboxes.IsOperator(App.Current.Me?.Role);

    /// <summary>The device list's word on whether the device is online; null when it is not in the list.</summary>
    private bool? Online => App.Current.Devices.FirstOrDefault(d => string.Equals(d.Id, _deviceId, StringComparison.OrdinalIgnoreCase))?.Online;

    private SandboxInstallTask? Install => Installs.TryGetValue(_deviceId, out var task) ? task : null;

    // ---- reading ----

    private async Task Refresh()
    {
        if (_reading || _closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        _reading = true;
        var seq = ++_readSeq;
        try
        {
            await PollInstall(c.Gateway, c.Token);
            if (_closed || seq != _readSeq) return;
            var list = await c.Gateway.SandboxesAsync(c.Token, _deviceId);
            if (_closed || seq != _readSeq) return;
            // Sandboxes are on: the install is over and the list takes over.
            if (list.Enabled) Installs.Remove(_deviceId);
            _list = list;
            _error.Visibility = Visibility.Collapsed;
            _scroll.Visibility = Visibility.Visible;
            Render();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _readSeq) return;
            // While an install runs or has just finished the agent may be away for a moment: its card stays.
            if (Install is not null && _list is { Enabled: false })
            {
                _summary.Text = DeviceSandboxes.ErrorText(e) + " · " + L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
                Render();
                return;
            }
            ShowError(DeviceSandboxes.ErrorText(e));
        }
        finally { _reading = false; }
    }

    /// <summary>Reads how the device's install task is going (while it runs); a lost or refused task ends the wait as failed.</summary>
    private async Task PollInstall(GatewayClient gateway, string token)
    {
        if (Install is not { Phase: SandboxInstallPhase.Running } task) return;
        try
        {
            task.Update(await gateway.SandboxInstallStatusAsync(token, _deviceId, task.TaskId));
        }
        catch (Exception e)
        {
            if (e is not GatewayException) { App.LogCrash(e); return; }
            if (DeviceSandboxes.IsTaskLost(e)) task.Fail(DeviceSandboxes.InstallTaskLost);
            else if (DeviceSandboxes.InstallReadIsFinal(e)) task.Fail(DeviceSandboxes.InstallFailed, DeviceSandboxes.ErrorText(e));
            // Network trouble, offline for a moment or a server error: tried again on the next round.
        }
    }

    /// <summary>An error instead of the list: nothing old stays on screen as if it were current.</summary>
    private void ShowError(string text)
    {
        _list = null;
        _shownKey = "";
        _error.Text = text;
        _error.Visibility = Visibility.Visible;
        _scroll.Visibility = Visibility.Collapsed;
        _create.Visibility = Visibility.Collapsed;
        _summary.Text = L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
    }

    // ---- list ----

    private void Render()
    {
        if (_list is not { } list) return;
        _summary.Text = DeviceContainers.ReadAt(list.ObservedAt ?? DateTimeOffset.Now);
        var isAdmin = IsAdmin;
        var isOperator = IsOperator;
        _create.Visibility = DeviceSandboxes.ShowsCreate(list, isAdmin) ? Visibility.Visible : Visibility.Collapsed;
        _create.IsEnabled = DeviceSandboxes.CanCreate(list) && !_acting;

        var now = DateTimeOffset.Now;
        // Rebuilt only when what is shown changed (an open dialog or a press is never pulled from under the pointer).
        var key = string.Join("\n", list.Sandboxes.Select(s =>
            $"{s.Id}|{s.Name}|{s.Image}|{s.State}|{s.StateDetail}|{s.Network}|{s.DiskUsedBytes}|{s.Autonomy}|{s.Limits}|{DeviceSandboxes.CreatedLine(s, now)}"))
            + $"|{list.Enabled}|{list.Quota}|{isAdmin}|{isOperator}|{_acting}|{InstallKey(list, isAdmin, now)}";
        if (key == _shownKey) return;
        _shownKey = key;

        _body.Children.Clear();
        if (!list.Enabled)
        {
            _body.Children.Add(NotEnabledCard());
            return;
        }
        if (list.Quota is { } quota) _body.Children.Add(QuotaCard(quota));
        if (list.Sandboxes.Count == 0)
        {
            var empty = new StackPanel { Spacing = 4 };
            empty.Children.Add(new TextBlock { Text = DeviceSandboxes.NoSandboxes, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            if (isAdmin) empty.Children.Add(new TextBlock { Text = DeviceSandboxes.NoSandboxesHint, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
            _body.Children.Add(Card(empty));
        }
        foreach (var s in list.Sandboxes) _body.Children.Add(SandboxCard(s, isOperator, isAdmin, now));
        _body.Children.Add(new TextBlock { Text = DeviceSandboxes.IsolationNote, Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
    }

    /// <summary>What the install part of the card shows, so it is rebuilt when that changes (the minutes included).</summary>
    private string InstallKey(SandboxList list, bool isAdmin, DateTimeOffset now)
    {
        if (list.Enabled) return "";
        var task = Install;
        var phase = task?.Phase;
        return $"{DeviceSandboxes.ShowsInstall(list, _platform, isAdmin, Online)}|{_installing}|{phase}|"
            + (phase switch
            {
                SandboxInstallPhase.Running => task!.RunningText(now),
                SandboxInstallPhase.Failed => $"{task!.Headline}|{task.Error}|{task.WslMissing}|{task.Tail}",
                _ => "",
            });
    }

    private static Border Card(UIElement child) => new()
    {
        Child = child,
        Padding = new Thickness(16, 14, 16, 14),
        CornerRadius = new CornerRadius(8),
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
        BorderThickness = new Thickness(1),
    };

    /// <summary>
    /// The device has no sandbox service yet: "Bu cihazda kur" on a Windows or
    /// macOS device (admins, online) with how its task is going, and the one
    /// command its owner can run instead.
    /// </summary>
    private UIElement NotEnabledCard()
    {
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(new TextBlock { Text = DeviceSandboxes.NotEnabledTitle, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], TextWrapping = TextWrapping.Wrap });
        var offer = _list is { } list && DeviceSandboxes.ShowsInstall(list, _platform, IsAdmin, Online);
        var task = Install;
        if (offer || task is not null)
        {
            panel.Children.Add(new TextBlock { Text = DeviceSandboxes.NotEnabledInstallText, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
            panel.Children.Add(InstallPart(task, offer));
            panel.Children.Add(new TextBlock { Text = DeviceSandboxes.InstallManual, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 6, 0, 0) });
        }
        else
            panel.Children.Add(new TextBlock { Text = DeviceSandboxes.NotEnabledText, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        var command = new Grid { ColumnSpacing = 8 };
        command.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        command.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        command.Children.Add(new Border
        {
            Background = (Brush)Application.Current.Resources["SubtleFillColorSecondaryBrush"],
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(10, 6, 10, 6),
            Child = new TextBlock
            {
                Text = DeviceSandboxes.EnableCommand(_platform),
                FontFamily = new FontFamily("Cascadia Mono, Consolas"),
                FontSize = 12,
                IsTextSelectionEnabled = true,
                TextWrapping = TextWrapping.Wrap,
            },
        });
        var copy = new Button { Content = L.T("Kopyala"), VerticalAlignment = VerticalAlignment.Center };
        copy.Click += (_, _) => Guard(() =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(DeviceSandboxes.EnableCommand(_platform));
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
        });
        Grid.SetColumn(copy, 1);
        command.Children.Add(copy);
        panel.Children.Add(command);
        panel.Children.Add(new TextBlock { Text = DeviceSandboxes.EnableNote(_platform), Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
        return Card(panel);
    }

    /// <summary>The button, or the running / done / failed state of the device's install task.</summary>
    private UIElement InstallPart(SandboxInstallTask? task, bool offer)
    {
        var panel = new StackPanel { Spacing = 8 };
        Button StartButton(string text)
        {
            var button = new Button
            {
                Content = text,
                Style = (Style)Application.Current.Resources["AccentButtonStyle"],
                IsEnabled = !_installing && !_acting,
            };
            button.Click += async (_, _) =>
            {
                try { await StartInstall(); }
                catch (Exception e) { App.LogCrash(e); }
            };
            return button;
        }
        StackPanel Busy(string text, Brush? brush = null)
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            row.Children.Add(new ProgressRing { IsActive = true, Width = 18, Height = 18, VerticalAlignment = VerticalAlignment.Center });
            row.Children.Add(new TextBlock { Text = text, Foreground = brush ?? (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"], VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap });
            return row;
        }

        if (_installing)
        {
            panel.Children.Add(Busy(DeviceSandboxes.InstallRunning(TimeSpan.Zero)));
            return panel;
        }
        switch (task?.Phase)
        {
            case SandboxInstallPhase.Running:
                panel.Children.Add(Busy(task!.RunningText(DateTimeOffset.Now)));
                panel.Children.Add(new ProgressBar { IsIndeterminate = true, HorizontalAlignment = HorizontalAlignment.Stretch });
                break;
            case SandboxInstallPhase.Succeeded:
                panel.Children.Add(Busy(DeviceSandboxes.InstallSucceeded, new SolidColorBrush(Success)));
                break;
            case SandboxInstallPhase.Failed:
                var failed = task!;
                panel.Children.Add(new TextBlock { Text = failed.Headline, Foreground = new SolidColorBrush(Danger), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
                if (failed.Tail.Length > 0)
                    panel.Children.Add(new Border
                    {
                        Background = (Brush)Application.Current.Resources["SubtleFillColorSecondaryBrush"],
                        CornerRadius = new CornerRadius(6),
                        Padding = new Thickness(10, 6, 10, 6),
                        Child = new ScrollViewer
                        {
                            MaxHeight = 260,
                            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                            Content = new TextBlock { Text = failed.Tail, FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12, IsTextSelectionEnabled = true },
                        },
                    });
                if (failed.Error is { Length: > 0 } error && error != failed.Headline)
                    panel.Children.Add(new TextBlock { Text = error, Foreground = new SolidColorBrush(Danger), FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
                if (failed.WslMissing)
                    panel.Children.Add(new TextBlock { Text = DeviceSandboxes.WslMissing, Foreground = new SolidColorBrush(Warning), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
                if (offer) panel.Children.Add(StartButton(DeviceSandboxes.InstallRetry));
                break;
            default:
                if (offer) panel.Children.Add(StartButton(DeviceSandboxes.InstallButton));
                break;
        }
        return panel;
    }

    /// <summary>"2 / 3 test ortamı kullanılıyor · ortam başına en çok 20 GB", a bar, and the note when the plan is full.</summary>
    private static UIElement QuotaCard(SandboxQuota quota)
    {
        var panel = new StackPanel { Spacing = 6 };
        var line = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary, FontSize = 13 };
        line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = DeviceSandboxes.QuotaUsed(quota), FontWeight = FontWeights.SemiBold, Foreground = (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"] });
        line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = " · " + DeviceSandboxes.QuotaDisk(quota) });
        panel.Children.Add(line);
        panel.Children.Add(new ProgressBar { Minimum = 0, Maximum = 1, Value = quota.Fraction });
        if (quota.Full)
            panel.Children.Add(new TextBlock { Text = DeviceSandboxes.FullNote, Foreground = new SolidColorBrush(Warning), FontSize = 12, TextWrapping = TextWrapping.Wrap });
        return Card(panel);
    }

    private static Brush ToneBrush(SandboxTone tone) => tone switch
    {
        SandboxTone.Success => new SolidColorBrush(Success),
        SandboxTone.Info => new SolidColorBrush(Info),
        SandboxTone.Warning => new SolidColorBrush(Warning),
        SandboxTone.Danger => new SolidColorBrush(Danger),
        _ => Secondary,
    };

    private static Border Badge(string text, SandboxTone tone)
    {
        var brush = ToneBrush(tone);
        return new Border
        {
            CornerRadius = new CornerRadius(4),
            BorderBrush = brush,
            BorderThickness = new Thickness(1),
            Padding = new Thickness(6, 1, 6, 2),
            VerticalAlignment = VerticalAlignment.Top,
            Child = new TextBlock { Text = text, FontSize = 11, Foreground = brush },
        };
    }

    private static Button SmallButton(string text) =>
        new() { Content = text, Padding = new Thickness(10, 2, 10, 3), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };

    private static StackPanel Stat(string value, string caption)
    {
        var panel = new StackPanel { Spacing = 0 };
        panel.Children.Add(new TextBlock { Text = value, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
        panel.Children.Add(new TextBlock { Text = caption, Foreground = Secondary, FontSize = 12 });
        return panel;
    }

    private UIElement SandboxCard(Sandbox s, bool isOperator, bool isAdmin, DateTimeOffset now)
    {
        var panel = new StackPanel { Spacing = 10 };

        var top = new Grid { ColumnSpacing = 10 };
        top.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        top.Children.Add(new TextBlock { Text = s.Name, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        var badge = Badge(DeviceSandboxes.StateText(s.State), DeviceSandboxes.StateTone(s.State));
        Grid.SetColumn(badge, 1);
        top.Children.Add(badge);
        panel.Children.Add(top);

        var facts = new List<string> { DeviceSandboxes.ImageText(s.Image), DeviceSandboxes.NetworkText(s.Network) };
        var created = DeviceSandboxes.CreatedLine(s, now);
        if (created.Length > 0) facts.Add(created);
        panel.Children.Add(new TextBlock { Text = string.Join(" · ", facts), Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });

        var stats = new Grid { ColumnSpacing = 10 };
        for (var i = 0; i < 3; i++) stats.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var cpu = Stat(DeviceSandboxes.CpuText(s), DeviceSandboxes.CpuCaption);
        var memory = Stat(DeviceSandboxes.MemoryText(s), DeviceSandboxes.MemoryCaption);
        var disk = Stat(DeviceSandboxes.DiskText(s), DeviceSandboxes.DiskCaption);
        Grid.SetColumn(memory, 1);
        Grid.SetColumn(disk, 2);
        stats.Children.Add(cpu);
        stats.Children.Add(memory);
        stats.Children.Add(disk);
        panel.Children.Add(stats);

        if (s.State == "error" && s.StateDetail is { } detail)
            panel.Children.Add(new TextBlock { Text = detail, Foreground = new SolidColorBrush(Danger), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });

        panel.Children.Add(AutonomySwitch(s, isAdmin));

        var buttons = DeviceSandboxes.ButtonsFor(s, isOperator, isAdmin);
        if (buttons.Count > 0)
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            foreach (var b in buttons)
            {
                var button = SmallButton(DeviceSandboxes.ActionLabel(b.Action));
                button.IsEnabled = b.Enabled && !_acting;
                if (b.Action == SandboxAction.Delete) button.Foreground = new SolidColorBrush(Danger);
                var action = b.Action;
                button.Click += async (_, _) =>
                {
                    try { await Act(s, action); }
                    catch (Exception e) { App.LogCrash(e); }
                };
                row.Children.Add(button);
            }
            panel.Children.Add(row);
        }
        return Card(panel);
    }

    /// <summary>
    /// The autonomy switch: drawn as a switch with its explanation; a click
    /// (admins only) asks for a confirmation before anything changes.
    /// </summary>
    private UIElement AutonomySwitch(Sandbox s, bool isAdmin)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        // Only the picture of a switch: the button around it takes the click, so nothing changes before the confirmation.
        grid.Children.Add(new ToggleSwitch { IsOn = s.AutonomyOn, OnContent = "", OffContent = "", MinWidth = 0, IsHitTestVisible = false, IsTabStop = false, VerticalAlignment = VerticalAlignment.Top });
        var text = new StackPanel { Spacing = 2 };
        text.Children.Add(new TextBlock { Text = DeviceSandboxes.AutonomyTitle(s.AutonomyOn), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        text.Children.Add(new TextBlock { Text = DeviceSandboxes.AutonomyDetail(s.AutonomyOn, isAdmin), Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
        Grid.SetColumn(text, 1);
        grid.Children.Add(text);
        var button = new Button
        {
            Content = grid,
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left,
            Padding = new Thickness(10, 8, 10, 8),
            IsEnabled = isAdmin && !_acting,
        };
        button.Click += async (_, _) =>
        {
            try { await ToggleAutonomy(s); }
            catch (Exception e) { App.LogCrash(e); }
        };
        return button;
    }

    // ---- actions ----

    private async Task<bool> Confirm(string title, string subject, string text, string primary)
    {
        if (_dialogOpen || _closed || Content?.XamlRoot is null) return false;
        var panel = new StackPanel { Spacing = 8, MaxWidth = 520 };
        panel.Children.Add(new TextBlock { Text = subject, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        panel.Children.Add(new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap });
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = title,
            Content = panel,
            PrimaryButtonText = primary,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        _dialogOpen = true;
        try { return await dialog.ShowAsync() == ContentDialogResult.Primary && !_closed; }
        catch (Exception) { return false; }
        finally { _dialogOpen = false; }
    }

    private async Task Act(Sandbox s, SandboxAction action)
    {
        if (_acting) return;
        if (!await Confirm(DeviceSandboxes.ConfirmTitle(action), DeviceSandboxes.ConfirmSubject(s, _deviceName), DeviceSandboxes.ConfirmText(action), DeviceSandboxes.ActionLabel(action))) return;
        await Run(c => c.Gateway.SandboxActionAsync(c.Token, _deviceId, s.Id, action), DeviceSandboxes.Done(action));
    }

    private async Task ToggleAutonomy(Sandbox s)
    {
        if (_acting) return;
        var on = s.AutonomyOn;
        if (!await Confirm(DeviceSandboxes.AutonomyConfirmTitle(on), DeviceSandboxes.ConfirmSubject(s, _deviceName), DeviceSandboxes.AutonomyConfirmText(on), DeviceSandboxes.AutonomyConfirmButton(on))) return;
        await Run(c => c.Gateway.SetSandboxAutonomyAsync(c.Token, s.Id, DeviceSandboxes.NextAutonomy(s)), DeviceSandboxes.AutonomyDone(on));
    }

    /// <summary>Sends one approved action, says how it went and reads the list again.</summary>
    private async Task Run(Func<(GatewayClient Gateway, string Token), Task> send, string done)
    {
        if (App.Current.Credentials() is not { } cred) { Show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        _acting = true;
        Render();
        try
        {
            await send((cred.Gateway, cred.Token));
            Show(done, InfoBarSeverity.Success, brief: true);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(DeviceSandboxes.ErrorText(e), InfoBarSeverity.Error, DeviceSandboxes.FailedTitle);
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

    private void Show(string text, InfoBarSeverity severity, string? title = null, bool brief = false)
    {
        if (_closed) return;
        _infoTimer.Stop();
        _info.Title = title ?? "";
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
        if (brief) _infoTimer.Start();
    }

    /// <summary>"Bu cihazda kur": asks first, then starts the install task on the device and follows it.</summary>
    private async Task StartInstall()
    {
        if (_acting || _installing || _closed) return;
        if (!await Confirm(DeviceSandboxes.InstallConfirmTitle, _deviceName, DeviceSandboxes.InstallConfirmText(_platform), DeviceSandboxes.InstallConfirmButton)) return;
        if (App.Current.Credentials() is not { } cred) { Show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        _installing = true;
        Render();
        try
        {
            var start = await cred.Gateway.StartSandboxInstallAsync(cred.Token, _deviceId);
            // Kept even if the window was closed meanwhile: reopening it goes on following the task.
            Installs[_deviceId] = new SandboxInstallTask(start.TaskId, DateTimeOffset.Now);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(DeviceSandboxes.ErrorText(e), InfoBarSeverity.Error, DeviceSandboxes.FailedTitle);
        }
        finally
        {
            _installing = false;
            if (!_closed)
            {
                Render();
                await Refresh();
            }
        }
    }

    // ---- create ----

    private static RadioButton Choice(string group, string title, string hint, bool chosen, bool enabled = true)
    {
        var content = new StackPanel { Spacing = 0 };
        content.Children.Add(new TextBlock { Text = title, FontWeight = FontWeights.SemiBold });
        if (hint.Length > 0) content.Children.Add(new TextBlock { Text = hint, Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
        return new RadioButton { GroupName = group, Content = content, IsChecked = chosen, IsEnabled = enabled, Margin = new Thickness(0, 0, 12, 4) };
    }

    private static TextBlock Label(string text) => new() { Text = text, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 6, 0, 2) };

    /// <summary>"Yeni test ortamı": name, template, size, internet and disk; the dialog stays open on an error.</summary>
    private async Task Create()
    {
        if (_acting || _dialogOpen || _closed || Content?.XamlRoot is null || _list is not { } list) return;
        var maxDiskGb = DeviceSandboxes.MaxDiskGb(list);
        var group = "sandbox-" + Guid.NewGuid().ToString("N");

        var form = new StackPanel { Spacing = 4, MaxWidth = 520 };
        form.Children.Add(new TextBlock { Text = DeviceSandboxes.CreateSubtitle(_deviceName), Foreground = Secondary, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 6) });
        var name = new TextBox { Header = L.T("Ad"), Text = DeviceSandboxes.DefaultName, MaxLength = DeviceSandboxes.MaxNameLength };
        form.Children.Add(name);

        form.Children.Add(Label(L.T("Şablon")));
        var images = new Grid { ColumnSpacing = 8 };
        images.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        images.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var imageChoices = new List<(string Key, RadioButton Button)>();
        for (var i = 0; i < DeviceSandboxes.Images.Length; i++)
        {
            var key = DeviceSandboxes.Images[i];
            if (i % 2 == 0) images.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            var choice = Choice(group + "-image", DeviceSandboxes.ImageText(key), DeviceSandboxes.ImageHint(key), key == DeviceSandboxes.DefaultImage);
            Grid.SetRow(choice, i / 2);
            Grid.SetColumn(choice, i % 2);
            images.Children.Add(choice);
            imageChoices.Add((key, choice));
        }
        form.Children.Add(images);

        form.Children.Add(Label(L.T("Boyut")));
        var sizes = new StackPanel { Orientation = Orientation.Horizontal };
        var chosenSize = DeviceSandboxes.DefaultSize(maxDiskGb);
        var sizeChoices = new List<(SandboxSize Size, RadioButton Button)>();
        foreach (var size in DeviceSandboxes.Sizes)
        {
            var choice = Choice(group + "-size", DeviceSandboxes.SizeLabel(size), DeviceSandboxes.SizeText(size), size == chosenSize, DeviceSandboxes.SizeAllowed(size, maxDiskGb));
            sizes.Children.Add(choice);
            sizeChoices.Add((size, choice));
        }
        form.Children.Add(sizes);

        form.Children.Add(Label(L.T("İnternet")));
        var networkChoices = new List<(string Key, RadioButton Button)>();
        foreach (var network in DeviceSandboxes.Networks)
        {
            var choice = Choice(group + "-network", DeviceSandboxes.NetworkChoice(network), DeviceSandboxes.NetworkHint(network), network == "none");
            form.Children.Add(choice);
            networkChoices.Add((network, choice));
        }

        form.Children.Add(Label(L.T("Depolama")));
        var storage = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch, Visibility = Visibility.Collapsed };
        var storageLoading = new ProgressRing { IsActive = true, Width = 20, Height = 20, HorizontalAlignment = HorizontalAlignment.Left };
        var storageNote = new TextBlock { Text = DeviceSandboxes.NoStorage, Foreground = new SolidColorBrush(Warning), TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        form.Children.Add(storageLoading);
        form.Children.Add(storage);
        form.Children.Add(storageNote);

        form.Children.Add(new TextBlock { Text = DeviceSandboxes.CreateNote, Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 8, 0, 0) });
        var error = new TextBlock { Foreground = new SolidColorBrush(Danger), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Visibility = Visibility.Collapsed };
        form.Children.Add(error);

        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = DeviceSandboxes.CreateTitle,
            Content = new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto },
            PrimaryButtonText = L.T("Oluştur"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
            IsPrimaryButtonEnabled = false,
        };
        var mounts = new List<string>();
        var busy = false;
        string Root() => storage.SelectedIndex >= 0 && storage.SelectedIndex < mounts.Count ? mounts[storage.SelectedIndex] : "";
        void Check() => dialog.IsPrimaryButtonEnabled = !busy && DeviceSandboxes.CanSubmit(name.Text, Root());
        name.TextChanged += (_, _) => Check();
        storage.SelectionChanged += (_, _) => Check();

        var created = false;
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            var deferral = args.GetDeferral();
            busy = true;
            Check();
            dialog.PrimaryButtonText = L.T("Oluşturuluyor…");
            error.Visibility = Visibility.Collapsed;
            try
            {
                if (App.Current.Credentials() is not { } cred) throw new GatewayException(GatewayErrorKind.Unauthorized, 401, "unauthorized", L.T("Önce oturum aç."));
                var image = imageChoices.Where(c => c.Button.IsChecked == true).Select(c => c.Key).FirstOrDefault() ?? DeviceSandboxes.DefaultImage;
                var size = sizeChoices.Where(c => c.Button.IsChecked == true).Select(c => c.Size).FirstOrDefault() ?? chosenSize;
                var network = networkChoices.Where(c => c.Button.IsChecked == true).Select(c => c.Key).FirstOrDefault() ?? "none";
                await cred.Gateway.CreateSandboxAsync(cred.Token, _deviceId, name.Text, image, Root(), size.Key, network);
                created = true;
            }
            catch (Exception e)
            {
                if (e is not GatewayException) App.LogCrash(e);
                error.Text = DeviceSandboxes.ErrorText(e);
                error.Visibility = Visibility.Visible;
                args.Cancel = true;
            }
            finally
            {
                busy = false;
                dialog.PrimaryButtonText = L.T("Oluştur");
                Check();
                deferral.Complete();
            }
        };

        _ = LoadStorage();
        async Task LoadStorage()
        {
            try
            {
                if (App.Current.Credentials() is not { } cred) throw new GatewayException(GatewayErrorKind.Unauthorized, 401, "unauthorized", L.T("Önce oturum aç."));
                var usable = DeviceSandboxes.Usable(await cred.Gateway.SandboxStorageAsync(cred.Token, _deviceId));
                foreach (var c in usable)
                {
                    mounts.Add(c.MountPoint);
                    storage.Items.Add(DeviceSandboxes.StorageText(c));
                }
                storage.SelectedIndex = usable.Count > 0 ? 0 : -1;
                storage.Visibility = usable.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
                storageNote.Visibility = usable.Count > 0 ? Visibility.Collapsed : Visibility.Visible;
            }
            catch (Exception e)
            {
                if (e is not GatewayException) App.LogCrash(e);
                error.Text = DeviceSandboxes.ErrorText(e);
                error.Visibility = Visibility.Visible;
            }
            finally
            {
                storageLoading.IsActive = false;
                storageLoading.Visibility = Visibility.Collapsed;
                Check();
            }
        }

        _dialogOpen = true;
        try { await dialog.ShowAsync(); }
        catch (Exception) { return; }
        finally { _dialogOpen = false; }
        if (!created || _closed) return;
        Show(DeviceSandboxes.Created, InfoBarSeverity.Success, brief: true);
        _shownKey = "";
        await Refresh();
    }
}
