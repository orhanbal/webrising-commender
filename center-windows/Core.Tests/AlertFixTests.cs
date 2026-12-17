using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AlertFixTests
{
    private static AlertItem Alert(string rule, string subject = "", string? device = "d1", string? ssh = null) => new()
    {
        Id = "a1", DeviceId = device, SshTargetId = ssh, TargetName = "web-01", Rule = rule, Subject = subject, Value = 94,
    };

    [Fact]
    public void TheAppFixesWhatItCanAndHandsTheRestToTheAi()
    {
        Assert.Equal(AlertFixKind.Cleanup, AlertFix.For(Alert("disk_full"), "windows"));
        Assert.Equal(AlertFixKind.Cleanup, AlertFix.For(Alert("disk_full"), "linux"));
        // macOS cannot clean yet, an SSH server has no agent route, an unknown platform is not guessed.
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("disk_full"), "macos"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("disk_full", device: null, ssh: "ssh-1"), "linux"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("disk_full"), null));
        Assert.Equal(AlertFixKind.RestartService, AlertFix.For(Alert("service_failed", "nginx.service"), "linux"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("service_failed"), "linux"));
        Assert.Equal(AlertFixKind.RestartContainer, AlertFix.For(Alert("container_down", "web-1"), "linux"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("container_down", "-rm"), "linux"));
        Assert.Equal(AlertFixKind.Processes, AlertFix.For(Alert("cpu_high"), "windows"));
        Assert.Equal(AlertFixKind.Processes, AlertFix.For(Alert("memory_high"), "macos"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("memory_high", device: null, ssh: "ssh-1"), "linux"));
        Assert.Equal(AlertFixKind.Offline, AlertFix.For(Alert("offline"), "macos"));
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("zombies"), "linux"));
    }

    [Fact]
    public void TheBusiestProgramsForTheAlert()
    {
        DeviceProcess P(long pid, double cpu, ulong mem, long? start = 100) => new(pid, "p" + pid, null, cpu, mem, null, start);
        var items = new[] { P(10, 5, 900), P(11, 80, 100), P(12, 40, 500), P(1, 99, 999), P(13, 90, 950, null) };
        Assert.Equal([11L, 12, 10], AlertFix.BusiestProcesses(Alert("cpu_high"), items).Select(p => p.Pid));
        Assert.Equal([10L, 12, 11], AlertFix.BusiestProcesses(Alert("memory_high"), items).Select(p => p.Pid));
        Assert.Single(AlertFix.BusiestProcesses(Alert("memory_high"), items, 1));
    }

    [Fact]
    public void AnOfflineDeviceGetsStepsForItsPlatform()
    {
        Assert.Contains(AlertFix.OfflineSteps("linux"), s => s.Contains("systemctl restart webrising-commender"));
        Assert.Contains(AlertFix.OfflineSteps("windows"), s => s.Contains("Ajanı yeniden başlat"));
        Assert.DoesNotContain(AlertFix.OfflineSteps("macos"), s => s.Contains("systemctl"));
        Assert.Contains("ajanı", AlertFix.Explain(AlertFixKind.Offline, Alert("offline"), own: true));
        Assert.Contains("yapay zekân", AlertFix.Explain(AlertFixKind.Ai, Alert("zombies")));
    }

    [Fact]
    public void TheRecycleBinIsNeverPreselected()
    {
        Assert.True(AlertFix.PreselectCleanup(new CleanupItem("temp", "t", "d", 10, "c", "")));
        Assert.False(AlertFix.PreselectCleanup(new CleanupItem("recycle-bin", "t", "d", 10, "c", "geri getirilemez")));
        Assert.False(AlertFix.PreselectCleanup(new CleanupItem("temp", "t", "d", 0, "c", "")));
    }

    [Fact]
    public void TheDeviceLineKnowsItsAlert()
    {
        var device = new Device { Id = "d1", Name = "web-01", Online = true };
        var a = Alert("disk_full");
        Assert.Same(a, HomeStatus.DeviceAlert(device, [a]));
        Assert.Null(HomeStatus.DeviceAlert(new Device { Id = "d1", Online = false }, [a]));
        Assert.Null(HomeStatus.DeviceAlert(device, [Alert("disk_full", device: "d2")]));
    }

    [Fact]
    public void ACleanupResultInOneSentence()
    {
        Assert.Contains("bitti", AlertFix.CleanupDone([new CleanupResult("temp", true, "ok")], 2048));
        Assert.Contains("yapılamadı", AlertFix.CleanupDone([new CleanupResult("recycle-bin", false, "hata")], 2048));
    }
}
