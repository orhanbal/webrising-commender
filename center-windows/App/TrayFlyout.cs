using System.Runtime.InteropServices;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Wecommander.Center.Core;
using Windows.Graphics;

namespace Wecommander.Center;

/// <summary>
/// What a left click on the tray icon shows (and the Dock's approvals panel):
/// the wordmark and "{n} onay bekliyor", the pending approvals as plain
/// cards with Hayır / Evet, yap (or "Her şey yolunda"), and at the bottom
/// how things are and "Uygulamayı aç". Everything else is in the main window.
/// </summary>
internal sealed class TrayView : UserControl
{
    private static App Center => App.Current;
    private readonly Grid _root = new() { Padding = new Thickness(16, 14, 16, 12), RowSpacing = 12 };
    private readonly Border _badge = new() { CornerRadius = new CornerRadius(12), Padding = new Thickness(10, 3, 10, 3), VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _badgeText = new() { FontWeight = FontWeights.SemiBold };
    private readonly ApprovalsView _approvals = new(ApprovalLook.Compact, max: 3);
    private readonly StackPanel _empty = new() { Spacing = 6, Margin = new Thickness(0, 12, 0, 12), HorizontalAlignment = HorizontalAlignment.Center };
    private readonly StackPanel _signedOut = new() { Spacing = 10, Margin = new Thickness(0, 8, 0, 8) };
    private readonly HyperlinkButton _more = new() { HorizontalAlignment = HorizontalAlignment.Center };
    private readonly StackPanel _status = new() { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };

    /// <summary>Esc, or something here opened the main window: the flyout goes away.</summary>
    public event Action? CloseRequested;
    /// <summary>A question is on screen (the flyout stays open meanwhile).</summary>
    public bool DialogOpen => _approvals.DialogOpen;
    /// <summary>How many approvals wait (the window's height follows it).</summary>
    public int Waiting => Center.Phase == Phase.SignedIn ? Center.Pending.Count : 0;

    public TrayView()
    {
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.KeyDown += (_, e) => { if (e.Key == Windows.System.VirtualKey.Escape) CloseRequested?.Invoke(); };

        var header = new Grid { ColumnSpacing = 8 };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var wordmark = CenterUi.Wordmark(_root, 18);
        wordmark.VerticalAlignment = VerticalAlignment.Center;
        header.Children.Add(wordmark);
        _badge.Child = _badgeText;
        Grid.SetColumn(_badge, 1);
        header.Children.Add(_badge);
        _root.Children.Add(header);

        _empty.Children.Add(Icons.Make(IconName.Check, size: 32, foreground: CenterUi.ToneBrush(StatusTone.Ok)));
        _empty.Children.Add(new TextBlock { Text = L.T("Her şey yolunda"), Style = CenterUi.StyleOf("SubtitleTextBlockStyle"), HorizontalAlignment = HorizontalAlignment.Center });
        _empty.Children.Add(new TextBlock { Text = L.T("Onayını bekleyen bir şey yok."), Foreground = CenterUi.Secondary, HorizontalAlignment = HorizontalAlignment.Center, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center });

        _signedOut.Children.Add(new TextBlock { Text = L.T("Oturum açılmadı"), Style = CenterUi.StyleOf("SubtitleTextBlockStyle") });
        _signedOut.Children.Add(CenterUi.Caption(L.T("Onay isteklerini burada görmek için oturum aç.")));
        _signedOut.Children.Add(CenterUi.IconButton(L.T("Oturum aç…"), IconName.SignIn, () => { CloseRequested?.Invoke(); Center.ShowSignIn(); }, accent: true));

        _more.Click += (_, _) => { CloseRequested?.Invoke(); Center.ShowApprovals(); };
        _approvals.Rendered += Render;
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(_signedOut);
        body.Children.Add(_empty);
        body.Children.Add(_approvals);
        body.Children.Add(_more);
        var scroll = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 1);
        _root.Children.Add(scroll);

        var footer = new Grid { ColumnSpacing = 8, BorderThickness = new Thickness(0, 1, 0, 0), BorderBrush = CenterUi.Res("CardStrokeColorDefaultBrush"), Padding = new Thickness(0, 10, 0, 0) };
        footer.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        footer.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        footer.Children.Add(_status);
        var open = CenterUi.IconButton(L.T("Uygulamayı aç"), IconName.OpenWindow, () => { CloseRequested?.Invoke(); Center.ShowServers(); });
        Grid.SetColumn(open, 1);
        footer.Children.Add(open);
        Grid.SetRow(footer, 2);
        _root.Children.Add(footer);

        Content = _root;
        Loaded += (_, _) => { Center.Changed -= Render; Center.Changed += Render; Refresh(); };
        Unloaded += (_, _) => Center.Changed -= Render;
    }

    public void Refresh()
    {
        _approvals.Refresh();
        Render();
    }

