using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Ayrıntılar" of one alert (INF-22): the read-only evidence bundle of
/// GET /api/alerts/{id}/context — the alert, the last samples, the timeline,
/// failed services, unhealthy containers and the error/warning log lines (the
/// text programs on that machine wrote, marked so), with Yenile and Kopyala
/// (the whole JSON, for pasting into an AI chat). At the top, "Çöz"
/// (AlertFixUi): the app's own fix after the person's confirmation, or a
/// request for their AI. One window per alert. Reading and texts: Core/IncidentContext.cs.
/// </summary>
public sealed class AlertContextWindow : Window
{
    private static readonly Dictionary<string, AlertContextWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    public static void OpenFor(AlertItem item)
    {
        if (!OpenWindows.TryGetValue(item.Id, out var window))
        {
            window = new AlertContextWindow(item);
            OpenWindows[item.Id] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Load();
    }

    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);
    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static FontFamily Mono => new("Cascadia Mono, Consolas");

    private readonly AlertItem _item;
    private readonly Button _refresh = new();
    private readonly Button _copy = new() { IsEnabled = false };
    private readonly InfoBar _info = new() { IsClosable = true };
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
    private readonly StackPanel _body = new() { Spacing = 10, MaxWidth = 980, HorizontalAlignment = HorizontalAlignment.Left };
    private IncidentContext? _context;
    private bool _closed;
    private int _seq;

