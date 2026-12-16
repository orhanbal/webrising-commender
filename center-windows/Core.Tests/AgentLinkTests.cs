using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AgentLinkTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 16, 20, 0, 0, TimeSpan.Zero);

    private static IReadOnlyList<Device> List(bool online) => [new Device { Id = "me", Online = online }, new Device { Id = "other", Online = true }];

    [Fact]
    public void ConnectedWhenTheServerSeesThisComputerOnline()
    {
        Assert.Equal(AgentLinkState.Connected, AgentLinkWatch.Classify(true, "me", List(true), T0, T0));
        Assert.Equal(AgentLinkState.Disconnected, AgentLinkWatch.Classify(true, "me", List(false), T0, T0));
    }

    [Fact]
    public void UnknownWithoutARunningAgentAFreshListOrThisDevice()
    {
        Assert.Equal(AgentLinkState.Unknown, AgentLinkWatch.Classify(false, "me", List(false), T0, T0));
        Assert.Equal(AgentLinkState.Unknown, AgentLinkWatch.Classify(true, null, List(false), T0, T0));
        Assert.Equal(AgentLinkState.Unknown, AgentLinkWatch.Classify(true, "me", List(false), null, T0));
        Assert.Equal(AgentLinkState.Unknown, AgentLinkWatch.Classify(true, "me", List(false), T0, T0 + TimeSpan.FromMinutes(3)));
        Assert.Equal(AgentLinkState.Unknown, AgentLinkWatch.Classify(true, "gone", List(false), T0, T0));
    }

    [Fact]
    public void RestartsOnlyAfterTheGraceAndThenWaitsTheCooldown()
    {
        var watch = new AgentLinkWatch();
        Assert.False(watch.Observe(true, "me", List(false), T0, T0));
        Assert.False(watch.Observe(true, "me", List(false), T0 + TimeSpan.FromMinutes(2), T0 + TimeSpan.FromMinutes(2)));
        var due = T0 + TimeSpan.FromMinutes(3);
        Assert.True(watch.Observe(true, "me", List(false), due, due));
        watch.Restarted(due);
        // Still disconnected after the restart: no second restart before the cooldown.
        var later = due + TimeSpan.FromMinutes(5);
        Assert.False(watch.Observe(true, "me", List(false), later, later));
        var after = due + TimeSpan.FromMinutes(10);
        Assert.True(watch.Observe(true, "me", List(false), after, after));
    }

    [Fact]
    public void AConnectionInBetweenStartsTheWaitAgain()
    {
        var watch = new AgentLinkWatch();
        Assert.False(watch.Observe(true, "me", List(false), T0, T0));
        var back = T0 + TimeSpan.FromMinutes(2);
        Assert.False(watch.Observe(true, "me", List(true), back, back));
        Assert.Equal(AgentLinkState.Connected, watch.State);
        var off = T0 + TimeSpan.FromMinutes(4);
        Assert.False(watch.Observe(true, "me", List(false), off, off));
    }

    [Fact]
    public void AStaleListNeverRestarts()
    {
        var watch = new AgentLinkWatch();
        Assert.False(watch.Observe(true, "me", List(false), T0, T0));
        Assert.False(watch.Observe(true, "me", List(false), T0, T0 + TimeSpan.FromMinutes(10)));
    }
}
