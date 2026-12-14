using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Pre-sign-in presence (docs/DEVICE_PRESENCE.md): "booted" reads as on, no one signed in.</summary>
public class DevicePresenceTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-14T12:37:00Z");

    private const string Booted = """
        {"id":"a","name":"PC","online":false,"state":"booted",
         "presence":{"at":"2026-12-14T12:36:30.000Z","bootedAt":"2026-12-14T11:54:00.000Z",
           "metrics":{"cpuPercent":7.5,"memUsedBytes":4000000000,"memTotalBytes":16000000000,
             "disks":[{"mount":"C:\\","usedBytes":120000000000,"totalBytes":500000000000},{"mount":"D:\\","usedBytes":900,"totalBytes":1000}]}}}
        """;

    [Fact]
    public void StateDefaultsToOnlineForOlderGateways()
    {
        Assert.Equal("online", DevicePresence.StateOf(true, null));
        Assert.Equal("offline", DevicePresence.StateOf(false, null));
        Assert.Equal("booted", DevicePresence.StateOf(false, "booted"));
        Assert.Equal("online", DevicePresence.StateOf(true, "booted")); // connected wins
        Assert.Equal("offline", DevicePresence.StateOf(false, "something-new"));
    }

    [Fact]
    public void DeviceAndFleetItemReadStateAndPresence()
    {
        var device = JsonSerializer.Deserialize<Device>(Booted)!;
        Assert.Equal("booted", device.State);
        Assert.True(DevicePresence.IsBooted(device));
        Assert.Equal("2026-12-14T11:54:00.000Z", device.Presence!.BootedAt);
        Assert.Equal(7.5, device.Presence.Metrics!.CpuPercent);
        Assert.Equal(2, device.Presence.Metrics.Disks!.Count);
        Assert.Equal(25, DevicePresence.MemoryPercent(device.Presence.Metrics));
        Assert.Equal(("D:\\", 90.0), DevicePresence.FullestDisk(device.Presence.Metrics));

        var old = JsonSerializer.Deserialize<Device>("""{"id":"b","name":"Old","online":false}""")!;
        Assert.Null(old.State);
        Assert.Null(old.Presence);
        Assert.False(DevicePresence.IsBooted(old));

        var item = JsonSerializer.Deserialize<FleetItem>(Booted.Replace("\"online\":false", "\"online\":false,\"status\":\"offline\""))!;
        Assert.True(DevicePresence.IsBooted(item));
        Assert.Equal(FleetStatus.Offline, FleetView.StatusOf(item));
        Assert.False(FleetView.ShowsProcesses(item), "nothing can be done before sign-in");
        Assert.False(FleetView.ShowsFiles(item));
        Assert.False(FleetView.ShowsTerminal(item, true));
        var ssh = JsonSerializer.Deserialize<FleetItem>("""{"id":"s","name":"web","kind":"ssh","online":false,"state":"booted"}""")!;
        Assert.False(DevicePresence.IsBooted(ssh));
    }

    [Fact]
    public void StatusTextShowsTheLabelAndTheHealth()
    {
        var item = JsonSerializer.Deserialize<FleetItem>(Booted)!;
        Assert.Equal("Açık, oturum açılmadı · Açılış: 43 dk önce · CPU %8 · Bellek %25 · Disk %90 (D:\\)", FleetView.StatusText(item, Now));
        item.State = "offline";
        Assert.Equal("Çevrimdışı", FleetView.StatusText(item, Now));
        Assert.Equal("", DevicePresence.Summary(null, Now));
        Assert.Equal("Açık, oturum açılmadı", DevicePresence.StatusLine(new PresenceInfo(), Now));
        Assert.Contains("oturum açılınca", DevicePresence.Banner);
    }
}
