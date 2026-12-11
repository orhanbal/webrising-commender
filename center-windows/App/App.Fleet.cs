using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// İzleme (Core/FleetMonitor.cs): the live health of the account's devices.
/// The İzleme page reads it every 5 s while it is on screen; the monitoring
/// history reads it every 60 s in the background when turned on in Settings →
/// Kayıtlar; neither reads it otherwise. Alerts (a device at 90 % for three
/// polls, or going offline) come from whichever of the two is reading.
/// Also here: a remote "Güncelle" for this computer, picked up from the
/// device list and installed with the app's own update, whose progress is
/// reported back so the other apps show its bar. And the Canlı Akış long
/// poll's own HTTP client.
/// </summary>
public partial class App
{
    private readonly FleetAlerts _fleetAlerts = new();
    private readonly NetRates _fleetRates = new();
    private readonly Dictionary<string, (double? Rx, double? Tx)> _fleetRateNow = [];
    private DateTime _lastVisibleFleetPoll = DateTime.MinValue;
    private bool _fleetBusy;

    /// <summary>The devices as last read for the İzleme page.</summary>
    public IReadOnlyList<FleetItem> Fleet { get; private set; } = [];
    /// <summary>The last read's problem (null when it worked).</summary>
    public string? FleetError { get; private set; }
    public DateTime? FleetReadAt { get; private set; }
    /// <summary>About ten minutes of CPU and memory per device, kept while the app runs.</summary>
    public FleetHistory FleetHistory { get; } = new();

    /// <summary>The network rates of a device from its last two samples (null on the first).</summary>
    public (double? Rx, double? Tx) FleetRate(string id) => _fleetRateNow.TryGetValue(id, out var r) ? r : (null, null);

    /// <summary>From the İzleme page (UI thread), every 5 s while it is visible. False when nothing was read.</summary>
    public async Task<bool> PollFleetAsync()
    {
        if (_fleetBusy || Credentials() is not { } c) return false;
        _fleetBusy = true;
        try
        {
            var reply = await c.Gateway.FleetHealthAsync(c.Token);
            _lastVisibleFleetPoll = DateTime.UtcNow;
            var now = DateTimeOffset.Now;
            Fleet = reply.Items;
            FleetReadAt = DateTime.Now;
            FleetError = null;
            foreach (var item in reply.Items)
            {
                if (!item.Online || item.Health is not { } h)
                {
                    _fleetRates.Forget(item.Id);
                    _fleetRateNow.Remove(item.Id);
                    continue;
                }
                // SSH servers have no network counters: no per-item speed is kept for them.
                if (FleetView.HasNetworkRate(item))
                    _fleetRateNow[item.Id] = _fleetRates.Update(item.Id, h.NetworkReceivedBytes, h.NetworkTransmittedBytes, FleetMonitor.SampleTime(h, now));
                else
                {
                    _fleetRates.Forget(item.Id);
                    _fleetRateNow.Remove(item.Id);
                }
                FleetHistory.Add(item.Id, h, h.ObservedAt ?? now.ToString("O"));
            }
            ObserveFleetAlerts(reply.Items);
            return true;
        }
        catch (GatewayException e)
        {
            FleetError = e.Status == 404 && e.Code.Length == 0 ? L.T("Bu sunucu İzleme'yi henüz desteklemiyor.") : e.Message;
            return false;
        }
        finally { _fleetBusy = false; }
    }

    /// <summary>One notification per new alert (at most five a round), when "İzleme uyarıları" is on.</summary>
    private void ObserveFleetAlerts(IReadOnlyList<FleetItem> items)
    {
        // Always observed, so turning alerts on later does not announce an old state.
        var alerts = _fleetAlerts.Observe(items);
        if (!Settings.MonitorAlerts) return;
        foreach (var alert in alerts.Take(5)) Toast(alert.Text);
    }

    // ---- monitoring history (Settings → Kayıtlar) ----

    private readonly NetRates _historyRates = new();
    private DateTime _lastHistoryRun = DateTime.MinValue;
    private volatile bool _historyBusy;

