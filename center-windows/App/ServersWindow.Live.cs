using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// İzleme → "Canlı Akış": what the AI is doing right now on the account's
/// devices, one line per tool call starting or ending and per update step,
/// newest at the top. Each long-poll reply is drawn at once and the next
/// poll starts right away.
/// GET /api/live/activity is long-polled only while this tab is on screen;
/// the last 1000 lines stay in memory while the app runs and are never
/// written to disk (the local log, Kayıtlar, keeps the completed operations).
/// </summary>
public sealed partial class ServersWindow
{
    private bool _monitorLiveTab;
    private readonly LiveCursor _liveCursor = new();
    private readonly LiveBuffer _liveBuffer = new();
    private CancellationTokenSource? _liveCts;
    private bool _livePaused;
    private bool _liveOnlyErrors;
    private string? _liveDevice;
    private string _liveDevicesSignature = "";
    private string? _liveProblem;

    private RichTextBlock? _liveText;
    private ScrollViewer? _liveScroll;
    private Button? _liveNewLines;
    private Button? _livePause;
    private ComboBox? _liveDevices;
    private TextBlock? _liveStatus;

    // The terminal look of the phone apps: dark background, brand colours.
    private static readonly Windows.UI.Color LiveBackground = ColorHelper.FromArgb(255, 0x0B, 0x0D, 0x11);
    private static readonly Windows.UI.Color LiveStroke = ColorHelper.FromArgb(255, 0x2A, 0x30, 0x3C);
    private static readonly Windows.UI.Color LiveTextColor = ColorHelper.FromArgb(255, 0xF2, 0xF4, 0xF8);
    private static readonly Windows.UI.Color LiveMuted = ColorHelper.FromArgb(255, 0x9A, 0xA3, 0xB2);

    private static Windows.UI.Color LiveColor(LiveTone tone) => tone switch
    {
        LiveTone.Start => FleetAccent,
        LiveTone.Success => FleetSuccess,
        LiveTone.Danger => FleetDanger,
        LiveTone.Warning => FleetWarning,
        LiveTone.Event => FleetAccent,
        _ => LiveMuted,
    };

