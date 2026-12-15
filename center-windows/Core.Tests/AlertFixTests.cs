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
        Assert.Equal(AlertFixKind.Ai, AlertFix.For(Alert("cpu_high"), "windows"));
    }

    [Fact]
    public void TheAiRequestNamesTheAlertAndAsksForAProposalNotAChange()
    {
        var prompt = AlertFix.AiPrompt(Alert("disk_full"));
        Assert.Contains("a1", prompt);
        Assert.Contains("d1", prompt);
        Assert.Contains("incident_context", prompt);
        Assert.Contains("remediation_propose", prompt);
        Assert.StartsWith("https://claude.ai/new?q=", AlertFix.ClaudeUri(prompt).AbsoluteUri);
        Assert.DoesNotContain(" ", AlertFix.ClaudeUri(prompt).AbsoluteUri);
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