    private AlertContextWindow(AlertItem item)
    {
        _item = item;
        Title = IncidentContexts.Title(item.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1000, 760));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 5; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        root.Children.Add(new TextBlock { Text = IncidentContexts.Title(item.Name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });

        // Çöz: what is wrong in one sentence, and the fix (the app's own, or the person's AI).
        if (item.IsOpen)
        {
            var fix = new StackPanel { Spacing = 8 };
            fix.Children.Add(CenterUi.Body(HomeStatus.AlertSentence(item)));
            var kind = AlertFixUi.KindFor(item);
            fix.Children.Add(CenterUi.Caption(AlertFixUi.Explain(item)));
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            buttons.Children.Add(AlertFixUi.Button(item, () => Content?.XamlRoot, ShowInfo));
            if (kind != AlertFixKind.Ai) buttons.Children.Add(AlertFixUi.AskAiButton(item, () => Content?.XamlRoot, ShowInfo));
            fix.Children.Add(buttons);
            var tone = item.IsCritical ? StatusTone.Error : StatusTone.Warning;
            var card = CenterUi.Card(fix);
            card.BorderBrush = CenterUi.ToneBrush(tone);
            card.Background = CenterUi.ToneBackground(tone);
            Grid.SetRow(card, 1);
            root.Children.Add(card);
        }

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Click += (_, _) => _ = Load();
        _copy.Content = L.T("Kopyala");
        ToolTipService.SetToolTip(_copy, IncidentContexts.CopyHint);
        _copy.Click += (_, _) => Guard(() =>
        {
            if (_context is null) return;
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(_context.Json);
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
            ShowInfo(IncidentContexts.Copied, InfoBarSeverity.Success);
        });
        tools.Children.Add(_refresh);
        tools.Children.Add(_copy);
        // Geçmiş (INF-15): the metric history of the alert's device or SSH server, when it has one.
        if (MetricHistories.SubjectOf(item) is { } subject)
        {
            var history = new Button { Content = MetricHistories.MenuText };
            ToolTipService.SetToolTip(history, MetricHistories.ButtonTip);
            history.Click += (_, _) => Guard(() => MetricHistoryWindow.OpenFor(subject));
            tools.Children.Add(history);
        }
        Grid.SetRow(tools, 2);
        root.Children.Add(tools);

        Grid.SetRow(_info, 3);
        root.Children.Add(_info);

        _status.Foreground = Secondary;
        _status.Text = L.T("Yükleniyor…");
        Grid.SetRow(_status, 4);
        root.Children.Add(_status);

        var scroll = new ScrollViewer { Content = _body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 5);
        root.Children.Add(scroll);
        Content = root;

        Closed += (_, _) =>
        {
            _closed = true;
            OpenWindows.Remove(_item.Id);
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

    private void ShowInfo(string text, InfoBarSeverity severity)
    {
        if (_closed) return;
        if (text.Length == 0) { _info.IsOpen = false; return; }
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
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
        _refresh.IsEnabled = false;
        if (_context is null) _status.Text = L.T("Yükleniyor…");
        try
        {
            var context = await c.Gateway.AlertContextAsync(c.Token, _item.Id);
            if (_closed || seq != _seq) return;
            _context = context;
            _copy.IsEnabled = true;
            Guard(Render);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _seq) return;
            ShowError(e is GatewayException { Status: 404, Code.Length: 0 }
                ? L.T("Bu sunucu alarm ayrıntılarını henüz desteklemiyor.")
                : e is GatewayException g ? g.Message : L.T("Ayrıntılar şu an okunamadı."));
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

    private static Border Card(UIElement child) => new()
    {
        Child = child,
        Padding = new Thickness(14, 10, 14, 12),
        CornerRadius = new CornerRadius(8),
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
        BorderThickness = new Thickness(1),
    };

    private static TextBlock Section(string text) =>
        new() { Text = text, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };

    private static TextBlock Muted(string text) =>
        new() { Text = text, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };

    private void Render()
    {
        if (_context is not { } context) return;
        var now = DateTimeOffset.UtcNow;
        _status.Foreground = Secondary;
        _status.Text = context.GeneratedAt is { } at ? L.F("Hazırlandı: {0}", IncidentContexts.TimeText(at, now)) : "";
        if (context.Partial) ShowInfo(IncidentContexts.PartialNote, InfoBarSeverity.Warning);
        else if (context.Truncated) ShowInfo(IncidentContexts.TruncatedNote, InfoBarSeverity.Informational);
        else _info.IsOpen = false;
        _body.Children.Clear();

        // ---- header ----
        var alert = context.Alert ?? _item;
        var color = !alert.IsOpen ? Success : alert.IsCritical ? Danger : Warning;
        var head = new StackPanel { Spacing = 4 };
        var line = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        var name = context.Target.Name.Length > 0 ? context.Target.Name : alert.Name;
        line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = name, FontWeight = FontWeights.SemiBold });
        line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + Alerts.RuleText(alert) });
        head.Children.Add(line);
        var meta = Alerts.SeverityText(alert.Severity) + " · " + Alerts.StateText(alert.State) + " · " + IncidentContexts.AlertTimes(alert, now);
        head.Children.Add(new TextBlock { Text = meta, FontSize = 12, Foreground = new SolidColorBrush(color), TextWrapping = TextWrapping.Wrap });
        if (context.Target.Online is { } online)
            head.Children.Add(new TextBlock
            {
                Text = (online ? L.T("Çevrimiçi") : L.T("Çevrimdışı")) + (context.Target.Platform.Length > 0 ? " · " + context.Target.Platform : ""),
                FontSize = 12,
                Foreground = Secondary,
            });
        _body.Children.Add(Card(head));

        // ---- samples ----
        _body.Children.Add(Section(L.T("Son ölçümler")));
        var samples = IncidentContexts.LatestSamples(context);
        if (samples.Count == 0) _body.Children.Add(Muted(L.T("Bu aralıkta ölçüm yok.")));
        else
        {
            var table = new Grid { ColumnSpacing = 24, RowSpacing = 2 };
            // GPU and CPU temperature columns only when the samples have them (INF-14).
            var gpuTemp = IncidentContexts.HasGpuTemp(samples);
            var cpuTemp = IncidentContexts.HasCpuTemp(samples);
            var columns = 4 + (gpuTemp ? 1 : 0) + (cpuTemp ? 1 : 0);
            for (var i = 0; i < columns; i++) table.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            void Cell(int row, int column, string text, bool header = false)
            {
                var cell = new TextBlock { Text = text, FontSize = 12, FontWeight = header ? FontWeights.SemiBold : FontWeights.Normal };
                if (header) cell.Foreground = Secondary;
                Grid.SetRow(cell, row);
                Grid.SetColumn(cell, column);
                table.Children.Add(cell);
            }
            table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            Cell(0, 0, L.T("Saat"), true);
            Cell(0, 1, L.T("İşlemci"), true);
            Cell(0, 2, L.T("Bellek"), true);
            Cell(0, 3, L.T("Disk"), true);
            var gpuColumn = 4;
            var cpuColumn = gpuTemp ? 5 : 4;
            if (gpuTemp) Cell(0, gpuColumn, L.T("GPU sıcaklığı"), true);
            if (cpuTemp) Cell(0, cpuColumn, L.T("İşlemci sıcaklığı"), true);
            for (var i = 0; i < samples.Count; i++)
            {
                var s = samples[i];
                table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                Cell(i + 1, 0, IncidentContexts.TimeText(s.At, now) + (s.Online == false ? " · " + L.T("Çevrimdışı") : ""));
                Cell(i + 1, 1, IncidentContexts.Percent(s.Cpu));
                Cell(i + 1, 2, IncidentContexts.Percent(s.Memory));
                Cell(i + 1, 3, IncidentContexts.Percent(s.Disk));
                if (gpuTemp) Cell(i + 1, gpuColumn, IncidentContexts.Temperature(s.GpuTempMax));
                if (cpuTemp) Cell(i + 1, cpuColumn, IncidentContexts.Temperature(s.CpuTemp));
            }
            _body.Children.Add(Card(table));
        }

