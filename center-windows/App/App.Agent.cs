using System.Diagnostics;
using System.Runtime.InteropServices;
using System.IO.Compression;
using System.Security.Cryptography;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The agent inside the app: paired with the signed-in account, run as a
/// hidden child process and kept running by a watchdog. Updating the app
/// updates the agent too. Builds without webrising-commender.exe next to them
/// fall back to the separately installed agent (AgentControl).
/// </summary>
public partial class App
{
    private readonly EmbeddedAgent _embedded = EmbeddedAgent.ForThisApp();
    private bool _pairing;
    private DateTime _lastPairAttempt = DateTime.MinValue;
    private bool _cleanupDone;
    /// <summary>Set once the old install is out of the way; the watchdog waits for it.</summary>
    private bool _embeddedReady;
    private Core.AppUpdate.Release? _latestApp;
    private int? _announcedApp;
    /// <summary>The "WECOMMANDER güncelleniyor" window while an update runs.</summary>
    private UpdateWindow? _updateWindow;
    private static readonly TimeSpan UpdateCheckInterval = TimeSpan.FromMinutes(15);
    private DateTime _lastSoonCheck = DateTime.MinValue;

    /// <summary>A window was opened: look for a new version now (at most every 3 minutes), so the panel never says "güncel" from an old check.</summary>
    public void CheckForUpdateSoon()
    {
        if (Packaging.IsPackaged || DateTime.UtcNow - _lastSoonCheck < TimeSpan.FromMinutes(3)) return;
        _lastSoonCheck = DateTime.UtcNow;
        _lastReleaseCheck = DateTime.MinValue; // the next tick (within 2 s) reads the releases
    }

    /// <summary>A newer app version is published and can be installed from here (not the Store copy).</summary>
    public bool ShowUpdateOffer => Embedded && !Packaging.IsPackaged && AppUpdateAvailable;

    /// <summary>This app carries the agent and runs it itself.</summary>
    public bool Embedded => _embedded.Available;
    /// <summary>This app's build (the N of its version 1.0.N), or null in a developer build.</summary>
    public int? AppBuild { get; } = Core.AppUpdate.CurrentBuild();
    public bool AppUpdateAvailable => Core.AppUpdate.IsNewer(_latestApp, AppBuild);
    public int? LatestAppBuild => _latestApp?.Build;
    /// <summary>How far the app update is (0–100) while it runs; null when nothing is measured yet.</summary>
    public double? UpdatePercent { get; private set; }
    /// <summary>When the releases were last read successfully (local time), for "güncel (21:45)".</summary>
    public DateTime? LastReleaseRead { get; private set; }

    /// <summary>Written by the update helper when the new version could not be put in place.</summary>
    private static string UpdateFailFile => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WECOMMANDER", "update-failed.txt");

    /// <summary>Started again after a silent (remote or required) update: no notifications.</summary>
    private static bool SilentUpdate => Environment.GetCommandLineArgs().Contains("--silent-update");

    /// <summary>After an update: say whether it worked (the helper leaves a note when it did not).</summary>
    private void ReportUpdateResult()
    {
        if (!Environment.GetCommandLineArgs().Contains("--updated")) return;
        try
        {
            if (File.Exists(UpdateFailFile))
            {
                var why = File.ReadAllText(UpdateFailFile).Trim();
                File.Delete(UpdateFailFile);
                Error = L.T("Güncelleme tamamlanamadı: ") + (why.Length > 0 ? why : L.T("dosyalar değiştirilemedi")) + L.T(". Paneldeki indirme dosyasıyla yeniden kurabilirsin.");
                if (!SilentUpdate) Toast(L.T("Güncelleme tamamlanamadı; ayrıntı panelde."));
            }
            else if (AppBuild is { } b && !SilentUpdate) Toast(L.F("WECOMMANDER {0} sürümüne güncellendi.", AppVersion.Of(b)));
        }
        catch (Exception) { }
    }

