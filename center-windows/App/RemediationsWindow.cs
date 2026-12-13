using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Öneriler (P6b, INF-23): the multi-step fixes an AI proposed, newest first,
/// with a state badge and the filters Tümü / Onay bekleyen / Süren / Biten; on
/// the right the selected proposal: target, linked alert, diagnosis, risk, each
/// step (tool in words, its arguments and why), the verification checks, the
/// expiry, and the progress and results of a run. Onayla (after a dialog that
/// lists the steps) sends back the stepsHash of exactly the detail on screen;
/// Reddet takes an optional reason; İptal stops a run before its next step.
/// Nothing is ever approved without the person (docs/REMEDIATION.md). Reads
/// every 5 s while open, and on Yenile. Reading and texts: Core/Remediations.cs.
/// Above the list: the AI's pending proposals to remove a device record
/// (device name, last seen, the AI's reason, "Onayla ve kaldır" for admins
/// after a confirmation, "Reddet"; Core/DeviceRemovals.cs).
/// One window for every device, and one per device opened from its card
/// (GET /api/remediations?deviceId=…; no device-removal section there).
/// Onayla shows only when the server says this person may approve
/// (canApprove: admin, in an app); an operator sees Reddet and İptal.
/// </summary>
public sealed class RemediationsWindow : Window
{
    private static readonly Dictionary<string, RemediationsWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Opens the window, with the proposal <paramref name="id"/> selected when given (a notification's click);
    /// every device (<paramref name="subject"/> null) or one device from its card.
    /// </summary>
    public static void OpenFor(string? id = null, DeviceSubject? subject = null)
    {
        var key = subject?.Key ?? "all";
        if (!OpenWindows.TryGetValue(key, out var window))
        {
            window = new RemediationsWindow(subject, key);
            OpenWindows[key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        if (id is { Length: > 0 } && Remediations.ItemPath(id) is not null) window.Select(id.ToLowerInvariant());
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
    private readonly StackPanel _removals = new() { Spacing = 8 };
    private DeviceRemovalPage _removalPage = DeviceRemovalPage.Empty;
    private string? _removalError;
    private readonly StackPanel _details = new() { Spacing = 8 };
    private readonly DispatcherTimer _timer = new() { Interval = Remediations.OpenEvery };
    private List<RemediationItem> _items = [];
    private RemediationFilter _filter = RemediationFilter.All;
    private string? _selectedId;
    private RemediationItem? _detail;
    private string? _detailError;
    private string? _actionError;
    private bool _loaded, _closed, _busy, _dialogOpen;
    private int _seq, _detailSeq;

    private RemediationsWindow(DeviceSubject? subject, string key)
    {
        _subject = subject;
        _key = key;
        Title = Remediations.Title(subject?.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1180, 800));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 3; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        root.Children.Add(new TextBlock { Text = Remediations.Title(subject?.Name), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        _refresh.Content = IconText(IconName.Refresh, L.T("Yenile"));
        _refresh.Margin = new Thickness(0, 0, 6, 0);
        _refresh.Click += (_, _) => _ = Load();
        tools.Children.Add(_refresh);
        var chips = new List<(ToggleButton Chip, RemediationFilter Filter)>();
        foreach (var filter in Remediations.Filters)
        {
            var chip = new ToggleButton { Content = Remediations.FilterText(filter), IsChecked = filter == _filter, Padding = new Thickness(12, 4, 12, 5), VerticalAlignment = VerticalAlignment.Center };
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
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(2, GridUnitType.Star) });
        columns.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });
        var left = new StackPanel { Spacing = 12 };
        left.Children.Add(_removals);
        left.Children.Add(_list);
        columns.Children.Add(new ScrollViewer { Content = left, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 0, 12, 0) });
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

    private static Windows.UI.Color RiskColor(string risk) => risk switch
    {
        "high" => Danger,
        "medium" => Orange,
        _ => Grey,
    };

    private void Select(string id)
    {
        _selectedId = id;
        _detail = _items.FirstOrDefault(i => i.Id == id);
        _detailError = null;
        _actionError = null;
        Guard(RenderList);
        Guard(RenderDetail);
        _ = LoadDetail();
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
        try
        {
            // The device-removal proposals belong to the window of every device.
            if (_subject is null) await LoadRemovals(c.Gateway, c.Token, seq);
            var page = await c.Gateway.RemediationsAsync(c.Token, _subject?.Id);
            if (_closed || seq != _seq) return;
            _items = page.Items;
            _loaded = true;
            _status.Foreground = Secondary;
            _status.Text = page.ObservedAt is { } at ? L.F("Son okuma: {0}", IncidentContexts.TimeText(at, DateTimeOffset.UtcNow)) : "";
            App.Current.SetRemediationsPending(page.PendingCount);
            Guard(RenderList);
            if (_selectedId is not null) _ = LoadDetail();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _seq) return;
            ShowError(Remediations.ErrorText(e));
        }
        finally
        {
            if (!_closed && seq == _seq) _refresh.IsEnabled = true;
        }
    }

    /// <summary>The AI's device-removal proposals (an older server: none). Errors stay inside their section.</summary>
    private async Task LoadRemovals(GatewayClient gateway, string token, int seq)
    {
        try
        {
            var page = await gateway.DeviceRemovalsAsync(token);
            if (_closed || seq != _seq) return;
            _removalPage = page;
            _removalError = null;
            App.Current.SetDeviceRemovalsPending(page.PendingCount);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _seq) return;
            _removalError = DeviceRemovals.ErrorText(e);
        }
        if (!_busy && !_dialogOpen) Guard(RenderRemovals);
    }

