using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>How the pending approvals are drawn.</summary>
internal enum ApprovalLook
{
    /// <summary>Uzman: device, tool, the exact command, time left, Reddet / Onayla.</summary>
    Expert,
    /// <summary>Basit: a sentence, Neden? / Ne olacak? / Dikkat, folded technical details, Hayır / Evet, yap.</summary>
    Simple,
    /// <summary>The tray flyout and the Dock panel: the Basit card without the details.</summary>
    Compact,
    /// <summary>Ana sayfa: one line and Ayrıntılar / Evet, yap.</summary>
    Mini,
}

/// <summary>
/// The pending approval requests (App.Pending), drawn in one of the looks
/// above. Every look decides with the same call as the old panel and the
/// Windows notification (App.DecideAsync); approving always asks once more
/// first, in Uzman denying too. Redrawn only when the list changes, so an
/// opened "Teknik ayrıntılar" stays open between syncs.
/// </summary>
internal sealed class ApprovalsView : UserControl
{
    private static App Center => App.Current;
    private readonly ApprovalLook _look;
    private readonly int _max;
    private readonly StackPanel _list = new() { Spacing = 10 };
    private readonly DispatcherTimer _clock = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly List<(TextBlock Text, DateTimeOffset ExpiresAt, bool Expired)> _countdowns = [];
    private string _signature = "\0";
    private bool _dialogOpen;

    /// <summary>A question of this view is on screen (a flyout stays open meanwhile).</summary>
    public bool DialogOpen => _dialogOpen;
    /// <summary>How many requests are drawn.</summary>
    public int Shown { get; private set; }
    /// <summary>The text when nothing waits (null: nothing is drawn).</summary>
    public string? EmptyText { get; set; }
    /// <summary>Mini look: "Ayrıntılar" opens the Onaylar page.</summary>
    public Action? DetailsRequested { get; set; }
    /// <summary>After each redraw (the host shows or hides its section).</summary>
    public event Action? Rendered;

    public ApprovalsView(ApprovalLook look, int max = int.MaxValue)
    {
        _look = look;
        _max = max;
        Content = _list;
        _clock.Tick += (_, _) => Tick();
        Loaded += (_, _) =>
        {
            Center.Changed -= OnChanged;
            Center.Changed += OnChanged;
            _clock.Start();
            Refresh();
        };
        Unloaded += (_, _) =>
        {
            Center.Changed -= OnChanged;
            _clock.Stop();
        };
    }

