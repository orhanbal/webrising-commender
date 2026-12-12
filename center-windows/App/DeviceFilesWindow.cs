using System.Text;
using Microsoft.UI;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Windows.Storage.Pickers;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Dosyalar for an agent device or a shared SSH server, in the app (never the
/// web panel): the device's allowed folders (an SSH server's home and "/")
/// first, then a folder's entries (folders first),
/// a path line and "Yukarı" that stops at the allowed folder it came from.
/// A text file opens in the editor on the right (Kaydet sends its SHA-256 so
/// a file changed since it was opened is not overwritten); any other file
/// says it is not text and can be saved to this computer (İndir). Yeni
/// klasör, Yeniden adlandır and Sil (after a question) change the device;
/// when the device does not let files be changed, or the SSH server is shared
/// read-only, they are hidden and one line says so. An SSH server opens files
/// up to 1 MiB (a device 2 MiB). One window per device or server. Replies,
/// order, paths and the texts are Core/DeviceFiles.cs.
/// </summary>
public sealed class DeviceFilesWindow : Window
{
    private static readonly Dictionary<string, DeviceFilesWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Opens the device's Dosyalar window (a second call brings it forward).</summary>
    public static void OpenFor(string deviceId, string deviceName) => OpenFor(DeviceSubject.Device(deviceId, deviceName));

    /// <summary>Opens the Dosyalar window of a device or an SSH server (a second call brings it forward).</summary>
    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new DeviceFilesWindow(subject);
            OpenWindows[subject.Key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
    }

    /// <summary>The file in the editor and what it held when opened or last saved.</summary>
    private sealed class OpenFile
    {
        public required DeviceFileItem Item { get; set; }
        public required DeviceFileContent Content { get; set; }
        public string? Sha256 { get; set; }
        public required string Original { get; set; }
    }

    private DeviceSubject _subject;
    private readonly TextBlock _summary = new() { TextWrapping = TextWrapping.Wrap };
    private readonly StackPanel _crumbs = new() { Orientation = Orientation.Horizontal, Spacing = 2 };
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false };
    private readonly InfoBar _writesOff = new() { IsClosable = true, IsOpen = false, Severity = InfoBarSeverity.Informational };
    private readonly Button _up = new(), _refresh = new(), _newFolder = new(), _rename = new(), _delete = new(), _download = new();
    private readonly ListView _list = new() { SelectionMode = ListViewSelectionMode.Single };
    private readonly TextBlock _empty = new() { Margin = new Thickness(12), Visibility = Visibility.Collapsed };
    private readonly TextBlock _fileName = new() { VerticalAlignment = VerticalAlignment.Center, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly Button _save = new();
    private readonly TextBox _editor = new()
    {
        AcceptsReturn = true,
        TextWrapping = TextWrapping.NoWrap,
        IsSpellCheckEnabled = false,
        FontFamily = new FontFamily("Cascadia Mono, Consolas"),
        FontSize = 13,
        Visibility = Visibility.Collapsed,
    };
    private readonly StackPanel _binary = new() { Spacing = 10, Margin = new Thickness(12), Visibility = Visibility.Collapsed };
    private readonly TextBlock _placeholder = new() { Margin = new Thickness(12), TextWrapping = TextWrapping.Wrap };

    private DeviceFileRoots? _roots;
    private string? _root, _path;
    private List<DeviceFileItem> _items = [];
    private OpenFile? _open;
    private bool _busy, _dialogOpen, _closed, _closeConfirmed, _toldWritesOff;
    private int _readSeq;

    private static Brush Secondary => (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];

    /// <summary>Files may be changed: the device lets them, and an SSH server is not shared read-only.</summary>
    private bool CanWrite => (_roots?.FileWrites ?? false) && !_subject.ReadOnly;

    private DeviceFilesWindow(DeviceSubject subject)
    {
        _subject = subject;
        var deviceName = subject.Name;
        Title = DeviceFiles.Title(deviceName);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1200, 760));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid { Padding = new Thickness(24, 16, 24, 16), RowSpacing = 10 };
        for (var i = 0; i < 4; i++) root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

        var head = new StackPanel { Spacing = 4 };
        head.Children.Add(new TextBlock { Text = DeviceFiles.Title(deviceName), Style = (Style)Application.Current.Resources["TitleTextBlockStyle"], TextTrimming = TextTrimming.CharacterEllipsis });
        head.Children.Add(new ScrollViewer
        {
            Content = _crumbs,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalScrollMode = ScrollMode.Auto,
            VerticalScrollMode = ScrollMode.Disabled,
        });
        _summary.Foreground = Secondary;
        _summary.Text = L.T("Yükleniyor…");
        head.Children.Add(_summary);
        root.Children.Add(head);

        _writesOff.Message = DeviceFiles.WritesOffFor(subject);
        Grid.SetRow(_writesOff, 1);
        root.Children.Add(_writesOff);
        Grid.SetRow(_info, 2);
        root.Children.Add(_info);

        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        Setup(_up, IconName.ArrowUp, L.T("Yukarı"), () => _ = Up());
        Setup(_refresh, IconName.Refresh, L.T("Yenile"), () => _ = Reload());
        Setup(_newFolder, IconName.FolderAdd, L.T("Yeni klasör"), () => _ = NewFolder());
        Setup(_rename, IconName.Edit, L.T("Yeniden adlandır"), () => _ = Rename());
        Setup(_delete, IconName.Delete, L.T("Sil"), () => _ = Delete());
        Setup(_download, IconName.Export, L.T("İndir"), () => _ = Download());
        foreach (var b in new[] { _up, _refresh, _newFolder, _rename, _delete, _download }) tools.Children.Add(b);
        Grid.SetRow(tools, 3);
        root.Children.Add(tools);

        // The list on the left, the open file on the right.
        var body = new Grid { ColumnSpacing = 12 };
        body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(2, GridUnitType.Star), MinWidth = 260 });
        body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(3, GridUnitType.Star) });

        var listPanel = new Grid();
        listPanel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        listPanel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _empty.Foreground = Secondary;
        listPanel.Children.Add(_empty);
        Grid.SetRow(_list, 1);
        listPanel.Children.Add(_list);
        // A click selects (for Yeniden adlandır, Sil, İndir); a double click or Enter opens.
        _list.KeyDown += (_, e) => Guard(() =>
        {
            if (e.Key != Windows.System.VirtualKey.Enter || Selected is not { } item) return;
            e.Handled = true;
            _ = OpenItem(item);
        });
        _list.SelectionChanged += (_, _) => Guard(UpdateButtons);
        body.Children.Add(Card(listPanel));

        var editorPanel = new Grid { RowSpacing = 6 };
        editorPanel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        editorPanel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        var editorHead = new Grid { ColumnSpacing = 8, Padding = new Thickness(12, 8, 12, 0) };
        editorHead.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        editorHead.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        editorHead.Children.Add(_fileName);
        Setup(_save, IconName.Check, L.T("Kaydet"), () => _ = Save());
        _save.Style = (Style)Application.Current.Resources["AccentButtonStyle"];
        _save.Visibility = Visibility.Collapsed;
        Grid.SetColumn(_save, 1);
        editorHead.Children.Add(_save);
        editorPanel.Children.Add(editorHead);
        ScrollViewer.SetHorizontalScrollBarVisibility(_editor, ScrollBarVisibility.Auto);
        ScrollViewer.SetVerticalScrollBarVisibility(_editor, ScrollBarVisibility.Auto);
        _editor.Margin = new Thickness(12, 0, 12, 12);
        _editor.TextChanged += (_, _) => Guard(UpdateButtons);
        var content = new Grid();
        _placeholder.Foreground = Secondary;
        _placeholder.Text = L.T("Açmak için bir dosyaya çift tıklayın.");
        content.Children.Add(_placeholder);
        content.Children.Add(_editor);
        _binary.Children.Add(new TextBlock { Text = DeviceFiles.NotText, TextWrapping = TextWrapping.Wrap });
        var binaryDownload = new Button();
        Setup(binaryDownload, IconName.Export, L.T("İndir"), () => _ = Download());
        _binary.Children.Add(binaryDownload);
        content.Children.Add(_binary);
        Grid.SetRow(content, 1);
        editorPanel.Children.Add(content);
        var editorCard = Card(editorPanel);
        Grid.SetColumn(editorCard, 1);
        body.Children.Add(editorCard);
        Grid.SetRow(body, 4);
        root.Children.Add(body);
        Content = root;

        AppWindow.Closing += async (_, e) =>
        {
            if (_closeConfirmed || _open is null || !Dirty) return;
            e.Cancel = true;
            if (await Ask(L.T("Kaydedilmemiş değişiklikler var"), L.T("Değişiklikler kaydedilmeden kapatılsın mı?"), L.T("Kaydetmeden kapat")))
            {
                _closeConfirmed = true;
                Close();
            }
        };
        Closed += (_, _) =>
        {
            _closed = true;
            OpenWindows.Remove(_subject.Key);
        };
        UpdateButtons();
        if (subject.ReadOnly) TellWritesOff();
        _ = ShowRoots();
    }

    /// <summary>The one line that says files cannot be changed here (once per window).</summary>
    private void TellWritesOff()
    {
        if (_toldWritesOff || _closed) return;
        _toldWritesOff = true;
        _writesOff.Message = DeviceFiles.WritesOffFor(_subject);
        _writesOff.IsOpen = true;
    }

    /// <summary>The server refused a change because it is shared read-only: hide the change buttons from now on.</summary>
    private void BecameReadOnly()
    {
        if (!_subject.IsSsh || _subject.ReadOnly) return;
        _subject = _subject with { ReadOnly = true };
        TellWritesOff();
        UpdateButtons();
    }

    private static DeviceFileItem? Tagged(object? o) => (o as FrameworkElement)?.Tag as DeviceFileItem;

    private static Border Card(UIElement child) => new()
    {
        Child = child,
        CornerRadius = new CornerRadius(8),
        Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
        BorderBrush = (Brush)Application.Current.Resources["CardStrokeColorDefaultBrush"],
        BorderThickness = new Thickness(1),
    };

    private static void Setup(Button button, IconName icon, string text, Action click)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6 };
        panel.Children.Add(Icons.Make(icon, size: 14));
        panel.Children.Add(new TextBlock { Text = text });
        button.Content = panel;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, text);
        button.Click += (_, _) => Guard(click);
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private void Show(string text, InfoBarSeverity severity)
    {
        if (_closed) return;
        _info.Message = text;
        _info.Severity = severity;
        _info.IsOpen = true;
    }

    private void Fail(Exception e)
    {
        if (e is not GatewayException) App.LogCrash(e);
        if (_subject.IsSsh && DeviceSubject.IsReadOnlyRefusal(e)) BecameReadOnly();
        Show(DeviceFiles.Error(e, _subject), InfoBarSeverity.Error);
    }

    private bool Dirty => _open is { Content.IsText: true } o && DeviceFiles.Changed(_editor.Text, o.Original);

    private DeviceFileItem? Selected => Tagged(_list.SelectedItem);

    private void UpdateButtons()
    {
        var write = CanWrite;
        var inFolder = _path is not null;
        var selected = Selected;
        _up.IsEnabled = inFolder && !_busy;
        _refresh.IsEnabled = !_busy;
        _newFolder.Visibility = _rename.Visibility = _delete.Visibility = write ? Visibility.Visible : Visibility.Collapsed;
        _newFolder.IsEnabled = inFolder && !_busy;
        _rename.IsEnabled = _delete.IsEnabled = inFolder && selected is not null && !_busy;
        _download.IsEnabled = !_busy && (selected is { Kind: DeviceFileKind.File } || _open is not null);
        _editor.IsReadOnly = !write;
        _save.Visibility = write && _open is { Content.IsText: true } ? Visibility.Visible : Visibility.Collapsed;
        _save.IsEnabled = !_busy && Dirty;
        if (_open is { } o) _fileName.Text = Dirty ? o.Item.Name + " •" : o.Item.Name;
    }

    private (GatewayClient Gateway, string Token)? Signed()
    {
        if (App.Current.Credentials() is { } c) return c;
        Show(L.T("Önce oturum aç."), InfoBarSeverity.Error);
        return null;
    }

    // ---- folders ----

    /// <summary>The start screen: the device's allowed folders (an SSH server's home and "/").</summary>
    private async Task ShowRoots()
    {
        if (Signed() is not { } c) return;
        var seq = ++_readSeq;
        _busy = true;
        UpdateButtons();
        try
        {
            var roots = await c.Gateway.FileRootsAsync(c.Token, _subject);
            if (_closed || seq != _readSeq) return;
            _roots = roots;
            _root = null;
            _path = null;
            _info.IsOpen = false;
            // An SSH server says fileWrites:false exactly when it is shared read-only.
            if (_subject.IsSsh && !roots.FileWrites) _subject = _subject with { ReadOnly = true };
            if (!CanWrite) TellWritesOff();
            _items = roots.Roots.Select(r => new DeviceFileItem(r, r, DeviceFileKind.Directory, null)).ToList();
            Render(roots.Roots.Count == 0 ? L.T("Bu cihazda izin verilen klasör yok.") : null);
        }
        catch (Exception e)
        {
            if (!_closed && seq == _readSeq) Fail(e);
        }
        finally
        {
            _busy = false;
            if (!_closed) UpdateButtons();
        }
    }

    /// <summary>Lists a folder inside <paramref name="root"/>.</summary>
    private async Task ShowFolder(string path, string root)
    {
        if (Signed() is not { } c) return;
        var seq = ++_readSeq;
        _busy = true;
        UpdateButtons();
        try
        {
            var listing = await c.Gateway.FilesAsync(c.Token, _subject, path);
            if (_closed || seq != _readSeq) return;
            _root = root;
            _path = path;
            _info.IsOpen = false;
            _items = listing.Items.ToList();
            Render(_items.Count == 0 ? L.T("Bu klasör boş.") : null);
        }
        catch (Exception e)
        {
            if (!_closed && seq == _readSeq) Fail(e);
        }
        finally
        {
            _busy = false;
            if (!_closed) UpdateButtons();
        }
    }

    private Task Reload() => _path is { } p && _root is { } r ? ShowFolder(p, r) : ShowRoots();

    private Task Up()
    {
        if (_path is null || _root is null) return Task.CompletedTask;
        return DeviceFiles.Parent(_path, _root) is { } parent ? ShowFolder(parent, _root) : ShowRoots();
    }

    private async Task OpenItem(DeviceFileItem item)
    {
        if (_busy) return;
        if (item.IsDirectory) await ShowFolder(item.Path, _path is null ? item.Path : _root ?? item.Path);
        else await Open(item);
    }

    private void Render(string? emptyText)
    {
        var keep = Selected?.Path;
        _list.Items.Clear();
        foreach (var item in _items)
        {
            var row = new Grid { ColumnSpacing = 10, Tag = item, Background = new SolidColorBrush(Colors.Transparent) };
            var target = item;
            row.DoubleTapped += (_, e) => Guard(() => { e.Handled = true; _ = OpenItem(target); });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var icon = Icons.Make(item.IsDirectory ? IconName.Folder : IconName.File, size: 14);
            icon.VerticalAlignment = VerticalAlignment.Center;
            row.Children.Add(icon);
            var name = new TextBlock { Text = item.Name, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
            if (item.Kind == DeviceFileKind.Other) name.Foreground = Secondary;
            Grid.SetColumn(name, 1);
            row.Children.Add(name);
            var size = new TextBlock { Text = DeviceFiles.Size(item), Foreground = Secondary, FontSize = 12, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(size, 2);
            row.Children.Add(size);
            ToolTipService.SetToolTip(row, item.Path);
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(row, item.Name);
            _list.Items.Add(row);
            if (keep is not null && item.Path == keep) _list.SelectedItem = row;
        }
        _empty.Text = emptyText ?? "";
        _empty.Visibility = emptyText is null ? Visibility.Collapsed : Visibility.Visible;
        _summary.Text = _path is null ? L.T("İzin verilen klasörler") : DeviceFiles.Count(_items.Count);
        RenderCrumbs();
        UpdateButtons();
    }

    private void RenderCrumbs()
    {
        _crumbs.Children.Clear();
        var home = new HyperlinkButton { Content = L.T("Klasörler"), Padding = new Thickness(4, 2, 4, 2) };
        home.Click += (_, _) => _ = ShowRoots();
        _crumbs.Children.Add(home);
        if (_path is null || _root is null) return;
        foreach (var (label, path) in DeviceFiles.Crumbs(_path, _root))
        {
            _crumbs.Children.Add(new TextBlock { Text = "›", Foreground = Secondary, VerticalAlignment = VerticalAlignment.Center });
            var link = new HyperlinkButton { Content = label, Padding = new Thickness(4, 2, 4, 2), FontFamily = new FontFamily("Cascadia Mono, Consolas") };
            var target = path;
            var root = _root;
            link.Click += (_, _) => _ = ShowFolder(target, root);
            _crumbs.Children.Add(link);
        }
    }

    // ---- the open file ----

    private async Task Open(DeviceFileItem item)
    {
        if (_open is { } current && Dirty && current.Item.Path != item.Path
            && !await Ask(L.T("Kaydedilmemiş değişiklikler var"), L.F("{0} dosyasındaki değişiklikler kaybolsun mu?", current.Item.Name), L.T("Kaydetmeden aç")))
            return;
        if (DeviceFiles.TooLargeToOpen(item, _subject))
        {
            Show(DeviceFiles.TooLarge(_subject), InfoBarSeverity.Warning);
            return;
        }
        if (Signed() is not { } c) return;
        _busy = true;
        UpdateButtons();
        try
        {
            var content = await c.Gateway.FileReadAsync(c.Token, _subject, item.Path);
            if (_closed) return;
            ShowFile(item, content);
            _info.IsOpen = false;
        }
        catch (Exception e)
        {
            if (!_closed) Fail(e);
        }
        finally
        {
            _busy = false;
            if (!_closed) UpdateButtons();
        }
    }

    private void ShowFile(DeviceFileItem item, DeviceFileContent content)
    {
        _open = new OpenFile { Item = item, Content = content, Sha256 = content.Sha256, Original = content.IsText ? content.Content : "" };
        _fileName.Text = item.Name;
        ToolTipService.SetToolTip(_fileName, item.Path);
        _placeholder.Visibility = Visibility.Collapsed;
        if (content.IsText)
        {
            _binary.Visibility = Visibility.Collapsed;
            _editor.Text = content.Content;
            _editor.Visibility = Visibility.Visible;
        }
        else
        {
            _editor.Text = "";
            _editor.Visibility = Visibility.Collapsed;
            _binary.Visibility = Visibility.Visible;
        }
        UpdateButtons();
    }

    private void CloseFile()
    {
        _open = null;
        _editor.Text = "";
        _editor.Visibility = Visibility.Collapsed;
        _binary.Visibility = Visibility.Collapsed;
        _placeholder.Visibility = Visibility.Visible;
        _fileName.Text = "";
        UpdateButtons();
    }

    private async Task Save()
    {
        if (_open is not { Content.IsText: true } o || !CanWrite || _busy) return;
        if (Signed() is not { } c) return;
        var text = DeviceFiles.ForSave(_editor.Text, DeviceFiles.LineEnding(o.Original));
        var bytes = Encoding.UTF8.GetBytes(text);
        _busy = true;
        UpdateButtons();
        try
        {
            var sha = await c.Gateway.FileWriteAsync(c.Token, _subject, o.Item.Path, bytes, o.Sha256);
            if (_closed) return;
            o.Sha256 = sha;
            o.Original = text;
            Show(L.F("{0} kaydedildi.", o.Item.Name), InfoBarSeverity.Success);
        }
        catch (Exception e)
        {
            if (!_closed) Fail(e);
        }
        finally
        {
            _busy = false;
            if (!_closed) UpdateButtons();
        }
        if (!_closed) await Reload();
    }

    // ---- changes ----

    private async Task NewFolder()
    {
        if (_path is not { } folder || _root is not { } root || !CanWrite || _busy) return;
        if (await AskName(L.T("Yeni klasör"), "", L.T("Oluştur")) is not { } name) return;
        if (Signed() is not { } c) return;
        await Change(() => c.Gateway.FileMkdirAsync(c.Token, _subject, DeviceFiles.Join(folder, name)),
            L.F("{0} klasörü oluşturuldu.", name));
        await ShowFolder(folder, root);
    }

    private async Task Rename()
    {
        if (_path is not { } folder || _root is not { } root || Selected is not { } item || !CanWrite || _busy) return;
        if (await AskName(L.T("Yeniden adlandır"), item.Name, L.T("Yeniden adlandır")) is not { } name || name == item.Name) return;
        if (Signed() is not { } c) return;
        var ok = await Change(() => c.Gateway.FileMoveAsync(c.Token, _subject, item.Path, DeviceFiles.Join(folder, name)),
            L.F("{0} yeniden adlandırıldı.", item.Name));
        if (ok && _open is { } o && o.Item.Path == item.Path) CloseFile();
        await ShowFolder(folder, root);
    }

    private async Task Delete()
    {
        if (_path is not { } folder || _root is not { } root || Selected is not { } item || !CanWrite || _busy) return;
        if (!await Ask(L.T("Sil"), DeviceFiles.ConfirmDelete(item), L.T("Sil"))) return;
        if (Signed() is not { } c) return;
        var ok = await Change(() => c.Gateway.FileDeleteAsync(c.Token, _subject, item.Path, item.IsDirectory),
            L.F("{0} silindi.", item.Name));
        if (ok && _open is { } o && DeviceFiles.IsWithin(o.Item.Path, item.Path)) CloseFile();
        await ShowFolder(folder, root);
    }

    private async Task<bool> Change(Func<Task> call, string done)
    {
        _busy = true;
        UpdateButtons();
        try
        {
            await call();
            if (!_closed) Show(done, InfoBarSeverity.Success);
            return true;
        }
        catch (Exception e)
        {
            if (!_closed) Fail(e);
            return false;
        }
        finally
        {
            _busy = false;
            if (!_closed) UpdateButtons();
        }
    }

    /// <summary>İndir: the selected file (or the open one) to a place on this computer.</summary>
    private async Task Download()
    {
        if (_busy) return;
        var item = Selected is { Kind: DeviceFileKind.File } s ? s : _open?.Item;
        if (item is null) return;
        try
        {
            byte[] bytes;
            if (_open is { } o && o.Item.Path == item.Path) bytes = o.Content.Bytes();
            else
            {
                if (DeviceFiles.TooLargeToOpen(item, _subject))
                {
                    Show(DeviceFiles.TooLarge(_subject), InfoBarSeverity.Warning);
                    return;
                }
                if (Signed() is not { } c) return;
                _busy = true;
                UpdateButtons();
                try { bytes = (await c.Gateway.FileReadAsync(c.Token, _subject, item.Path)).Bytes(); }
                finally
                {
                    _busy = false;
                    if (!_closed) UpdateButtons();
                }
            }
            if (_closed) return;
            var extension = Path.GetExtension(item.Name);
            var picker = new FileSavePicker
            {
                SuggestedFileName = extension.Length > 0 ? Path.GetFileNameWithoutExtension(item.Name) : item.Name,
                SuggestedStartLocation = PickerLocationId.Downloads,
            };
            picker.FileTypeChoices.Add(L.T("Dosya"), [extension.Length > 1 ? extension : ".bin"]);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var file = await picker.PickSaveFileAsync();
            if (file is null) return;
            await File.WriteAllBytesAsync(file.Path, bytes);
            Show(L.F("{0} kaydedildi.", file.Path), InfoBarSeverity.Success);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Show(L.T("Dosya kaydedilemedi: ") + e.Message, InfoBarSeverity.Error);
        }
        catch (Exception e)
        {
            if (!_closed) Fail(e);
        }
    }

    // ---- dialogs ----

    private async Task<bool> Ask(string title, string text, string primary)
    {
        if (_dialogOpen || Content?.XamlRoot is null) return false;
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = title,
            Content = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, MaxWidth = 520 },
            PrimaryButtonText = primary,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Close,
        };
        _dialogOpen = true;
        try { return await dialog.ShowAsync() == ContentDialogResult.Primary && !_closed; }
        catch (Exception) { return false; }
        finally { _dialogOpen = false; }
    }

    /// <summary>A name for a new folder or a rename; null when cancelled.</summary>
    private async Task<string?> AskName(string title, string current, string primary)
    {
        if (_dialogOpen || Content?.XamlRoot is null) return null;
        var box = new TextBox { Text = current, PlaceholderText = L.T("Ad"), MinWidth = 320 };
        var error = new TextBlock { TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed, Foreground = new SolidColorBrush(ColorHelper.FromArgb(255, 0xFF, 0x6B, 0x7A)) };
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(box);
        panel.Children.Add(error);
        var dialog = new ContentDialog
        {
            XamlRoot = Content.XamlRoot,
            Title = title,
            Content = panel,
            PrimaryButtonText = primary,
            CloseButtonText = L.T("Vazgeç"),
            DefaultButton = ContentDialogButton.Primary,
        };
        dialog.PrimaryButtonClick += (_, e) =>
        {
            if (DeviceFiles.NameError(box.Text) is { } why)
            {
                error.Text = why;
                error.Visibility = Visibility.Visible;
                e.Cancel = true;
            }
        };
        dialog.Opened += (_, _) =>
        {
            box.Focus(FocusState.Programmatic);
            // The name without its extension is selected, ready to type over.
            var dot = box.Text.LastIndexOf('.');
            box.Select(0, dot > 0 ? dot : box.Text.Length);
        };
        _dialogOpen = true;
        try { return await dialog.ShowAsync() == ContentDialogResult.Primary && !_closed ? box.Text.Trim() : null; }
        catch (Exception) { return null; }
        finally { _dialogOpen = false; }
    }
}
