using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Süreçler: an agent device's processes, read over the gateway
/// (GET /api/devices/{id}/processes), with search, order (CPU, memory, name)
/// and "Sonlandır" per row (POST …/processes/kill with that row's PID, start
/// time and name, after a confirmation). Opened from the device's İzleme card
/// or its line in the panel; one window per device. Opened from an İzleme
/// card whose agent cannot end a process safely (canEndProcesses false), every
/// Sonlandır is off and one hint line says why; the list still reads. From the
/// panel the buttons stay, and an "agent_update_required" refusal shows the
/// server's own sentence. Reads every 5 s while
/// the window is shown and not minimized, and stops when it closes. Errors
/// (offline, the device failed) replace the list; it never shows a false 0.
/// Reading, order, search and the texts are Core/DeviceProcesses.cs.
/// </summary>
public sealed class DeviceProcessesWindow : Window
{
    private static readonly Dictionary<string, DeviceProcessesWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Opens the device's Süreçler window (a second call brings it forward).
    /// <paramref name="canEnd"/>: the İzleme card's canEndProcesses (false turns
    /// every Sonlandır off); null from elsewhere (the server decides).
    /// </summary>
    public static void OpenFor(string deviceId, string deviceName, bool? canEnd = null)
    {
        if (!OpenWindows.TryGetValue(deviceId, out var window))
        {
            window = new DeviceProcessesWindow(deviceId, deviceName);
            OpenWindows[deviceId] = window;
        }
        window.SetEndBlocked(canEnd == false);
        window.AppWindow.Show();
        window.Activate();
        window.Resume();
    }

