using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AutoUpdateTests
{
    private static readonly DateTime Now = new(2026, 12, 14, 22, 0, 0, DateTimeKind.Utc);
    private static readonly TimeSpan Idle = TimeSpan.FromMinutes(15);

    private static bool Start(bool enabled = true, bool canUpdate = true, bool updating = false, int? current = 100, int? latest = 101,
        TimeSpan? idle = null, int terminals = 0, int? triedBuild = null, DateTime? triedAt = null) =>
        AutoUpdate.ShouldStart(enabled, canUpdate, updating, current, latest, idle ?? Idle, terminals, triedBuild, triedAt, Now);

    [Fact]
    public void ANewerVersionOnAnIdleComputerIsInstalled() => Assert.True(Start());

    [Fact]
    public void NothingHappensWhenTurnedOffOrNotPossible()
    {
        Assert.False(Start(enabled: false));
        Assert.False(Start(canUpdate: false));
        Assert.False(Start(updating: true));
        Assert.False(Start(current: null));
        Assert.False(Start(latest: null));
        Assert.False(Start(latest: 100));
        Assert.False(Start(latest: 99));
    }

    [Fact]
    public void ItNeverCutsIntoWork()
    {
        Assert.False(Start(idle: TimeSpan.FromMinutes(9)));
        Assert.True(Start(idle: AutoUpdate.IdleNeeded));
        Assert.False(Start(terminals: 1));
    }

    [Fact]
    public void ATriedVersionWaitsSixHoursButANewerOneDoesNot()
    {
        Assert.False(Start(triedBuild: 101, triedAt: Now.AddHours(-1)));
        Assert.True(Start(triedBuild: 101, triedAt: Now.AddHours(-7)));
        Assert.True(Start(triedBuild: 100, triedAt: Now.AddMinutes(-1)));
    }
}
