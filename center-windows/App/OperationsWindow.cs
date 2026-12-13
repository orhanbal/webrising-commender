using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// İşlemler (V2 B03): the approved high-risk operations of GET /api/operations,
/// newest first, with a state badge, the filters Tümü / Dikkat gerektiren /
/// Süren / Biten and, on the right, the selected operation's details (all
/// fields, the server's explanation and the result). Read-only: nothing here
/// runs an operation again (a retry of UNKNOWN or INTERRUPTED needs a new
/// approval). Reads every 10 s while open, and on Yenile. One window for every
/// device, and one per device or SSH server opened from its card.
/// Reading and texts: Core/Operations.cs.
/// </summary>
public sealed class OperationsWindow : Window
{
    private static readonly Dictionary<string, OperationsWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Every device (<paramref name="subject"/> null), or one device or SSH server.</summary>
    public static void OpenFor(DeviceSubject? subject = null)
    {
        var key = subject?.Key ?? "all";
        if (!OpenWindows.TryGetValue(key, out var window))
        {
            window = new OperationsWindow(subject, key);
            OpenWindows[key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Load();
    }

    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);
    private static readonly Windows.UI.Color Orange = ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C);
    private static readonly Windows.UI.Color Blue = ColorHelper.FromArgb(255, 0x60, 0xCD, 0xFF);
    private static readonly Windows.UI.Color Grey = ColorHelper.FromArgb(255, 0x9A, 0xA3, 0xB2);
    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static FontFamily Mono => new("Cascadia Mono, Consolas");

    private readonly DeviceSubject? _subject;
    private readonly string _key;
    private readonly Button _refresh = new();
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
    private readonly StackPanel _list = new() { Spacing = 8 };
    private readonly StackPanel _details = new() { Spacing = 8 };
    private readonly DispatcherTimer _timer = new() { Interval = Operations.OpenEvery };
    private List<OperationItem> _items = [];
    private OperationFilter _filter = OperationFilter.All;
    private string? _selectedId;
    private OperationItem? _detail;
    private string? _detailError;
    private bool _loaded, _closed;
    private int _seq, _detailSeq;

