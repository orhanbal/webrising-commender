using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Alarmlar: the server's alerts (P3). Read every 30 s while the app runs and
/// is signed in, whether or not a window is open; a notification for each
/// alert that opens and each that resolves ("düzeldi"), when "Alarm
/// bildirimleri" is on, the severity reaches the person's minimum and neither
/// the workspace nor that device is muted (the settings are read every 5 min).
/// The open count is the badge of Alarmlar in the main window and the panel.
/// </summary>
public partial class App
{
    private readonly AlertPoller _alerts = new();
    private DateTime _lastAlertPoll = DateTime.MinValue;
    private DateTime _lastAlertSettings = DateTime.MinValue;
    private volatile bool _alertsBusy;
    private int _alertsGeneration;

    /// <summary>The alert settings as last read (null until the first read or when it failed).</summary>
    public AlertSettings? AlertSettings { get; private set; }

    /// <summary>Open and acknowledged alerts, for the badges.</summary>
    public int OpenAlertCount => _alerts.OpenCount;

    /// <summary>The alerts as last known: every open one and the ones resolved in the last day.</summary>
    public IReadOnlyCollection<AlertItem> KnownAlerts => _alerts.Known;

    /// <summary>The last read's problem (null when it worked).</summary>
    public string? AlertsError { get; private set; }

    /// <summary>Raised on the UI thread after each read that worked (and after an acknowledge here).</summary>
    public event Action? AlertsChanged;

    private void ResetAlerts()
    {
        _alertsGeneration++;
        _alerts.Reset();
        AlertSettings = null;
        AlertsError = null;
        _lastAlertPoll = DateTime.MinValue;
        _lastAlertSettings = DateTime.MinValue;
        AlertsChanged?.Invoke();
    }

    /// <summary>Read now (the Alarmlar page's "Yenile", or after a change).</summary>
    public void RequestAlerts(bool settings = false)
    {
        _lastAlertPoll = DateTime.MinValue;
        if (settings) _lastAlertSettings = DateTime.MinValue;
        PollAlerts();
    }

    /// <summary>From the tick: one read every 30 s while signed in. Never waits.</summary>
    private void PollAlerts()
    {
        if (_alertsBusy || Credentials() is not { } c || DateTime.UtcNow - _lastAlertPoll < AlertPoller.Every) return;
        _lastAlertPoll = DateTime.UtcNow;
        _alertsBusy = true;
        var readSettings = DateTime.UtcNow - _lastAlertSettings >= AlertPoller.SettingsEvery;
        if (readSettings) _lastAlertSettings = DateTime.UtcNow;
        var generation = _alertsGeneration;
        var path = _alerts.NextPath();
        var (gateway, token) = c;
        _ = Task.Run(async () =>
        {
            AlertSettings? settings = null;
            AlertList? list = null;
            string? error = null;
            try
            {
                if (readSettings)
                {
                    try { settings = await gateway.AlertSettingsAsync(token); }
                    catch (GatewayException) { /* the list still works; mutes are read again next time */ _lastAlertSettings = DateTime.MinValue; }
                }
                list = await gateway.AlertsAsync(token, path);
            }
            catch (GatewayException e)
            {
                error = e.Status == 404 && e.Code.Length == 0 ? L.T("Bu sunucu alarmları henüz desteklemiyor.") : e.Message;
            }
            catch (Exception e)
            {
                LogCrash(e);
                error = L.T("Alarmlar şu an okunamadı; birazdan yeniden denenecek.");
            }
            _ui.TryEnqueue(() =>
            {
                try
                {
                    if (generation != _alertsGeneration) return; // signed out meanwhile
                    if (settings is not null) AlertSettings = settings;
                    AlertsError = error;
                    if (list is not null)
                    {
                        var now = DateTimeOffset.UtcNow;
                        var notices = Alerts.Filter(_alerts.Apply(list, now), AlertSettings, now);
                        if (Settings.MonitorAlerts)
                            foreach (var notice in notices.Take(5))
                            {
                                var (title, text) = Alerts.Notification(notice);
                                ShowToast(ToastContent.Alert(title, text, notice.Item.Id));
                            }
                    }
                    AlertsChanged?.Invoke();
                    Publish();
                }
                finally { _alertsBusy = false; }
            });
        });
    }

    /// <summary>"Onayla" on an open alert. Throws the server's refusal (409 already_resolved).</summary>
    public async Task<AlertItem> AcknowledgeAlertAsync(string id)
    {
        if (Credentials() is not { } c) throw new GatewayException(GatewayErrorKind.Unauthorized, 401, "unauthorized", Texts.SignedOutByServer);
        var item = await c.Gateway.AcknowledgeAlertAsync(c.Token, id);
        _alerts.Update(item);
        AlertsChanged?.Invoke();
        Publish();
        return item;
    }

    /// <summary>The Alarmlar page of the main window (from the panel's alarm bar or the tray menu).</summary>
    public void OpenAlertsPage()
    {
        ShowServers();
        _servers?.OpenAlerts();
    }

    /// <summary>After a settings change on the Alarmlar page: the page's copy is the newest.</summary>
    public void SetAlertSettings(AlertSettings settings)
    {
        AlertSettings = settings;
        _lastAlertSettings = DateTime.UtcNow;
    }
}