    /// <summary>At launch: end what an earlier copy left, remove the old install once, start.</summary>
    private async void StartEmbeddedAgent()
    {
        ReportUpdateResult();
        if (!Embedded) return;
        KillStrayEmbeddedAgents();
        await CleanupLegacyAgentAsync();
        _embeddedReady = true;
        if (_embedded.Paired && Settings.AgentKeepRunning) _embedded.Tick(true, DateTimeOffset.UtcNow);
        await EnsurePairedAsync();
        await CheckAgentAsync();
    }

    /// <summary>An agent from this folder that a crashed copy of the app left running.</summary>
    private void KillStrayEmbeddedAgents()
    {
        foreach (var p in Process.GetProcessesByName(ProcessRunner.AgentProcessName))
        {
            try
            {
                if (string.Equals(p.MainModule?.FileName, _embedded.AgentExe, StringComparison.OrdinalIgnoreCase))
                    p.Kill(entireProcessTree: true);
            }
            catch (Exception) { }
            finally { p.Dispose(); }
        }
    }

    /// <summary>
    /// Removes the scheduled task, service and Program Files setup of earlier
    /// versions (the pairing is kept). Windows asks for approval once, only
    /// when the old install cannot be removed without it.
    /// </summary>
    private async Task CleanupLegacyAgentAsync()
    {
        if (_cleanupDone) return;
        var cleanup = new LegacyAgentCleanup(new ProcessRunner(),
            System.Security.Principal.WindowsIdentity.GetCurrent().User?.Value ?? "");
        try
        {
            var found = await cleanup.FindAsync();
            if (!found.Task && !found.Service && !found.Setup) { _cleanupDone = true; return; }
            var prompt = !Settings.LegacyCleanupPrompted;
            if (prompt && cleanup.ElevatedCommand(found.Task, found.Service, found.Setup) is not null && (found.Service || found.Setup))
                Toast(L.T("Eski ajan kurulumu kaldırılıyor; artık ajan bu uygulamanın içinde çalışıyor. Windows bir kez onay isteyebilir."));
            _cleanupDone = await cleanup.RunAsync(allowPrompt: prompt);
            if (prompt) { Settings.LegacyCleanupPrompted = true; SaveSettings(); }
        }
        catch (Exception) { /* tried again at the next start */ }
    }

    /// <summary>Signed in and not paired yet: pair this computer with a one-time code, then start.</summary>
    private async Task EnsurePairedAsync()
    {
        if (!Embedded || _embedded.Paired || _pairing || Token is not { } token) return;
        _pairing = true;
        _lastPairAttempt = DateTime.UtcNow;
        Publish();
        try
        {
            var code = await Gateway.PairingCodeAsync(token);
            if (await _embedded.PairAsync(Settings.Server, code))
            {
                Settings.AgentKeepRunning = true;
                SaveSettings();
                _embedded.ResetWatchdog();
                _embedded.Tick(true, DateTimeOffset.UtcNow);
                Toast(L.T("Bu bilgisayar hesabına bağlandı. Ajan arka planda çalışıyor."));
                RequestSync();
            }
            else Error = _embedded.LastError;
        }
        catch (GatewayException e) { Error = L.T("Bu bilgisayar hesaba bağlanamadı: ") + e.Message; }
        finally
        {
            _pairing = false;
            Agent = _embedded.Status(Settings.AgentKeepRunning);
            Publish();
        }
    }

    public bool Pairing => _pairing;

    /// <summary>This computer's agent is in the app and paired: its folders can be managed here.</summary>
    public bool CanManageFolders => Embedded && _embedded.Paired;
    public Task<IReadOnlyList<AllowedFolder>?> AllowedFoldersAsync() => _embedded.AllowedFoldersAsync();
    public Task<IReadOnlyList<AllowedFolder>?> CheckAllowedFoldersAsync(IReadOnlyList<string> paths) => _embedded.CheckAllowedFoldersAsync(paths);
    public string? FoldersError => _embedded.LastError;

    /// <summary>Saves the list through the agent and restarts it, so the AI sees the new folders at once.</summary>
    public async Task<IReadOnlyList<AllowedFolder>?> SetAllowedFoldersAsync(IReadOnlyList<string> paths)
    {
        var folders = await _embedded.SetAllowedFoldersAsync(paths);
        if (folders is not null) Toast(L.T("Klasörler kaydedildi. Yapay zekâ artık yalnız bu klasörleri kullanabilir."));
        Agent = _embedded.Status(Settings.AgentKeepRunning);
        Publish();
        return folders;
    }

