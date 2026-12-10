using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Update progress bars under the machines, this app's own progress reports and Canlı Akış.</summary>
public class LiveProgressTests
{
    private static DeviceUpdate U(string stage, double? percent = null, string? message = null, string? from = null, string? to = null) => new()
    {
        Stage = stage,
        Percent = percent,
        Message = message,
        StartedAt = "2026-12-10T11:00:00Z",
        UpdatedAt = "2026-12-10T11:01:20Z",
        FromVersion = from,
        ToVersion = to,
    };

    // ---- reading ----

    [Fact]
    public void ReadsTheUpdateObjectOfDevicesAndFleetItems()
    {
        var device = JsonSerializer.Deserialize<Device>("""
            {"id":"a","name":"venture","online":true,"update_available":true,"update_requested_at":"2026-12-10T11:00:00.123Z",
             "update":{"stage":"downloading","percent":35,"message":null,"startedAt":"2026-12-10T11:00:00Z","updatedAt":"2026-12-10T11:00:30Z","fromVersion":"1.0.2146","toVersion":null}}
            """)!;
        Assert.Equal("downloading", device.Update!.Stage);
        Assert.Equal(35, device.Update.Percent);
        Assert.Equal("1.0.2146", device.Update.FromVersion);
        var item = JsonSerializer.Deserialize<FleetItem>("""{"id":"a","name":"x","online":true,"update":null}""")!;
        Assert.Null(item.Update);
        var item2 = JsonSerializer.Deserialize<FleetItem>("""{"id":"a","name":"x","online":true,"update":{"stage":"done","percent":100,"startedAt":"2026-12-10T11:00:00Z","updatedAt":"2026-12-10T11:02:00Z","fromVersion":"1.0.2146","toVersion":"1.0.2150"}}""")!;
        Assert.Equal("1.0.2150", item2.Update!.ToVersion);
    }

    // ---- status text ----

    [Fact]
    public void StatusTextForEachStage()
    {
        Assert.Equal("Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…", UpdateProgress.Status(U("waiting_app", 5)));
        Assert.Equal("Güncelleme başlatılıyor…", UpdateProgress.Status(U("starting", 5)));
        Assert.Equal("Yeni sürüm indiriliyor… %35", UpdateProgress.Status(U("downloading", 35.4)));
        Assert.Equal("Yeni sürüm indiriliyor…", UpdateProgress.Status(U("downloading")));
        Assert.Equal("Kuruluyor… %70", UpdateProgress.Status(U("installing", 70)));
        Assert.Equal("Yeniden başlatılıyor…", UpdateProgress.Status(U("restarting", 85)));
        Assert.Equal("Güncellendi: 1.0.2146 → 1.0.2150", UpdateProgress.Status(U("done", 100, from: "1.0.2146", to: "1.0.2150")));
        Assert.Equal("Güncellendi: 1.0.2150", UpdateProgress.Status(U("done", 100, to: "1.0.2150")));
        Assert.Equal("Güncellendi", UpdateProgress.Status(U("done", 100)));
        Assert.Equal("Güncelleme sürüyor…", UpdateProgress.Status(U("something_new")));
    }

    [Fact]
    public void StatusTextForEachFailure()
    {
        Assert.StartsWith("Bu bilgisayardaki uygulama yanıt vermedi.", UpdateProgress.Status(U("failed", message: "app_not_responding")));
        Assert.Equal("Güncelleme 15 dakikada bitmedi.", UpdateProgress.Status(U("failed", message: "timeout")));
        Assert.Equal("Güncelleme başarısız: disk full", UpdateProgress.Status(U("failed", message: "disk full")));
        Assert.Equal("Güncelleme başarısız.", UpdateProgress.Status(U("failed")));
    }

