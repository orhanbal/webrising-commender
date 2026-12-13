using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Servisler screen: reading the replies, filters and order, actions per state, texts, log lines, errors and the three gateway calls.</summary>
public class DeviceServicesTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

    private static SystemdService S(string unit, string active = "active", string sub = "running", string file = "enabled",
        string load = "loaded", bool isProtected = false, string description = "", long? pid = null, long? memory = null,
        DateTimeOffset? since = null, int? restarts = null) =>
        new(unit, description, load, active, sub, file, pid, memory, since, restarts, isProtected);

    private const string ListJson = """
    {"privilege":"sudo","observedAt":"2026-12-10T12:00:00Z","truncated":true,
     "summary":{"total":4,"running":2,"failed":1},
     "items":[
      {"unit":"nginx.service","description":"A high performance web server","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":812,"memoryBytes":47185920,"since":1765364400,"restarts":2,"protected":false},
      {"unit":"backup.service","description":"Nightly backup","loadState":"loaded","activeState":"FAILED","subState":"failed","unitFileState":"disabled","mainPid":0,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
      {"unit":"wecommander-agent.service","description":"WECOMMANDER agent","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":"77","protected":true},
      {"description":"no unit"},
      {"unit":"ghost.service","loadState":"not-found","activeState":"inactive","subState":"dead","unitFileState":""}
     ]}
    """;

    [Fact]
    public void ReadsTheListAndToleratesOddFields()
    {
        var list = DeviceServices.Parse(JsonNode.Parse(ListJson))!;
        Assert.Equal("sudo", list.Privilege);
        Assert.True(list.CanChange);
        Assert.True(list.Truncated);
        Assert.Equal(new ServiceSummary(4, 2, 1), list.Summary);
        Assert.Equal(DateTimeOffset.Parse("2026-12-10T12:00:00Z", CultureInfo.InvariantCulture), list.ObservedAt);
        Assert.Equal(4, list.Items.Count);
        var nginx = list.Items[0];
        Assert.Equal(812, nginx.MainPid);
        Assert.Equal(47185920, nginx.MemoryBytes);
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(1765364400), nginx.Since);
        Assert.Equal(2, nginx.Restarts);
        Assert.Equal("nginx", nginx.ShortName);
        Assert.True(nginx.IsRunning);
        var backup = list.Items[1];
        Assert.Equal("failed", backup.ActiveState);
        Assert.True(backup.IsFailed);
        Assert.Null(backup.MainPid);
        Assert.Null(backup.MemoryBytes);
        Assert.Null(backup.Since);
        Assert.Equal(77, list.Items[2].MainPid);
        Assert.True(list.Items[2].Protected);

        var none = DeviceServices.Parse(JsonNode.Parse("""{"privilege":"weird","items":[{"unit":"a.service","activeState":"active","subState":"running"},{"unit":"b.service","activeState":"failed"}]}"""))!;
        Assert.Equal("", none.Privilege);
        Assert.False(none.CanChange);
        Assert.Equal(new ServiceSummary(2, 1, 1), none.Summary);
        Assert.Null(DeviceServices.Parse(JsonNode.Parse("{}")));
        Assert.Null(DeviceServices.Parse(null));
    }

    [Fact]
    public void AWindowsAgentWithTheAdminHelperCanChangeServices()
    {
        var helper = DeviceServices.Parse(JsonNode.Parse("""{"privilege":"","windowsHelper":true,"items":[{"unit":"Spooler","activeState":"active","subState":"running"}]}"""))!;
        Assert.Equal("admin", helper.Privilege);
        Assert.True(helper.CanChange);
        Assert.True(helper.IsWindows);
        var without = DeviceServices.Parse(JsonNode.Parse("""{"privilege":"","windowsHelper":false,"items":[{"unit":"Spooler","activeState":"active","subState":"running"}]}"""))!;
        Assert.False(without.CanChange);
        // An elevated agent keeps what it said.
        Assert.Equal("sudo", DeviceServices.Parse(JsonNode.Parse("""{"privilege":"sudo","windowsHelper":true,"items":[]}"""))!.Privilege);
    }

    [Fact]
    public void FiltersSortsAndHidesNotFoundUnits()
    {
        var list = DeviceServices.Parse(JsonNode.Parse(ListJson))!;
        var all = DeviceServices.Visible(list.Items, ServiceFilter.All, null);
        Assert.Equal(["backup.service", "nginx.service", "wecommander-agent.service"], all.Select(s => s.Unit));
        Assert.Equal(["nginx.service", "wecommander-agent.service"], DeviceServices.Visible(list.Items, ServiceFilter.Running, "").Select(s => s.Unit));
        Assert.Equal(["backup.service"], DeviceServices.Visible(list.Items, ServiceFilter.Failed, "").Select(s => s.Unit));
        Assert.Empty(DeviceServices.Visible(list.Items, ServiceFilter.Stopped, ""));
        // Search over the unit and the description, case-insensitive.
        Assert.Equal(["nginx.service"], DeviceServices.Visible(list.Items, ServiceFilter.All, "WEB SERVER").Select(s => s.Unit));
        Assert.Equal(["backup.service"], DeviceServices.Visible(list.Items, ServiceFilter.All, "backup").Select(s => s.Unit));
        // A not-found unit appears only when the search names it exactly.
        Assert.Empty(DeviceServices.Visible(list.Items, ServiceFilter.All, "ghost.ser"));
        Assert.Equal(["ghost.service"], DeviceServices.Visible(list.Items, ServiceFilter.All, "ghost.service").Select(s => s.Unit));
        Assert.Equal(["ghost.service"], DeviceServices.Visible(list.Items, ServiceFilter.Stopped, "Ghost").Select(s => s.Unit));

        var sorted = DeviceServices.Sort([S("z.service", "inactive", "dead"), S("b.service"), S("a.service", "failed", "failed"), S("c.service", "active", "exited"), S("a2.service")]);
        Assert.Equal(["a.service", "a2.service", "b.service", "c.service", "z.service"], sorted.Select(s => s.Unit));

        Assert.Equal("Tümü", DeviceServices.FilterName(ServiceFilter.All));
        Assert.Equal("Çalışan", DeviceServices.FilterName(ServiceFilter.Running));
        Assert.Equal("Hatalı", DeviceServices.FilterName(ServiceFilter.Failed));
        Assert.Equal("Durmuş", DeviceServices.FilterName(ServiceFilter.Stopped));
    }

    [Fact]
    public void OffersActionsByStateRoleAndPrivilege()
    {
        Assert.Equal([ServiceAction.Stop, ServiceAction.Restart, ServiceAction.Disable], DeviceServices.ActionsFor(S("a.service"), true, "root"));
        Assert.Equal([ServiceAction.Stop, ServiceAction.Restart], DeviceServices.ActionsFor(S("a.service", "active", "exited", "static"), true, "sudo"));
        Assert.Equal([ServiceAction.Start, ServiceAction.Enable], DeviceServices.ActionsFor(S("a.service", "inactive", "dead", "disabled"), true, "root"));
        Assert.Equal([ServiceAction.Start], DeviceServices.ActionsFor(S("a.service", "failed", "failed", "masked"), true, "root"));
        Assert.Equal([ServiceAction.Disable], DeviceServices.ActionsFor(S("a.service", "deactivating", "stop"), true, "root"));
        Assert.Empty(DeviceServices.ActionsFor(S("a.service"), false, "root"));
        Assert.Empty(DeviceServices.ActionsFor(S("a.service"), true, ""));
        Assert.Empty(DeviceServices.ActionsFor(S("a.service", isProtected: true), true, "root"));
        Assert.True(DeviceServices.IsAdmin("owner"));
        Assert.False(DeviceServices.IsAdmin("viewer"));
    }

    [Fact]
    public void BuildsTheRequests()
    {
        Assert.Equal("""{"unit":"nginx.service","action":"disable"}""", DeviceServices.ActionBody(S("nginx.service"), ServiceAction.Disable).ToJsonString());
        Assert.Equal("start", DeviceServices.ActionKey(ServiceAction.Start));
        Assert.Equal("enable", DeviceServices.ActionKey(ServiceAction.Enable));
        Assert.Equal("?unit=a%40b.service&sinceMinutes=60&limit=500", DeviceServices.LogsQuery("a@b.service", 60));
        Assert.Equal("?unit=x&sinceMinutes=10080&limit=1000&level=error", DeviceServices.LogsQuery("x", 99999, 5000, "error"));
        Assert.Equal("?unit=x&sinceMinutes=1&limit=1", DeviceServices.LogsQuery("x", 0, 0, "nonsense"));
        Assert.Equal([15, 60, 1440, 10080], DeviceServices.SinceChoices);
        Assert.Equal(60, DeviceServices.DefaultSinceMinutes);
        Assert.Equal(new string?[] { null, "error", "warning" }, DeviceServices.LevelChoices);
    }

    [Fact]
    public void ReadsLogsOldestFirstAndFormatsLines()
    {
        var logs = DeviceServices.ParseLogs(JsonNode.Parse("""
        {"observedAt":"2026-12-10T12:00:00Z","order":"newest_first","matched":40,"returned":3,"truncated":true,
         "entries":[
          {"time":"2026-12-10T11:59:03Z","level":"error","unit":"nginx.service","message":"third"},
          {"time":"2026-12-10T11:59:02Z","level":"warning","unit":"nginx.service","message":"second"},
          {"time":"2026-12-10T11:59:01Z","level":"info","unit":"nginx.service","message":"first"}
         ],
         "repeated":[{"count":12,"sample":"connection refused"},{"count":3,"sample":""}],
         "limitations":["Only the last 10000 lines are read.",""]}
        """))!;
        Assert.Equal(["first", "second", "third"], logs.Entries.Select(e => e.Message));
        Assert.Equal(40, logs.Matched);
        Assert.True(logs.Truncated);
        Assert.Equal([new ServiceLogRepeat(12, "connection refused")], logs.Repeated);
        Assert.Equal(["Only the last 10000 lines are read."], logs.Limitations);
        Assert.Equal("Tekrarlanan: 12× connection refused", DeviceServices.RepeatText(logs.Repeated[0]));
        Assert.Null(DeviceServices.ParseLogs(JsonNode.Parse("{}")));

        Assert.Equal(["third"], DeviceServices.FilterLog(logs.Entries, "THI").Select(e => e.Message));
        Assert.Equal(3, DeviceServices.FilterLog(logs.Entries, " ").Count);
        Assert.Equal(3, DeviceServices.FilterLog(logs.Entries, "nginx").Count);

        Assert.Equal(ContainerTone.Danger, DeviceServices.LevelTone("error"));
        Assert.Equal(ContainerTone.Danger, DeviceServices.LevelTone("crit"));
        Assert.Equal(ContainerTone.Warning, DeviceServices.LevelTone("warning"));
        Assert.Equal(ContainerTone.Neutral, DeviceServices.LevelTone("info"));

        // Today: only the time; before today: the date too.
        var now = new DateTimeOffset(2026, 12, 10, 15, 0, 0, TimeSpan.Zero).ToLocalTime();
        var today = new DateTimeOffset(now.Year, now.Month, now.Day, 9, 5, 7, now.Offset);
        Assert.Equal("09:05:07", DeviceServices.LogTime(today, now));
        var earlier = today.AddDays(-2);
        Assert.Equal(earlier.ToString("d", L.Culture) + " 09:05:07", DeviceServices.LogTime(earlier, now));
        Assert.Equal("--:--:--", DeviceServices.LogTime(null, now));
        var line = new ServiceLogEntry(today, "info", "a", "hello");
        Assert.Equal("09:05:07  hello", DeviceServices.LogLine(line, now));
        Assert.Equal("09:05:07  hello\n09:05:07  hello", DeviceServices.LogText([line, line], now));

        Assert.Equal("Son 15 dk", DeviceServices.SinceLabel(15));
        Assert.Equal("Son 1 saat", DeviceServices.SinceLabel(60));
        Assert.Equal("Son 24 saat", DeviceServices.SinceLabel(1440));
        Assert.Equal("Son 7 gün", DeviceServices.SinceLabel(10080));
        Assert.Equal("Tümü", DeviceServices.LevelLabel(null));
        Assert.Equal("Hata", DeviceServices.LevelLabel("error"));
        Assert.Equal("Uyarı ve üstü", DeviceServices.LevelLabel("warning"));
    }

    [Fact]
    public void Texts()
    {
        Assert.Equal("Servisler — web-01", DeviceServices.Title("web-01"));
        Assert.Equal("Loglar — nginx.service", DeviceServices.LogsTitle("nginx.service"));
        Assert.Equal("12 çalışıyor · 80 servis", DeviceServices.SummaryText(new ServiceSummary(80, 12, 2)));
        Assert.Equal("2 hatalı", DeviceServices.FailedText(new ServiceSummary(80, 12, 2)));
        Assert.Null(DeviceServices.FailedText(new ServiceSummary(80, 12, 0)));
        Assert.Equal("İlk 1000 servis gösteriliyor.", DeviceServices.TruncatedNote);
        Assert.Equal("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.", DeviceServices.NoPrivilegeNote);
        Assert.Equal("Daha eski kayıtlar gösterilmiyor.", DeviceServices.LogsTruncatedNote);

        Assert.Equal("Çalışıyor", DeviceServices.StateText(S("a")));
        Assert.Equal("Etkin", DeviceServices.StateText(S("a", "active", "exited")));
        Assert.True(DeviceServices.IsActiveIdle(S("a", "active", "exited")));
        Assert.Equal("Hatalı", DeviceServices.StateText(S("a", "failed", "failed")));
        Assert.Equal("Geçişte", DeviceServices.StateText(S("a", "activating", "start")));
        Assert.Equal("Geçişte", DeviceServices.StateText(S("a", "reloading", "reload")));
        Assert.Equal("Durmuş", DeviceServices.StateText(S("a", "inactive", "dead")));
        Assert.Equal(ContainerTone.Success, DeviceServices.StateTone(S("a")));
        Assert.Equal(ContainerTone.Danger, DeviceServices.StateTone(S("a", "failed", "failed")));
        Assert.Equal(ContainerTone.Warning, DeviceServices.StateTone(S("a", "deactivating", "stop")));
        Assert.Equal(ContainerTone.Neutral, DeviceServices.StateTone(S("a", "inactive", "dead")));

        Assert.Equal("Açılışta başlar", DeviceServices.UnitFileText("enabled"));
        Assert.Equal("Açılışta başlamaz", DeviceServices.UnitFileText("disabled"));
        Assert.Equal("Maskeli", DeviceServices.UnitFileText("masked"));
        Assert.Null(DeviceServices.UnitFileText("static"));
        Assert.Null(DeviceServices.UnitFileText(""));
        Assert.Equal("Korunan", DeviceServices.ProtectedText);

        Assert.Equal("5 sn", DeviceServices.Duration(TimeSpan.FromSeconds(5)));
        Assert.Equal("3 dk", DeviceServices.Duration(TimeSpan.FromMinutes(3.5)));
        Assert.Equal("2 sa", DeviceServices.Duration(TimeSpan.FromHours(2.9)));
        Assert.Equal("4 gün", DeviceServices.Duration(TimeSpan.FromDays(4.2)));
        Assert.Equal("0 sn", DeviceServices.Duration(TimeSpan.FromSeconds(-3)));

        var now = new DateTimeOffset(2026, 12, 10, 12, 0, 0, TimeSpan.Zero);
        var running = S("nginx.service", pid: 812, memory: 47185920, since: now.AddHours(-3), restarts: 2);
        Assert.Equal("PID 812 · " + FleetText.Bytes(47185920) + " · 3 sa önce başladı · Yeniden başlatma: 2", DeviceServices.Detail(running, now));
        Assert.Equal("10 dk önce değişti", DeviceServices.Detail(S("a", "inactive", "dead", pid: 0, since: now.AddMinutes(-10), restarts: 0), now));
        Assert.Equal("", DeviceServices.Detail(S("a"), now));

        Assert.Equal("Durdur", DeviceServices.ActionLabel(ServiceAction.Stop));
        Assert.Equal("Yeniden başlat", DeviceServices.ActionLabel(ServiceAction.Restart));
        Assert.Equal("Başlat", DeviceServices.ActionLabel(ServiceAction.Start));
        Assert.Equal("Açılışta başlat", DeviceServices.ActionLabel(ServiceAction.Enable));
        Assert.Equal("Açılışta başlatma", DeviceServices.ActionLabel(ServiceAction.Disable));
        Assert.Equal("Durdur: nginx.service?", DeviceServices.ConfirmTitle(ServiceAction.Stop, "nginx.service"));
        Assert.Equal("Açılışta başlatma: nginx.service?", DeviceServices.ConfirmTitle(ServiceAction.Disable, "nginx.service"));
        Assert.Equal("Bu servis durdurulacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Stop));
        Assert.Equal("Bu servis yeniden başlatılacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Restart));
        Assert.Equal("Bu servis başlatılacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Start));
        Assert.Equal("Bu servis açılışta başlamayacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Disable));
        Assert.Equal("Bu servis açılışta başlayacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Enable));

        Assert.Equal("nginx.service: Durmuş", DeviceServices.Done(new ServiceActionResult("nginx.service", ServiceAction.Stop, "inactive", "dead", "enabled", "")));
        Assert.Equal("nginx.service: Açılışta başlamaz", DeviceServices.Done(new ServiceActionResult("nginx.service", ServiceAction.Disable, "active", "running", "disabled", "")));
    }

    // A Windows device's reply: Service Control Manager services in systemd's words (crates/agent/src/windows_services.rs).
    private const string WindowsListJson = """
    {"privilege":"admin","observedAt":"2026-12-10T12:00:00Z","truncated":false,
     "summary":{"total":5,"running":2,"failed":0},
     "items":[
      {"unit":"Spooler","description":"Print Spooler","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":2844,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
      {"unit":"wuauserv","description":"Windows Update","loadState":"loaded","activeState":"inactive","subState":"stopped","unitFileState":"manual","mainPid":null,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
      {"unit":"EventLog","description":"Windows Event Log","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":1520,"memoryBytes":null,"since":null,"restarts":null,"protected":true},
      {"unit":"Fax","description":"Fax","loadState":"loaded","activeState":"inactive","subState":"paused","unitFileState":"disabled","mainPid":null,"protected":false},
      {"unit":"BITS","description":"Background Intelligent Transfer Service","loadState":"loaded","activeState":"activating","subState":"start-pending","unitFileState":"enabled","mainPid":1200,"protected":false}
     ]}
    """;

    private const string MacosListJson = """
    {"privilege":"sudo","observedAt":"2026-12-12T12:00:00Z","truncated":false,
     "summary":{"total":4,"running":2,"failed":1},
     "items":[
      {"unit":"com.apple.logd","description":"logd","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"static","mainPid":345,"memoryBytes":null,"since":null,"restarts":null,"protected":true},
      {"unit":"homebrew.mxcl.postgresql@16","description":"postgres","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":870,"protected":false},
      {"unit":"org.nginx.nginx","description":"nginx","loadState":"loaded","activeState":"failed","subState":"exited-78","unitFileState":"enabled","mainPid":null,"protected":false},
      {"unit":"com.example.off","description":"com.example.off","loadState":"not-loaded","activeState":"inactive","subState":"stopped","unitFileState":"disabled","mainPid":null,"protected":false}
     ]}
    """;

    [Fact]
    public void MacosDevices()
    {
        var list = DeviceServices.Parse(JsonNode.Parse(MacosListJson))!;
        Assert.Equal("sudo", list.Privilege);
        Assert.True(list.CanChange);
        // A Mac's dotted labels never make it a Windows device.
        Assert.False(list.IsWindows);
        Assert.True(list.IsMacos);
        Assert.False(DeviceServices.Parse(JsonNode.Parse(ListJson))!.IsMacos);
        Assert.True(DeviceServices.IsMacosPlatform("macos"));
        Assert.True(DeviceServices.IsMacosPlatform("darwin"));
        Assert.False(DeviceServices.IsMacosPlatform("windows"));
        Assert.True(DeviceSubject.Device(DeviceId, "mac", "macos").IsMacos);
        Assert.False(DeviceSubject.Device(DeviceId, "mac", "macos").IsWindows);
        Assert.False(DeviceSubject.Ssh("ssh-0123456789abcdef01234567", "web").IsMacos);

        // Labels are shown as they are; Linux wording for privilege and boot actions.
        var nginx = list.Items.Single(s => s.Unit == "org.nginx.nginx");
        Assert.Equal("org.nginx.nginx", nginx.ShortName);
        Assert.Equal("Hatalı", DeviceServices.StateText(nginx));
        Assert.Equal("Açılışta başlar", DeviceServices.UnitFileText(nginx.UnitFileState));
        Assert.Null(DeviceServices.UnitFileText("static"));
        Assert.Equal("Açılışta başlat", DeviceServices.ActionLabel(ServiceAction.Enable));
        Assert.Equal("Açılışta başlatma", DeviceServices.ActionLabel(ServiceAction.Disable));
        Assert.Equal("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.", DeviceServices.NoPrivilegeNoteFor(false, windows: list.IsWindows));
        Assert.Empty(DeviceServices.ActionsFor(list.Items.Single(s => s.Unit == "com.apple.logd"), true, list.Privilege));

        // Logs come from the unified log: by the platform, else by the dotted label.
        Assert.Equal("Birleşik Günlük — org.nginx.nginx", DeviceServices.LogsTitle("org.nginx.nginx", "macos"));
        Assert.Equal("Birleşik Günlük — org.nginx.nginx", DeviceServices.LogsTitle("org.nginx.nginx"));
        Assert.Equal("macOS birleşik günlük kayıtları.", DeviceServices.LogsSubtitle("org.nginx.nginx", "darwin"));
        Assert.Equal(ServiceLogSource.UnifiedLog, DeviceServices.LogSource("homebrew.mxcl.postgresql@16"));
        Assert.Equal(ServiceLogSource.UnifiedLog, DeviceServices.LogSource("nginx", "macos"));
        Assert.Equal(ServiceLogSource.EventLog, DeviceServices.LogSource("Spooler"));
        Assert.Equal(ServiceLogSource.Journal, DeviceServices.LogSource("nginx.service"));
        Assert.Equal(ServiceLogSource.Journal, DeviceServices.LogSource("cron", "linux"));
        Assert.Equal("Loglar — nginx.service", DeviceServices.LogsTitle("nginx.service", "linux"));
        Assert.Null(DeviceServices.LogsSubtitle("nginx.service", "linux"));
        Assert.False(DeviceServices.IsWindowsServiceName("org.nginx.nginx"));
        Assert.True(DeviceServices.IsWindowsServiceName("Spooler"));
        Assert.Equal("?unit=org.nginx.nginx&sinceMinutes=60&limit=500", DeviceServices.LogsQuery("org.nginx.nginx", 60));
        Assert.Equal("""{"unit":"org.nginx.nginx","action":"disable"}""", DeviceServices.ActionBody(nginx, ServiceAction.Disable).ToJsonString());
        var logs = DeviceServices.ParseLogs(JsonNode.Parse("""{"source":"unifiedlog","entries":[{"time":"2026-12-12T09:15:42Z","level":"error","unit":"nginx","message":"bind() failed"}],"matched":1}"""))!;
        Assert.Equal("nginx", logs.Entries[0].Unit);
        Assert.Equal("error", logs.Entries[0].Level);
    }

    [Fact]
    public void WindowsDevices()
    {
        var list = DeviceServices.Parse(JsonNode.Parse(WindowsListJson))!;
        Assert.Equal("admin", list.Privilege);
        Assert.True(list.CanChange);
        Assert.True(list.IsWindows);
        Assert.False(DeviceServices.Parse(JsonNode.Parse(ListJson))!.IsWindows);
        // Without administrator rights only the device's platform says Windows (names alone
        // cannot tell: macOS labels have no ".service" either).
        var plain = DeviceServices.Parse(JsonNode.Parse("""{"privilege":"","items":[{"unit":"Spooler","activeState":"active","subState":"running"}]}"""))!;
        Assert.False(plain.CanChange);
        Assert.False(plain.IsWindows);
        Assert.True(DeviceServices.IsWindowsPlatform("windows"));
        Assert.True(DeviceServices.IsWindowsPlatform("win32"));
        Assert.False(DeviceServices.IsWindowsPlatform("darwin"));
        Assert.False(DeviceServices.IsWindowsPlatform("linux"));
        Assert.False(DeviceServices.IsWindowsPlatform(null));
        Assert.True(DeviceSubject.Device(DeviceId, "pc", "windows").IsWindows);
        Assert.False(DeviceSubject.Device(DeviceId, "web-01", "linux").IsWindows);
        Assert.False(DeviceSubject.Ssh("ssh-0123456789abcdef01234567", "web").IsWindows);

        var spooler = list.Items.Single(s => s.Unit == "Spooler");
        var manual = list.Items.Single(s => s.Unit == "wuauserv");
        var eventLog = list.Items.Single(s => s.Unit == "EventLog");
        var fax = list.Items.Single(s => s.Unit == "Fax");
        var bits = list.Items.Single(s => s.Unit == "BITS");
        // Names stay as they are; search and filters work on them.
        Assert.Equal("Spooler", spooler.ShortName);
        Assert.Equal(["Spooler"], DeviceServices.Visible(list.Items, ServiceFilter.All, "spool").Select(s => s.Unit));
        Assert.Equal(["wuauserv"], DeviceServices.Visible(list.Items, ServiceFilter.All, "windows update").Select(s => s.Unit));
        Assert.Equal(["EventLog", "Spooler"], DeviceServices.Visible(list.Items, ServiceFilter.Running, "").Select(s => s.Unit));
        Assert.Equal(["Fax", "wuauserv"], DeviceServices.Visible(list.Items, ServiceFilter.Stopped, "").Select(s => s.Unit));
        Assert.Equal("PID 2844", DeviceServices.Detail(spooler));

        // Actions: automatic → disable; manual → automatic or disabled; disabled → automatic; protected none.
        Assert.Equal([ServiceAction.Stop, ServiceAction.Restart, ServiceAction.Disable], DeviceServices.ActionsFor(spooler, true, "admin"));
        Assert.Equal([ServiceAction.Start, ServiceAction.Enable, ServiceAction.Disable], DeviceServices.ActionsFor(manual, true, "admin"));
        Assert.Equal([ServiceAction.Start, ServiceAction.Enable], DeviceServices.ActionsFor(fax, true, "admin"));
        Assert.Equal([ServiceAction.Stop, ServiceAction.Restart, ServiceAction.Disable], DeviceServices.ActionsFor(bits, true, "admin"));
        Assert.Empty(DeviceServices.ActionsFor(eventLog, true, "admin"));
        Assert.Empty(DeviceServices.ActionsFor(manual, true, ""));
        Assert.Empty(DeviceServices.ActionsFor(manual, false, "admin"));

        // States: paused reads as stopped, pending as a transition.
        Assert.Equal("Çalışıyor", DeviceServices.StateText(spooler));
        Assert.Equal("Durmuş", DeviceServices.StateText(manual));
        Assert.Equal("Duraklatıldı", DeviceServices.StateText(fax));
        Assert.Equal(ContainerTone.Neutral, DeviceServices.StateTone(fax));
        Assert.Equal("Geçişte", DeviceServices.StateText(bits));
        Assert.Equal(ContainerTone.Warning, DeviceServices.StateTone(bits));

        // Start types, never "Maskeli".
        Assert.Equal("Otomatik başlar", DeviceServices.UnitFileText("enabled", windows: true));
        Assert.Equal("Elle başlatılır", DeviceServices.UnitFileText("manual", windows: true));
        Assert.Equal("Devre dışı", DeviceServices.UnitFileText("disabled", windows: true));
        Assert.Null(DeviceServices.UnitFileText("static", windows: true));
        Assert.Null(DeviceServices.UnitFileText("masked", windows: true));
        Assert.Equal("Elle başlatılır", DeviceServices.UnitFileText("manual"));

        Assert.Equal("Otomatik başlat", DeviceServices.ActionLabel(ServiceAction.Enable, windows: true));
        Assert.Equal("Devre dışı bırak", DeviceServices.ActionLabel(ServiceAction.Disable, windows: true));
        Assert.Equal("Durdur", DeviceServices.ActionLabel(ServiceAction.Stop, windows: true));
        Assert.Equal("Otomatik başlat: wuauserv?", DeviceServices.ConfirmTitle(ServiceAction.Enable, "wuauserv", windows: true));
        Assert.Equal("Devre dışı bırak: wuauserv?", DeviceServices.ConfirmTitle(ServiceAction.Disable, "wuauserv", windows: true));
        Assert.Equal("Bu servis Windows açılışında otomatik başlayacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Enable, windows: true));
        Assert.Equal("Bu servis devre dışı bırakılacak; elle de başlatılamayacak. Bu işlem kayda geçer.", DeviceServices.ConfirmText(ServiceAction.Disable, windows: true));
        Assert.Equal("wuauserv: Otomatik başlar", DeviceServices.Done(new ServiceActionResult("wuauserv", ServiceAction.Enable, "inactive", "stopped", "enabled", ""), windows: true));
        Assert.Equal("Spooler: Durmuş", DeviceServices.Done(new ServiceActionResult("Spooler", ServiceAction.Stop, "inactive", "stopped", "enabled", ""), windows: true));

        Assert.Equal(DeviceServices.WindowsNoPrivilegeNote, DeviceServices.NoPrivilegeNoteFor(false, windows: true));
        Assert.DoesNotContain("yönetici olarak", DeviceServices.WindowsNoPrivilegeNote);
        Assert.Equal("Değişiklik için ajanın root ya da şifresiz sudo yetkisi olmalı.", DeviceServices.NoPrivilegeNoteFor(false));

        // Logs come from the Event Log.
        Assert.Equal("Olay Günlüğü — Spooler", DeviceServices.LogsTitle("Spooler"));
        Assert.Equal("Olay Günlüğü — Spooler", DeviceServices.LogsTitle("Spooler", "windows"));
        Assert.Equal("Windows Olay Günlüğü (Sistem ve Uygulama) kayıtları.", DeviceServices.LogsSubtitle("Spooler"));
        Assert.Null(DeviceServices.LogsSubtitle("nginx.service"));
        Assert.Equal("?unit=Spooler&sinceMinutes=60&limit=500", DeviceServices.LogsQuery("Spooler", 60));
        Assert.Equal("""{"unit":"Spooler","action":"enable"}""", DeviceServices.ActionBody(spooler, ServiceAction.Enable).ToJsonString());
        var logs = DeviceServices.ParseLogs(JsonNode.Parse("""{"source":"eventlog","entries":[{"time":"2026-12-10T12:00:01Z","level":"error","unit":"Service Control Manager","message":"The Print Spooler service terminated unexpectedly."}],"matched":1}"""))!;
        Assert.Equal("Service Control Manager", logs.Entries[0].Unit);
        Assert.Single(DeviceServices.FilterLog(logs.Entries, "control manager"));
    }

    [Fact]
    public void MapsErrors()
    {
        GatewayException G(int status, string code, string? message = null) => new(GatewayErrorKind.Http, status, code, "msg", message);
        Assert.Equal("Cihaz çevrimdışı.", DeviceServices.ListError(G(409, "device_offline")));
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", DeviceServices.ActionError(G(403, "forbidden")));
        Assert.Equal("Geçersiz istek.", DeviceServices.LogsError(G(400, "invalid_request")));
        Assert.Equal("systemd bu cihazda yok", DeviceServices.ListError(G(422, "systemd bu cihazda yok")));
        Assert.Equal("Sistem logları kapalı", DeviceServices.LogsError(G(422, "x", "Sistem logları kapalı")));
        Assert.True(DeviceServices.IsDeviceRefusal(G(422, "x")));
        Assert.False(DeviceServices.IsDeviceRefusal(G(409, "device_offline")));
        Assert.Equal("Servisler okunamadı: msg", DeviceServices.ListError(G(500, "")));
        Assert.Equal("Loglar okunamadı: boom", DeviceServices.LogsError(new InvalidOperationException("boom")));
        Assert.Equal("Servis işlemi yapılamadı.", DeviceServices.ActionError(new GatewayException(GatewayErrorKind.Http, 422, "", "")));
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
            r.Method == HttpMethod.Post ? (HttpStatusCode.OK, """{"ok":true,"data":{"ok":true,"unit":"nginx.service","action":"stop","command":"systemctl stop nginx.service","activeState":"inactive","subState":"dead","unitFileState":"enabled","output":""}}""")
            : r.RequestUri!.AbsolutePath.EndsWith("/logs") ? (HttpStatusCode.OK, """{"order":"newest_first","matched":2,"returned":2,"truncated":false,"entries":[{"time":"2026-12-10T12:00:02Z","level":"info","unit":"nginx.service","message":"b"},{"time":"2026-12-10T12:00:01Z","level":"info","unit":"nginx.service","message":"a"}],"repeated":[],"limitations":[]}""")
            : (HttpStatusCode.OK, ListJson));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var list = await gateway.DeviceServicesAsync("tok", DeviceId);
        var nginx = list.Items[0];
        var logs = await gateway.DeviceServiceLogsAsync("tok", DeviceId, nginx.Unit, 1440, "warning");
        Assert.Equal(["a", "b"], logs.Entries.Select(e => e.Message));
        var done = await gateway.DeviceServiceActionAsync("tok", DeviceId, nginx, ServiceAction.Stop);
        Assert.Equal(new ServiceActionResult("nginx.service", ServiceAction.Stop, "inactive", "dead", "enabled", ""), done);

        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/services", handler.Calls[0].Url);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/services/logs?unit=nginx.service&sinceMinutes=1440&limit=500&level=warning", handler.Calls[1].Url);
        Assert.Equal(HttpMethod.Post, handler.Calls[2].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/services/action", handler.Calls[2].Url);
        Assert.Equal("""{"unit":"nginx.service","action":"stop"}""", handler.Calls[2].Body);
    }

    [Fact]
    public async Task FailuresKeepTheDevicesText()
    {
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Get
            ? (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"Servisler yalnızca systemd kullanan Linux cihazlarda okunur."}""")
            : (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"Bu servis korunur."}""")
        )), "https://wecommander.app");
        var listError = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceServicesAsync("tok", DeviceId));
        Assert.True(DeviceServices.IsDeviceRefusal(listError));
        Assert.Equal("Servisler yalnızca systemd kullanan Linux cihazlarda okunur.", DeviceServices.ListError(listError));
        var logsError = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceServiceLogsAsync("tok", DeviceId, "a.service", 60, null));
        Assert.Equal("Servisler yalnızca systemd kullanan Linux cihazlarda okunur.", DeviceServices.LogsError(logsError));
        var actionError = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceServiceActionAsync("tok", DeviceId, S("a.service"), ServiceAction.Stop));
        Assert.Equal("Bu servis korunur.", DeviceServices.ActionError(actionError));

        // ok:false on a 200 is still a failure, with the device's sentence.
        var soft = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":true,"data":{"ok":false,"error":"Unit not found"}}"""))), "https://wecommander.app");
        var refused = await Assert.ThrowsAsync<GatewayException>(() => soft.DeviceServiceActionAsync("tok", DeviceId, S("a.service"), ServiceAction.Start));
        Assert.Equal("Unit not found", DeviceServices.ActionError(refused));
        // A reply without items or entries is an error, not an empty screen.
        var odd = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, "{}"))), "https://wecommander.app");
        await Assert.ThrowsAsync<GatewayException>(() => odd.DeviceServicesAsync("tok", DeviceId));
        await Assert.ThrowsAsync<GatewayException>(() => odd.DeviceServiceLogsAsync("tok", DeviceId, "a.service", 60, null));
    }
}
