using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Wecommander.Center.Core;
using Windows.Storage.Pickers;

namespace Wecommander.Center;

/// <summary>
/// Settings → "Kayıtlar": the local AI operation log (App.AuditLog.cs). Turned
/// on per computer; the files go to a folder the person chooses here and are
/// never sent to the WECOMMANDER server.
/// </summary>
public sealed partial class ServersWindow
{
    private IEnumerable<UIElement> AuditLogSettings()
    {
        var settings = App.Current.Settings;
        var title = new TextBlock { Text = L.T("Kayıtlar"), Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"], Margin = new Thickness(0, 8, 0, 0) };
        var toggle = new ToggleSwitch { Header = L.T("Yapay zekâ işlemlerini bu bilgisayara kaydet"), IsOn = settings.AuditLog, OnContent = L.T("Açık"), OffContent = L.T("Kapalı") };
        var help = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Yapay zekânın cihazlarında yaptığı her işlem, kim onayladı ve sonucu, seçtiğin klasöre cihaz başına ayrı dosyalara yazılır. Kayıtlar WECOMMANDER sunucusuna gönderilmez."),
        };
        var suggested = AuditLog.DefaultFolder(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments));
        var path = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        var status = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
        var useSuggested = new Button { Content = L.T("Önerileni kullan") };
        // The monitoring history (App.Fleet.cs): same folder, device folders and retention as the AI log.
        var history = new ToggleSwitch { Header = L.T("İzleme geçmişini kaydet"), IsOn = settings.MonitorHistory, OnContent = L.T("Açık"), OffContent = L.T("Kapalı") };
        var historyHelp = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            Foreground = Secondary,
            Text = L.T("Her dakika her çevrimiçi cihazın işlemci, bellek, disk ve ağ değerleri aynı klasöre, cihaz başına günlük bir CSV dosyasına (\"izleme.csv\") yazılır. Çevrimdışı cihaz için kayıt yazılmaz."),
        };
        var historyStatus = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
        void Render()
        {
            var folder = settings.AuditLogFolder;
            path.Text = string.IsNullOrWhiteSpace(folder) ? L.F("Klasör seçilmedi. Önerilen: {0}", suggested) : folder;
            useSuggested.Visibility = string.IsNullOrWhiteSpace(folder) ? Visibility.Visible : Visibility.Collapsed;
            var app = App.Current;
            status.Foreground = app.AuditLogError is null ? Secondary : new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.IndianRed);
            status.Text = !settings.AuditLog ? ""
                : app.AuditLogError is { } error ? error
                : app.AuditLogLastWrite is { } at ? L.F("Son yazma: {0} · {1} yeni işlem", at.ToString("g", L.Culture), app.AuditLogLastCount)
                : L.T("Henüz yazılmadı");
            historyStatus.Foreground = app.MonitorHistoryError is null ? Secondary : new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.IndianRed);
            historyStatus.Text = !settings.MonitorHistory ? ""
                : app.MonitorHistoryError is { } historyError ? historyError
                : app.MonitorHistoryLastWrite is { } written ? L.F("Son yazma: {0} · {1} cihaz", written.ToString("g", L.Culture), app.MonitorHistoryLastCount)
                : L.T("Henüz yazılmadı");
        }
        void UseFolder(string folder)
        {
            settings.AuditLogFolder = folder;
            App.Current.SaveSettings();
            App.Current.RequestAuditLog();
            App.Current.RequestMonitorHistory();
            Render();
        }
        async Task<bool> Pick()
        {
            var picker = new FolderPicker { SuggestedStartLocation = PickerLocationId.DocumentsLibrary };
            picker.FileTypeFilter.Add("*");
            WinRT.Interop.InitializeWithWindow.Initialize(picker, WinRT.Interop.WindowNative.GetWindowHandle(this));
            var picked = await picker.PickSingleFolderAsync();
            if (picked is null) return false;
            UseFolder(picked.Path);
            return true;
        }
        useSuggested.Click += (_, _) =>
        {
            try { Directory.CreateDirectory(suggested); UseFolder(suggested); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Show(L.T("Klasör oluşturulamadı: ") + e.Message, InfoBarSeverity.Error); }
        };
        var picking = false;
        toggle.Toggled += async (_, _) =>
        {
            if (picking) return;
            if (toggle.IsOn && string.IsNullOrWhiteSpace(settings.AuditLogFolder))
            {
                // No folder yet: choose one first; cancelling leaves the log off.
                picking = true;
                try
                {
                    if (!await Pick()) { toggle.IsOn = false; return; }
                }
                catch (Exception e) { App.LogCrash(e); toggle.IsOn = false; return; }
                finally { picking = false; }
            }
            settings.AuditLog = toggle.IsOn;
            App.Current.SaveSettings();
            App.Current.RequestAuditLog();
            Render();
        };
        history.Toggled += async (_, _) =>
        {
            if (picking) return;
            if (history.IsOn && string.IsNullOrWhiteSpace(settings.AuditLogFolder))
            {
                // No folder yet: choose one first; cancelling leaves the history off.
                picking = true;
                try
                {
                    if (!await Pick()) { history.IsOn = false; return; }
                }
                catch (Exception e) { App.LogCrash(e); history.IsOn = false; return; }
                finally { picking = false; }
            }
            settings.MonitorHistory = history.IsOn;
            App.Current.SaveSettings();
            App.Current.RequestMonitorHistory();
            Render();
        };
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        row.Children.Add(ActionButton(L.T("Klasör seç…"), IconName.Folder, async () =>
        {
            try { await Pick(); }
            catch (Exception e) { App.LogCrash(e); }
        }));
        row.Children.Add(ActionButton(L.T("Klasörü aç"), IconName.Folder, () =>
        {
            if (settings.AuditLogFolder is not { } folder || !Directory.Exists(folder)) { Show(L.T("Kayıt klasörü bulunamadı."), InfoBarSeverity.Warning); return; }
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", "\"" + folder + "\"") { UseShellExecute = true });
        }));
        row.Children.Add(useSuggested);
        var choices = AuditLog.RetentionChoices;
        var keep = new ComboBox
        {
            Header = L.T("Sakla"),
            ItemsSource = choices.Select(AuditLog.RetentionLabel).ToList(),
            SelectedIndex = Math.Max(0, Array.IndexOf(choices, settings.AuditLogRetentionDays)),
            MinWidth = 220,
        };
        keep.SelectionChanged += (_, _) =>
        {
            settings.AuditLogRetentionDays = choices[Math.Max(0, keep.SelectedIndex)];
            settings.AuditLogPrunedAt = null; // a shorter time applies on the next round
            App.Current.SaveSettings();
        };
        // The status line follows the background rounds while the page is open.
        void Changed() => Render();
        status.Loaded += (_, _) => App.Current.AuditLogChanged += Changed;
        status.Unloaded += (_, _) => App.Current.AuditLogChanged -= Changed;
        historyStatus.Loaded += (_, _) => App.Current.MonitorHistoryChanged += Changed;
        historyStatus.Unloaded += (_, _) => App.Current.MonitorHistoryChanged -= Changed;
        Render();
        return [title, toggle, help, path, row, keep, status, history, historyHelp, historyStatus];
    }
}
