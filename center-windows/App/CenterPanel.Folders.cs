using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Storage.Pickers;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Yapay zekânın kullanabileceği klasörler" on the This computer tab: the
/// folders the agent in this app may use. Added with the Windows folder
/// picker, removed with a button; the agent checks and stores the list and
/// restarts, so the change applies at once. Nobody edits agent.json by hand.
/// </summary>
public sealed partial class CenterPanel
{
    private IReadOnlyList<AllowedFolder>? _folders;
    private bool _foldersBusy;
    private string? _foldersError;

    /// <summary>Called from RenderAgent: show the card when this app's agent is paired, read the list once.</summary>
    private void UpdateFoldersCard()
    {
        var can = Center.CanManageFolders;
        FoldersCard.Visibility = can ? Visibility.Visible : Visibility.Collapsed;
        if (!can) { _folders = null; return; }
        if (_folders is null && !_foldersBusy) _ = LoadFoldersAsync();
    }

    private async Task LoadFoldersAsync()
    {
        _foldersBusy = true;
        BuildFolders();
        var folders = await Center.AllowedFoldersAsync();
        _foldersBusy = false;
        _foldersError = folders is null ? Center.FoldersError : null;
        _folders = folders ?? [];
        BuildFolders();
    }

    private void BuildFolders()
    {
        var host = FoldersHost;
        host.Children.Clear();
        host.Children.Add(new TextBlock { Text = L.T("Yapay zekânın kullanabileceği klasörler"), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
        host.Children.Add(Caption(L.T("Yapay zekâ bu bilgisayarda yalnız bu klasörlerdeki dosyaları okuyup değiştirebilir ve komutları bu klasörlerde çalıştırır. Değiştirince ajan yeniden başlar.")));
        if (_foldersError is { } error)
            host.Children.Add(new InfoBar { Message = error, Severity = InfoBarSeverity.Error, IsOpen = true, IsClosable = false });
        if (_folders is null)
        {
            host.Children.Add(new ProgressRing { IsActive = true, Width = 18, Height = 18, HorizontalAlignment = HorizontalAlignment.Left });
            return;
        }
        foreach (var folder in _folders)
        {
            var row = new Grid { ColumnSpacing = 8 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var text = new StackPanel { Spacing = 2 };
            text.Children.Add(new TextBlock { Text = folder.Path, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true });
            var note = !folder.Exists ? L.T("Bu klasör artık yok; kaldırmazsan ajan başlayamaz.") : AllowedFolder.WarningText(folder.Warnings);
            if (note is not null)
                text.Children.Add(new TextBlock { Text = note, TextWrapping = TextWrapping.Wrap, Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"], Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["SystemFillColorCautionBrush"] });
            row.Children.Add(text);
            var remove = new Button { Content = L.T("Kaldır"), VerticalAlignment = VerticalAlignment.Top, IsEnabled = !_foldersBusy && _folders.Count > 1 };
            ToolTipService.SetToolTip(remove, _folders.Count > 1 ? L.T("Yapay zekâ bu klasöre artık erişemez.") : L.T("En az bir klasör kalmalı."));
            var path = folder.Path;
            remove.Click += async (_, _) => await RemoveFolderAsync(path);
            Grid.SetColumn(remove, 1);
            row.Children.Add(remove);
            host.Children.Add(row);
        }
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        var add = new Button { Content = L.T("Klasör ekle…"), IsEnabled = !_foldersBusy };
        add.Click += async (_, _) => await AddFolderAsync();
        buttons.Children.Add(add);
        var drives = WholeComputer();
        if (drives.Any(d => !_folders.Any(f => string.Equals(f.Path, d, StringComparison.OrdinalIgnoreCase))))
        {
            var all = new Button { Content = L.T("Tüm bilgisayara izin ver"), IsEnabled = !_foldersBusy };
            all.Click += async (_, _) => await AllowWholeComputerAsync(drives);
            buttons.Children.Add(all);
        }
        host.Children.Add(buttons);
    }

    /// <summary>Every local disk that is ready (C:\, D:\ …): "the whole computer".</summary>
    private static List<string> WholeComputer()
    {
        try
        {
            return System.IO.DriveInfo.GetDrives()
                .Where(d => d.DriveType == System.IO.DriveType.Fixed && d.IsReady)
                .Select(d => d.RootDirectory.FullName)
                .ToList();
        }
        catch (Exception) { return []; }
    }

    private async Task AllowWholeComputerAsync(IReadOnlyList<string> drives)
    {
        if (_folders is null || drives.Count == 0) return;
        if (!await ConfirmAsync(L.T("Tüm bilgisayara izin verilsin mi?"),
                string.Join("  ", drives) + "\n\n" + L.T("Yapay zekâ bu disklerdeki tüm dosyaları okuyup değiştirebilir. WECOMMANDER'ın kendi ayarları ve anahtarları yine kapalı kalır; silme ve komut çalıştırma gibi işlemler yine onayına düşer."),
                L.T("Tüm bilgisayara izin ver")))
            return;
        _foldersBusy = true;
        BuildFolders();
        try
        {
            var list = _folders.Select(f => f.Path)
                .Concat(drives.Where(d => !_folders.Any(f => string.Equals(f.Path, d, StringComparison.OrdinalIgnoreCase))))
                .ToList();
            await SaveFoldersAsync(list);
        }
        finally { _foldersBusy = false; BuildFolders(); }
    }

    private static TextBlock Caption(string text) => new()
    {
        Text = text,
        TextWrapping = TextWrapping.Wrap,
        Style = (Style)Application.Current.Resources["CaptionTextBlockStyle"],
        Foreground = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["TextFillColorSecondaryBrush"],
    };

    private async Task AddFolderAsync()
    {
        var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
        picker.FileTypeFilter.Add("*");
        var hwnd = Microsoft.UI.Win32Interop.GetWindowFromWindowId(Root.XamlRoot.ContentIslandEnvironment.AppWindowId);
        WinRT.Interop.InitializeWithWindow.Initialize(picker, hwnd);
        _dialogOpen = true;
        Windows.Storage.StorageFolder? picked;
        try { picked = await picker.PickSingleFolderAsync(); }
        finally { _dialogOpen = false; }
        if (picked is null || _folders is null) return;
        var list = _folders.Select(f => f.Path).Append(picked.Path).ToList();
        _foldersBusy = true;
        BuildFolders();
        try
        {
            // The agent says what the new folder means before anything is saved.
            var check = await Center.CheckAllowedFoldersAsync(list);
            if (check is null) { _foldersError = Center.FoldersError; return; }
            var added = check.FirstOrDefault(f => !_folders.Any(o => string.Equals(o.Path, f.Path, StringComparison.OrdinalIgnoreCase)));
            if (added is null) { _foldersError = L.T("Bu klasör zaten listede."); return; }
            if (AllowedFolder.WarningText(added.Warnings) is { } warning
                && !await ConfirmAsync(L.T("Bu klasöre izin verilsin mi?"), added.Path + "\n\n" + warning + L.T(" Silme ve komut çalıştırma gibi işlemler yine onayına düşer."), L.T("İzin ver")))
                return;
            await SaveFoldersAsync(check.Select(f => f.Path).ToList());
        }
        finally { _foldersBusy = false; BuildFolders(); }
    }

    private async Task RemoveFolderAsync(string path)
    {
        if (_folders is null || _folders.Count <= 1) return;
        if (!await ConfirmAsync(L.T("Klasör kaldırılsın mı?"), path + "\n\n" + L.T("Yapay zekâ bu klasöre artık erişemez. Klasörün kendisi ve içindekiler silinmez."), L.T("Kaldır")))
            return;
        _foldersBusy = true;
        BuildFolders();
        try { await SaveFoldersAsync(_folders.Where(f => f.Path != path).Select(f => f.Path).ToList()); }
        finally { _foldersBusy = false; BuildFolders(); }
    }

    private async Task SaveFoldersAsync(IReadOnlyList<string> paths)
    {
        var saved = await Center.SetAllowedFoldersAsync(paths);
        _foldersError = saved is null ? Center.FoldersError : null;
        if (saved is not null) _folders = saved;
    }
}