    private void RenderRemovals()
    {
        _removals.Children.Clear();
        var now = DateTimeOffset.UtcNow;
        var pending = DeviceRemovals.Pending(_removalPage.Items, now);
        if (pending.Count == 0 && _removalError is null) return;
        _removals.Children.Add(new TextBlock { Text = DeviceRemovals.SectionTitle, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"] });
        if (_removalError is { } error) _removals.Children.Add(Callout(error, Danger));
        foreach (var item in pending)
        {
            var card = new StackPanel { Spacing = 4 };
            var head = new Grid { ColumnSpacing = 8 };
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(new TextBlock { Text = DeviceRemovals.Name(item), FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
            var badge = Pill(Remediations.StateText(Remediations.Proposed), Orange);
            Grid.SetColumn(badge, 1);
            head.Children.Add(badge);
            card.Children.Add(head);
            card.Children.Add(Muted(string.Join(" · ", new[]
            {
                AgentDevices.PlatformName(item.Platform), DeviceRemovals.LastSeenText(item, now),
            }.Where(t => t.Length > 0))));
            card.Children.Add(new TextBlock { Text = item.Reason, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            var meta = new List<string>();
            if (item.CreatedBy.Length > 0) meta.Add(Remediations.ProposedByText(item.CreatedBy));
            meta.Add(Remediations.ExpiresText(item.ExpiresAt, now));
            card.Children.Add(new TextBlock { Text = string.Join(" · ", meta), Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap });
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
            // Only admins see Onayla (never a button that ends in a 403).
            if (_removalPage.CanApprove)
            {
                var approve = new Button { Content = DeviceRemovals.ApproveButton, Style = (Style)Application.Current.Resources["AccentButtonStyle"], IsEnabled = !_busy };
                approve.Click += (_, _) => _ = ApproveRemoval(item);
                actions.Children.Add(approve);
            }
            var reject = new Button { Content = L.T("Reddet"), IsEnabled = !_busy };
            reject.Click += (_, _) => _ = RejectRemoval(item);
            actions.Children.Add(reject);
            card.Children.Add(actions);
            if (!_removalPage.CanApprove) card.Children.Add(Muted(DeviceRemovals.AdminOnlyText));
            _removals.Children.Add(new Border
            {
                Child = card,
                BorderBrush = new SolidColorBrush(Orange),
                BorderThickness = new Thickness(2),
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(14, 10, 14, 12),
            });
        }
    }

    /// <summary>"Onayla ve kaldır": asks first; the server checks again that the device is offline.</summary>
    private async Task ApproveRemoval(DeviceRemovalItem item)
    {
        if (_busy || _dialogOpen || Content?.XamlRoot is null) return;
        var answer = await ShowDialog(new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = DeviceRemovals.ConfirmTitle(item),
            Content = new TextBlock { Text = DeviceRemovals.ConfirmText, TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = DeviceRemovals.ApproveButton,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        });
        if (answer != ContentDialogResult.Primary) return;
        await DecideRemoval((g, t) => g.ApproveDeviceRemovalAsync(t, item.Id), DeviceRemovals.RemovedText);
        App.Current.RequestSync();
    }

    private async Task RejectRemoval(DeviceRemovalItem item)
    {
        if (_busy || _dialogOpen || Content?.XamlRoot is null) return;
        var reason = new TextBox { Header = L.T("Gerekçe (isteğe bağlı)"), MaxLength = Remediations.ReasonMax, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinWidth = 420, MinHeight = 80 };
        var answer = await ShowDialog(new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.F("“{0}” reddedilsin mi?", DeviceRemovals.Name(item)),
            Content = reason,
            PrimaryButtonText = L.T("Reddet"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        });
        if (answer != ContentDialogResult.Primary) return;
        var text = reason.Text;
        await DecideRemoval((g, t) => g.RejectDeviceRemovalAsync(t, item.Id, text), DeviceRemovals.RejectedText);
    }

    private async Task DecideRemoval(Func<GatewayClient, string, Task> call, string done)
    {
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        _busy = true;
        Guard(RenderRemovals);
        try
        {
            await call(c.Gateway, c.Token);
            if (_closed) return;
            _removalError = null;
            _status.Foreground = Secondary;
            _status.Text = done;
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed) return;
            _removalError = DeviceRemovals.ErrorText(e);
        }
        finally { _busy = false; }
        Guard(RenderRemovals);
        App.Current.RequestRemediations();
        _ = Load();
    }

    private async Task LoadDetail()
    {
        // While a decision is in flight or its dialog is open, the detail on screen stays as it is.
        if (_closed || _busy || _dialogOpen || _selectedId is not { } id || App.Current.Credentials() is not { } c) return;
        var seq = ++_detailSeq;
        try
        {
            var item = await c.Gateway.RemediationAsync(c.Token, id);
            if (_closed || seq != _detailSeq || _busy || _dialogOpen) return;
            _detail = item;
            _detailError = null;
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed || seq != _detailSeq) return;
            _detailError = Remediations.ErrorText(e);
        }
        Guard(RenderDetail);
    }

    private void ShowError(string text)
    {
        _status.Text = text;
        _status.Foreground = new SolidColorBrush(Danger);
    }

    private static Border Pill(string text, Windows.UI.Color color) => new()
    {
        Child = new TextBlock { Text = text, Foreground = new SolidColorBrush(color), FontSize = 12, FontWeight = FontWeights.SemiBold },
        Background = new SolidColorBrush(ColorHelper.FromArgb(40, color.R, color.G, color.B)),
        CornerRadius = new CornerRadius(4),
        Padding = new Thickness(8, 2, 8, 3),
        VerticalAlignment = VerticalAlignment.Center,
    };

    private static Border Badge(string state) => Pill(Remediations.StateText(state), ToneColor(Remediations.Tone(state)));

    private static Border StepBadge(string state) =>
        Pill(Remediations.StepStateText(state), state == Remediations.Skipped ? Grey : ToneColor(Operations.Tone(state)));

    private static TextBlock Muted(string text) =>
        new() { Text = text, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };

    private static Border Callout(string text, Windows.UI.Color color) => new()
    {
        Child = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true },
        Background = new SolidColorBrush(ColorHelper.FromArgb(40, color.R, color.G, color.B)),
        BorderBrush = new SolidColorBrush(color),
        BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(6),
        Padding = new Thickness(12, 8, 12, 10),
    };

    private static string Target(RemediationItem item) => (item.DeviceName ?? Operations.UnknownDevice) + (item.IsSsh ? " · SSH" : "");

    private void RenderList()
    {
        _list.Children.Clear();
        if (!_loaded) return;
        var shown = Remediations.Filter(_items, _filter);
        if (shown.Count == 0)
        {
            _list.Children.Add(Muted(Remediations.Empty(_items.Count > 0)));
            return;
        }
        var now = DateTimeOffset.UtcNow;
        foreach (var item in shown)
        {
            var card = new StackPanel { Spacing = 4 };
            var head = new Grid { ColumnSpacing = 8 };
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            head.Children.Add(new TextBlock { Text = item.Title, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
            var badge = Badge(item.State);
            Grid.SetColumn(badge, 1);
            head.Children.Add(badge);
            card.Children.Add(head);
            var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            line.Children.Add(new TextBlock { Text = Target(item), TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center });
            if (item.Risk.Length > 0) line.Children.Add(Pill(Remediations.RiskText(item.Risk), RiskColor(item.Risk)));
            card.Children.Add(line);
            var meta = new List<string>();
            if (item.CreatedBy.Length > 0) meta.Add(Remediations.ProposedByText(item.CreatedBy));
            meta.Add(IncidentContexts.TimeText(item.CreatedAt, now));
            if (item.State == Remediations.Proposed) meta.Add(Remediations.ExpiresText(item.ExpiresAt, now));
            card.Children.Add(new TextBlock { Text = string.Join(" · ", meta), Foreground = Secondary, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis });

            var selected = item.Id == _selectedId;
            var waiting = item.State == Remediations.Proposed;
            var button = new Button
            {
                Content = card,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch,
                Padding = new Thickness(14, 10, 14, 12),
                BorderThickness = new Thickness(waiting || selected ? 2 : 1),
                BorderBrush = selected ? new SolidColorBrush(Blue)
                    : waiting ? new SolidColorBrush(Orange)
                    : (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            };
            var id = item.Id;
            button.Click += (_, _) => Select(id);
            _list.Children.Add(button);
        }
    }

    private static StackPanel Field(string label, string value, bool mono = false)
    {
        var row = new StackPanel { Spacing = 1 };
        row.Children.Add(new TextBlock { Text = label, Foreground = Secondary, FontSize = 12 });
        var text = new TextBlock { Text = value, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        if (mono) text.FontFamily = Mono;
        row.Children.Add(text);
        return row;
    }

    private static TextBlock Section(string text) =>
        new() { Text = text, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };

    private void RenderDetail()
    {
        _details.Children.Clear();
        if (_detailError is { } error)
            _details.Children.Add(new TextBlock { Text = error, Foreground = new SolidColorBrush(Danger), TextWrapping = TextWrapping.Wrap });
        if (_detail is not { } item) return;
        var now = DateTimeOffset.UtcNow;

        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        head.Children.Add(new TextBlock { Text = item.Title, Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"], TextWrapping = TextWrapping.Wrap, MaxWidth = 520 });
        head.Children.Add(Badge(item.State));
        if (item.Risk.Length > 0) head.Children.Add(Pill(Remediations.RiskText(item.Risk), RiskColor(item.Risk)));
        _details.Children.Add(head);

        if (Remediations.Warning(item) is { } warning) _details.Children.Add(Callout(warning, ToneColor(item.Tone)));
        if (_actionError is { } actionError) _details.Children.Add(Callout(actionError, Danger));

        // The decision: only on the detail (it carries the stepsHash of the steps shown below).
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        if (Remediations.CanApprove(item, now))
        {
            var approve = new Button { Content = L.T("Onayla"), Style = (Style)Application.Current.Resources["AccentButtonStyle"], IsEnabled = !_busy };
            approve.Click += (_, _) => _ = Approve(item);
            actions.Children.Add(approve);
        }
        if (Remediations.CanReject(item, now))
        {
            var reject = new Button { Content = L.T("Reddet"), IsEnabled = !_busy };
            reject.Click += (_, _) => _ = Reject(item);
            actions.Children.Add(reject);
        }
        if (Remediations.CanCancel(item))
        {
            var cancel = new Button { Content = L.T("İptal et"), IsEnabled = !_busy };
            cancel.Click += (_, _) => _ = Cancel(item);
            actions.Children.Add(cancel);
        }
        if (item.State == Remediations.Proposed && item.IsDetail)
            _details.Children.Add(Muted(item.ViewerCanApprove ? Remediations.PendingHint : Remediations.AdminOnlyText));
        if (actions.Children.Count > 0) _details.Children.Add(actions);

        _details.Children.Add(Field(L.T("Cihaz veya sunucu"), string.Join(" · ", new[] { Target(item), item.DeviceId }.OfType<string>())));
        if (item.AlertId is { } alertId)
        {
            var row = new StackPanel { Spacing = 1 };
            row.Children.Add(new TextBlock { Text = L.T("Bağlı alarm"), Foreground = Secondary, FontSize = 12 });
            var link = new HyperlinkButton { Content = L.T("Alarmı aç"), Padding = new Thickness(0) };
            link.Click += (_, _) => _ = OpenAlert(alertId);
            row.Children.Add(link);
            _details.Children.Add(row);
        }
        if (item.CreatedBy.Length > 0) _details.Children.Add(Field(L.T("Öneren"), item.CreatedBy));
        _details.Children.Add(Field(L.T("Oluşturuldu"), IncidentContexts.TimeText(item.CreatedAt, now)));
        if (item.State == Remediations.Proposed || item.State == Remediations.Expired)
            _details.Children.Add(Field(L.T("Son onay zamanı"), IncidentContexts.TimeText(item.ExpiresAt, now)));
        if (item.DecidedBy is { } who)
            _details.Children.Add(Field(L.T("Karar veren"), item.DecidedAt is { } at ? $"{who} · {IncidentContexts.TimeText(at, now)}" : who));
        if (item.DecisionReason is { } reason) _details.Children.Add(Field(L.T("Gerekçe"), reason));
        if (item.StartedAt is not null) _details.Children.Add(Field(L.T("Başladı"), IncidentContexts.TimeText(item.StartedAt, now)));
        if (item.FinishedAt is not null) _details.Children.Add(Field(L.T("Bitti"), IncidentContexts.TimeText(item.FinishedAt, now)));
        if (item.Error is { } e) _details.Children.Add(Field(L.T("Hata"), e, mono: true));
        if (item.Message is { } m) _details.Children.Add(Field(L.T("Açıklama"), m));

        if (!item.IsDetail) return;
        _details.Children.Add(Section(L.T("Teşhis")));
        _details.Children.Add(new TextBlock { Text = item.Diagnosis, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });

        _details.Children.Add(Section(L.F("Adımlar ({0})", item.Steps.Count)));
        for (var i = 0; i < item.Steps.Count; i++) _details.Children.Add(StepCard(item.Steps[i], i));

        _details.Children.Add(Section(L.F("Doğrulama ({0})", item.Verify.Count)));
        if (item.Verify.Count == 0) _details.Children.Add(Muted(L.T("Doğrulama yok.")));
        else if (item.WaitSeconds is { } wait) _details.Children.Add(Muted(L.F("Adımlardan {0} sn sonra çalışır.", wait)));
        foreach (var check in item.Verify)
        {
            var row = new StackPanel { Spacing = 2 };
            row.Children.Add(new TextBlock { Text = Remediations.CheckLine(check), TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            if (check.Result is { } r)
                row.Children.Add(new TextBlock
                {
                    Text = (r.Ok ? "✓ " + L.T("Geçti") : "✗ " + L.T("Geçmedi")) + (r.Observed.Length > 0 ? " · " + r.Observed : ""),
                    Foreground = new SolidColorBrush(r.Ok ? Success : Danger),
                    FontSize = 12,
                    TextWrapping = TextWrapping.Wrap,
                    IsTextSelectionEnabled = true,
                });
            _details.Children.Add(row);
        }
        _details.Children.Add(Field(L.T("Öneri kimliği"), item.Id, mono: true));
    }

    private static Border StepCard(RemediationStep step, int index)
    {
        var panel = new StackPanel { Spacing = 4 };
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        head.Children.Add(new TextBlock { Text = $"{index + 1}. {Remediations.ToolText(step.Tool)}", FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        if (step.Risk.Length > 0) head.Children.Add(Pill(Remediations.RiskText(step.Risk), RiskColor(step.Risk)));
        if (step.Result is { } result) head.Children.Add(StepBadge(result.State));
        panel.Children.Add(head);
        panel.Children.Add(new TextBlock { Text = step.Tool, Foreground = Secondary, FontSize = 11, FontFamily = Mono });
        foreach (var (key, value) in step.Args)
            panel.Children.Add(new TextBlock { Text = $"{key}: {value}", FontFamily = Mono, FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        if (step.Why.Length > 0) panel.Children.Add(Muted(L.F("Neden: {0}", step.Why)));
        if (step.Result is { } r)
        {
            if (Operations.Warning(r.State) is { } warning)
                panel.Children.Add(new TextBlock { Text = warning, Foreground = new SolidColorBrush(Orange), FontSize = 12, TextWrapping = TextWrapping.Wrap });
            if (r.Error is { } error)
                panel.Children.Add(new TextBlock { Text = error, Foreground = new SolidColorBrush(Danger), FontSize = 12, FontFamily = Mono, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            if (r.OperationId is { } op)
                panel.Children.Add(new TextBlock { Text = L.F("İşlem kimliği: {0}", op), Foreground = Secondary, FontSize = 11, IsTextSelectionEnabled = true });
        }
        return new Border
        {
            Child = panel,
            BorderBrush = Remediations.StepUncertain(step) ? new SolidColorBrush(Orange) : (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(Remediations.StepUncertain(step) ? 2 : 1),
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(12, 8, 12, 10),
        };
    }

    private async Task OpenAlert(string alertId)
    {
        if (App.Current.Credentials() is not { } c) return;
        try { AlertContextWindow.OpenFor(await c.Gateway.AlertAsync(c.Token, alertId)); }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            _actionError = e is GatewayException g ? g.Message : L.T("Alarm açılamadı.");
            Guard(RenderDetail);
        }
    }

    private async Task<ContentDialogResult> ShowDialog(ContentDialog dialog)
    {
        _dialogOpen = true;
        try { return await dialog.ShowAsync(); }
        catch (Exception) { return ContentDialogResult.None; }
        finally { _dialogOpen = false; }
    }

    /// <summary>
    /// Onayla: the dialog lists exactly the steps of <paramref name="seen"/> (the
    /// detail on screen when the button was pressed) and the request sends its stepsHash.
    /// </summary>
    private async Task Approve(RemediationItem seen)
    {
        if (_busy || _dialogOpen || Content?.XamlRoot is null || !Remediations.CanApprove(seen, DateTimeOffset.UtcNow)) return;
        var body = new StackPanel { Spacing = 10, MaxWidth = 620 };
        body.Children.Add(new TextBlock { Text = seen.Title, FontWeight = FontWeights.SemiBold, TextWrapping = TextWrapping.Wrap });
        body.Children.Add(new TextBlock { Text = $"{Target(seen)} · {Remediations.RiskText(seen.Risk)}", Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        body.Children.Add(new ScrollViewer
        {
            MaxHeight = 360,
            Content = new TextBlock { Text = Remediations.ConfirmText(seen), FontFamily = Mono, FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true },
        });
        var answer = await ShowDialog(new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.T("Bu adımlar çalıştırılsın mı?"),
            Content = body,
            PrimaryButtonText = L.T("Onayla"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        });
        if (answer != ContentDialogResult.Primary) return;
        await Decide(seen.Id, (g, t) => g.ApproveRemediationAsync(t, seen));
    }

    private async Task Reject(RemediationItem seen)
    {
        if (_busy || _dialogOpen || Content?.XamlRoot is null) return;
        var reason = new TextBox { Header = L.T("Gerekçe (isteğe bağlı)"), MaxLength = Remediations.ReasonMax, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinWidth = 420, MinHeight = 80 };
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(new TextBlock { Text = L.T("Hiçbir adım çalışmaz. Yapay zekâ gerekirse yeni bir öneri yapabilir."), TextWrapping = TextWrapping.Wrap });
        body.Children.Add(reason);
        var answer = await ShowDialog(new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.F("“{0}” reddedilsin mi?", seen.Title),
            Content = body,
            PrimaryButtonText = L.T("Reddet"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        });
        if (answer != ContentDialogResult.Primary) return;
        var text = reason.Text;
        await Decide(seen.Id, (g, t) => g.RejectRemediationAsync(t, seen.Id, text));
    }

    private async Task Cancel(RemediationItem seen)
    {
        if (_busy || _dialogOpen || Content?.XamlRoot is null) return;
        var answer = await ShowDialog(new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = L.T("Çalıştırma iptal edilsin mi?"),
            Content = new TextBlock { Text = L.T("Sıradaki adım başlamaz. Şu an çalışan adım varsa o biter; yapılanlar geri alınmaz."), TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = L.T("İptal et"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        });
        if (answer != ContentDialogResult.Primary) return;
        await Decide(seen.Id, (g, t) => g.CancelRemediationAsync(t, seen.Id));
    }

    private async Task Decide(string id, Func<GatewayClient, string, Task<RemediationItem>> call)
    {
        if (App.Current.Credentials() is not { } c)
        {
            ShowError(L.T("Önce oturum aç."));
            return;
        }
        _busy = true;
        _actionError = null;
        Guard(RenderDetail);
        try
        {
            var item = await call(c.Gateway, c.Token);
            if (_closed) return;
            if (_selectedId == id) _detail = item;
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_closed) return;
            _actionError = Remediations.ErrorText(e);
        }
        finally { _busy = false; }
        Guard(RenderDetail);
        App.Current.RequestRemediations();
        // The list, and the detail again (a changed stepsHash shows the current steps).
        _ = Load();
    }
}