    public DateTime? MonitorHistoryLastWrite { get; private set; }
    public int MonitorHistoryLastCount { get; private set; }
    public string? MonitorHistoryError { get; private set; }
    /// <summary>Raised on the UI thread after a round, for the Settings status line.</summary>
    public event Action? MonitorHistoryChanged;

    /// <summary>Turned on or the folder changed: write on the next tick.</summary>
    public void RequestMonitorHistory()
    {
        _lastHistoryRun = DateTime.MinValue;
        if (!Settings.MonitorHistory) { MonitorHistoryError = null; MonitorHistoryChanged?.Invoke(); }
    }

    /// <summary>From the tick: a round every 60 s while on, signed in and a folder is set. Never waits.</summary>
    private void PollMonitorHistory()
    {
        var s = Settings;
        if (FleetMonitor.PollInterval(visible: false, history: s.MonitorHistory) is not { } every
            || _historyBusy || Token is not { } token || string.IsNullOrWhiteSpace(s.AuditLogFolder)
            || DateTime.UtcNow - _lastHistoryRun < every) return;
        _lastHistoryRun = DateTime.UtcNow;
        _historyBusy = true;
        var folder = s.AuditLogFolder;
        var days = s.AuditLogRetentionDays;
        var prune = days > 0 && (s.AuditLogPrunedAt is not { } at || DateTime.UtcNow - at >= TimeSpan.FromDays(1));
        // While the page polls every 5 s its reads drive the alerts; otherwise this one does.
        var feedAlerts = DateTime.UtcNow - _lastVisibleFleetPoll > TimeSpan.FromSeconds(30);
        var gateway = Gateway;
        _ = Task.Run(async () =>
        {
            try
            {
                var reply = await gateway.FleetHealthAsync(token);
                var now = DateTimeOffset.Now;
                var rows = MonitorHistory.Rows(reply.Items, _historyRates, now);
                string? error = null;
                var written = 0;
                foreach (var (path, line) in rows)
                {
                    // A missing folder (unplugged disk, offline share) is not recreated: this minute is a gap.
                    try { MonitorHistory.Append(folder, path, line); written++; }
                    catch (Exception e) when (e is IOException or UnauthorizedAccessException)
                    {
                        error = L.F("İzleme geçmişi yazılamadı: {0}", e.Message.TrimEnd('.'));
                        break;
                    }
                }
                var pruned = false;
                if (prune && error is null)
                {
                    AuditLog.Prune(folder, DateOnly.FromDateTime(DateTime.Now), days);
                    pruned = true;
                }
                _ui.TryEnqueue(() =>
                {
                    if (feedAlerts) ObserveFleetAlerts(reply.Items);
                    MonitorHistoryError = error;
                    if (error is null) { MonitorHistoryLastWrite = DateTime.Now; MonitorHistoryLastCount = written; }
                    if (pruned) { Settings.AuditLogPrunedAt = DateTime.UtcNow; SaveSettings(); }
                    MonitorHistoryChanged?.Invoke();
                });
            }
            catch (GatewayException e)
            {
                _ui.TryEnqueue(() => { MonitorHistoryError = e.Message; MonitorHistoryChanged?.Invoke(); });
            }
            catch (Exception e)
            {
                // Background work never pops an error at the user: logged, and shown only in Settings.
                LogCrash(e);
                _ui.TryEnqueue(() =>
                {
                    MonitorHistoryError = L.T("Kayıt şu an yazılamadı; birazdan yeniden denenecek.");
                    MonitorHistoryChanged?.Invoke();
                });
            }
            finally { _historyBusy = false; }
        });
    }

    // ---- a remote update request for this computer ----

    private string? _ownDeviceId;
    private DateTime _ownDeviceIdReadAt = DateTime.MinValue;
    private string? _releaseCheckRequestedFor;

    /// <summary>The embedded agent's device id; only that field of agent.json is read (never its keys).</summary>
    private string? OwnDeviceId()
    {
        if (!Embedded || !_embedded.Paired) return null;
        if (_ownDeviceId is null || DateTime.UtcNow - _ownDeviceIdReadAt >= TimeSpan.FromMinutes(5))
        {
            _ownDeviceIdReadAt = DateTime.UtcNow;
            try { _ownDeviceId = RemoteUpdate.DeviceIdFromConfig(File.ReadAllText(_embedded.ConfigPath)); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* read again later */ }
        }
        return _ownDeviceId;
    }

