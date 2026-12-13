using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class EndpointsTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-12T12:00:00Z");

    private static EndpointCheck Check(string id, string name, string state) => new() { Id = id, Name = name, State = state };

    // ---- parsing ----

    [Fact]
    public void ReadsTheListWithResultsStatesAndAlerts()
    {
        var list = EndpointJson.List("""
            {"checks":[
              {"id":"c1","name":"Site","kind":"http","target":"https://example.com/health","via":{"kind":"gateway"},
               "intervalSeconds":300,"timeoutMs":10000,"enabled":true,
               "http":{"method":"HEAD","expectStatus":204,"contains":"ok","followRedirects":false},"tlsWarnDays":14,
               "createdAt":"2026-12-01T00:00:00.000Z","updatedAt":"2026-12-02T00:00:00.000Z",
               "last":{"checkId":"c1","at":"2026-12-12T11:59:00.000Z","ok":true,"latencyMs":182,"status":204,
                       "tlsExpiresAt":"2027-01-23T12:00:00.000Z","tlsIssuer":"R11","tlsSubject":"CN=example.com"},
               "state":"up","uptime24h":0.995,"openAlert":null,"mutedUntil":"2026-12-12T20:00:00.000Z","muteId":"m1"},
              {"id":"c2","name":"DB","kind":"tcp","target":"10.0.0.5:5432","via":{"kind":"device","id":"d-1"},
               "intervalSeconds":60,"timeoutMs":3000,"enabled":false,"tlsWarnDays":14,
               "last":{"checkId":"c2","at":"2026-12-12T11:00:00.000Z","ok":false,"latencyMs":null,"error":"timeout"},
               "state":"paused","uptime24h":null,"openAlert":{"id":"a1","rule":"endpoint_down","severity":"critical"}},
              {"id":"c3","name":"Cert","kind":"tls","target":"example.com","via":{"kind":"gateway"},
               "http":{"method":"GET","expectStatus":"2xx-3xx","followRedirects":true},"last":null,"state":"unknown"}
            ]}
            """)!;
        Assert.Equal(3, list.Checks.Count);
        var site = list.Checks[0];
        Assert.Equal("HEAD", site.Http!.Method);
        Assert.Equal("204", site.Http.ExpectStatus);
        Assert.False(site.Http.FollowRedirects);
        Assert.Equal(182, site.Last!.LatencyMs);
        Assert.Equal("R11", site.Last.TlsIssuer);
        Assert.Equal(0.995, site.Uptime24h);
        Assert.Null(site.OpenAlert);
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T20:00:00Z"), site.MutedUntil);
        Assert.Equal("m1", site.MuteId);
        Assert.True(site.IsMuted(Now));
        Assert.False(site.IsMuted(DateTimeOffset.Parse("2026-12-12T20:00:01Z")));
        var db = list.Checks[1];
        Assert.True(db.Via.IsDevice);
        Assert.Equal("d-1", db.Via.Id);
        Assert.False(db.Enabled);
        Assert.Null(db.Last!.LatencyMs);
        Assert.Equal("timeout", db.Last.Error);
        Assert.Equal("endpoint_down", db.OpenAlert!.Rule);
        Assert.Null(db.Uptime24h);
        Assert.Null(db.MutedUntil);
        Assert.False(db.IsMuted(Now));
        Assert.Equal("2xx-3xx", list.Checks[2].Http!.ExpectStatus);
        Assert.Null(list.Checks[2].Last);
        Assert.Equal(Endpoints.DefaultInterval, list.Checks[2].IntervalSeconds);

        var results = EndpointJson.Results("""
            {"results":[{"checkId":"c1","at":"2026-12-12T11:59:00.000Z","ok":false,"latencyMs":3200.5,"status":503,"error":"unexpected_status"}]}
            """)!;
        var r = Assert.Single(results.Results);
        Assert.Equal(503, r.Status);
        Assert.Equal(3200.5, r.LatencyMs);
        Assert.Equal("Başarısız · 3201 ms · HTTP 503 · Beklenmeyen HTTP durumu", Endpoints.ResultSummary(r));

        var one = EndpointJson.Result(JsonNode.Parse("""{"ok":true,"latencyMs":12,"status":200}"""));
        Assert.True(one!.Ok);
        Assert.Null(one.At);
    }

    // ---- order and texts ----

    [Fact]
    public void ListsDownFirstThenByName()
    {
        var ordered = Endpoints.Order([
            Check("1", "zeta", Endpoints.Up),
            Check("2", "beta", Endpoints.Down),
            Check("3", "Alpha", Endpoints.Paused),
            Check("4", "alpha", Endpoints.Down),
            Check("5", "gamma", Endpoints.Unknown),
        ]);
        Assert.Equal(["4", "2", "3", "5", "1"], ordered.Select(c => c.Id));
    }

    [Fact]
    public void TextsForStatesUptimeLatencyAndTls()
    {
        Assert.Equal("Erişilebilir", Endpoints.StateText("up"));
        Assert.Equal("Erişilemiyor", Endpoints.StateText("down"));
        Assert.Equal("Duraklatıldı", Endpoints.StateText("paused"));
        Assert.Equal("Henüz bilinmiyor", Endpoints.StateText("unknown"));
        Assert.Equal("%100", Endpoints.UptimeText(1));
        Assert.Equal("%99,5", Endpoints.UptimeText(0.995));
        Assert.Equal("%99,9", Endpoints.UptimeText(0.9999));
        Assert.Equal("%0", Endpoints.UptimeText(0));
        Assert.Equal("—", Endpoints.UptimeText(null));
        Assert.Equal("183 ms", Endpoints.LatencyText(182.5));
        Assert.Equal("—", Endpoints.LatencyText(null));
        Assert.Equal("Her dakika", Endpoints.IntervalText(60));
        Assert.Equal("5 dakikada bir", Endpoints.IntervalText(300));
        Assert.Equal("Saatte bir", Endpoints.IntervalText(3600));
        Assert.Equal(42, Endpoints.TlsDaysLeft(new() { TlsExpiresAt = Now.AddDays(42.5) }, Now));
        Assert.Equal("TLS: 42 gün kaldı", Endpoints.TlsText(new() { TlsExpiresAt = Now.AddDays(42.5) }, Now));
        Assert.Equal("TLS: süresi doldu", Endpoints.TlsText(new() { TlsExpiresAt = Now.AddHours(-1) }, Now));
        Assert.Null(Endpoints.TlsText(new() { Ok = true }, Now));
        Assert.Equal("Sertifika güvenilir değil", Endpoints.ResultErrorText("tls_untrusted"));
        Assert.Equal("weird_thing", Endpoints.ResultErrorText("weird_thing"));
        Assert.Equal("En çok 50 uç nokta eklenebilir.", Endpoints.SaveErrorText("limit_reached", null));
        Assert.Equal("Geçersiz alan: Hedef", Endpoints.SaveErrorText("invalid_check", "target"));
        Assert.StartsWith("Hedef herkese açık değil", Endpoints.SaveErrorText("target_not_public", null));
    }

    // ---- validation and request bodies ----

    [Fact]
    public void TargetsFollowTheKind()
    {
        Assert.True(Endpoints.TargetValid("http", "https://example.com/health"));
        Assert.True(Endpoints.TargetValid("http", "http://10.0.0.5:8080/"));
        Assert.False(Endpoints.TargetValid("http", "ftp://example.com"));
        Assert.False(Endpoints.TargetValid("http", "example.com"));
        Assert.True(Endpoints.TargetValid("tcp", "db.example.com:5432"));
        Assert.True(Endpoints.TargetValid("tcp", "[::1]:22"));
        Assert.False(Endpoints.TargetValid("tcp", "db.example.com"));
        Assert.False(Endpoints.TargetValid("tcp", "db.example.com:70000"));
        Assert.True(Endpoints.TargetValid("tls", "example.com"));
        Assert.True(Endpoints.TargetValid("tls", "example.com:8443"));
        Assert.False(Endpoints.TargetValid("tls", "https://example.com"));
        Assert.False(Endpoints.TargetValid("tls", "exa mple.com"));
        Assert.True(Endpoints.ExpectValid("2xx-3xx"));
        Assert.True(Endpoints.ExpectValid("301"));
        Assert.False(Endpoints.ExpectValid("700"));
        Assert.False(Endpoints.ExpectValid("4xx"));
    }

    [Fact]
    public void DraftValidates()
    {
        Assert.Null(new EndpointDraft { Name = "Site", Target = "https://example.com" }.Validate());
        Assert.Equal("Bir ad yaz.", new EndpointDraft { Target = "https://example.com" }.Validate());
        Assert.Equal("Hedefi yaz.", new EndpointDraft { Name = "x" }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Kind = "tcp", Target = "db" }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Target = "https://e.com", TimeoutMs = 500 }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Target = "https://e.com", IntervalSeconds = 120 }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Target = "https://e.com", TlsWarnDays = 91 }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Target = "https://e.com", Contains = new string('a', 201) }.Validate());
        Assert.NotNull(new EndpointDraft { Name = "x", Target = "https://e.com", ViaDeviceId = "" }.Validate());
        // HTTP options do not matter for TCP.
        Assert.Null(new EndpointDraft { Name = "x", Kind = "tcp", Target = "db:5432", ExpectStatus = "nope" }.Validate());
    }

    [Fact]
    public void HttpBodyCarriesTheHttpOptions()
    {
        var body = new EndpointDraft
        {
            Name = " Site ",
            Kind = "http",
            Target = " https://example.com/health ",
            IntervalSeconds = 60,
            TimeoutMs = 5000,
            Method = "HEAD",
            ExpectStatus = "204",
            Contains = "ok",
            FollowRedirects = false,
            TlsWarnDays = 21,
        }.ToJson();
        Assert.Equal(
            """{"name":"Site","kind":"http","target":"https://example.com/health","via":{"kind":"gateway"},"intervalSeconds":60,"timeoutMs":5000,"enabled":true,"tlsWarnDays":21,"http":{"method":"HEAD","expectStatus":204,"followRedirects":false,"contains":"ok"}}""",
            body.ToJsonString());
        var range = new EndpointDraft { Name = "a", Target = "https://a.b", ExpectStatus = "2xx-3xx" }.ToJson();
        Assert.Equal("2xx-3xx", range["http"]!["expectStatus"]!.GetValue<string>());
        Assert.Null(range["http"]!["contains"]);
    }

    [Fact]
    public void TcpBodyOnADeviceHasNoHttp()
    {
        var body = new EndpointDraft { Name = "DB", Kind = "tcp", Target = "10.0.0.5:5432", ViaDeviceId = "d-1", Enabled = false }.ToJson();
        Assert.Equal(
            """{"name":"DB","kind":"tcp","target":"10.0.0.5:5432","via":{"kind":"device","id":"d-1"},"intervalSeconds":300,"timeoutMs":10000,"enabled":false,"tlsWarnDays":14}""",
            body.ToJsonString());
        Assert.Equal("""{"enabled":false}""", Endpoints.EnabledBody(false).ToJsonString());
    }

    [Fact]
    public void DraftRoundTripsACheck()
    {
        var check = EndpointJson.List("""
            {"checks":[{"id":"c1","name":"Site","kind":"http","target":"https://e.com","via":{"kind":"device","id":"d-1"},
              "intervalSeconds":900,"timeoutMs":2000,"enabled":true,"http":{"method":"GET","expectStatus":200,"followRedirects":true},"tlsWarnDays":7}]}
            """)!.Checks[0];
        var draft = EndpointDraft.From(check);
        Assert.Equal("d-1", draft.ViaDeviceId);
        Assert.Equal("200", draft.ExpectStatus);
        Assert.Equal(900, draft.IntervalSeconds);
        Assert.Equal(200, draft.ToJson()["http"]!["expectStatus"]!.GetValue<int>());
    }

    [Fact]
    public void PathsAndIds()
    {
        Assert.Equal("/api/endpoint-checks/7b0c1d2e-0000-4000-8000-000000000001/results?hours=24",
            Endpoints.ResultsPath("7b0c1d2e-0000-4000-8000-000000000001"));
        Assert.Equal("/api/endpoint-checks/abc/results?hours=168", Endpoints.ResultsPath("abc", 1000));
        Assert.Equal("/api/endpoint-checks/abc/run", Endpoints.RunPath("abc"));
        Assert.Throws<GatewayException>(() => Endpoints.CheckPath("../alerts"));
        Assert.Throws<GatewayException>(() => Endpoints.CheckPath(""));
    }

    [Fact]
    public void ViaDevicesAreOnlineAgents()
    {
        var devices = Endpoints.ViaDevices([
            new Device { Id = "b", Name = "web", Online = true },
            new Device { Id = "a", Name = "Api", Online = true },
            new Device { Id = "c", Name = "old", Online = false },
            new Device { Id = "d", Name = "gone", Online = true, RevokedAt = Now },
        ]);
        Assert.Equal(["a", "b"], devices.Select(d => d.Id));
    }

    // ---- alerts ----

    private static AlertItem Alert(string rule, double? value, string? targetKind = null) => new()
    {
        Id = "a1",
        Rule = rule,
        Subject = "c1",
        TargetName = "Site",
        Value = value,
        TargetKind = targetKind,
    };

    [Fact]
    public void EndpointAlertTextsAndDestination()
    {
        Assert.Equal("Uç nokta erişilemiyor: Site", Alerts.RuleText(Alert("endpoint_down", null)));
        Assert.Equal("Uç nokta yavaş: Site (3412 ms)", Alerts.RuleText(Alert("endpoint_slow", 3411.6)));
        Assert.Equal("TLS sertifikası 9 gün içinde bitiyor: Site", Alerts.RuleText(Alert("tls_expiry", 9)));
        Assert.Equal("TLS sertifikasının süresi doldu: Site", Alerts.RuleText(Alert("tls_expiry", 0)));
        Assert.Equal("TLS sertifikasının süresi doldu: Site", Alerts.RuleText(Alert("tls_expiry", -3)));
        Assert.Equal("Erişilemeyen uç nokta", Alerts.RuleName("endpoint_down"));
        Assert.Equal(AlertDestination.Endpoint, Alerts.Destination(Alert("endpoint_slow", 1)));
        Assert.True(Alert("tls_expiry", 1).IsEndpoint);
        Assert.True(Alert("endpoint_future_rule", 1, "endpoint").IsEndpoint);
        Assert.Equal(AlertDestination.Endpoint, Alerts.Destination(Alert("endpoint_future_rule", 1, "endpoint")));
        Assert.False(Alert("disk_full", 90).IsEndpoint);
        Assert.Equal(AlertDestination.Monitor, Alerts.Destination(Alert("disk_full", 90)));

        var item = AlertJson.Item("""
            {"id":"a1","deviceId":null,"sshTargetId":null,"targetName":"Site","targetKind":"endpoint","rule":"endpoint_down","subject":"c1",
             "severity":"critical","state":"open","openedAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:00:00.000Z","value":null,"message":""}
            """)!;
        Assert.True(item.IsEndpoint);
        Assert.Equal("c1", item.Subject);
        Assert.Equal("Site", item.Name);

        // The gateway names the check in endpointCheckId; a rule this app does not know still opens the check.
        var named = AlertJson.Item("""
            {"id":"a2","deviceId":null,"sshTargetId":null,"endpointCheckId":"c9","targetName":"API","rule":"endpoint_new","subject":"c9",
             "severity":"warning","state":"open","openedAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:00:00.000Z","value":null,"message":"yeni"}
            """)!;
        Assert.True(named.IsEndpoint);
        Assert.Equal("c9", named.EndpointId);
        Assert.Equal(AlertDestination.Endpoint, Alerts.Destination(named));
    }
}