    private async Task CheckEmbeddedAsync()
    {
        if (!_embeddedReady) return;
        var changed = false;
        switch (_embedded.Tick(Settings.AgentKeepRunning, DateTimeOffset.UtcNow))
        {
            case WatchdogAction.Start when _embedded.Running && Agent is { State: AgentRunState.Stopped }:
                Toast(Texts.AgentRestartedText);
                changed = true;
                break;
            case WatchdogAction.GiveUp:
                Toast(Texts.AgentGaveUpText + (_embedded.LastError is { } why ? " (" + why + ")" : ""));
                break;
        }
        var status = _embedded.Status(Settings.AgentKeepRunning);
        if (status != Agent) { Agent = status; changed = true; }
        // Running but not connected for a few minutes (a dead connection after
        // sleep or a network change): restarted once, then at most every ten minutes.
        var linkBefore = _linkWatch.State;
        if (_linkWatch.Observe(_embedded.Running, OwnDeviceId(), Devices, LastSync is { } synced ? new DateTimeOffset(synced, TimeSpan.Zero) : null, DateTimeOffset.UtcNow))
        {
            RestartEmbedded();
            Toast(L.T("Ajan sunucuya bağlanamıyordu; yeniden başlatıldı."));
            status = _embedded.Status(Settings.AgentKeepRunning);
            Agent = status;
        }
        if (_linkWatch.State != linkBefore) changed = true;
        if (AgentVersion is null || DateTime.UtcNow - _lastVersionCheck >= TimeSpan.FromHours(1))
        {
            _lastVersionCheck = DateTime.UtcNow;
            var version = await new AgentControl(new ProcessRunner(), "", _embedded.AgentExe).InstalledVersionAsync();
            if (version != AgentVersion) { AgentVersion = version; changed = true; }
        }
        if (!_embedded.Paired && Token is not null && DateTime.UtcNow - _lastPairAttempt >= TimeSpan.FromMinutes(5))
            await EnsurePairedAsync();
        // Every 15 minutes (and right away when a window opens, see CheckForUpdateSoon):
        // hourly left a published version unseen for most of an hour.
        if (!Packaging.IsPackaged && DateTime.UtcNow - _lastReleaseCheck >= UpdateCheckInterval)
        {
            _lastReleaseCheck = DateTime.UtcNow;
            try
            {
                var latest = Core.AppUpdate.Latest(await ReleasesJsonAsync());
                if (latest?.Build != _latestApp?.Build) { _latestApp = latest; changed = true; }
                LastReleaseRead = DateTime.Now; changed = true;
            }
            catch (Exception) { _lastReleaseCheck = DateTime.UtcNow - UpdateCheckInterval + TimeSpan.FromMinutes(5); /* retry in five minutes */ }
            if (AppUpdateAvailable && _announcedApp != _latestApp!.Build)
            {
                _announcedApp = _latestApp.Build;
                Toast(L.F("WECOMMANDER için yeni sürüm var ({0}). Uygulamada \"Güncelle\"ye bas; bir dakikadan kısa sürer.", AppVersion.Of(_latestApp.Build)));
            }
        }
        CheckAutoUpdate();
        if (changed) Publish();
    }

    /// <summary>
    /// "Otomatik güncelle" (Core.AutoUpdate): a newer app, with its agent, is
    /// installed by itself once nobody has used the computer for a while and
    /// no terminal is open. The build is remembered first, so a failing
    /// update is not started again for six hours.
    /// </summary>
    private void CheckAutoUpdate()
    {
        if (_latestApp is not { } latest) return;
        var own = OwnDeviceId();
        var required = own is not null && Devices.Any(d =>
            string.Equals(d.Id, own, StringComparison.OrdinalIgnoreCase) && d.UpdateRequired == true);
        if (!AutoUpdate.ShouldStart(Settings.AutoUpdate, Embedded && !Packaging.IsPackaged, InstallerRunning,
                AppBuild, latest.Build, IdleTime(), OpenTerminalCount(),
                Settings.AutoUpdateTriedBuild, Settings.AutoUpdateTriedAt, DateTime.UtcNow, required)) return;
        Settings.AutoUpdateTriedBuild = latest.Build;
        Settings.AutoUpdateTriedAt = DateTime.UtcNow;
        SaveSettings();
        if (required) UpdateApp(silent: true);
        else
        {
            Toast(L.F("Otomatik güncelleme: WECOMMANDER {0} sürümüne güncelleniyor.", AppVersion.Of(latest.Build)));
            UpdateApp();
        }
    }

