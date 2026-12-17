using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Small building blocks shared by the pages that took over the old
/// Management Center panel (Ana sayfa, Onaylar, Ayarlar, the tray flyout):
/// cards, captions, coloured status pills, buttons with an icon, the
/// confirmation dialog and the error handling of an action.
/// </summary>
internal static class CenterUi
{
    private static App Center => App.Current;

    public static Brush Res(string key) => (Brush)Application.Current.Resources[key];

    public static Style StyleOf(string key) => (Style)Application.Current.Resources[key];

    public static Brush Secondary => Res("TextFillColorSecondaryBrush");

    private static SolidColorBrush Argb(uint c) =>
        new(Microsoft.UI.ColorHelper.FromArgb((byte)(c >> 24), (byte)(c >> 16), (byte)(c >> 8), (byte)c));

    /// <summary>
    /// A device's logo on a dark rounded tile: its operating system's logo in
    /// colour (AgentDevices.PlatformLogo), or <paramref name="fallback"/> in white.
    /// </summary>
    public static Border DeviceLogo(string? platform, IconName fallback, double size = 40)
    {
        var layers = new Grid { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        var icon = Math.Round(size * 0.55);
        foreach (var layer in AgentDevices.PlatformLogo(platform) ?? [new LogoLayer(fallback, false, 0xFFFFFFFF)])
            layers.Children.Add(Icons.Make(layer.Icon, layer.Bold, icon, layer.ArgbEnd is uint end
                ? new LinearGradientBrush
                {
                    StartPoint = new Windows.Foundation.Point(0, 0), EndPoint = new Windows.Foundation.Point(1, 1),
                    GradientStops = { new GradientStop { Color = Argb(layer.Argb).Color, Offset = 0 }, new GradientStop { Color = Argb(end).Color, Offset = 1 } },
                }
                : Argb(layer.Argb)));
        return new Border
        {
            Width = size, Height = size,
            CornerRadius = new CornerRadius(size * 0.225),
            Background = Argb(AgentDevices.LogoTile),
            BorderBrush = Argb(0x14FFFFFF), BorderThickness = new Thickness(1),
            VerticalAlignment = VerticalAlignment.Center,
            Child = layers,
        };
    }

    public static Border Card(UIElement child, Thickness? padding = null) => new()
    {
        Background = Res("CardBackgroundFillColorDefaultBrush"),
        BorderBrush = Res("CardStrokeColorDefaultBrush"),
        BorderThickness = new Thickness(1),
        CornerRadius = new CornerRadius(8),
        Padding = padding ?? new Thickness(16),
        Child = child,
    };

    public static TextBlock Caption(string text) => new()
    {
        Text = text,
        TextWrapping = TextWrapping.Wrap,
        Style = StyleOf("CaptionTextBlockStyle"),
        Foreground = Secondary,
    };

    public static TextBlock Body(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap };

    public static TextBlock Strong(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap, Style = StyleOf("BodyStrongTextBlockStyle") };

    /// <summary>A card title with its icon ("Bildirimler", "Bu bilgisayar").</summary>
    public static StackPanel Heading(IconName icon, string text)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(Icons.Make(icon, size: 18));
        row.Children.Add(new TextBlock { Text = text, Style = StyleOf("SubtitleTextBlockStyle"), FontSize = 16, VerticalAlignment = VerticalAlignment.Center });
        return row;
    }

    public static Brush ToneBrush(StatusTone tone) => tone switch
    {
        StatusTone.Ok => Res("SystemFillColorSuccessBrush"),
        StatusTone.Warning => Res("SystemFillColorCautionBrush"),
        StatusTone.Error => Res("SystemFillColorCriticalBrush"),
        _ => Secondary,
    };

    public static Brush ToneBackground(StatusTone tone) => tone switch
    {
        StatusTone.Ok => Res("SystemFillColorSuccessBackgroundBrush"),
        StatusTone.Warning => Res("SystemFillColorCautionBackgroundBrush"),
        StatusTone.Error => Res("SystemFillColorCriticalBackgroundBrush"),
        _ => Res("SubtleFillColorSecondaryBrush"),
    };

    public static IconName ToneIcon(StatusTone tone) => tone switch
    {
        StatusTone.Ok => IconName.Check,
        StatusTone.Warning => IconName.Warning,
        StatusTone.Error => IconName.Error,
        _ => IconName.Clock,
    };

