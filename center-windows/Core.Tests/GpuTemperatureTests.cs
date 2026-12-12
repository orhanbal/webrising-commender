using System.Globalization;
using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>INF-14: GPUs and temperatures on the İzleme cards, the two temperature alert rules and the alarm details' columns.</summary>
public class GpuTemperatureTests
{
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);
    private static readonly CultureInfo En = CultureInfo.GetCultureInfo("en-US");
    private static readonly CultureInfo Tr = CultureInfo.GetCultureInfo("tr-TR");

    private const string Reply = """
        {"observedAt":"2026-12-12T12:00:00Z","items":[
          {"id":"a","name":"gpu-box","online":true,"status":"online","health":{"cpuPercent":40,
            "gpus":[{"index":1,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":97,"memoryUsedMb":20480,"memoryTotalMb":24564,"temperatureC":96,"powerW":410.5},
                    {"index":0,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":45.4,"memoryUsedMb":3276.8,"memoryTotalMb":24564,"temperatureC":71.6,"powerW":null},
                    {"index":2,"name":"","vendor":"other","utilization":null,"memoryUsedMb":null,"memoryTotalMb":null,"temperatureC":null,"powerW":null}],
            "temperatures":{"cpuC":91.2}}},
          {"id":"b","name":"old","online":true,"status":"online","health":{"cpuPercent":5}},
          {"id":"c","name":"none","online":true,"status":"online","health":{"cpuPercent":5,"gpus":[],"temperatures":{"cpuC":null}}},
          {"id":"d","name":"gone","online":false,"status":"offline","health":{"gpus":[{"index":0,"name":"X","temperatureC":99}],"temperatures":{"cpuC":99}}}]}
        """;

    private static List<FleetItem> Items() => JsonSerializer.Deserialize<FleetReply>(Reply, Web)!.Items;

    [Fact]
    public void ReadsGpusAndTemperatures()
    {
        var items = Items();
        var h = items[0].Health!;
        Assert.Equal(3, h.Gpus!.Count);
        var first = h.Gpus[0];
        Assert.Equal(1, first.Index);
        Assert.Equal("NVIDIA GeForce RTX 4090", first.Name);
        Assert.Equal("nvidia", first.Vendor);
        Assert.Equal(97, first.Utilization);
        Assert.Equal(20480, first.MemoryUsedMb);
        Assert.Equal(24564, first.MemoryTotalMb);
        Assert.Equal(96, first.TemperatureC);
        Assert.Equal(410.5, first.PowerW);
        Assert.Null(h.Gpus[2].Utilization);
        Assert.Equal(91.2, h.Temperatures!.CpuC);
        // An older agent sends neither: nothing, never a false 0.
        Assert.Null(items[1].Health!.Gpus);
        Assert.Null(items[1].Health!.Temperatures);
        Assert.Null(FleetView.CpuTemperature(items[1]));
        Assert.Empty(FleetView.Gpus(items[1]).Shown);
        Assert.Empty(FleetView.Gpus(items[2]).Shown);
        Assert.Null(FleetView.CpuTemperature(items[2]));
    }

    [Fact]
    public void CardsShowTwoGpusByIndexThenPlusN()
    {
        var items = Items();
        var (shown, more) = FleetView.Gpus(items[0]);
        Assert.Equal([0, 1], shown.Select(g => g.Index));
        Assert.Equal(1, more);
        Assert.Equal("+1", FleetText.MoreGpus(more));
        Assert.Equal("", FleetText.MoreGpus(0));
        Assert.Equal(91.2, FleetView.CpuTemperature(items[0]));
        // Offline: no GPU lines and no temperature.
        Assert.Empty(FleetView.Gpus(items[3]).Shown);
        Assert.Null(FleetView.CpuTemperature(items[3]));
    }

    [Fact]
    public void FormatsVramTemperatureAndNames()
    {
        Assert.Equal("3.2 / 24.0 GB", FleetText.Vram(3276.8, 24564, En));
        Assert.Equal("3,2 / 24,0 GB", FleetText.Vram(3276.8, 24564, Tr));
        Assert.Equal("8.0 GB", FleetText.Vram(null, 8192, En));
        Assert.Equal("", FleetText.Vram(null, null, En));
        Assert.Equal("72 °C", FleetText.Temperature(71.6));
        Assert.Equal("", FleetText.Temperature(null));
        Assert.Equal("", FleetText.Temperature(double.NaN));
        Assert.Equal("CPU 91 °C", FleetText.CpuTemperature(91.2));
        Assert.Equal("", FleetText.CpuTemperature(null));
        Assert.Equal("RTX 4090", FleetText.GpuName(new FleetGpu { Name = "NVIDIA GeForce RTX 4090" }));
        Assert.Equal("Radeon RX 7900 XTX", FleetText.GpuName(new FleetGpu { Name = "AMD Radeon RX 7900 XTX" }));
        Assert.Equal("Arc A770", FleetText.GpuName(new FleetGpu { Name = "Intel(R) Arc(TM) A770" }));
        Assert.Equal("GPU 2", FleetText.GpuName(new FleetGpu { Index = 2, Name = "" }));
        Assert.True(FleetText.GpuName(new FleetGpu { Name = new string('x', 40) }).Length <= 24);
        var gpu = Items()[0].Health!.Gpus![1];
        Assert.Equal("RTX 4090 · %45 · 3.2 / 24.0 GB", FleetText.GpuSummary(gpu, En));
        Assert.Equal("GPU 2", FleetText.GpuSummary(Items()[0].Health!.Gpus![2], En));
    }

    [Fact]
    public void TemperatureColours()
    {
        Assert.Equal(FleetLevel.Normal, FleetMonitor.GpuTempLevel(84.9));
        Assert.Equal(FleetLevel.Warning, FleetMonitor.GpuTempLevel(85));
        Assert.Equal(FleetLevel.Warning, FleetMonitor.GpuTempLevel(94.9));
        Assert.Equal(FleetLevel.Danger, FleetMonitor.GpuTempLevel(95));
        Assert.Equal(FleetLevel.Normal, FleetMonitor.GpuTempLevel(null));
        Assert.Equal(FleetLevel.Normal, FleetMonitor.CpuTempLevel(89.9));
        Assert.Equal(FleetLevel.Warning, FleetMonitor.CpuTempLevel(90));
        Assert.Equal(FleetLevel.Warning, FleetMonitor.CpuTempLevel(105));
        Assert.Equal(FleetLevel.Normal, FleetMonitor.CpuTempLevel(null));
    }

    private static AlertItem Alert(string rule, double? value) => new() { Id = "x", Rule = rule, Value = value, TargetName = "gpu-box" };

    [Fact]
    public void RuleTextsAndSettings()
    {
        Assert.Equal("GPU sıcaklığı 88 °C", Alerts.RuleText(Alert("gpu_temp_high", 87.6)));
        Assert.Equal("İşlemci sıcaklığı 92 °C", Alerts.RuleText(Alert("cpu_temp_high", 92)));
        Assert.Equal("GPU sıcaklığı ? °C", Alerts.RuleText(Alert("gpu_temp_high", null)));
        Assert.Equal("GPU sıcaklığı", Alerts.RuleName("gpu_temp_high"));
        Assert.Equal("İşlemci sıcaklığı", Alerts.RuleName("cpu_temp_high"));
        Assert.Equal(AlertDestination.Monitor, Alerts.Destination("gpu_temp_high"));
        Assert.Contains("gpu_temp_high", Alerts.Rules);
        Assert.Contains("cpu_temp_high", Alerts.Rules);
        Assert.Equal("Eşik (°C)", Alerts.ThresholdHeader("gpu_temp_high", "count"));
        Assert.Equal("Eşik (°C)", Alerts.ThresholdHeader("some_new_rule", "celsius"));
        Assert.Equal("Eşik (%)", Alerts.ThresholdHeader("cpu_high", "percent"));
        Assert.Equal("Eşik (ms)", Alerts.ThresholdHeader("endpoint_slow", "ms"));
        Assert.Equal(Alerts.MaxTemperature, Alerts.ThresholdMaximum("cpu_temp_high", "count"));
        Assert.Equal(100, Alerts.ThresholdMaximum("cpu_high", "percent"));
        Assert.Equal(Alerts.MinTemperature, Alerts.ThresholdMinimum("gpu_temp_high", "celsius"));
        Assert.Equal(1, Alerts.ThresholdMinimum("cpu_high", "percent"));
        var settings = AlertJson.Settings("""
            {"rules":[{"rule":"gpu_temp_high","severity":"warning","kind":"celsius","enabled":true,"threshold":85,"clearBelow":80,"samples":3,"source":"default"}],
             "targets":[],"mutes":[],"preferences":{"push":true,"email":false,"minSeverity":"warning"},"canEdit":true}
            """)!;
        Assert.Equal(85, settings.Rules[0].Threshold);
        Assert.Equal(3, settings.Rules[0].Samples);
        var body = Alerts.RuleBody("gpu_temp_high", "d1", null, threshold: 90, samples: 3);
        Assert.Equal("""{"deviceId":"d1","rule":"gpu_temp_high","threshold":90,"samples":3}""", body.ToJsonString());
    }

    [Fact]
    public void AlarmDetailsReadTheTemperatureColumns()
    {
        var context = IncidentContexts.Parse("""
            {"target":{"kind":"device","id":"d1","name":"gpu-box"},
             "metrics":{"samples":[{"at":"2026-12-12T11:38:00Z","cpu":12,"memory":40,"disk":50,"gpuTempMax":91.4,"gpuUtilMax":99,"gpuMemPct":80.5,"cpuTemp":72},
                                   {"at":"2026-12-12T11:39:00Z","cpu":13,"memory":41,"disk":50}]}}
            """)!;
        var s = context.Samples[0];
        Assert.Equal(91.4, s.GpuTempMax);
        Assert.Equal(99, s.GpuUtilMax);
        Assert.Equal(80.5, s.GpuMemPct);
        Assert.Equal(72, s.CpuTemp);
        Assert.Null(context.Samples[1].GpuTempMax);
        Assert.True(IncidentContexts.HasGpuTemp(context.Samples));
        Assert.True(IncidentContexts.HasCpuTemp(context.Samples));
        Assert.False(IncidentContexts.HasGpuTemp([context.Samples[1]]));
        Assert.Equal("91 °C", IncidentContexts.Temperature(s.GpuTempMax));
        Assert.Equal("–", IncidentContexts.Temperature(null));
    }
}
