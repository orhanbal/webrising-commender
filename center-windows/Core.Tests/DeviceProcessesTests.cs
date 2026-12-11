using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Süreçler screen: reading the reply, search, order, texts and the two gateway calls.</summary>
public class DeviceProcessesTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    private static readonly DateTimeOffset Now = new(2026, 12, 10, 12, 0, 0, TimeSpan.Zero);

    private static DeviceProcess P(long pid, string name, double? cpu = null, ulong? memory = null, string? user = null, long? start = 1_700_000_000) =>
        new(pid, name, null, cpu, memory, user, start);

    [Fact]
    public void ReadsTheReplyAndToleratesMissingFields()
    {
        var json = JsonNode.Parse("""
        {"cpuSampleMs":250,"observedAt":"2026-12-10T11:59:58Z","items":[
          {"pid":1234,"name":"node","exe":"/usr/bin/node","cpu":12.5,"memory":104857600,"user":"www","startTime":1765367000},
          {"pid":55,"name":"","exe":"C:\\Windows\\System32\\svchost.exe","cpu":0,"memory":0,"user":null,"startTime":1765360000},
          {"pid":77,"exe":null},
          {"name":"no pid"},
          {"pid":"x"},
          {"pid":-3,"name":"bad"},
          {"pid":88,"name":"str","cpu":"3.5","memory":"2048","startTime":"1765367100","user":"  "},
          {"pid":99,"name":"over","cpu":140}
        ]}
        """);
        var list = DeviceProcesses.Parse(json)!;
        Assert.Equal(250, list.CpuSampleMs);
        Assert.Equal(new DateTimeOffset(2026, 12, 10, 11, 59, 58, TimeSpan.Zero), list.ObservedAt);
        Assert.Equal([1234L, 55, 77, 88, 99], list.Items.Select(p => p.Pid));
        var node = list.Items[0];
        Assert.Equal("node", node.Name);
        Assert.Equal("/usr/bin/node", node.Exe);
        Assert.Equal(12.5, node.Cpu);
        Assert.Equal(104857600UL, node.Memory);
        Assert.Equal("www", node.User);
        Assert.Equal(1765367000, node.StartTime);
        Assert.True(node.CanEnd);
        // Name from the executable; a real 0 stays 0.
        Assert.Equal("svchost.exe", list.Items[1].Name);
        Assert.Equal(0, list.Items[1].Cpu);
        Assert.Null(list.Items[1].User);
        // Missing values stay unknown, never a false 0; no start time: it cannot be ended.
        var bare = list.Items[2];
        Assert.Equal("", bare.Name);
        Assert.Null(bare.Cpu);
        Assert.Null(bare.Memory);
        Assert.Null(bare.StartTime);
        Assert.False(bare.CanEnd);
        Assert.Equal(3.5, list.Items[3].Cpu);
        Assert.Equal(2048UL, list.Items[3].Memory);
        Assert.Equal(1765367100, list.Items[3].StartTime);
        Assert.Null(list.Items[3].User);
        Assert.Equal(100, list.Items[4].Cpu);
    }

    [Fact]
    public void NoItemsListIsNotAnEmptyList()
    {
        Assert.Null(DeviceProcesses.Parse(JsonNode.Parse("""{"ok":false,"error":"x"}""")));
        Assert.Null(DeviceProcesses.Parse(null));
        var empty = DeviceProcesses.Parse(JsonNode.Parse("""{"items":[]}"""))!;
        Assert.Empty(empty.Items);
        Assert.Null(empty.CpuSampleMs);
        Assert.Null(empty.ObservedAt);
    }

    [Fact]
    public void SortsByCpuMemoryOrName()
    {
        var items = new[]
        {
            P(10, "beta", cpu: 5, memory: 300),
            P(11, "Alpha", cpu: 50, memory: 100),
            P(12, "gamma", cpu: null, memory: null),
            P(13, "delta", cpu: 5, memory: 900),
        };
        Assert.Equal([11L, 13, 10, 12], DeviceProcesses.Sort(items, DeviceProcessOrder.Cpu).Select(p => p.Pid));
        Assert.Equal([13L, 10, 11, 12], DeviceProcesses.Sort(items, DeviceProcessOrder.Memory).Select(p => p.Pid));
        Assert.Equal([11L, 10, 13, 12], DeviceProcesses.Sort(items, DeviceProcessOrder.Name).Select(p => p.Pid));
        Assert.Equal(DeviceProcessOrder.Cpu, DeviceProcesses.ParseOrder(null));
        foreach (var order in Enum.GetValues<DeviceProcessOrder>())
            Assert.Equal(order, DeviceProcesses.ParseOrder(DeviceProcesses.OrderKey(order)));
    }

    [Fact]
    public void SearchesNameUserAndPidCaseInsensitive()
    {
        var items = new[] { P(1234, "Postgres", user: "postgres"), P(42, "nginx", user: "WWW-data"), P(512, "node", user: null) };
        Assert.Equal([1234L], DeviceProcesses.Filter(items, "POSTG").Select(p => p.Pid));
        Assert.Equal([42L], DeviceProcesses.Filter(items, "www").Select(p => p.Pid));
        Assert.Equal([1234L, 512], DeviceProcesses.Filter(items, "12").Select(p => p.Pid));
        Assert.Equal(3, DeviceProcesses.Filter(items, "  ").Count());
        Assert.Empty(DeviceProcesses.Filter(items, "zzz"));
        Assert.Equal([42L], DeviceProcesses.View(items, "n", DeviceProcessOrder.Name).Where(p => p.Pid == 42).Select(p => p.Pid));
    }

    [Fact]
    public void FormatsTheCells()
    {
        var inv = CultureInfo.InvariantCulture;
        Assert.Equal("%12.5", DeviceProcesses.Cpu(12.5, inv));
        Assert.Equal("%0.0", DeviceProcesses.Cpu(0, inv));
        Assert.Equal("—", DeviceProcesses.Cpu(null, inv));
        Assert.Equal("—", DeviceProcesses.Memory(null));
        Assert.Equal("100 MB", DeviceProcesses.Memory(104857600));
        Assert.Equal("—", DeviceProcesses.User(null));
        Assert.Equal("root", DeviceProcesses.User("root"));
        var unix = Now.ToUnixTimeSeconds();
        Assert.Equal("az önce", DeviceProcesses.Started(unix - 20, Now));
        Assert.Equal("az önce", DeviceProcesses.Started(unix + 30, Now));
        Assert.Equal("5 dk önce", DeviceProcesses.Started(unix - 300, Now));
        Assert.Equal("3 sa önce", DeviceProcesses.Started(unix - 3 * 3600 - 60, Now));
        Assert.Equal("—", DeviceProcesses.Started(null, Now));
        Assert.Equal("—", DeviceProcesses.Started(long.MaxValue, Now));
        // Older than a day: a date, not "x gün önce".
        Assert.DoesNotContain("önce", DeviceProcesses.Started(unix - 3 * 86400, Now));
        Assert.Equal("42 süreç", DeviceProcesses.Count(42, 42));
        Assert.Equal("8 / 42 süreç", DeviceProcesses.Count(8, 42));
        Assert.Equal("web-01 · Süreçler", DeviceProcesses.Title("web-01"));
        Assert.Equal("node (PID 1234) ve alt süreçleri sonlandırılsın mı?", DeviceProcesses.ConfirmEnd(P(1234, "node")));
    }

    [Fact]
    public void KillBodyCarriesThePidStartTimeAndName()
    {
        var body = DeviceProcesses.KillBody(P(1234, "node", start: 1765367000));
        Assert.Equal("""{"pid":1234,"startTime":1765367000,"name":"node"}""", body.ToJsonString());
        Assert.False(P(1, "init").CanEnd);
        Assert.False(P(500, "x", start: null).CanEnd);
    }

    [Fact]
    public void ErrorsSayWhatHappened()
    {
        var offline = new GatewayException(GatewayErrorKind.Http, 409, "device_offline", "device offline");
        Assert.Equal("Cihaz çevrimdışı; süreçler okunamıyor.", DeviceProcesses.ListError(offline));
        var reused = new GatewayException(GatewayErrorKind.Http, 422, "process 1234 is no longer the one that was listed", "x");
        Assert.Equal("Süreç sonlandırılamadı: process 1234 is no longer the one that was listed", DeviceProcesses.EndError(reused));
        Assert.Equal("Bunun için yönetici veya sahip rolü gerekir", DeviceProcesses.EndError(new GatewayException(GatewayErrorKind.Http, 403, "forbidden", "f")));
        Assert.Equal("Süreçler okunamadı: boom", DeviceProcesses.ListError(new InvalidOperationException("boom")));
        Assert.False(string.IsNullOrWhiteSpace(DeviceProcesses.EndError(new GatewayException(GatewayErrorKind.Http, 500, "", ""))));
    }

    private sealed class FakeHandler(Func<HttpRequestMessage, (HttpStatusCode, string)> respond) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Auth, string? Body)> Calls { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Calls.Add((request.Method, request.RequestUri!.ToString(), request.Headers.Authorization?.ToString(), body));
            var (status, json) = respond(request);
            return new HttpResponseMessage(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task ListsAndEndsOverTheGateway()
    {
        var handler = new FakeHandler(r => r.Method == HttpMethod.Get
            ? (HttpStatusCode.OK, """{"items":[{"pid":1234,"name":"node","cpu":1,"memory":10,"user":"u","startTime":1765367000}],"cpuSampleMs":250,"observedAt":"2026-12-10T12:00:00Z"}""")
            : (HttpStatusCode.OK, """{"ok":true,"data":{"ended":1}}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var list = await gateway.DeviceProcessesAsync("tok", DeviceId);
        Assert.Single(list.Items);
        await gateway.EndDeviceProcessAsync("tok", DeviceId, list.Items[0]);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/processes", handler.Calls[0].Url);
        Assert.Equal("Bearer tok", handler.Calls[0].Auth);
        Assert.Equal(HttpMethod.Post, handler.Calls[1].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/processes/kill", handler.Calls[1].Url);
        Assert.Equal("""{"pid":1234,"startTime":1765367000,"name":"node"}""", handler.Calls[1].Body);
    }

    [Fact]
    public async Task FailuresKeepTheServerText()
    {
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Get
            ? (HttpStatusCode.Conflict, """{"error":"device_offline"}""")
            : (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"process 1234 is no longer the one that was listed"}""")
        )), "https://wecommander.app");
        var offline = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceProcessesAsync("tok", DeviceId));
        Assert.Equal("device_offline", offline.Code);
        var reused = await Assert.ThrowsAsync<GatewayException>(() => gateway.EndDeviceProcessAsync("tok", DeviceId, P(1234, "node")));
        Assert.Contains("no longer the one that was listed", DeviceProcesses.EndError(reused));
        // A reply without items is an error, not an empty list.
        var odd = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, "{}"))), "https://wecommander.app");
        await Assert.ThrowsAsync<GatewayException>(() => odd.DeviceProcessesAsync("tok", DeviceId));
        // ok:false on a 200 is still a failure.
        var soft = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":false,"error":"denied by policy"}"""))), "https://wecommander.app");
        var denied = await Assert.ThrowsAsync<GatewayException>(() => soft.EndDeviceProcessAsync("tok", DeviceId, P(1234, "node")));
        Assert.Equal("denied by policy", denied.Code);
    }

    [Fact]
    public async Task AnOldAgentRefusalShowsTheServersSentence()
    {
        const string sentence = "Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin.";
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(_ =>
            (HttpStatusCode.UnprocessableEntity, $$"""{"ok":false,"error":"agent_update_required","message":"{{sentence}}"}"""))), "https://wecommander.app");
        var refused = await Assert.ThrowsAsync<GatewayException>(() => gateway.EndDeviceProcessAsync("tok", DeviceId, P(1234, "node")));
        Assert.Equal("agent_update_required", refused.Code);
        Assert.Equal(sentence, DeviceProcesses.EndError(refused));
        // Without a message: still a sentence, never the code.
        var bare = new GatewayException(GatewayErrorKind.Http, 422, "agent_update_required", "x");
        Assert.DoesNotContain("agent_update_required", DeviceProcesses.EndError(bare));
        // Any other 422: the message when present, else the error.
        var withMessage = new GatewayException(GatewayErrorKind.Http, 422, "kill_failed", "x", "Permission denied");
        Assert.Equal("Süreç sonlandırılamadı: Permission denied", DeviceProcesses.EndError(withMessage));
        Assert.Equal("Süreçler okunamadı: Permission denied", DeviceProcesses.ListError(withMessage));
        Assert.Equal("Süreç sonlandırılamadı: kill_failed", DeviceProcesses.EndError(new GatewayException(GatewayErrorKind.Http, 422, "kill_failed", "x")));
        Assert.False(string.IsNullOrWhiteSpace(DeviceProcesses.OldAgentHint));
    }
}