    [Fact]
    public void ElapsedTime()
    {
        Assert.Equal("0 sn", UpdateProgress.Elapsed(TimeSpan.FromSeconds(-3)));
        Assert.Equal("45 sn", UpdateProgress.Elapsed(TimeSpan.FromSeconds(45.9)));
        Assert.Equal("1 dk 20 sn", UpdateProgress.Elapsed(TimeSpan.FromSeconds(80)));
        Assert.Equal("1 sa 5 dk", UpdateProgress.Elapsed(TimeSpan.FromMinutes(65)));
        var now = DateTimeOffset.Parse("2026-12-10T11:02:00Z");
        // Running: until now. Finished: until its last report.
        Assert.Equal("Kuruluyor… %70 · 2 dk 0 sn", UpdateProgress.Line(U("installing", 70), now));
        Assert.Equal("1 dk 20 sn", UpdateProgress.ElapsedText(U("failed", message: "x"), now));
        // Finished: just the result, no time.
        Assert.Equal("Güncellendi: 1.0.2146 → 1.0.2153", UpdateProgress.Line(U("done", 100, from: "1.0.2146", to: "1.0.2153"), now));
        Assert.Equal("Güncelleme 15 dakikada bitmedi.", UpdateProgress.Line(U("failed", message: "timeout"), now));
        Assert.Equal("Güncelleme başlatılıyor…", UpdateProgress.Line(new DeviceUpdate { Stage = "starting" }, now));
    }

    [Fact]
    public void BarToneValueAndAnimation()
    {
        Assert.Equal(UpdateTone.Running, UpdateProgress.Tone(U("downloading", 30)));
        Assert.Equal(UpdateTone.Done, UpdateProgress.Tone(U("done", 100)));
        Assert.Equal(UpdateTone.Failed, UpdateProgress.Tone(U("failed")));
        Assert.True(UpdateProgress.Indeterminate(U("starting")));
        Assert.False(UpdateProgress.Indeterminate(U("starting", 5)));
        Assert.False(UpdateProgress.Indeterminate(U("failed")));
        Assert.Equal(100, UpdateProgress.BarValue(U("done")));
        Assert.Equal(0, UpdateProgress.BarValue(U("failed")));
        Assert.Equal(100, UpdateProgress.BarValue(U("installing", 140)));
        Assert.True(UpdateProgress.IsRunning(U("waiting_app")));
        Assert.False(UpdateProgress.IsRunning(U("done")));
        Assert.False(UpdateProgress.IsRunning(null));
        Assert.Equal(2, UpdateProgress.CountRunning([U("downloading"), U("done"), null, U("restarting"), U("failed")]));
    }

    [Fact]
    public void LatestOfTwoReports()
    {
        var older = U("downloading", 20);
        var newer = U("installing", 70);
        newer.UpdatedAt = "2026-12-10T11:05:00Z";
        Assert.Same(newer, UpdateProgress.Latest(older, newer));
        Assert.Same(newer, UpdateProgress.Latest(newer, older));
        Assert.Same(older, UpdateProgress.Latest(older, null));
        Assert.Same(newer, UpdateProgress.Latest(null, newer));
    }

    [Fact]
    public void TheBarShowsOnlyWhileTheUpdateRuns()
    {
        Assert.True(UpdateProgress.ShowBar(U("waiting_app")));
        Assert.True(UpdateProgress.ShowBar(U("downloading", 30)));
        Assert.True(UpdateProgress.ShowBar(U("restarting")));
        Assert.False(UpdateProgress.ShowBar(U("done", 100)));
        Assert.False(UpdateProgress.ShowBar(U("failed")));
        Assert.False(UpdateProgress.ShowBar(null));
    }

