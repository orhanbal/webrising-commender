using System.Net;
using System.Text;
using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Yeniden başlat / Kapat: who sees it, the typed name, the delay, the request, the card's line and errors.</summary>
public class MachinePowerTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

    private static FleetItem Item(bool? canPower = true, bool online = true, string? kind = null, PowerOperation? op = null) =>
        new() { Id = DeviceId, Name = "web-1", Online = online, Status = online ? "online" : "offline", Kind = kind, CanPower = canPower, PowerOperation = op };

    [Fact]
    public void TheTypedNameMustMatchExactly()
    {
        Assert.True(MachinePower.ConfirmMatches("web-1", "web-1"));
        Assert.True(MachinePower.ConfirmMatches("  web-1 ", "web-1"));
        Assert.False(MachinePower.ConfirmMatches("Web-1", "web-1"));
        Assert.False(MachinePower.ConfirmMatches("web-", "web-1"));
        Assert.False(MachinePower.ConfirmMatches("", ""));
        Assert.False(MachinePower.ConfirmMatches(null, "web-1"));
    }

    [Fact]
    public void TheDelayIsAWholeNumberUpTo300()
    {
        Assert.Equal(5, MachinePower.ParseDelay(""));
        Assert.Equal(0, MachinePower.ParseDelay("0"));
        Assert.Equal(300, MachinePower.ParseDelay(" 300 "));
        Assert.Null(MachinePower.ParseDelay("301"));
        Assert.Null(MachinePower.ParseDelay("-1"));
        Assert.Null(MachinePower.ParseDelay("2.5"));
        Assert.Null(MachinePower.ParseDelay("abc"));
    }

    [Fact]
    public void OnlyAdminsSeeItForMachinesThatCan()
    {
        Assert.True(MachinePower.Shows(Item(), isAdmin: true));
        Assert.False(MachinePower.Shows(Item(), isAdmin: false));
        Assert.False(MachinePower.Shows(Item(canPower: null), isAdmin: true), "older gateway or agent");
        Assert.False(MachinePower.Shows(Item(canPower: false, kind: "ssh"), isAdmin: true), "SSH shared read-only");
        Assert.True(MachinePower.Shows(Item(kind: "ssh"), isAdmin: true));
        Assert.False(MachinePower.Shows(Item(online: false), isAdmin: true));
        Assert.False(MachinePower.Shows(Item(op: new PowerOperation { Action = "restart", State = "scheduled" }), isAdmin: true), "one at a time");
        Assert.True(MachinePower.Shows(Item(op: new PowerOperation { Action = "restart", State = "back" }), isAdmin: true));
        Assert.True(FleetMonitor.CanUpdate("admin") && !FleetMonitor.CanUpdate("viewer"));
    }

    [Fact]
    public void TheCardSaysWhereTheOperationIs()
    {
        var utc = TimeZoneInfo.Utc;
        Assert.Equal("", MachinePower.StateText(null));
        Assert.Equal("Yeniden başlatılıyor…", MachinePower.StateText(new PowerOperation { Action = "restart", State = "scheduled" }));
        Assert.Equal("Yeniden başlatılıyor…", MachinePower.StateText(new PowerOperation { Action = "restart", State = "went_down" }));
        Assert.Equal("Geri geldi (açılış 12:03)", MachinePower.StateText(new PowerOperation { Action = "restart", State = "back", BootTime = "2026-12-12T12:03:10Z" }, utc));
        Assert.Equal("Geri geldi", MachinePower.StateText(new PowerOperation { Action = "restart", State = "back" }, utc));
        var late = new PowerOperation { Action = "restart", State = "timed_out" };
        Assert.Equal("15 dk içinde dönmedi", MachinePower.StateText(late));
        Assert.True(MachinePower.IsCritical(late));
        Assert.Equal("Kapatılıyor…", MachinePower.StateText(new PowerOperation { Action = "shutdown", State = "scheduled" }));
        Assert.Equal("Kapatıldı", MachinePower.StateText(new PowerOperation { Action = "shutdown", State = "went_down" }));
        Assert.False(MachinePower.IsCritical(new PowerOperation { Action = "shutdown", State = "went_down" }));
        Assert.Equal("Kapanmadı", MachinePower.StateText(new PowerOperation { Action = "shutdown", State = "failed" }));
        Assert.Equal("Yeniden başlatma sonrası dönmedi", Alerts.RuleText(new AlertItem { Rule = "restart_failed", Severity = "critical" }));
    }

    [Fact]
    public void TheFleetReplyCarriesTheOperation()
    {
        var reply = JsonSerializer.Deserialize<FleetReply>("""
        {"items":[{"id":"6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f","name":"web-1","online":true,"canPower":true,
          "powerOperation":{"id":"op","action":"restart","state":"timed_out","delaySeconds":5,"deadlineAt":"2026-12-12T12:20:05Z"}}]}
        """)!;
        Assert.True(reply.Items[0].CanPower);
        Assert.Equal("timed_out", reply.Items[0].PowerOperation!.State);
        Assert.Equal(5, reply.Items[0].PowerOperation!.DelaySeconds);
    }

    private sealed class FakeHandler(Func<HttpRequestMessage, (HttpStatusCode, string)> respond) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Body)> Calls { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Calls.Add((request.Method, request.RequestUri!.ToString(), body));
            var (status, json) = respond(request);
            return new HttpResponseMessage(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task PostsTheTypedNameAndDelay()
    {
        var handler = new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":true,"operation":{"id":"op","action":"shutdown","state":"scheduled","delaySeconds":30},"data":{"dryRun":false}}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var op = await gateway.PowerAsync("tok", DeviceSubject.Device(DeviceId, "web-1"), PowerAction.Shutdown, " web-1 ", 30);
        Assert.Equal("scheduled", op!.State);
        Assert.Equal(HttpMethod.Post, handler.Calls[0].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/power", handler.Calls[0].Url);
        Assert.Equal("""{"action":"shutdown","confirmName":"web-1","delaySeconds":30}""", handler.Calls[0].Body);

        var ssh = new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":true,"operation":{"id":"op","action":"restart","state":"scheduled"}}"""));
        await new GatewayClient(new HttpClient(ssh), "https://wecommander.app").PowerAsync("tok",
            DeviceSubject.Ssh("ssh-0123456789abcdef01234567", "db-1"), PowerAction.Restart, "db-1", 5);
        Assert.Equal("https://wecommander.app/api/ssh-targets/ssh-0123456789abcdef01234567/power", ssh.Calls[0].Url);
        Assert.Equal("""{"action":"restart","confirmName":"db-1","delaySeconds":5}""", ssh.Calls[0].Body);
    }

    [Fact]
    public async Task RefusalsAreSaidPlainly()
    {
        async Task<string> Fail(HttpStatusCode status, string json)
        {
            var gateway = new GatewayClient(new HttpClient(new FakeHandler(_ => (status, json))), "https://wecommander.app");
            var e = await Assert.ThrowsAsync<GatewayException>(() => gateway.PowerAsync("tok", DeviceSubject.Device(DeviceId, "web-1"), PowerAction.Restart, "web-1", 5));
            return MachinePower.ErrorText(e);
        }
        Assert.Equal("Ad eşleşmedi.", await Fail(HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"confirm_name_mismatch"}"""));
        Assert.Equal("Bu makinede zaten bir yeniden başlatma veya kapatma sürüyor.", await Fail(HttpStatusCode.Conflict, """{"ok":false,"error":"power_pending"}"""));
        Assert.Equal("Bu sunucu salt okunur paylaşılıyor.", await Fail(HttpStatusCode.Forbidden, """{"ok":false,"error":"readonly_preset","code":"readonly_preset"}"""));
        Assert.Equal("Ajanı güncelle; bu sürüm makineyi yeniden başlatamıyor.", await Fail(HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"agent_update_required"}"""));
        Assert.Equal("Bu işlem için yönetici ya da sahip rolü gerekiyor.", await Fail(HttpStatusCode.Forbidden, """{"error":"forbidden","requiredRole":"admin"}"""));
        Assert.Equal("shutdown.exe başarısız (çıkış 5): Access is denied.", await Fail(HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"shutdown.exe başarısız (çıkış 5): Access is denied."}"""));
    }
}
