using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The update button of a device (İzleme page, Servers list, the panel's
/// devices): one button, "Güncelleme var" when the server says an update is
/// there (a muted, disabled "Güncel" when not); pressing it confirms, POSTs
/// /api/devices/{id}/update and says what happened, every failure included. A
/// Linux agent without root shows the one-line installer command to run with
/// sudo, with a copy button, right here in the app.
/// </summary>
internal static class FleetUpdateUi
{
    /// <summary>Shows a dialog in the calling window (each window has its own way, one dialog at a time).</summary>
    public delegate Task<ContentDialogResult> ShowDialog(ContentDialog dialog);

    /// <summary>Asks first; null when cancelled, else the result text for the window's message bar.</summary>
    public static async Task<(string Text, InfoBarSeverity Severity)?> ConfirmAndRequestAsync(XamlRoot root, ShowDialog show, string deviceId, string deviceName)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = L.F("{0} güncellensin mi?", deviceName),
            Content = new TextBlock { Text = L.T("Cihazdaki WECOMMANDER kısa bir süre yeniden başlayacak."), TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = L.T("Güncelle"),
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        if (await show(dialog) != ContentDialogResult.Primary) return null;
        var (text, severity, needsRoot) = await RequestAsync(deviceId);
        if (needsRoot) await ShowSudoAsync(root, show, deviceName);
        return (text, severity);
    }

    /// <summary>One request, no questions (also for "Tümünü güncelle").</summary>
    public static async Task<(string Text, InfoBarSeverity Severity, bool NeedsRoot)> RequestAsync(string deviceId)
    {
        // Warning is kept for needs_root (the sudo dialog follows); everything else that fails is an error.
        if (App.Current.Credentials() is not { } c) return (L.T("Önce oturum aç."), InfoBarSeverity.Error, false);
        try
        {
            var reply = await c.Gateway.RequestDeviceUpdateAsync(c.Token, deviceId);
            App.Current.RequestSync(); // the list shows "Güncelleme bekleniyor…" a few seconds later
            return (FleetText.UpdateResult(reply), InfoBarSeverity.Success, false);
        }
        catch (GatewayException e)
        {
            var needsRoot = e.Code == "needs_root";
            // Already running (409 update_running): not an error, its bar shows on the next read.
            if (e.Code == "update_running") { App.Current.RequestSync(); return (FleetText.UpdateError(e), InfoBarSeverity.Informational, false); }
            return (FleetText.UpdateError(e), needsRoot ? InfoBarSeverity.Warning : InfoBarSeverity.Error, needsRoot);
        }
        catch (Exception e)
        {
            // Network, timeout, anything else: shown, never swallowed.
            App.LogCrash(e);
            return (FleetText.UpdateFailure(e), InfoBarSeverity.Error, false);
        }
    }

    /// <summary>The sudo command for Linux agents installed without root, with a copy button.</summary>
    public static async Task ShowSudoAsync(XamlRoot root, ShowDialog show, string deviceNames)
    {
        var panel = new StackPanel { Spacing = 10, MaxWidth = 520 };
        panel.Children.Add(new TextBlock
        {
            Text = L.F("{0}: bu sunucuda güncelleme için bir kez sudo izni gerekiyor. Sunucunun terminalinde şu komutu bir kez çalıştır; sonraki güncellemeler buradan yapılır.", deviceNames),
            TextWrapping = TextWrapping.Wrap,
        });
        var row = new Grid { ColumnSpacing = 8 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(new TextBox
        {
            Text = FleetText.SudoCommand,
            IsReadOnly = true,
            TextWrapping = TextWrapping.Wrap,
            FontFamily = new FontFamily("Cascadia Mono, Consolas"),
        });
        var copy = new Button { Content = L.T("Kopyala"), VerticalAlignment = VerticalAlignment.Top };
        copy.Click += (_, _) =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(FleetText.SudoCommand);
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
            copy.Content = L.T("Kopyalandı");
        };
        Grid.SetColumn(copy, 1);
        row.Children.Add(copy);
        panel.Children.Add(row);
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = L.T("Sudo izni gerekiyor"),
            Content = panel,
            CloseButtonText = L.T("Kapat"),
            DefaultButton = ContentDialogButton.Close,
        };
        await show(dialog);
    }

    /// <summary>
    /// The agent version of a device for a list line: "1.0.2146", plus
    /// "Güncelleme bekleniyor…" while a request has no progress yet. Whether
    /// an update is there is the button's job (<see cref="Apply"/>).
    /// </summary>
    public static string VersionLine(string? version, Device? device)
    {
        var parts = new List<string>();
        if (!string.IsNullOrEmpty(version)) parts.Add(version);
        // A running update has its own bar and status line (UpdateProgressView).
        if (!UpdateProgress.IsRunning(device?.Update) && device is { Update: null, UpdateRequestedAt.Length: > 0 }) parts.Add(L.T("Güncelleme bekleniyor…"));
        return string.Join(" · ", parts);
    }

    /// <summary>The button's state for this device, from the server's update_available and the role.</summary>
    public static UpdateButton Button(Device? device) =>
        UpdateProgress.Button(device, device?.Update, FleetMonitor.CanUpdate(App.Current.Me?.Role));

    /// <summary>"Güncelleme var", "Tekrar dene" or "Güncel".</summary>
    public static string ButtonText(UpdateButton button) => UpdateProgress.ButtonText(button);

    /// <summary>
    /// Shows a state on a device's button: hidden, a warm "Güncelleme var"
    /// to press, or disabled and muted ("Güncel", or "Güncelleme var" for a
    /// role that may not update). <paramref name="enabled"/> can switch off a
    /// clickable state (an offline device that cannot be reached).
    /// </summary>
    public static void Apply(Microsoft.UI.Xaml.Controls.Primitives.ButtonBase button, UpdateButton state, bool enabled = true)
    {
        button.Visibility = state == UpdateButton.Hidden ? Visibility.Collapsed : Visibility.Visible;
        if (state == UpdateButton.Hidden) return;
        button.Content = ButtonText(state);
        button.IsEnabled = UpdateProgress.Clickable(state) && enabled;
        if (state == UpdateButton.Update) button.Foreground = new SolidColorBrush(Warning);
        else button.ClearValue(Control.ForegroundProperty);
        ToolTipService.SetToolTip(button, state switch
        {
            UpdateButton.Update => L.T("Ajanı güncelle…"),
            UpdateButton.Retry => L.T("Güncellemeyi tekrar dene…"),
            _ => null,
        });
    }

    /// <summary>A small button for a device row (the panel's devices, the Servers list).</summary>
    public static Button MakeButton(UpdateButton state, Func<Task> click)
    {
        var button = new Button { Padding = new Thickness(10, 3, 10, 4), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
        Apply(button, state);
        button.Click += async (_, _) =>
        {
            if (!button.IsEnabled) return;
            button.IsEnabled = false; // one request per press
            try { await click(); }
            finally { button.IsEnabled = UpdateProgress.Clickable(state); }
        };
        return button;
    }

    // The brand palette: accent while running, success when done, danger when failed.
    public static readonly Windows.UI.Color Accent = Microsoft.UI.ColorHelper.FromArgb(255, 0x60, 0xCD, 0xFF);
    public static readonly Windows.UI.Color Success = Microsoft.UI.ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);
    public static readonly Windows.UI.Color Danger = Microsoft.UI.ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    public static readonly Windows.UI.Color Warning = Microsoft.UI.ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);

    public static Windows.UI.Color ToneColor(UpdateTone tone) => tone switch
    {
        UpdateTone.Done => Success,
        UpdateTone.Failed => Danger,
        _ => Accent,
    };
}

