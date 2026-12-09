using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// The local AI operation log (Core/AuditLog.cs): while signed in and turned
/// on in Settings → Kayıtlar, the workspace's AI operation trail is copied into
/// the chosen folder every 60 seconds, in the background (never on the UI
/// thread). The cursor is kept per server and workspace (the feed's
/// organizationId) in settings.json, so a computer that was off catches up
/// with whatever the server still keeps and a new sign-in does not repeat it.
/// </summary>
public partial class App
{
    private DateTime _lastAuditRun = DateTime.MinValue;
    private volatile bool _auditBusy;
    // A 403 stops the log until it is turned on again or the app restarts.
    private bool _auditForbidden;

    /// <summary>When the last round finished without an error, and how many operations it wrote.</summary>
    public DateTime? AuditLogLastWrite { get; private set; }
    public int AuditLogLastCount { get; private set; }
    /// <summary>The last round's problem, shown in Settings (null when it worked).</summary>
    public string? AuditLogError { get; private set; }
    /// <summary>Raised on the UI thread after a round, for the Settings status line.</summary>
    public event Action? AuditLogChanged;

    /// <summary>Turned on or the folder changed: run on the next tick, and try again after a 403.</summary>
    public void RequestAuditLog()
    {
        _auditForbidden = false;
        _lastAuditRun = DateTime.MinValue;
        if (!Settings.AuditLog) { AuditLogError = null; AuditLogChanged?.Invoke(); }
    }

    /// <summary>From the tick: a round every 60 s while on and signed in. Never waits.</summary>
    private void PollAuditLog()
    {
        var s = Settings;
        if (!s.AuditLog || _auditForbidden || _auditBusy || Token is not { } token || Me is not { } me
            || string.IsNullOrWhiteSpace(s.AuditLogFolder) || DateTime.UtcNow - _lastAuditRun < AuditLog.PollEvery) return;
        _lastAuditRun = DateTime.UtcNow;
        _auditBusy = true;
        var folder = s.AuditLogFolder;
        var server = s.Server;
        var centerId = me.CenterId;
        // The cursor is kept per workspace (not per center), so a new sign-in does not copy the backlog again.
        var cursors = new Dictionary<string, long>(s.AuditLogCursors);
        var organization = s.AuditLogOrganizations.GetValueOrDefault(AuditLog.ServerKey(server));
        var days = s.AuditLogRetentionDays;
        var prune = days > 0 && (s.AuditLogPrunedAt is not { } at || DateTime.UtcNow - at >= TimeSpan.FromDays(1));
        var gateway = Gateway;
        _ = Task.Run(async () =>
        {
            try
            {
                var today = DateOnly.FromDateTime(DateTime.Now);
                var result = await AuditLogEngine.RunOnceAsync(
                    after => gateway.AuditFeedAsync(token, after),
                    organization,
                    org => AuditLog.LoadCursor(cursors, server, centerId, org),
                    (org, next) => _ui.TryEnqueue(() =>
                    {
                        Settings.AuditLogCursors[AuditLog.KeyFor(server, centerId, org)] = next;
                        // Taken over by the workspace's own cursor (migration): the center's is no longer needed.
                        if (org is not null) Settings.AuditLogCursors.Remove(AuditLog.CenterCursorKey(server, centerId));
                        SaveSettings();
                    }),
                    org => _ui.TryEnqueue(() => { Settings.AuditLogOrganizations[AuditLog.ServerKey(server)] = org; SaveSettings(); }),
                    (path, text) => AuditLog.AppendToFolder(folder, path, text),
                    TimeZoneInfo.Local,
                    today);
                var pruned = false;
                if (prune && result.Error is null)
                {
                    AuditLog.Prune(folder, today, days);
                    pruned = true;
                }
                _ui.TryEnqueue(() =>
                {
                    if (result.Forbidden) _auditForbidden = true;
                    AuditLogError = result.Error;
                    if (result.Error is null) { AuditLogLastWrite = DateTime.Now; AuditLogLastCount = result.Written; }
                    if (pruned) { Settings.AuditLogPrunedAt = DateTime.UtcNow; SaveSettings(); }
                    AuditLogChanged?.Invoke();
                });
            }
            catch (Exception e)
            {
                // Background work never pops an error at the user: logged, and shown only in Settings.
                LogCrash(e);
                _ui.TryEnqueue(() =>
                {
                    AuditLogError = L.T("Kayıt şu an yazılamadı; birazdan yeniden denenecek.");
                    AuditLogChanged?.Invoke();
                });
            }
            finally { _auditBusy = false; }
        });
    }
}
