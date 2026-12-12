using System.Globalization;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Ağ ve güvenlik screen: reading the network and security replies, the status mapping, the exposed filter, check titles and errors.</summary>
public class DeviceNetworkTests
{
    private const string NetworkJson = """
    {"ports":{"ports":[
       {"proto":"tcp","address":"0.0.0.0","port":443,"exposed":true,"pid":900,"process":"nginx","user":"root"},
       {"proto":"udp","address":"::","port":53,"exposed":true,"pid":null,"process":null,"user":null},
       {"proto":"tcp","address":"127.0.0.1","port":5432,"exposed":false,"pid":"812","process":"postgres","user":"postgres"},
       {"proto":"tcp","address":"0.0.0.0","port":22,"exposed":true,"pid":700,"process":"sshd"},
       {"proto":"tcp","address":"::1","port":6379},
       {"proto":"tcp","address":"0.0.0.0"},
       "junk"
     ],"partial":true,"note":"run as root to see all processes"},
     "firewall":{"active":true,"product":"windows","summary":"All profiles on","rules":"42",
       "profiles":[{"name":"Domain","enabled":true,"defaultInbound":"block"},{"name":"Public","enabled":false,"defaultInbound":"Allow"},{"enabled":true}]}}
    """;

    private const string SecurityJson = """
    {"generatedAt":"2026-12-12T10:00:00Z","checks":[
      {"id":"reboot_required","status":"ok","title":"Reboot required","detail":"No reboot pending"},
      {"id":"failed_logins_24h","status":"critical","title":"Failed logins (24h)","detail":"250 failed SSH logins"},
      {"id":"firewall","status":"warn","title":"Firewall","detail":"ufw inactive"},
      {"id":"custom_check","status":"weird","title":"Custom check","detail":""},
      {"status":"ok","title":"no id"}
    ]}
    """;

    [Fact]
    public void ReadsTheNetworkReply()
    {
        var report = DeviceNetwork.ParseNetwork(JsonNode.Parse(NetworkJson))!;
        var ports = report.Ports!;
        Assert.Null(report.PortsError);
        Assert.True(ports.Partial);
        Assert.Equal("run as root to see all processes", ports.Note);
        // The entry without a port and the junk are left out; sorted by port.
        Assert.Equal([22, 53, 443, 5432, 6379], ports.Ports.Select(p => p.Port));
        var pg = ports.Ports.Single(p => p.Port == 5432);
        Assert.False(pg.Exposed);
        Assert.Equal(812, pg.Pid);
        Assert.Equal("postgres", pg.User);
        // No exposed flag: worked out from the address.
        Assert.False(ports.Ports.Single(p => p.Port == 6379).Exposed);
        Assert.Null(ports.Ports.Single(p => p.Port == 53).Process);
        Assert.Equal(3, ports.ExposedCount);

        var f = report.Firewall!;
        Assert.True(f.Active);
        Assert.Equal("windows", f.Product);
        Assert.Equal(42, f.Rules);
        Assert.Equal(2, f.Profiles.Count);
        Assert.Equal(new FirewallProfile("Domain", true, "block"), f.Profiles[0]);
        Assert.Equal(new FirewallProfile("Public", false, "allow"), f.Profiles[1]);
        Assert.Null(f.Error);
    }

    [Fact]
    public void APartThatFailedBecomesItsErrorAndTheOtherStillShows()
    {
        var report = DeviceNetwork.ParseNetwork(JsonNode.Parse("""
            {"ports":{"error":"agent_update_required"},"firewall":{"active":null,"product":null,"summary":"","error":"needs root"}}
            """))!;
        Assert.Null(report.Ports);
        Assert.Equal(DeviceNetwork.CodeText("agent_update_required"), report.PortsError);
        Assert.NotEqual("agent_update_required", report.PortsError);
        var f = report.Firewall!;
        Assert.Null(f.Active);
        Assert.Equal("needs root", f.Error);
        Assert.Equal(ContainerTone.Neutral, DeviceNetwork.FirewallTone(f));

        var both = DeviceNetwork.ParseNetwork(JsonNode.Parse("""{"ports":{"error":"timeout","message":"The device did not answer"},"firewall":{"error":"x"}}"""))!;
        Assert.Equal("The device did not answer", both.PortsError);
        Assert.Null(both.Firewall);
        Assert.Equal("x", both.FirewallError);

        // Wrapped in data, and a missing part.
        var wrapped = DeviceNetwork.ParseNetwork(JsonNode.Parse("""{"ok":true,"data":{"ports":{"ports":[],"partial":false}}}"""))!;
        Assert.Empty(wrapped.Ports!.Ports);
        Assert.Null(wrapped.Firewall);
        Assert.NotNull(wrapped.FirewallError);
        Assert.Null(DeviceNetwork.ParseNetwork(JsonNode.Parse("[]")));
    }

    [Fact]
    public void ReadsTheSecurityReply()
    {
        var s = DeviceNetwork.ParseSecurity(JsonNode.Parse(SecurityJson))!;
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T10:00:00Z", CultureInfo.InvariantCulture), s.GeneratedAt);
        Assert.Equal(["reboot_required", "failed_logins_24h", "firewall", "custom_check"], s.Checks.Select(c => c.Id));
        Assert.Equal([SecurityStatus.Ok, SecurityStatus.Critical, SecurityStatus.Warn, SecurityStatus.Unknown], s.Checks.Select(c => c.Status));
        Assert.Equal("250 failed SSH logins", s.Checks[1].Detail);
        // Critical first, then warn, unknown, ok.
        Assert.Equal(["failed_logins_24h", "firewall", "custom_check", "reboot_required"], DeviceNetwork.Ordered(s.Checks).Select(c => c.Id));
        Assert.Null(DeviceNetwork.ParseSecurity(JsonNode.Parse("""{"error":"device_offline"}""")));
    }