    /// <summary>
    /// After each device list read: "Güncelle" was pressed for this computer
    /// elsewhere. The admin confirmed it there, so the update starts without
    /// asking. Each request is acted on once, also across a restart.
    /// </summary>
    private void CheckRemoteUpdateRequest()
    {
        var (step, key) = RemoteUpdate.Decide(Devices, OwnDeviceId(), Settings.RemoteUpdateHandled, Packaging.IsPackaged, AppUpdateAvailable);
        switch (step)
        {
            case RemoteUpdateStep.Start when key is not null && !InstallerRunning:
                MarkRemoteUpdateHandled(key);
                Toast(L.T("Uzaktan güncelleme isteği: WECOMMANDER güncelleniyor"));
                UpdateApp();
                break;
            case RemoteUpdateStep.CheckReleases when key is not null && _releaseCheckRequestedFor != key:
                // No newer version known here yet: read the releases on the next tick (once per request).
                _releaseCheckRequestedFor = key;
                _lastReleaseCheck = DateTime.MinValue;
                break;
            case RemoteUpdateStep.StoreUpdate when key is not null && !_storeUpdateBusy:
                // The Store copy installs the Store's update itself (App.StoreUpdate.cs).
                MarkRemoteUpdateHandled(key);
                Toast(L.T("Uzaktan güncelleme isteği: WECOMMANDER güncelleniyor"));
                StoreUpdate(remote: true);
                break;
        }
    }

    private void MarkRemoteUpdateHandled(string key)
    {
        Settings.RemoteUpdateHandled = key;
        SaveSettings();
    }

    // ---- this app's own update progress (POST /api/devices/{id}/update-progress) ----

    private readonly UpdateProgressThrottle _updateReportThrottle = new();
    private Task _updateReports = Task.CompletedTask;
    private string? _updateReportDevice;

    /// <summary>
    /// At the start of an update: report its progress only when a remote
    /// request for this computer exists (the other apps show the bar).
    /// </summary>
    private void BeginUpdateReport()
    {
        var own = OwnDeviceId();
        _updateReportDevice = RemoteUpdate.ShouldReport(Devices, own) ? own : null;
        _updateReportThrottle.Reset();
    }

    /// <summary>
    /// Queues one report (throttled: a new stage always, a percent at most
    /// every 2 s). Sent in order in the background; a failure is ignored and
    /// never holds the update up.
    /// </summary>
    private void ReportUpdate(string stage, double? percent = null, string? message = null)
    {
        if (_updateReportDevice is not { } id || Credentials() is not { } c) return;
        var p = UpdateProgressThrottle.Percent(percent);
        if (!_updateReportThrottle.ShouldSend(stage, p, DateTime.UtcNow)) return;
        var text = string.IsNullOrWhiteSpace(message) ? null : ErrorText.Scrub(message.ReplaceLineEndings(" ").Trim(), 200);
        var (gateway, token) = c;
        _updateReports = _updateReports.ContinueWith(async _ =>
        {
            try
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                await gateway.ReportUpdateProgressAsync(token, id, stage, p, text, timeout.Token);
            }
            catch (Exception) { /* a lost report only leaves the bar a step behind */ }
        }, TaskScheduler.Default).Unwrap();
    }

    /// <summary>Before quitting: give the queued reports (restarting) a moment to leave.</summary>
    private async Task FlushUpdateReports(TimeSpan max) =>
        await Task.WhenAny(_updateReports, Task.Delay(max));

    // ---- Canlı Akış ----

    /// <summary>Its own client: the long poll waits up to ~25 s on the server, longer than the app's 20 s timeout.</summary>
    private static readonly HttpClient LiveHttp = new() { Timeout = LiveFormat.HttpTimeout };

    public (GatewayClient Gateway, string Token)? LiveCredentials() =>
        Token is { } t ? (new GatewayClient(LiveHttp, Settings.Server), t) : null;
}
