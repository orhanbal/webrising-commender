using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>A decision taken in this app (Onaylar' "Son kararların").</summary>
public sealed record DecisionRecord(string Place, string What, bool Approved, DateTimeOffset At);

/// <summary>
/// Where the old Management Center panel went: its pages are in the main
/// window (Ana sayfa, Onaylar, Ayarlar, the sign-in page), the tray icon
/// opens a small flyout with the pending approvals, and the main window has
/// two views (Basit / Uzman).
/// </summary>
public partial class App
{
    private TrayFlyout? _trayFlyout;
    private readonly List<DecisionRecord> _decisions = [];

    /// <summary>Decisions taken here (newest first, at most ten).</summary>
    public IReadOnlyList<DecisionRecord> RecentDecisions => _decisions;

    /// <summary>The agent on this computer stopped (not while it is being switched).</summary>
    public bool AgentDown => Agent is { Running: false, State: AgentRunState.Stopped } && !_agentBusy;

    /// <summary>The main window's view: "simple" (Basit) or "expert" (Uzman). WECOMMANDER_VIEW (CI) wins.</summary>
    public string ViewMode => ViewModes.Effective(Environment.GetEnvironmentVariable("WECOMMANDER_VIEW"), Settings.ViewMode);

    /// <summary>Basit for a new install, Uzman for one that had settings or a sign-in; decided once and saved.</summary>
    private void DecideViewMode(bool signedIn)
    {
        var mode = ViewModes.Initial(Settings.ViewMode, _settingsExisted, signedIn);
        if (mode == Settings.ViewMode) return;
        Settings.ViewMode = mode;
        SaveSettings();
    }

    /// <summary>The Basit / Uzman switch: saved, and the main window's menu is built again.</summary>
    public void SetViewMode(string mode)
    {
        if (ViewModes.Parse(mode) is not { } parsed || parsed == Settings.ViewMode) return;
        Settings.ViewMode = parsed;
        SaveSettings();
        try { _servers?.ApplyViewMode(); }
        catch (Exception e) { LogCrash(e); ReportError(e); }
        Publish();
    }

    private void RememberDecision(ApprovalRequest? item, bool approve)
    {
        if (item is null) return;
        var names = Devices.GroupBy(d => d.Id).ToDictionary(g => g.Key, g => g.First().Name);
        var place = item.PlaceName(names);
        _decisions.Insert(0, new DecisionRecord(place, ApprovalPlain.Describe(item, place).Title, approve, DateTimeOffset.UtcNow));
        if (_decisions.Count > 10) _decisions.RemoveAt(_decisions.Count - 1);
    }

    /// <summary>The main window on its Onaylar page (a click on a notification, the tray menu, the Dock).</summary>
    public void ShowApprovals()
    {
        ShowServers();
        _servers?.OpenPage("approvals");
    }

    /// <summary>
    /// A new request arrived and the owner wants to see it (or no notification can be shown):
    /// the Onaylar page when the main window is open, else the small flyout over the tray.
    /// </summary>
    private void AnnounceApprovals()
    {
        if (_servers is { } window && window.IsShown)
        {
            window.OpenPage("approvals");
            window.Activate();
            return;
        }
        ShowTrayFlyout();
    }

    /// <summary>The main window on its sign-in page.</summary>
    public void ShowSignIn()
    {
        ShowServers();
        _servers?.OpenPage(Token is null ? "signin" : ViewModes.StartPage(ViewMode));
    }

    /// <summary>The main window on Ayarlar (this computer's agent, notifications, account).</summary>
    public void ShowCenterSettings()
    {
        ShowServers();
        _servers?.OpenPage("settings");
    }

    /// <summary>The flyout over the tray (pending approvals).</summary>
    public void ShowTrayFlyout()
    {
        try
        {
            _trayFlyout ??= new TrayFlyout();
            _trayFlyout.ShowFlyout();
        }
        catch (Exception e) { LogCrash(e); }
    }

    private void ToggleTrayFlyout()
    {
        _trayFlyout ??= new TrayFlyout();
        _trayFlyout.Toggle();
    }

    private void RetireTrayFlyout()
    {
        try { _trayFlyout?.Retire(); } catch (Exception) { }
        _trayFlyout = null;
    }

    /// <summary>A window to own the Store's dialogs: the main window, else the tray flyout.</summary>
    private Microsoft.UI.Xaml.Window? OwnerWindow => (Microsoft.UI.Xaml.Window?)_servers ?? _trayFlyout;
}
