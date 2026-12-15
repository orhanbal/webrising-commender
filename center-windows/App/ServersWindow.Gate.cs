using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The account gate: without a signed-in account the window shows only the
/// welcome screen (sign in or create an account). No menu, no bottom bar
/// and no page is drawn until the account is linked.
/// </summary>
public sealed partial class ServersWindow
{
    private readonly Grid _gate = new() { Visibility = Visibility.Collapsed };
    private UIElement? _shellBody;
    private Phase? _gatePhase;
    private string? _gateError;

    /// <summary>Shows the gate or the app, by the account's phase. Called on every App.Changed.</summary>
    private void RenderGate()
    {
        var phase = CenterApp.Phase;
        var signedIn = phase == Phase.SignedIn || App.DebugNoAccountGate;
        if (_shellBody is not null) _shellBody.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        _gate.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        var wasGated = _gatePhase is { } before && before != Phase.SignedIn;
        if ((signedIn ? Phase.SignedIn : phase) == _gatePhase && CenterApp.Error == _gateError) return;
        _gatePhase = signedIn ? Phase.SignedIn : phase;
        _gateError = CenterApp.Error;
        if (signedIn)
        {
            _gate.Children.Clear();
            // Just signed in: open the start page fresh.
            if (wasGated) Navigate(ViewModes.StartPage(CenterApp.ViewMode));
            return;
        }
        _gate.Children.Clear();
        _gate.Children.Add(new ScrollViewer { Content = GateCard(phase) });
    }

    private UIElement GateCard(Phase phase)
    {
        var panel = new StackPanel { Spacing = 16, MaxWidth = 460, Margin = new Thickness(24, 48, 24, 48), HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        panel.Children.Add(new Image
        {
            Width = 72, Height = 72, HorizontalAlignment = HorizontalAlignment.Center,
            Source = new Microsoft.UI.Xaml.Media.Imaging.BitmapImage(new Uri(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.png"))),
        });
        if (phase == Phase.Linking)
        {
            panel.Children.Add(GateTitle(L.T("Tarayıcıda onayla")));
            panel.Children.Add(GateText(L.T("Açılan sayfada hesabınla giriş yap ya da yeni hesap oluştur, sonra 'Bu Yönetim Merkezini bağla'ya bas. Onaylayınca burası kendiliğinden açılır.")));
            panel.Children.Add(new ProgressRing { IsActive = true, Width = 32, Height = 32, HorizontalAlignment = HorizontalAlignment.Center });
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center };
            row.Children.Add(CenterUi.TextButton(L.T("Sayfayı yeniden aç"), () => { if (CenterApp.ApproveUrl is { } url) App.OpenUrl(url); }));
            row.Children.Add(CenterUi.TextButton(L.T("Vazgeç"), CenterApp.CancelLink));
            panel.Children.Add(row);
            return panel;
        }
        panel.Children.Add(GateTitle(L.T("WECOMMANDER'a hoş geldin")));
        panel.Children.Add(GateText(L.T("Devam etmek için hesabınla oturum aç ya da yeni bir hesap oluştur. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın.")));
        if (CenterApp.Error is { Length: > 0 } error)
            panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Error, Message = error });

        var server = new TextBox { Header = L.T("Sunucu adresi"), Text = CenterApp.Settings.Server };
        var name = new TextBox { Header = L.T("Bu bilgisayarın adı"), Text = Environment.MachineName, MaxLength = 80 };
        var signIn = CenterUi.IconButton(L.T("Oturum aç"), IconName.SignIn,
            () => _ = CenterUi.RunAsync(() => CenterApp.StartLinkAsync(server.Text, name.Text)), accent: true);
        var signUp = CenterUi.IconButton(L.T("Hesap oluştur"), IconName.User,
            () => _ = CenterUi.RunAsync(() => CenterApp.StartLinkAsync(server.Text, name.Text, signup: true)));
        foreach (var button in new[] { signIn, signUp })
        {
            button.HorizontalAlignment = HorizontalAlignment.Stretch;
            button.MinHeight = 40;
        }
        panel.Children.Add(signIn);
        panel.Children.Add(signUp);

        // The server and this computer's name only for those who need them (a self-hosted server).
        var advanced = new StackPanel { Spacing = 12, Visibility = Visibility.Collapsed };
        advanced.Children.Add(server);
        advanced.Children.Add(name);
        var toggle = new HyperlinkButton { Content = L.T("Gelişmiş"), HorizontalAlignment = HorizontalAlignment.Center };
        toggle.Click += (_, _) => advanced.Visibility = advanced.Visibility == Visibility.Visible ? Visibility.Collapsed : Visibility.Visible;
        panel.Children.Add(toggle);
        panel.Children.Add(advanced);

        var quit = new HyperlinkButton { Content = L.T("WECOMMANDER'dan çık"), HorizontalAlignment = HorizontalAlignment.Center, Foreground = Secondary };
        quit.Click += (_, _) => App.Current.QuitApp();
        panel.Children.Add(quit);
        return panel;
    }

    private static TextBlock GateTitle(string text) => new()
    {
        Text = text, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center,
        Style = (Style)Application.Current.Resources["TitleTextBlockStyle"],
    };

    private static TextBlock GateText(string text) => new()
    {
        Text = text, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, Foreground = Secondary,
    };
}
