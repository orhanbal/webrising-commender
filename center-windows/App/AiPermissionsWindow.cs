using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Yapay zekâ yetkileri" in the app (never the web panel): the trust level
/// with an optional time limit, run as user/root, the safety net and the
/// allowed commands of an agent device or a shared SSH server
/// (docs/AI_PERMISSIONS.md). Opened from the panel's device list, a device's
/// menu in Sunucular, an İzleme card's menu and a saved host shared with
/// remote AI; one window per subject. Widening asks for "Mevcut şifren"; the
/// rules, requests and texts are Core/AiPermissions.cs.
/// </summary>
public sealed class AiPermissionsWindow : Window
{
    private static readonly Dictionary<string, AiPermissionsWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    public static void OpenForDevice(string deviceId, string name) => Open(AiPermissionKind.Device, deviceId, name);

    /// <summary>An SSH server shared with remote AI, by its gateway id (an İzleme item's id, or <see cref="AiPermissions.TargetIdFor"/>).</summary>
    public static void OpenForSshTarget(string targetId, string name) => Open(AiPermissionKind.Ssh, targetId, name);

    private static void Open(AiPermissionKind kind, string id, string name)
    {
        var key = $"{kind}:{id}";
        var existed = OpenWindows.TryGetValue(key, out var window);
        if (window is null)
        {
            window = new AiPermissionsWindow(kind, id, name);
            OpenWindows[key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
        // Brought forward again: fresh values from the server, the person's unsaved choices kept.
        _ = window.Load(keepChoices: existed);
    }

    private readonly AiPermissionKind _kind;
    private readonly string _id;
    private readonly TextBlock _title = new() { TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock _status = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
    private readonly StackPanel _body = new() { Spacing = 14 };
    // Kept across reloads: what the person typed and the outcome of the last action.
    private readonly PasswordBox _password = new() { MaxWidth = 360, HorizontalAlignment = HorizontalAlignment.Left };
    private readonly TextBox _pattern = new() { PlaceholderText = "df -h", MaxLength = AiPermissions.MaxPattern, MinWidth = 260 };
    private readonly Button _add = new();
    private readonly Button _save = new();
    private readonly TextBlock _error = new() { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, Visibility = Visibility.Collapsed };
    private readonly TextBlock _saved = new() { TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center, Visibility = Visibility.Collapsed };
    private readonly Dictionary<string, RadioButton> _levels = [];
    private readonly List<ToggleButton> _durations = [];
    private TextBlock? _noLimit;
    private StackPanel? _durationPanel;
    private RadioButton? _user, _root;
    private InfoBar? _rootWarning, _safetyWarning;
    private CheckBox? _safety, _power;
    private AiPermissionSubject? _subject;
    private AiPermissionDraft? _draft;
    private List<AllowlistEntry> _allow = [];
    private bool _busy, _loading, _closed, _building;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
    private static readonly Windows.UI.Color Danger = ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A);
    private static readonly Windows.UI.Color Warning = ColorHelper.FromArgb(255, 0xFB, 0xBF, 0x24);
    private static readonly Windows.UI.Color Success = ColorHelper.FromArgb(255, 0x4A, 0xDE, 0x80);

    private AiPermissionsWindow(AiPermissionKind kind, string id, string name)
    {
        _kind = kind;
        _id = id;
        Title = AiPermissions.Title(name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(720, 860));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        _title.Text = AiPermissions.Title(name);
        _title.Style = (Style)Application.Current.Resources["TitleTextBlockStyle"];
        _status.Foreground = Secondary;
        _status.Text = L.T("Yükleniyor…");
        _error.Foreground = new SolidColorBrush(Danger);
        _saved.Foreground = new SolidColorBrush(Success);
        _password.Header = L.T("Mevcut şifren");
        _password.PasswordChanged += (_, _) => Guard(Refresh);
        _pattern.TextChanged += (_, _) => Guard(Refresh);
        _add.Content = L.T("Ekle");
        _add.Click += async (_, _) => await AddPattern();
        _save.Content = L.T("Kaydet");
        _save.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        _save.Click += async (_, _) => await Save();

        var head = new StackPanel { Spacing = 4 };
        head.Children.Add(_title);
        head.Children.Add(_status);
        var content = new StackPanel { Spacing = 14, Padding = new Thickness(24, 16, 24, 24), MaxWidth = 760, HorizontalAlignment = HorizontalAlignment.Left };
        content.Children.Add(head);
        content.Children.Add(_body);
        Content = new ScrollViewer { Content = content, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        Closed += (_, _) =>
        {
            _closed = true;
            OpenWindows.Remove($"{_kind}:{_id}");
        };
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    // ---- reading ----

    /// <summary>
    /// Reads the subject (and its allowed commands) and redraws the form from
    /// it; <paramref name="keepChoices"/> keeps the person's unsaved choices
    /// (after a refused save: what went through is shown, the rest stays chosen).
    /// </summary>
    private async Task Load(bool keepChoices = false)
    {
        if (_loading || _closed) return;
        if (App.Current.Credentials() is not { } c)
        {
            ShowStatus(L.T("Önce oturum aç."), error: true);
            return;
        }
        _loading = true;
        try
        {
            AiPermissionSubject? subject = null;
            if (_kind == AiPermissionKind.Device)
            {
                if ((await c.Gateway.DevicesAsync(c.Token)).FirstOrDefault(d => d.Id.Equals(_id, StringComparison.OrdinalIgnoreCase)) is { } d)
                    subject = AiPermissionSubject.From(d);
            }
            else if ((await c.Gateway.SshTargetsAsync(c.Token)).FirstOrDefault(t => t.TargetId == _id) is { } t)
                subject = AiPermissionSubject.From(t);
            if (_closed) return;
            if (subject is null)
            {
                _subject = null;
                _body.Children.Clear();
                ShowStatus(_kind == AiPermissionKind.Device
                    ? L.T("Cihaz bulunamadı.")
                    : L.T("Bu sunucu uzaktaki yapay zekâyla paylaşılmıyor ya da henüz yayınlanmadı. Sunucunun Yapay zekâ erişimi ayarında uzaktan erişimi aç ve biraz bekle."), error: true);
                return;
            }
            List<AllowlistEntry> allow;
            try { allow = await c.Gateway.CommandAllowlistAsync(c.Token, subject); }
            catch (GatewayException) { allow = []; }
            if (_closed) return;
            _subject = subject;
            if (!keepChoices || _draft is null) _draft = AiPermissionDraft.Of(subject);
            _allow = allow;
            Title = AiPermissions.Title(subject.Name);
            _title.Text = AiPermissions.Title(subject.Name);
            _status.Foreground = Secondary;
            _status.Text = AiPermissions.Description(subject);
            Build();
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (!_closed) ShowStatus(AiPermissions.Error(e), error: true);
        }
        finally { _loading = false; }
    }

    private void ShowStatus(string text, bool error)
    {
        _status.Text = text;
        _status.Foreground = error ? new SolidColorBrush(Danger) : Secondary;
    }

    // ---- the form ----

    private static TextBlock Heading(string text) => new() { Text = text, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 8, 0, 0) };

    private static TextBlock Help(string text) => new() { Text = text, FontSize = 12, Foreground = Secondary, TextWrapping = TextWrapping.Wrap };

    private static StackPanel Choice(string title, string? note, string text)
    {
        var panel = new StackPanel { Spacing = 2 };
        var line = new TextBlock { TextWrapping = TextWrapping.Wrap };
        line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = title, FontWeight = FontWeights.SemiBold });
        if (note is not null) line.Inlines.Add(new Microsoft.UI.Xaml.Documents.Run { Text = " · " + note, Foreground = Secondary });
        panel.Children.Add(line);
        panel.Children.Add(Help(text));
        return panel;
    }

    private static Border Card(UIElement child) => new()
    {
        Child = child,
        Padding = new Thickness(14, 12, 14, 12),
        CornerRadius = new CornerRadius(8),
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
        BorderThickness = new Thickness(1),
    };

    private static Border Badge(string text, bool warn)
    {
        var color = warn ? new SolidColorBrush(Warning) : (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"];
        return new Border
        {
            Padding = new Thickness(10, 3, 10, 4),
            CornerRadius = new CornerRadius(12),
            BorderThickness = new Thickness(1),
            BorderBrush = color,
            Child = new TextBlock { Text = text, FontSize = 12, FontWeight = FontWeights.SemiBold, Foreground = warn ? new SolidColorBrush(Warning) : (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"] },
        };
    }

    private void Build()
    {
        if (_subject is not { } s || _draft is not { } d) return;
        _building = true;
        try
        {
            _body.Children.Clear();
            _levels.Clear();
            _durations.Clear();
            var ssh = s.IsSsh;
            var group = "ai-" + Guid.NewGuid().ToString("N");

            if (AiPermissions.ReadOnlyShare(s))
                _body.Children.Add(new InfoBar
                {
                    IsOpen = true,
                    IsClosable = false,
                    Severity = InfoBarSeverity.Informational,
                    Title = L.T("Bu sunucu salt okunur paylaşılıyor"),
                    Message = L.T("O bilgisayarda salt okunur seçildiği için güven seviyesi ne olursa olsun yapay zekâ bu sunucuda komut çalıştıramaz ve değişiklik yapamaz."),
                });

            // Badges: trust, run as, safety net; the end of full trust.
            var badges = new StackPanel { Spacing = 6 };
            var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            foreach (var (text, warn) in AiPermissions.Badges(s)) line.Children.Add(Badge(text, warn));
            badges.Children.Add(line);
            if (AiPermissions.FullUntilLine(s) is { } until) badges.Children.Add(Help(until));
            _body.Children.Add(badges);

            // Güven seviyesi.
            var trust = new StackPanel { Spacing = 8 };
            trust.Children.Add(Heading(L.T("Güven seviyesi")));
            foreach (var level in AiPermissions.Levels)
            {
                var radio = new RadioButton
                {
                    GroupName = group + "-trust",
                    IsChecked = d.Trust == level,
                    Content = Choice(AiPermissions.TrustTitle(level), s.Trust == level ? L.T("şu an") : null, AiPermissions.TrustText(level, ssh)),
                };
                var value = level;
                radio.Checked += (_, _) => Change(x => x with { Trust = value });
                _levels[level] = radio;
                trust.Children.Add(radio);
            }
            _durationPanel = new StackPanel { Spacing = 6, Margin = new Thickness(28, 0, 0, 0) };
            _durationPanel.Children.Add(new TextBlock { Text = L.T("Süre"), FontSize = 12, FontWeight = FontWeights.SemiBold });
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
            for (var i = 0; i < AiPermissions.Durations.Length; i++)
            {
                var index = i;
                var button = new ToggleButton { Content = AiPermissions.DurationLabel(i), Padding = new Thickness(10, 3, 10, 4), FontSize = 12 };
                button.Click += (_, _) => Change(x => x with { Duration = index });
                _durations.Add(button);
                buttons.Children.Add(button);
            }
            _durationPanel.Children.Add(buttons);
            _noLimit = new TextBlock { Text = L.T("Süre sınırı olmadan tam güven, siz değiştirene kadar açık kalır."), FontSize = 12, Foreground = new SolidColorBrush(Warning), TextWrapping = TextWrapping.Wrap };
            _durationPanel.Children.Add(_noLimit);
            trust.Children.Add(_durationPanel);
            _body.Children.Add(Card(trust));

            // Çalıştıran kullanıcı.
            var runAs = new StackPanel { Spacing = 8 };
            runAs.Children.Add(Heading(L.T("Çalıştıran kullanıcı")));
            _user = new RadioButton { GroupName = group + "-run", IsChecked = !d.Root, Content = Choice(L.T("Kullanıcı olarak"), null, AiPermissions.UserText(ssh)) };
            _user.Checked += (_, _) => Change(x => x with { Root = false });
            _root = new RadioButton { GroupName = group + "-run", IsChecked = d.Root, IsEnabled = s.RootCapable, Content = Choice(L.T("Root olarak"), null, AiPermissions.RootText(ssh)) };
            _root.Checked += (_, _) => Change(x => x with { Root = true });
            runAs.Children.Add(_user);
            runAs.Children.Add(_root);
            if (!s.RootCapable) runAs.Children.Add(RootOff(s));
            _rootWarning = new InfoBar
            {
                IsOpen = true,
                IsClosable = false,
                Severity = InfoBarSeverity.Warning,
                Title = L.T("Root tam yönetici yetkisidir"),
                Message = L.T("Yapay zekâ bu makinede her şeyi değiştirebilir. Değişiklik tüm yöneticilere e-postayla bildirilir ve denetim kaydına yazılır."),
            };
            runAs.Children.Add(_rootWarning);
            _body.Children.Add(Card(runAs));

            // Güvenlik ağı.
            var net = new StackPanel { Spacing = 8 };
            net.Children.Add(Heading(L.T("Güvenlik ağı")));
            _safety = new CheckBox
            {
                IsChecked = d.SafetyNet,
                Content = Choice(L.T("Güvenlik ağı açık"), null, L.T("Root ve tam güvende bile şu komutlar hiç çalışmaz: rm -rf /, disk biçimlendirme ve üzerine yazma (mkfs, wipefs, dd), fork bomb, kapatma/yeniden başlatma ve agent servisini silme.")),
            };
            _safety.Checked += (_, _) => Change(x => x with { SafetyNet = true });
            _safety.Unchecked += (_, _) => Change(x => x with { SafetyNet = false });
            _power = new CheckBox { IsChecked = d.AllowPower, Content = L.T("Kapatma ve yeniden başlatma komutlarına izin ver"), Margin = new Thickness(28, 0, 0, 0) };
            _power.Checked += (_, _) => Change(x => x with { AllowPower = true });
            _power.Unchecked += (_, _) => Change(x => x with { AllowPower = false });
            _safetyWarning = new InfoBar
            {
                IsOpen = true,
                IsClosable = false,
                Severity = InfoBarSeverity.Warning,
                Title = L.T("Güvenlik ağını kapatmak geri alınamaz hatalara izin verir"),
                Message = L.T("Değişiklik tüm yöneticilere e-postayla bildirilir ve denetim kaydına yazılır."),
            };
            net.Children.Add(_safety);
            net.Children.Add(_power);
            net.Children.Add(_safetyWarning);
            _body.Children.Add(Card(net));

            // İzinli komutlar: added and removed at once (not with Kaydet).
            var allow = new StackPanel { Spacing = 8 };
            allow.Children.Add(Heading(L.T("İzinli komutlar")));
            allow.Children.Add(Help(L.T("Standart seviyede bu komutlarla başlayan process_exec çağrıları onaysız çalışır. Kabuk karakterleri, yorumlayıcılar, sudo ve silme komutları hiçbir zaman eklenemez.")));
            if (_allow.Count == 0) allow.Children.Add(Help(ssh ? L.T("Bu sunucuda izinli komut yok.") : L.T("Bu cihazda izinli komut yok.")));
            foreach (var entry in _allow)
            {
                var row = new Grid { ColumnSpacing = 8 };
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.Children.Add(new TextBlock { Text = entry.Pattern, FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true, VerticalAlignment = VerticalAlignment.Center });
                var remove = new Button { Content = L.T("Kaldır"), Padding = new Thickness(10, 2, 10, 3), FontSize = 12 };
                var e = entry;
                remove.Click += async (_, _) => await RemovePattern(e);
                Grid.SetColumn(remove, 1);
                row.Children.Add(remove);
                allow.Children.Add(row);
            }
            var addRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
            Detach(_pattern);
            Detach(_add);
            addRow.Children.Add(_pattern);
            addRow.Children.Add(_add);
            allow.Children.Add(addRow);
            _body.Children.Add(Card(allow));

            // Mevcut şifren, errors, Kaydet.
            Detach(_password);
            Detach(_error);
            Detach(_save);
            Detach(_saved);
            _body.Children.Add(_password);
            _body.Children.Add(_error);
            var foot = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
            foot.Children.Add(_save);
            foot.Children.Add(_saved);
            _body.Children.Add(foot);
        }
        finally { _building = false; }
        Refresh();
    }

    private static void Detach(FrameworkElement element)
    {
        if (element.Parent is Panel panel) panel.Children.Remove(element);
    }

    /// <summary>Root is off on the machine: what turns it on there (the command to copy, or the app's own action for a saved host).</summary>
    private InfoBar RootOff(AiPermissionSubject s)
    {
        var bar = new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Informational, Title = AiPermissions.RootOffTitle(s.IsSsh), Message = AiPermissions.RootOffText(s.IsSsh) };
        if (s.IsSsh) return bar;
        var extra = new StackPanel { Spacing = 6, Margin = new Thickness(0, 0, 0, 10) };
        var commandRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        commandRow.Children.Add(new TextBlock { Text = AiPermissions.RootInstallCommand, FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12, IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap, MaxWidth = 460, VerticalAlignment = VerticalAlignment.Center });
        var copy = new Button { Content = L.T("Komutu kopyala"), Padding = new Thickness(10, 2, 10, 3), FontSize = 12 };
        var copied = new TextBlock { Text = L.T("Kopyalandı"), FontSize = 12, Foreground = new SolidColorBrush(Success), Visibility = Visibility.Collapsed, VerticalAlignment = VerticalAlignment.Center };
        copy.Click += (_, _) => Guard(() =>
        {
            var package = new Windows.ApplicationModel.DataTransfer.DataPackage();
            package.SetText(AiPermissions.RootInstallCommand);
            Windows.ApplicationModel.DataTransfer.Clipboard.SetContent(package);
            copied.Visibility = Visibility.Visible;
        });
        commandRow.Children.Add(copy);
        commandRow.Children.Add(copied);
        extra.Children.Add(commandRow);
        // A saved SSH host for this machine: the app's own "Yapay zekâya root izni ver" runs the command there.
        var device = App.Current.Devices.FirstOrDefault(d => d.Id.Equals(s.Id, StringComparison.OrdinalIgnoreCase));
        if (device is not null && RootSetup.HostFor(device, App.Current.Servers.Hosts) is { } host)
        {
            var run = new Button { Content = L.T("Yapay zekâya root izni ver (bu sunucuda)") };
            run.Click += (_, _) => Guard(() => App.Current.StartRootSetup(host.Id));
            extra.Children.Add(run);
        }
        else extra.Children.Add(Help(L.T("Ya da WECOMMANDER uygulamasında sunucuya sağ tıkla → Yapay zekâya root izni ver")));
        bar.Content = extra;
        return bar;
    }

    private void Change(Func<AiPermissionDraft, AiPermissionDraft> change)
    {
        if (_building || _draft is null) return;
        _draft = change(_draft);
        _saved.Visibility = Visibility.Collapsed;
        Refresh();
    }

    /// <summary>Shows and enables what the current choices call for.</summary>
    private void Refresh()
    {
        if (_subject is not { } s || _draft is not { } d) return;
        var full = d.Trust == AiPermissions.Full;
        if (_durationPanel is not null) _durationPanel.Visibility = full ? Visibility.Visible : Visibility.Collapsed;
        var index = AiPermissions.DurationIndex(s, d);
        for (var i = 0; i < _durations.Count; i++) _durations[i].IsChecked = index == i;
        if (_noLimit is not null) _noLimit.Visibility = index is { } n && AiPermissions.Durations[n] is null ? Visibility.Visible : Visibility.Collapsed;
        if (_rootWarning is not null) _rootWarning.Visibility = d.Root && AiPermissions.RunAsChanged(s, d) ? Visibility.Visible : Visibility.Collapsed;
        if (_power is not null) _power.Visibility = d.SafetyNet ? Visibility.Visible : Visibility.Collapsed;
        if (_safetyWarning is not null) _safetyWarning.Visibility = !d.SafetyNet && s.SafetyNet ? Visibility.Visible : Visibility.Collapsed;
        var needs = AiPermissions.NeedsPassword(s, d);
        // Adding a command widens too: the field shows while one is typed.
        _password.Visibility = needs || _pattern.Text.Trim().Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        _add.IsEnabled = !_busy && AiPermissions.CanAdd(_pattern.Text, _password.Password);
        ToolTipService.SetToolTip(_add, _pattern.Text.Trim().Length > 0 && _password.Password.Length == 0 ? L.T("Komut eklemek için mevcut şifreni yaz.") : null);
        _save.IsEnabled = AiPermissions.CanSave(s, d, _password.Password, _busy);
        _save.Content = _busy ? L.T("Kaydediliyor…") : L.T("Kaydet");
    }

    private void ShowError(string? text)
    {
        _error.Text = text ?? "";
        _error.Visibility = string.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
    }

    // ---- actions ----

    private async Task Save()
    {
        if (_busy || _subject is not { } s || _draft is not { } d || !AiPermissions.CanSave(s, d, _password.Password)) return;
        if (App.Current.Credentials() is not { } c) { ShowError(L.T("Önce oturum aç.")); return; }
        var requests = AiPermissions.Requests(s, d, AiPermissions.NeedsPassword(s, d) || _password.Password.Length > 0 ? _password.Password : null);
        _busy = true;
        ShowError(null);
        _saved.Visibility = Visibility.Collapsed;
        Refresh();
        var ok = false;
        try
        {
            foreach (var request in requests) await c.Gateway.SendPermissionAsync(c.Token, request);
            ok = true;
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            ShowError(AiPermissions.Error(e));
        }
        finally
        {
            _busy = false;
            if (ok)
            {
                _password.Password = "";
                _saved.Text = L.T("Yapay zekâ yetkileri kaydedildi.");
                _saved.Visibility = Visibility.Visible;
            }
            App.Current.RequestSync();
            if (!_closed) await Load(keepChoices: !ok);
            Refresh();
        }
    }

    private async Task AddPattern()
    {
        if (_busy || _subject is not { } s || !AiPermissions.CanAdd(_pattern.Text, _password.Password)) return;
        if (App.Current.Credentials() is not { } c) { ShowError(L.T("Önce oturum aç.")); return; }
        _busy = true;
        ShowError(null);
        Refresh();
        try
        {
            await c.Gateway.SendPermissionAsync(c.Token, AiPermissions.AddRequest(s, _pattern.Text, _password.Password));
            _pattern.Text = "";
            if (_draft is { } d && !AiPermissions.NeedsPassword(s, d)) _password.Password = "";
            await ReloadAllowlist(c);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            ShowError(AiPermissions.Error(e));
        }
        finally
        {
            _busy = false;
            Refresh();
        }
    }

    private async Task RemovePattern(AllowlistEntry entry)
    {
        if (_busy || _subject is not { } s) return;
        if (App.Current.Credentials() is not { } c) { ShowError(L.T("Önce oturum aç.")); return; }
        _busy = true;
        ShowError(null);
        Refresh();
        try
        {
            await c.Gateway.RemoveAllowedCommandAsync(c.Token, s, entry.Id);
            await ReloadAllowlist(c);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            ShowError(AiPermissions.Error(e));
        }
        finally
        {
            _busy = false;
            Refresh();
        }
    }

    /// <summary>The allowed commands again; the rest of the form keeps the person's unsaved choices.</summary>
    private async Task ReloadAllowlist((GatewayClient Gateway, string Token) c)
    {
        if (_subject is not { } s) return;
        var allow = await c.Gateway.CommandAllowlistAsync(c.Token, s);
        if (_closed) return;
        _allow = allow;
        // Build draws the choices from the draft, so nothing unsaved is lost.
        Build();
    }
}
