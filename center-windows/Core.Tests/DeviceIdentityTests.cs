using System.Text.Json;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>One machine, one record (docs/DEVICE_IDENTITY.md) and the AI's device-removal proposals.</summary>
public class DeviceIdentityTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-12-13T12:00:00Z");
    private static DeviceUpdate Running => new() { Stage = "waiting_app", Percent = 5 };

    [Fact]
    public void OfflineTooLongAfterTenMinutesOrWhenNeverSeen()
    {
        Assert.False(DeviceIdentity.OfflineTooLong(true, (DateTimeOffset?)null, Now));
        Assert.False(DeviceIdentity.OfflineTooLong(false, Now.AddMinutes(-9), Now));
        Assert.True(DeviceIdentity.OfflineTooLong(false, Now.AddMinutes(-11), Now));
        Assert.True(DeviceIdentity.OfflineTooLong(false, (DateTimeOffset?)null, Now));
        Assert.True(DeviceIdentity.OfflineTooLong(false, "2026-12-13T11:00:00Z", Now));
        Assert.True(DeviceIdentity.OfflineTooLong(false, "not a time", Now));
    }

    [Fact]
    public void ShownSupersededFirstThenOfflineWaitingThenNormal()
    {
        Assert.Equal(DeviceIdentity.Kind.Superseded, DeviceIdentity.Show("newer", true, Running, false, Now.AddDays(-3), Now).Kind);
        Assert.Equal(DeviceIdentity.Kind.OfflineWaiting, DeviceIdentity.Show(null, true, null, false, Now.AddHours(-1), Now).Kind);
        // An older server still sends a running stage for a long-offline device.
        Assert.Equal(DeviceIdentity.Kind.OfflineWaiting, DeviceIdentity.Show(null, false, Running, false, Now.AddHours(-1), Now).Kind);
        var normal = DeviceIdentity.Show(null, false, Running, true, Now, Now);
        Assert.Equal(DeviceIdentity.Kind.Normal, normal.Kind);
        Assert.Equal("waiting_app", normal.Progress!.Stage);
        var done = new DeviceUpdate { Stage = "done" };
        Assert.Equal(DeviceIdentity.Show(null, false, done, false, Now.AddHours(-1), Now), DeviceIdentity.Shown.Normal(done));
        Assert.Equal(DeviceIdentity.Kind.Normal, DeviceIdentity.Show("", false, null, false, Now.AddHours(-1), Now).Kind);
    }

    [Fact]
    public void DeviceReadsTheNewFieldsAndTheStoreButton()
    {
        var device = JsonSerializer.Deserialize<Device>("""
            {"id":"a","name":"PC","online":false,"last_seen_at":"2026-12-10T12:00:00Z","supersededBy":"b","updateOffline":true,
             "app_store":true,"update_available":false}
            """)!;
        Assert.Equal("b", device.SupersededBy);
        Assert.True(device.UpdateOffline);
        Assert.True(device.AppStore);
        Assert.Equal(DeviceIdentity.Kind.Superseded, DeviceIdentity.Show(device, Now).Kind);
        Assert.Equal(UpdateButton.StoreUpToDate, UpdateProgress.Button(device, null, true));
        Assert.Equal("Store'da güncel", UpdateProgress.ButtonText(UpdateButton.StoreUpToDate));
        Assert.False(UpdateProgress.Clickable(UpdateButton.StoreUpToDate));
        device.AppStore = false;
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(device, null, true));
        var item = JsonSerializer.Deserialize<FleetItem>("""{"id":"a","name":"PC","supersededBy":"b","updateOffline":true}""")!;
        Assert.Equal("b", item.SupersededBy);
        Assert.True(item.UpdateOffline);
        Assert.Equal(DeviceIdentity.Kind.Superseded, DeviceIdentity.Show(item, null, null, Now).Kind);
    }

    [Fact]
    public void AnOldRecordOfThisComputerIsNotUpdatedOrOffered()
    {
        var devices = new[]
        {
            new Device { Id = "own", UpdateRequestedAt = "2026-12-10T11:00:00Z", SupersededBy = "newer", UpdateAvailable = true },
            new Device { Id = "other", UpdateAvailable = true, Online = true },
        };
        Assert.Equal((RemoteUpdateStep.None, (string?)null), RemoteUpdate.Decide(devices, "own", null, false, true));
        Assert.Single(FleetMonitor.UpdateCandidates(devices));
        Assert.False(FleetMonitor.OfferUpdateAll(devices));
    }

    [Fact]
    public void RemoveErrorSaysTheDeviceCameBack()
    {
        var e = new GatewayException(GatewayErrorKind.Http, 409, "device_online", Texts.ForErrorCode("device_online", 409));
        Assert.Equal("Bu cihaz yeniden bağlandı; kaldırılmadı.", DeviceIdentity.RemoveErrorText(e));
        Assert.Equal("Bu cihaz yeniden bağlandı; kaldırılmadı.", e.Message);
        Assert.Equal("Bu cihaz yeniden bağlandı; kaldırılmadı.", DeviceRemovals.ErrorText(e));
    }

    private const string Page = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"ORHAN-PC",
           "hostname":"orhan-pc","platform":"windows","lastSeenAt":"2026-12-10T12:00:00.000Z","online":false,
           "reason":"Old record of a re-enrolled machine.","createdBy":"Claude (oauth:owner)","state":"PROPOSED",
           "createdAt":"2026-12-13T11:55:00.000Z","expiresAt":"2026-12-20T11:55:00.000Z","decidedBy":null},
          {"id":"01939a6e-0000-7000-8000-000000000002","deviceId":"7b0c1d2e-0000-4000-8000-000000000002","deviceName":null,
           "hostname":"old","lastSeenAt":null,"reason":"x","state":"REJECTED","createdAt":"2026-12-01T00:00:00.000Z",
           "expiresAt":"2026-12-08T00:00:00.000Z","decidedBy":"owner@example.com"},
          {"id":"no-device"}, 3
        ],"pendingCount":1,"canApprove":true,"observedAt":"2026-12-13T12:00:00.000Z"}
        """;

    [Fact]
    public void RemovalsAreReadWithNameLastSeenReasonAndWhoMayApprove()
    {
        var page = DeviceRemovals.Parse(Page)!;
        Assert.Equal(2, page.Items.Count);
        Assert.Equal(1, page.PendingCount);
        Assert.True(page.CanApprove);
        var first = page.Items[0];
        Assert.Equal("ORHAN-PC", DeviceRemovals.Name(first));
        Assert.Equal("Old record of a re-enrolled machine.", first.Reason);
        Assert.StartsWith("Son görülme: ", DeviceRemovals.LastSeenText(first, Now));
        Assert.Equal("old", DeviceRemovals.Name(page.Items[1]));
        Assert.Equal("Hiç bağlanmadı", DeviceRemovals.LastSeenText(page.Items[1], Now));
        Assert.Equal([first], DeviceRemovals.Pending(page.Items, Now));
        Assert.Empty(DeviceRemovals.Pending(page.Items, Now.AddDays(8)));
        Assert.False(DeviceRemovals.Parse("""{"items":[]}""")!.CanApprove);
        Assert.Equal("ORHAN-PC kaldırılsın mı?", DeviceRemovals.ConfirmTitle(first));
    }

    [Fact]
    public void RemovalPathsAndBodies()
    {
        Assert.Equal("/api/device-removals/01939a6e-0000-7000-8000-000000000001/approve", DeviceRemovals.ActionPath("01939A6E-0000-7000-8000-000000000001", "approve"));
        Assert.Equal("/api/device-removals/01939a6e-0000-7000-8000-000000000001/reject", DeviceRemovals.ActionPath("01939a6e-0000-7000-8000-000000000001", "reject"));
        Assert.Null(DeviceRemovals.ActionPath("01939a6e-0000-7000-8000-000000000001", "cancel"));
        Assert.Null(DeviceRemovals.ActionPath("../x", "approve"));
        Assert.Equal("{}", DeviceRemovals.RejectBody("  ").ToJsonString());
        Assert.Equal("{\"reason\":\"still used\"}", DeviceRemovals.RejectBody(" still used ").ToJsonString());
    }

    [Fact]
    public void WatcherAnnouncesEachNewProposalOnce()
    {
        var watcher = new DeviceRemovalWatcher();
        var page = DeviceRemovals.Parse(Page)!;
        // First read: only a young proposal (5 minutes old) is announced.
        Assert.Single(watcher.Apply(page.Items, Now));
        Assert.Empty(watcher.Apply(page.Items, Now));
        var later = DeviceRemovals.Item(JsonNode.Parse("""
            {"id":"01939a6e-0000-7000-8000-000000000003","deviceId":"7b0c1d2e-0000-4000-8000-000000000003","state":"PROPOSED",
             "reason":"gone","createdAt":"2026-12-01T00:00:00.000Z"}
            """))!;
        Assert.Single(watcher.Apply([.. page.Items, later], Now));
    }
}