/// <summary>
/// The progress bar and status line of a device's update ("Kuruluyor… %70 ·
/// 1 dk 20 sn"): determinate with a percent, animated without one. The bar
/// shows only while it runs; a finished update is a green line
/// ("Güncellendi: a → b"), a failed one a red line with the reason.
/// Collapsed when there is no update to show.
/// </summary>
internal sealed class UpdateProgressView
{
    private readonly ProgressBar _bar = new() { Minimum = 0, Maximum = 100, MinHeight = 4 };
    private readonly TextBlock _text = new() { FontSize = 12, TextWrapping = TextWrapping.Wrap };
    private UpdateTone? _tone;

    public StackPanel Root { get; } = new() { Spacing = 4, Visibility = Visibility.Collapsed };

    public UpdateProgressView(double fontSize = 12)
    {
        _text.FontSize = fontSize;
        _text.Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
        Root.Children.Add(_bar);
        Root.Children.Add(_text);
    }

    public static UpdateProgressView For(DeviceUpdate? update, double fontSize = 12)
    {
        var view = new UpdateProgressView(fontSize);
        view.Show(update);
        return view;
    }

    public void Show(DeviceUpdate? update)
    {
        if (update is null)
        {
            Root.Visibility = Visibility.Collapsed;
            _bar.IsIndeterminate = false;
            return;
        }
        Root.Visibility = Visibility.Visible;
        var tone = UpdateProgress.Tone(update);
        if (_tone != tone)
        {
            _tone = tone;
            _bar.Foreground = new SolidColorBrush(FleetUpdateUi.ToneColor(tone));
            _text.Foreground = tone == UpdateTone.Running
                ? (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"]
                : new SolidColorBrush(FleetUpdateUi.ToneColor(tone));
        }
        var showBar = UpdateProgress.ShowBar(update);
        _bar.Visibility = showBar ? Visibility.Visible : Visibility.Collapsed;
        var indeterminate = showBar && UpdateProgress.Indeterminate(update);
        if (_bar.IsIndeterminate != indeterminate) _bar.IsIndeterminate = indeterminate;
        if (showBar && !indeterminate) _bar.Value = UpdateProgress.BarValue(update);
        _text.Text = UpdateProgress.Line(update, DateTimeOffset.UtcNow);
    }
}