    private OperationsWindow(DeviceSubject? subject, string key)
    {
        _subject = subject;
        _key = key;
        Title = Operations.Title(subject?.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1100, 760));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 3; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        root.Children.Add(new TextBlock { Text = Operations.Title(subject?.Name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Margin = new Thickness(0, 0, 6, 0);
        _refresh.Click += (_, _) => _ = Load();
        tools.Children.Add(_refresh);
        var chips = new List<(ToggleButton Chip, OperationFilter Filter)>();
        foreach (var filter in Operations.Filters)
        {
            var chip = new ToggleButton { Content = Operations.FilterText(filter), IsChecked = filter == _filter, Padding = new Thickness(12, 4, 12, 5), VerticalAlignment = VerticalAlignment.Center };
            chips.Add((chip, filter));
            tools.Children.Add(chip);
            chip.Click += (_, _) => Guard(() =>
            {
                foreach (var (c, f) in chips) c.IsChecked = f == filter;
                if (_filter == filter) return;
                _filter = filter;
                RenderList();
            });
        }
        Grid.SetRow(tools, 1);
        root.Children.Add(tools);

        _status.Foreground = Secondary;
        _status.Text = L.T("Yükleniyor…");
        Grid.SetRow(_status, 2);
        root.Children.Add(_status);

        var columns = new Grid { ColumnSpacing = 16 };
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        var listScroll = new ScrollViewer { Content = _list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 0, 12, 0) };
        columns.Children.Add(listScroll);
        var detailScroll = new ScrollViewer { Content = _details, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 0, 12, 0) };
        Grid.SetColumn(detailScroll, 1);
        columns.Children.Add(detailScroll);
        Grid.SetRow(columns, 3);
        root.Children.Add(columns);
        Content = root;

        _timer.Tick += (_, _) => _ = Load();
        _timer.Start();
        Closed += (_, _) =>
        {
            _closed = true;
            _timer.Stop();
            OpenWindows.Remove(_key);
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

    private static Windows.UI.Color ToneColor(OperationTone tone) => tone switch
    {
        OperationTone.Success => Success,
        OperationTone.Failed => Danger,
        OperationTone.Attention => Orange,
        OperationTone.InProgress => Blue,
        _ => Grey,
    };

    private static string ErrorText(Exception e) => e switch
    {
        GatewayException { Status: 404, Code.Length: 0 } => Operations.Unsupported,
        GatewayException { Code: "operation_not_found" } => Operations.NotFound,
        GatewayException g => g.Message,
        _ => L.T("İşlemler şu an okunamadı."),
    };

    private async Task Load()
    {
        if (_closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        var seq = ++_seq;
        _refresh.IsEnabled = false;
        try
        {
            var page = await c.Gateway.OperationsAsync(c.Token, _subject?.Id);
            if (_closed || seq != _seq) return;
            _items = page.Items;
            _loaded = true;
            _status.Foreground = Secondary;
            _status.Text = page.ObservedAt is { } at ? L.F("Son okuma: {0}", IncidentContexts.TimeText(at, DateTimeOffset.UtcNow)) : "";
            // The whole organization's list also refreshes the count on the approvals entry.
            if (_subject is null) App.Current.SetOperationsAttention(Operations.AttentionCount(_items, DateTimeOffset.UtcNow));
            Guard(RenderList);
            if (_selectedId is not null) _ = LoadDetail();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _seq) return;
            ShowError(ErrorText(e));
        }
        finally
        {
            if (!_closed && seq == _seq) _refresh.IsEnabled = true;
        }
    }

    private async Task LoadDetail()
    {
        if (_closed || _selectedId is not { } id || App.Current.Credentials() is not { } c) return;
        var seq = ++_detailSeq;
        try
        {
            var item = await c.Gateway.OperationAsync(c.Token, id);
            if (_closed || seq != _detailSeq) return;
            _detail = item;
            _detailError = null;
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _detailSeq) return;
            _detailError = ErrorText(e);
        }
        Guard(RenderDetail);
    }

    private void ShowError(string text)
    {
        _status.Text = text;
        _status.Foreground = new SolidColorBrush(Danger);
    }

    private static Border Badge(string state)
    {
        var color = ToneColor(Operations.Tone(state));
        return new Border
        {
            Child = new TextBlock { Text = Operations.StateText(state), Foreground = new SolidColorBrush(color), FontSize = 12, FontWeight = FontWeights.SemiBold },
            Background = new SolidColorBrush(ColorHelper.FromArgb(40, color.R, color.G, color.B)),
            CornerRadius = new CornerRadius(4),
            Padding = new Thickness(8, 2, 8, 3),
            VerticalAlignment = VerticalAlignment.Center,
        };
    }

    private static TextBlock Muted(string text) =>
        new() { Text = text, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };

    private void RenderList()
    {
        _list.Children.Clear();
        if (!_loaded) return;
        var shown = Operations.Filter(_items, _filter);
        if (shown.Count == 0)
        {
            _list.Children.Add(Muted(Operations.Empty(_items.Count > 0)));
            return;
        }
        var now = DateTimeOffset.UtcNow;
        foreach (var item in shown)
        {
            var card = new StackPanel { Spacing = 4 };
            var head = new Grid { ColumnSpacing = 8 };
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(new TextBlock
            {
                Text = (item.DeviceName ?? Operations.UnknownDevice) + (item.IsSsh ? " · SSH" : ""),
                FontWeight = FontWeights.SemiBold,
                TextTrimming = TextTrimming.CharacterEllipsis,
            });
            var badge = Badge(item.State);
            Grid.SetColumn(badge, 1);
            head.Children.Add(badge);
            card.Children.Add(head);
            card.Children.Add(new TextBlock { Text = Operations.ActionText(item.ActionKind), TextTrimming = TextTrimming.CharacterEllipsis });
            if (item.Summary.Length > 0)
                card.Children.Add(new TextBlock { Text = item.Summary, FontFamily = Mono, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 2, TextWrapping = TextWrapping.Wrap });
            if (Operations.Warning(item.State) is { } warning)
                card.Children.Add(new TextBlock { Text = warning, Foreground = new SolidColorBrush(ToneColor(item.Tone)), FontSize = 12, TextWrapping = TextWrapping.Wrap });
            var meta = new List<string>();
            if (item.RequestedBy.Length > 0) meta.Add(Operations.RequestedByText(item.RequestedBy));
            meta.Add(IncidentContexts.TimeText(item.CreatedAt, now));
            card.Children.Add(new TextBlock { Text = string.Join(" · ", meta), Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis });

            var selected = item.Id == _selectedId;
            var button = new Button
            {
                Content = card,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch,
                Padding = new Thickness(14, 10, 14, 12),
                BorderThickness = new Thickness(item.NeedsAttention || selected ? 2 : 1),
                BorderBrush = item.NeedsAttention ? new SolidColorBrush(Orange)
                    : selected ? new SolidColorBrush(Blue)
                    : (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            };
            var id = item.Id;
            button.Click += (_, _) => Guard(() =>
            {
                _selectedId = id;
                _detail = _items.FirstOrDefault(i => i.Id == id);
                _detailError = null;
                RenderList();
                RenderDetail();
                _ = LoadDetail();
            });
            _list.Children.Add(button);
        }
    }

    private void RenderDetail()
    {
        _details.Children.Clear();
        if (_detailError is { } error)
            _details.Children.Add(new TextBlock { Text = error, Foreground = new SolidColorBrush(Danger), TextWrapping = TextWrapping.Wrap });
        if (_detail is not { } item) return;
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(new TextBlock { Text = item.DeviceName ?? Operations.UnknownDevice, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"] });
        head.Children.Add(Badge(item.State));
        _details.Children.Add(head);
        if (Operations.Warning(item.State) is { } warning)
        {
            var color = ToneColor(item.Tone);
            _details.Children.Add(new Border
            {
                Child = new TextBlock { Text = warning, TextWrapping = TextWrapping.Wrap },
                Background = new SolidColorBrush(ColorHelper.FromArgb(40, color.R, color.G, color.B)),
                BorderBrush = new SolidColorBrush(color),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(12, 8, 12, 10),
            });
        }
        foreach (var (label, value) in Operations.Fields(item, DateTimeOffset.UtcNow))
        {
            var row = new StackPanel { Spacing = 1 };
            row.Children.Add(new TextBlock { Text = label, Foreground = Secondary, FontSize = 12 });
            row.Children.Add(new TextBlock { Text = value, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            _details.Children.Add(row);
        }
        _details.Children.Add(new TextBlock { Text = L.T("Sonuç"), Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) });
        if (item.Result is { } result)
            _details.Children.Add(new TextBox { Text = result, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, AcceptsReturn = true, FontFamily = Mono, MaxHeight = 420 });
        else
            _details.Children.Add(Muted(Operations.NoResult));
    }
}
