using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Geçmiş" of one agent device or shared SSH server (INF-15): the server's
/// metric history (GET …/metrics?range=…) as stacked line charts, one per
/// series the machine sends, with a range picker (1 sa … 1 yıl). Lines break
/// at gaps, offline stretches are shaded and hovering shows the value at that
/// point. Read-only. One window per subject. Reading and texts: Core/MetricHistory.cs.
/// </summary>
public sealed class MetricHistoryWindow : Window
{
    private static readonly Dictionary<string, MetricHistoryWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new MetricHistoryWindow(subject);
            OpenWindows[subject.Key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Load();
    }

    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];

    private readonly DeviceSubject _subject;
    private readonly Button _refresh = new();
    private readonly List<ToggleButton> _rangeButtons = [];
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
    private readonly StackPanel _body = new() { Spacing = 12, MaxWidth = 1100, HorizontalAlignment = HorizontalAlignment.Stretch };
    private string _range = MetricHistories.DefaultRange;
    private MetricHistory? _history;
    private bool _closed;
    private int _seq;

    private MetricHistoryWindow(DeviceSubject subject)
    {
        _subject = subject;
        Title = MetricHistories.Title(subject.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1000, 820));
        try { AppWindow.SetIcon(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 3; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        root.Children.Add(new TextBlock { Text = MetricHistories.Title(subject.Name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        foreach (var range in MetricHistories.Ranges)
        {
            var chip = new ToggleButton { Content = MetricHistories.RangeText(range), IsChecked = range == _range, Padding = new Thickness(12, 4, 12, 5) };
            chip.Click += (_, _) => Guard(() =>
            {
                _range = range;
                foreach (var other in _rangeButtons) other.IsChecked = ReferenceEquals(other, chip);
                _ = Load();
            });
            _rangeButtons.Add(chip);
            tools.Children.Add(chip);
        }
        var refreshLabel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        refreshLabel.Children.Add(Icons.Make(IconName.Refresh, size: 14));
        refreshLabel.Children.Add(new TextBlock { Text = L.T("Yenile") });
        _refresh.Content = refreshLabel;
        _refresh.Margin = new Thickness(12, 0, 0, 0);
        _refresh.Click += (_, _) => _ = Load();
        tools.Children.Add(_refresh);
        var toolsScroll = new ScrollViewer
        {
            Content = tools,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollMode = ScrollMode.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollMode = ScrollMode.Disabled,
        };
        Grid.SetRow(toolsScroll, 1);
        root.Children.Add(toolsScroll);

        _status.Foreground = Secondary;
        _status.Text = L.T("Yükleniyor…");
        Grid.SetRow(_status, 2);
        root.Children.Add(_status);

        var scroll = new ScrollViewer { Content = _body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 3);
        root.Children.Add(scroll);
        Content = root;

        Closed += (_, _) =>
        {
            _closed = true;
            OpenWindows.Remove(_subject.Key);
        };
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task Load()
    {
        if (_closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        var seq = ++_seq;
        var range = _range;
        _refresh.IsEnabled = false;
        _status.Foreground = Secondary;
        _status.Text = L.T("Yükleniyor…");
        try
        {
            var history = await c.Gateway.MetricHistoryAsync(c.Token, _subject, range);
            if (_closed || seq != _seq) return;
            _history = history;
            Guard(Render);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _seq) return;
            _history = null;
            _body.Children.Clear();
            // A 404 without a code: a gateway from before the history routes.
            ShowError(e is GatewayException { Status: 404, Code.Length: 0 } ? MetricHistories.Unsupported
                : DeviceSubject.SshErrorText(e, _subject.IsSsh)
                ?? (e is GatewayException g ? g.Message : MetricHistories.LoadFailed));
        }
        finally
        {
            if (!_closed && seq == _seq) _refresh.IsEnabled = true;
        }
    }

    private void ShowError(string text)
    {
        _status.Text = text;
        _status.Foreground = new SolidColorBrush(Danger);
    }

    private void Render()
    {
        if (_history is not { } history) return;
        _body.Children.Clear();
        if (history.Points.Count == 0 || history.Series.Count == 0)
        {
            _status.Foreground = Secondary;
            _status.Text = MetricHistories.Empty;
            return;
        }
        var legend = MetricHistories.OfflineLegend;
        if (history.Series.Any(s => MetricHistories.MaxSeriesOf(s) is not null)) legend += " · " + MetricHistories.MaxLegend;
        _status.Foreground = Secondary;
        _status.Text = legend;
        var window = MetricHistories.Window(history, DateTimeOffset.UtcNow);
        var offline = MetricHistories.OfflineSpans(history);
        for (var i = 0; i < history.Series.Count; i++)
        {
            var series = history.Series[i];
            var chart = new HistoryChart(history, series, Charts.Palette[i % (Charts.Palette.Length - 1)], window, offline);
            _body.Children.Add(chart.Root);
        }
    }

    /// <summary>One series as a line chart with its axes, the offline shading and the hover readout.</summary>
    private sealed class HistoryChart
    {
        private const double ChartHeight = 170, PlotTop = 8, PlotBottom = 146, PlotLeft = 44, PlotRight = 10;

        private readonly MetricHistory _history;
        private readonly string _series;
        private readonly Windows.UI.Color _color;
        private readonly (DateTimeOffset From, DateTimeOffset To) _window;
        private readonly List<MetricSpan> _offline;
        private readonly (double Min, double Max) _axis;
        private readonly Canvas _canvas = new() { Height = ChartHeight, HorizontalAlignment = HorizontalAlignment.Stretch, Background = new SolidColorBrush(Colors.Transparent) };
        private readonly TextBlock _readout = new() { FontSize = 12, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        private readonly Line _cursor = new() { StrokeThickness = 1, Visibility = Visibility.Collapsed };
        private readonly Ellipse _dot = new() { Width = 7, Height = 7, Visibility = Visibility.Collapsed };
        private double _width;

        public FrameworkElement Root { get; }

        public HistoryChart(MetricHistory history, string series, Windows.UI.Color color, (DateTimeOffset From, DateTimeOffset To) window, List<MetricSpan> offline)
        {
            _history = history;
            _series = series;
            _color = color;
            _window = window;
            _offline = offline;
            _axis = MetricHistories.Axis(history, series);
            _readout.Foreground = Secondary;
            _cursor.Stroke = Secondary;
            _dot.Fill = new SolidColorBrush(color);

            var head = new Grid();
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(new TextBlock { Text = MetricHistories.SeriesTitle(series), FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
            Grid.SetColumn(_readout, 1);
            head.Children.Add(_readout);
            ShowLatest();

            _canvas.SizeChanged += (_, e) => Guard(() =>
            {
                if (Math.Abs(e.NewSize.Width - _width) < 0.5) return;
                _width = e.NewSize.Width;
                Draw();
            });
            _canvas.PointerMoved += (_, e) => Guard(() => Hover(e.GetCurrentPoint(_canvas).Position.X));
            _canvas.PointerPressed += (_, e) => Guard(() => Hover(e.GetCurrentPoint(_canvas).Position.X));
            _canvas.PointerExited += (_, _) => Guard(ClearHover);

            var panel = new StackPanel { Spacing = 6 };
            panel.Children.Add(head);
            panel.Children.Add(_canvas);
            Root = new Border
            {
                Child = panel,
                Padding = new Thickness(14, 10, 14, 8),
                CornerRadius = new CornerRadius(8),
                Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
                BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
                BorderThickness = new Thickness(1),
            };
        }

        private void ShowLatest() =>
            _readout.Text = L.F("son: {0}", MetricHistories.ValueText(_series, MetricHistories.Latest(_history, _series)));

        private double PlotWidth => Math.Max(1, _width - PlotLeft - PlotRight);

        private double X(DateTimeOffset t)
        {
            var span = Math.Max(1, (_window.To - _window.From).TotalMilliseconds);
            return PlotLeft + Math.Clamp((t - _window.From).TotalMilliseconds / span, 0, 1) * PlotWidth;
        }

        private double Y(double v)
        {
            var span = Math.Max(1e-9, _axis.Max - _axis.Min);
            var f = Math.Clamp((v - _axis.Min) / span, 0, 1);
            return PlotBottom - f * (PlotBottom - PlotTop);
        }

        private DateTimeOffset TimeAt(double x)
        {
            var f = Math.Clamp((x - PlotLeft) / PlotWidth, 0, 1);
            return _window.From + TimeSpan.FromMilliseconds(f * (_window.To - _window.From).TotalMilliseconds);
        }

        private static TextBlock Label(string text) => new() { Text = text, FontSize = 10, Foreground = Secondary };

        private void Draw()
        {
            _canvas.Children.Clear();
            if (_width < PlotLeft + PlotRight + 10) return;
            _canvas.Clip = new RectangleGeometry { Rect = new Windows.Foundation.Rect(0, 0, _width, ChartHeight) };
            var grid = (Brush)Application.Current.Resources["ControlStrokeColorDefaultBrush"];

            // Offline stretches, shaded under everything.
            foreach (var span in _offline)
            {
                var x0 = X(span.From);
                var x1 = Math.Max(X(span.To), x0 + 2);
                var shade = new Rectangle { Width = x1 - x0, Height = PlotBottom - PlotTop, Fill = new SolidColorBrush(ColorHelper.FromArgb(48, 0x94, 0xA3, 0xB8)) };
                Canvas.SetLeft(shade, x0);
                Canvas.SetTop(shade, PlotTop);
                _canvas.Children.Add(shade);
            }

            // Horizontal grid lines and the value axis.
            foreach (var f in new[] { 0.0, 0.5, 1.0 })
            {
                var v = _axis.Min + f * (_axis.Max - _axis.Min);
                var y = Y(v);
                _canvas.Children.Add(new Line { X1 = PlotLeft, X2 = _width - PlotRight, Y1 = y, Y2 = y, Stroke = grid, StrokeThickness = f == 0 ? 1 : 0.5, Opacity = f == 0 ? 1 : 0.6 });
                var label = Label(MetricHistories.ValueText(_series, v));
                label.Width = PlotLeft - 6;
                label.TextAlignment = TextAlignment.Right;
                Canvas.SetLeft(label, 0);
                Canvas.SetTop(label, y - 7);
                _canvas.Children.Add(label);
            }

            // Time axis in the viewer's time.
            var ticks = MetricHistories.Ticks(_window.From, _window.To, _width < 420 ? 3 : 5);
            for (var i = 0; i < ticks.Count; i++)
            {
                var label = Label(MetricHistories.AxisText(ticks[i], _history.Range));
                label.Width = 60;
                label.TextAlignment = i == 0 ? TextAlignment.Left : i == ticks.Count - 1 ? TextAlignment.Right : TextAlignment.Center;
                var x = X(ticks[i]);
                Canvas.SetLeft(label, i == 0 ? x : i == ticks.Count - 1 ? x - 60 : x - 30);
                Canvas.SetTop(label, PlotBottom + 4);
                _canvas.Children.Add(label);
            }

            // The bucket maximum as a faint line, then the average on top; both break at gaps.
            if (MetricHistories.MaxSeriesOf(_series) is { } maxSeries) DrawLines(maxSeries, 1, 0.35);
            DrawLines(_series, 1.8, 1);

            _canvas.Children.Add(_cursor);
            _canvas.Children.Add(_dot);
        }

        private void DrawLines(string series, double thickness, double opacity)
        {
            var brush = new SolidColorBrush(_color);
            foreach (var segment in MetricHistories.Segments(_history, series))
            {
                if (segment.Points.Count == 1)
                {
                    var (t, v) = segment.Points[0];
                    var dot = new Ellipse { Width = 3 + thickness, Height = 3 + thickness, Fill = brush, Opacity = opacity };
                    Canvas.SetLeft(dot, X(t) - dot.Width / 2);
                    Canvas.SetTop(dot, Y(v) - dot.Height / 2);
                    _canvas.Children.Add(dot);
                    continue;
                }
                var points = new PointCollection();
                foreach (var (t, v) in segment.Points) points.Add(new Windows.Foundation.Point(X(t), Y(v)));
                _canvas.Children.Add(new Polyline
                {
                    Points = points,
                    Stroke = brush,
                    StrokeThickness = thickness,
                    StrokeLineJoin = PenLineJoin.Round,
                    Opacity = opacity,
                });
            }
        }

        private void Hover(double x)
        {
            if (_width <= 0 || MetricHistories.Nearest(_history, TimeAt(x)) is not { } point) return;
            var px = X(point.T);
            _cursor.X1 = px;
            _cursor.X2 = px;
            _cursor.Y1 = PlotTop;
            _cursor.Y2 = PlotBottom;
            _cursor.Visibility = Visibility.Visible;
            if (point[_series] is { } v)
            {
                Canvas.SetLeft(_dot, px - 3.5);
                Canvas.SetTop(_dot, Y(v) - 3.5);
                _dot.Visibility = Visibility.Visible;
            }
            else _dot.Visibility = Visibility.Collapsed;
            _readout.Text = MetricHistories.PointText(_history, point, _series);
        }

        private void ClearHover()
        {
            _cursor.Visibility = Visibility.Collapsed;
            _dot.Visibility = Visibility.Collapsed;
            ShowLatest();
        }
    }
}
