using System.Globalization;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class MetricHistoryTests
{
    // 5-minute buckets; 10:10 is missing (a gap of 10 min > 1.5 × 5 min); 10:20 has no CPU; 10:25 and 10:30 mostly offline.
    private const string Reply = """
        {"target":{"kind":"device","id":"3f2504e0-4f89-41d3-9a0c-0305e82c3301","name":"venture"},"range":"24h","stepSeconds":300,
         "from":"2026-12-11T12:00:00.000Z","to":"2026-12-12T12:00:00.000Z",
         "points":[
          {"t":"2026-12-12T10:00:00.000Z","online":1,"cpu":12.5,"cpuMax":30,"mem":40,"memMax":41,"disk":91.2,"load1":0.4,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":55},
          {"t":"2026-12-12T10:05:00.000Z","online":1,"cpu":14,"cpuMax":22.1,"mem":41,"memMax":42,"disk":91.3,"load1":0.5,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":56},
          {"t":"2026-12-12T10:15:00.000Z","online":1,"cpu":20,"cpuMax":25,"mem":42,"memMax":43,"disk":91.4,"load1":1.5,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":58},
          {"t":"2026-12-12T10:20:00.000Z","online":0.8,"cpu":null,"cpuMax":null,"mem":43,"memMax":44,"disk":91.5,"load1":0.9,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":null},
          {"t":"2026-12-12T10:25:00.000Z","online":0.2,"cpu":5,"cpuMax":5,"mem":44,"memMax":44,"disk":91.5,"load1":0.1,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":50},
          {"t":"2026-12-12T10:30:00.000Z","online":0,"cpu":null,"cpuMax":null,"mem":null,"memMax":null,"disk":null,"load1":null,"swap":null,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":null},
          {"t":"2026-12-12T10:35:00.000Z","online":1,"cpu":7,"cpuMax":9,"mem":45,"memMax":45,"disk":91.6,"load1":0.2,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":51}
         ],
         "series":["cpu","mem","disk","load1","swap","cpuTemp","futureSeries"]}
        """;

    private static MetricHistory History() => MetricHistories.Parse(Reply)!;

    [Fact]
    public void ReadsTheReply()
    {
        var h = History();
        Assert.Equal("device", h.TargetKind);
        Assert.Equal("venture", h.TargetName);
        Assert.Equal("24h", h.Range);
        Assert.Equal(300, h.StepSeconds);
        Assert.Equal(DateTimeOffset.Parse("2026-12-11T12:00:00Z", CultureInfo.InvariantCulture), h.From);
        Assert.Equal(7, h.Points.Count);
        Assert.Equal(12.5, h.Points[0]["cpu"]);
        Assert.Equal(30, h.Points[0]["cpuMax"]);
        Assert.Null(h.Points[3]["cpu"]);
        Assert.Equal(0.2, h.Points[4].Online);
        // Only known series, in chart order; an unknown one in the list is ignored.
        Assert.Equal(["cpu", "mem", "disk", "load1", "swap", "cpuTemp"], h.Series);
    }

    [Fact]
    public void SeriesComeFromThePointsWhenTheListIsMissingAndEmptyOnesAreDropped()
    {
        var h = MetricHistories.Parse("""
            {"range":"7d","points":[{"t":"2026-12-12T10:00:00Z","online":1,"cpu":1,"gpuTemp":70,"gpuUtil":null}],"series":null}
            """)!;
        Assert.Equal(["cpu", "gpuTemp"], h.Series);
        // A series the server lists without any value is not drawn.
        var listed = MetricHistories.Parse("""{"range":"1h","points":[{"t":"2026-12-12T10:00:00Z","cpu":1}],"series":["cpu","mem"]}""")!;
        Assert.Equal(["cpu"], listed.Series);
    }

    [Fact]
    public void FallsBackToTheRangeStepAndDefaultRange()
    {
        var h = MetricHistories.Parse("""{"range":"30d","points":[]}""")!;
        Assert.Equal(6 * 3600, h.StepSeconds);
        Assert.Empty(h.Points);
        Assert.Empty(h.Series);
        Assert.Equal("24h", MetricHistories.Parse("""{"range":"2w"}""")!.Range);
        // Points without a time are skipped; unsorted points are sorted.
        var sorted = MetricHistories.Parse("""
            {"range":"1h","points":[{"t":"2026-12-12T10:02:00Z","cpu":2},{"cpu":9},{"t":"2026-12-12T10:01:00Z","cpu":1}]}
            """)!;
        Assert.Equal([1.0, 2.0], sorted.Points.Select(p => p["cpu"]!.Value));
        Assert.Equal(60, sorted.StepSeconds);
    }

    [Fact]
    public void MapsRangesToStepsAndPaths()
    {
        Assert.Equal(["1h", "6h", "24h", "7d", "30d", "90d", "1y"], MetricHistories.Ranges);
        Assert.Equal("24h", MetricHistories.DefaultRange);
        Assert.Equal(60, MetricHistories.StepFor("1h"));
        Assert.Equal(60, MetricHistories.StepFor("6h"));
        Assert.Equal(300, MetricHistories.StepFor("24h"));
        Assert.Equal(3600, MetricHistories.StepFor("7d"));
        Assert.Equal(21600, MetricHistories.StepFor("30d"));
        Assert.Equal(86400, MetricHistories.StepFor("90d"));
        Assert.Equal(86400, MetricHistories.StepFor("1y"));
        Assert.Equal(TimeSpan.FromDays(365), MetricHistories.Duration("1y"));
        Assert.True(MetricHistories.ShowsClock("24h"));
        Assert.False(MetricHistories.ShowsClock("7d"));

        var device = DeviceSubject.Device("3F2504E0-4F89-41D3-9A0C-0305E82C3301", "venture");
        Assert.Equal("/api/devices/3f2504e0-4f89-41d3-9a0c-0305e82c3301/metrics?range=7d", MetricHistories.Path(device, "7d"));
        var ssh = DeviceSubject.Ssh("ssh-0123456789abcdef01234567", "web");
        Assert.Equal("/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=1y", MetricHistories.Path(ssh, "1y"));
        // An unknown range asks for the default; an id the server would refuse has no path.
        Assert.Equal("/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=24h", MetricHistories.Path(ssh, "2w"));
        Assert.Null(MetricHistories.Path(DeviceSubject.Device("../x", "x"), "1h"));
        Assert.Null(MetricHistories.Path(DeviceSubject.Ssh("ssh-zz", "x"), "1h"));
    }

    [Fact]
    public void BreaksLinesAtGapsAndMissingValues()
    {
        var h = History();
        // CPU: 10:00–10:05 | (10:10 missing) 10:15 | (10:20 null) 10:25 | (10:30 null) 10:35.
        var cpu = MetricHistories.Segments(h, "cpu");
        Assert.Equal([2, 1, 1, 1], cpu.Select(s => s.Points.Count));
        Assert.Equal(12.5, cpu[0].Points[0].V);
        // Memory has a value at 10:20, so 10:15–10:25 is one run.
        var mem = MetricHistories.Segments(h, "mem");
        Assert.Equal([2, 3, 1], mem.Select(s => s.Points.Count));
        Assert.Equal(TimeSpan.FromMinutes(7.5), MetricHistories.GapLimit(300));
        Assert.Empty(MetricHistories.Segments(h, "gpuTemp"));
    }

    [Fact]
    public void JoinsPointsJustUnderOneAndAHalfSteps()
    {
        var h = MetricHistories.Parse("""
            {"range":"1h","stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:01:30Z","cpu":2},{"t":"2026-12-12T10:03:01Z","cpu":3}]}
            """)!;
        Assert.Equal([2, 1], MetricHistories.Segments(h, "cpu").Select(s => s.Points.Count));
    }

    [Fact]
    public void ShadesMostlyOfflineBuckets()
    {
        var spans = MetricHistories.OfflineSpans(History());
        var span = Assert.Single(spans);
        // 10:25 (0.2) and 10:30 (0) merge; 10:20 (0.8) is online.
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T10:25:00Z", CultureInfo.InvariantCulture), span.From);
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T10:35:00Z", CultureInfo.InvariantCulture), span.To);
    }

    [Fact]
    public void ChoosesAxes()
    {
        var h = History();
        Assert.Equal((0, 100), MetricHistories.Axis(h, "cpu"));
        Assert.Equal((0, 100), MetricHistories.Axis(h, "swap"));
        // Load: 0 to a little above the highest (1.5 × 1.2).
        Assert.Equal((0, 1.8), MetricHistories.Axis(h, "load1"));
        // Temperatures: rounded to tens around 50–58.
        Assert.Equal((40, 70), MetricHistories.Axis(h, "cpuTemp"));
        Assert.Equal((0, 1), MetricHistories.Axis(h, "gpuTemp"));
    }

    [Fact]
    public void FindsTheNearestPoint()
    {
        var h = History();
        var at = DateTimeOffset.Parse("2026-12-12T10:09:00Z", CultureInfo.InvariantCulture);
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T10:05:00Z", CultureInfo.InvariantCulture), MetricHistories.Nearest(h, at)!.T);
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T10:15:00Z", CultureInfo.InvariantCulture), MetricHistories.Nearest(h, at.AddMinutes(2))!.T);
        Assert.Equal(h.Points[0], MetricHistories.Nearest(h, DateTimeOffset.MinValue));
        Assert.Equal(h.Points[^1], MetricHistories.Nearest(h, DateTimeOffset.MaxValue));
        Assert.Null(MetricHistories.Nearest(new MetricHistory(), at));
    }

    [Fact]
    public void WindowAndTicks()
    {
        var h = History();
        var (from, to) = MetricHistories.Window(h, DateTimeOffset.UtcNow);
        Assert.Equal(TimeSpan.FromHours(24), to - from);
        var ticks = MetricHistories.Ticks(from, to, 5);
        Assert.Equal(5, ticks.Count);
        Assert.Equal(from, ticks[0]);
        Assert.Equal(to, ticks[^1]);
        Assert.Equal(from.AddHours(6), ticks[1]);
        // Without from/to: the points' span (up to the end of the last bucket).
        var bare = MetricHistories.Parse("""{"range":"1h","stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:10:00Z","cpu":1}]}""")!;
        var w = MetricHistories.Window(bare, DateTimeOffset.UtcNow);
        Assert.Equal(TimeSpan.FromMinutes(11), w.To - w.From);
    }

    [Fact]
    public void FormatsLabelsInTheViewersTime()
    {
        var zone = TimeZoneInfo.CreateCustomTimeZone("plus3", TimeSpan.FromHours(3), "plus3", "plus3");
        var at = DateTimeOffset.Parse("2026-12-12T22:30:00Z", CultureInfo.InvariantCulture);
        Assert.Equal("01:30", MetricHistories.AxisText(at, "24h", zone));
        Assert.Equal("13.12", MetricHistories.AxisText(at, "7d", zone));
        Assert.Equal("13.12 01:30", MetricHistories.PointTime(at, "7d", 3600, zone));
        Assert.Equal("13.12.2026", MetricHistories.PointTime(at, "1y", 86400, zone));
    }

    [Fact]
    public void FormatsValues()
    {
        var inv = CultureInfo.InvariantCulture;
        Assert.Equal("%42.5", MetricHistories.ValueText("cpu", 42.5, inv));
        Assert.Equal("%40", MetricHistories.ValueText("mem", 40, inv));
        Assert.Equal("1.25", MetricHistories.ValueText("load1", 1.25, inv));
        Assert.Equal("72 °C", MetricHistories.ValueText("gpuTemp", 72.4, inv));
        Assert.Equal("–", MetricHistories.ValueText("cpu", null, inv));
        Assert.Equal(7.0, MetricHistories.Latest(History(), "cpu"));
        Assert.Null(MetricHistories.Latest(History(), "gpuTemp"));
        var h = History();
        var zone = TimeZoneInfo.Utc;
        Assert.Contains("(en yüksek %30)", MetricHistories.PointText(h, h.Points[0], "cpu", zone));
        Assert.StartsWith("10:00 · %12", MetricHistories.PointText(h, h.Points[0], "cpu", zone));
        Assert.EndsWith("· çevrimdışı", MetricHistories.PointText(h, h.Points[4], "mem", zone));
    }

    [Fact]
    public void KnowsWhichSeriesArePercentages()
    {
        Assert.True(MetricHistories.IsPercent("cpu"));
        Assert.True(MetricHistories.IsPercent("gpuMem"));
        Assert.False(MetricHistories.IsPercent("load1"));
        Assert.False(MetricHistories.IsPercent("cpuTemp"));
        Assert.Equal("cpuMax", MetricHistories.MaxSeriesOf("cpu"));
        Assert.Null(MetricHistories.MaxSeriesOf("disk"));
        foreach (var range in MetricHistories.Ranges) Assert.NotEqual(range, MetricHistories.RangeText(range));
        foreach (var series in MetricHistories.KnownSeries) Assert.NotEqual(series, MetricHistories.SeriesTitle(series));
    }

    [Fact]
    public void OpensFromAnAlertWithADeviceOrServer()
    {
        var device = MetricHistories.SubjectOf(new AlertItem { Id = "a", DeviceId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301", TargetName = "venture", Rule = "cpu_high" });
        Assert.NotNull(device);
        Assert.False(device!.IsSsh);
        Assert.Equal("venture", device.Name);
        var ssh = MetricHistories.SubjectOf(new AlertItem { Id = "b", SshTargetId = "ssh-0123456789abcdef01234567", Rule = "disk_full" });
        Assert.True(ssh!.IsSsh);
        Assert.Null(MetricHistories.SubjectOf(new AlertItem { Id = "c", EndpointCheckId = "e1", TargetKind = "endpoint", Rule = "endpoint_down" }));
        Assert.Null(MetricHistories.SubjectOf(new AlertItem { Id = "d", Rule = "cpu_high" }));
    }
}