        // ---- timeline ----
        _body.Children.Add(Section(L.T("Zaman çizelgesi")));
        if (context.Timeline.Count == 0) _body.Children.Add(Muted(L.T("Bu aralıkta kayıt yok.")));
        else
        {
            var list = new StackPanel { Spacing = 4 };
            foreach (var e in context.Timeline)
            {
                var row = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, FontSize = 13 };
                row.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = IncidentContexts.TimeText(e.At, now) + "  " });
                row.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = IncidentContexts.KindText(e.Kind), FontWeight = FontWeights.SemiBold });
                if (e.Text.Length > 0) row.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + e.Text });
                list.Children.Add(row);
            }
            _body.Children.Add(Card(list));
        }

        // ---- services and containers ----
        AddEntries(L.T("Duran servisler"), context.FailedServices, context.ServicesError, L.T("Duran servis yok."));
        AddEntries(L.T("Sağlıksız konteynerler"), context.UnhealthyContainers, context.ContainersError, L.T("Sağlıksız konteyner yok."));

        // ---- logs ----
        _body.Children.Add(Section(L.T("Hata ve uyarı satırları")));
        var source = IncidentContexts.SourceText(context.LogSource);
        _body.Children.Add(new TextBlock
        {
            Text = IncidentContexts.UntrustedNote + (source.Length > 0 ? " (" + source + ")" : ""),
            Foreground = new SolidColorBrush(Warning),
            FontSize = 12,
            TextWrapping = TextWrapping.Wrap,
        });
        if (context.LogsError is { } logsError) _body.Children.Add(Muted(IncidentContexts.SectionError(logsError)));
        else if (context.Logs.Count == 0) _body.Children.Add(Muted(L.T("Bu aralıkta hata ya da uyarı yok.")));
        else
        {
            var text = new TextBlock
            {
                Text = string.Join("\n", context.Logs.Select(l => IncidentContexts.LogLineText(l, now))),
                FontFamily = Mono,
                FontSize = 12,
                IsTextSelectionEnabled = true,
                TextWrapping = TextWrapping.NoWrap,
            };
            var scroll = new ScrollViewer
            {
                Content = text,
                MaxHeight = 360,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollMode = ScrollMode.Auto,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            };
            _body.Children.Add(Card(scroll));
        }
    }

    private void AddEntries(string title, List<IncidentEntry> entries, string? error, string empty)
    {
        _body.Children.Add(Section(title));
        if (error is not null)
        {
            _body.Children.Add(Muted(IncidentContexts.SectionError(error)));
            return;
        }
        if (entries.Count == 0)
        {
            _body.Children.Add(Muted(empty));
            return;
        }
        var list = new StackPanel { Spacing = 4 };
        foreach (var entry in entries)
        {
            var row = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
            row.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = entry.Name, FontFamily = Mono });
            if (entry.Detail.Length > 0) row.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = "  " + entry.Detail, Foreground = Secondary });
            list.Children.Add(row);
        }
        _body.Children.Add(Card(list));
    }
}
