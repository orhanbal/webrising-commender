using Windows.Foundation;
using Windows.Services.Store;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The Microsoft Store copy updates itself through Windows.Services.Store:
/// on a remote "Güncelle" for this computer and from the panel's update
/// button. The progress goes out like the GitHub copy's own update
/// (downloading → installing → restarting, or failed), mapped by
/// Core.StoreUpdateProgress. The Store closes the app to swap the package
/// in; Windows starts it again because the app is registered with
/// RegisterApplicationRestart (App.CrashGuard.cs, flags 0: also after an
/// update), which Windows honours once the app has run for a minute.
///
/// Also here: POST /api/devices/{id}/app-info, which tells the gateway
/// whether this is a Store copy and whether the Store has a newer version,
/// so "Güncelleme var" is right for Store copies too.
/// </summary>
public partial class App
{
    private StoreContext? _storeContext;
    private bool _storeUpdateBusy;
    private bool _storeCheckBusy;
    private readonly AppInfoSchedule _appInfoSchedule = new();

    /// <summary>The Store context, tied to the main window (else the tray flyout) so the Store's own dialogs have an owner.</summary>
    private StoreContext Store()
    {
        if (_storeContext is not null) return _storeContext;
        var context = StoreContext.GetDefault();
        try
        {
            if (OwnerWindow is { } owner)
                WinRT.Interop.InitializeWithWindow.Initialize(context, WinRT.Interop.WindowNative.GetWindowHandle(owner));
        }
        catch (Exception e) { LogNote("store window: " + e.Message); }
        return _storeContext = context;
    }

    /// <summary>
    /// Asks the Store for updates of this app (null when the Store could not
    /// be asked) and tells the gateway the answer right after.
    /// </summary>
    private async Task<IReadOnlyList<StorePackageUpdate>?> CheckStoreUpdatesAsync()
    {
        IReadOnlyList<StorePackageUpdate>? updates = null;
        try { updates = await Store().GetAppAndOptionalStorePackageUpdatesAsync(); }
        catch (Exception e) { LogNote("store check: " + e.Message); }
        _appInfoSchedule.Sent(packaged: true, ok: true, DateTime.UtcNow); // a check now counts as the 6-hourly one
        SendAppInfo(store: true, updates is null ? null : updates.Count > 0);
        return updates;
    }

    /// <summary>
    /// Downloads and installs the Store's update: silently where Windows
    /// allows it (1803+), otherwise through the Store's own dialog.
    /// <paramref name="remote"/>: started by a request from another app
    /// (its progress is reported; a local press reports only when such a request exists).
    /// </summary>
    private async void StoreUpdate(bool remote)
    {
        if (!Packaging.IsPackaged || _storeUpdateBusy) return;
        _storeUpdateBusy = true;
        BeginUpdateReport();
        try
        {
            var updates = await CheckStoreUpdatesAsync();
            if (updates is null)
            {
                ReportUpdate(UpdateProgress.Failed, message: StoreUpdateProgress.FailureText(L.T("Microsoft Store'a ulaşılamadı")));
                // From the panel: the Store page still lets the person update by hand.
                if (remote) Toast(L.T("Microsoft Store'a ulaşılamadı"));
                else Packaging.OpenStorePage();
                return;
            }
            if (updates.Count == 0)
            {
                ReportUpdate(UpdateProgress.Failed, message: L.T("Store'da henüz yeni sürüm yok"));
                Toast(L.T("Store'da henüz yeni sürüm yok"));
                return;
            }
            ReportUpdate(UpdateProgress.Downloading, 0);
            var store = Store();
            string? failure = null;
            var silent = false;
            try { silent = store.CanSilentlyDownloadStorePackageUpdates; }
            catch (Exception) { /* older Windows: the dialog below */ }
            if (silent)
            {
                try
                {
                    var result = await WithProgress(store.TrySilentDownloadAndInstallStorePackageUpdatesAsync(updates));
                    if (result.OverallState == StorePackageUpdateState.Completed) { Restarting(); return; }
                    failure = result.OverallState.ToString();
                }
                catch (Exception e) { failure = e.Message; }
                LogNote("store silent update: " + failure);
            }
            // Not allowed silently, or it failed: the Store's own dialog.
            ReportUpdate(UpdateProgress.Installing);
            try
            {
                var result = await WithProgress(store.RequestDownloadAndInstallStorePackageUpdatesAsync(updates));
                if (result.OverallState == StorePackageUpdateState.Completed) { Restarting(); return; }
                failure = result.OverallState.ToString();
            }
            catch (Exception e) { failure = e.Message; }
            ResumeRunMarker();
            ReportUpdate(UpdateProgress.Failed, message: StoreUpdateProgress.FailureText(failure));
            Toast(StoreUpdateProgress.FailureText(failure));
        }
        catch (Exception e)
        {
            ResumeRunMarker();
            LogCrash(e);
            ReportUpdate(UpdateProgress.Failed, message: StoreUpdateProgress.FailureText(e.Message));
        }
        finally { _storeUpdateBusy = false; }
    }

