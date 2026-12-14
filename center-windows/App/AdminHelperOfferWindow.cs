using System.Runtime.InteropServices;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;
using Windows.Graphics;

namespace Wecommander.Center;

/// <summary>
/// The one-time offer at the first start after the update: "Yönetici
/// yardımcısını kur (önerilir)" or "Şimdi değil". Closing the window counts
/// as "Şimdi değil"; either answer is remembered (Settings still offer it).
/// </summary>
public sealed class AdminHelperOfferWindow : Window
{
    private static AdminHelperOfferWindow? _open;
    private readonly Action<bool> _answer;
    private bool _answered;

    public static void Show(Action<bool> answer)
    {
        if (_open is not null) return;
        var window = new AdminHelperOfferWindow(answer);
        window.Closed += (_, _) =>
        {
            if (_open == window) _open = null;
            window.Answer(false);
        };
        _open = window;
        window.ShowCentered();
    }

    private void Answer(bool accept)
    {
        if (_answered) return;
        _answered = true;
        try { _answer(accept); } catch (Exception e) { App.LogCrash(e); }
    }

    private AdminHelperOfferWindow(Action<bool> answer)
    {
        _answer = answer;
        Title = AdminHelper.OfferTitle;
        SystemBackdrop = new DesktopAcrylicBackdrop();
        ExtendsContentIntoTitleBar = true;
        try { AppWindow.SetIcon(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }
        if (AppWindow.Presenter is OverlappedPresenter p)
        {
            p.IsMaximizable = false;
            p.IsMinimizable = false;
            p.IsResizable = false;
        }

        var root = new StackPanel { Padding = new Thickness(24, 36, 24, 20), Spacing = 14 };
        root.Children.Add(new TextBlock
        {
            Text = AdminHelper.OfferTitle,
            Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"],
            FontWeight = FontWeights.SemiBold,
        });
        root.Children.Add(new TextBlock { Text = AdminHelper.Explanation, TextWrapping = TextWrapping.Wrap });
        root.Children.Add(new TextBlock { Text = AdminHelper.PresenceExplanation, TextWrapping = TextWrapping.Wrap });
        root.Children.Add(new TextBlock
        {
            Text = L.T("Windows kurulum için bir kez onay ister. İstersen sonra Ayarlar'dan kaldırabilirsin."),
            TextWrapping = TextWrapping.Wrap,
            Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"],
        });
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
        var accept = new Button { Content = AdminHelper.OfferAccept, Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
        var later = new Button { Content = AdminHelper.OfferDecline };
        accept.Click += (_, _) => { Answer(true); CloseQuietly(); };
        later.Click += (_, _) => { Answer(false); CloseQuietly(); };
        buttons.Children.Add(later);
        buttons.Children.Add(accept);
        root.Children.Add(buttons);
        Content = root;
    }

    private void CloseQuietly()
    {
        try { Close(); } catch (Exception) { }
    }

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    private void ShowCentered()
    {
        var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        var scale = GetDpiForWindow(hwnd) / 96.0;
        if (scale <= 0) scale = 1;
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Min((int)Math.Round(520 * scale), area.Width);
        var height = Math.Min((int)Math.Round(360 * scale), area.Height);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - width) / 2, area.Y + (area.Height - height) / 2, width, height));
        AppWindow.Show();
        Activate();
    }
}
