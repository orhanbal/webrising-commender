using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// One machine, one device record (docs/DEVICE_IDENTITY.md): an old record of
/// a machine that enrolled again shows an orange "Bu cihaz yeniden kaydedilmiş
/// — eski kayıt" line instead of its update row, with "Eski kaydı kaldır" for
/// admins and owners (after a confirmation: POST /api/devices/{id}/revoke). A
/// device offline too long shows one muted line instead of a progress bar.
/// Texts: Core/DeviceIdentity.cs.
/// </summary>
internal static class DeviceIdentityUi
{
    public static readonly Windows.UI.Color Orange = Microsoft.UI.ColorHelper.FromArgb(255, 0xFB, 0x92, 0x3C);

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];

    /// <summary>The orange "eski kayıt" line, with "Eski kaydı kaldır" when <paramref name="remove"/> is given.</summary>
    public static StackPanel Superseded(Func<Task>? remove)
    {
        var panel = new StackPanel { Spacing = 4, Margin = new Thickness(0, 4, 0, 0) };
        panel.Children.Add(new TextBlock { Text = DeviceIdentity.SupersededText, Foreground = new SolidColorBrush(Orange), FontSize = 12, TextWrapping = TextWrapping.Wrap });
        if (remove is not null) panel.Children.Add(RemoveButton(remove));
        return panel;
    }

    /// <summary>"Çevrimdışı — güncelleme bağlanınca yapılacak": no bar, no button.</summary>
    public static TextBlock OfflineWaiting() =>
        new() { Text = DeviceIdentity.OfflineUpdateText, Foreground = Secondary, FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) };

    public static Button RemoveButton(Func<Task> remove)
    {
        var button = new Button { Content = DeviceIdentity.RemoveButton, Padding = new Thickness(10, 3, 10, 4), FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
        button.Click += async (_, _) =>
        {
            button.IsEnabled = false;
            try { await remove(); }
            catch (Exception e) { App.LogCrash(e); }
            finally { button.IsEnabled = true; }
        };
        return button;
    }

    /// <summary>Asks first; null when cancelled, else whether it worked and the text to show. Re-syncs after a removal.</summary>
    public static async Task<(bool Ok, string Text)?> ConfirmAndRemoveAsync(XamlRoot root, FleetUpdateUi.ShowDialog show, string deviceId, string deviceName)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = DeviceIdentity.RemoveTitle(deviceName),
            Content = new TextBlock { Text = DeviceIdentity.RemoveText, TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = DeviceIdentity.RemoveButton,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        if (await show(dialog) != ContentDialogResult.Primary) return null;
        if (App.Current.Credentials() is not { } c) return (false, L.T("Önce oturum aç."));
        try
        {
            await c.Gateway.RevokeDeviceAsync(c.Token, deviceId);
            App.Current.RequestSync();
            return (true, DeviceIdentity.RemovedText);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            return (false, DeviceIdentity.RemoveErrorText(e));
        }
    }
}
