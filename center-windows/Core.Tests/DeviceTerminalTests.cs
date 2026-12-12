using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Terminal screen: replies, poll pace, the keystroke queue and the gateway calls.</summary>
public class DeviceTerminalTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    private const string SessionId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    private const string TargetId = "ssh-0123456789abcdef01234567";
    private static readonly DateTimeOffset T0 = new(2026, 12, 12, 9, 0, 0, TimeSpan.Zero);

    [Fact]
    public void ReadsTheReplies()
    {
        Assert.Equal(SessionId, DeviceTerminal.ParseStart(JsonNode.Parse($$"""{"sessionId":"{{SessionId.ToUpperInvariant()}}"}""")));
        Assert.Null(DeviceTerminal.ParseStart(JsonNode.Parse("""{"sessionId":"nope"}""")));
        var chunk = DeviceTerminal.ParseChunk(JsonNode.Parse("""{"text":"hi","dataBase64":"aGk=","remainingBytes":10,"promptDetected":true}"""))!;
        Assert.True(chunk.HasOutput);
        Assert.Equal(10, chunk.RemainingBytes);
        Assert.True(chunk.PromptDetected);
        Assert.Equal("aGk=", chunk.OutputBase64);
        var textOnly = DeviceTerminal.ParseChunk(JsonNode.Parse("""{"text":"hi"}"""))!;
        Assert.Equal("aGk=", textOnly.OutputBase64);
        var empty = DeviceTerminal.ParseChunk(JsonNode.Parse("""{"text":"","dataBase64":"","remainingBytes":0}"""))!;
        Assert.False(empty.HasOutput);
        Assert.Null(empty.OutputBase64);
    }

    [Fact]
    public void ClampsTheSize()
    {
        Assert.Equal((10, 5), DeviceTerminal.Clamp(1, 1));
        Assert.Equal((500, 300), DeviceTerminal.Clamp(900, 900));
        Assert.Equal("""{"cols":120,"rows":40}""", DeviceTerminal.SizeBody(120, 40).ToJsonString());
        Assert.Equal("Terminal — web-01", DeviceTerminal.Title("web-01"));
    }

    [Fact]
    public void PollsFastWhileOutputComesThenBacksOff()
    {
        var pacer = new TerminalPollPacer(T0);
        var output = new TerminalChunk("x", "eA==", 0, false);
        var more = new TerminalChunk("x", "eA==", 5, false);
        var nothing = new TerminalChunk("", "", 0, false);
        Assert.Equal(TimeSpan.Zero, pacer.Next(more, T0));
        Assert.Equal(TerminalPollPacer.Fast, pacer.Next(output, T0.AddSeconds(1)));
        Assert.Equal(TerminalPollPacer.Fast, pacer.Next(nothing, T0.AddSeconds(10)));
        Assert.Equal(TerminalPollPacer.Slow, pacer.Next(nothing, T0.AddSeconds(11)));
        Assert.Equal(TerminalPollPacer.Slow, pacer.Next(null, T0.AddSeconds(20)));
        // Typing speeds it up again.
        pacer.Activity(T0.AddSeconds(30));
        Assert.Equal(TerminalPollPacer.Fast, pacer.Next(nothing, T0.AddSeconds(31)));
        Assert.Equal(TerminalPollPacer.Fast, pacer.Next(output, T0.AddSeconds(45)));
    }

    [Fact]
    public void KnowsWhenTheShellIsGone()
    {
        Assert.True(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 422, "terminal session not found", "x")));
        Assert.True(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 422, "x", "x", "The shell exited")));
        Assert.False(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 404, "device_not_found", "x")));
        Assert.False(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 422, "approval_required", "x")));
        Assert.False(DeviceTerminal.IsSessionGone(new InvalidOperationException("not found")));
        Assert.Equal("Cihaz çevrimdışı.", DeviceTerminal.Error(new GatewayException(GatewayErrorKind.Http, 409, "device_offline", "x")));
    }

    [Fact]
    public async Task CoalescesKeystrokesAndSendsInOrderOneAtATime()
    {
        var sent = new List<string>();
        var inFlight = 0;
        var maxInFlight = 0;
        var gate = new TaskCompletionSource();
        var first = true;
        var coalesce = new TaskCompletionSource();
        var queue = new TerminalInputQueue(async bytes =>
        {
            maxInFlight = Math.Max(maxInFlight, ++inFlight);
            sent.Add(Encoding.UTF8.GetString(bytes));
            if (first) { first = false; await gate.Task; }
            inFlight--;
        }, delay: _ => coalesce.Task);
        queue.Add("l");
        queue.Add("s");
        Assert.Empty(sent); // still within the coalescing wait
        coalesce.SetResult();
        for (var i = 0; i < 200 && sent.Count == 0; i++) await Task.Delay(5);
        Assert.Equal(["ls"], sent);
        // Typed while the first request is in flight: waits behind it, as one.
        queue.Add(" -");
        queue.Add("la\r");
        Assert.Single(sent);
        gate.SetResult();
        await queue.Idle;
        Assert.Equal(["ls", " -la\r"], sent);
        Assert.Equal(1, maxInFlight);
    }

    [Fact]
    public async Task SplitsLargePastesAndStopsOnFailure()
    {
        var sizes = new List<int>();
        var queue = new TerminalInputQueue(bytes => { sizes.Add(bytes.Length); return Task.CompletedTask; }, TimeSpan.Zero);
        queue.Add(new byte[TerminalInputQueue.MaxBytes * 2 + 5]);
        await queue.Idle;
        Assert.Equal([TerminalInputQueue.MaxBytes, TerminalInputQueue.MaxBytes, 5], sizes);
        Assert.True(Convert.ToBase64String(new byte[TerminalInputQueue.MaxBytes]).Length <= 64 * 1024);

        Exception? failed = null;
        var failing = new TerminalInputQueue(_ => throw new InvalidOperationException("boom"), TimeSpan.Zero);
        failing.Failed += e => failed = e;
        failing.Add("x");
        await failing.Idle;
        Assert.Equal("boom", failed?.Message);

        var closed = new List<int>();
        var after = new TerminalInputQueue(b => { closed.Add(b.Length); return Task.CompletedTask; }, TimeSpan.Zero);
        after.Close();
        after.Add("x");
        await after.Idle;
        Assert.Empty(closed);
    }

    private sealed class FakeHandler(Func<HttpRequestMessage, (HttpStatusCode, string)> respond) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Body)> Calls { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Calls.Add((request.Method, request.RequestUri!.AbsoluteUri, body));
            var (status, json) = respond(request);
            return new HttpResponseMessage(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task CallsTheGatewayRoutes()
    {
        var handler = new FakeHandler(r => r.Method == HttpMethod.Post && r.RequestUri!.AbsolutePath.EndsWith("/terminal")
            ? (HttpStatusCode.OK, $$"""{"sessionId":"{{SessionId}}"}""")
            : r.Method == HttpMethod.Get
                ? (HttpStatusCode.OK, """{"text":"$ ","dataBase64":"JCA=","remainingBytes":0,"promptDetected":true}""")
                : (HttpStatusCode.OK, """{"ok":true}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app");
        var sid = await gateway.DeviceTerminalStartAsync("tok", DeviceId, 120, 2);
        Assert.Equal(SessionId, sid);
        var chunk = await gateway.DeviceTerminalReadAsync("tok", DeviceId, sid);
        Assert.Equal("JCA=", chunk.DataBase64);
        await gateway.DeviceTerminalInputAsync("tok", DeviceId, sid, "ls\r"u8.ToArray());
        await gateway.DeviceTerminalResizeAsync("tok", DeviceId, sid, 100, 30);
        await gateway.DeviceTerminalStopAsync("tok", DeviceId, sid);
        var dev = $"https://wecommander.app/api/devices/{DeviceId}/terminal";
        Assert.Equal((HttpMethod.Post, dev, """{"cols":120,"rows":5}"""), handler.Calls[0]);
        Assert.Equal((HttpMethod.Get, $"{dev}/{SessionId}", (string?)null), handler.Calls[1]);
        Assert.Equal((HttpMethod.Post, $"{dev}/{SessionId}/input", """{"dataBase64":"bHMN"}"""), handler.Calls[2]);
        Assert.Equal((HttpMethod.Post, $"{dev}/{SessionId}/resize", """{"cols":100,"rows":30}"""), handler.Calls[3]);
        Assert.Equal((HttpMethod.Delete, $"{dev}/{SessionId}", (string?)null), handler.Calls[4]);

        var gone = new GatewayClient(new HttpClient(new FakeHandler(_ =>
            (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"terminal session not found"}"""))), "https://wecommander.app");
        var e = await Assert.ThrowsAsync<GatewayException>(() => gone.DeviceTerminalReadAsync("tok", DeviceId, SessionId));
        Assert.True(DeviceTerminal.IsSessionGone(e));
    }

    [Fact]
    public async Task AnSshServerUsesTheSameRoutesUnderItsTargetPath()
    {
        var handler = new FakeHandler(r => r.Method == HttpMethod.Post && r.RequestUri!.AbsolutePath.EndsWith("/terminal")
            ? (HttpStatusCode.OK, $$"""{"sessionId":"{{SessionId}}"}""")
            : r.Method == HttpMethod.Get
                ? (HttpStatusCode.OK, """{"text":"deploy@db:~$ ","dataBase64":"","remainingBytes":0,"promptDetected":false}""")
                : (HttpStatusCode.OK, """{"ok":true}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app");
        var ssh = DeviceSubject.Ssh(TargetId, "db");
        var sid = await gateway.TerminalStartAsync("tok", ssh, 80, 24);
        var chunk = await gateway.TerminalReadAsync("tok", ssh, sid);
        Assert.Equal("deploy@db:~$ ", chunk.Text);
        Assert.NotNull(chunk.OutputBase64);
        await gateway.TerminalInputAsync("tok", ssh, sid, "ls\r"u8.ToArray());
        await gateway.TerminalResizeAsync("tok", ssh, sid, 1000, 1);
        await gateway.TerminalStopAsync("tok", ssh, sid);
        var t = $"https://wecommander.app/api/ssh-targets/{TargetId}/terminal";
        Assert.Equal((HttpMethod.Post, t, """{"cols":80,"rows":24}"""), handler.Calls[0]);
        Assert.Equal((HttpMethod.Get, $"{t}/{SessionId}", (string?)null), handler.Calls[1]);
        Assert.Equal((HttpMethod.Post, $"{t}/{SessionId}/input", """{"dataBase64":"bHMN"}"""), handler.Calls[2]);
        Assert.Equal((HttpMethod.Post, $"{t}/{SessionId}/resize", """{"cols":500,"rows":5}"""), handler.Calls[3]);
        Assert.Equal((HttpMethod.Delete, $"{t}/{SessionId}", (string?)null), handler.Calls[4]);
    }

    [Fact]
    public async Task AnSshServerSaysItsOwnFailures()
    {
        var ssh = DeviceSubject.Ssh(TargetId, "db");
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Post && r.RequestUri!.AbsolutePath.EndsWith("/terminal")
            ? (HttpStatusCode.Forbidden, """{"error":"readonly_preset"}""")
            : r.Method == HttpMethod.Get
                ? (HttpStatusCode.Conflict, """{"error":"connector_offline"}""")
                : (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"terminal session not found"}"""))), "https://wecommander.app");

        var refused = await Assert.ThrowsAsync<GatewayException>(() => gateway.TerminalStartAsync("tok", ssh, 80, 24));
        Assert.True(DeviceSubject.IsReadOnlyRefusal(refused));
        Assert.Equal(DeviceSubject.ReadOnlyNote, DeviceTerminal.Error(refused, ssh));
        Assert.False(DeviceTerminal.IsSessionGone(refused));

        var offline = await Assert.ThrowsAsync<GatewayException>(() => gateway.TerminalReadAsync("tok", ssh, SessionId));
        Assert.Equal("Bu sunucuya bağlanan bilgisayar çevrimdışı.", DeviceTerminal.Error(offline, ssh));
        Assert.False(DeviceTerminal.IsSessionGone(offline));

        // The connector lost the shell (the app restarted): "Oturum kapandı.", as on a device.
        var gone = await Assert.ThrowsAsync<GatewayException>(() => gateway.TerminalInputAsync("tok", ssh, SessionId, [1]));
        Assert.True(DeviceTerminal.IsSessionGone(gone));
        Assert.True(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 404, "terminal session not found", "x")));
        Assert.True(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 404, "not_found", "x", "terminal session exited")));
        Assert.False(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 404, "not_found", "x")));
        Assert.False(DeviceTerminal.IsSessionGone(new GatewayException(GatewayErrorKind.Http, 404, "target_not_found", "x")));
        Assert.Equal("Bu sunucu bulunamadı ya da paylaşılmıyor.", DeviceTerminal.Error(new GatewayException(GatewayErrorKind.Http, 404, "not_found", "x"), ssh));
    }

    [Fact]
    public void TerminalIsForAdminsAndNeverOnAReadOnlyServer()
    {
        Assert.True(DeviceTerminal.MayOpen(DeviceSubject.Device(DeviceId, "web-01"), isAdmin: true));
        Assert.False(DeviceTerminal.MayOpen(DeviceSubject.Device(DeviceId, "web-01"), isAdmin: false));
        Assert.True(DeviceTerminal.MayOpen(DeviceSubject.Ssh(TargetId, "db", "approval"), isAdmin: true));
        Assert.False(DeviceTerminal.MayOpen(DeviceSubject.Ssh(TargetId, "db", "readonly"), isAdmin: true));
        Assert.False(DeviceTerminal.MayOpen(DeviceSubject.Ssh(TargetId, "db"), isAdmin: false));
    }
}