    private void Render()
    {
        try
        {
            var signedIn = Center.Phase == Phase.SignedIn;
            var waiting = Waiting;
            _signedOut.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
            _empty.Visibility = signedIn && waiting == 0 ? Visibility.Visible : Visibility.Collapsed;
            _approvals.Visibility = signedIn && waiting > 0 ? Visibility.Visible : Visibility.Collapsed;
            _more.Visibility = waiting > _approvals.Shown && _approvals.Shown > 0 ? Visibility.Visible : Visibility.Collapsed;
            _more.Content = L.F("Tümünü gör ({0})", waiting);
            _badge.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
            _badgeText.Text = waiting > 0 ? L.F("{0} onay bekliyor", waiting) : L.T("Bekleyen onay yok");
            _badge.Background = waiting > 0 ? CenterUi.Res("AccentFillColorDefaultBrush") : CenterUi.Res("SubtleFillColorSecondaryBrush");
            _badgeText.Foreground = waiting > 0 ? CenterUi.Res("TextOnAccentFillColorPrimaryBrush") : CenterUi.Secondary;
            var (tone, text) = Status();
            _status.Children.Clear();
            _status.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 8, Height = 8, Fill = CenterUi.ToneBrush(tone), VerticalAlignment = VerticalAlignment.Center });
            _status.Children.Add(new TextBlock { Text = text, Foreground = CenterUi.Secondary, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis });
        }
        catch (Exception e) { App.LogCrash(e); }
    }

    /// <summary>One line on how things are: the most pressing problem first.</summary>
    private static (StatusTone Tone, string Text) Status()
    {
        if (Center.Phase != Phase.SignedIn) return (StatusTone.Neutral, L.T("Oturum açılmadı"));
        if (Center.Error is not null) return (StatusTone.Error, L.T("Bir sorun var; uygulamada ayrıntısı var"));
        if (Center.Autonomy.Count > 0) return (StatusTone.Warning, L.T("Otonom mod açık"));
        if (Center.AgentDown) return (StatusTone.Error, L.T("Bu bilgisayar bağlı değil"));
        if (Center.OpenAlertCount > 0) return (StatusTone.Warning, L.F("{0} açık alarm", Center.OpenAlertCount));
        if (Center.NotificationsBlocked || !Center.Settings.Notifications) return (StatusTone.Warning, L.T("Bildirimler kapalı"));
        return (StatusTone.Ok, L.T("Her şey yolunda"));
    }
}

/// <summary>
/// The small window over the tray (about 380 px wide, above the clock), with
/// <see cref="TrayView"/>. It closes when it loses the focus, like the
/// Windows notification center; a second click on the icon closes it too.
/// </summary>
internal sealed class TrayFlyout : Window
{
    private readonly TrayView _view = new();
    private DateTime _hiddenAt = DateTime.MinValue, _shownAt;
    private bool _retired;
    private int _placedFor = -1;
    public const int FlyoutWidth = 380;

    public TrayFlyout()
    {
        Title = "WECOMMANDER · " + L.T("Onaylar");
        SystemBackdrop = new Microsoft.UI.Xaml.Media.DesktopAcrylicBackdrop();
        Content = _view;
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico"));
        AppWindow.IsShownInSwitchers = false;
        ExtendsContentIntoTitleBar = false;
        if (AppWindow.Presenter is OverlappedPresenter presenter)
        {
            presenter.IsResizable = false;
            presenter.IsMaximizable = false;
            presenter.IsMinimizable = false;
            presenter.IsAlwaysOnTop = true;
            presenter.SetBorderAndTitleBar(true, false);
        }
        Closed += (_, _) => _retired = true;
        AppWindow.Closing += (_, e) =>
        {
            if (_retired) return;
            e.Cancel = true;
            try { Hide(); } catch (Exception ex) { App.LogCrash(ex); }
        };
        Activated += (_, e) =>
        {
            if (_retired || e.WindowActivationState != WindowActivationState.Deactivated || _view.DialogOpen || !AppWindow.IsVisible) return;
            // The tray click that opened it can take the focus back a moment later: stay open.
            if (DateTime.UtcNow - _shownAt < TimeSpan.FromMilliseconds(800))
            {
                DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () => { try { if (!_retired) Activate(); } catch (Exception) { } });
                return;
            }
            Hide();
        };
        _view.CloseRequested += () => { try { Hide(); } catch (Exception ex) { App.LogCrash(ex); } };
        // The height follows the list: a new request while it is open makes room for itself.
        App.Current.Changed += () =>
        {
            try { if (!_retired && AppWindow.IsVisible && Bucket() != _placedFor) Place(); }
            catch (Exception ex) { App.LogCrash(ex); }
        };
    }

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    private int Bucket() => Math.Min(_view.Waiting, 2);

    /// <summary>Bottom right of the work area, above the clock.</summary>
    private void Place()
    {
        var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        var scale = GetDpiForWindow(hwnd) / 96.0;
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var margin = (int)Math.Round(12 * scale);
        _placedFor = Bucket();
        var wanted = _placedFor switch { 0 => 300, 1 => 520, _ => 640 };
        var width = Math.Min((int)Math.Round(FlyoutWidth * scale), area.Width - 2 * margin);
        var height = Math.Min((int)Math.Round(wanted * scale), area.Height - 2 * margin);
        AppWindow.MoveAndResize(new RectInt32(area.X + area.Width - width - margin, area.Y + area.Height - height - margin, width, height));
    }

    public void ShowFlyout()
    {
        if (_retired) return;
        _shownAt = DateTime.UtcNow;
        Place();
        AppWindow.Show();
        Activate();
        _view.Refresh();
    }

    public void Hide()
    {
        if (_retired) return;
        _hiddenAt = DateTime.UtcNow;
        AppWindow.Hide();
    }

    public bool IsOpen => !_retired && AppWindow.IsVisible;

    /// <summary>Tray click: open, or close when open. The click that just took the focus away does not reopen it.</summary>
    public void Toggle()
    {
        if (_retired) return;
        if (AppWindow.IsVisible) Hide();
        else if (DateTime.UtcNow - _hiddenAt > TimeSpan.FromMilliseconds(400)) ShowFlyout();
    }

    /// <summary>The language changed or the app quits: closed for real.</summary>
    public void Retire()
    {
        if (_retired) return;
        _retired = true;
        Close();
    }
}
