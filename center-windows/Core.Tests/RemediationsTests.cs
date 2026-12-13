using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class RemediationsTests
{
    private const string Hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    private const string List = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","alertId":"01939a00-0000-7000-8000-0000000000aa","title":"Restart nginx","risk":"medium",
           "state":"PROPOSED","createdBy":"mcp:Claude","createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-14T10:00:00.000Z",
           "decidedBy":null,"finishedAt":null},
          {"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","alertId":null,"title":"Clean /tmp","risk":"low","state":"SUCCEEDED","createdBy":"mcp:Claude",
           "createdAt":"2026-12-13T11:00:00.000Z","expiresAt":"2026-12-14T11:00:00.000Z","decidedBy":"owner@example.com",
           "finishedAt":"2026-12-13T11:05:00.000Z"},
          {"id":"01939a70-0000-7000-8000-000000000003","deviceId":null,"deviceName":null,"targetKind":"agent","alertId":null,
           "title":"Kill runaway","risk":"high","state":"RUNNING","createdBy":"mcp:Claude","createdAt":"2026-12-13T09:00:00.000Z",
           "expiresAt":"2026-12-14T09:00:00.000Z","decidedBy":"owner@example.com","finishedAt":null},
          {"title":"no id"}, 3
        ],"pendingCount":1,"observedAt":"2026-12-13T12:00:00.000Z"}
        """;

    private static readonly string Detail = """
        {"item":{"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001",
          "deviceName":"venture","targetKind":"agent","alertId":null,"title":"Restart nginx","risk":"high","state":"PARTIAL",
          "createdBy":"mcp:Claude","createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-14T10:00:00.000Z",
          "decidedBy":"owner@example.com","finishedAt":"2026-12-13T10:03:00.000Z",
          "diagnosis":"nginx is down after the config change.",
          "steps":[
            {"tool":"service_action","args":{"unit":"nginx","action":"restart"},"why":"bring it back","risk":"medium",
             "result":{"state":"SUCCEEDED","operationId":"01939a6e-0000-7000-8000-0000000000b1","error":null}},
            {"tool":"process_kill","args":{"pid":42,"signal":"KILL"},"why":"stuck worker","risk":"high",
             "result":{"state":"UNKNOWN","operationId":"01939a6e-0000-7000-8000-0000000000b2","error":"device did not answer"}},
            {"tool":"machine_power","args":{"action":"restart","confirm_name":"venture"},"why":"last resort","risk":"high",
             "result":{"state":"SKIPPED","operationId":null,"error":null}}
          ],
          "verify":[{"kind":"service_active","args":{"unit":"nginx"},"expect":"active","result":{"ok":false,"observed":"activeState failed"}},
                    {"kind":"disk_below","args":{"mount":"/","percent":90},"expect":"below"}],
          "waitSeconds":30,"stepsHash":"HASH","decidedAt":"2026-12-13T10:01:00.000Z","decisionReason":null,
          "startedAt":"2026-12-13T10:01:01.000Z","updatedAt":"2026-12-13T10:03:00.000Z","error":"step 2 uncertain",
          "message":"Some steps ran."}}
        """.Replace("HASH", Hash);

    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-13T12:00:00Z");

    [Fact]
    public void ReadsTheListNewestFirstWithThePendingCount()
    {
        var page = Remediations.Parse(List)!;
        Assert.Equal(3, page.Items.Count);
        Assert.Equal(["SUCCEEDED", "PROPOSED", "RUNNING"], page.Items.Select(i => i.State));
        Assert.Equal(1, page.PendingCount);
        var proposed = page.Items[1];
        Assert.Equal("venture", proposed.DeviceName);
        Assert.Equal("01939a00-0000-7000-8000-0000000000aa", proposed.AlertId);
        Assert.Equal("medium", proposed.Risk);
        Assert.False(proposed.IsDetail);
        Assert.Null(page.Items[2].DeviceName);
        Assert.Equal(DateTimeOffset.Parse("2026-12-13T12:00:00Z"), page.ObservedAt);
    }

    [Fact]
    public void WithoutPendingCountCountsTheProposedOnes()
    {
        var page = Remediations.From(new JsonObject { ["items"] = JsonNode.Parse(JsonNode.Parse(List)!["items"]!.ToJsonString()) });
        Assert.Equal(1, page.PendingCount);
    }

    [Fact]
    public void ReadsTheDetailWithStepsChecksAndResults()
    {
        var item = Remediations.Detail((JsonObject)JsonNode.Parse(Detail)!)!;
        Assert.True(item.IsDetail);
        Assert.Equal(Hash, item.StepsHash);
        Assert.Equal(3, item.Steps.Count);
        Assert.Equal([("unit", "nginx"), ("action", "restart")], item.Steps[0].Args);
        Assert.Equal([("pid", "42"), ("signal", "KILL")], item.Steps[1].Args);
        Assert.Equal("SUCCEEDED", item.Steps[0].Result!.State);
        Assert.True(Remediations.StepUncertain(item.Steps[1]));
        Assert.Equal("SKIPPED", item.Steps[2].Result!.State);
        Assert.Null(item.Steps[2].Result!.OperationId);
        Assert.Equal(2, item.Verify.Count);
        Assert.False(item.Verify[0].Result!.Ok);
        Assert.Equal("activeState failed", item.Verify[0].Result!.Observed);
        Assert.Null(item.Verify[1].Result);
        Assert.Equal([("mount", "/"), ("percent", "90")], item.Verify[1].Args);
        Assert.Equal(30, item.WaitSeconds);
        Assert.Equal("step 2 uncertain", item.Error);
        Assert.Equal("Some steps ran.", item.Message);
        // PARTIAL and an uncertain step: both warnings.
        Assert.Equal(OperationTone.Attention, item.Tone);
        var warning = Remediations.Warning(item)!;
        Assert.Contains(L.T("Bir adımın sonucu belirsiz: çalışmış olabilir. Cihazı kontrol edin."), warning);
    }

    [Fact]
    public void ApproveSendsTheHashOfTheDetailOnScreenOnlyWhileItWaits()
    {
        var item = Remediations.Detail((JsonObject)JsonNode.Parse(Detail)!)!;
        Assert.False(Remediations.CanApprove(item, Now)); // PARTIAL
        item.State = Remediations.Proposed;
        Assert.True(Remediations.CanApprove(item, Now));
        Assert.Equal($$"""{"stepsHash":"{{Hash}}"}""", Remediations.ApproveBody(item)!.ToJsonString());
        Assert.False(Remediations.CanApprove(item, DateTimeOffset.Parse("2026-12-14T10:00:01Z"))); // expired
        Assert.False(Remediations.CanReject(item, DateTimeOffset.Parse("2026-12-14T10:00:01Z")));
        // A list item has no steps on screen: no approve.
        var listItem = Remediations.Parse(List)!.Items.Single(i => i.State == "PROPOSED");
        Assert.False(Remediations.CanApprove(listItem, Now));
        Assert.Null(Remediations.ApproveBody(listItem));
        item.StepsHash = "not-a-hash";
        Assert.False(Remediations.CanApprove(item, Now));
        Assert.Null(Remediations.ApproveBody(item));
    }

    [Fact]
    public void CancelWhileApprovedOrRunning()
    {
        Assert.True(Remediations.CanCancel(new RemediationItem { State = "APPROVED" }));
        Assert.True(Remediations.CanCancel(new RemediationItem { State = "RUNNING" }));
        Assert.False(Remediations.CanCancel(new RemediationItem { State = "VERIFYING" }));
        Assert.False(Remediations.CanCancel(new RemediationItem { State = "PROPOSED" }));
    }

    [Fact]
    public void RejectBodyTrimsAndBoundsTheReason()
    {
        Assert.Equal("{}", Remediations.RejectBody("  ").ToJsonString());
        Assert.Equal("""{"reason":"wrong unit"}""", Remediations.RejectBody(" wrong unit ").ToJsonString());
        Assert.Equal(500, Remediations.RejectBody(new string('x', 900))["reason"]!.GetValue<string>().Length);
    }

    [Fact]
    public void OnlyAPersonWhoMayApproveSeesOnayla()
    {
        // An operator: the server says canApprove false; Onayla is hidden, Reddet stays.
        var operatorDetail = Detail.Replace("\"state\":\"PARTIAL\"", "\"state\":\"PROPOSED\"").TrimEnd()[..^1] + ",\"canApprove\":false}";
        var item = Remediations.Detail((JsonObject)JsonNode.Parse(operatorDetail)!)!;
        Assert.False(item.ViewerCanApprove);
        Assert.False(Remediations.CanApprove(item, Now));
        Assert.True(Remediations.CanReject(item, Now));
        // An admin: canApprove true.
        var admin = Remediations.Detail((JsonObject)JsonNode.Parse(operatorDetail.Replace("\"canApprove\":false", "\"canApprove\":true"))!)!;
        Assert.True(Remediations.CanApprove(admin, Now));
        // An older gateway sends no canApprove: nothing regresses, Onayla shows.
        var old = Remediations.Detail((JsonObject)JsonNode.Parse(Detail.Replace("\"state\":\"PARTIAL\"", "\"state\":\"PROPOSED\""))!)!;
        Assert.True(old.ViewerCanApprove);
        Assert.True(Remediations.CanApprove(old, Now));
        // The list too.
        Assert.True(Remediations.Parse(List)!.CanApprove);
        Assert.False(Remediations.Parse(List.TrimEnd()[..^1] + ",\"canApprove\":false}")!.CanApprove);
        Assert.True(Remediations.Parse(List.TrimEnd()[..^1] + ",\"canApprove\":true}")!.CanApprove);
        Assert.NotEqual("", Remediations.AdminOnlyText);
    }

    [Fact]
    public void TheDeviceCardOpensTheListOfThatDevice()
    {
        Assert.Equal("/api/remediations?limit=100&deviceId=7b0c1d2e-0000-4000-8000-000000000001",
            Remediations.ListPath("7B0C1D2E-0000-4000-8000-000000000001"));
        Assert.Equal("/api/remediations?limit=100&deviceId=ssh-0123456789abcdef01234567", Remediations.ListPath("ssh-0123456789abcdef01234567"));
        Assert.Equal("/api/remediations?limit=100", Remediations.ListPath("../devices"));
        Assert.Equal("/api/remediations?limit=100", Remediations.ListPath(""));
        Assert.Equal(L.T("Öneriler"), Remediations.Title(null));
        Assert.Contains("venture", Remediations.Title("venture"));
    }

    [Fact]
    public void PathsRefuseBadIds()
    {
        Assert.Equal("/api/remediations?limit=100", Remediations.ListPath());
        Assert.Equal("/api/remediations/01939a6e-0000-7000-8000-000000000001", Remediations.ItemPath("01939A6E-0000-7000-8000-000000000001"));
        Assert.Null(Remediations.ItemPath("../devices"));
        Assert.Equal("/api/remediations/01939a6e-0000-7000-8000-000000000001/approve", Remediations.ActionPath("01939a6e-0000-7000-8000-000000000001", "approve"));
        Assert.Null(Remediations.ActionPath("01939a6e-0000-7000-8000-000000000001", "run"));
        Assert.Equal("/api/devices/7b0c1d2e-0000-4000-8000-000000000001/operation-journal/reset", OperationJournal.ResetPath("7B0C1D2E-0000-4000-8000-000000000001"));
        Assert.Null(OperationJournal.ResetPath("ssh-0123456789abcdef01234567"));
    }

    [Fact]
    public void FiltersAndTones()
    {
        var items = Remediations.Parse(List)!.Items;
        Assert.Single(Remediations.Filter(items, RemediationFilter.Pending));
        Assert.Single(Remediations.Filter(items, RemediationFilter.Running));
        Assert.Single(Remediations.Filter(items, RemediationFilter.Finished));
        Assert.Equal(3, Remediations.Filter(items, RemediationFilter.All).Count);
        Assert.Equal(OperationTone.Failed, Remediations.Tone("VERIFY_FAILED"));
        Assert.Equal(OperationTone.InProgress, Remediations.Tone("VERIFYING"));
        Assert.Equal(OperationTone.NotRun, Remediations.Tone("EXPIRED"));
        foreach (var state in new[] { "PROPOSED", "APPROVED", "REJECTED", "EXPIRED", "CANCELLED", "RUNNING", "VERIFYING", "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED" })
            Assert.NotEqual(state, Remediations.StateText(state));
    }

    [Fact]
    public void ToolsAndChecksInWords()
    {
        foreach (var tool in new[] { "service_action", "docker_container_action", "server_restart_owner", "server_process_signal", "server_cleanup_run", "process_kill", "fs_delete", "scheduled_task_run_now", "machine_power" })
            Assert.NotEqual(tool, Remediations.ToolText(tool));
        foreach (var kind in new[] { "service_active", "container_running", "disk_below", "endpoint_ok", "alert_resolved", "metric_below" })
            Assert.NotEqual(kind, Remediations.CheckText(kind));
        Assert.Equal("future_tool", Remediations.ToolText("future_tool"));
        var item = Remediations.Detail((JsonObject)JsonNode.Parse(Detail)!)!;
        var confirm = Remediations.ConfirmText(item);
        Assert.Contains("1. " + Remediations.ToolText("service_action") + " — unit: nginx · action: restart", confirm);
        Assert.Contains("3. " + Remediations.ToolText("machine_power"), confirm);
    }

    [Fact]
    public void WatcherAnnouncesNewProposalsAndEndedRunsOnce()
    {
        var watcher = new RemediationWatcher();
        var items = Remediations.Parse(List)!.Items;
        // First read: the PROPOSED one is 2 h old, so nothing is announced.
        Assert.Empty(watcher.Apply(items, Now));
        var fresh = new RemediationItem { Id = "n1", State = "PROPOSED", CreatedAt = Now };
        var notices = watcher.Apply(items.Append(fresh), Now);
        Assert.Single(notices);
        Assert.True(notices[0].IsNew);
        Assert.Empty(watcher.Apply(items.Append(fresh), Now));
        var running = items.Single(i => i.State == "RUNNING");
        running.State = "VERIFY_FAILED";
        notices = watcher.Apply(items.Append(fresh), Now);
        Assert.Single(notices);
        Assert.False(notices[0].IsNew);
        Assert.Equal("VERIFY_FAILED", notices[0].Item.State);
        // After a sign-out the first read is quiet again, except a young proposal.
        watcher.Reset();
        Assert.Single(watcher.Apply(items.Append(fresh), Now));
    }

    [Fact]
    public void ReadsTheJournalStateOfDevicesAndFleetItems()
    {
        var device = System.Text.Json.JsonSerializer.Deserialize<Device>("""{"id":"x","name":"a","online":true,"operationJournal":"corrupt"}""")!;
        Assert.True(OperationJournal.IsCorrupt(device.OperationJournal));
        var old = System.Text.Json.JsonSerializer.Deserialize<Device>("""{"id":"x","name":"a","online":true}""")!;
        Assert.False(OperationJournal.IsCorrupt(old.OperationJournal));
        var fleet = System.Text.Json.JsonSerializer.Deserialize<FleetItem>("""{"id":"x","name":"a","online":true,"operationJournal":"ok"}""")!;
        Assert.False(OperationJournal.IsCorrupt(fleet.OperationJournal));
        Assert.Equal("ok", fleet.OperationJournal);
    }

    [Fact]
    public void ErrorsInWords()
    {
        Assert.Equal(L.T("Adımlar siz bakarken değişti; hiçbir şey çalışmadı. Güncel adımlara bakıp yeniden karar verin."),
            Remediations.ErrorText(new GatewayException(GatewayErrorKind.Http, 409, "steps_hash_mismatch", "x")));
        Assert.Equal(Remediations.Unsupported, Remediations.ErrorText(new GatewayException(GatewayErrorKind.Http, 404, "", "x")));
        Assert.Equal(L.F("Günlük sıfırlanamadı: {0}", "disk full"),
            OperationJournal.ErrorText(new GatewayException(GatewayErrorKind.Http, 422, "disk full", "x")));
        Assert.Equal(L.T("Günlük zaten sağlam; sıfırlamaya gerek yok."),
            OperationJournal.ErrorText(new GatewayException(GatewayErrorKind.Http, 409, "journal_not_corrupt", "x")));
    }
}
