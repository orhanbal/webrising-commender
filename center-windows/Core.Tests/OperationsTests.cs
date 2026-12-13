using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class OperationsTests
{
    private const string List = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_exec","summary":"systemctl restart nginx","state":"UNKNOWN",
           "error":"device did not answer","requestedBy":"mcp:Claude","createdAt":"2026-12-12T10:00:00.000Z",
           "updatedAt":"2026-12-12T10:01:00.000Z","finishedAt":null},
          {"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"ssh-0123456789abcdef01234567","deviceName":"web",
           "targetKind":"ssh","actionKind":"fs_delete","summary":"/var/tmp/x","state":"SUCCEEDED","error":null,
           "requestedBy":"owner@example.com","createdAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:00:02.000Z",
           "finishedAt":"2026-12-12T11:00:02.000Z"},
          {"id":"01939a6d-0000-7000-8000-000000000003","deviceId":null,"deviceName":null,"targetKind":"agent",
           "actionKind":"terminal_input","summary":"","state":"INTERRUPTED","error":null,"requestedBy":"app",
           "createdAt":"2026-12-01T09:00:00.000Z","updatedAt":"2026-12-01T09:05:00.000Z","finishedAt":"2026-12-01T09:05:00.000Z"},
          {"id":"01939a70-0000-7000-8000-000000000004","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_kill","summary":"pid 42","state":"RUNNING","error":null,"requestedBy":"app",
           "createdAt":"2026-12-12T12:00:00.000Z","updatedAt":"2026-12-12T12:00:00.000Z","finishedAt":null},
          {"id":"01939a71-0000-7000-8000-000000000005","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_exec","summary":"x","state":"NOT_EXECUTED_PROVEN","error":"not sent",
           "requestedBy":"app","createdAt":"2026-12-12T09:00:00.000Z","updatedAt":"2026-12-12T09:00:00.000Z",
           "finishedAt":"2026-12-12T09:00:00.000Z"},
          {"deviceName":"no id is skipped"}, 7
        ],"observedAt":"2026-12-12T12:00:05.000Z"}
        """;

    private static OperationPage Page() => Operations.Parse(List)!;

    [Fact]
    public void ReadsTheListNewestFirst()
    {
        var p = Page();
        Assert.Equal(5, p.Items.Count);
        Assert.Equal(["RUNNING", "SUCCEEDED", "UNKNOWN", "NOT_EXECUTED_PROVEN", "INTERRUPTED"], p.Items.Select(i => i.State));
        Assert.Equal(DateTimeOffset.Parse("2026-12-12T12:00:05Z"), p.ObservedAt);
        var unknown = p.Items.Single(i => i.State == "UNKNOWN");
        Assert.Equal("venture", unknown.DeviceName);
        Assert.Equal("process_exec", unknown.ActionKind);
        Assert.Equal("systemctl restart nginx", unknown.Summary);
        Assert.Equal("device did not answer", unknown.Error);
        Assert.Equal("mcp:Claude", unknown.RequestedBy);
        Assert.Null(unknown.FinishedAt);
        Assert.Null(unknown.Result);
        Assert.True(unknown.NeedsAttention);
        var ssh = p.Items.Single(i => i.State == "SUCCEEDED");
        Assert.True(ssh.IsSsh);
        Assert.Equal("ssh-0123456789abcdef01234567", ssh.DeviceId);
        Assert.Null(ssh.Error);
        var orphan = p.Items.Single(i => i.State == "INTERRUPTED");
        Assert.Null(orphan.DeviceId);
        Assert.Null(orphan.DeviceName);
    }

    [Fact]
    public void MapsEveryStateToItsBadge()
    {
        Assert.Equal(OperationTone.Success, Operations.Tone("SUCCEEDED"));
        Assert.Equal(OperationTone.Failed, Operations.Tone("FAILED"));
        Assert.Equal(OperationTone.Attention, Operations.Tone("UNKNOWN"));
        Assert.Equal(OperationTone.Attention, Operations.Tone("INTERRUPTED"));
        Assert.Equal(OperationTone.NotRun, Operations.Tone("NOT_EXECUTED_PROVEN"));
        Assert.Equal(OperationTone.NotRun, Operations.Tone("DENIED"));
        foreach (var s in new[] { "APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING" }) Assert.Equal(OperationTone.InProgress, Operations.Tone(s));
        // A state from a newer server: neutral, never green.
        Assert.Equal(OperationTone.NotRun, Operations.Tone("SOMETHING_NEW"));
    }

    [Fact]
    public void FiltersAttentionRunningAndFinished()
    {
        var items = Page().Items;
        Assert.Equal(5, Operations.Filter(items, OperationFilter.All).Count);
        Assert.Equal(["UNKNOWN", "INTERRUPTED"], Operations.Filter(items, OperationFilter.Attention).Select(i => i.State));
        Assert.Equal(["RUNNING"], Operations.Filter(items, OperationFilter.Running).Select(i => i.State));
        Assert.Equal(["SUCCEEDED", "NOT_EXECUTED_PROVEN", "INTERRUPTED"], Operations.Filter(items, OperationFilter.Finished).Select(i => i.State));
        Assert.False(Operations.Matches("UNKNOWN", OperationFilter.Running));
        Assert.False(Operations.Matches("UNKNOWN", OperationFilter.Finished));
    }

    [Fact]
    public void CountsUnknownAndRecentInterruptedForTheBadge()
    {
        var items = Page().Items;
        Assert.Equal(1, Operations.AttentionCount(items, DateTimeOffset.Parse("2026-12-12T12:00:00Z")));
        Assert.Equal(2, Operations.AttentionCount(items, DateTimeOffset.Parse("2026-12-05T12:00:00Z")));
        Assert.Equal(0, Operations.AttentionCount([], DateTimeOffset.UtcNow));
    }

    [Fact]
    public void BuildsThePaths()
    {
        Assert.Equal("/api/operations?limit=200", Operations.ListPath());
        Assert.Equal("/api/operations?limit=200&deviceId=7b0c1d2e-0000-4000-8000-000000000001", Operations.ListPath("7B0C1D2E-0000-4000-8000-000000000001"));
        Assert.Equal("/api/operations?limit=200&deviceId=ssh-0123456789abcdef01234567", Operations.ListPath("ssh-0123456789abcdef01234567"));
        Assert.Equal("/api/operations?limit=200", Operations.ListPath("../etc"));
        Assert.Equal("/api/operations?limit=1", Operations.ListPath(null, 0));
        Assert.Equal("/api/operations/01939a6e-0000-7000-8000-000000000001", Operations.ItemPath("01939A6E-0000-7000-8000-000000000001"));
        Assert.Null(Operations.ItemPath("x/../y"));
    }

    [Fact]
    public void ReadsTheDetailWithMessageAndBoundedResult()
    {
        var d = Operations.Detail(JsonNode.Parse("""
            {"item":{"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"d","deviceName":"web","targetKind":"agent",
             "actionKind":"process_exec","summary":"uptime","state":"SUCCEEDED","error":null,"requestedBy":"app",
             "createdAt":"2026-12-12T11:00:00Z","updatedAt":"2026-12-12T11:00:02Z","finishedAt":"2026-12-12T11:00:02Z",
             "result":{"exitCode":0,"stdout":"up 3 days ü"},"message":"The operation succeeded."}}
            """)!.AsObject())!;
        Assert.Equal("The operation succeeded.", d.Message);
        Assert.Contains("\n", d.Result);
        Assert.Contains("up 3 days ü", d.Result);
        Assert.Equal(0, JsonNode.Parse(d.Result!)!["exitCode"]!.GetValue<int>());
        // A viewer gets no result key; a null result is "no result".
        Assert.Null(Operations.Detail(JsonNode.Parse("""{"item":{"id":"a","state":"FAILED"}}""")!.AsObject())!.Result);
        Assert.Null(Operations.Detail(JsonNode.Parse("""{"item":{"id":"a","state":"FAILED","result":null}}""")!.AsObject())!.Result);
        Assert.Null(Operations.Detail(new JsonObject()));
        var text = Operations.ResultText(JsonValue.Create(new string('x', Operations.ResultMaxChars + 50)))!;
        Assert.Equal(Operations.ResultMaxChars + 2, text.Length);
        Assert.EndsWith("\n…", text);
        Assert.Equal("plain", Operations.ResultText(JsonValue.Create("plain")));
    }

    [Fact]
    public void TheWarningsAreTheAgreedTexts()
    {
        Assert.Equal("Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.", Operations.Warning("UNKNOWN"));
        Assert.Equal("Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister.", Operations.Warning("INTERRUPTED"));
        Assert.Equal("Çalışmadı; onay iade edildi.", Operations.Warning("NOT_EXECUTED_PROVEN"));
        Assert.Null(Operations.Warning("SUCCEEDED"));
        Assert.Equal("It may have run; check the device. Retrying needs a new approval.",
            L.In("en", "Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister."));
        Assert.Equal("Belirsiz", Operations.StateText("UNKNOWN"));
        Assert.Equal("FUTURE", Operations.StateText("FUTURE"));
    }

    [Fact]
    public void TheDetailRowsHaveEveryField()
    {
        var item = Page().Items.Single(i => i.State == "UNKNOWN");
        item.Message = "may have run";
        var rows = Operations.Fields(item, DateTimeOffset.Parse("2026-12-12T12:00:00Z"));
        var values = rows.Select(r => r.Value).ToList();
        Assert.Contains("venture · 7b0c1d2e-0000-4000-8000-000000000001", values);
        Assert.Contains("systemctl restart nginx", values);
        Assert.Contains("device did not answer", values);
        Assert.Contains("may have run", values);
        Assert.Contains(item.Id, values);
        Assert.DoesNotContain(rows, r => r.Label == "Bitti");
    }
}
