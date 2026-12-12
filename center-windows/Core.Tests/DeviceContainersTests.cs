using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Konteynerler screen: reading the replies, groups and order, actions per state, texts, errors and the three gateway calls.</summary>
public class DeviceContainersTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

    private static DockerContainer C(string id, string name, string state = "running", string? health = null, string? project = null, int? restarts = null, string status = "", string ports = "") =>
        new(id, name, "img", state, status, "", ports, restarts, project, null, health);

    private const string ListJson = """
    {"dockerInstalled":true,"observedAt":"2026-12-10T12:00:00Z",
     "summary":{"total":5,"running":3,"stopped":1,"unhealthy":1,"restarting":1},
     "daemons":[
      {"daemon":"system","kind":"system","label":"Sistem","user":"root","socket":"/var/run/docker.sock","truncated":false,"error":"",
       "containers":[
        {"id":"a1","name":"/web","image":"nginx:1.27","state":"running","status":"Up 5 minutes","created":"2026-12-10T10:00:00Z","ports":"0.0.0.0:80->80/tcp","restartCount":0,"composeProject":"shop","composeService":"web","health":"healthy"},
        {"id":"a2","name":"db","image":"postgres:16","state":"RUNNING","status":"Up","ports":"","composeProject":"shop","health":"unhealthy"},
        {"id":"a3","name":"old","image":"busybox","state":"exited","status":"Exited (0) 2 days ago","health":null},
        {"name":"no id"},
        {"id":"a4","name":"","image":"x","state":"restarting","restartCount":"7","health":"weird"}
       ]},
      {"daemon":"u1000","kind":"rootless","label":"Rootless (kullanıcı orhan)","user":"orhan","socket":"/run/user/1000/docker.sock","truncated":true,"error":"permission denied","containers":[]}
     ]}
    """;

    [Fact]
    public void ReadsTheListAndToleratesOddFields()
    {
        var list = DeviceContainers.Parse(JsonNode.Parse(ListJson))!;
        Assert.True(list.DockerInstalled);
        Assert.Equal(new DateTimeOffset(2026, 12, 10, 12, 0, 0, TimeSpan.Zero), list.ObservedAt);
        Assert.Equal(new ContainerSummary(5, 3, 1, 1, 1), list.Summary);
        Assert.Equal(2, list.Daemons.Count);
        var system = list.Daemons[0];
        Assert.Equal(["a1", "a2", "a3", "a4"], system.Containers.Select(c => c.Id));
        var web = system.Containers[0];
        Assert.Equal("web", web.Name);
        Assert.Equal("shop", web.ComposeProject);
        Assert.Equal("web", web.ComposeService);
        Assert.Equal("healthy", web.Health);
        Assert.Equal("running", system.Containers[1].State);
        Assert.Null(system.Containers[2].Health);
        Assert.Null(system.Containers[2].ComposeProject);
        Assert.Equal("a4", system.Containers[3].Name);
        Assert.Equal(7, system.Containers[3].RestartCount);
        Assert.Null(system.Containers[3].Health);
        var rootless = list.Daemons[1];
        Assert.True(rootless.Truncated);
        Assert.Equal("permission denied", rootless.Error);
        Assert.Equal("Rootless (kullanıcı orhan): permission denied", DeviceContainers.DaemonError(rootless));

        var missing = DeviceContainers.Parse(JsonNode.Parse("""{"dockerInstalled":false}"""))!;
        Assert.False(missing.DockerInstalled);
        Assert.Empty(missing.Daemons);
        Assert.Null(DeviceContainers.Parse(JsonNode.Parse("{}")));
        Assert.Null(DeviceContainers.Parse(null));
        // No summary: worked out from the rows.
        var noSummary = DeviceContainers.Parse(JsonNode.Parse("""{"daemons":[{"daemon":"system","containers":[{"id":"x","name":"x","state":"running","health":"unhealthy"},{"id":"y","name":"y","state":"exited"}]}]}"""))!;
        Assert.Equal(new ContainerSummary(2, 1, 1, 1, 0), noSummary.Summary);
        Assert.Equal("system", noSummary.Daemons[0].Label);
    }

    [Fact]
    public void GroupsByComposeProjectAndPutsTroubleFirst()
    {
        var list = DeviceContainers.Parse(JsonNode.Parse(ListJson))!;
        var groups = DeviceContainers.Group(list);
        Assert.Equal(["shop", "Diğer konteynerler"], groups.Select(g => g.Title));
        Assert.All(groups, g => Assert.Equal("system", g.Daemon));
        Assert.Equal(["db", "web"], groups[0].Items.Select(c => c.Name)); // unhealthy first
        Assert.Equal(["a4", "old"], groups[1].Items.Select(c => c.Name)); // restarting first

        var sorted = DeviceContainers.Sort([C("1", "b", "exited"), C("2", "a", "exited"), C("3", "z"), C("4", "m", "restarting"), C("5", "c", health: "unhealthy")]);
        Assert.Equal(["c", "m", "z", "a", "b"], sorted.Select(c => c.Name));

        // Two daemons with containers: each title starts with the daemon's label.
        var two = new DeviceContainerList(true,
        [
            new ContainerDaemon("system", "system", "Sistem", "root", "", false, "", [C("1", "x", project: "p")]),
            new ContainerDaemon("u1000", "rootless", "Rootless (kullanıcı orhan)", "orhan", "", false, "", [C("2", "y")]),
        ], new ContainerSummary(2, 2, 0, 0, 0), null);
        var titled = DeviceContainers.Group(two);
        Assert.Equal(["Sistem · p", "Rootless (kullanıcı orhan) · Diğer konteynerler"], titled.Select(g => g.Title));
        Assert.Equal(["system", "u1000"], titled.Select(g => g.Daemon));
    }

    [Fact]
    public void OffersActionsByStateAndRole()
    {
        Assert.Equal([ContainerAction.Stop, ContainerAction.Restart], DeviceContainers.ActionsFor(C("1", "a", "running"), true));
        Assert.Equal([ContainerAction.Stop, ContainerAction.Restart], DeviceContainers.ActionsFor(C("1", "a", "restarting"), true));
        Assert.Equal([ContainerAction.Stop, ContainerAction.Restart], DeviceContainers.ActionsFor(C("1", "a", "paused"), true));
        Assert.Equal([ContainerAction.Start], DeviceContainers.ActionsFor(C("1", "a", "exited"), true));
        Assert.Equal([ContainerAction.Start], DeviceContainers.ActionsFor(C("1", "a", "created"), true));
        Assert.Empty(DeviceContainers.ActionsFor(C("1", "a", "removing"), true));
        Assert.Empty(DeviceContainers.ActionsFor(C("1", "a", "exited"), false));
        Assert.True(DeviceContainers.IsAdmin("admin"));
        Assert.True(DeviceContainers.IsAdmin("owner"));
        Assert.True(DeviceContainers.IsAdmin(null));
        Assert.False(DeviceContainers.IsAdmin("viewer"));
    }

    [Fact]
    public void BuildsTheRequests()
    {
        var body = DeviceContainers.ActionBody("u1000", C("abc", "web"), ContainerAction.Restart);
        Assert.Equal("""{"daemon":"u1000","container":"abc","action":"restart","name":"web"}""", body.ToJsonString());
        Assert.Equal("?daemon=u1000&container=a%2Fb&tail=300", DeviceContainers.LogsQuery("u1000", "a/b", 300));
        Assert.Equal("?daemon=system&container=x&tail=2000", DeviceContainers.LogsQuery("system", "x", 99999));
        Assert.Equal("?daemon=system&container=x&tail=1", DeviceContainers.LogsQuery("system", "x", 0));
        Assert.Equal(300, DeviceContainers.DefaultTail);
        Assert.Equal([100, 300, 1000], DeviceContainers.TailChoices);
    }

    [Fact]
    public void FiltersLogLines()
    {
        const string text = "2026-12-10T12:00:00Z GET /health 200\r\n2026-12-10T12:00:01Z [stderr] ERROR boom\n2026-12-10T12:00:02Z error again\n";
        Assert.Equal(3, DeviceContainers.SplitLines(text).Count);
        Assert.Equal("2026-12-10T12:00:01Z [stderr] ERROR boom\n2026-12-10T12:00:02Z error again", DeviceContainers.FilterLog(text, "error"));
        Assert.Equal(3, DeviceContainers.FilterLog(text, "  ").Split('\n').Length);
        Assert.Equal("", DeviceContainers.FilterLog(text, "zzz"));
        Assert.Equal("", DeviceContainers.FilterLog("", null));
    }

    [Fact]
    public void Texts()
    {
        Assert.Equal("Konteynerler — web-01", DeviceContainers.Title("web-01"));
        Assert.Equal("Loglar — api", DeviceContainers.LogsTitle("api"));
        var s = new ContainerSummary(5, 3, 1, 1, 0);
        Assert.Equal("3 çalışıyor · 1 durdu", DeviceContainers.SummaryText(s));
        Assert.Equal(["1 sağlıksız"], DeviceContainers.SummaryWarnings(s));
        Assert.Equal(["2 sağlıksız", "1 yeniden başlıyor"], DeviceContainers.SummaryWarnings(new ContainerSummary(3, 0, 0, 2, 1)));
        Assert.Empty(DeviceContainers.SummaryWarnings(new ContainerSummary(1, 1, 0, 0, 0)));
        Assert.StartsWith("Son okuma: ", DeviceContainers.ReadAt(DateTimeOffset.Now));

        Assert.Equal("Çalışıyor", DeviceContainers.StateText("running"));
        Assert.Equal("Durdu", DeviceContainers.StateText("exited"));
        Assert.Equal("Durdu", DeviceContainers.StateText("dead"));
        Assert.Equal("Yeniden başlıyor", DeviceContainers.StateText("restarting"));
        Assert.Equal("Duraklatıldı", DeviceContainers.StateText("paused"));
        Assert.Equal("Oluşturuldu", DeviceContainers.StateText("created"));
        Assert.Equal(ContainerTone.Success, DeviceContainers.StateTone("running"));
        Assert.Equal(ContainerTone.Danger, DeviceContainers.StateTone("dead"));
        Assert.Equal(ContainerTone.Neutral, DeviceContainers.StateTone("exited"));
        Assert.Equal(ContainerTone.Warning, DeviceContainers.StateTone("restarting"));
        Assert.Equal("Sağlıklı", DeviceContainers.HealthText("healthy"));
        Assert.Equal("Sağlıksız", DeviceContainers.HealthText("unhealthy"));
        Assert.Equal("Başlıyor", DeviceContainers.HealthText("starting"));
        Assert.Null(DeviceContainers.HealthText(null));
        Assert.Equal(ContainerTone.Danger, DeviceContainers.HealthTone("unhealthy"));
        Assert.Equal(ContainerTone.Warning, DeviceContainers.HealthTone("starting"));

        Assert.Equal("Up 5 minutes · 0.0.0.0:80->80/tcp · Yeniden başlatma: 2",
            DeviceContainers.Detail(C("1", "a", status: "Up 5 minutes", ports: "0.0.0.0:80->80/tcp", restarts: 2)));
        Assert.Equal("Up", DeviceContainers.Detail(C("1", "a", status: "Up", restarts: 0)));

        Assert.Equal("Durdur: web?", DeviceContainers.ConfirmTitle(ContainerAction.Stop, "web"));
        Assert.Equal("Yeniden başlat: web?", DeviceContainers.ConfirmTitle(ContainerAction.Restart, "web"));
        Assert.Equal("Başlat: web?", DeviceContainers.ConfirmTitle(ContainerAction.Start, "web"));
        Assert.Equal("Bu konteyner durdurulacak. Bu işlem kayda geçer.", DeviceContainers.ConfirmText(ContainerAction.Stop));
        Assert.Equal("Bu konteyner yeniden başlatılacak. Bu işlem kayda geçer.", DeviceContainers.ConfirmText(ContainerAction.Restart));
        Assert.Equal("Bu konteyner başlatılacak. Bu işlem kayda geçer.", DeviceContainers.ConfirmText(ContainerAction.Start));
        Assert.Equal("Durdur", DeviceContainers.ActionLabel(ContainerAction.Stop));
        Assert.Equal("web: Durdu", DeviceContainers.Done(new ContainerActionResult("web", "exited")));
    }

    [Fact]
    public void MapsErrors()
    {
        GatewayException G(int status, string code, string? message = null) => new(GatewayErrorKind.Http, status, code, "msg", message);
        Assert.Equal("Cihaz çevrimdışı.", DeviceContainers.ListError(G(409, "device_offline")));
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", DeviceContainers.ActionError(G(403, "forbidden")));
        Assert.Equal("Geçersiz istek.", DeviceContainers.LogsError(G(400, "invalid_request")));
        Assert.Equal("Docker bu cihazda kurulu değil", DeviceContainers.ListError(G(422, "Docker bu cihazda kurulu değil")));
        Assert.Equal("Korunan konteyner", DeviceContainers.ActionError(G(422, "x", "Korunan konteyner")));
        Assert.True(DeviceContainers.IsDeviceRefusal(G(422, "x")));
        Assert.False(DeviceContainers.IsDeviceRefusal(G(409, "device_offline")));
        Assert.Equal("Konteynerler okunamadı: msg", DeviceContainers.ListError(G(500, "")));
        Assert.Equal("Loglar okunamadı: boom", DeviceContainers.LogsError(new InvalidOperationException("boom")));
        Assert.False(string.IsNullOrWhiteSpace(DeviceContainers.ActionError(new GatewayException(GatewayErrorKind.Http, 422, "", ""))));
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
    public async Task ListsReadsLogsAndActsOverTheGateway()
    {
        var handler = new FakeHandler(r =>
            r.Method == HttpMethod.Post ? (HttpStatusCode.OK, """{"ok":true,"data":{"ok":true,"daemon":"system","container":"a1","name":"web","action":"stop","state":"exited"}}""")
            : r.RequestUri!.AbsolutePath.EndsWith("/logs") ? (HttpStatusCode.OK, """{"daemon":"system","container":"a1","name":"web","text":"l1\nl2\n","lines":2,"truncated":true}""")
            : (HttpStatusCode.OK, ListJson));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var list = await gateway.DeviceContainersAsync("tok", DeviceId);
        Assert.Equal(2, list.Daemons.Count);
        var web = list.Daemons[0].Containers[0];
        var logs = await gateway.DeviceContainerLogsAsync("tok", DeviceId, "system", web.Id, 100);
        Assert.Equal("l1\nl2\n", logs.Text);
        Assert.Equal(2, logs.Lines);
        Assert.True(logs.Truncated);
        var done = await gateway.DeviceContainerActionAsync("tok", DeviceId, "system", web, ContainerAction.Stop);
        Assert.Equal(new ContainerActionResult("web", "exited"), done);

        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/containers", handler.Calls[0].Url);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/containers/logs?daemon=system&container=a1&tail=100", handler.Calls[1].Url);
        Assert.Equal(HttpMethod.Post, handler.Calls[2].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/containers/action", handler.Calls[2].Url);
        Assert.Equal("""{"daemon":"system","container":"a1","action":"stop","name":"web"}""", handler.Calls[2].Body);
    }

    [Fact]
    public async Task FailuresKeepTheDevicesText()
    {
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Get
            ? (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"Konteynerler yalnızca Linux cihazlarda okunur."}""")
            : (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"WECOMMANDER'ın kendi konteynerleri korunur."}""")
        )), "https://wecommander.app");
        var listError = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceContainersAsync("tok", DeviceId));
        Assert.True(DeviceContainers.IsDeviceRefusal(listError));
        Assert.Equal("Konteynerler yalnızca Linux cihazlarda okunur.", DeviceContainers.ListError(listError));
        var actionError = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceContainerActionAsync("tok", DeviceId, "system", C("a1", "wc"), ContainerAction.Stop));
        Assert.Equal("WECOMMANDER'ın kendi konteynerleri korunur.", DeviceContainers.ActionError(actionError));

        // ok:false on a 200 is still a failure, with the device's sentence.
        var soft = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":true,"data":{"ok":false,"error":"no such container"}}"""))), "https://wecommander.app");
        var refused = await Assert.ThrowsAsync<GatewayException>(() => soft.DeviceContainerActionAsync("tok", DeviceId, "system", C("a1", "wc"), ContainerAction.Start));
        Assert.Equal("no such container", DeviceContainers.ActionError(refused));
        // A reply without daemons or text is an error, not an empty screen.
        var odd = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, "{}"))), "https://wecommander.app");
        await Assert.ThrowsAsync<GatewayException>(() => odd.DeviceContainersAsync("tok", DeviceId));
        await Assert.ThrowsAsync<GatewayException>(() => odd.DeviceContainerLogsAsync("tok", DeviceId, "system", "a1", 300));
    }
}
