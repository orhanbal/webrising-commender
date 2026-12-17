using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AgentDevicesTests
{
    private static Device D(string id, string name, string platform, bool online, string? hostname = null, bool revoked = false) =>
        new() { Id = id, Name = name, Platform = platform, Online = online, Hostname = hostname, RevokedAt = revoked ? DateTimeOffset.UnixEpoch : null };

    private static CoreHost Host(string label, string address, string protocol = "ssh") =>
        new("h1", label, $"root@{address}", "key", false, null, null, null, Host: address, Protocol: protocol);

    [Fact]
    public void OnlineDevicesComeFirstAndRevokedOnesAreHidden()
    {
        var list = AgentDevices.Visible([
            D("1", "venture", "windows", false),
            D("2", "Ubuntu Server", "linux", true),
            D("3", "content", "windows", true),
            D("4", "old", "linux", true, revoked: true),
        ], null);
        Assert.Equal(["content", "Ubuntu Server", "venture"], list.Select(d => d.Name));
    }

    [Fact]
    public void SearchMatchesNameHostNameAndPlatform()
    {
        var all = new[] { D("1", "venture", "windows", true), D("2", "web", "linux", true, "web-01.example.com"), D("3", "MacOS", "darwin", true) };
        Assert.Equal(["web"], AgentDevices.Visible(all, "web-01").Select(d => d.Name));
        Assert.Equal(["venture"], AgentDevices.Visible(all, "WINDOWS").Select(d => d.Name));
        Assert.Equal(["MacOS"], AgentDevices.Visible(all, "macos").Select(d => d.Name));
        Assert.Empty(AgentDevices.Visible(all, "nothing"));
    }

    [Fact]
    public void PlatformNamesAndPrefilledAddress()
    {
        Assert.Equal("Linux", AgentDevices.PlatformName("linux"));
        Assert.Equal("macOS", AgentDevices.PlatformName("darwin"));
        Assert.Equal("Windows", AgentDevices.PlatformName("windows"));
        Assert.Equal("freebsd", AgentDevices.PlatformName("freebsd"));
        Assert.Equal(IconName.OsWindows, AgentDevices.PlatformIcon("windows"));
        Assert.Equal(IconName.OsApple, AgentDevices.PlatformIcon("darwin"));
        Assert.Equal(IconName.OsLinux, AgentDevices.PlatformIcon("linux"));
        Assert.Null(AgentDevices.PlatformIcon("freebsd"));
        Assert.Equal([IconName.OsLinux, IconName.OsLinuxLight, IconName.OsLinuxAccent], AgentDevices.PlatformLogo("linux")!.Select(l => l.Icon));
        Assert.Equal(new LogoLayer(IconName.OsWindowsLogo, false, 0xFF7CDCFF, 0xFF0A9BFF), AgentDevices.PlatformLogo("windows")![0]);
        Assert.Equal(IconName.OsAppleLogo, AgentDevices.PlatformLogo("darwin")![0].Icon);
        Assert.Null(AgentDevices.PlatformLogo("freebsd"));
        Assert.Equal("web-01.example.com", AgentDevices.Address(D("1", "web", "linux", true, " web-01.example.com ")));
        Assert.Equal("Ubuntu Server", AgentDevices.Address(D("1", "Ubuntu Server", "linux", true)));
    }

    [Fact]
    public void ASavedSshHostIsRecognisedByAddressShortNameOrLabel()
    {
        var device = D("1", "web", "linux", true, "web-01.example.com");
        Assert.True(AgentDevices.HasSavedHost(device, [Host("Prod", "web-01.example.com")]));
        Assert.True(AgentDevices.HasSavedHost(device, [Host("Prod", "web-01")]));
        Assert.True(AgentDevices.HasSavedHost(device, [Host("web", "10.0.0.5")]));
        Assert.False(AgentDevices.HasSavedHost(device, [Host("db", "db.example.com")]));
        Assert.False(AgentDevices.HasSavedHost(device, [Host("web", "web.example.com", protocol: "telnet")]));
        // An IP address is never shortened to its first number.
        Assert.False(AgentDevices.HasSavedHost(D("2", "10", "linux", true), [Host("x", "10.0.0.5")]));
    }

    [Fact]
    public void TheSignatureChangesOnlyWithWhatTheListShows()
    {
        var a = new[] { D("1", "web", "linux", true), D("2", "db", "linux", false) };
        var b = new[] { D("2", "db", "linux", false), D("1", "web", "linux", true) };
        Assert.Equal(AgentDevices.Signature(a), AgentDevices.Signature(b));
        Assert.NotEqual(AgentDevices.Signature(a), AgentDevices.Signature([D("1", "web", "linux", false), D("2", "db", "linux", false)]));
    }
}