    /// <summary>The tab's content: toolbar, status line and the terminal-like view.</summary>
    private FrameworkElement BuildLivePanel()
    {
        _livePause = new Button();
        _livePause.Click += (_, _) =>
        {
            // Paused: lines keep arriving in memory; nothing is drawn until "Devam".
            _livePaused = !_livePaused;
            ShowLivePauseState();
            if (!_livePaused) RenderLiveAll();
        };
        var clear = new Button { Content = L.T("Temizle") };
        clear.Click += (_, _) => { _liveBuffer.Clear(); RenderLiveAll(); };
        _liveDevices = new ComboBox { MinWidth = 160 };
        _liveDevices.SelectionChanged += (_, _) =>
        {
            if (_liveDevices.SelectedItem is not ComboBoxItem item) return;
            var id = item.Tag as string;
            if (id == _liveDevice) return;
            _liveDevice = id;
            RenderLiveAll();
        };
        _liveDevicesSignature = "";
        var errors = new CheckBox { Content = L.T("Sadece hatalar"), IsChecked = _liveOnlyErrors, MinWidth = 0 };
        errors.Click += (_, _) => { _liveOnlyErrors = errors.IsChecked == true; RenderLiveAll(); };
        var copy = new Button { Content = L.T("Kopyala") };
        copy.Click += (_, _) =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(LiveFormat.Copy(VisibleLiveLines(), LiveNames()));
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
            Show(L.T("Görünen satırlar kopyalandı."), InfoBarSeverity.Success);
        };
        var toolbar = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        foreach (var element in new FrameworkElement[] { _livePause, clear, _liveDevices, errors, copy })
        {
            element.VerticalAlignment = VerticalAlignment.Center;
            toolbar.Children.Add(element);
        }
        _liveStatus = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary, FontSize = 12 };

        _liveText = new RichTextBlock
        {
            FontFamily = new FontFamily("Cascadia Mono, Consolas"),
            FontSize = 12,
            Foreground = new SolidColorBrush(LiveTextColor),
            IsTextSelectionEnabled = true,
            TextWrapping = TextWrapping.Wrap,
            Padding = new Thickness(12, 10, 12, 10),
        };
        _liveScroll = new ScrollViewer
        {
            Content = _liveText,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        };
        _liveScroll.ViewChanged += (_, _) =>
        {
            if (LiveAtTop() && _liveNewLines is not null) _liveNewLines.Visibility = Visibility.Collapsed;
        };
        _liveNewLines = new Button
        {
            Content = L.T("↑ Yeni satırlar"),
            HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Top,
            Margin = new Thickness(0, 12, 16, 0),
            Visibility = Visibility.Collapsed,
            Style = (Style)Application.Current.Resources["AccentButtonStyle"],
        };
        _liveNewLines.Click += (_, _) => LiveScrollToTop();
        var terminal = new Grid();
        terminal.Children.Add(_liveScroll);
        terminal.Children.Add(_liveNewLines);
        var frame = new Border
        {
            Background = new SolidColorBrush(LiveBackground),
            BorderBrush = new SolidColorBrush(LiveStroke),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(8),
            MinHeight = 240,
            Child = terminal,
        };

        var root = new Grid { RowSpacing = 8 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.Children.Add(new ScrollViewer
        {
            Content = toolbar,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalScrollMode = ScrollMode.Disabled,
        });
        Grid.SetRow(_liveStatus, 1);
        root.Children.Add(_liveStatus);
        Grid.SetRow(frame, 2);
        root.Children.Add(frame);
        ShowLivePauseState();
        return root;
    }

    private void ShowLivePauseState()
    {
        if (_livePause is not null) _livePause.Content = _livePaused ? L.T("Devam") : L.T("Duraklat");
        ShowLiveStatus();
    }

    private void ShowLiveStatus()
    {
        if (_liveStatus is null) return;
        _liveStatus.Foreground = _liveProblem is null ? Secondary : new SolidColorBrush(FleetDanger);
        _liveStatus.Text = _liveProblem
            ?? (_livePaused ? L.F("Duraklatıldı · {0} satır bellekte", _liveBuffer.Lines.Count)
            : _liveBuffer.Lines.Count == 0 ? L.T("Yapay zekâ bir işlem yaptığında satırlar burada anında görünür.")
            : L.F("Canlı · {0} satır", _liveBuffer.Lines.Count));
    }

    /// <summary>The tab is shown: long-poll while it stays on screen.</summary>
    private void StartLive(int visit)
    {
        StopLive();
        _liveProblem = null;
        RefreshLiveDevices();
        RenderLiveAll();
        var cts = new CancellationTokenSource();
        _liveCts = cts;
        _ = LiveLoop(visit, cts);
    }

    /// <summary>The tab, the page or the window is left: the waiting call is cancelled.</summary>
    private void StopLive()
    {
        _liveCts?.Cancel();
        _liveCts = null;
    }

    private async Task LiveLoop(int visit, CancellationTokenSource cts)
    {
        var ct = cts.Token;
        try
        {
            while (!ct.IsCancellationRequested && OnMonitorPage(visit) && _monitorLiveTab)
            {
                // Hidden or minimized: no calls until the window is back.
                if (!MonitorOnScreen) { await Task.Delay(1000, ct); continue; }
                if (App.Current.LiveCredentials() is not { } c) { SetLiveProblem(L.T("Canlı Akış için oturum aç.")); return; }
                try
                {
                    var reply = await c.Gateway.LiveActivityAsync(c.Token, _liveCursor.After, wait: true, ct);
                    if (ct.IsCancellationRequested || !ReferenceEquals(_liveCts, cts)) return;
                    var (reset, lines) = _liveCursor.Accept(reply);
                    if (_liveProblem is not null) SetLiveProblem(null);
                    if (reset)
                    {
                        // The gateway restarted: its numbering starts again from 0.
                        _liveBuffer.Clear();
                        RenderLiveAll();
                        continue;
                    }
                    if (lines.Count == 0) continue;
                    _liveBuffer.Add(lines);
                    RefreshLiveDevices();
                    AppendLive(lines);
                }
                catch (GatewayException e) when (e.Kind == GatewayErrorKind.Unauthorized || e.Status is 403 or 404)
                {
                    // The role (403) or an older server (404): trying again would not help.
                    if (ReferenceEquals(_liveCts, cts)) SetLiveProblem(LiveFormat.Error(e));
                    return;
                }
                catch (GatewayException e)
                {
                    if (!ReferenceEquals(_liveCts, cts)) return;
                    SetLiveProblem(LiveFormat.Error(e) + " " + L.T("3 saniye sonra yeniden denenecek."));
                    await Task.Delay(LiveFormat.RetryAfter, ct);
                }
            }
        }
        catch (OperationCanceledException) { /* the tab was left */ }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void SetLiveProblem(string? problem)
    {
        _liveProblem = problem;
        ShowLiveStatus();
    }

    /// <summary>Device names by id, from the device list and the İzleme read.</summary>
    private static Dictionary<string, string> LiveNames()
    {
        var names = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in App.Current.Fleet) if (item.Name.Length > 0) names[item.Id] = item.Name;
        foreach (var device in App.Current.Devices) if (device.Name.Length > 0) names[device.Id] = device.Name;
        return names;
    }

    /// <summary>The device filter: "Tümü" and each device; rebuilt only when the devices changed.</summary>
    private void RefreshLiveDevices()
    {
        if (_liveDevices is null) return;
        var names = LiveNames();
        var signature = string.Join("|", names.OrderBy(n => n.Key, StringComparer.Ordinal).Select(n => n.Key + ":" + n.Value));
        if (signature == _liveDevicesSignature && _liveDevices.Items.Count > 0) return;
        _liveDevicesSignature = signature;
        var keep = _liveDevice;
        _liveDevices.Items.Clear();
        var all = new ComboBoxItem { Content = L.T("Tümü"), Tag = null };
        _liveDevices.Items.Add(all);
        ComboBoxItem selected = all;
        foreach (var (id, name) in names.OrderBy(n => n.Value, StringComparer.CurrentCultureIgnoreCase))
        {
            var item = new ComboBoxItem { Content = name, Tag = id };
            _liveDevices.Items.Add(item);
            if (string.Equals(id, keep, StringComparison.OrdinalIgnoreCase)) selected = item;
        }
        _liveDevice = selected.Tag as string;
        _liveDevices.SelectedItem = selected;
    }

    private IEnumerable<LiveLine> VisibleLiveLines() => LiveFormat.Visible(_liveBuffer.Lines, _liveDevice, _liveOnlyErrors);

    /// <summary>The view is at (or next to) the top, where the newest line is.</summary>
    private bool LiveAtTop() => _liveScroll is null || _liveScroll.VerticalOffset <= 8;

    private void LiveScrollToTop()
    {
        if (_liveNewLines is not null) _liveNewLines.Visibility = Visibility.Collapsed;
        try { _liveScroll?.ChangeView(null, 0, null, disableAnimation: true); }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>Draws every visible line again, newest first (filter changed, cleared, resumed).</summary>
    private void RenderLiveAll()
    {
        ShowLiveStatus();
        if (_liveText is null || _livePaused) return;
        _liveText.Blocks.Clear();
        var names = LiveNames();
        foreach (var line in LiveFormat.NewestFirst(VisibleLiveLines())) _liveText.Blocks.Add(LiveParagraph(LiveFormat.Row(line, names)));
        LiveScrollToTop();
    }

    /// <summary>
    /// New lines at the top, drawn as soon as the reply arrives. The view
    /// stays on the newest line unless the person scrolled down; then what
    /// they read stays where it is and "↑ Yeni satırlar" appears.
    /// </summary>
    private void AppendLive(IReadOnlyList<LiveLine> lines)
    {
        ShowLiveStatus();
        if (_liveText is null || _livePaused) return;
        var visible = LiveFormat.Visible(lines, _liveDevice, _liveOnlyErrors).ToList();
        if (visible.Count == 0) return;
        var pinned = LiveAtTop();
        var offset = _liveScroll?.VerticalOffset ?? 0;
        var extent = _liveScroll?.ExtentHeight ?? 0;
        var names = LiveNames();
        // Oldest of the reply first, each at the top: the newest ends up first.
        foreach (var line in visible) _liveText.Blocks.Insert(0, LiveParagraph(LiveFormat.Row(line, names)));
        // The cap drops the oldest lines, now at the bottom.
        while (_liveText.Blocks.Count > LiveBuffer.Capacity) _liveText.Blocks.RemoveAt(_liveText.Blocks.Count - 1);
        if (pinned) { LiveScrollToTop(); return; }
        if (_liveNewLines is not null) _liveNewLines.Visibility = Visibility.Visible;
        if (_liveScroll is null) return;
        try
        {
            // Keep the lines being read in place: move down by the height added above them.
            _liveScroll.UpdateLayout();
            var added = _liveScroll.ExtentHeight - extent;
            if (added > 0) _liveScroll.ChangeView(null, offset + added, null, disableAnimation: true);
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>
    /// "14:02:11  venture  ▶ fs_read  C:\x.txt": time and device muted, the
    /// mark (and a finished call) in its colour. An update step: "⤓" and its
    /// sentence, accent while it runs, green when done, red when failed.
    /// </summary>
    private static Paragraph LiveParagraph(LiveRow row)
    {
        var tone = new SolidColorBrush(LiveColor(row.Tone));
        var start = row.Tone == LiveTone.Start;
        var p = new Paragraph();
        p.Inlines.Add(new Run { Text = $"{row.Time}  {row.Device}  ", Foreground = new SolidColorBrush(LiveMuted) });
        p.Inlines.Add(new Run { Text = row.Mark + " ", Foreground = tone, FontWeight = FontWeights.SemiBold });
        p.Inlines.Add(new Run { Text = row.Tool, Foreground = start ? new SolidColorBrush(LiveTextColor) : tone });
        if (row.Detail.Length > 0)
            p.Inlines.Add(new Run { Text = "  " + row.Detail, Foreground = start ? new SolidColorBrush(LiveTextColor) : tone });
        return p;
    }
}