    [Theory]
    [InlineData("ok", SecurityStatus.Ok, ContainerTone.Success)]
    [InlineData("WARN", SecurityStatus.Warn, ContainerTone.Warning)]
    [InlineData("warning", SecurityStatus.Warn, ContainerTone.Warning)]
    [InlineData("critical", SecurityStatus.Critical, ContainerTone.Danger)]
    [InlineData("unknown", SecurityStatus.Unknown, ContainerTone.Neutral)]
    [InlineData("", SecurityStatus.Unknown, ContainerTone.Neutral)]
    [InlineData(null, SecurityStatus.Unknown, ContainerTone.Neutral)]
    public void MapsStatusesToColours(string? raw, SecurityStatus status, ContainerTone tone)
    {
        Assert.Equal(status, DeviceNetwork.ParseStatus(raw));
        Assert.Equal(tone, DeviceNetwork.StatusTone(status));
    }

    [Fact]
    public void FiltersToExposedPorts()
    {
        var ports = DeviceNetwork.ParseNetwork(JsonNode.Parse(NetworkJson))!.Ports!.Ports;
        Assert.Equal([22, 53, 443], DeviceNetwork.Visible(ports, exposedOnly: true).Select(p => p.Port));
        Assert.Equal(5, DeviceNetwork.Visible(ports, exposedOnly: false).Count);
        Assert.True(DeviceNetwork.IsLoopback("127.0.0.53"));
        Assert.True(DeviceNetwork.IsLoopback("[::1]"));
        Assert.False(DeviceNetwork.IsLoopback("0.0.0.0"));
        Assert.False(DeviceNetwork.IsLoopback("::"));
    }

    [Fact]
    public void LocalizesCheckTitlesAndFallsBackToTheServersTitle()
    {
        // Tests read the Turkish source; each known id has its own title in every language.
        Assert.Equal("Başarısız girişler (24 saat)", DeviceNetwork.CheckTitle("failed_logins_24h", "Failed logins (24h)"));
        Assert.Equal("Failed logins (24 hours)", L.In("en", DeviceNetwork.CheckTitle("failed_logins_24h", null)));
        Assert.Equal("Pare-feu", L.In("fr", DeviceNetwork.CheckTitle("firewall", null)));
        foreach (var id in new[] { "reboot_required", "updates_pending", "failed_logins_24h", "ssh_root_login", "ssh_password_auth", "local_admins", "firewall", "exposed_ports", "tls_certificates" })
        {
            var source = DeviceNetwork.CheckTitle(id, "server title");
            Assert.NotEqual("server title", source);
            foreach (var code in new[] { "en", "de", "pt-BR", "es", "fr" })
                Assert.True(L.Table(code).ContainsKey(source), $"{code} lacks {source}");
        }
        Assert.Equal("Custom check", DeviceNetwork.CheckTitle("custom_check", " Custom check "));
        Assert.Equal("custom_check", DeviceNetwork.CheckTitle("custom_check", ""));
    }

    [Fact]
    public void Texts()
    {
        var p = new ListeningPort("tcp", "::", 443, true, 900, "nginx", null);
        Assert.Equal("[::]:443", DeviceNetwork.Endpoint(p));
        Assert.Equal("0.0.0.0:22", DeviceNetwork.Endpoint(p with { Address = "0.0.0.0", Port = 22 }));
        Assert.Equal("nginx (900)", DeviceNetwork.ProcessText(p));
        Assert.Equal("PID 900", DeviceNetwork.ProcessText(p with { Process = null }));
        Assert.Equal("—", DeviceNetwork.ProcessText(p with { Process = null, Pid = null }));
        Assert.Equal("TCP", DeviceNetwork.ProtoText(p));
        Assert.Equal("Windows Güvenlik Duvarı", DeviceNetwork.ProductName("windows"));
        Assert.Equal("ufw", DeviceNetwork.ProductName("ufw"));
        Assert.Null(DeviceNetwork.ProductName(null));
        Assert.Equal("Domain: etkin · gelen bağlantılar engellenir", DeviceNetwork.ProfileText(new FirewallProfile("Domain", true, "block")));
        Assert.Equal("1 kritik · 2 uyarı", DeviceNetwork.SecurityCounts([
            new SecurityCheck("a", SecurityStatus.Critical, "", ""), new SecurityCheck("b", SecurityStatus.Warn, "", ""),
            new SecurityCheck("c", SecurityStatus.Warn, "", ""), new SecurityCheck("d", SecurityStatus.Ok, "", "")]));
        Assert.Equal("Sorun yok", DeviceNetwork.SecurityCounts([]));
    }

    [Fact]
    public void Errors()
    {
        Assert.Equal("Cihaz çevrimdışı.", DeviceNetwork.Error(new GatewayException(GatewayErrorKind.Http, 409, "device_offline", "x")));
        Assert.Equal("Bu sunucuya bağlanan bilgisayar çevrimdışı.", DeviceNetwork.Error(new GatewayException(GatewayErrorKind.Http, 409, "connector_offline", "x"), ssh: true));
        Assert.Equal(DeviceNetwork.CodeText("agent_update_required"), DeviceNetwork.Error(new GatewayException(GatewayErrorKind.Http, 409, "agent_update_required", "x")));
        Assert.Equal("Bu sunucu bulunamadı ya da paylaşılmıyor.", DeviceNetwork.Error(new GatewayException(GatewayErrorKind.Http, 404, "not_found", "x"), ssh: true));
        Assert.StartsWith("Okunamadı: ", DeviceNetwork.Error(new GatewayException(GatewayErrorKind.Http, 500, "boom", "")));
    }
}
