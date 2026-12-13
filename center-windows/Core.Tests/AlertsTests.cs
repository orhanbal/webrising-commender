using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AlertsTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-12T12:00:00Z");

    private static AlertItem Item(string id, string rule = "disk_full", string state = "open", string severity = "warning",
        int openedMinutesAgo = 5, int updatedMinutesAgo = 5, double? value = 92, string subject = "", string? device = "d1",
        string? ssh = null, int? resolvedMinutesAgo = null) => new()
    {
        Id = id,
        DeviceId = device,
        SshTargetId = ssh,
        TargetName = "venture",
        Rule = rule,
        Subject = subject,
        Severity = severity,
        State = state,
        OpenedAt = Now.AddMinutes(-openedMinutesAgo),
        UpdatedAt = Now.AddMinutes(-updatedMinutesAgo),
        ResolvedAt = resolvedMinutesAgo is { } r ? Now.AddMinutes(-r) : null,
        Value = value,
    };

    private static AlertList List(string observed, params AlertItem[] items) => new() { Items = [.. items], ObservedAt = observed };

    // ---- parsing ----

    [Fact]
    public void ReadsTheGatewayShapes()
    {
        var list = AlertJson.List("""
            {"items":[{"id":"7b0c1d2e-0000-4000-8000-000000000001","deviceId":null,"sshTargetId":"ssh-0123456789abcdef01234567",
              "targetName":"db","rule":"service_failed","subject":"nginx.service","severity":"warning","state":"acknowledged",
              "openedAt":"2026-12-12T11:00:00.000Z","acknowledgedAt":"2026-12-12T11:05:00.000Z","acknowledgedBy":"a@b.c",
              "resolvedAt":null,"value":null,"message":"servis başarısız: nginx.service","updatedAt":"2026-12-12T11:05:00.000Z"}],
             "observedAt":"2026-12-12T12:00:00.000Z"}
            """)!;
        var item = Assert.Single(list.Items);
        Assert.Equal("ssh-0123456789abcdef01234567", item.SshTargetId);
        Assert.Null(item.DeviceId);
        Assert.Null(item.Value);
        Assert.True(item.IsOpen);
        Assert.Equal("a@b.c", item.AcknowledgedBy);
        Assert.Equal("2026-12-12T12:00:00.000Z", list.ObservedAt);

        var settings = AlertJson.Settings("""
            {"rules":[{"rule":"disk_full","severity":"critical","kind":"percent","enabled":true,"threshold":90,"clearBelow":85,"samples":2,"source":"default"},
                      {"rule":"offline","severity":"critical","kind":"state","enabled":false,"threshold":null,"clearBelow":null,"samples":2,"source":"workspace"}],
             "targets":[{"kind":"agent","deviceId":"d1","sshTargetId":null,"name":"venture","rules":[],"mutedUntil":"2026-12-12T13:00:00.000Z"}],
             "mutes":[{"id":"m1","deviceId":"d1","sshTargetId":null,"targetName":"venture","until":"2026-12-12T13:00:00.000Z","createdBy":"a@b.c"}],
             "workspaceMutedUntil":null,"preferences":{"push":true,"email":false,"minSeverity":"critical"},"canEdit":false}
            """)!;
        Assert.Equal(2, settings.Rules.Count);
        Assert.Null(settings.Rules[1].Threshold);
        Assert.False(settings.Rules[1].Enabled);
        Assert.Equal("critical", settings.Preferences.MinSeverity);
        Assert.False(settings.CanEdit);
        Assert.False(Assert.Single(settings.Mutes).IsWorkspace);
        Assert.Equal(Now.AddHours(1), settings.Targets[0].MutedUntil);
    }

    // ---- texts ----

    [Fact]
    public void RuleTextsComeFromRuleSubjectAndValue()
    {
        Assert.Equal("Disk %92 dolu", Alerts.RuleText(Item("a", value: 91.6)));
        Assert.Equal("İşlemci %95", Alerts.RuleText(Item("a", rule: "cpu_high", value: 95)));
        Assert.Equal("Bellek %90 dolu", Alerts.RuleText(Item("a", rule: "memory_high", value: 90.2)));
        Assert.Equal("Çevrimdışı", Alerts.RuleText(Item("a", rule: "offline", value: null)));
        Assert.Equal("Servis durdu: nginx.service", Alerts.RuleText(Item("a", rule: "service_failed", subject: "nginx.service")));
        Assert.Equal("Konteyner durdu: web", Alerts.RuleText(Item("a", rule: "container_down", subject: "web")));
        Assert.Equal("Zombi süreç: 25", Alerts.RuleText(Item("a", rule: "zombies", value: 25)));
        var unknown = Item("a", rule: "gpu_hot");
        unknown.Message = "gpu sıcak";
        Assert.Equal("gpu sıcak", Alerts.RuleText(unknown));
        Assert.Equal("Disk %? dolu", Alerts.RuleText(Item("a", value: null)));
    }

    [Fact]
    public void NotificationTextsAndDestinations()
    {
        var critical = Item("a", severity: "critical");
        Assert.Equal(("Kritik alarm · venture", "Disk %92 dolu"), Alerts.Notification(new(critical, AlertChange.Opened)));
        Assert.Equal(("venture: düzeldi", "Disk %92 dolu"), Alerts.Notification(new(critical, AlertChange.Resolved)));
        Assert.Equal(AlertDestination.Services, Alerts.Destination("service_failed"));
        Assert.Equal(AlertDestination.Containers, Alerts.Destination("container_down"));
        Assert.Equal(AlertDestination.Monitor, Alerts.Destination("disk_full"));
        Assert.Equal(AlertDestination.Monitor, Alerts.Destination("offline"));
        Assert.Equal("5 dk önce", Alerts.When(Item("a"), Now));
        Assert.Equal("8 saat", Alerts.MuteChoiceText(480));
        Assert.Equal("90 dk", Alerts.MuteChoiceText(90));
        Assert.Equal("Onaylandı", Alerts.StateText("acknowledged"));
        Assert.Equal("Kritik", Alerts.SeverityText("critical"));
    }

    // ---- order ----

    [Fact]
    public void OpenFirstCriticalFirstNewestFirstThenResolvedOfTheLastDay()
    {
        var items = new[]
        {
            Item("old-warning", openedMinutesAgo: 60),
            Item("new-warning", openedMinutesAgo: 1),
            Item("old-critical", severity: "critical", openedMinutesAgo: 120),
            Item("acked", state: "acknowledged", openedMinutesAgo: 30),
            Item("resolved-recent", state: "resolved", resolvedMinutesAgo: 10, updatedMinutesAgo: 10),
            Item("resolved-earlier", state: "resolved", resolvedMinutesAgo: 600, updatedMinutesAgo: 600),
            Item("resolved-old", state: "resolved", resolvedMinutesAgo: 25 * 60, updatedMinutesAgo: 25 * 60),
        };
        var ids = Alerts.Order(items, Now).Select(i => i.Id).ToList();
        Assert.Equal(["old-critical", "new-warning", "acked", "old-warning", "resolved-recent", "resolved-earlier"], ids);
        Assert.Equal(4, Alerts.OpenCount(items));
    }

    [Fact]
    public void OrderKeepsTheNewestVersionOfAnAlert()
    {
        var open = Item("a", updatedMinutesAgo: 5);
        var resolved = Item("a", state: "resolved", updatedMinutesAgo: 1, resolvedMinutesAgo: 1);
        var only = Assert.Single(Alerts.Order([open, resolved], Now));
        Assert.Equal("resolved", only.State);
    }

    // ---- poll diff ----

    [Fact]
    public void FirstReadIsTheBaselineThenNewAndResolvedAreAnnouncedOnce()
    {
        var poller = new AlertPoller();
        Assert.Equal("/api/alerts?state=open&limit=500", poller.NextPath());
        Assert.Empty(poller.Apply(List("2026-12-12T11:59:00.000Z", Item("a"), Item("b")), Now));
        Assert.Equal(2, poller.OpenCount);
        Assert.Equal("/api/alerts?state=all&limit=500&since=2026-12-12T11%3A59%3A00.000Z", poller.NextPath());

        // A new alert, and the 10 s overlap repeating "a" unchanged.
        var c = Item("c", updatedMinutesAgo: 0);
        var notices = poller.Apply(List("2026-12-12T12:00:00.000Z", Item("a"), c), Now);
        var opened = Assert.Single(notices);
        Assert.Equal(("c", AlertChange.Opened), (opened.Item.Id, opened.Change));
        Assert.Equal(3, poller.OpenCount);
        // The same answer again (overlap): nothing.
        Assert.Empty(poller.Apply(List("2026-12-12T12:00:10.000Z", c), Now));

        // Acknowledged: not announced; resolved: announced once.
        Assert.Empty(poller.Apply(List("2026-12-12T12:00:20.000Z", Item("a", state: "acknowledged", updatedMinutesAgo: 0)), Now));
        var resolved = Item("b", state: "resolved", updatedMinutesAgo: 0, resolvedMinutesAgo: 0);
        var done = Assert.Single(poller.Apply(List("2026-12-12T12:00:30.000Z", resolved), Now));
        Assert.Equal(("b", AlertChange.Resolved), (done.Item.Id, done.Change));
        Assert.Empty(poller.Apply(List("2026-12-12T12:00:40.000Z", resolved), Now));
        Assert.Equal(2, poller.OpenCount);
    }

    [Fact]
    public void AnOlderCopyNeverUndoesANewerOne()
    {
        var poller = new AlertPoller();
        poller.Apply(List("t0", Item("a")), Now);
        var resolved = Item("a", state: "resolved", updatedMinutesAgo: 0, resolvedMinutesAgo: 0);
        Assert.Single(poller.Apply(List("t1", resolved), Now));
        // A stale open copy (older updatedAt) does not reopen it or announce it.
        Assert.Empty(poller.Apply(List("t2", Item("a", updatedMinutesAgo: 5)), Now));
        Assert.Equal(0, poller.OpenCount);
    }

    [Fact]
    public void AnAlertResolvedBeforeItWasSeenIsNotAnnounced()
    {
        var poller = new AlertPoller();
        poller.Apply(List("t0"), Now);
        Assert.Empty(poller.Apply(List("t1", Item("x", state: "resolved", resolvedMinutesAgo: 0, updatedMinutesAgo: 0)), Now));
    }

    [Fact]
    public void ResetStartsOverWithABaseline()
    {
        var poller = new AlertPoller();
        poller.Apply(List("t0", Item("a")), Now);
        poller.Reset();
        Assert.Null(poller.Since);
        Assert.Equal(0, poller.OpenCount);
        Assert.Empty(poller.Apply(List("t1", Item("b")), Now));
    }

    [Fact]
    public void AcknowledgedHereUpdatesTheBadgeSource()
    {
        var poller = new AlertPoller();
        poller.Apply(List("t0", Item("a")), Now);
        poller.Update(Item("a", state: "resolved", updatedMinutesAgo: 0, resolvedMinutesAgo: 0));
        Assert.Equal(0, poller.OpenCount);
    }

    // ---- notification filter ----

    [Fact]
    public void MinimumSeverityAndMutesDecideTheNotification()
    {
        var warning = Item("w", device: "d1");
        var critical = Item("c", severity: "critical", device: "d2");
        var ssh = Item("s", device: null, ssh: "ssh-0123456789abcdef01234567");
        Assert.True(Alerts.ShouldNotify(warning, null, Now));

        var settings = new AlertSettings { Preferences = new() { MinSeverity = "critical" } };
        Assert.False(Alerts.ShouldNotify(warning, settings, Now));
        Assert.True(Alerts.ShouldNotify(critical, settings, Now));

        settings.Preferences.MinSeverity = "warning";
        settings.Targets =
        [
            new() { DeviceId = "D2", MutedUntil = Now.AddMinutes(10) },
            new() { DeviceId = "d1", MutedUntil = Now.AddMinutes(-1) },
            new() { Kind = "ssh", SshTargetId = "ssh-0123456789abcdef01234567", MutedUntil = Now.AddHours(1) },
        ];
        Assert.False(Alerts.ShouldNotify(critical, settings, Now));
        Assert.True(Alerts.ShouldNotify(warning, settings, Now));
        Assert.False(Alerts.ShouldNotify(ssh, settings, Now));

        settings.WorkspaceMutedUntil = Now.AddHours(8);
        var notices = new List<AlertNotice> { new(warning, AlertChange.Opened), new(critical, AlertChange.Resolved) };
        Assert.Empty(Alerts.Filter(notices, settings, Now));
        settings.WorkspaceMutedUntil = null;
        Assert.Equal(["w"], Alerts.Filter(notices, settings, Now).Select(n => n.Item.Id));
    }

    // ---- request bodies ----

    [Fact]
    public void SettingsRequestBodies()
    {
        Assert.Equal("""{"rule":"disk_full","threshold":80,"samples":3}""", Alerts.RuleBody("disk_full", null, null, threshold: 80, samples: 3).ToJsonString());
        Assert.Equal("""{"deviceId":"d1","rule":"offline","enabled":false}""", Alerts.RuleBody("offline", "d1", null, enabled: false).ToJsonString());
        Assert.Equal("""{"sshTargetId":"ssh-1","rule":"cpu_high","reset":true}""", Alerts.ResetBody("cpu_high", null, "ssh-1").ToJsonString());
        Assert.Equal("""{"minutes":60}""", Alerts.MuteBody(null, null, 60).ToJsonString());
        Assert.Equal("""{"deviceId":"d1","minutes":43200}""", Alerts.MuteBody("d1", null, 999_999).ToJsonString());
        Assert.Equal("""{"push":false}""", Alerts.PreferencesBody(push: false).ToJsonString());
        Assert.Equal("""{"email":true,"minSeverity":"critical"}""", Alerts.PreferencesBody(email: true, minSeverity: "critical").ToJsonString());
        Assert.Equal("/api/alerts?state=open&limit=100", Alerts.ListPath("open", null, 100));
        Assert.Equal("""{"endpointCheckId":"9999aaaa-0000-4000-8000-000000000001","minutes":480}""",
            Alerts.EndpointMuteBody("9999AAAA-0000-4000-8000-000000000001", 480).ToJsonString());
        Assert.Equal("""{"endpointCheckId":"c1","minutes":43200}""", Alerts.EndpointMuteBody("c1", 999_999).ToJsonString());
    }

    [Fact]
    public void EndpointCheckMutesAreListedByNameAndQuietOnlyThatCheck()
    {
        var settings = AlertJson.Settings("""
            {"rules":[],"targets":[{"kind":"agent","deviceId":"d1","name":"venture","rules":[],"mutedUntil":null}],
             "mutes":[{"id":"m1","deviceId":null,"sshTargetId":null,"endpointCheckId":"9999aaaa-0000-4000-8000-000000000001",
                       "targetName":"API sağlık","until":"2026-12-12T20:00:00.000Z","createdBy":"admin@example.test"},
                      {"id":"m2","deviceId":null,"sshTargetId":null,"endpointCheckId":"9999aaaa-0000-4000-8000-000000000002",
                       "targetName":"","until":"2026-12-12T20:00:00.000Z"}],
             "workspaceMutedUntil":null,"preferences":{"push":true,"email":false,"minSeverity":"warning"},"canEdit":true}
            """)!;
        var mute = settings.Mutes[0];
        Assert.True(mute.IsEndpoint);
        Assert.False(mute.IsWorkspace);
        Assert.Equal("Uç nokta: API sağlık", Alerts.MuteName(mute));
        Assert.Equal("Uç nokta: Bu uç nokta artık yok.", Alerts.MuteName(settings.Mutes[1]));
        var endpoint = Item("e1", rule: "endpoint_down", device: null);
        endpoint.EndpointCheckId = "9999AAAA-0000-4000-8000-000000000001";
        Assert.True(Alerts.IsMuted(endpoint, settings, Now));
        Assert.False(Alerts.ShouldNotify(endpoint, settings, Now));
        Assert.False(Alerts.IsMuted(endpoint, settings, DateTimeOffset.Parse("2026-12-12T20:00:01Z")));
        var other = Item("e2", rule: "endpoint_down", device: null);
        other.EndpointCheckId = "9999aaaa-0000-4000-8000-000000000003";
        Assert.False(Alerts.IsMuted(other, settings, Now));
        Assert.False(Alerts.IsMuted(Item("d"), settings, Now), "a check's mute does not quiet a device");
    }
}