    /// <summary>A line with a coloured icon: a device's state, a decision.</summary>
    public static StackPanel ToneLine(StatusTone tone, string text, IconName? icon = null)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        row.Children.Add(Icons.Make(icon ?? ToneIcon(tone), size: 14, foreground: ToneBrush(tone)));
        row.Children.Add(new TextBlock { Text = text, Foreground = tone == StatusTone.Neutral ? Secondary : ToneBrush(tone), TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center });
        return row;
    }

    /// <summary>A rounded pill ("Bu bilgisayar bağlı"), with an optional action button when something needs doing.</summary>
    public static Border Pill(StatusTone tone, IconName icon, string text, string? action = null, Action? click = null)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
        row.Children.Add(Icons.Make(icon, size: 14, foreground: ToneBrush(tone)));
        row.Children.Add(new TextBlock { Text = text, FontWeight = FontWeights.SemiBold, Foreground = tone == StatusTone.Neutral ? Secondary : ToneBrush(tone), VerticalAlignment = VerticalAlignment.Center });
        if (action is not null && click is not null)
        {
            var button = new HyperlinkButton { Content = action, Padding = new Thickness(6, 0, 6, 0), VerticalAlignment = VerticalAlignment.Center };
            button.Click += (_, _) =>
            {
                try { click(); }
                catch (Exception e) { App.LogCrash(e); }
            };
            row.Children.Add(button);
        }
        return new Border
        {
            Background = ToneBackground(tone),
            CornerRadius = new CornerRadius(14),
            Padding = new Thickness(12, 5, 12, 5),
            Child = row,
        };
    }

    /// <summary>A button with an icon in front of its text; its accessible name is the text.</summary>
    public static Button IconButton(string text, IconName icon, Action click, bool accent = false)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        panel.Children.Add(Icons.Make(icon, size: 16));
        panel.Children.Add(new TextBlock { Text = text, VerticalAlignment = VerticalAlignment.Center });
        var button = new Button { Content = panel };
        AutomationProperties.SetName(button, text);
        if (accent) button.Style = StyleOf("AccentButtonStyle");
        button.Click += (_, _) =>
        {
            try { click(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        return button;
    }

    public static Button TextButton(string text, Action click, bool accent = false)
    {
        var button = new Button { Content = text };
        if (accent) button.Style = StyleOf("AccentButtonStyle");
        button.Click += (_, _) =>
        {
            try { click(); }
            catch (Exception e) { App.LogCrash(e); }
        };
        return button;
    }

    /// <summary>Runs a Management Center action; its error goes to the error bar (as the old panel did).</summary>
    public static async Task RunAsync(Func<Task> action)
    {
        try
        {
            await action();
            Center.Error = null;
        }
        catch (GatewayException e) { Center.Error = e.Message; }
        catch (ArgumentException e) { Center.Error = e.Message; }
        Center.Publish();
    }

    /// <summary>A yes / no question; <paramref name="open"/> is told while it is on screen (a flyout stays open meanwhile).</summary>
    public static async Task<bool> ConfirmAsync(XamlRoot? root, string title, string text, string primary, Action<bool>? open = null)
    {
        if (root is null) return false;
        var dialog = new ContentDialog
        {
            XamlRoot = root,
            Title = title,
            Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap },
            PrimaryButtonText = primary,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        open?.Invoke(true);
        try { return await dialog.ShowAsync() == ContentDialogResult.Primary; }
        finally { open?.Invoke(false); }
    }

    /// <summary>A whole dialog of the caller's own (device update, old record); <paramref name="open"/> as above.</summary>
    public static async Task<ContentDialogResult> ShowAsync(ContentDialog dialog, Action<bool>? open = null)
    {
        open?.Invoke(true);
        try { return await dialog.ShowAsync(); }
        finally { open?.Invoke(false); }
    }

    /// <summary>The WECOMMANDER wordmark for the current theme.</summary>
    public static Image Wordmark(FrameworkElement themed, double height = 16)
    {
        var image = new Image { Height = height, HorizontalAlignment = HorizontalAlignment.Left, Stretch = Stretch.Uniform };
        void Update()
        {
            try
            {
                var file = themed.ActualTheme == ElementTheme.Dark ? "wordmark-light-text.png" : "wordmark-dark-text.png";
                image.Source = new Microsoft.UI.Xaml.Media.Imaging.BitmapImage(new Uri(Path.Combine(AppContext.BaseDirectory, "Assets", file)));
            }
            catch (Exception e) { App.LogCrash(e); }
        }
        themed.ActualThemeChanged += (_, _) => Update();
        Update();
        return image;
    }
}
