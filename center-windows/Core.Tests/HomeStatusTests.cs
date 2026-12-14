using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class HomeStatusTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-14T18:00:00Z");

    private static AlertItem Alert(string rule, string device = "d1", string state = "open", string severity = "warning", double? value = 94) => new()
    {
        Id = rule + device, DeviceId = device, TargetName = "web-01", Rule = rule, State = state, Severity = severity, Value = value,
        OpenedAt = Now.AddMinutes(-5), UpdatedAt = Now.AddMinutes(-5),
    };

    [Fact]
    public void TheGreetingFollowsTheTimeOfDay()
    {
        Assert.Equal("Günaydın", HomeStatus.Greeting(new DateTime(2026, 12, 14, 8, 0, 0), null));
        Assert.Equal("İyi günler, Orhan", HomeStatus.Greeting(new DateTime(2026, 12, 14, 14, 0, 0), "Orhan"));
        Assert.Equal("İyi akşamlar", HomeStatus.Greeting(new DateTime(2026, 12, 14, 21, 0, 0), " "));
        Assert.Equal("Orhan", HomeStatus.NameFromEmail("orhan.bal@example.com"));
        Assert.Null(HomeStatus.NameFromEmail("x1@example.com"));
        Assert.Null(HomeStatus.NameFromEmail(null));
    }

    [Fact]
    public void AHealthyDeviceAndOneWithAFullDisk()
    {
        var device = new Device { Id = "d1", Name = "web-01", Online = true };
        Assert.Equal(("Açık ve sağlıklı", StatusTone.Ok), HomeStatus.DeviceState(device, [], Now));
        Assert.Equal(("Açık ve sağlıklı", StatusTone.Ok), HomeStatus.DeviceState(device, [Alert("disk_full", device: "other")], Now));
        Assert.Equal(("Açık ve sağlıklı", StatusTone.Ok), HomeStatus.DeviceState(device, [Alert("disk_full", state: "resolved")], Now));
        Assert.Equal(("Açık · diski dolmak üzere", StatusTone.Warning), HomeStatus.DeviceState(device, [Alert("disk_full")], Now));
        Assert.Equal(StatusTone.Error, HomeStatus.DeviceState(device, [Alert("memory_high", severity: "critical")], Now).Tone);
    }

    [Fact]
    public void BootedAndOffDevices()
    {
        var booted = new Device { Id = "d2", Name = "RESEPSIYON", Online = false, State = "booted" };
        Assert.Equal((DevicePresence.Label, StatusTone.Neutral), HomeStatus.DeviceState(booted, [], Now));
        var off = new Device { Id = "d3", Name = "old", Online = false, LastSeenAt = Now.AddDays(-3) };
        Assert.Equal(("Kapalı · 3 gün önce", StatusTone.Neutral), HomeStatus.DeviceState(off, [], Now));
        Assert.Equal(("Kapalı", StatusTone.Neutral), HomeStatus.DeviceState(new Device { Id = "d4" }, [], Now));
    }

    [Fact]
    public void TheMostImportantAlertIsTheCriticalOneInPlainWords()
    {
        var warning = Alert("cpu_high", device: "a");
        var critical = Alert("disk_full", device: "b", severity: "critical");
        Assert.Same(critical, HomeStatus.MostImportant([warning, critical, Alert("offline", state: "resolved")], Now));
        Assert.Null(HomeStatus.MostImportant([Alert("offline", state: "resolved")], Now));
        var sentence = HomeStatus.AlertSentence(critical);
        Assert.Contains("web-01", sentence);
        Assert.Contains("%94", sentence);
        Assert.Contains("web-01", HomeStatus.AlertSentence(Alert("unknown_rule")));
    }
}