    private readonly string _deviceId;
    private readonly TextBlock _summary = new() { VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap };
    /// <summary>"Bu cihazın ajanı eski; …" over the list while ending is off for an old agent.</summary>
    private readonly TextBlock _hint = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, Margin = new Thickness(0, 4, 0, 0) };
    private bool _endBlocked;
    private readonly TextBlock _error = new() { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, IsTextSelectionEnabled = true };
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false };
    private readonly TextBox _search = new() { Width = 280 };
    private readonly ComboBox _sort = new() { Width = 170 };
    private readonly Button _refresh = new();
    private readonly StackPanel _rows = new();
    private readonly List<RowView> _views = [];
    private readonly Border _listCard;
    private readonly TextBlock _empty = new() { Margin = new Thickness(12, 10, 12, 12), Visibility = Visibility.Collapsed };
    private readonly DispatcherQueueTimer _timer;
    private DeviceProcessList? _list;
    private DeviceProcessOrder _order = DeviceProcessOrder.Cpu;
    private bool _reading, _ending, _dialogOpen, _closed;
    private int _readSeq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private const int MaxRows = 300;

    private DeviceProcessesWindow(string deviceId, string deviceName)
    {
        _deviceId = deviceId;
        Title = DeviceProcesses.Title(deviceName);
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
        head.Children.Add(new TextBlock { Text = DeviceProcesses.Title(deviceName), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        _summary.Foreground = Secondary;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        _hint.Text = DeviceProcesses.OldAgentHint;
        _hint.Foreground = new SolidColorBrush(Warning);
        head.Children.Add(_hint);
        root.Children.Add(head);

        Grid.SetRow(_info, 1);
        root.Children.Add(_info);

        // Search, order, refresh.
        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        _search.PlaceholderText = L.T("Ara (ad, kullanıcı, PID)");
        _search.TextChanged += (_, _) => Guard(Render);
        foreach (var order in Enum.GetValues<DeviceProcessOrder>())
            _sort.Items.Add(new ComboBoxItem { Content = DeviceProcesses.OrderName(order), Tag = DeviceProcesses.OrderKey(order) });
        _sort.SelectedIndex = 0;
        _sort.SelectionChanged += (_, _) => Guard(() =>
        {
            _order = DeviceProcesses.ParseOrder((_sort.SelectedItem as ComboBoxItem)?.Tag as string);
            Render();
        });
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Refresh();
        tools.Children.Add(_search);
        tools.Children.Add(_sort);
        tools.Children.Add(_refresh);
        Grid.SetRow(tools, 2);
        root.Children.Add(tools);

        _error.Foreground = new SolidColorBrush(Danger);
        Grid.SetRow(_error, 3);
        root.Children.Add(_error);

        // The list: a header and pooled rows, updated in place on each read.
        var list = new Grid();
        list.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        list.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        list.Children.Add(Header());
        var body = new StackPanel();
        body.Children.Add(_rows);
        _empty.Foreground = Secondary;
        body.Children.Add(_empty);
        var scroll = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 1);
        list.Children.Add(scroll);
        _listCard = new Border
        {
            Child = list,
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
        _timer.Interval = DeviceProcesses.RefreshEvery;
        _timer.Tick += (_, _) =>
        {
            // Hidden or minimized: no reads until it is on screen again.
            if (OnScreen) _ = Refresh();
        };
        VisibilityChanged += (_, e) => Guard(() =>
        {
            if (e.Visible) Resume();
            else _timer.Stop();
        });
        Closed += (_, _) =>
        {
            _closed = true;
            _timer.Stop();
            OpenWindows.Remove(_deviceId);
        };
    }

    private void SetEndBlocked(bool blocked)
    {
        _endBlocked = blocked;
        _hint.Visibility = blocked ? Visibility.Visible : Visibility.Collapsed;
        Render();
    }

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
            ShowError(L.T("Süreçleri görmek için oturum aç."));
            return;
        }
        _reading = true;
        var seq = ++_readSeq;
        try
        {
            var list = await c.Gateway.DeviceProcessesAsync(c.Token, _deviceId);
            if (_closed || seq != _readSeq) return;
            _list = list;
            _error.Visibility = Visibility.Collapsed;
            _listCard.Visibility = Visibility.Visible;
            Render();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (!_closed && seq == _readSeq) ShowError(DeviceProcesses.ListError(e));
        }
        finally { _reading = false; }
    }

    /// <summary>An error instead of the list: nothing old or empty stays on screen as if it were current.</summary>
    private void ShowError(string text)
    {
        _list = null;
        _error.Text = text;
        _error.Visibility = Visibility.Visible;
        _listCard.Visibility = Visibility.Collapsed;
        _summary.Text = L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
    }

    // ---- list ----

    private static readonly GridLength[] Columns =
    [
        new(1, GridUnitType.Star), new(70), new(70), new(90), new(120), new(110), new(110),
    ];

    private static Grid Columned()
    {
        var g = new Grid { Padding = new Thickness(12, 4, 12, 4), ColumnSpacing = 8 };
        foreach (var w in Columns) g.ColumnDefinitions.Add(new ColumnDefinition { Width = w });
        return g;
    }

    private UIElement Header()
    {
        var g = Columned();
        g.Padding = new Thickness(12, 10, 12, 8);
        // Ad, İşlemci and Bellek order the list when pressed.
        var names = new (string Text, DeviceProcessOrder? Order, bool Right)[]
        {
            (L.T("Ad"), DeviceProcessOrder.Name, false),
            ("PID", null, true),
            (L.T("İşlemci"), DeviceProcessOrder.Cpu, true),
            (L.T("Bellek"), DeviceProcessOrder.Memory, true),
            (L.T("Kullanıcı"), null, false),
            (L.T("Başlangıç"), null, false),
        };
        for (var i = 0; i < names.Length; i++)
        {
            var (text, order, right) = names[i];
            var label = new TextBlock { Text = text, FontWeight = FontWeights.SemiBold };
            FrameworkElement cell;
            if (order is { } o)
            {
                var b = new HyperlinkButton { Content = label, Padding = new Thickness(0) };
                b.Click += (_, _) => Guard(() =>
                {
                    foreach (var item in _sort.Items.OfType<ComboBoxItem>())
                        if (item.Tag as string == DeviceProcesses.OrderKey(o)) _sort.SelectedItem = item;
                });
                cell = b;
            }
            else cell = label;
            cell.HorizontalAlignment = right ? HorizontalAlignment.Right : HorizontalAlignment.Left;
            cell.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(cell, i);
            g.Children.Add(cell);
        }
        return g;
    }

    private sealed class RowView
    {
        public readonly Grid Root = Columned();
        public readonly TextBlock Name = Cell(false);
        public readonly TextBlock Pid = Cell(true);
        public readonly TextBlock Cpu = Cell(true);
        public readonly TextBlock Memory = Cell(true);
        public readonly TextBlock User = Cell(false);
        public readonly TextBlock Started = Cell(false);
        public readonly Button End = new() { Content = L.T("Sonlandır"), Padding = new Thickness(10, 2, 10, 3), FontSize = 12, HorizontalAlignment = HorizontalAlignment.Right };
        public DeviceProcess? Process;

        private static TextBlock Cell(bool right) => new()
        {
            HorizontalAlignment = right ? HorizontalAlignment.Right : HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };

        public RowView(Func<RowView, Task> end)
        {
            Root.Background = new SolidColorBrush(Colors.Transparent);
            UIElement[] cells = [Name, Pid, Cpu, Memory, User, Started, End];
            for (var i = 0; i < cells.Length; i++)
            {
                Grid.SetColumn((FrameworkElement)cells[i], i);
                Root.Children.Add(cells[i]);
            }
            End.Click += async (_, _) =>
            {
                try { await end(this); }
                catch (Exception e) { App.LogCrash(e); }
            };
        }
    }

    private void Render()
    {
        if (_list is not { } list) return;
        var all = list.Items;
        var shown = DeviceProcesses.View(all, _search.Text, _order);
        var lines = shown.Count > MaxRows ? shown.Take(MaxRows).ToList() : shown;
        var at = (list.ObservedAt ?? DateTimeOffset.Now).ToLocalTime().ToString("T", L.Culture);
        _summary.Text = DeviceProcesses.Count(shown.Count, all.Count) + " · " + L.F("son okuma {0}", at)
            + (shown.Count > MaxRows ? " · " + L.F("ilk {0} gösteriliyor", MaxRows) : "");
        var canEnd = FleetMonitor.CanUpdate(App.Current.Me?.Role);
        var now = DateTimeOffset.Now;
        while (_views.Count < lines.Count)
        {
            var view = new RowView(EndProcess);
            _views.Add(view);
            _rows.Children.Add(view.Root);
        }
        for (var i = 0; i < _views.Count; i++)
        {
            var v = _views[i];
            if (i >= lines.Count) { v.Root.Visibility = Visibility.Collapsed; v.Process = null; continue; }
            var p = lines[i];
            v.Process = p;
            v.Root.Visibility = Visibility.Visible;
            v.Name.Text = p.Name.Length > 0 ? p.Name : "—";
            ToolTipService.SetToolTip(v.Name, p.Exe is { Length: > 0 } exe ? exe : null);
            v.Pid.Text = p.Pid.ToString(System.Globalization.CultureInfo.InvariantCulture);
            v.Cpu.Text = DeviceProcesses.Cpu(p.Cpu);
            v.Memory.Text = DeviceProcesses.Memory(p.Memory);
            v.User.Text = DeviceProcesses.User(p.User);
            v.Started.Text = DeviceProcesses.Started(p.StartTime, now);
            v.End.IsEnabled = canEnd && p.CanEnd && !_ending && !_endBlocked;
            ToolTipService.SetToolTip(v.End,
                _endBlocked ? DeviceProcesses.OldAgentHint
                : !canEnd ? L.T("Bunun için yönetici veya sahip rolü gerekir")
                : !p.CanEnd ? L.T("Bu süreç buradan sonlandırılamaz.")
                : null);
        }
        _empty.Text = all.Count == 0 ? L.T("Cihaz hiç süreç bildirmedi.") : L.T("Eşleşen süreç yok.");
        _empty.Visibility = lines.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    // ---- ending ----

    private async Task EndProcess(RowView view)
    {
        if (view.Process is not { } p || _ending || _dialogOpen || _closed || _endBlocked) return;
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.T("Süreç sonlandırılsın mı?"),
            Content = new TextBlock { Text = DeviceProcesses.ConfirmEnd(p), TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = L.T("Sonlandır"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        ContentDialogResult answer;
        _dialogOpen = true;
        try { answer = await dialog.ShowAsync(); }
        catch (Exception) { return; }
        finally { _dialogOpen = false; }
        if (answer != ContentDialogResult.Primary || _closed) return;
        if (App.Current.Credentials() is not { } c) { Show(L.T("Önce oturum aç."), InfoBarSeverity.Error); return; }
        _ending = true;
        Render();
        try
        {
            await c.Gateway.EndDeviceProcessAsync(c.Token, _deviceId, p);
            Show(L.F("{0} (PID {1}) sonlandırıldı.", p.Name, p.Pid), InfoBarSeverity.Success);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            Show(DeviceProcesses.EndError(e), InfoBarSeverity.Error);
        }
        finally
        {
            _ending = false;
            if (!_closed)
            {
                Render();
                await Refresh();
            }
        }
    }

    private void Show(string text, InfoBarSeverity severity)
    {
        if (_closed) return;
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
    }
}