    /// <summary>The Store's progress as our stages, sent from the UI thread (the reports are kept in order there).</summary>
    private Task<StorePackageUpdateResult> WithProgress(IAsyncOperationWithProgress<StorePackageUpdateResult, StorePackageUpdateStatus> operation)
    {
        operation.Progress = (_, status) =>
        {
            if (StoreUpdateProgress.Map(status.PackageUpdateState.ToString(), status.PackageDownloadProgress) is not { } step) return;
            _ui.TryEnqueue(() =>
            {
                if (step.Stage == UpdateProgress.Restarting) Restarting();
                else ReportUpdate(step.Stage, step.Percent);
            });
        };
        return operation.AsTask();
    }

    /// <summary>
    /// The Store is about to close the app: say so to the other apps, and
    /// take the run marker away so the next start does not count a crash.
    /// </summary>
    private void Restarting()
    {
        ReportUpdate(UpdateProgress.Restarting);
        try { File.Delete(RunMarker); } catch (Exception) { }
    }

    /// <summary>The update did not happen after all: the app runs on, so a crash counts again.</summary>
    private static void ResumeRunMarker()
    {
        try
        {
            if (Environment.GetEnvironmentVariable("WECOMMANDER_DEBUG_LAYOUT") == "1" || File.Exists(RunMarker)) return;
            Directory.CreateDirectory(Path.GetDirectoryName(RunMarker)!);
            File.WriteAllText(RunMarker, $"build {AppUpdate.CurrentBuild()?.ToString() ?? "dev"}, started {DateTimeOffset.Now:O}");
        }
        catch (Exception) { }
    }

    // ---- POST /api/devices/{id}/app-info ----

    /// <summary>
    /// From the tick: at start once signed in and paired, then a Store copy
    /// every 6 hours (with a fresh Store check), a GitHub copy once per run.
    /// </summary>
    private void ReportAppInfoIfDue()
    {
        if (Token is null || !_appInfoSchedule.Due(OwnDeviceId(), DateTime.UtcNow)) return;
        if (!Packaging.IsPackaged)
        {
            _appInfoSchedule.Sent(packaged: false, ok: true, DateTime.UtcNow);
            SendAppInfo(store: false, storeUpdateAvailable: null);
            return;
        }
        if (_storeCheckBusy || _storeUpdateBusy) return;
        _storeCheckBusy = true;
        _ = CheckOnce();

        async Task CheckOnce()
        {
            try { await CheckStoreUpdatesAsync(); }
            catch (Exception e) { LogNote("store check: " + e.Message); }
            finally { _storeCheckBusy = false; }
        }
    }

    /// <summary>Sent in the background; a failure is only logged (and tried again in 30 minutes).</summary>
    private void SendAppInfo(bool store, bool? storeUpdateAvailable)
    {
        if (OwnDeviceId() is not { } id || Credentials() is not { } c) return;
        var (gateway, token) = c;
        _ = Task.Run(async () =>
        {
            try
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                await gateway.ReportAppInfoAsync(token, id, store, storeUpdateAvailable, timeout.Token);
            }
            catch (Exception e)
            {
                LogNote("app-info: " + e.Message);
                _ui.TryEnqueue(() => _appInfoSchedule.Sent(store, ok: false, DateTime.UtcNow));
            }
        });
    }

    /// <summary>One line in errors.log, without an error report (expected failures: offline, an older gateway).</summary>
    private static void LogNote(string line)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(ErrorLogPath)!);
            File.AppendAllText(ErrorLogPath, $"--- {DateTimeOffset.Now:O} {AppUpdate.CurrentBuild()} {line.ReplaceLineEndings(" ")}\n");
        }
        catch (Exception) { }
    }
}
