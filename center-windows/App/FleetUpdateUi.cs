using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The "Güncelle" button of a device (İzleme page, Servers list, the panel's
/// devices): confirm, POST /api/devices/{id}/update, say what happened. A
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
        if (App.Current.Credentials() is not { } c) return (L.T("Önce oturum aç."), InfoBarSeverity.Warning, false);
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

    /// <summary>The agent version and update state of a device for a list line: "1.0.2146 · Güncelleme var".</summary>
    public static string VersionLine(string? version, Device? device)
    {
        var parts = new List<string>();
        if (!string.IsNullOrEmpty(version)) parts.Add(version);
        // A running update has its own bar and status line (UpdateProgressView).
        if (UpdateProgress.IsRunning(device?.Update)) { /* shown by the bar */ }
        else if (device is { Update: null, UpdateRequestedAt.Length: > 0 }) parts.Add(L.T("Güncelleme bekleniyor…"));
        else if (device?.UpdateAvailable == true) parts.Add(L.T("Güncelleme var"));
        return string.Join(" · ", parts);
    }

    /// <summary>The "Güncelle" button belongs on this device: an update is there, none is running, and the role allows it ("Tekrar dene" after a failure).</summary>
    public static bool Offer(Device? device) => Button(device) != UpdateButton.Hidden;

    public static UpdateButton Button(Device? device) =>
        UpdateProgress.Button(device, device?.Update, FleetMonitor.CanUpdate(App.Current.Me?.Role));

    /// <summary>"Güncelle", or "Tekrar dene" after a failed update.</summary>
    public static string ButtonText(UpdateButton button) => button == UpdateButton.Retry ? L.T("Tekrar dene") : L.T("Güncelle");

    // The brand palette: accent while running, success when done, danger when failed.
    public static readonly Windows.UI.Color Accent = Microsoft.UI.ColorHelper.FromArgb(255, 0x60, 0xCD, 0xFF);
    public static readonly Windows.UI.Color Success = Microsoft.UI.ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);
    public static readonly Windows.UI.Color Danger = Microsoft.UI.ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);

    public static Windows.UI.Color ToneColor(UpdateTone tone) => tone switch
    {
        UpdateTone.Done => Success,
        UpdateTone.Failed => Danger,
        _ => Accent,
    };
}

/// <summary>
/// The progress bar and status line of a device's update ("Kuruluyor… %70 ·
/// 1 dk 20 sn"): determinate with a percent, animated without one; accent
/// while running, green when done, red when failed. Collapsed when there is
/// no update to show.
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
            if (tone == UpdateTone.Failed) _text.Foreground = new SolidColorBrush(FleetUpdateUi.Danger);
            else _text.Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
        }
        var indeterminate = UpdateProgress.Indeterminate(update);
        if (_bar.IsIndeterminate != indeterminate) _bar.IsIndeterminate = indeterminate;
        if (!indeterminate) _bar.Value = UpdateProgress.BarValue(update);
        _text.Text = UpdateProgress.Line(update, DateTimeOffset.UtcNow);
    }
}
