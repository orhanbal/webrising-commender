using System.Globalization;
using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>İzleme cards: the new fields, status, order, filter, search and details.</summary>
public class FleetViewTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 10, 12, 0, 0, TimeSpan.Zero);
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private static FleetItem Item(string name, bool online = true, double? cpu = 10, double? mem = 20, double? disk = 30,
        double? swap = null, string? status = null, bool health = true) => new()
    {
        Id = name.ToLowerInvariant() + "-id",
        Name = name,
        Online = online,
        Status = status,
        Health = online && health ? new FleetHealth { CpuPercent = cpu, MemoryPercent = mem, DiskPercent = disk, SwapPercent = swap, SwapTotalBytes = swap is null ? null : 1024 } : null,
    };

    [Fact]
    public void ReadsTheNewFields()
    {
        var json = """
        {"observedAt":"2026-12-10T11:30:00Z","items":[
          {"id":"a","name":"web","online":true,"status":"online","rttMs":42,"lastSeenAt":"2026-12-10T11:30:00Z",
           "health":{"cpuPercent":12,"load1":0.5,"load5":0.4,"load15":0.3,"cpuCount":8,"swapPercent":12.5,"swapTotalBytes":2147483648,
                     "networkErrors":3,"addresses":["10.0.0.5","fe80::1"],"hostname":"web-01"}},
          {"id":"b","name":"db","online":true,"status":"unresponsive","error":"timeout","rttMs":null,"health":null},
          {"id":"c","name":"old","online":false,"health":null}]}
        """;
        var reply = JsonSerializer.Deserialize<FleetReply>(json, Web)!;
        var a = reply.Items[0];
        Assert.Equal("online", a.Status);
        Assert.Equal(42, a.RttMs);
        Assert.Equal("2026-12-10T11:30:00Z", a.LastSeenAt);
        Assert.Equal(0.4, a.Health!.Load5);
        Assert.Equal(0.3, a.Health.Load15);
        Assert.Equal(8, a.Health.CpuCount);
        Assert.Equal(12.5, a.Health.SwapPercent);
        Assert.Equal(2147483648, a.Health.SwapTotalBytes);
        Assert.Equal(3, a.Health.NetworkErrors);
        Assert.Equal(["10.0.0.5", "fe80::1"], a.Health.Addresses!);
        Assert.Equal("web-01", a.Health.Hostname);
        Assert.Equal(FleetStatus.Unresponsive, FleetView.StatusOf(reply.Items[1]));
        // An older gateway: everything new is missing, never a false 0.
        var c = reply.Items[2];
        Assert.Null(c.Status);
        Assert.Null(c.RttMs);
        Assert.Null(c.LastSeenAt);
        var oldHealth = JsonSerializer.Deserialize<FleetHealth>("""{"cpuPercent":5}""", Web)!;
        Assert.Null(oldHealth.Load5);
        Assert.Null(oldHealth.SwapPercent);
        Assert.Null(oldHealth.NetworkErrors);
        Assert.Null(oldHealth.Addresses);
        Assert.Null(oldHealth.Hostname);
        Assert.Empty(FleetView.Details(new FleetItem { Online = true, Health = oldHealth }));
    }

    [Fact]
    public void StatusIsDerivedForAnOlderGateway()
    {
        Assert.Equal(FleetStatus.Online, FleetView.StatusOf(Item("a")));
        Assert.Equal(FleetStatus.Unresponsive, FleetView.StatusOf(Item("a", health: false)));
        Assert.Equal(FleetStatus.Offline, FleetView.StatusOf(Item("a", online: false)));
        // The gateway's own status wins.
        Assert.Equal(FleetStatus.Unresponsive, FleetView.StatusOf(Item("a", status: "unresponsive")));
        Assert.Equal(FleetStatus.Offline, FleetView.StatusOf(Item("a", status: "offline")));
    }

    [Fact]
    public void SortsByImportanceThenByName()
    {
        var items = new[]
        {
            Item("zeta", online: false),
            Item("beta"),
            Item("Alpha"),
            Item("warn-swap", swap: 85),
            Item("warn-cpu", cpu: 80),
            Item("hot-disk", disk: 90),
            Item("stuck", status: "unresponsive", health: false),
            Item("almost", cpu: 79.9, mem: 79, disk: 79, swap: 79),
            Item("Abc", online: false),
        };
        var names = FleetView.Sort(items).Select(i => i.Name).ToList();
        Assert.Equal(["hot-disk", "stuck", "warn-cpu", "warn-swap", "almost", "Alpha", "beta", "Abc", "zeta"], names);
        Assert.Equal(FleetGroup.Problem, FleetView.GroupOf(Item("m", mem: 95)));
        Assert.Equal(FleetGroup.Warning, FleetView.GroupOf(Item("m", mem: 89.9)));
        // Swap alone never reaches the alert group (alerts are CPU, memory and disk).
        Assert.Equal(FleetGroup.Warning, FleetView.GroupOf(Item("s", swap: 99)));
        Assert.Equal(FleetGroup.Healthy, FleetView.GroupOf(Item("n", cpu: double.NaN)));
        Assert.Equal(FleetAlerts.RaiseAt, FleetView.AlertAt);
    }

    [Fact]
    public void FiltersByChip()
    {
        var items = new[] { Item("ok"), Item("warn", cpu: 85), Item("hot", cpu: 95), Item("stuck", status: "unresponsive", health: false), Item("off", online: false) };
        string Names(FleetFilter f) => string.Join(",", FleetView.Apply(items, f, null).Select(i => i.Name));
        Assert.Equal("hot,stuck,warn,ok,off", Names(FleetFilter.All));
        Assert.Equal("hot,stuck,warn", Names(FleetFilter.Problems));
        Assert.Equal("hot,stuck,warn,ok", Names(FleetFilter.Online));
        Assert.Equal("off", Names(FleetFilter.Offline));
    }

    [Fact]
    public void SearchesNameHostnameAndAddresses()
    {
        var web = Item("Web Sunucu");
        web.Health!.Hostname = "prod-WEB-01";
        web.Health.Addresses = ["10.0.0.5", "192.168.1.20"];
        var db = Item("db", online: false);
        Assert.True(FleetView.Matches(web, "sunucu"));
        Assert.True(FleetView.Matches(web, "web-01"));
        Assert.True(FleetView.Matches(web, "192.168"));
        Assert.True(FleetView.Matches(web, "  "));
        Assert.False(FleetView.Matches(web, "10.0.0.9"));
        Assert.False(FleetView.Matches(db, "10.0"));
        Assert.Equal(["Web Sunucu"], FleetView.Apply([web, db], FleetFilter.All, "PROD").Select(i => i.Name));
    }

    [Fact]
    public void TheChoiceIsSavedAsAKey()
    {
        foreach (var f in Enum.GetValues<FleetFilter>()) Assert.Equal(f, FleetView.ParseFilter(FleetView.Key(f)));
        Assert.Equal(FleetFilter.All, FleetView.ParseFilter(null));
        Assert.Equal(FleetFilter.All, FleetView.ParseFilter("bogus"));
    }

    [Fact]
    public void StatusTextsAndLastSeen()
    {
        Assert.Equal("", FleetView.StatusText(Item("a"), Now));
        Assert.Equal("Yanıt vermiyor", FleetView.StatusText(Item("a", status: "unresponsive"), Now));
        Assert.Equal("Çevrimdışı", FleetView.StatusText(Item("a", online: false), Now));
        var off = Item("a", online: false);
        off.LastSeenAt = "2026-12-10T11:55:00Z";
        Assert.Equal("Son görülme: 5 dk önce", FleetView.StatusText(off, Now));
        Assert.Equal("Son görülme: 2 sa önce", FleetView.LastSeen("2026-12-10T09:30:00Z", Now));
        Assert.Equal("Son görülme: 3 gün önce", FleetView.LastSeen("2026-12-07T11:00:00Z", Now));
        Assert.Equal("Son görülme: az önce", FleetView.LastSeen("2026-12-10T11:59:30Z", Now));
        Assert.Equal("Çevrimdışı", FleetView.LastSeen("not a date", Now));
        Assert.Equal("zaman aşımı", FleetView.UnresponsiveReason("timeout"));
        Assert.Equal("", FleetView.UnresponsiveReason(null));
        Assert.Equal("agent busy", FleetView.UnresponsiveReason("agent busy"));
        Assert.Equal(60, FleetView.UnresponsiveReason(new string('x', 200)).Length);
    }

    [Fact]
    public void DetailsSkipWhatIsNotKnown()
    {
        var linux = Item("linux", swap: 12.4);
        linux.RttMs = 41.6;
        linux.Health!.Load1 = 0.52;
        linux.Health.Load5 = 0.4;
        linux.Health.Load15 = 0.333;
        linux.Health.NetworkErrors = 3;
        linux.Health.Addresses = ["", "10.0.0.5"];
        Assert.Equal(["Takas %12", "Yük: 0.52 / 0.40 / 0.33", "Gecikme 42 ms", "Ağ hatası: 3"], FleetView.Details(linux, CultureInfo.InvariantCulture));
        Assert.Equal("10.0.0.5", FleetView.FirstAddress(linux.Health));

        // Windows: no load, no swap (0 bytes), no errors (0), no latency known.
        var windows = Item("win", swap: 0);
        windows.Health!.SwapTotalBytes = 0;
        windows.Health.NetworkErrors = 0;
        windows.Health.Addresses = [];
        Assert.Empty(FleetView.Details(windows, CultureInfo.InvariantCulture));
        Assert.Null(FleetView.FirstAddress(windows.Health));

        // Only the 1-minute load known: shown alone.
        var partial = Item("p");
        partial.Health!.Load1 = 1.5;
        Assert.Equal(["Yük: 1.50"], FleetView.Details(partial, CultureInfo.InvariantCulture));

        // Offline: no latency from an old connection.
        var off = Item("o", online: false);
        off.RttMs = 30;
        Assert.Empty(FleetView.Details(off, CultureInfo.InvariantCulture));
    }

    [Fact]
    public void ReadsSshServersAndTheOsVersion()
    {
        var json = """
        {"observedAt":"2026-12-10T11:30:00Z","items":[
          {"id":"a","name":"web","online":true,"status":"online","kind":"agent","canEndProcesses":true,
           "health":{"cpuPercent":12,"osVersion":"Linux 24.04 Ubuntu","hostname":"web-01"}},
          {"id":"s","name":"vps","platform":"linux","agentVersion":null,"online":true,"status":"online","kind":"ssh","via":"Orhan's MacBook",
           "canEndProcesses":false,"rttMs":null,"lastSeenAt":null,"update":null,
           "health":{"cpuPercent":40,"memoryPercent":50,"diskPercent":60,"networkReceivedBytes":null,"networkTransmittedBytes":null,"addresses":[],"osVersion":"Ubuntu 24.04 LTS"}},
          {"id":"o","name":"old","online":true,"health":{"cpuPercent":5}}]}
        """;
        var reply = JsonSerializer.Deserialize<FleetReply>(json, Web)!;
        var (agent, ssh, old) = (reply.Items[0], reply.Items[1], reply.Items[2]);
        Assert.False(agent.IsSsh);
        Assert.True(FleetView.CanEndProcesses(agent));
        Assert.True(FleetView.ShowsProcesses(agent));
        Assert.Equal("Linux 24.04 Ubuntu", FleetView.OsVersion(agent));
        Assert.True(ssh.IsSsh);
        Assert.Equal("Orhan's MacBook", ssh.Via);
        Assert.Equal("Orhan's MacBook üzerinden", FleetView.ViaText(ssh));
        Assert.Equal("Ubuntu 24.04 LTS", FleetView.OsVersion(ssh));
        Assert.False(FleetView.CanEndProcesses(ssh));
        Assert.False(FleetView.ShowsProcesses(ssh));
        Assert.False(FleetView.HasNetworkRate(ssh));
        Assert.Empty(FleetView.Details(ssh, CultureInfo.InvariantCulture));
        // An older gateway: no kind (agent), no canEndProcesses (false: safe), no OS version.
        Assert.Null(old.Kind);
        Assert.False(old.IsSsh);
        Assert.Null(old.CanEndProcesses);
        Assert.False(FleetView.CanEndProcesses(old));
        Assert.True(FleetView.ShowsProcesses(old));
        Assert.Equal("", FleetView.OsVersion(old));
        Assert.Equal("", FleetView.ViaText(old));
        // Even a stray canEndProcesses true never lets an SSH server end processes.
        Assert.False(FleetView.CanEndProcesses(new FleetItem { Kind = "ssh", CanEndProcesses = true }));
    }

    [Fact]
    public void SshServersSortFilterAndSearchLikeDevices()
    {
        FleetItem Ssh(string name, string status, double? cpu = 10) => new()
        {
            Id = name + "-id", Name = name, Kind = "ssh", Via = "Mac", Online = status != "offline", Status = status,
            Error = status switch { "offline" => "connector_offline", "unresponsive" => "ssh_failed", _ => null },
            Health = status == "online" ? new FleetHealth { CpuPercent = cpu, OsVersion = "Ubuntu 24.04 LTS", Addresses = [] } : null,
        };
        var items = new[] { Item("agent"), Ssh("vps-hot", "online", cpu: 95), Ssh("vps", "online"), Ssh("vps-down", "offline"), Ssh("vps-stuck", "unresponsive") };
        string Names(FleetFilter f, string? q = null) => string.Join(",", FleetView.Apply(items, f, q).Select(i => i.Name));
        Assert.Equal("vps-hot,vps-stuck,agent,vps,vps-down", Names(FleetFilter.All));
        Assert.Equal("vps-hot,vps-stuck", Names(FleetFilter.Problems));
        Assert.Equal("vps-down", Names(FleetFilter.Offline));
        // The OS version is searchable too.
        Assert.Equal("vps-hot,vps", Names(FleetFilter.All, "ubuntu 24"));
        Assert.Equal("Bilgisayar çevrimdışı", FleetView.StatusText(items[3], Now));
        Assert.Equal("", FleetView.UnresponsiveReason("connector_offline"));
        Assert.Equal("Yanıt vermiyor", FleetView.StatusText(items[4], Now));
        Assert.Equal("ssh_failed", FleetView.UnresponsiveReason(items[4].Error));
        // Offline: no OS line from an old sample.
        var down = Ssh("x", "offline");
        down.Health = new FleetHealth { OsVersion = "Ubuntu" };
        Assert.Equal("", FleetView.OsVersion(down));
    }

    [Fact]
    public void TheHistoryKeepsNoNetworkRateForSshServers()
    {
        var rates = new NetRates();
        var ssh = new FleetItem { Id = "s", Name = "vps", Kind = "ssh", Online = true, Status = "online",
            Health = new FleetHealth { CpuPercent = 5, NetworkReceivedBytes = 100, NetworkTransmittedBytes = 100 } };
        var rows = MonitorHistory.Rows([ssh], rates, Now);
        ssh.Health.NetworkReceivedBytes = 1100;
        rows = MonitorHistory.Rows([ssh], rates, Now.AddSeconds(60));
        var cells = rows.Single().Line.Split(',');
        Assert.Equal("", cells[5]);
        Assert.Equal("", cells[6]);
    }
}
