using System.Net;
using System.Text;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Konteynerler and Servisler for an agent device or a shared SSH server: base paths, flags, the SSH errors and the gateway calls.</summary>
public class DeviceSubjectTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    private const string TargetId = "ssh-0123456789abcdef01234567";

    private static GatewayException G(int status, string code, string? server = null) =>
        new(GatewayErrorKind.Http, status, code, "msg", server);

    [Fact]
    public void BuildsTheBasePathOfADeviceOrAnSshServer()
    {
        Assert.Equal($"/api/devices/{DeviceId}", DeviceSubject.Device(DeviceId.ToUpperInvariant(), "web-01").BasePath);
        Assert.Equal($"/api/ssh-targets/{TargetId}", DeviceSubject.Ssh(TargetId, "db").BasePath);
        Assert.Null(DeviceSubject.Device("not-a-guid", "x").BasePath);
        Assert.Null(DeviceSubject.Ssh("ssh-XYZ", "x").BasePath);
        Assert.Null(DeviceSubject.Ssh(DeviceId, "x").BasePath);
        // An SSH id under the device kind is not a device.
        Assert.Null(DeviceSubject.Device(TargetId, "x").BasePath);

        // One window per subject: the same id of the two kinds never share one.
        Assert.NotEqual(DeviceSubject.Device("a", "").Key, DeviceSubject.Ssh("a", "").Key);
        Assert.Equal(DeviceSubject.Ssh(TargetId, "a").Key, DeviceSubject.Ssh(TargetId, "b").Key);
    }

    [Fact]
    public void ReadOnlyServersOfferNoChanges()
    {
        var device = DeviceSubject.Device(DeviceId, "web-01");
        Assert.False(device.IsSsh);
        Assert.True(device.CanChange(isAdmin: true));
        Assert.False(device.CanChange(isAdmin: false));
        Assert.Same(device, device.WithPreset("readonly"));

        var ssh = DeviceSubject.Ssh(TargetId, "db");
        Assert.True(ssh.IsSsh);
        Assert.False(ssh.ReadOnly);
        Assert.True(ssh.CanChange(isAdmin: true));

        var readOnly = DeviceSubject.Ssh(TargetId, "db", "readonly");
        Assert.True(readOnly.ReadOnly);
        Assert.False(readOnly.CanChange(isAdmin: true));
        Assert.True(ssh.WithPreset(" ReadOnly ").ReadOnly);
        Assert.False(readOnly.WithPreset("approval").ReadOnly);
        Assert.False(ssh.WithPreset(null).ReadOnly);
        Assert.Equal("Bu sunucu salt okunur paylaşılıyor; değişiklik yapılamaz.", DeviceSubject.ReadOnlyNote);

        // The screens' own rules with the subject's answer.
        var c = new DockerContainer("a1", "web", "img", "running", "", "", "", null, null, null, null);
        Assert.Empty(DeviceContainers.ActionsFor(c, readOnly.CanChange(true)));
        Assert.NotEmpty(DeviceContainers.ActionsFor(c, ssh.CanChange(true)));
        var s = new SystemdService("nginx.service", "", "loaded", "active", "running", "enabled", null, null, null, null, false);
        Assert.Empty(DeviceServices.ActionsFor(s, readOnly.CanChange(true), "root"));
        Assert.NotEmpty(DeviceServices.ActionsFor(s, ssh.CanChange(true), "sudo"));
    }

    [Fact]
    public void MapsTheSshErrors()
    {
        const string offline = "Bu sunucuya bağlanan bilgisayar çevrimdışı.";
        const string notFound = "Bu sunucu bulunamadı ya da paylaşılmıyor.";
        Assert.Equal(offline, DeviceContainers.ListError(G(409, "connector_offline"), ssh: true));
        Assert.Equal(offline, DeviceServices.ActionError(G(409, "connector_offline"), ssh: true));
        Assert.Equal(notFound, DeviceContainers.ListError(G(404, "target_not_found"), ssh: true));
        Assert.Equal(notFound, DeviceServices.ListError(G(404, "not_found"), ssh: true));
        Assert.Equal(notFound, DeviceContainers.LogsError(G(404, ""), ssh: true));
        // A device's 404 keeps the usual text.
        Assert.Equal("Konteynerler okunamadı: msg", DeviceContainers.ListError(G(404, "not_found")));
        Assert.Equal("Cihaz bulunamadı.", DeviceServices.ListError(G(404, "device_not_found")));
        // Shared read-only: the gateway's own text.
        Assert.Equal("Read-only server.", DeviceContainers.ActionError(G(422, "readonly_preset", "Read-only server."), ssh: true));
        Assert.Equal("Read-only server.", DeviceServices.ActionError(G(422, "readonly_preset", "Read-only server."), ssh: true));
        Assert.Equal(DeviceSubject.ReadOnlyNote, DeviceServices.ActionError(G(422, "readonly_preset"), ssh: true));
        Assert.True(DeviceSubject.IsReadOnlyRefusal(G(422, "readonly_preset")));
        Assert.False(DeviceSubject.IsReadOnlyRefusal(G(422, "Korunan")));
        // Unchanged for the rest.
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", DeviceContainers.ActionError(G(403, "forbidden"), ssh: true));
        Assert.Equal("Cihaz çevrimdışı.", DeviceContainers.ListError(G(409, "device_offline")));

        Assert.Equal("Bu sunucuda Docker kurulu değil.", DeviceContainers.NotInstalledFor(true));
        Assert.Equal(DeviceContainers.NotInstalled, DeviceContainers.NotInstalledFor(false));
        Assert.Equal("Bu sunucuda konteyner yok.", DeviceContainers.NoContainersFor(true));
        Assert.Equal("Bu sunucuda servis yok.", DeviceServices.NoServicesFor(true));
        Assert.Equal(DeviceServices.NoPrivilegeNote, DeviceServices.NoPrivilegeNoteFor(false));
        Assert.NotEqual(DeviceServices.NoPrivilegeNote, DeviceServices.NoPrivilegeNoteFor(true));
    }

    [Fact]
    public void SshCardsOfferContainersWhenTheirComputerIsOnline()
    {
        Assert.True(FleetView.ShowsContainers(new FleetItem { Id = TargetId, Kind = "ssh", Status = "online" }));
        Assert.False(FleetView.ShowsContainers(new FleetItem { Id = TargetId, Kind = "ssh", Status = "offline" }));
        Assert.True(FleetView.ShowsContainers(new FleetItem { Id = DeviceId, Status = "online" }));
        Assert.False(FleetView.ShowsContainers(new FleetItem { Id = DeviceId, Status = "unresponsive" }));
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
    public async Task CallsTheSshTargetRoutes()
    {
        var handler = new FakeHandler(r => r.RequestUri!.AbsolutePath switch
        {
            var p when p.EndsWith("/containers/action") => (HttpStatusCode.OK, """{"ok":true,"data":{"ok":true,"name":"web","state":"exited"}}"""),
            var p when p.EndsWith("/containers/logs") => (HttpStatusCode.OK, """{"text":"l1\n","lines":1}"""),
            var p when p.EndsWith("/containers") => (HttpStatusCode.OK, """{"dockerInstalled":true,"daemons":[]}"""),
            var p when p.EndsWith("/services/logs") => (HttpStatusCode.OK, """{"order":"newest_first","matched":2,"returned":2,"truncated":false,"entries":[{"time":"2026-12-10T12:00:02Z","level":"error","unit":"nginx.service","message":"b"},{"time":"2026-12-10T12:00:01Z","level":"info","unit":"nginx.service","message":"a"}],"repeated":[],"limitations":[]}"""),
            var p when p.EndsWith("/services/action") => (HttpStatusCode.OK, """{"ok":true,"data":{"ok":true,"unit":"nginx.service","activeState":"active","subState":"running"}}"""),
            _ => (HttpStatusCode.OK, """{"privilege":"sudo","items":[]}"""),
        });
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var subject = DeviceSubject.Ssh(TargetId, "db");
        var c = new DockerContainer("a1", "web", "img", "running", "", "", "", null, null, null, null);
        var s = new SystemdService("nginx.service", "", "loaded", "inactive", "dead", "enabled", null, null, null, null, false);

        Assert.True((await gateway.ContainersAsync("tok", subject)).DockerInstalled);
        Assert.Equal("l1\n", (await gateway.ContainerLogsAsync("tok", subject, "system", "a1", 300)).Text);
        Assert.Equal("exited", (await gateway.ContainerActionAsync("tok", subject, "system", c, ContainerAction.Stop)).State);
        Assert.Equal("sudo", (await gateway.ServicesAsync("tok", subject)).Privilege);
        Assert.Equal("active", (await gateway.ServiceActionAsync("tok", subject, s, ServiceAction.Start)).ActiveState);
        Assert.Equal(["a", "b"], (await gateway.ServiceLogsAsync("tok", subject, "nginx.service", 60, "error")).Entries.Select(e => e.Message));

        var root = $"https://wecommander.app/api/ssh-targets/{TargetId}";
        Assert.Equal(
            [root + "/containers", root + "/containers/logs?daemon=system&container=a1&tail=300", root + "/containers/action", root + "/services", root + "/services/action",
             root + "/services/logs?unit=nginx.service&sinceMinutes=60&limit=500&level=error"],
            handler.Calls.Select(x => x.Url));
        Assert.Equal("""{"daemon":"system","container":"a1","action":"stop","name":"web"}""", handler.Calls[2].Body);
        Assert.Equal("""{"unit":"nginx.service","action":"start"}""", handler.Calls[4].Body);

        // A bad id never reaches the network.
        var bad = await Assert.ThrowsAsync<GatewayException>(() => gateway.ContainersAsync("tok", DeviceSubject.Ssh("ssh-nope", "x")));
        Assert.Equal(400, bad.Status);
        Assert.Equal(6, handler.Calls.Count);
    }

    [Fact]
    public async Task ReadsTheSshRoutesErrorCodes()
    {
        var subject = DeviceSubject.Ssh(TargetId, "db");
        GatewayClient Answering(HttpStatusCode status, string json) => new(new HttpClient(new FakeHandler(_ => (status, json))), "https://wecommander.app");

        var offline = await Assert.ThrowsAsync<GatewayException>(() =>
            Answering(HttpStatusCode.Conflict, """{"ok":false,"error":"The computer is offline.","code":"connector_offline"}""").ContainersAsync("tok", subject));
        Assert.Equal("connector_offline", offline.Code);
        Assert.Equal("Bu sunucuya bağlanan bilgisayar çevrimdışı.", DeviceContainers.ListError(offline, ssh: true));
        Assert.False(DeviceContainers.IsDeviceRefusal(offline));

        var missing = await Assert.ThrowsAsync<GatewayException>(() =>
            Answering(HttpStatusCode.NotFound, """{"ok":false,"error":"No such target.","code":"target_not_found"}""").ServicesAsync("tok", subject));
        Assert.Equal("Bu sunucu bulunamadı ya da paylaşılmıyor.", DeviceServices.ListError(missing, ssh: true));

        var readOnly = await Assert.ThrowsAsync<GatewayException>(() =>
            Answering(HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"This server is read-only for AI.","code":"readonly_preset"}""")
                .ServiceActionAsync("tok", subject, new SystemdService("a.service", "", "", "active", "running", "", null, null, null, null, false), ServiceAction.Stop));
        Assert.True(DeviceSubject.IsReadOnlyRefusal(readOnly));
        Assert.Equal("This server is read-only for AI.", DeviceServices.ActionError(readOnly, ssh: true));

        // The service journal over SSH: the server gone or its computer offline get the SSH sentences.
        var logsMissing = await Assert.ThrowsAsync<GatewayException>(() =>
            Answering(HttpStatusCode.NotFound, """{"ok":false,"error":"No such target."}""").ServiceLogsAsync("tok", subject, "a.service", 60, null));
        Assert.Equal("Bu sunucu bulunamadı ya da paylaşılmıyor.", DeviceServices.LogsError(logsMissing, ssh: true));
        var logsOffline = await Assert.ThrowsAsync<GatewayException>(() =>
            Answering(HttpStatusCode.Conflict, """{"ok":false,"error":"The computer is offline.","code":"connector_offline"}""").ServiceLogsAsync("tok", subject, "a.service", 60, null));
        Assert.Equal("Bu sunucuya bağlanan bilgisayar çevrimdışı.", DeviceServices.LogsError(logsOffline, ssh: true));
    }

    [Fact]
    public void SshCardsOfferDosyalarAndTerminal()
    {
        static FleetItem Ssh(string status, bool? canPower) => new() { Id = TargetId, Kind = "ssh", Status = status, CanPower = canPower };

        // Dosyalar: every SSH server the person sees (a read-only share browses and reads; an offline computer says so).
        Assert.True(FleetView.ShowsFiles(Ssh("online", true)));
        Assert.True(FleetView.ShowsFiles(Ssh("online", false)));
        Assert.True(FleetView.ShowsFiles(Ssh("offline", true)));
        // An agent device: online only, as before.
        Assert.True(FleetView.ShowsFiles(new FleetItem { Id = DeviceId, Status = "online" }));
        Assert.False(FleetView.ShowsFiles(new FleetItem { Id = DeviceId, Status = "offline" }));

        // Terminal: admins and owners, online, and never on a read-only share (canPower false).
        Assert.True(FleetView.ShowsTerminal(Ssh("online", true), isAdmin: true));
        Assert.False(FleetView.ShowsTerminal(Ssh("online", true), isAdmin: false));
        Assert.False(FleetView.ShowsTerminal(Ssh("online", false), isAdmin: true));
        Assert.False(FleetView.ShowsTerminal(Ssh("online", null), isAdmin: true));
        Assert.False(FleetView.ShowsTerminal(Ssh("offline", true), isAdmin: true));
        Assert.False(FleetView.ShowsTerminal(Ssh("unresponsive", true), isAdmin: true));
        Assert.True(FleetView.ShowsTerminal(new FleetItem { Id = DeviceId, Status = "online" }, isAdmin: true));
        Assert.False(FleetView.ShowsTerminal(new FleetItem { Id = DeviceId, Status = "online" }, isAdmin: false));
        Assert.False(FleetView.ShowsTerminal(new FleetItem { Id = DeviceId, Status = "offline" }, isAdmin: true));
    }

    [Fact]
    public void DosyalarAndTerminalWindowsAreOnePerSubject()
    {
        // The windows key on the subject: a device and an SSH server with the same text never share one,
        // and both screens' routes hang off the same base path.
        var ssh = DeviceSubject.Ssh(TargetId, "db");
        Assert.Equal("ssh:" + TargetId, ssh.Key);
        Assert.Equal("device:" + DeviceId, DeviceSubject.Device(DeviceId, "web-01").Key);
        Assert.Equal($"/api/ssh-targets/{TargetId}", ssh.BasePath);
        Assert.Equal("db · Dosyalar", DeviceFiles.Title(ssh.Name));
        Assert.Equal("Terminal — db", DeviceTerminal.Title(ssh.Name));
    }
}