    private int OpenTerminalCount() => (_servers?.OpenTerminalCount ?? 0) + DeviceTerminalWindow.OpenCount;

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo { public uint Size; public uint Time; }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LastInputInfo info);

    /// <summary>How long since the last keyboard or mouse input (zero when it cannot be read).</summary>
    private static TimeSpan IdleTime()
    {
        var info = new LastInputInfo { Size = (uint)Marshal.SizeOf<LastInputInfo>() };
        return GetLastInputInfo(ref info) ? TimeSpan.FromMilliseconds(unchecked((uint)Environment.TickCount - info.Time)) : TimeSpan.Zero;
    }

    private static async Task<string> ReleasesJsonAsync()
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, AgentUpdate.ReleasesUrl);
        request.Headers.UserAgent.ParseAdd("WECOMMANDER-Center");
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        using var response = await Http.SendAsync(request);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsStringAsync();
    }

    private readonly AgentLinkWatch _linkWatch = new();

    /// <summary>Whether the server sees this computer's agent connected (not only running).</summary>
    public AgentLinkState AgentLink => _linkWatch.State;

    /// <summary>"Ajanı yeniden başlat" / "Başlat" (Ayarlar, the tray menu): stops and starts the agent at once.</summary>
    public async Task RestartAgentAsync()
    {
        if (!Embedded)
        {
            // The agent of an earlier install: off and on again through its own control.
            if (Agent?.Running == true) await SetAgentEnabledAsync(false);
            await SetAgentEnabledAsync(true);
            return;
        }
        Settings.AgentKeepRunning = true;
        SaveSettings();
        if (!_embedded.Paired) { _ = EnsurePairedAsync(); return; }
        RestartEmbedded();
        Error = _embedded.Running ? null : _embedded.LastError;
        Agent = _embedded.Status(true);
        _lastAgentCheck = DateTime.UtcNow;
        RequestSync();
        Publish();
    }

    private void RestartEmbedded()
    {
        _embedded.Stop();
        _embedded.ResetWatchdog();
        _embedded.Start();
        _linkWatch.Restarted(DateTimeOffset.UtcNow);
    }

    private void SetEmbeddedEnabled(bool on)
    {
        Settings.AgentKeepRunning = on;
        SaveSettings();
        _embedded.ResetWatchdog();
        if (on)
        {
            if (!_embedded.Paired) { _ = EnsurePairedAsync(); return; }
            if (!_embedded.Start()) Error = _embedded.LastError;
            else Error = null;
        }
        else _embedded.Stop();
        Agent = _embedded.Status(on);
        _lastAgentCheck = DateTime.UtcNow;
        Publish();
    }

    /// <summary>
    /// Downloads the newest app (with its agent), checks it against
    /// SHA256SUMS.txt, unpacks it next to this copy and lets a hidden helper
    /// swap it in after the app quits; the app then starts again by itself.
    /// </summary>
    /// <param name="silent">
    /// Requested from another app or required by the platform admin: no
    /// progress window and no notifications; the app comes back as it was
    /// (in the tray, or with its window if that was open).
    /// </param>
    private async void UpdateApp(bool silent = false)
    {
        if (InstallerRunning) return;
        _installerLog.Clear();
        InstallerSucceeded = null;
        InstallerRunning = true;
        UpdatePercent = null;
        // A remote request for this computer: the other apps follow this update's progress.
        BeginUpdateReport();
        AddInstallerLine(L.T("Yeni sürüm aranıyor…"));
        Publish();
        var temp = Path.Combine(Path.GetTempPath(), "wecommander-update-" + Guid.NewGuid().ToString("N"));
        try
        {
            var latest = Core.AppUpdate.Latest(await ReleasesJsonAsync())
                ?? throw new InvalidOperationException(L.T("Yayımlanmış bir sürüm bulunamadı."));
            _latestApp = latest;
            LastReleaseRead = DateTime.Now;
            if (AppBuild is { } current && latest.Build <= current)
            {
                AddInstallerLine(L.F("Uygulama güncel ({0}).", AppVersion.Of(current)));
                ReportUpdate(UpdateProgress.Failed, message: L.F("Uygulama güncel ({0}).", AppVersion.Of(current)));
                InstallerSucceeded = true;
                return;
            }
            Directory.CreateDirectory(temp);
            _updateWindow?.CloseNow();
            _updateWindow = null;
            if (!silent)
            {
                _updateWindow = new UpdateWindow(latest.Build);
                _updateWindow.ShowCentered();
            }
            // Download 0–85 %, check 85–90 %, unpack 90–98 %; the swap window carries on from there.
            UpdatePercent = 0;
            AddInstallerLine($"{AppVersion.Of(latest.Build)} indiriliyor…");
            ReportUpdate(UpdateProgress.Downloading, 0);
            Publish();
            var zip = Path.Combine(temp, Core.AppUpdate.ZipAsset);
            using (var download = await Http.GetAsync(latest.ZipUrl, HttpCompletionOption.ResponseHeadersRead))
            {
                download.EnsureSuccessStatusCode();
                var total = download.Content.Headers.ContentLength;
                await using var file = File.Create(zip);
                await using var body = await download.Content.ReadAsStreamAsync();
                var buffer = new byte[81920];
                long done = 0;
                var shown = -1;
                int read;
                while ((read = await body.ReadAsync(buffer)) > 0)
                {
                    await file.WriteAsync(buffer.AsMemory(0, read));
                    done += read;
                    // Shown once per percent, or per megabyte when the size is not known.
                    var percent = total is > 0 ? (int)(done * 100 / total.Value) : -1;
                    var mark = percent >= 0 ? percent : (int)(done / 1048576L);
                    if (mark == shown) continue;
                    shown = mark;
                    if (percent >= 0)
                    {
                        UpdatePercent = percent * 0.85;
                        ReportUpdate(UpdateProgress.Downloading, percent);
                    }
                    ReplaceInstallerLine($"{AppVersion.Of(latest.Build)} indiriliyor… "
                        + (percent >= 0 ? $"%{percent} ({Megabytes(done)} / {Megabytes(total!.Value)})" : Megabytes(done)));
                    Publish();
                }
            }
            UpdatePercent = 85;
            ReportUpdate(UpdateProgress.Downloading, 100);
            ReportUpdate(UpdateProgress.Installing, 0);
            AddInstallerLine(L.T("İndirildi. Doğrulanıyor…"));
            Publish();
            var sums = await Http.GetStringAsync(latest.SumsUrl);
            var expected = Core.AppUpdate.ExpectedHash(sums, Core.AppUpdate.ZipAsset)
                ?? throw new InvalidOperationException(L.T("Sağlama listesinde bu paket yok; güncelleme durduruldu."));
            string actual;
            await using (var read = File.OpenRead(zip)) actual = Convert.ToHexString(await SHA256.HashDataAsync(read)).ToLowerInvariant();
            if (actual != expected) throw new InvalidOperationException(L.T("İndirilen paket doğrulanamadı (SHA-256 uyuşmuyor); güncelleme durduruldu."));
            UpdatePercent = 90;
            ReportUpdate(UpdateProgress.Installing, 20);
            AddInstallerLine(L.T("SHA-256 doğrulandı. Dosyalar açılıyor…"));
            Publish();

            var appDir = AppContext.BaseDirectory.TrimEnd('\\', '/');
            var staged = appDir + ".update";
            // Off the UI thread, so the window keeps drawing (and the bar moving) while it unpacks.
            var unpacked = new Progress<double>(part =>
            {
                UpdatePercent = 90 + part * 8;
                ReportUpdate(UpdateProgress.Installing, 20 + part * 80);
                Publish();
            });
            await Task.Run(() => Unpack(zip, staged, unpacked));
            foreach (var needed in new[] { "WecommanderCenter.exe", EmbeddedAgent.ExeName, "wecommander-core.exe" })
                if (!File.Exists(Path.Combine(staged, needed)))
                    throw new InvalidOperationException(L.F("Pakette {0} yok; güncelleme durduruldu.", needed));

            var id = Guid.NewGuid().ToString("N");
            var script = Path.Combine(Path.GetTempPath(), "wecommander-swap-" + id + ".ps1");
            var ready = Path.Combine(Path.GetTempPath(), "wecommander-swap-" + id + ".ready");
            // With a BOM: Windows PowerShell reads a file without one as ANSI and garbles the Turkish text of the window.
            await File.WriteAllTextAsync(script, Core.AppUpdate.SwapScript(appDir, staged, Environment.ProcessId, UpdateFailFile, ready,
                silent: silent, reopenWindow: _servers?.IsShown == true),
                new System.Text.UTF8Encoding(true));
            var info = new ProcessStartInfo("powershell.exe")
            {
                UseShellExecute = false,
                // No console at all. Not "hidden": Windows would apply that to the
                // helper's first window too, and its progress window never appeared.
                CreateNoWindow = true,
                // Not the app folder: a process in it would block the swap.
                WorkingDirectory = Path.GetTempPath(),
            };
            foreach (var a in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script })
                info.ArgumentList.Add(a);
            Process.Start(info)?.Dispose();
            UpdatePercent = 98;
            AddInstallerLine(L.T("Uygulama yeniden başlatılıyor…"));
            ReportUpdate(UpdateProgress.Restarting);
            InstallerSucceeded = true;
            Publish();
            // Quit only once the helper's progress window is on screen, so there is never a moment with nothing to see.
            for (var i = 0; i < 80 && !File.Exists(ready); i++) await Task.Delay(100);
            try { File.Delete(ready); } catch (Exception) { }
            // "Yeniden başlatılıyor…" reaches the other apps before this one quits (at most 2 s more).
            await FlushUpdateReports(TimeSpan.FromSeconds(2));
            _updateWindow?.CloseNow();
            _updateWindow = null;
            Quit();
        }
        catch (Exception e)
        {
            InstallerSucceeded = false;
            AddInstallerLine(e.Message);
            ReportUpdate(UpdateProgress.Failed, message: e.Message);
            _updateWindow?.CloseNow();
            _updateWindow = null;
            if (!silent) Toast(L.T("Güncelleme tamamlanamadı; ayrıntı panelde."));
        }
        finally
        {
            try { Directory.Delete(temp, true); } catch (Exception) { }
            InstallerRunning = false;
            UpdatePercent = null;
            Publish();
        }
    }

    private static string Megabytes(long bytes) => (bytes / 1048576.0).ToString("0.0", L.Culture) + " MB";

    /// <summary>Unpacks the update entry by entry (reporting 0–1), refusing paths that leave the folder.</summary>
    private static void Unpack(string zip, string staged, IProgress<double> progress)
    {
        if (Directory.Exists(staged)) Directory.Delete(staged, true);
        Directory.CreateDirectory(staged);
        var root = Path.GetFullPath(staged) + Path.DirectorySeparatorChar;
        using var archive = ZipFile.OpenRead(zip);
        var entries = archive.Entries;
        var last = -1;
        for (var i = 0; i < entries.Count; i++)
        {
            var entry = entries[i];
            var target = Path.GetFullPath(Path.Combine(staged, entry.FullName));
            if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException(L.T("Pakette geçersiz bir dosya yolu var; güncelleme durduruldu."));
            if (entry.Name.Length == 0) Directory.CreateDirectory(target);
            else
            {
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                entry.ExtractToFile(target, overwrite: true);
            }
            var step = (i + 1) * 50 / entries.Count;
            if (step != last) { last = step; progress.Report((i + 1) / (double)entries.Count); }
        }
    }
}
