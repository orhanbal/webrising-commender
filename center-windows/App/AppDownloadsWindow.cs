using System.Runtime.InteropServices;
using Microsoft.UI.Text;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Wecommander.Center.Core;
using Windows.Graphics;

namespace Wecommander.Center;

/// <summary>
/// "Uygulamaları indir": the other WECOMMANDER apps, downloadable from inside
/// this one (nobody has to go to the website). Each published package of the
/// newest verified release (gateway /api/public/downloads) with its size and
/// release; "İndir" saves it into the Downloads folder with progress, then
/// "Klasörde göster". The Android row carries a QR code of the short link so
/// the phone can scan it. Opened from the tray menu and the settings pages.
/// </summary>
public sealed class AppDownloadsWindow : Window
{
    private static AppDownloadsWindow? _open;
    // Packages are tens of megabytes: no overall timeout, the window's token cancels.
    private static readonly HttpClient Http = new() { Timeout = Timeout.InfiniteTimeSpan };

    private readonly string _server;
    private readonly StackPanel _body = new() { Spacing = 10 };
    private readonly CancellationTokenSource _closing = new();

    public static void Show(string server)
    {
        try
        {
            if (_open is not null) { _open.Activate(); return; }
        }
        catch (Exception) { _open = null; }
        var window = new AppDownloadsWindow(server);
        window.Closed += (_, _) =>
        {
            if (_open == window) _open = null;
            try { window._closing.Cancel(); } catch (Exception) { }
        };
        _open = window;
        window.ShowCentered();
        _ = window.LoadAsync();
    }

