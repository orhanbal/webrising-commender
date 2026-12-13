using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Öneriler (P6b, INF-23): the count of AI remediation proposals that wait for a
/// decision (on the approvals entry), read every 30 s while signed in. The
/// desktop app has no push: the same read gives a notification for each new
/// proposal and each run that ended (Core/Remediations.cs RemediationWatcher);
/// a click opens the proposal in the Öneriler window.
/// </summary>
public partial class App
{
    private readonly RemediationWatcher _remediationWatcher = new();
    private DateTime _lastRemediationsPoll = DateTime.MinValue;
    private volatile bool _remediationsBusy;
    private int _remediationsGeneration;

    /// <summary>PROPOSED, not expired, of the organization (0 on a server without the routes).</summary>
    public int RemediationsPending { get; private set; }

    private void ResetRemediations()
    {
        _remediationsGeneration++;
        RemediationsPending = 0;
        _remediationWatcher.Reset();
        _lastRemediationsPoll = DateTime.MinValue;
    }

    /// <summary>After the Öneriler window read a newer list, or a decision there.</summary>
    public void SetRemediationsPending(int count)
    {
        if (count == RemediationsPending) return;
        RemediationsPending = count;
        Publish();
    }

    /// <summary>Read again at the next tick (after a decision).</summary>
    public void RequestRemediations() => _lastRemediationsPoll = DateTime.MinValue;

    /// <summary>From the tick: one read every 30 s while signed in. Never waits.</summary>
    private void PollRemediations()
    {
        if (_remediationsBusy || Credentials() is not { } c || DateTime.UtcNow - _lastRemediationsPoll < Remediations.BadgeEvery) return;
        _lastRemediationsPoll = DateTime.UtcNow;
        _remediationsBusy = true;
        var generation = _remediationsGeneration;
        var (gateway, token) = c;
        _ = Task.Run(async () =>
        {
            RemediationPage? page = null;
            var unsupported = false;
            try { page = await gateway.RemediationsAsync(token); }
            catch (GatewayException e) when (e.Status == 404 && e.Code.Length == 0) { unsupported = true; }
            catch (GatewayException) { /* read again next time */ }
            catch (Exception e) { LogCrash(e); }
            _ui.TryEnqueue(() =>
            {
                try
                {
                    if (generation != _remediationsGeneration) return; // signed out meanwhile
                    if (unsupported) { SetRemediationsPending(0); return; }
                    if (page is null) return;
                    var notices = _remediationWatcher.Apply(page.Items, DateTimeOffset.UtcNow);
                    if (Settings.Notifications)
                        foreach (var notice in notices.Take(5))
                        {
                            var (title, text) = Remediations.Notification(notice);
                            ShowToast(ToastContent.Remediation(title, text, notice.Item.Id));
                        }
                    SetRemediationsPending(page.PendingCount);
                }
                catch (Exception e) { LogCrash(e); }
                finally { _remediationsBusy = false; }
            });
        });
    }
}
