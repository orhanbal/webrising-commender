using System.Text.Json;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class AiPermissionsTests
{
    private const string DeviceId = "11111111-2222-3333-4444-555555555555";
    private const string TargetId = "ssh-0123456789abcdef01234567";

    private static AiPermissionSubject Device(string trust = "standard", bool root = false, bool rootCapable = true, bool net = true, bool power = false, DateTimeOffset? until = null) =>
        new(AiPermissionKind.Device, DeviceId, "web-1", trust, until, root, rootCapable, net, power);

    private static AiPermissionSubject Ssh(string trust = "standard") =>
        new(AiPermissionKind.Ssh, TargetId, "db", trust, null, false, false, true, false, Preset: "readonly", CenterName: "Laptop");

    [Fact]
    public void ReadsDevicesAndSshTargetsWithTheirDefaults()
    {
        var d = AiPermissionSubject.From(new Device { Id = DeviceId, Name = "web-1" });
        Assert.Equal(("standard", false, false, true, false), (d.Trust, d.Root, d.RootCapable, d.SafetyNet, d.AllowPower));
        var full = AiPermissionSubject.From(new Device { Id = DeviceId, Name = "x", TrustLevel = "full", RunAs = "root", RootCapable = true, SafetyNet = false, SafetyNetAllowPower = true, AgentRoot = true });
        Assert.Equal(("full", true, true, false, true, true), (full.Trust, full.Root, full.RootCapable, full.SafetyNet, full.AllowPower, full.AgentRoot));
        Assert.Equal("standard", AiPermissions.NormalizeTrust("weird"));

        var targets = JsonNode.Parse("""{"items":[{"target_id":"ssh-0123456789abcdef01234567","name":"db","center_id":"c1","center_name":"Laptop","online":true,"preset":"readonly","sudo":"sudoers","trust_level":"strict","trust_full_until":null,"run_as":"user","root_capable":true,"safety_net":true,"safety_net_allow_power":false}]}""")!["items"]
            .Deserialize<List<SshTarget>>()!;
        var t = AiPermissionSubject.From(targets[0]);
        Assert.Equal((AiPermissionKind.Ssh, TargetId, "strict", true, "readonly", "Laptop"), (t.Kind, t.Id, t.Trust, t.RootCapable, t.Preset, t.CenterName));
        Assert.True(AiPermissions.ReadOnlyShare(t));
        Assert.False(AiPermissions.ReadOnlyShare(d));
    }

    [Fact]
    public void BasePathsTakeOnlyRealIds()
    {
        Assert.Equal("/api/devices/" + DeviceId, AiPermissions.BasePath(Device()));
        Assert.Equal("/api/ssh-targets/" + TargetId, AiPermissions.BasePath(Ssh()));
        Assert.Null(AiPermissions.BasePath(AiPermissionKind.Device, "../x"));
        Assert.Null(AiPermissions.BasePath(AiPermissionKind.Ssh, "ssh-../../x"));
        Assert.Null(AiPermissions.BasePath(AiPermissionKind.Ssh, DeviceId));
        Assert.Equal($"/api/devices/{DeviceId}/command-allowlist/{DeviceId}", AiPermissions.RemovePath(Device(), DeviceId));
        Assert.Null(AiPermissions.RemovePath(Device(), "1/../2"));
    }

    [Fact]
    public void NothingChangedMeansNothingToSave()
    {
        var s = Device();
        var d = AiPermissionDraft.Of(s);
        Assert.False(AiPermissions.Changed(s, d));
        Assert.False(AiPermissions.CanSave(s, d, "pw"));
        Assert.Empty(AiPermissions.Requests(s, d, null));
    }

    [Fact]
    public void EveryTrustRaiseNeedsThePasswordAndLoweringDoesNot()
    {
        var strict = Device("strict");
        Assert.True(AiPermissions.NeedsPassword(strict, AiPermissionDraft.Of(strict) with { Trust = "standard" }));
        var standard = Device();
        var toFull = AiPermissionDraft.Of(standard) with { Trust = "full" };
        Assert.True(AiPermissions.NeedsPassword(standard, toFull));
        Assert.False(AiPermissions.CanSave(standard, toFull, ""));
        Assert.True(AiPermissions.CanSave(standard, toFull, "pw"));
        Assert.False(AiPermissions.CanSave(standard, toFull, "pw", busy: true));
        Assert.False(AiPermissions.NeedsPassword(standard, AiPermissionDraft.Of(standard) with { Trust = "strict" }));
        var full = Device("full");
        Assert.False(AiPermissions.NeedsPassword(full, AiPermissionDraft.Of(full) with { Trust = "standard" }));
        Assert.True(AiPermissions.CanSave(full, AiPermissionDraft.Of(full) with { Trust = "standard" }, null));
    }

    [Fact]
    public void FullTrustKeepsItsLimitUntilADurationIsChosenAgain()
    {
        var full = Device("full", until: DateTimeOffset.UnixEpoch);
        var keep = AiPermissionDraft.Of(full);
        Assert.Null(AiPermissions.DurationIndex(full, keep));
        Assert.False(AiPermissions.SendsTrust(full, keep));
        var again = keep with { Duration = 4 };
        Assert.True(AiPermissions.SendsTrust(full, again));
        Assert.True(AiPermissions.NeedsPassword(full, again));
        var r = Assert.Single(AiPermissions.Requests(full, again, "pw"));
        Assert.Equal("""{"level":"full","currentPassword":"pw"}""", r.Body.ToJsonString());

        // A raise to full without a choice is one hour.
        var standard = Device();
        var raise = AiPermissionDraft.Of(standard) with { Trust = "full" };
        Assert.Equal(0, AiPermissions.DurationIndex(standard, raise));
        var req = Assert.Single(AiPermissions.Requests(standard, raise, "pw"));
        Assert.Equal(("PUT", $"/api/devices/{DeviceId}/trust"), (req.Method, req.Path));
        Assert.Equal("""{"level":"full","minutes":60,"currentPassword":"pw"}""", req.Body.ToJsonString());
        Assert.Equal("""{"level":"full","minutes":10080,"currentPassword":"pw"}""", AiPermissions.Requests(standard, raise with { Duration = 3 }, "pw")[0].Body.ToJsonString());
    }

    [Fact]
    public void RootSafetyNetOffAndPowerWidenTheirTakebacksDoNot()
    {
        var s = Device();
        Assert.True(AiPermissions.NeedsPassword(s, AiPermissionDraft.Of(s) with { Root = true }));
        Assert.True(AiPermissions.NeedsPassword(s, AiPermissionDraft.Of(s) with { SafetyNet = false }));
        Assert.True(AiPermissions.NeedsPassword(s, AiPermissionDraft.Of(s) with { AllowPower = true }));
        var wide = Device(root: true, net: false, power: true);
        var narrow = AiPermissionDraft.Of(wide) with { Root = false, SafetyNet = true, AllowPower = false };
        Assert.False(AiPermissions.NeedsPassword(wide, narrow));
        var requests = AiPermissions.Requests(wide, narrow, null);
        Assert.Equal(new[] { "/run-as", "/safety-net" }, requests.Select(r => r.Path[r.Path.LastIndexOf('/')..]));
        Assert.Equal("""{"runAs":"user"}""", requests[0].Body.ToJsonString());
        Assert.Equal("""{"enabled":true,"allowPower":false}""", requests[1].Body.ToJsonString());
    }

    [Fact]
    public void NarrowingGoesFirstAndThePasswordGoesWithEveryRequest()
    {
        var s = Device("full", root: true);
        var d = AiPermissionDraft.Of(s) with { Trust = "strict", Root = true, SafetyNet = false };
        var mixed = AiPermissions.Requests(s, d, "pw");
        Assert.Equal(new[] { "/trust", "/safety-net" }, mixed.Select(r => r.Path[r.Path.LastIndexOf('/')..]));
        Assert.All(mixed, r => Assert.Equal("pw", (string?)r.Body["currentPassword"]));

        var s2 = Device(root: true);
        var d2 = AiPermissionDraft.Of(s2) with { Trust = "full", Root = false };
        Assert.Equal(new[] { "/run-as", "/trust" }, AiPermissions.Requests(s2, d2, "pw").Select(r => r.Path[r.Path.LastIndexOf('/')..]));
        Assert.Equal("/api/ssh-targets/" + TargetId + "/trust", AiPermissions.Requests(Ssh(), AiPermissionDraft.Of(Ssh()) with { Trust = "strict" }, null)[0].Path);
    }

    [Fact]
    public void AddingACommandNeedsTheCommandAndThePassword()
    {
        Assert.False(AiPermissions.CanAdd("df -h", ""));
        Assert.False(AiPermissions.CanAdd("  ", "pw"));
        Assert.False(AiPermissions.CanAdd(new string('a', 513), "pw"));
        Assert.True(AiPermissions.CanAdd("df -h", "pw"));
        var r = AiPermissions.AddRequest(Ssh(), "  df -h ", "pw");
        Assert.Equal(("POST", $"/api/ssh-targets/{TargetId}/command-allowlist"), (r.Method, r.Path));
        Assert.Equal("""{"pattern":"df -h","currentPassword":"pw"}""", r.Body.ToJsonString());
        var list = AiPermissions.ParseAllowlist(JsonNode.Parse("""{"items":[{"id":"a1","pattern":"df -h","created_at":"2026-01-01T00:00:00Z"},{"id":"","pattern":"x"},{"pattern":"y"},3]}"""));
        Assert.Equal(new List<AllowlistEntry> { new("a1", "df -h") }, list);
        Assert.Empty(AiPermissions.ParseAllowlist(JsonNode.Parse("{}")));
    }

    [Fact]
    public void ErrorsAreSaidInThePersonsWords()
    {
        static GatewayException G(int status, string code, string? message = null) => new(GatewayErrorKind.Http, status, code, Texts.ForErrorCode(code, status), message);
        Assert.Equal("Şifre yanlış ya da gerekli.", AiPermissions.Error(G(403, "reauthentication_failed")));
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", AiPermissions.Error(G(403, "forbidden")));
        Assert.Equal("Bu komut eklenemez.", AiPermissions.Error(G(400, "pattern_not_allowed")));
        Assert.Equal("Bu komut zaten listede.", AiPermissions.Error(G(409, "pattern_exists")));
        Assert.Equal("Liste dolu.", AiPermissions.Error(G(409, "allowlist_full")));
        Assert.Equal("Turn sudo on first.", AiPermissions.Error(G(409, "target_not_root_capable", "Turn sudo on first.")));
        Assert.Equal("target not found", AiPermissions.Error(G(404, "target_not_found")));
        Assert.Equal("boom", AiPermissions.Error(new InvalidOperationException("boom")));
    }

    [Fact]
    public void SavedHostsMapToTheGatewaysTargetId()
    {
        // The gateway's sshTargetId: "ssh-" and the first 24 hex digits of sha256("center:host").
        var id = AiPermissions.TargetId("c1", "h1");
        Assert.Matches("^ssh-[0-9a-f]{24}$", id);
        Assert.Equal("ssh-" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData("c1:h1"u8.ToArray())).ToLowerInvariant()[..24], id);
        CoreHost Host(AiAccess? access) => new("h1", "web", "root@web", "key", false, null, null, null, Host: "web", AiAccess: access);
        Assert.Null(AiPermissions.TargetIdFor(Host(null), "c1"));
        Assert.Null(AiPermissions.TargetIdFor(Host(new AiAccess(Local: true)), "c1"));
        Assert.Equal(id, AiPermissions.TargetIdFor(Host(new AiAccess(Remote: true)), "c1"));
        Assert.Equal(id, AiPermissions.TargetIdFor(Host(new AiAccess(Remote: true, Connector: "c1")), "other"));
        Assert.Null(AiPermissions.TargetIdFor(Host(new AiAccess(Remote: true)), null));
    }

    [Fact]
    public void TextsFollowTheWebDialog()
    {
        Assert.Equal("Yapay zekâ yetkileri — web-1", AiPermissions.Title("web-1"));
        Assert.Equal(new[] { "1 saat", "4 saat", "24 saat", "7 gün", "Süre sınırı yok" }, Enumerable.Range(0, 5).Select(AiPermissions.DurationLabel));
        Assert.Equal(new List<(string, bool)> { ("Güven: Standart", false), ("Kullanıcı olarak", false) }, AiPermissions.Badges(Device()));
        Assert.Equal(new List<(string, bool)> { ("Güven: Tam", true), ("Root olarak", true), ("Güvenlik ağı kapalı", true) }, AiPermissions.Badges(Device("full", root: true, net: false)));
        Assert.Null(AiPermissions.FullUntilLine(Device()));
        Assert.Equal("Tam güven süresiz açık.", AiPermissions.FullUntilLine(Device("full")));
        Assert.StartsWith("Tam güven bitişi: ", AiPermissions.FullUntilLine(Device("full", until: DateTimeOffset.UnixEpoch)));
        Assert.NotEqual(AiPermissions.TrustText("full", ssh: true), AiPermissions.TrustText("full", ssh: false));
        Assert.Contains("Laptop", AiPermissions.Description(Ssh()));
    }
}