    private AppDownloadsWindow(string server)
    {
        _server = server;
        Title = AppDownloads.ScreenTitle;
        SystemBackdrop = new DesktopAcrylicBackdrop();
        ExtendsContentIntoTitleBar = true;
        try { AppWindow.SetIcon(System.IO.Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }
        if (AppWindow.Presenter is OverlappedPresenter p)
        {
            p.IsMaximizable = false;
            p.IsMinimizable = false;
        }

        var root = new Grid { Padding = new Thickness(24, 36, 24, 20), RowSpacing = 14 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.Children.Add(new TextBlock
        {
            Text = AppDownloads.ScreenTitle,
            Style = (Style)Application.Current.Resources["SubtitleTextBlockStyle"],
            FontWeight = FontWeights.SemiBold,
        });
        var scroll = new ScrollViewer { Content = _body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Grid.SetRow(scroll, 1);
        root.Children.Add(scroll);
        var close = new Button { Content = L.T("Kapat"), MinWidth = 120, HorizontalAlignment = HorizontalAlignment.Right };
        close.Click += (_, _) => { try { Close(); } catch (Exception) { } };
        Grid.SetRow(close, 2);
        root.Children.Add(close);
        Content = root;
    }

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];

    private async Task LoadAsync()
    {
        _body.Children.Clear();
        _body.Children.Add(new ProgressRing { IsActive = true, HorizontalAlignment = HorizontalAlignment.Left });
        _body.Children.Add(new TextBlock { Text = L.T("İndirme bilgisi alınıyor…"), Foreground = Secondary });
        AppDownloadsInfo? info;
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(_closing.Token);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            info = await AppDownloads.FetchAsync(Http, _server, timeout.Token);
        }
        catch (OperationCanceledException) { info = null; }
        catch (Exception e) { App.LogCrash(e); info = null; }
        if (_closing.IsCancellationRequested) return;
        _body.Children.Clear();
        switch (AppDownloads.State(info))
        {
            case AppDownloadsState.Failed:
                _body.Children.Add(new TextBlock { Text = L.T("İndirme bilgisi alınamadı"), TextWrapping = TextWrapping.Wrap });
                var retry = new Button { Content = L.T("Yeniden dene") };
                retry.Click += (_, _) => _ = LoadAsync();
                _body.Children.Add(retry);
                return;
            case AppDownloadsState.Unavailable:
                _body.Children.Add(new TextBlock { Text = L.T("Şu an indirilebilecek yayımlanmış bir paket yok."), TextWrapping = TextWrapping.Wrap });
                return;
        }
        foreach (var row in AppDownloads.Rows(info!, DownloadPlatform.Windows, App.Current.AppBuild))
            _body.Children.Add(RowCard(row));
    }

    private UIElement RowCard(AppDownloadRow row)
    {
        var card = new StackPanel { Spacing = 4 };
        var head = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        head.Children.Add(new TextBlock { Text = row.Title, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
        if (row.IsThisDevice)
        {
            head.Children.Add(new Border
            {
                Background = (Brush)Application.Current.Resources["AccentFillColorDefaultBrush"],
                CornerRadius = new CornerRadius(4),
                Padding = new Thickness(6, 1, 6, 1),
                VerticalAlignment = VerticalAlignment.Center,
                Child = new TextBlock
                {
                    Text = L.T("Bu cihaz"),
                    FontSize = 11,
                    Foreground = (Brush)Application.Current.Resources["TextOnAccentFillColorPrimaryBrush"],
                },
            });
        }
        card.Children.Add(head);
        if (row.Asset is { } asset)
        {
            var parts = new List<string> { asset.Name };
            var size = AppDownloads.SizeText(asset.Size);
            if (size.Length > 0) parts.Add(size);
            if (row.ReleaseTag is { } tag) parts.Add(tag);
            card.Children.Add(new TextBlock { Text = string.Join(" · ", parts), Foreground = Secondary, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
        }
        if (row.VersionLine.Length > 0) card.Children.Add(new TextBlock { Text = row.VersionLine, Foreground = Secondary });
        if (row.Note is { } note) card.Children.Add(new TextBlock { Text = note, Foreground = Secondary, TextWrapping = TextWrapping.Wrap });
        if (row.Asset is { } a) card.Children.Add(DownloadControls(a));
        if (row.Platform == DownloadPlatform.Android) card.Children.Add(QrBlock(row.Platform));

        return new Border
        {
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(8),
            Padding = new Thickness(14, 10, 14, 12),
            Child = card,
        };
    }

    private UIElement DownloadControls(AppDownloadAsset asset)
    {
        var panel = new StackPanel { Spacing = 6, Margin = new Thickness(0, 4, 0, 0) };
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var download = new Button { Content = L.T("İndir"), Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
        var reveal = new Button { Content = L.T("Klasörde göster"), Visibility = Visibility.Collapsed };
        var bar = new ProgressBar { Minimum = 0, Maximum = 100, MinHeight = 4, Visibility = Visibility.Collapsed };
        var status = new TextBlock { Foreground = Secondary, TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
        string? saved = null;
        reveal.Click += (_, _) =>
        {
            if (saved is null) return;
            try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", $"/select,\"{saved}\"") { UseShellExecute = true }); }
            catch (Exception e) { App.LogCrash(e); }
        };
        download.Click += async (_, _) =>
        {
            download.IsEnabled = false;
            reveal.Visibility = Visibility.Collapsed;
            bar.Visibility = Visibility.Visible;
            bar.IsIndeterminate = true;
            bar.Value = 0;
            status.Visibility = Visibility.Visible;
            status.Text = AppDownloads.ProgressText(0);
            // Created on the UI thread: reports come back to it.
            var progress = new Progress<double?>(f =>
            {
                bar.IsIndeterminate = f is null;
                if (f is { } v)
                {
                    bar.Value = v * 100;
                    status.Text = AppDownloads.ProgressText(v);
                }
            });
            try
            {
                saved = await AppDownloads.DownloadAsync(Http, asset, DownloadsFolder(), progress, _closing.Token);
                bar.Visibility = Visibility.Collapsed;
                status.Text = L.F("İndirildi: {0}", saved);
                reveal.Visibility = Visibility.Visible;
            }
            catch (OperationCanceledException) { }
            catch (Exception e)
            {
                App.LogCrash(e);
                bar.Visibility = Visibility.Collapsed;
                status.Text = L.T("İndirilemedi. Bağlantını denetleyip yeniden dene.");
            }
            finally { download.IsEnabled = true; }
        };
        buttons.Children.Add(download);
        buttons.Children.Add(reveal);
        panel.Children.Add(buttons);
        panel.Children.Add(bar);
        panel.Children.Add(status);
        return panel;
    }

    /// <summary>The QR code of the short link (drawn by the gateway) and the link as text.</summary>
    private UIElement QrBlock(DownloadPlatform platform)
    {
        var panel = new StackPanel { Spacing = 4, Margin = new Thickness(0, 6, 0, 0) };
        var link = AppDownloads.ShortLink(_server, platform);
        var qr = AppDownloads.QrUrl(_server, platform);
        if (link is null || qr is null || !Uri.TryCreate(qr, UriKind.Absolute, out var qrUri)) return panel;
        panel.Children.Add(new TextBlock { Text = L.T("Telefonun kamerasıyla tara:"), Foreground = Secondary });
        var source = new SvgImageSource { RasterizePixelWidth = 160, RasterizePixelHeight = 160 };
        var image = new Image { Width = 160, Height = 160, HorizontalAlignment = HorizontalAlignment.Left, Source = source };
        source.OpenFailed += (_, _) => image.Visibility = Visibility.Collapsed;
        source.UriSource = qrUri;
        panel.Children.Add(image);
        panel.Children.Add(new TextBlock { Text = link, IsTextSelectionEnabled = true });
        return panel;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid rfid, uint dwFlags, IntPtr hToken, out string pszPath);

    /// <summary>The user's Downloads folder (where Windows has it, also when moved), else %USERPROFILE%\Downloads.</summary>
    private static string DownloadsFolder()
    {
        try
        {
            if (SHGetKnownFolderPath(new Guid("374DE290-123F-4565-9164-39C4925E467B"), 0, IntPtr.Zero, out var path) == 0 && !string.IsNullOrEmpty(path))
                return path;
        }
        catch (Exception) { }
        return System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
    }

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    private void ShowCentered()
    {
        var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        var scale = GetDpiForWindow(hwnd) / 96.0;
        if (scale <= 0) scale = 1;
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        var width = Math.Min((int)Math.Round(560 * scale), area.Width);
        var height = Math.Min((int)Math.Round(680 * scale), area.Height);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - width) / 2, area.Y + (area.Height - height) / 2, width, height));
        AppWindow.Show();
        Activate();
    }
}