    [Fact]
    public void OneButtonFromTheServersUpdateAvailable()
    {
        var available = new Device { Id = "a", UpdateAvailable = true };
        // An update is there and none runs: "Güncelleme var", pressable.
        Assert.Equal(UpdateButton.Update, UpdateProgress.Button(available, null, true));
        Assert.Equal("Güncelleme var", UpdateProgress.ButtonText(UpdateButton.Update));
        Assert.True(UpdateProgress.Clickable(UpdateButton.Update));
        // After a finished or failed update the same button comes back while the server still says one is there.
        Assert.Equal(UpdateButton.Update, UpdateProgress.Button(available, U("failed", message: "timeout"), true));
        Assert.Equal(UpdateButton.Update, UpdateProgress.Button(available, U("done", 100), true));
        // Running (any stage) or just requested: no button, the bar or "Güncelleme bekleniyor…" shows.
        foreach (var stage in new[] { "waiting_app", "starting", "downloading", "installing", "restarting" })
            Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(available, U(stage, 30), true));
        Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(new Device { UpdateAvailable = true, UpdateRequestedAt = "x" }, null, true));
        // Up to date: a muted, disabled "Güncel" (also right after an update finished).
        var current = new Device { Id = "b", UpdateAvailable = false };
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(current, null, true));
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(current, U("done", 100), true));
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(current, U("failed"), true));
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(current, null, false));
        Assert.Equal("Güncel", UpdateProgress.ButtonText(UpdateButton.UpToDate));
        Assert.False(UpdateProgress.Clickable(UpdateButton.UpToDate));
        // Unknown: nothing, except a retry after a failure.
        var unknown = new Device { Id = "c", UpdateAvailable = null };
        Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(unknown, null, true));
        Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(unknown, U("done"), true));
        Assert.Equal(UpdateButton.Retry, UpdateProgress.Button(unknown, U("failed"), true));
        Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(unknown, U("failed"), false));
        Assert.Equal("", UpdateProgress.ButtonText(UpdateButton.Hidden));
        // A role that may not update sees the state, but cannot press it.
        Assert.Equal(UpdateButton.AvailableLocked, UpdateProgress.Button(available, null, false));
        Assert.Equal("Güncelleme var", UpdateProgress.ButtonText(UpdateButton.AvailableLocked));
        Assert.False(UpdateProgress.Clickable(UpdateButton.AvailableLocked));
        Assert.Equal(UpdateButton.Hidden, UpdateProgress.Button(null, null, true));
    }

    [Fact]
    public void AMacIsJudgedByTheServerNotByTheWindowsBuildSeries()
    {
        // The server compares a Mac with the Mac series; the app never compares versions itself.
        var mac = new Device { Id = "m", Platform = "darwin", AgentVersion = "1.0.90", UpdateAvailable = false };
        Assert.Equal(UpdateButton.UpToDate, UpdateProgress.Button(mac, null, true));
        mac.UpdateAvailable = true;
        Assert.Equal(UpdateButton.Update, UpdateProgress.Button(mac, null, true));
    }

    [Fact]
    public void UpdateFailuresAlwaysHaveAText()
    {
        Assert.Equal("Güncelleme başlatılamadı: HTTP 500 internal", FleetText.UpdateError(new GatewayException(GatewayErrorKind.Http, 500, "internal", "")));
        Assert.Equal("Güncelleme başlatılamadı: HTTP 502", FleetText.UpdateError(new GatewayException(GatewayErrorKind.Http, 502, "", " ")));
        Assert.Equal("Güncelleme başlatılamadı", FleetText.UpdateError(new GatewayException(GatewayErrorKind.Network, 0, "", "")));
        Assert.Equal("boom", FleetText.UpdateError(new GatewayException(GatewayErrorKind.Network, 0, "network", "boom")));
        Assert.Equal("Güncelleme başlatılamadı: timed out", FleetText.UpdateFailure(new TimeoutException("timed out")));
        Assert.Equal("Güncelleme zaten sürüyor", FleetText.UpdateFailure(new GatewayException(GatewayErrorKind.Http, 409, "update_running", "x")));
    }

    [Fact]
    public void RunningUpdatesAreNotCandidatesForUpdateAll()
    {
        var devices = new List<Device>
        {
            new() { Id = "a", Online = true, UpdateAvailable = true, Update = U("downloading", 20) },
            new() { Id = "b", Online = true, UpdateAvailable = true },
            new() { Id = "c", Online = true, UpdateAvailable = true, Update = U("failed") },
        };
        Assert.Equal(["b", "c"], FleetMonitor.UpdateCandidates(devices).Select(d => d.Id));
        Assert.True(FleetMonitor.OfferUpdateAll(devices));
        Assert.True(UpdateProgress.AnyRunning(devices));
        Assert.Equal(TimeSpan.FromSeconds(3), FleetMonitor.VisibleInterval(true));
        Assert.Equal(TimeSpan.FromSeconds(5), FleetMonitor.VisibleInterval(false));
    }

    [Fact]
    public void UpdateRunningErrorText()
    {
        var e = new GatewayException(GatewayErrorKind.Http, 409, "update_running", "x");
        Assert.Equal("Güncelleme zaten sürüyor", FleetText.UpdateError(e));
    }

    [Fact]
    public void TheSignatureChangesWithTheProgress()
    {
        var a = new Device { Id = "a", Update = U("downloading", 20) };
        var before = AgentDevices.Signature([a]);
        a.Update = U("downloading", 40);
        Assert.NotEqual(before, AgentDevices.Signature([a]));
    }

    // ---- this app's own reports ----

    [Fact]
    public void ReportsOnlyWhenARemoteRequestExists()
    {
        var own = new Device { Id = "AAAA", UpdateRequestedAt = "2026-12-10T11:00:00Z" };
        Assert.True(RemoteUpdate.ShouldReport([own], "aaaa"));
        Assert.False(RemoteUpdate.ShouldReport([own], null));
        Assert.False(RemoteUpdate.ShouldReport([new Device { Id = "aaaa" }], "aaaa"));
        Assert.True(RemoteUpdate.ShouldReport([new Device { Id = "aaaa", Update = U("waiting_app") }], "aaaa"));
        Assert.False(RemoteUpdate.ShouldReport([new Device { Id = "aaaa", Update = U("failed") }], "aaaa"));
        Assert.False(RemoteUpdate.ShouldReport([new Device { Id = "bbbb", UpdateRequestedAt = "x" }], "aaaa"));
    }

    [Fact]
    public void ProgressReportsAreThrottled()
    {
        var t = new UpdateProgressThrottle();
        var t0 = new DateTime(2026, 12, 10, 11, 0, 0, DateTimeKind.Utc);
        Assert.True(t.ShouldSend("downloading", 0, t0));
        Assert.False(t.ShouldSend("downloading", 0, t0.AddSeconds(5)));   // same value: nothing new
        Assert.False(t.ShouldSend("downloading", 3, t0.AddSeconds(1)));   // within 2 s
        Assert.True(t.ShouldSend("downloading", 5, t0.AddSeconds(2)));
        Assert.False(t.ShouldSend("downloading", 50, t0.AddSeconds(3)));
        Assert.True(t.ShouldSend("downloading", 100, t0.AddSeconds(3.5))); // 100 always goes out
        Assert.False(t.ShouldSend("downloading", 100, t0.AddSeconds(3.6)));
        Assert.True(t.ShouldSend("installing", 0, t0.AddSeconds(3.7)));    // a new stage always goes out
        Assert.True(t.ShouldSend("installing", null, t0.AddSeconds(10)));
        Assert.True(t.ShouldSend("restarting", null, t0.AddSeconds(10.1)));
        Assert.False(t.ShouldSend("restarting", null, t0.AddSeconds(20)));
        t.Reset();
        Assert.True(t.ShouldSend("restarting", null, t0.AddSeconds(20)));
        Assert.Equal(43, UpdateProgressThrottle.Percent(42.5));
        Assert.Equal(100, UpdateProgressThrottle.Percent(140));
        Assert.Null(UpdateProgressThrottle.Percent(null));
    }

    // ---- Canlı Akış ----

    private static LiveLine Line(long seq, string kind = "done", string? outcome = "success", string? device = "11111111-2222-3333-4444-555555555555",
        string tool = "fs_read", string summary = "C:\\x.txt", double? ms = 120) => new()
    {
        Seq = seq, At = "2026-12-10T11:02:03Z", Kind = kind, Outcome = outcome, DeviceId = device, Tool = tool, Summary = summary, DurationMs = ms,
    };

    private static readonly Dictionary<string, string> Names = new(StringComparer.OrdinalIgnoreCase)
    {
        ["11111111-2222-3333-4444-555555555555"] = "venture",
    };

    [Fact]
    public void ReadsTheLiveReply()
    {
        var reply = JsonSerializer.Deserialize<LiveReply>("""
            {"items":[{"seq":12,"at":"2026-12-10T11:02:03Z","kind":"start","callId":null,"deviceId":null,"tool":"fs_read",
              "outcome":null,"risk":"low","summary":"C:\\Users\\x\\file.txt","durationMs":null,"actor":"a","via":null}],"last":12,"bootId":"abc"}
            """)!;
        Assert.Equal(12, reply.Last);
        Assert.Equal("abc", reply.BootId);
        Assert.Equal("C:\\Users\\x\\file.txt", reply.Items[0].Summary);
    }

    [Fact]
    public void FormatsEachKindAndOutcome()
    {
        var utc = TimeZoneInfo.Utc;
        Assert.Equal("11:02:03  venture           ▶ fs_read  C:\\x.txt", LiveFormat.Row(Line(1, "start", null), Names, utc).Text);
        var start = LiveFormat.Row(Line(1, "start", null), Names, utc);
        Assert.Equal(LiveTone.Start, start.Tone);
        var ok = LiveFormat.Row(Line(2), Names, utc);
        Assert.Equal("11:02:03  venture           ✓ fs_read  120 ms", ok.Text);
        Assert.Equal(LiveTone.Success, ok.Tone);
        Assert.Equal("2.5 s", LiveFormat.Row(Line(2, ms: 2500), Names, utc).Detail);
        Assert.Equal("11:02:03  venture           ✓ fs_read", LiveFormat.Row(Line(2, ms: null), Names, utc).Text);
        var error = LiveFormat.Row(Line(3, outcome: "error", summary: "not found"), Names, utc);
        Assert.Equal("✗", error.Mark);
        Assert.Equal("error: not found", error.Detail);
        Assert.Equal(LiveTone.Danger, error.Tone);
        Assert.Equal("denied: C:\\x.txt", LiveFormat.Row(Line(3, outcome: "denied"), Names, utc).Detail);
        var pending = LiveFormat.Row(Line(4, outcome: "approval_pending"), Names, utc);
        Assert.Equal("⏸", pending.Mark);
        Assert.Equal("onay bekliyor", pending.Detail);
        Assert.Equal(LiveTone.Warning, pending.Tone);
        var other = LiveFormat.Row(Line(5, outcome: "cancelled"), Names, utc);
        Assert.Equal(("•", "cancelled", LiveTone.Muted), (other.Mark, other.Detail, other.Tone));
    }

    [Fact]
    public void UpdateStepsAreEventLines()
    {
        var utc = TimeZoneInfo.Utc;
        LiveLine Event(string? outcome, string summary) => new()
        {
            Seq = 9, At = "2026-12-10T11:02:03Z", Kind = "event", Tool = "agent_update", Outcome = outcome, Summary = summary,
            DeviceId = "11111111-2222-3333-4444-555555555555", CallId = null, DurationMs = null,
        };
        var step = LiveFormat.Row(Event("downloading", "venture: yeni sürüm indiriliyor · %34"), Names, utc);
        Assert.Equal((LiveFormat.EventMark, "venture: yeni sürüm indiriliyor · %34", "", LiveTone.Event), (step.Mark, step.Tool, step.Detail, step.Tone));
        Assert.Equal("11:02:03  venture           ⤓ venture: yeni sürüm indiriliyor · %34", step.Text);
        var done = LiveFormat.Row(Event("success", "content: güncellendi (1.0.2146 → 1.0.2153)"), Names, utc);
        Assert.Equal(LiveTone.Success, done.Tone);
        Assert.Equal("content: güncellendi (1.0.2146 → 1.0.2153)", done.Tool);
        var failed = LiveFormat.Row(Event("error", "venture: güncelleme başarısız"), Names, utc);
        Assert.Equal(LiveTone.Danger, failed.Tone);
        Assert.True(LiveFormat.IsError(Event("error", "x")));
        Assert.False(LiveFormat.IsError(Event("installing", "x")));
        // No summary: the tool and the stage.
        Assert.Equal("agent_update restarting", LiveFormat.Row(Event("restarting", ""), Names, utc).Tool);
        // Read from the reply as sent.
        var reply = JsonSerializer.Deserialize<LiveReply>("""
            {"items":[{"seq":3,"at":"2026-12-10T11:02:03Z","kind":"event","callId":null,"deviceId":"d1","tool":"agent_update",
              "outcome":"installing","risk":null,"summary":"venture: kuruluyor","durationMs":null,"actor":null,"via":null}],"last":3,"bootId":"b"}
            """)!;
        Assert.Equal(LiveTone.Event, LiveFormat.Row(reply.Items[0], Names, utc).Tone);
    }

    [Fact]
    public void UnknownKindsArePlainLinesAndNeverCrash()
    {
        var utc = TimeZoneInfo.Utc;
        var row = LiveFormat.Row(new LiveLine { Seq = 1, At = "2026-12-10T11:02:03Z", Kind = "heartbeat", Tool = "x", Summary = "hello" }, Names, utc);
        Assert.Equal(("•", "x", "hello", LiveTone.Muted), (row.Mark, row.Tool, row.Detail, row.Tone));
        var empty = JsonSerializer.Deserialize<LiveLine>("""{"seq":2,"kind":null,"tool":null,"summary":null,"outcome":null}""")!;
        var plain = LiveFormat.Row(empty, Names, utc);
        Assert.Equal(("•", "?", "", "--:--:--"), (plain.Mark, plain.Tool, plain.Detail, plain.Time));
        Assert.False(LiveFormat.IsError(empty));
    }

    [Fact]
    public void TheNewestLineIsDrawnFirst()
    {
        var buffer = new LiveBuffer(capacity: 4);
        buffer.Add([Line(1), Line(2), Line(3)]);
        Assert.Equal([3L, 2L, 1L], LiveFormat.NewestFirst(buffer.Lines).Select(l => l.Seq));
        // A new reply goes on top; the cap drops the oldest (the bottom line).
        buffer.Add([Line(4), Line(5)]);
        Assert.Equal([5L, 4L, 3L, 2L], LiveFormat.NewestFirst(buffer.Lines).Select(l => l.Seq));
        // Out-of-order input is still newest first; "Kopyala" stays oldest first.
        Assert.Equal([7L, 6L], LiveFormat.NewestFirst([Line(6), Line(7)]).Select(l => l.Seq));
        var copy = LiveFormat.Copy([Line(1, "start", null), Line(2)], Names, TimeZoneInfo.Utc).Split(Environment.NewLine);
        Assert.Contains("▶", copy[0]);
        Assert.Contains("✓", copy[1]);
        // Filtered and newest first, as the view draws it.
        var lines = new[] { Line(1), Line(2, outcome: "error"), Line(3, device: "other"), Line(4, outcome: "error") };
        Assert.Equal([4L, 2L], LiveFormat.NewestFirst(LiveFormat.Visible(lines, null, onlyErrors: true)).Select(l => l.Seq));
        Assert.Equal(TimeSpan.FromSeconds(3), LiveFormat.RetryAfter); // only after a failed poll
    }

    [Fact]
    public void DeviceNamesArePaddedWithFallbacks()
    {
        Assert.Equal("venture".PadRight(LiveFormat.DeviceWidth), LiveFormat.Device("11111111-2222-3333-4444-555555555555", Names));
        Assert.Equal("abcdef12".PadRight(LiveFormat.DeviceWidth), LiveFormat.Device("abcdef12-0000-0000-0000-000000000000", Names));
        Assert.Equal("—".PadRight(LiveFormat.DeviceWidth), LiveFormat.Device(null, Names));
        var longName = LiveFormat.Device("x", new Dictionary<string, string> { ["x"] = "a-very-long-device-name-here" });
        Assert.Equal(LiveFormat.DeviceWidth, longName.Length);
        Assert.EndsWith("…", longName);
        Assert.Equal("--:--:--", LiveFormat.Time("nope"));
    }

    [Fact]
    public void FiltersByDeviceAndErrors()
    {
        var lines = new[]
        {
            Line(1, "start", null), Line(2), Line(3, outcome: "error"), Line(4, outcome: "denied", device: "other"), Line(5, outcome: "approval_pending"),
        };
        Assert.Equal([3L, 4L], LiveFormat.Visible(lines, null, onlyErrors: true).Select(l => l.Seq));
        Assert.Equal([4L], LiveFormat.Visible(lines, "OTHER", onlyErrors: false).Select(l => l.Seq));
        Assert.Equal(5, LiveFormat.Visible(lines, null, false).Count());
        var text = LiveFormat.Copy(LiveFormat.Visible(lines, "other", false), Names, TimeZoneInfo.Utc);
        Assert.Equal("11:02:03  other             ✗ fs_read  denied: C:\\x.txt", text);
    }

    [Fact]
    public void TheCursorFollowsTheNewestLineAndRestartsOnANewBoot()
    {
        var cursor = new LiveCursor();
        var (reset, lines) = cursor.Accept(new LiveReply { Items = [Line(1), Line(2), Line(3)], Last = 3, BootId = "a" });
        Assert.False(reset);
        Assert.Equal(3, lines.Count);
        Assert.Equal(3, cursor.After);
        // A line already seen is not shown twice; an empty reply keeps the cursor.
        (reset, lines) = cursor.Accept(new LiveReply { Items = [Line(3), Line(4)], Last = 4, BootId = "a" });
        Assert.Equal([4L], lines.Select(l => l.Seq));
        (_, lines) = cursor.Accept(new LiveReply { Items = [], Last = 4, BootId = "a" });
        Assert.Empty(lines);
        Assert.Equal(4, cursor.After);
        // The gateway gave the first 200 of more lines: continue after the last one received, not "last".
        (_, _) = cursor.Accept(new LiveReply { Items = [Line(5)], Last = 400, BootId = "a" });
        Assert.Equal(5, cursor.After);
        // A restarted gateway: clear and read again from 0, dropping this reply.
        (reset, lines) = cursor.Accept(new LiveReply { Items = [Line(1)], Last = 1, BootId = "b" });
        Assert.True(reset);
        Assert.Empty(lines);
        Assert.Equal(0, cursor.After);
        (reset, lines) = cursor.Accept(new LiveReply { Items = [Line(1)], Last = 1, BootId = "b" });
        Assert.False(reset);
        Assert.Single(lines);
    }

    [Fact]
    public void TheBufferKeepsTheLastLines()
    {
        var buffer = new LiveBuffer(capacity: 3);
        Assert.Equal(0, buffer.Add([Line(1), Line(2)]));
        Assert.Equal(2, buffer.Add([Line(3), Line(4), Line(5)]));
        Assert.Equal([3L, 4L, 5L], buffer.Lines.Select(l => l.Seq));
        buffer.Clear();
        Assert.Empty(buffer.Lines);
        Assert.Equal(1000, LiveBuffer.Capacity);
    }

    [Fact]
    public void LiveErrors()
    {
        Assert.Equal("Canlı Akış için yönetici veya sahip rolü gerekir.", LiveFormat.Error(new GatewayException(GatewayErrorKind.Http, 403, "forbidden", "x")));
        Assert.Equal("boom", LiveFormat.Error(new GatewayException(GatewayErrorKind.Network, 0, "network", "boom")));
        Assert.True(LiveFormat.HttpTimeout >= TimeSpan.FromSeconds(35));
    }
}
