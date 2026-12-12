using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Ağ ve güvenlik (read-only): an agent device's or a shared SSH server's
/// security summary, firewall and listening ports, read over the gateway
/// (GET /api/devices/{id}/network and …/security, or the same under
/// /api/ssh-targets/{target_id}: Core/DeviceSubject.cs). Opened next to
/// Servisler from the İzleme card menu and the cards under Sunucular. Both
/// replies are read in parallel when the window opens and on Yenile; each
/// section shows its own error (offline, agent too old, the computer that
/// reaches the server offline) while the other still shows. No actions.
/// Reading, the exposed filter, the check titles and the texts are
/// Core/DeviceNetwork.cs. One window per device or server.
/// </summary>
public sealed class DeviceNetworkWindow : Window
{
    private static readonly Dictionary<string, DeviceNetworkWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Opens the device's or SSH server's Ağ ve güvenlik window (a second call brings it forward and reads again).</summary>
    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new DeviceNetworkWindow(subject);
            OpenWindows[subject.Key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        _ = window.Refresh();
    }

    private readonly DeviceSubject _subject;
    private readonly TextBlock _summary = new() { TextWrapping = TextWrapping.Wrap };
    private readonly Button _refresh = new();
    private readonly StackPanel _security = new() { Spacing = 2 };
    private readonly StackPanel _firewall = new() { Spacing = 4 };
    private readonly StackPanel _ports = new() { Spacing = 0 };
    private readonly TextBlock _portCounts = new() { VerticalAlignment = VerticalAlignment.Center, FontSize = 12 };
    private readonly ToggleButton _exposedOnly = new() { Padding = new Thickness(12, 4, 12, 5), VerticalAlignment = VerticalAlignment.Center };
    private NetworkReport? _network;
    private string? _networkError;
    private bool _reading, _closed;
    private int _readSeq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x34, 0xD3, 0x99);

    private DeviceNetworkWindow(DeviceSubject subject)
    {
        _subject = subject;
        Title = DeviceNetwork.Title(subject.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(980, 780));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var headGrid = new Grid { ColumnSpacing = 12 };
        headGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        headGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var head = new StackPanel { Spacing = 2 };
        head.Children.Add(new TextBlock { Text = DeviceNetwork.Title(subject.Name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        _summary.Foreground = Secondary;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        head.Children.Add(new TextBlock { Text = DeviceNetwork.ReadOnlyLine, Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
        headGrid.Children.Add(head);
        var refreshLabel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        refreshLabel.Children.Add(Icons.Make(IconName.Refresh, size: 14));
        refreshLabel.Children.Add(new TextBlock { Text = L.T("Yenile") });
        _refresh.Content = refreshLabel;
        _refresh.VerticalAlignment = VerticalAlignment.Top;
        _refresh.Click += (_, _) => _ = Refresh();
        Grid.SetColumn(_refresh, 1);
        headGrid.Children.Add(_refresh);
        root.Children.Add(headGrid);

        var body = new StackPanel { Spacing = 14, Padding = new Thickness(0, 0, 12, 12) };
        body.Children.Add(Section(DeviceNetwork.SecurityHeader, null, _security));
        body.Children.Add(Section(DeviceNetwork.FirewallHeader, null, _firewall));
        var portTools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        _portCounts.Foreground = Secondary;
        portTools.Children.Add(_portCounts);
        _exposedOnly.Content = DeviceNetwork.ExposedOnlyText;
        _exposedOnly.Click += (_, _) => Guard(RenderPorts);
        portTools.Children.Add(_exposedOnly);
        body.Children.Add(Section(DeviceNetwork.PortsHeader, portTools, _ports));
        var scroll = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 1);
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

    private static UIElement Section(string title, UIElement? tools, UIElement content)
    {
        var panel = new StackPanel { Spacing = 8 };
        var top = new Grid { ColumnSpacing = 12 };
        top.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        top.Children.Add(new TextBlock { Text = title, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], VerticalAlignment = VerticalAlignment.Center });
        if (tools is not null)
        {
            Grid.SetColumn((FrameworkElement)tools, 1);
            top.Children.Add(tools);
        }
        panel.Children.Add(top);
        panel.Children.Add(new Border
        {
            Child = content,
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(12, 8, 12, 8),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
        });
        return panel;
    }

    private static Brush ToneBrush(ContainerTone tone) => tone switch
    {
        ContainerTone.Success => new SolidColorBrush(Success),
        ContainerTone.Warning => new SolidColorBrush(Warning),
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

    private static TextBlock Line(string text, Brush? brush = null, double size = 13) => new()
    {
        Text = text,
        FontSize = size,
        TextWrapping = TextWrapping.Wrap,
        IsTextSelectionEnabled = true,
        Foreground = brush ?? (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"],
    };

    private static void ShowMessage(StackPanel panel, string text, Brush brush)
    {
        panel.Children.Clear();
        panel.Children.Add(Line(text, brush));
    }

    // ---- reading ----

    private async Task Refresh()
    {
        if (_reading || _closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            _summary.Text = L.T("Görmek için oturum aç.");
            return;
        }
        _reading = true;
        _refresh.IsEnabled = false;
        var seq = ++_readSeq;
        try
        {
            var network = c.Gateway.NetworkAsync(c.Token, _subject);
            var security = c.Gateway.SecurityAsync(c.Token, _subject);
            try { await Task.WhenAll(network, security); } catch (Exception) { /* each is looked at below */ }
            if (_closed || seq != _readSeq) return;

            if (security.IsCompletedSuccessfully) RenderSecurity(security.Result);
            else ShowMessage(_security, DeviceNetwork.Error(Failure(security), _subject.IsSsh), new SolidColorBrush(Danger));

            if (network.IsCompletedSuccessfully)
            {
                _network = network.Result;
                _networkError = null;
            }
            else
            {
                _network = null;
                _networkError = DeviceNetwork.Error(Failure(network), _subject.IsSsh);
            }
            RenderFirewall();
            RenderPorts();
            var at = security.IsCompletedSuccessfully && security.Result.GeneratedAt is { } g ? g : DateTimeOffset.Now;
            _summary.Text = security.IsCompletedSuccessfully || network.IsCompletedSuccessfully
                ? DeviceNetwork.ReadAt(at)
                : L.F("Son deneme {0}", DateTime.Now.ToString("T", L.Culture));
        }
        catch (Exception e) { App.LogCrash(e); }
        finally
        {
            _reading = false;
            if (!_closed) _refresh.IsEnabled = true;
        }
    }

    private static Exception Failure(Task task)
    {
        var e = task.Exception?.GetBaseException() ?? new TaskCanceledException();
        if (e is not GatewayException) App.LogCrash(e);
        return e;
    }

    // ---- sections ----

    private void RenderSecurity(SecuritySummary summary)
    {
        _security.Children.Clear();
        if (summary.Checks.Count == 0)
        {
            _security.Children.Add(Line(DeviceNetwork.NoChecks, Secondary));
            return;
        }
        _security.Children.Add(Line(DeviceNetwork.SecurityCounts(summary.Checks), Secondary, 12));
        foreach (var check in DeviceNetwork.Ordered(summary.Checks))
        {
            var brush = ToneBrush(DeviceNetwork.StatusTone(check.Status));
            var grid = new Grid { ColumnSpacing = 10, Padding = new Thickness(0, 6, 0, 6) };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 10, Height = 10, Fill = brush, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 5, 0, 0) });
            var text = new StackPanel { Spacing = 1 };
            text.Children.Add(new TextBlock { Text = DeviceNetwork.CheckTitle(check), FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
            if (check.Detail.Length > 0) text.Children.Add(Line(check.Detail, Secondary, 12));
            Grid.SetColumn(text, 1);
            grid.Children.Add(text);
            var badge = Badge(DeviceNetwork.StatusText(check.Status), brush);
            badge.VerticalAlignment = VerticalAlignment.Top;
            Grid.SetColumn(badge, 2);
            grid.Children.Add(badge);
            _security.Children.Add(grid);
        }
    }

    private void RenderFirewall()
    {
        if (_networkError is { } error)
        {
            ShowMessage(_firewall, error, new SolidColorBrush(Danger));
            return;
        }
        if (_network is not { } report) return;
        if (report.Firewall is not { } f)
        {
            ShowMessage(_firewall, report.FirewallError ?? L.T("Okunamadı."), new SolidColorBrush(Danger));
            return;
        }
        _firewall.Children.Clear();
        var top = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        top.Children.Add(Badge(DeviceNetwork.FirewallStateText(f), ToneBrush(DeviceNetwork.FirewallTone(f))));
        if (DeviceNetwork.ProductName(f.Product) is { } product)
            top.Children.Add(new TextBlock { Text = product, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        if (DeviceNetwork.RulesText(f) is { } rules)
            top.Children.Add(new TextBlock { Text = rules, Foreground = Secondary, FontSize = 12, VerticalAlignment = VerticalAlignment.Center });
        _firewall.Children.Add(top);
        if (f.Summary.Length > 0) _firewall.Children.Add(Line(f.Summary, Secondary, 12));
        foreach (var profile in f.Profiles) _firewall.Children.Add(Line(DeviceNetwork.ProfileText(profile), null, 12));
        if (f.Error is { } fe) _firewall.Children.Add(Line(DeviceNetwork.CodeText(fe), new SolidColorBrush(Warning), 12));
    }

    private void RenderPorts()
    {
        if (_closed) return;
        if (_networkError is { } error)
        {
            _portCounts.Text = "";
            ShowMessage(_ports, error, new SolidColorBrush(Danger));
            return;
        }
        if (_network is not { } report) return;
        if (report.Ports is not { } list)
        {
            _portCounts.Text = "";
            ShowMessage(_ports, report.PortsError ?? L.T("Okunamadı."), new SolidColorBrush(Danger));
            return;
        }
        _portCounts.Text = DeviceNetwork.PortCounts(list);
        _ports.Children.Clear();
        if (list.Partial || list.Note is not null)
            _ports.Children.Add(Line(list.Note ?? DeviceNetwork.PartialNote, new SolidColorBrush(Warning), 12));
        var exposedOnly = _exposedOnly.IsChecked == true;
        var rows = DeviceNetwork.Visible(list.Ports, exposedOnly);
        if (rows.Count == 0)
        {
            _ports.Children.Add(Line(exposedOnly ? DeviceNetwork.NoExposedPorts : DeviceNetwork.NoPorts, Secondary));
            return;
        }
        foreach (var p in rows)
        {
            var grid = new Grid { ColumnSpacing = 12, Padding = new Thickness(0, 4, 0, 4) };
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(56) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(240) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            grid.Children.Add(new TextBlock { Text = DeviceNetwork.ProtoText(p), Foreground = Secondary, FontSize = 12, VerticalAlignment = VerticalAlignment.Center });
            var endpoint = new TextBlock { Text = DeviceNetwork.Endpoint(p), FontFamily = new FontFamily("Consolas"), IsTextSelectionEnabled = true, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(endpoint, 1);
            grid.Children.Add(endpoint);
            var process = new TextBlock { Text = DeviceNetwork.ProcessText(p), IsTextSelectionEnabled = true, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
            if (p.User is { } user) ToolTipService.SetToolTip(process, user);
            Grid.SetColumn(process, 2);
            grid.Children.Add(process);
            if (p.Exposed)
            {
                var badge = Badge(DeviceNetwork.ExposedBadge, new SolidColorBrush(Warning));
                Grid.SetColumn(badge, 3);
                grid.Children.Add(badge);
            }
            _ports.Children.Add(grid);
        }
    }
}
