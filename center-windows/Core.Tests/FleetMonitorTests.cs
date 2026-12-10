using System.Globalization;
using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>İzleme: rates, alerts, the history CSV and the remote update pickup.</summary>
public class FleetMonitorTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 10, 14, 30, 0, TimeSpan.FromHours(3));

    private static FleetItem Item(string id, bool online = true, double? cpu = 10, double? mem = 20, double? disk = 30, string name = "venture") => new()
    {
        Id = id,
        Name = name,
        Online = online,
        Health = online ? new FleetHealth { CpuPercent = cpu, MemoryPercent = mem, DiskPercent = disk } : null,
    };

    // ---- reading the gateway's reply ----

    [Fact]
    public void ReadsTheFleetReplyAndTheNewDeviceFields()
    {
        var json = """
        {"observedAt":"2026-12-10T11:30:00Z","items":[
          {"id":"a","name":"venture","platform":"windows","agentVersion":"1.0.2146","online":true,"error":null,
           "health":{"cpuPercent":12.5,"memoryPercent":75,"memoryTotalBytes":17179869184,"diskPercent":60,"diskMount":"C:\\",
                     "diskTotalBytes":512000000000,"diskAvailableBytes":120000000000,"networkReceivedBytes":1000,"networkTransmittedBytes":2000,
                     "load1":null,"uptimeSeconds":273600,"processCount":250,"observedAt":"2026-12-10T11:29:58Z"}},
          {"id":"b","name":"db","platform":null,"agentVersion":null,"online":false,"health":null,"error":"timeout"}]}
        """;
        var reply = JsonSerializer.Deserialize<FleetReply>(json)!;
        Assert.Equal(2, reply.Items.Count);
        Assert.Equal(12.5, reply.Items[0].Health!.CpuPercent);
        Assert.Equal("C:\\", reply.Items[0].Health!.DiskMount);
        Assert.Null(reply.Items[0].Health!.Load1);
        Assert.Equal("timeout", reply.Items[1].Error);

        var device = JsonSerializer.Deserialize<Device>("""
            {"id":"a","name":"venture","online":true,"agent_version":"1.0.2100","update_available":true,
             "update_via":"app","update_requested_at":"2026-12-10T11:00:00.123Z"}
            """)!;
        Assert.Equal("1.0.2100", device.AgentVersion);
        Assert.True(device.UpdateAvailable);
        Assert.Equal("app", device.UpdateVia);
        Assert.Equal("2026-12-10T11:00:00.123Z", device.UpdateRequestedAt);
        var unknown = JsonSerializer.Deserialize<Device>("""{"id":"b","name":"x","update_available":null,"update_requested_at":null}""")!;
        Assert.Null(unknown.UpdateAvailable);
        Assert.Null(unknown.UpdateRequestedAt);
    }

    // ---- rates ----

    [Fact]
    public void RatesComeFromTheChangeBetweenTwoSamples()
    {
        var rates = new NetRates();
        Assert.Equal((null, null), rates.Update("a", 1000, 2000, T0));
        var (rx, tx) = rates.Update("a", 6000, 4000, T0.AddSeconds(5));
        Assert.Equal(1000, rx);
        Assert.Equal(400, tx);
        // The same cached sample read again keeps the rate (no blank, no zero).
        Assert.Equal((1000.0, 400.0), rates.Update("a", 6000, 4000, T0.AddSeconds(5)));
        // A reboot resets the counters: no rate rather than a negative one.
        Assert.Equal((null, null), rates.Update("a", 10, 10, T0.AddSeconds(10)));
        Assert.Equal((10.0, 0.0), rates.Update("a", 60, 10, T0.AddSeconds(15)));
        // Offline: the first sample after it has no rate again.
        rates.Forget("a");
        Assert.Equal((null, null), rates.Update("a", 100, 100, T0.AddSeconds(20)));
        // Devices are kept apart.
        Assert.Equal((null, null), rates.Update("b", 100, 100, T0.AddSeconds(20)));
    }

    [Fact]
    public void ARateNeedsTimeAndBothTotals()
    {
        Assert.Null(NetRates.Rate(null, 10, 5));
        Assert.Null(NetRates.Rate(10, null, 5));
        Assert.Null(NetRates.Rate(10, 20, 0));
        Assert.Null(NetRates.Rate(20, 10, 5));
        Assert.Equal(2, NetRates.Rate(10, 20, 5));
    }

    // ---- alerts ----

    [Fact]
    public void AnAlertNeedsThreePollsInARowAndIsNotRepeatedUntilBelow85()
    {
        var alerts = new FleetAlerts();
        Assert.Empty(alerts.Observe([Item("a", disk: 93)]));
        Assert.Empty(alerts.Observe([Item("a", disk: 95)]));
        var fired = alerts.Observe([Item("a", disk: 93)]);
        var alert = Assert.Single(fired);
        Assert.Equal(FleetAlerts.Disk, alert.Metric);
        Assert.Equal("venture: disk %93 dolu", alert.Text);
        // Still high, or back between 85 and 90: no new notification.
        Assert.Empty(alerts.Observe([Item("a", disk: 97)]));
        Assert.Empty(alerts.Observe([Item("a", disk: 87)]));
        for (var i = 0; i < 3; i++) Assert.Empty(alerts.Observe([Item("a", disk: 92)]));
        // Under 85 clears it; three more high polls announce it again.
        Assert.Empty(alerts.Observe([Item("a", disk: 80)]));
        Assert.Empty(alerts.Observe([Item("a", disk: 91)]));
        Assert.Empty(alerts.Observe([Item("a", disk: 91)]));
        Assert.Single(alerts.Observe([Item("a", disk: 91)]));
    }

    [Fact]
    public void ABreakInTheStreakStartsItAgain()
    {
        var alerts = new FleetAlerts();
        alerts.Observe([Item("a", cpu: 95)]);
        alerts.Observe([Item("a", cpu: 95)]);
        Assert.Empty(alerts.Observe([Item("a", cpu: 50)]));
        Assert.Empty(alerts.Observe([Item("a", cpu: 95)]));
        Assert.Empty(alerts.Observe([Item("a", cpu: null)]));
        Assert.Empty(alerts.Observe([Item("a", cpu: 95)]));
        Assert.Empty(alerts.Observe([Item("a", cpu: 95)]));
        Assert.Equal(FleetAlerts.Cpu, Assert.Single(alerts.Observe([Item("a", cpu: 95)])).Metric);
    }

    [Fact]
    public void MetricsAndDevicesAreCountedSeparately()
    {
        var alerts = new FleetAlerts();
        for (var i = 0; i < 2; i++) Assert.Empty(alerts.Observe([Item("a", cpu: 95, mem: 95), Item("b", disk: 99, name: "db")]));
        var fired = alerts.Observe([Item("a", cpu: 95, mem: 95), Item("b", disk: 99, name: "db")]);
        Assert.Equal(3, fired.Count);
        Assert.Contains(fired, f => f.DeviceId == "a" && f.Metric == FleetAlerts.Memory && f.Text == "venture: bellek %95 dolu");
        Assert.Contains(fired, f => f.DeviceId == "b" && f.Metric == FleetAlerts.Disk);
    }

    [Fact]
    public void GoingOfflineIsAnnouncedOnceUntilBackOnline()
    {
        var alerts = new FleetAlerts();
        // Offline from the first poll: it was never seen online, nothing to announce.
        Assert.Empty(alerts.Observe([Item("b", online: false)]));
        Assert.Empty(alerts.Observe([Item("a")]));
        var off = Assert.Single(alerts.Observe([Item("a", online: false)]));
        Assert.Equal(FleetAlerts.Offline, off.Metric);
        Assert.Equal("venture: çevrimdışı oldu", off.Text);
        Assert.Empty(alerts.Observe([Item("a", online: false)]));
        Assert.Empty(alerts.Observe([Item("a")]));
        Assert.Single(alerts.Observe([Item("a", online: false)]));
    }

    // ---- levels, texts, polling ----

    [Fact]
    public void LevelsAndPollIntervals()
    {
        Assert.Equal(FleetLevel.Normal, FleetMonitor.Level(74.9));
        Assert.Equal(FleetLevel.Warning, FleetMonitor.Level(75));
        Assert.Equal(FleetLevel.Danger, FleetMonitor.Level(90));
        Assert.Equal(FleetLevel.Normal, FleetMonitor.Level(null));
        Assert.Equal(TimeSpan.FromSeconds(5), FleetMonitor.PollInterval(visible: true, history: true));
        Assert.Equal(TimeSpan.FromSeconds(60), FleetMonitor.PollInterval(visible: false, history: true));
        Assert.Null(FleetMonitor.PollInterval(visible: false, history: false));
    }

    [Fact]
    public void CardTexts()
    {
        Assert.Equal("3 g 4 sa", FleetText.Uptime(3 * 86400 + 4 * 3600 + 59));
        Assert.Equal("5 sa 12 dk", FleetText.Uptime(5 * 3600 + 12 * 60));
        Assert.Equal("7 dk", FleetText.Uptime(7 * 60 + 30));
        Assert.Equal("", FleetText.Uptime(null));
        var inv = CultureInfo.InvariantCulture;
        Assert.Equal("512 B", FleetText.Bytes(512, inv));
        Assert.Equal("1.5 KB", FleetText.Bytes(1536, inv));
        Assert.Equal("120 GB", FleetText.Bytes(120.0 * 1024 * 1024 * 1024, inv));
        Assert.Equal("1,5 KB", FleetText.Bytes(1536, CultureInfo.GetCultureInfo("tr-TR")));
        Assert.Equal("2 MB/s", FleetText.Rate(2 * 1048576, inv));
        Assert.Equal("", FleetText.Rate(null, inv));
        Assert.Equal("%13", FleetText.Percent(12.5));
        Assert.Equal("–", FleetText.Percent(null));
        Assert.Equal("Yanıt vermedi", FleetText.Error("timeout"));
        Assert.Equal("disk full", FleetText.Error("disk full"));
        Assert.StartsWith("C:\\ · ", FleetText.Disk(new FleetHealth { DiskMount = "C:\\", DiskAvailableBytes = 120.0 * 1024 * 1024 * 1024 }));
        Assert.Equal("Bu sunucuda güncelleme için bir kez sudo izni gerekiyor",
            FleetText.UpdateError(new GatewayException(GatewayErrorKind.Http, 409, "needs_root", "x")));
        Assert.Equal("Bunun için yönetici veya sahip rolü gerekir",
            FleetText.UpdateError(new GatewayException(GatewayErrorKind.Http, 403, "forbidden", "x")));
    }

    [Fact]
    public void UpdateAllSkipsOfflineAndRequestedDevices()
    {
        Device D(string id, bool? available, bool online = true, string? requested = null) =>
            new() { Id = id, Name = id, Online = online, UpdateAvailable = available, UpdateRequestedAt = requested };
        var devices = new[] { D("a", true), D("b", true, online: false), D("c", true, requested: "2026-12-10T11:00:00Z"), D("d", false), D("e", null) };
        Assert.Equal(["a"], FleetMonitor.UpdateCandidates(devices).Select(d => d.Id).ToArray());
        Assert.True(FleetMonitor.OfferUpdateAll(devices));
        Assert.False(FleetMonitor.OfferUpdateAll([D("a", true), D("c", true, requested: "x")]));
        Assert.True(FleetMonitor.CanUpdate("owner"));
        Assert.True(FleetMonitor.CanUpdate(null));
        Assert.False(FleetMonitor.CanUpdate("viewer"));
    }

    [Fact]
    public void HistoryKeepsTenMinutesAndSkipsTheSameSample()
    {
        var history = new FleetHistory(capacity: 3);
        history.Add("a", new FleetHealth { CpuPercent = 10, MemoryPercent = 50 }, "t1");
        history.Add("a", new FleetHealth { CpuPercent = 10, MemoryPercent = 50 }, "t1");
        Assert.Single(history.Cpu("a"));
        for (var i = 2; i <= 5; i++) history.Add("a", new FleetHealth { CpuPercent = i * 10, MemoryPercent = 150 }, "t" + i);
        Assert.Equal([30.0, 40, 50], history.Cpu("a").ToArray());
        Assert.Equal([100.0, 100, 100], history.Memory("a").ToArray());
        Assert.Empty(history.Cpu("none"));
    }

    // ---- monitoring history CSV ----

    [Fact]
    public void CsvLinesUseInvariantNumbersAndEmptyCellsForNull()
    {
        var saved = CultureInfo.CurrentCulture;
        try
        {
            // A comma decimal culture must not leak into the file.
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("tr-TR");
            var h = new FleetHealth { CpuPercent = 12.5, MemoryPercent = 75, DiskPercent = 60.123, DiskMount = "C:\\", Load1 = null, UptimeSeconds = 273600 };
            Assert.Equal("2026-12-10T14:30:00+03:00,12.5,75,60.12,C:\\,1234.5,,,273600", MonitorHistory.Line(T0, h, 1234.5, null));
            Assert.Equal("\"/mnt/a,b\"", MonitorHistory.Cell("/mnt/a,b"));
            Assert.Equal("\"say \"\"hi\"\"\"", MonitorHistory.Cell("say \"hi\""));
            Assert.Equal(9, MonitorHistory.Header.Split(',').Length);
            Assert.StartsWith("time,cpu_percent,memory_percent,disk_percent,disk_mount,net_rx_bytes_per_s,net_tx_bytes_per_s,load1,uptime_seconds", MonitorHistory.Header);
        }
        finally { CultureInfo.CurrentCulture = saved; }
    }

    [Fact]
    public void RowsAreWrittenForOnlineDevicesWithRatesFromTheirPreviousRow()
    {
        var rates = new NetRates();
        FleetItem Net(string id, double rx, double tx, bool online = true, string name = "web/1") => new()
        {
            Id = id, Name = name, Online = online,
            Health = online ? new FleetHealth { CpuPercent = 1, NetworkReceivedBytes = rx, NetworkTransmittedBytes = tx } : null,
        };
        var first = MonitorHistory.Rows([Net("a", 1000, 0), Net("b", 0, 0, online: false, name: "db")], rates, T0);
        var row = Assert.Single(first);
        Assert.Equal(Path.Combine("web-1", "2026-12-10 izleme.csv"), row.Path);
        Assert.Equal("2026-12-10T14:30:00+03:00,1,,,,,,,", row.Line);
        var second = MonitorHistory.Rows([Net("a", 7000, 600)], rates, T0.AddSeconds(60));
        Assert.Equal("2026-12-10T14:31:00+03:00,1,,,,100,10,,", Assert.Single(second).Line);
        // Offline in between: the next row starts without a rate.
        Assert.Empty(MonitorHistory.Rows([Net("a", 0, 0, online: false)], rates, T0.AddSeconds(120)));
        Assert.Equal("2026-12-10T14:33:00+03:00,1,,,,,,,", Assert.Single(MonitorHistory.Rows([Net("a", 9000, 900)], rates, T0.AddSeconds(180))).Line);
    }

    [Fact]
    public void TheDayFileIsNamedByTheLocalDate()
    {
        Assert.Equal("2026-12-10 izleme.csv", MonitorHistory.FileName(new DateOnly(2026, 12, 10)));
        // 00:30 local (+03:00) is still the 10th here, though it is the 9th in UTC.
        var lateNight = new DateTimeOffset(2026, 12, 10, 0, 30, 0, TimeSpan.FromHours(3));
        var row = Assert.Single(MonitorHistory.Rows([Item("a")], new NetRates(), lateNight));
        Assert.EndsWith("2026-12-10 izleme.csv", row.Path);
    }

    [Fact]
    public void RetentionDeletesOnlyExactOldHistoryFilesToo()
    {
        var today = new DateOnly(2026, 12, 9);
        var names = new[]
        {
            "2026-09-09 izleme.csv",
            "2026-09-10 izleme.csv",
            "2026-09-09 ai-operations.jsonl",
            "2020-01-01 izleme.csv.bak",
            "copy 2020-01-01 izleme.csv",
            "2020-01-01 Izleme.csv",
            "2020-01-01 izleme.CSV",
        };
        Assert.Equal(["2026-09-09 izleme.csv", "2026-09-09 ai-operations.jsonl"], AuditLog.Expired(names, today, 90).ToArray());
    }

    [Fact]
    public void AppendWritesTheHeaderOnceAndNeverRecreatesAMissingFolder()
    {
        var root = Path.Combine(Path.GetTempPath(), "wc-monitor-" + Guid.NewGuid().ToString("N"));
        try
        {
            Assert.Throws<DirectoryNotFoundException>(() => MonitorHistory.Append(root, Path.Combine("a", "2026-12-10 izleme.csv"), "x"));
            Assert.False(Directory.Exists(root));
            Directory.CreateDirectory(root);
            var rel = Path.Combine("a", "2026-12-10 izleme.csv");
            MonitorHistory.Append(root, rel, "1");
            MonitorHistory.Append(root, rel, "2");
            Assert.Equal([MonitorHistory.Header, "1", "2"], File.ReadAllLines(Path.Combine(root, rel)));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    // ---- remote update for this computer ----

    [Fact]
    public void ARemoteRequestIsActedOnOncePerRequest()
    {
        var mine = new Device { Id = "AAAA-1", Name = "me", UpdateRequestedAt = "2026-12-10T11:00:00Z" };
        var other = new Device { Id = "bbbb", Name = "x", UpdateRequestedAt = "2026-12-10T11:05:00Z" };
        Device[] devices = [mine, other];
        Assert.Equal((RemoteUpdateStep.Start, "2026-12-10T11:00:00Z"), RemoteUpdate.Decide(devices, "aaaa-1", null, packaged: false, updateAvailable: true));
        Assert.Equal(RemoteUpdateStep.None, RemoteUpdate.Decide(devices, "aaaa-1", "2026-12-10T11:00:00Z", false, true).Step);
        Assert.Equal(RemoteUpdateStep.CheckReleases, RemoteUpdate.Decide(devices, "aaaa-1", null, false, updateAvailable: false).Step);
        Assert.Equal(RemoteUpdateStep.StoreUpdate, RemoteUpdate.Decide(devices, "aaaa-1", null, packaged: true, updateAvailable: false).Step);
        // A new request (another time) is acted on again.
        mine.UpdateRequestedAt = "2026-12-10T12:00:00Z";
        Assert.Equal(RemoteUpdateStep.Start, RemoteUpdate.Decide(devices, "aaaa-1", "2026-12-10T11:00:00Z", false, true).Step);
        // No request, no own device, or not paired: nothing.
        mine.UpdateRequestedAt = null;
        Assert.Equal(RemoteUpdateStep.None, RemoteUpdate.Decide(devices, "aaaa-1", null, false, true).Step);
        Assert.Equal(RemoteUpdateStep.None, RemoteUpdate.Decide(devices, "cccc", null, false, true).Step);
        Assert.Equal(RemoteUpdateStep.None, RemoteUpdate.Decide(devices, null, null, false, true).Step);
    }

    [Fact]
    public void OnlyTheDeviceIdIsReadFromTheAgentConfig()
    {
        Assert.Equal("d-1", RemoteUpdate.DeviceIdFromConfig("""{"deviceId":"d-1","deviceToken":"secret","approvalKey":"k"}"""));
        Assert.Null(RemoteUpdate.DeviceIdFromConfig("""{"deviceToken":"secret"}"""));
        Assert.Null(RemoteUpdate.DeviceIdFromConfig("not json"));
        Assert.Null(RemoteUpdate.DeviceIdFromConfig("""["deviceId"]"""));
    }
}
