using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Test ortamları screen: reading the replies, where it is shown, roles and buttons, presets, texts, errors and the gateway calls.</summary>
public class DeviceSandboxesTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    private const string SandboxId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

    private const string ListJson = """
    {"enabled":true,"observedAt":"2026-12-20T12:00:00Z","limits":{"count":3,"diskGb":20,"used":2},
     "sandboxes":[
      {"id":"0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d","name":" web-test ","image":"node-lts","state":"RUNNING","stateDetail":null,
       "limits":{"cpus":2,"memoryMb":4096,"diskGb":20,"pids":512},"network":"packages","diskUsedBytes":1288490188,
       "createdAt":1766232000,"autonomy":"inside_sandbox","createdBy":"oauth:claude"},
      {"id":"b2","name":"","image":"weird","state":"error","stateDetail":" podman failed ","limits":{"cpus":"1","memoryMb":2048},
       "network":"anything","autonomy":"nonsense"},
      {"name":"no id"},
      "not an object"
     ]}
    """;

    private static Sandbox S(string state, bool on = false) =>
        new("id", "n", "python", state, null, new SandboxLimits(1, 2048, 10, 256), "none", null, null, on ? "inside_sandbox" : "ask", null);

    [Fact]
    public void ReadsTheListAndToleratesOddFields()
    {
        var list = DeviceSandboxes.Parse(JsonNode.Parse(ListJson))!;
        Assert.True(list.Enabled);
        Assert.Equal(new DateTimeOffset(2026, 12, 20, 12, 0, 0, TimeSpan.Zero), list.ObservedAt);
        Assert.Equal(new SandboxQuota(3, 20, 2), list.Quota);
        Assert.Equal(2, list.Sandboxes.Count);

        var web = list.Sandboxes[0];
        Assert.Equal(SandboxId, web.Id);
        Assert.Equal("web-test", web.Name);
        Assert.Equal("running", web.State);
        Assert.True(web.IsRunning);
        Assert.True(web.AutonomyOn);
        Assert.Equal(new SandboxLimits(2, 4096, 20, 512), web.Limits);
        Assert.Equal("packages", web.Network);
        Assert.Equal(1288490188L, web.DiskUsedBytes);
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(1766232000), web.CreatedAt);
        Assert.Equal("oauth:claude", web.CreatedBy);
        Assert.Null(web.StateDetail);

        var odd = list.Sandboxes[1];
        Assert.Equal("b2", odd.Name);
        Assert.Equal("error", odd.State);
        Assert.Equal("podman failed", odd.StateDetail);
        Assert.Equal(new SandboxLimits(1, 2048, 0, 0), odd.Limits);
        Assert.Equal("none", odd.Network);
        Assert.Equal("ask", odd.Autonomy);
        Assert.Null(odd.DiskUsedBytes);
        Assert.Null(odd.CreatedAt);
        Assert.Null(odd.CreatedBy);
    }

    [Fact]
    public void ReadsTheNotEnabledReplyAndOddReplies()
    {
        var off = DeviceSandboxes.Parse(JsonNode.Parse("""{"enabled":false,"items":[{"id":"x"}],"limits":{"count":1,"diskGb":10,"used":0}}"""))!;
        Assert.False(off.Enabled);
        Assert.Empty(off.Sandboxes);
        Assert.Equal(new SandboxQuota(1, 10, 0), off.Quota);

        var empty = DeviceSandboxes.Parse(JsonNode.Parse("""{"enabled":true}"""))!;
        Assert.True(empty.Enabled);
        Assert.Empty(empty.Sandboxes);
        Assert.Null(empty.Quota);

        Assert.Null(DeviceSandboxes.Parse(JsonNode.Parse("{}")));
        Assert.Null(DeviceSandboxes.Parse(JsonNode.Parse("[]")));
        Assert.Null(DeviceSandboxes.Parse(null));
    }

    [Fact]
    public void ReadsTheDisksAndKeepsOnlyUsableOnes()
    {
        var all = DeviceSandboxes.ParseStorage(JsonNode.Parse("""
        {"candidates":[
          {"mountPoint":"/srv","fsType":"ext4","totalBytes":500000000000,"freeBytes":128849018880,"prepared":true,"refused":null},
          {"mountPoint":"/","fsType":"ext4","totalBytes":1,"freeBytes":1,"prepared":true,"refused":"system disk"},
          {"mountPoint":"/data","fsType":"xfs","totalBytes":1,"freeBytes":1,"prepared":false},
          {"fsType":"ext4"}
        ]}
        """))!;
        Assert.Equal(3, all.Count);
        var usable = DeviceSandboxes.Usable(all);
        Assert.Single(usable);
        Assert.Equal("/srv", usable[0].MountPoint);
        Assert.Equal(128849018880L, usable[0].FreeBytes);
        Assert.Null(DeviceSandboxes.ParseStorage(JsonNode.Parse("{}")));
    }

    [Fact]
    public void ShownForLinuxWindowsMacOrTheSandboxCapability()
    {
        static JsonElement Caps(string json) => JsonDocument.Parse(json).RootElement;
        Assert.True(DeviceSandboxes.ShowsFor("linux", null));
        Assert.True(DeviceSandboxes.ShowsFor("Linux x64", Caps("[]")));
        Assert.True(DeviceSandboxes.ShowsFor("windows", Caps("""["agent-root","sandbox"]""")));
        Assert.True(DeviceSandboxes.ShowsFor("windows", Caps("""["agent-root"]""")));
        Assert.True(DeviceSandboxes.ShowsFor("macos", Caps("""{"sandbox":true}""")));
        Assert.True(DeviceSandboxes.ShowsFor("darwin", null));
        Assert.False(DeviceSandboxes.ShowsFor("android", null));
        Assert.False(DeviceSandboxes.ShowsFor("", Caps("[]")));
        Assert.True(DeviceSandboxes.ShowsFor("android", Caps("""["sandbox"]""")));
        Assert.False(DeviceSandboxes.ShowsFor(null, null));

        // The device list keeps the capabilities as sent.
        var device = JsonSerializer.Deserialize<Device>("""{"id":"d","name":"n","platform":"freebsd","capabilities":["sandbox"]}""")!;
        Assert.True(DeviceSandboxes.ShowsFor(device.Platform, device.Capabilities));
        var old = JsonSerializer.Deserialize<Device>("""{"id":"d","name":"n","platform":"freebsd"}""")!;
        Assert.False(DeviceSandboxes.ShowsFor(old.Platform, old.Capabilities));
    }

    [Fact]
    public void PlatformAndTheEnableCommand()
    {
        Assert.Equal(DeviceSandboxes.SandboxPlatform.Linux, DeviceSandboxes.PlatformOf("linux"));
        Assert.Equal(DeviceSandboxes.SandboxPlatform.Windows, DeviceSandboxes.PlatformOf("Windows"));
        Assert.Equal(DeviceSandboxes.SandboxPlatform.MacOS, DeviceSandboxes.PlatformOf("macos"));
        Assert.Equal(DeviceSandboxes.SandboxPlatform.MacOS, DeviceSandboxes.PlatformOf("darwin"));
        Assert.Equal(DeviceSandboxes.SandboxPlatform.MacOS, DeviceSandboxes.PlatformOf("Mac OS X"));
        Assert.Null(DeviceSandboxes.PlatformOf("android"));
        Assert.Null(DeviceSandboxes.PlatformOf(null));

        Assert.Equal("curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash", DeviceSandboxes.EnableCommand("linux"));
        Assert.Equal("curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash", DeviceSandboxes.EnableCommand("macos"));
        Assert.Equal("curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash", DeviceSandboxes.EnableCommand("darwin"));
        Assert.Equal("irm https://wecommander.app/install/sandbox.ps1 | iex", DeviceSandboxes.EnableCommand("windows"));
        // A device with the capability but an unknown platform gets Linux's.
        Assert.Equal("curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash", DeviceSandboxes.EnableCommand(null));

        Assert.Contains(L.T("Windows 10 (2004 veya sonrası) ya da Windows 11, WSL2 ve BIOS'ta sanallaştırma gerekir. Komut test ortamlarının duracağı diski sorar; WSL kurulu değilse nasıl kurulacağını söyler."), DeviceSandboxes.EnableNote("windows"));
        Assert.Equal(L.T("macOS 13 veya sonrası gerekir (Apple Silicon önerilir). Komut Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur; Mac'inizdeki klasörler bu makineye bağlanmaz."), DeviceSandboxes.EnableNote("macos"));
        Assert.Equal(L.T("Ubuntu 24.04, Debian 12 veya daha yenisi gerekir; test ortamları rootless Podman ile çalışır."), DeviceSandboxes.EnableNote("linux"));
    }

    [Fact]
    public void RolesGateTheButtons()
    {
        Assert.True(DeviceSandboxes.IsAdmin("owner"));
        Assert.True(DeviceSandboxes.IsAdmin("admin"));
        Assert.False(DeviceSandboxes.IsAdmin("operator"));
        Assert.False(DeviceSandboxes.IsAdmin("viewer"));
        Assert.True(DeviceSandboxes.IsAdmin(null));
        Assert.True(DeviceSandboxes.IsOperator("operator"));
        Assert.True(DeviceSandboxes.IsOperator("admin"));
        Assert.False(DeviceSandboxes.IsOperator("viewer"));
        Assert.True(DeviceSandboxes.IsOperator(""));

        // Viewers: nothing.
        Assert.Empty(DeviceSandboxes.ButtonsFor(S("ready"), isOperator: false, isAdmin: false));
        // Operators: start or stop only.
        Assert.Equal([new SandboxButton(SandboxAction.Start, true)], DeviceSandboxes.ButtonsFor(S("ready"), true, false));
        Assert.Equal([new SandboxButton(SandboxAction.Stop, true)], DeviceSandboxes.ButtonsFor(S("running"), true, false));
        // Admins: reset and delete too; start is off in error and while busy, reset while busy.
        Assert.Equal(
            [new SandboxButton(SandboxAction.Start, false), new SandboxButton(SandboxAction.Reset, true), new SandboxButton(SandboxAction.Delete, true)],
            DeviceSandboxes.ButtonsFor(S("error"), true, true));
        Assert.Equal(
            [new SandboxButton(SandboxAction.Start, false), new SandboxButton(SandboxAction.Reset, false), new SandboxButton(SandboxAction.Delete, true)],
            DeviceSandboxes.ButtonsFor(S("creating"), true, true));
        Assert.Equal(
            [new SandboxButton(SandboxAction.Start, true), new SandboxButton(SandboxAction.Reset, true), new SandboxButton(SandboxAction.Delete, true)],
            DeviceSandboxes.ButtonsFor(S("stopped"), true, true));

        var full = new SandboxList(true, [], new SandboxQuota(2, 20, 2), null);
        Assert.True(DeviceSandboxes.ShowsCreate(full, isAdmin: true));
        Assert.False(DeviceSandboxes.ShowsCreate(full, isAdmin: false));
        Assert.False(DeviceSandboxes.CanCreate(full));
        Assert.True(DeviceSandboxes.CanCreate(full with { Quota = new SandboxQuota(3, 20, 2) }));
        Assert.False(DeviceSandboxes.ShowsCreate(full with { Enabled = false }, true));
    }

    [Fact]
    public void SizePresetsAndTheCreateBody()
    {
        Assert.Equal(new SandboxSize("small", 1, 2048, 10), DeviceSandboxes.Small);
        Assert.Equal(new SandboxSize("medium", 2, 4096, 20), DeviceSandboxes.Medium);
        Assert.Equal("1 CPU · 2 GB · 10 GB disk", DeviceSandboxes.SizeText(DeviceSandboxes.Small));
        Assert.Equal("2 CPU · 4 GB · 20 GB disk", DeviceSandboxes.SizeText(DeviceSandboxes.Medium));
        Assert.Equal("Küçük", DeviceSandboxes.SizeLabel(DeviceSandboxes.Small));
        Assert.Equal("Orta", DeviceSandboxes.SizeLabel(DeviceSandboxes.Medium));
        Assert.Equal(DeviceSandboxes.Medium, DeviceSandboxes.DefaultSize(20));
        Assert.Equal(DeviceSandboxes.Small, DeviceSandboxes.DefaultSize(10));
        Assert.False(DeviceSandboxes.SizeAllowed(DeviceSandboxes.Medium, 10));
        Assert.True(DeviceSandboxes.SizeAllowed(DeviceSandboxes.Small, 10));
        Assert.Equal(20, DeviceSandboxes.MaxDiskGb(null));
        Assert.Equal(10, DeviceSandboxes.MaxDiskGb(new SandboxList(true, [], new SandboxQuota(1, 10, 0), null)));

        Assert.Equal("""{"name":"Web","image":"rust","storageRoot":"/srv","size":"small","network":"packages"}""",
            DeviceSandboxes.CreateBody("  Web ", "rust", "/srv", "small", "packages").ToJsonString());
        Assert.Equal("""{"name":"x","image":"node-lts","storageRoot":"/srv","size":"medium","network":"none"}""",
            DeviceSandboxes.CreateBody("x", "privileged", "/srv", "huge", "all").ToJsonString());

        Assert.True(DeviceSandboxes.CanSubmit("Test ortamım", "/srv"));
        Assert.False(DeviceSandboxes.CanSubmit("   ", "/srv"));
        Assert.False(DeviceSandboxes.CanSubmit("ok", ""));
        Assert.False(DeviceSandboxes.CanSubmit(new string('a', 81), "/srv"));
        Assert.False(DeviceSandboxes.CanSubmit("a\nb", "/srv"));
    }

    [Fact]
    public void StatesTemplatesAndCardTexts()
    {
        Assert.Equal("Çalışıyor", DeviceSandboxes.StateText("running"));
        Assert.Equal("Hazır", DeviceSandboxes.StateText("ready"));
        Assert.Equal("Durdu", DeviceSandboxes.StateText("stopped"));
        Assert.Equal("Oluşturuluyor…", DeviceSandboxes.StateText("creating"));
        Assert.Equal("Sıfırlanıyor…", DeviceSandboxes.StateText("resetting"));
        Assert.Equal("Siliniyor…", DeviceSandboxes.StateText("deleting"));
        Assert.Equal("Hata", DeviceSandboxes.StateText("error"));
        Assert.Equal("paused", DeviceSandboxes.StateText("paused"));
        Assert.Equal(SandboxTone.Success, DeviceSandboxes.StateTone("running"));
        Assert.Equal(SandboxTone.Info, DeviceSandboxes.StateTone("ready"));
        Assert.Equal(SandboxTone.Neutral, DeviceSandboxes.StateTone("stopped"));
        Assert.Equal(SandboxTone.Warning, DeviceSandboxes.StateTone("resetting"));
        Assert.Equal(SandboxTone.Danger, DeviceSandboxes.StateTone("error"));

        Assert.Equal("Genel (Debian)", DeviceSandboxes.ImageText("generic-debian"));
        Assert.Equal("Node.js LTS", DeviceSandboxes.ImageText("node-lts"));
        Assert.Equal("Python", DeviceSandboxes.ImageText("python"));
        Assert.Equal("Rust", DeviceSandboxes.ImageText("rust"));
        Assert.Equal("custom:1", DeviceSandboxes.ImageText("custom:1"));
        Assert.Equal("İnternet: kapalı", DeviceSandboxes.NetworkText("none"));
        Assert.Equal("İnternet: yalnızca paket kurulumu", DeviceSandboxes.NetworkText("packages"));

        Assert.Equal("Yapay zekâ (Claude)", DeviceSandboxes.CreatorText("oauth:claude"));
        Assert.Equal("Bir ekip üyesi", DeviceSandboxes.CreatorText("user:42"));
        Assert.Equal("Yapay zekâ (API anahtarı)", DeviceSandboxes.CreatorText("token:abc"));
        var list = DeviceSandboxes.Parse(JsonNode.Parse(ListJson))!;
        var web = list.Sandboxes[0];
        Assert.Equal("Oluşturan: Yapay zekâ (Claude) · 5 dk önce", DeviceSandboxes.CreatedLine(web, web.CreatedAt!.Value.AddMinutes(5)));
        Assert.Equal("", DeviceSandboxes.CreatedLine(list.Sandboxes[1], DateTimeOffset.UtcNow));
        Assert.Equal("2 CPU", DeviceSandboxes.CpuText(web));
        Assert.Equal("4 GB", DeviceSandboxes.MemoryText(web));
        Assert.Equal("1,2 GB / 20 GB", DeviceSandboxes.DiskText(web));
        Assert.Equal("— / 0 GB", DeviceSandboxes.DiskText(list.Sandboxes[1]));
        Assert.Equal("1,5 GB", DeviceSandboxes.Gb(1536));

        Assert.Equal("2 / 3 test ortamı kullanılıyor · ortam başına en çok 20 GB", DeviceSandboxes.QuotaText(list.Quota!));
        Assert.False(list.Quota!.Full);
        Assert.True(new SandboxQuota(1, 10, 1).Full);
        Assert.Equal(1, new SandboxQuota(0, 10, 0).Fraction);
        Assert.Equal("Test ortamları — web-01", DeviceSandboxes.Title("web-01"));
        Assert.Equal("/srv · 120 GB boş", DeviceSandboxes.StorageText(new SandboxStorage("/srv", "ext4", 0, 128849018880, true, null)));
    }

    [Fact]
    public void ConfirmationsAndTheAutonomySwitch()
    {
        Assert.Equal("Test ortamı silinsin mi?", DeviceSandboxes.ConfirmTitle(SandboxAction.Delete));
        Assert.Equal("Ortam ve içindeki bütün dosyalar silinir. Bu geri alınamaz.", DeviceSandboxes.ConfirmText(SandboxAction.Delete));
        Assert.Equal("Test ortamı sıfırlansın mı?", DeviceSandboxes.ConfirmTitle(SandboxAction.Reset));
        Assert.Equal("Ortamda çalışan her şey durur; dosyalar kalır.", DeviceSandboxes.ConfirmText(SandboxAction.Stop));
        Assert.Equal("Başlat", DeviceSandboxes.ActionLabel(SandboxAction.Start));
        Assert.Equal("Test ortamı ilk haline döndürüldü.", DeviceSandboxes.Done(SandboxAction.Reset));
        Assert.True(DeviceSandboxes.IsDestructive(SandboxAction.Delete));
        Assert.False(DeviceSandboxes.IsDestructive(SandboxAction.Stop));
        Assert.Equal("n · web-01", DeviceSandboxes.ConfirmSubject(S("ready"), "web-01"));

        Assert.Equal("inside_sandbox", DeviceSandboxes.NextAutonomy(S("ready")));
        Assert.Equal("ask", DeviceSandboxes.NextAutonomy(S("ready", on: true)));
        Assert.Equal("Yapay zekâ bu ortamda onaysız komut çalıştırabilsin mi?", DeviceSandboxes.AutonomyConfirmTitle(false));
        Assert.Equal("Her komut için onay sorulsun mu?", DeviceSandboxes.AutonomyConfirmTitle(true));
        Assert.Equal("İzin ver", DeviceSandboxes.AutonomyConfirmButton(false));
        Assert.Equal("Onay sorulsun", DeviceSandboxes.AutonomyConfirmButton(true));
        Assert.Equal("Artık her komut için onay sorulacak.", DeviceSandboxes.AutonomyDone(true));
        Assert.EndsWith(" Bunu yalnızca yöneticiler değiştirebilir.", DeviceSandboxes.AutonomyDetail(false, isAdmin: false));
        Assert.DoesNotContain("yöneticiler", DeviceSandboxes.AutonomyDetail(true, isAdmin: true));
    }

    private static GatewayException G(int status, string code, string? serverMessage = null) =>
        new(GatewayErrorKind.Http, status, code, "msg", serverMessage);

    [Fact]
    public void ErrorsSayWhatHappened()
    {
        Assert.Equal("Cihaz çevrimdışı.", DeviceSandboxes.ErrorText(G(409, "device_offline")));
        Assert.Equal("Bu bilgisayarda test ortamları henüz açık değil", DeviceSandboxes.ErrorText(G(409, "sandbox_not_enabled")));
        Assert.Equal(DeviceSandboxes.FullNote, DeviceSandboxes.ErrorText(G(409, "sandbox_limit_reached", "This workspace's plan allows 1")));
        Assert.Equal("Bu boyut planınızın ortam başına disk sınırını aşıyor.", DeviceSandboxes.ErrorText(G(409, "sandbox_disk_limit")));
        Assert.Equal("Bu test ortamı bulunamadı.", DeviceSandboxes.ErrorText(G(404, "sandbox_not_found")));
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", DeviceSandboxes.ErrorText(G(403, "forbidden")));
        Assert.Equal("msg", DeviceSandboxes.ErrorText(G(403, "center_scope")));
        Assert.Equal("Geçersiz istek.", DeviceSandboxes.ErrorText(G(400, "invalid_request")));
        Assert.Equal("podman: no space left", DeviceSandboxes.ErrorText(G(422, "podman: no space left")));
        Assert.Equal("boom", DeviceSandboxes.ErrorText(new InvalidOperationException("boom")));
    }

    [Fact]
    public void PathsNeedUuids()
    {
        Assert.Equal($"/api/devices/{DeviceId}/sandboxes", DeviceSandboxes.ListPath(DeviceId.ToUpperInvariant()));
        Assert.Equal($"/api/devices/{DeviceId}/sandboxes/storage", DeviceSandboxes.StoragePath(DeviceId));
        Assert.Equal($"/api/devices/{DeviceId}/sandboxes/{SandboxId}/reset", DeviceSandboxes.ActionPath(DeviceId, SandboxId, SandboxAction.Reset));
        Assert.Equal($"/api/sandboxes/{SandboxId}/autonomy", DeviceSandboxes.AutonomyPath(SandboxId));
        Assert.Null(DeviceSandboxes.ListPath("../x"));
        Assert.Null(DeviceSandboxes.ActionPath(DeviceId, "b2", SandboxAction.Start));
        Assert.Null(DeviceSandboxes.AutonomyPath("x"));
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
    public async Task ListsCreatesActsAndSetsAutonomyOverTheGateway()
    {
        var handler = new FakeHandler(r =>
            r.Method == HttpMethod.Get && r.RequestUri!.AbsolutePath.EndsWith("/storage") ? (HttpStatusCode.OK, """{"candidates":[{"mountPoint":"/srv","fsType":"ext4","totalBytes":1,"freeBytes":1,"prepared":true}]}""")
            : r.Method == HttpMethod.Get ? (HttpStatusCode.OK, ListJson)
            : r.Method == HttpMethod.Put ? (HttpStatusCode.OK, """{"item":{"id":"x"}}""")
            : (HttpStatusCode.OK, """{"ok":true,"data":{"ok":true}}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var list = await gateway.SandboxesAsync("tok", DeviceId);
        Assert.Equal(2, list.Sandboxes.Count);
        var disks = await gateway.SandboxStorageAsync("tok", DeviceId);
        Assert.Single(disks);
        await gateway.CreateSandboxAsync("tok", DeviceId, "Web", "python", "/srv", "small", "none");
        await gateway.SandboxActionAsync("tok", DeviceId, SandboxId, SandboxAction.Stop);
        await gateway.SetSandboxAutonomyAsync("tok", SandboxId, "inside_sandbox");

        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes", handler.Calls[0].Url);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes/storage", handler.Calls[1].Url);
        Assert.Equal(HttpMethod.Post, handler.Calls[2].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes", handler.Calls[2].Url);
        Assert.Equal("""{"name":"Web","image":"python","storageRoot":"/srv","size":"small","network":"none"}""", handler.Calls[2].Body);
        Assert.Equal(HttpMethod.Post, handler.Calls[3].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes/{SandboxId}/stop", handler.Calls[3].Url);
        Assert.Equal(HttpMethod.Put, handler.Calls[4].Method);
        Assert.Equal($"https://wecommander.app/api/sandboxes/{SandboxId}/autonomy", handler.Calls[4].Url);
        Assert.Equal("""{"autonomy":"inside_sandbox"}""", handler.Calls[4].Body);
    }

    [Fact]
    public async Task FailuresKeepTheDevicesText()
    {
        var refusing = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Get
            ? (HttpStatusCode.Conflict, """{"error":"device_offline"}""")
            : (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"podman: image pull failed"}""")
        )), "https://wecommander.app");
        var offline = await Assert.ThrowsAsync<GatewayException>(() => refusing.SandboxesAsync("tok", DeviceId));
        Assert.Equal("Cihaz çevrimdışı.", DeviceSandboxes.ErrorText(offline));
        var failed = await Assert.ThrowsAsync<GatewayException>(() => refusing.CreateSandboxAsync("tok", DeviceId, "x", "rust", "/srv", "small", "none"));
        Assert.Equal("podman: image pull failed", DeviceSandboxes.ErrorText(failed));

        // ok:false on a 200 is still a failure, with the device's sentence.
        var soft = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":true,"data":{"ok":false,"error":"sandbox busy"}}"""))), "https://wecommander.app");
        var busy = await Assert.ThrowsAsync<GatewayException>(() => soft.SandboxActionAsync("tok", DeviceId, SandboxId, SandboxAction.Reset));
        Assert.Equal("sandbox busy", DeviceSandboxes.ErrorText(busy));

        // A reply that is neither the list nor says enabled is an error, not an empty screen; a bad id is never sent.
        var odd = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, "{}"))), "https://wecommander.app");
        await Assert.ThrowsAsync<GatewayException>(() => odd.SandboxesAsync("tok", DeviceId));
        await Assert.ThrowsAsync<GatewayException>(() => odd.SandboxStorageAsync("tok", DeviceId));
        var bad = await Assert.ThrowsAsync<GatewayException>(() => odd.SandboxActionAsync("tok", DeviceId, "b2", SandboxAction.Start));
        Assert.Equal(400, bad.Status);
    }

    [Fact]
    public void Page_state_for_every_device()
    {
        var sandbox = JsonDocument.Parse("[\"sandbox\"]").RootElement;
        Assert.Equal(DeviceSandboxes.PageState.Ready, DeviceSandboxes.PageStateFor("linux", null, online: true));
        Assert.Equal(DeviceSandboxes.PageState.Offline, DeviceSandboxes.PageStateFor("linux", null, online: false));
        Assert.Equal(DeviceSandboxes.PageState.Ready, DeviceSandboxes.PageStateFor("windows", null, online: true));
        Assert.Equal(DeviceSandboxes.PageState.Ready, DeviceSandboxes.PageStateFor("macos", null, online: true));
        Assert.Equal(DeviceSandboxes.PageState.Offline, DeviceSandboxes.PageStateFor("windows", null, online: false));
        Assert.Equal(DeviceSandboxes.PageState.NotSupported, DeviceSandboxes.PageStateFor("android", null, online: true));
        Assert.Equal(DeviceSandboxes.PageState.NotSupported, DeviceSandboxes.PageStateFor(null, null, online: true));
        Assert.Equal(DeviceSandboxes.PageState.Ready, DeviceSandboxes.PageStateFor("android", sandbox, online: true));
        Assert.Equal(L.T("Test ortamları bu cihaz türünde desteklenmiyor."), DeviceSandboxes.PageNotSupported);
        // Ready devices sort first on the page.
        Assert.True(DeviceSandboxes.PageState.Ready < DeviceSandboxes.PageState.Offline);
        Assert.True(DeviceSandboxes.PageState.Offline < DeviceSandboxes.PageState.NotSupported);
        Assert.Equal(L.T("1 test ortamı"), DeviceSandboxes.PageCount(1));
        Assert.Equal(L.F("{0} test ortamı", 3), DeviceSandboxes.PageCount(3));
        Assert.Equal(L.T("Bu cihazda henüz test ortamı yok."), DeviceSandboxes.PageCount(0));
    }

    private const string TaskId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

    [Fact]
    public void Install_is_offered_on_windows_and_macos_to_admins_while_off()
    {
        var off = new SandboxList(false, [], null, null);
        var on = new SandboxList(true, [], null, null);
        Assert.True(DeviceSandboxes.CanInstall("windows"));
        Assert.True(DeviceSandboxes.CanInstall("macos"));
        Assert.True(DeviceSandboxes.CanInstall("darwin"));
        Assert.False(DeviceSandboxes.CanInstall("linux"));
        Assert.False(DeviceSandboxes.CanInstall(null));
        Assert.True(DeviceSandboxes.ShowsInstall(off, "windows", isAdmin: true, online: true));
        Assert.True(DeviceSandboxes.ShowsInstall(off, "macos", isAdmin: true, online: null));
        Assert.False(DeviceSandboxes.ShowsInstall(off, "windows", isAdmin: true, online: false));
        Assert.False(DeviceSandboxes.ShowsInstall(off, "windows", isAdmin: false, online: true));
        Assert.False(DeviceSandboxes.ShowsInstall(off, "linux", isAdmin: true, online: true));
        Assert.False(DeviceSandboxes.ShowsInstall(on, "windows", isAdmin: true, online: true));
        Assert.True(DeviceSandboxes.ShowsInstall(off, "windows", DeviceSandboxes.IsAdmin("owner"), true));
        Assert.False(DeviceSandboxes.ShowsInstall(off, "windows", DeviceSandboxes.IsAdmin("operator"), true));
    }

    [Fact]
    public void Install_paths_and_replies()
    {
        Assert.Equal($"/api/devices/{DeviceId}/sandboxes/install", DeviceSandboxes.InstallPath(DeviceId.ToUpperInvariant()));
        Assert.Equal($"/api/devices/{DeviceId}/sandboxes/install/{TaskId}", DeviceSandboxes.InstallStatusPath(DeviceId, TaskId.ToUpperInvariant()));
        Assert.Null(DeviceSandboxes.InstallPath("x"));
        Assert.Null(DeviceSandboxes.InstallStatusPath(DeviceId, "../x"));

        var start = DeviceSandboxes.ParseInstallStart(JsonNode.Parse($$"""{"taskId":"{{TaskId}}","startedAt":"2026-12-27T10:00:00.000Z"}"""));
        Assert.Equal(TaskId, start!.TaskId);
        Assert.Equal(new DateTimeOffset(2026, 12, 27, 10, 0, 0, TimeSpan.Zero), start.StartedAt);
        Assert.Null(DeviceSandboxes.ParseInstallStart(JsonNode.Parse("""{"startedAt":"x"}""")));
        Assert.Null(DeviceSandboxes.ParseInstallStart(JsonNode.Parse("[]")));

        var running = DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"state":"running","output":"a\nb","enabled":false}"""))!;
        Assert.True(running.IsRunning);
        Assert.Null(running.ExitCode);
        Assert.Equal("a\nb", running.Output);
        var failed = DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"state":"FAILED","exitCode":3,"output":"x","error":" boom ","enabled":false}"""))!;
        Assert.True(failed.Failed);
        Assert.Equal(3, failed.ExitCode);
        Assert.Equal("boom", failed.Error);
        var done = DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"state":"succeeded","exitCode":0,"output":"","enabled":true}"""))!;
        Assert.True(done.Succeeded);
        Assert.True(done.Enabled);
        Assert.Equal("", DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"state":"running"}"""))!.Output);
        Assert.True(DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"state":"queued"}"""))!.IsRunning);
        Assert.Null(DeviceSandboxes.ParseInstallStatus(JsonNode.Parse("""{"output":"x"}""")));
    }

    [Fact]
    public void Install_texts_tail_and_wsl()
    {
        Assert.Equal("Kuruluyor… 0 dk", DeviceSandboxes.InstallRunning(TimeSpan.FromSeconds(59)));
        Assert.Equal("Kuruluyor… 3 dk", DeviceSandboxes.InstallRunning(TimeSpan.FromSeconds(200)));
        Assert.Equal("Kuruluyor… 0 dk", DeviceSandboxes.InstallRunning(TimeSpan.FromMinutes(-2)));
        Assert.Contains("WSL2", DeviceSandboxes.InstallConfirmText("windows"));
        Assert.Contains("Lima", DeviceSandboxes.InstallConfirmText("macos"));

        var lines = string.Join("\r\n", Enumerable.Range(1, 20).Select(i => "line " + i)) + "\r\n\r\n";
        var tail = DeviceSandboxes.OutputTail(lines);
        Assert.Equal(15, tail.Split('\n').Length);
        Assert.StartsWith("line 6\n", tail);
        Assert.EndsWith("line 20", tail);
        Assert.Equal("only", DeviceSandboxes.OutputTail("only\n"));
        Assert.Equal("", DeviceSandboxes.OutputTail("\n\n"));
        Assert.Equal("", DeviceSandboxes.OutputTail(null));
        Assert.Equal("b\nc", DeviceSandboxes.OutputTail("a\rb\rc", 2));

        Assert.True(DeviceSandboxes.IsWslMissing("ERROR wsl_missing: WSL is not installed"));
        Assert.True(DeviceSandboxes.IsWslMissing("", "wsl_missing"));
        Assert.False(DeviceSandboxes.IsWslMissing("wsl ok"));

        Assert.True(DeviceSandboxes.IsTaskLost(G(422, "task not found")));
        Assert.True(DeviceSandboxes.IsTaskLost(G(422, "", "Task not found")));
        Assert.False(DeviceSandboxes.IsTaskLost(G(422, "podman failed")));
        Assert.False(DeviceSandboxes.IsTaskLost(G(409, "task not found")));
        Assert.True(DeviceSandboxes.InstallReadIsFinal(G(403, "forbidden")));
        Assert.True(DeviceSandboxes.InstallReadIsFinal(G(422, "task not found")));
        Assert.False(DeviceSandboxes.InstallReadIsFinal(G(409, "device_offline")));
        Assert.False(DeviceSandboxes.InstallReadIsFinal(G(502, "bad_gateway")));
        Assert.False(DeviceSandboxes.InstallReadIsFinal(new GatewayException(GatewayErrorKind.Network, 0, "timeout", "t")));

        Assert.Equal("Test ortamları bu cihazda zaten açık.", DeviceSandboxes.ErrorText(G(409, "already_enabled")));
        Assert.Equal("Bu cihazda tek tıkla kurulum yapılamıyor; komutu cihazda kendiniz çalıştırın.", DeviceSandboxes.ErrorText(G(409, "install_not_supported")));
    }

    [Fact]
    public void Install_task_follows_its_status()
    {
        var started = new DateTimeOffset(2026, 12, 27, 10, 0, 0, TimeSpan.Zero);
        var task = new SandboxInstallTask(TaskId, started);
        Assert.Equal(SandboxInstallPhase.Running, task.Phase);
        Assert.Equal("Kuruluyor… 12 dk", task.RunningText(started.AddMinutes(12.5)));
        task.Update(new SandboxInstallStatus("running", null, "x", null, false));
        Assert.Equal(SandboxInstallPhase.Running, task.Phase);
        task.Update(new SandboxInstallStatus("succeeded", 0, "ok", null, true));
        Assert.Equal(SandboxInstallPhase.Succeeded, task.Phase);

        var failed = new SandboxInstallTask(TaskId, started);
        failed.Update(new SandboxInstallStatus("failed", 1, "a\nwsl_missing\n", "exit 1", false));
        Assert.Equal(SandboxInstallPhase.Failed, failed.Phase);
        Assert.Equal("Kurulum tamamlanamadı.", failed.Headline);
        Assert.Equal("a\nwsl_missing", failed.Tail);
        Assert.Equal("exit 1", failed.Error);
        Assert.True(failed.WslMissing);

        var lost = new SandboxInstallTask(TaskId, started);
        lost.Update(new SandboxInstallStatus("running", null, "wsl_missing", null, false));
        lost.Fail(DeviceSandboxes.InstallTaskLost);
        Assert.Equal(SandboxInstallPhase.Failed, lost.Phase);
        Assert.Equal("Kurulum görevi bulunamadı (ajan yeniden başlamış olabilir). Tekrar deneyin.", lost.Headline);
        Assert.Equal("", lost.Tail);
        Assert.Null(lost.Error);
        Assert.False(lost.WslMissing);
    }

    [Fact]
    public async Task Install_over_the_gateway()
    {
        var handler = new FakeHandler(r =>
            r.Method == HttpMethod.Post ? (HttpStatusCode.Accepted, $$"""{"taskId":"{{TaskId}}","startedAt":"2026-12-27T10:00:00Z"}""")
            : (HttpStatusCode.OK, """{"state":"failed","exitCode":2,"output":"wsl_missing","error":"WSL missing","enabled":false}"""));
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app");
        var start = await gateway.StartSandboxInstallAsync("tok", DeviceId);
        Assert.Equal(TaskId, start.TaskId);
        var status = await gateway.SandboxInstallStatusAsync("tok", DeviceId, start.TaskId);
        Assert.True(status.Failed);
        Assert.True(DeviceSandboxes.IsWslMissing(status));
        Assert.Equal(HttpMethod.Post, handler.Calls[0].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes/install", handler.Calls[0].Url);
        Assert.Equal("{}", handler.Calls[0].Body);
        Assert.Equal(HttpMethod.Get, handler.Calls[1].Method);
        Assert.Equal($"https://wecommander.app/api/devices/{DeviceId}/sandboxes/install/{TaskId}", handler.Calls[1].Url);

        var refusing = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Post
            ? (HttpStatusCode.Conflict, """{"error":"already_enabled"}""")
            : (HttpStatusCode.UnprocessableEntity, """{"error":"task not found"}"""))), "https://wecommander.app");
        var already = await Assert.ThrowsAsync<GatewayException>(() => refusing.StartSandboxInstallAsync("tok", DeviceId));
        Assert.Equal("already_enabled", already.Code);
        var lost = await Assert.ThrowsAsync<GatewayException>(() => refusing.SandboxInstallStatusAsync("tok", DeviceId, TaskId));
        Assert.True(DeviceSandboxes.IsTaskLost(lost));
        var bad = await Assert.ThrowsAsync<GatewayException>(() => refusing.SandboxInstallStatusAsync("tok", DeviceId, "nope"));
        Assert.Equal(400, bad.Status);
    }
}
