namespace Wecommander.Center.Core;

/// <summary>Whether this computer's agent is really connected to the server (not only running here).</summary>
public enum AgentLinkState
{
    /// <summary>Not known: the agent is not running, the account was not synced lately or this computer is not paired.</summary>
    Unknown,
    /// <summary>The server sees this computer online.</summary>
    Connected,
    /// <summary>The agent runs here, but the server sees this computer offline.</summary>
    Disconnected,
}

/// <summary>
/// Watches whether the running agent is connected to the server, from the
/// account's device list. An agent that runs but stays disconnected for a few
/// minutes (a dead connection after sleep or a network change) is restarted
/// by the app, at most once every ten minutes.
/// </summary>
public sealed class AgentLinkWatch
{
    /// <summary>How long the agent may stay disconnected before the app restarts it.</summary>
    public static readonly TimeSpan Grace = TimeSpan.FromMinutes(3);
    /// <summary>The least time between two restarts the app makes by itself.</summary>
    public static readonly TimeSpan Cooldown = TimeSpan.FromMinutes(10);
    /// <summary>A device list older than this says nothing about the connection now.</summary>
    public static readonly TimeSpan Fresh = TimeSpan.FromMinutes(2);

    private DateTimeOffset? _offlineSince;
    private DateTimeOffset? _lastRestart;

    public AgentLinkState State { get; private set; } = AgentLinkState.Unknown;

    /// <summary>
    /// Looks at the latest device list; true when the app should restart the
    /// agent now (then call <see cref="Restarted"/>).
    /// </summary>
    public bool Observe(bool agentRunning, string? ownDeviceId, IReadOnlyList<Device> devices, DateTimeOffset? lastSync, DateTimeOffset now)
    {
        State = Classify(agentRunning, ownDeviceId, devices, lastSync, now);
        if (State != AgentLinkState.Disconnected)
        {
            _offlineSince = null;
            return false;
        }
        _offlineSince ??= now;
        if (now - _offlineSince < Grace) return false;
        return _lastRestart is not { } last || now - last >= Cooldown;
    }

    /// <summary>The agent was restarted (by the app or by hand): the wait starts again.</summary>
    public void Restarted(DateTimeOffset now)
    {
        _lastRestart = now;
        _offlineSince = null;
        State = AgentLinkState.Unknown;
    }

    public static AgentLinkState Classify(bool agentRunning, string? ownDeviceId, IReadOnlyList<Device> devices, DateTimeOffset? lastSync, DateTimeOffset now)
    {
        if (!agentRunning || string.IsNullOrEmpty(ownDeviceId) || lastSync is not { } synced || now - synced > Fresh)
            return AgentLinkState.Unknown;
        var own = devices.FirstOrDefault(d => d.Id == ownDeviceId);
        if (own is null) return AgentLinkState.Unknown;
        return own.Online ? AgentLinkState.Connected : AgentLinkState.Disconnected;
    }
}
