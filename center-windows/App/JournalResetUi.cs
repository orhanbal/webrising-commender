using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// P6b: a device whose operation journal is corrupt refuses new high-risk
/// actions. Its card (the panel's devices and İzleme) shows a red "İşlem
/// günlüğü bozuk" line with "Günlüğü sıfırla": a dialog explains what happens,
/// and only the person's click resets it (POST …/operation-journal/reset).
/// Texts: Core/Remediations.cs OperationJournal.
/// </summary>
internal static class JournalResetUi
{
    private static readonly Windows.UI.Color Danger = Microsoft.UI.ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);

    /// <summary>The red warning with its button; <paramref name="reset"/> runs on a click.</summary>
    public static StackPanel Warning(Func<Task> reset)
    {
        var panel = new StackPanel { Spacing = 2, Margin = new Thickness(0, 4, 0, 0) };
        var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        line.Children.Add(new TextBlock { Text = OperationJournal.WarningText, Foreground = new SolidColorBrush(Danger), FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center });
        var button = new Button { Content = OperationJournal.ButtonText, Padding = new Thickness(8, 2, 8, 3), FontSize = 12 };
        button.Click += async (_, _) =>
        {
            button.IsEnabled = false;
            try { await reset(); }
            catch (Exception e) { App.LogCrash(e); }
            finally { button.IsEnabled = true; }
        };
        line.Children.Add(button);
        panel.Children.Add(line);
        panel.Children.Add(new TextBlock { Text = OperationJournal.WarningHelp, FontSize = 12, TextWrapping = TextWrapping.Wrap, Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"] });
        return panel;
    }

    /// <summary>Asks first; null when cancelled, else whether it worked and the text to show.</summary>
    public static async Task<(bool Ok, string Text)?> ConfirmAndResetAsync(XamlRoot root, FleetUpdateUi.ShowDialog show, string deviceId, string deviceName)
    {
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = OperationJournal.ConfirmTitle(deviceName),
            Content = new TextBlock { Text = OperationJournal.ConfirmText, TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = OperationJournal.ButtonText,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        if (await show(dialog) != ContentDialogResult.Primary) return null;
        if (App.Current.Credentials() is not { } c) return (false, L.T("Önce oturum aç."));
        try
        {
            await c.Gateway.ResetOperationJournalAsync(c.Token, deviceId);
            App.Current.RequestSync();
            return (true, OperationJournal.Done);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            return (false, OperationJournal.ErrorText(e));
        }
    }
}