    private void OnChanged()
    {
        try { Render(force: false); }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>Draws the list again now.</summary>
    public void Refresh()
    {
        try { Render(force: true); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void Tick()
    {
        var now = DateTimeOffset.UtcNow;
        var expired = false;
        foreach (var (text, expiresAt, wasExpired) in _countdowns)
        {
            text.Text = Remaining(expiresAt, now);
            if (!wasExpired && expiresAt <= now) expired = true;
        }
        // Expired meanwhile: drawn again so its buttons turn off.
        if (expired) Refresh();
    }

    private string Remaining(DateTimeOffset expiresAt, DateTimeOffset now) => Texts.Remaining(expiresAt, now);

    private static Dictionary<string, string> Names() =>
        Center.Devices.GroupBy(d => d.Id).ToDictionary(g => g.Key, g => g.First().Name);

    private void Render(bool force)
    {
        var now = DateTimeOffset.UtcNow;
        var names = Names();
        var items = Center.Phase == Phase.SignedIn ? Center.Pending.Take(_max).ToList() : new List<ApprovalRequest>();
        var signature = string.Join("|", items.Select(i => $"{i.Id}:{i.PlaceName(names)}:{i.ExpiresAt <= now}")) + "#" + L.Current;
        if (!force && signature == _signature) return;
        _signature = signature;
        _countdowns.Clear();
        _list.Children.Clear();
        Shown = items.Count;
        if (items.Count == 0 && EmptyText is { } empty)
            _list.Children.Add(new TextBlock { Text = empty, TextWrapping = TextWrapping.Wrap, Foreground = CenterUi.Secondary, Margin = new Thickness(0, 8, 0, 8) });
        foreach (var item in items)
        {
            var place = item.PlaceName(names);
            _list.Children.Add(_look switch
            {
                ApprovalLook.Expert => ExpertCard(item, place, now),
                ApprovalLook.Mini => MiniCard(item, place, now),
                _ => PlainCard(item, place, now, details: _look == ApprovalLook.Simple),
            });
        }
        Rendered?.Invoke();
    }

    private TextBlock Countdown(ApprovalRequest item, DateTimeOffset now)
    {
        var text = new TextBlock
        {
            Text = Remaining(item.ExpiresAt, now),
            Style = CenterUi.StyleOf("CaptionTextBlockStyle"),
            Foreground = CenterUi.Secondary,
            VerticalAlignment = VerticalAlignment.Center,
        };
        _countdowns.Add((text, item.ExpiresAt, item.ExpiresAt <= now));
        return text;
    }

    /// <summary>"Yapay zekâ izin istiyor · web-01 · 2 dk önce".</summary>
    private static StackPanel Meta(string place, ApprovalRequest item, DateTimeOffset now)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        row.Children.Add(Icons.Make(IconName.Ai, size: 14, foreground: CenterUi.Secondary));
        row.Children.Add(new TextBlock
        {
            Text = string.Join(" · ", L.T("Yapay zekâ izin istiyor"), place, FleetView.Ago(item.CreatedAt, now)),
            Style = CenterUi.StyleOf("CaptionTextBlockStyle"),
            Foreground = CenterUi.Secondary,
            TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
        });
        return row;
    }

    private (Button No, Button Yes) Buttons(ApprovalRequest item, string place, string what, bool expired, bool plain)
    {
        var noText = plain ? L.T("Hayır") : L.T("Reddet");
        var yesText = plain ? L.T("Evet, yap") : L.T("Onayla");
        var no = new Button { Content = noText, IsEnabled = !expired, HorizontalAlignment = HorizontalAlignment.Stretch };
        var yesContent = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center };
        yesContent.Children.Add(Icons.Make(IconName.Check, size: 16));
        yesContent.Children.Add(new TextBlock { Text = yesText, VerticalAlignment = VerticalAlignment.Center });
        var yes = new Button { Content = yesContent, IsEnabled = !expired, Style = CenterUi.StyleOf("AccentButtonStyle"), HorizontalAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(no, noText + " · " + place);
        AutomationProperties.SetName(yes, yesText + " · " + place);
        no.Click += async (_, _) => await DecideAsync(item, place, what, approve: false, no, yes);
        yes.Click += async (_, _) => await DecideAsync(item, place, what, approve: true, no, yes);
        return (no, yes);
    }

    private async Task DecideAsync(ApprovalRequest item, string place, string what, bool approve, Button no, Button yes)
    {
        try
        {
            if (_dialogOpen) return;
            // Approving always asks once more; saying no is safe (in Uzman it asks too, as before).
            if (approve || _look == ApprovalLook.Expert)
            {
                var ok = await CenterUi.ConfirmAsync(XamlRoot,
                    approve ? L.T("Bu işlemi onayla?") : L.T("Bu işlemi reddet?"),
                    $"{place}\n{what}\n\n" + (approve ? L.T("Onay yalnız bu işlem için ve bir kez geçerlidir.") : L.T("Yapay zekâ bu işlemi çalıştıramaz.")),
                    approve ? L.T("Onayla") : L.T("Reddet"),
                    open => _dialogOpen = open);
                if (!ok) return;
            }
            no.IsEnabled = false;
            yes.IsEnabled = false;
            await CenterUi.RunAsync(() => Center.DecideAsync(item.Id, approve));
            if (Center.Error is not null) { no.IsEnabled = true; yes.IsEnabled = true; }
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    private Border ExpertCard(ApprovalRequest item, string place, DateTimeOffset now)
    {
        var expired = item.ExpiresAt <= now;
        var plain = ApprovalPlain.Describe(item, place);
        var body = new StackPanel { Spacing = 8 };

        var header = new Grid { ColumnSpacing = 8 };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var chipRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        chipRow.Children.Add(Icons.Make(IconName.Monitor, size: 14));
        chipRow.Children.Add(new TextBlock { Text = place, FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        header.Children.Add(new Border { Background = CenterUi.Res("SubtleFillColorSecondaryBrush"), CornerRadius = new CornerRadius(12), Padding = new Thickness(10, 3, 10, 3), Child = chipRow });
        var kind = new TextBlock { Text = Texts.KindLabel(item.ActionKind), Foreground = CenterUi.Secondary, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
        Grid.SetColumn(kind, 1);
        header.Children.Add(kind);
        var when = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        when.Children.Add(new TextBlock { Text = FleetView.Ago(item.CreatedAt, now) + " ·", Style = CenterUi.StyleOf("CaptionTextBlockStyle"), Foreground = CenterUi.Secondary, VerticalAlignment = VerticalAlignment.Center });
        when.Children.Add(Countdown(item, now));
        Grid.SetColumn(when, 2);
        header.Children.Add(when);
        body.Children.Add(header);

        body.Children.Add(new TextBlock { Text = item.ActionKind, FontFamily = new FontFamily("Cascadia Mono, Consolas"), IsTextSelectionEnabled = true });
        body.Children.Add(new TextBlock { Text = plain.Title + (plain.Reason is { } why ? ": " + why : "."), TextWrapping = TextWrapping.Wrap, Foreground = CenterUi.Secondary });
        if (!string.IsNullOrEmpty(item.Summary))
            body.Children.Add(new Border
            {
                Background = CenterUi.Res("SubtleFillColorSecondaryBrush"),
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(8, 6, 8, 6),
                Child = new TextBlock
                {
                    Text = item.Summary,
                    FontFamily = new FontFamily("Cascadia Mono, Consolas"),
                    FontSize = 12,
                    TextWrapping = TextWrapping.Wrap,
                    IsTextSelectionEnabled = true,
                },
            });

        var what = string.IsNullOrEmpty(item.Summary) ? Texts.KindLabel(item.ActionKind) : item.Summary;
        var (no, yes) = Buttons(item, place, what, expired, plain: false);
        no.HorizontalAlignment = HorizontalAlignment.Right;
        yes.HorizontalAlignment = HorizontalAlignment.Right;
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        buttons.Children.Add(no);
        buttons.Children.Add(yes);
        body.Children.Add(buttons);
        return CenterUi.Card(body);
    }

    private Border PlainCard(ApprovalRequest item, string place, DateTimeOffset now, bool details)
    {
        var expired = item.ExpiresAt <= now;
        var plain = ApprovalPlain.Describe(item, place);
        var body = new StackPanel { Spacing = 8 };
        body.Children.Add(Meta(place, item, now));
        body.Children.Add(new TextBlock { Text = plain.Title, TextWrapping = TextWrapping.Wrap, Style = CenterUi.StyleOf("BodyStrongTextBlockStyle"), FontSize = details ? 16 : 15 });
        if (plain.Reason is { } reason)
        {
            body.Children.Add(Label(L.T("Neden?")));
            body.Children.Add(CenterUi.Body(reason));
        }
        body.Children.Add(Label(L.T("Ne olacak?")));
        body.Children.Add(CenterUi.Body(plain.WhatHappens));
        if (plain.Caution is { } caution)
        {
            var line = new Grid { ColumnSpacing = 8 };
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            line.Children.Add(Icons.Make(IconName.Warning, size: 16, foreground: CenterUi.ToneBrush(StatusTone.Warning)));
            var text = new TextBlock { Text = caution, TextWrapping = TextWrapping.Wrap, Foreground = CenterUi.ToneBrush(StatusTone.Warning) };
            Grid.SetColumn(text, 1);
            line.Children.Add(text);
            AutomationProperties.SetName(line, L.T("Dikkat") + ": " + caution);
            body.Children.Add(new Border { Background = CenterUi.ToneBackground(StatusTone.Warning), CornerRadius = new CornerRadius(6), Padding = new Thickness(10, 8, 10, 8), Child = line });
        }
        if (details)
        {
            var technical = new StackPanel { Spacing = 4 };
            technical.Children.Add(new TextBlock { Text = plain.Technical, FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            var left = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            left.Children.Add(new TextBlock { Text = L.T("Süre") + ":", Style = CenterUi.StyleOf("CaptionTextBlockStyle"), Foreground = CenterUi.Secondary });
            left.Children.Add(Countdown(item, now));
            technical.Children.Add(left);
            body.Children.Add(new Expander
            {
                Header = L.T("Teknik ayrıntılar"),
                Content = technical,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch,
            });
        }
        var (no, yes) = Buttons(item, place, plain.Title, expired, plain: true);
        var buttons = new Grid { ColumnSpacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        buttons.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(2, GridUnitType.Star) });
        buttons.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });
        buttons.Children.Add(no);
        Grid.SetColumn(yes, 1);
        buttons.Children.Add(yes);
        body.Children.Add(buttons);
        if (details) body.Children.Add(CenterUi.Caption(ApprovalPlain.SafeNote));
        if (expired) body.Children.Add(CenterUi.Caption(L.T("Süresi doldu")));
        return CenterUi.Card(body, details ? new Thickness(20) : new Thickness(14));
    }

    private Border MiniCard(ApprovalRequest item, string place, DateTimeOffset now)
    {
        var expired = item.ExpiresAt <= now;
        var plain = ApprovalPlain.Describe(item, place);
        var body = new StackPanel { Spacing = 8 };
        body.Children.Add(Meta(place, item, now));
        body.Children.Add(new TextBlock { Text = plain.Title, TextWrapping = TextWrapping.Wrap, Style = CenterUi.StyleOf("BodyStrongTextBlockStyle") });
        var details = new Button { Content = L.T("Ayrıntılar"), HorizontalAlignment = HorizontalAlignment.Stretch };
        details.Click += (_, _) =>
        {
            try { DetailsRequested?.Invoke(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        var (_, yes) = Buttons(item, place, plain.Title, expired, plain: true);
        var buttons = new Grid { ColumnSpacing = 8 };
        buttons.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(2, GridUnitType.Star) });
        buttons.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });
        buttons.Children.Add(details);
        Grid.SetColumn(yes, 1);
        buttons.Children.Add(yes);
        body.Children.Add(buttons);
        return CenterUi.Card(body, new Thickness(14));
    }

    private static TextBlock Label(string text) => new()
    {
        Text = text,
        FontWeight = FontWeights.SemiBold,
        Foreground = CenterUi.Secondary,
        Margin = new Thickness(0, 4, 0, 0),
    };
}
