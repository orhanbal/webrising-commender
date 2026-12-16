import Foundation

/// Whether this Mac's agent is really connected to the server (not only running here).
public enum AgentLinkState: Equatable, Sendable {
    /// Not known: the agent is not running, the account was not synced lately or this Mac is not paired.
    case unknown
    /// The server sees this Mac online.
    case connected
    /// The agent runs here, but the server sees this Mac offline.
    case disconnected
}

/// Watches whether the running agent is connected to the server, from the
/// account's device list. An agent that runs but stays disconnected for a
/// few minutes (a dead connection after sleep or a network change) is
/// restarted by the app, at most once every ten minutes. The same rules as
/// the Windows app (AgentLink.cs).
public struct AgentLinkWatch: Sendable {
    /// How long the agent may stay disconnected before the app restarts it.
    public static let grace: TimeInterval = 3 * 60
    /// The least time between two restarts the app makes by itself.
    public static let cooldown: TimeInterval = 10 * 60
    /// A device list older than this says nothing about the connection now.
    public static let fresh: TimeInterval = 2 * 60

    public private(set) var state: AgentLinkState = .unknown
    private var offlineSince: Date?
    private var lastRestart: Date?

    public init() {}

    /// Looks at the latest device list (`ownOnline`: this Mac's `online` in
    /// it, nil when it is not listed); true when the app should restart the
    /// agent now (then call `restarted`).
    public mutating func observe(agentRunning: Bool, ownOnline: Bool?, lastSync: Date?, now: Date) -> Bool {
        state = Self.classify(agentRunning: agentRunning, ownOnline: ownOnline, lastSync: lastSync, now: now)
        guard state == .disconnected else { offlineSince = nil; return false }
        let since = offlineSince ?? now
        offlineSince = since
        guard now.timeIntervalSince(since) >= Self.grace else { return false }
        guard let last = lastRestart else { return true }
        return now.timeIntervalSince(last) >= Self.cooldown
    }

    /// The agent was restarted (by the app or by hand): the wait starts again.
    public mutating func restarted(now: Date) {
        lastRestart = now
        offlineSince = nil
        state = .unknown
    }

    public static func classify(agentRunning: Bool, ownOnline: Bool?, lastSync: Date?, now: Date) -> AgentLinkState {
        guard agentRunning, let online = ownOnline, let synced = lastSync, now.timeIntervalSince(synced) <= fresh else { return .unknown }
        return online ? .connected : .disconnected
    }
}
