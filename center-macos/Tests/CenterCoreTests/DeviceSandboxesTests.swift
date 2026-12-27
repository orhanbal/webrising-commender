import Foundation
import XCTest
@testable import CenterCore

/// Test ortamları of an agent device: the REST routes, tolerant decoding, state and
/// template texts, the size presets, role gating, confirmations and errors.
final class DeviceSandboxesTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6F1C2D3E-4A5B-4C6D-8E9F-0A1B2C3D4E5F"
    private let base = "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/sandboxes"
    private let sandboxId = "11111111-2222-4333-8444-555555555555"

    private let listJSON = """
    {"enabled":true,
     "sandboxes":[
      {"id":"11111111-2222-4333-8444-555555555555","name":"api deneme","image":"node-lts","state":"running",
       "limits":{"cpus":2,"memoryMb":4096,"diskGb":20,"pids":512},"network":"packages","diskUsedBytes":1288490188,
       "createdAt":1800000000,"autonomy":"inside_sandbox","createdBy":"oauth:cursor"},
      {"id":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","name":"bozuk","image":"rust","state":"ERROR","stateDetail":"podman: disk dolu",
       "limits":{"cpus":"1","memoryMb":2048,"diskGb":10,"pids":256},"network":"none","autonomy":"ask","createdBy":"user:42"},
      {"name":"no id"},
      "garbage"
     ],
     "limits":{"count":3,"diskGb":20,"used":2},
     "observedAt":"2026-12-22T10:00:00.000Z"}
    """

    func testListsSandboxesFromTheDeviceRoute() async throws {
        let json = listJSON
        let fake = FakeTransport { _ in (200, json) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let list = try await client.sandboxes(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, base)
        XCTAssertEqual(fake.calls[0].auth, "Bearer tok")
        XCTAssertTrue(list.enabled)
        XCTAssertEqual(list.sandboxes.count, 2, "broken items are skipped, not the whole list")
        XCTAssertEqual(list.limits, DeviceSandboxQuota(count: 3, diskGb: 20, used: 2))
        XCTAssertFalse(list.full)
        XCTAssertEqual(list.observedAt, GatewayDates.parse("2026-12-22T10:00:00.000Z"))
        let a = list.sandboxes[0]
        XCTAssertEqual(a.id, sandboxId)
        XCTAssertEqual(a.name, "api deneme")
        XCTAssertEqual(a.image, "node-lts")
        XCTAssertTrue(a.isRunning)
        XCTAssertTrue(a.autonomous)
        XCTAssertEqual(a.network, "packages")
        XCTAssertEqual(a.limits, DeviceSandboxLimits(cpus: 2, memoryMb: 4096, diskGb: 20, pids: 512))
        XCTAssertEqual(a.diskUsedBytes, 1_288_490_188)
        XCTAssertEqual(a.createdAt, Date(timeIntervalSince1970: 1_800_000_000))
        let b = list.sandboxes[1]
        XCTAssertEqual(b.state, "error", "states are lowercased")
        XCTAssertEqual(b.stateDetail, "podman: disk dolu")
        XCTAssertEqual(b.limits.cpus, 1, "a number sent as text is read")
        XCTAssertNil(b.diskUsedBytes)
        XCTAssertNil(b.createdAt)
        XCTAssertFalse(b.autonomous)
    }

    func testNotEnabledAnswer() throws {
        let data = Data(#"{"enabled":false,"items":[{"id":"x"}],"limits":{"count":1,"diskGb":10,"used":1}}"#.utf8)
        let list = try DeviceSandboxes.parse(data)
        XCTAssertFalse(list.enabled)
        XCTAssertTrue(list.sandboxes.isEmpty)
        XCTAssertEqual(list.limits?.used, 1)
        XCTAssertTrue(list.full)
        XCTAssertNil(list.observedAt)
        let odd = try DeviceSandboxes.parse(Data(#"{"enabled":"yes","sandboxes":"none"}"#.utf8))
        XCTAssertFalse(odd.enabled)
        XCTAssertTrue(odd.sandboxes.isEmpty)
        XCTAssertNil(odd.limits)
    }

    func testEnableCommandPerPlatform() {
        XCTAssertEqual(DeviceSandboxes.platform(of: "linux"), .linux)
        XCTAssertEqual(DeviceSandboxes.platform(of: "Windows"), .windows)
        XCTAssertEqual(DeviceSandboxes.platform(of: "macos"), .macos)
        XCTAssertEqual(DeviceSandboxes.platform(of: "darwin"), .macos)
        XCTAssertNil(DeviceSandboxes.platform(of: "android"))
        XCTAssertNil(DeviceSandboxes.platform(of: nil))
        XCTAssertEqual(DeviceSandboxes.enableCommand(platform: "linux"),
                       "curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash")
        XCTAssertEqual(DeviceSandboxes.enableCommand(platform: "macos"),
                       "curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash")
        XCTAssertEqual(DeviceSandboxes.enableCommand(platform: "windows"),
                       "irm https://wecommander.app/install/sandbox.ps1 | iex")
        // A device with the capability but an unknown platform gets Linux's.
        XCTAssertEqual(DeviceSandboxes.enableCommand(platform: nil), DeviceSandboxes.linuxEnableCommand)
        XCTAssertEqual(DeviceSandboxes.enableNote(platform: "macos"),
                       L.t("macOS 13 veya sonrası gerekir (Apple Silicon önerilir). Komut Homebrew ile Lima'yı kurar ve test ortamları için hafif bir Linux sanal makinesi oluşturur; Mac'inizdeki klasörler bu makineye bağlanmaz."))
        XCTAssertTrue(DeviceSandboxes.enableNote(platform: "windows")
            .contains(L.t("Windows 10 (2004 veya sonrası) ya da Windows 11, WSL2 ve BIOS'ta sanallaştırma gerekir. Komut test ortamlarının duracağı diski sorar; WSL kurulu değilse nasıl kurulacağını söyler.")))
        XCTAssertEqual(DeviceSandboxes.enableNote(platform: "linux"),
                       L.t("Ubuntu 24.04, Debian 12 veya daha yenisi gerekir; test ortamları rootless Podman ile çalışır."))
    }

    func testOddFieldsFallBackToSafeValues() throws {
        let data = Data(#"{"enabled":true,"sandboxes":[{"id":"s1","name":"","network":"open","autonomy":"always","limits":"big"}]}"#.utf8)
        let s = try DeviceSandboxes.parse(data).sandboxes[0]
        XCTAssertEqual(s.name, "s1", "no name: the id")
        XCTAssertEqual(s.network, "none", "an unknown network is shown as off")
        XCTAssertEqual(s.autonomy, "ask", "an unknown autonomy is the safe one")
        XCTAssertEqual(s.limits, DeviceSandboxLimits(cpus: 0, memoryMb: 0, diskGb: 0, pids: 0))
        XCTAssertEqual(s.state, "")
        XCTAssertFalse(s.isSettled)
    }

    func testStorageRouteKeepsOnlyUsableDisks() async throws {
        let fake = FakeTransport { _ in
            (200, #"{"candidates":[{"mountPoint":"/data","fsType":"ext4","totalBytes":500000000000,"freeBytes":128849018880,"prepared":true,"refused":null},{"mountPoint":"/","fsType":"ext4","totalBytes":1,"freeBytes":1,"prepared":true,"refused":"system disk"},{"mountPoint":"/mnt/x","fsType":"xfs","totalBytes":1,"freeBytes":1,"prepared":false},{"fsType":"broken"}]}"#)
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let all = try await client.sandboxStorage(token: "tok", deviceId: deviceId)
        XCTAssertEqual(fake.calls[0].method, "GET")
        XCTAssertEqual(fake.calls[0].path, base + "/storage")
        XCTAssertEqual(all.map(\.mountPoint), ["/data", "/", "/mnt/x"])
        let usable = DeviceSandboxes.usable(all)
        XCTAssertEqual(usable.map(\.mountPoint), ["/data"])
        XCTAssertEqual(DeviceSandboxes.storageText(usable[0]), "/data · 120 GB boş")
    }

    func testCreateSendsTheForm() async throws {
        let fake = FakeTransport { _ in (200, #"{"ok":true,"data":{"ok":true}}"#) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        var draft = DeviceSandboxDraft(name: "  deneme  ", image: .python, size: .small, network: .packages, storageRoot: "/data")
        try await client.createSandbox(token: "tok", deviceId: deviceId, draft: draft)
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, base)
        XCTAssertEqual(fake.calls[0].body?["name"] as? String, "deneme")
        XCTAssertEqual(fake.calls[0].body?["image"] as? String, "python")
        XCTAssertEqual(fake.calls[0].body?["size"] as? String, "small")
        XCTAssertEqual(fake.calls[0].body?["network"] as? String, "packages")
        XCTAssertEqual(fake.calls[0].body?["storageRoot"] as? String, "/data")
        XCTAssertEqual(DeviceSandboxDraft().body["network"] as? String, "none")
        XCTAssertEqual(DeviceSandboxDraft().name, "Test ortamım")
        XCTAssertEqual(DeviceSandboxDraft().image, .nodeLts)
        draft.storageRoot = ""
        XCTAssertFalse(draft.canSubmit, "no disk")
        draft.storageRoot = "/data"
        draft.name = "   "
        XCTAssertFalse(draft.canSubmit, "no name")
        draft.name = String(repeating: "a", count: 81)
        XCTAssertFalse(draft.canSubmit, "longer than the server takes")
    }

    func testActionRoutesAndAutonomy() async throws {
        let fake = FakeTransport { _ in (200, #"{"ok":true,"data":{"ok":true}}"#) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        for action in DeviceSandboxAction.allCases {
            try await client.sandboxAction(token: "tok", deviceId: deviceId, sandboxId: sandboxId.uppercased(), action: action)
        }
        XCTAssertEqual(fake.calls.map(\.method), ["POST", "POST", "POST", "POST"])
        XCTAssertEqual(fake.calls.map(\.path), ["start", "stop", "reset", "delete"].map { base + "/" + sandboxId + "/" + $0 })
        try await client.setSandboxAutonomy(token: "tok", sandboxId: sandboxId, autonomy: "inside_sandbox")
        XCTAssertEqual(fake.calls[4].method, "PUT")
        XCTAssertEqual(fake.calls[4].path, "/api/sandboxes/" + sandboxId + "/autonomy")
        XCTAssertEqual(fake.calls[4].body?["autonomy"] as? String, "inside_sandbox")
    }

    func testBadIdsNeverReachTheURL() async {
        let fake = FakeTransport { _ in (200, "{}") }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            _ = try await client.sandboxes(token: "tok", deviceId: "../../etc")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(DeviceSandboxes.error(error), "İstek geçersiz.")
        }
        do {
            try await client.sandboxAction(token: "tok", deviceId: deviceId, sandboxId: "x/../y", action: .delete)
            XCTFail("expected a refusal")
        } catch {}
        do {
            try await client.setSandboxAutonomy(token: "tok", sandboxId: sandboxId, autonomy: "always")
            XCTFail("expected a refusal")
        } catch {}
        XCTAssertTrue(fake.calls.isEmpty)
    }

    func testOkFalseIsAFailure() async {
        let fake = FakeTransport { _ in (200, #"{"ok":false,"error":"podman çalışmıyor"}"#) }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        do {
            try await client.sandboxAction(token: "tok", deviceId: deviceId, sandboxId: sandboxId, action: .start)
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(DeviceSandboxes.error(error), "podman çalışmıyor")
        }
    }

    func testErrorsInWords() async {
        func failure(_ status: Int, _ body: String) async -> String {
            let fake = FakeTransport { _ in (status, body) }
            let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
            do {
                try await client.sandboxAction(token: "tok", deviceId: deviceId, sandboxId: sandboxId, action: .start)
                return "no error"
            } catch {
                return DeviceSandboxes.error(error)
            }
        }
        let offline = await failure(409, #"{"error":"device_offline"}"#)
        XCTAssertEqual(offline, "Cihaz çevrimdışı.")
        let full = await failure(409, #"{"error":"sandbox_limit_reached","message":"This workspace's plan allows 1 sandbox"}"#)
        XCTAssertEqual(full, DeviceSandboxes.fullText)
        let notEnabled = await failure(409, #"{"error":"sandbox_not_enabled"}"#)
        XCTAssertEqual(notEnabled, "Bu bilgisayarda test ortamları henüz açık değil.")
        let missing = await failure(404, #"{"error":"sandbox_not_found"}"#)
        XCTAssertEqual(missing, "Bu test ortamı bulunamadı; listeyi yenileyin.")
        let role = await failure(403, #"{"error":"forbidden"}"#)
        XCTAssertEqual(role, "Rolün buna yetmiyor.")
        let agent = await failure(422, #"{"ok":false,"error":"imaj indirilemedi"}"#)
        XCTAssertEqual(agent, "imaj indirilemedi")
    }

    func testStateTemplateAndNetworkTexts() {
        XCTAssertEqual(DeviceSandboxes.stateText("running"), "Çalışıyor")
        XCTAssertEqual(DeviceSandboxes.stateText("ready"), "Hazır")
        XCTAssertEqual(DeviceSandboxes.stateText("stopped"), "Durdu")
        XCTAssertEqual(DeviceSandboxes.stateText("creating"), "Oluşturuluyor…")
        XCTAssertEqual(DeviceSandboxes.stateText("resetting"), "Sıfırlanıyor…")
        XCTAssertEqual(DeviceSandboxes.stateText("deleting"), "Siliniyor…")
        XCTAssertEqual(DeviceSandboxes.stateText("error"), "Hata")
        XCTAssertEqual(DeviceSandboxes.stateText("odd"), "odd")
        XCTAssertEqual(DeviceSandboxes.stateText(""), "–")
        XCTAssertEqual(DeviceSandboxes.stateTone("running"), .success)
        XCTAssertEqual(DeviceSandboxes.stateTone("ready"), .info)
        XCTAssertEqual(DeviceSandboxes.stateTone("stopped"), .muted)
        XCTAssertEqual(DeviceSandboxes.stateTone("creating"), .warning)
        XCTAssertEqual(DeviceSandboxes.stateTone("error"), .danger)
        XCTAssertEqual(DeviceSandboxes.imageText("generic-debian"), "Genel (Debian)")
        XCTAssertEqual(DeviceSandboxes.imageText("node-lts"), "Node.js LTS")
        XCTAssertEqual(DeviceSandboxes.imageText("python"), "Python")
        XCTAssertEqual(DeviceSandboxes.imageText("rust"), "Rust")
        XCTAssertEqual(DeviceSandboxes.imageText("custom"), "custom")
        XCTAssertEqual(DeviceSandboxImage.allCases.map(\.rawValue), ["generic-debian", "node-lts", "python", "rust"])
        XCTAssertEqual(DeviceSandboxes.networkText("packages"), "İnternet: yalnızca paket kurulumu")
        XCTAssertEqual(DeviceSandboxes.networkText("none"), "İnternet: kapalı")
        XCTAssertEqual(DeviceSandboxNetwork.off.rawValue, "none")
        XCTAssertEqual(DeviceSandboxes.title(device: "web-1"), "Test ortamları — web-1")
        L.use("en")
        XCTAssertEqual(DeviceSandboxes.stateText("running"), "Running")
        XCTAssertEqual(DeviceSandboxes.imageText("generic-debian"), "General (Debian)")
        XCTAssertEqual(DeviceSandboxes.title(device: "web-1"), "Test environments — web-1")
    }

    func testSizePresetsAndQuota() {
        XCTAssertEqual(DeviceSandboxSize.small.cpus, 1)
        XCTAssertEqual(DeviceSandboxSize.small.memoryMb, 2048)
        XCTAssertEqual(DeviceSandboxSize.small.diskGb, 10)
        XCTAssertEqual(DeviceSandboxSize.medium.cpus, 2)
        XCTAssertEqual(DeviceSandboxSize.medium.memoryMb, 4096)
        XCTAssertEqual(DeviceSandboxSize.medium.diskGb, 20)
        XCTAssertEqual(DeviceSandboxSize.small.title, "Küçük")
        XCTAssertEqual(DeviceSandboxSize.medium.title, "Orta")
        XCTAssertEqual(DeviceSandboxSize.small.detail, "1 CPU · 2 GB · 10 GB disk")
        XCTAssertEqual(DeviceSandboxSize.medium.detail, "2 CPU · 4 GB · 20 GB disk")
        XCTAssertFalse(DeviceSandboxSize.medium.allowed(maxDiskGb: 10))
        XCTAssertTrue(DeviceSandboxSize.small.allowed(maxDiskGb: 10))
        XCTAssertEqual(DeviceSandboxSize.preferred(maxDiskGb: 10), .small)
        XCTAssertEqual(DeviceSandboxSize.preferred(maxDiskGb: 20), .medium)
        let q = DeviceSandboxQuota(count: 3, diskGb: 20, used: 2)
        XCTAssertEqual(DeviceSandboxes.quotaText(q), "2 / 3 test ortamı kullanılıyor")
        XCTAssertEqual(DeviceSandboxes.quotaDiskText(q), "ortam başına en çok 20 GB")
        XCTAssertEqual(q.fraction, 2.0 / 3.0, accuracy: 0.0001)
        XCTAssertFalse(q.full)
        XCTAssertTrue(DeviceSandboxQuota(count: 0, diskGb: 0, used: 0).full, "a plan without sandboxes is full")
        XCTAssertEqual(DeviceSandboxQuota(count: 0, diskGb: 0, used: 0).fraction, 1)
        XCTAssertEqual(DeviceSandboxes.gbText(memoryMb: 1536), "1,5 GB")
        let s = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "ready",
                              limits: DeviceSandboxLimits(cpus: 2, memoryMb: 4096, diskGb: 20, pids: 512))
        XCTAssertEqual(DeviceSandboxes.cpuText(s), "2 CPU")
        XCTAssertEqual(DeviceSandboxes.diskText(s), "— / 20 GB")
    }

    func testRoleGating() {
        let running = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "running")
        let stopped = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "stopped")
        let broken = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "error")
        let creating = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "creating")
        XCTAssertEqual(DeviceSandboxes.actions(for: running, role: "viewer"), [])
        XCTAssertEqual(DeviceSandboxes.actions(for: running, role: "operator"), [.stop])
        XCTAssertEqual(DeviceSandboxes.actions(for: stopped, role: "operator"), [.start])
        XCTAssertEqual(DeviceSandboxes.actions(for: stopped, role: "admin"), [.start, .reset, .delete])
        XCTAssertEqual(DeviceSandboxes.actions(for: running, role: "owner"), [.stop, .reset, .delete])
        XCTAssertEqual(DeviceSandboxes.actions(for: running, role: nil), [.stop, .reset, .delete], "until the role is known the server decides")
        XCTAssertFalse(DeviceSandboxes.canManage(role: "operator"))
        XCTAssertTrue(DeviceSandboxes.canManage(role: "Admin"))
        XCTAssertFalse(DeviceSandboxes.canStartStop(role: "viewer"))
        XCTAssertTrue(DeviceSandboxes.canRun(.start, role: "operator"))
        XCTAssertFalse(DeviceSandboxes.canRun(.delete, role: "operator"))
        XCTAssertTrue(DeviceSandboxes.enabled(.start, for: stopped))
        XCTAssertFalse(DeviceSandboxes.enabled(.start, for: broken), "an environment in error is not started")
        XCTAssertTrue(DeviceSandboxes.enabled(.reset, for: broken))
        XCTAssertFalse(DeviceSandboxes.enabled(.start, for: creating))
        XCTAssertFalse(DeviceSandboxes.enabled(.reset, for: creating))
        XCTAssertTrue(DeviceSandboxes.enabled(.delete, for: creating))
        XCTAssertTrue(creating.isBusy)
        XCTAssertTrue(DeviceSandboxList(enabled: true, sandboxes: [creating]).busy)
    }

    func testWhereItIsOffered() throws {
        XCTAssertTrue(DeviceSandboxes.offered(platform: "linux"))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "Linux-x86_64"))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "windows"))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "macos"))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "darwin"))
        XCTAssertFalse(DeviceSandboxes.offered(platform: "android"))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "android", capabilities: ["sandbox"]))
        XCTAssertFalse(DeviceSandboxes.offered(platform: nil))
        XCTAssertTrue(DeviceSandboxes.offered(platform: "macos", capabilities: ["process", "sandbox"]))
        let json = Data(#"{"id":"d1","name":"Mac","platform":"macos","online":true,"capabilities":["sandbox"]}"#.utf8)
        let device = try GatewayDates.decoder().decode(Device.self, from: json)
        XCTAssertEqual(device.capabilities, ["sandbox"])
        XCTAssertTrue(DeviceSandboxes.offered(device))
        let old = try GatewayDates.decoder().decode(Device.self, from: Data(#"{"id":"d2","platform":"android","capabilities":"x"}"#.utf8))
        XCTAssertEqual(old.capabilities, [], "an odd value is no capability, not a failure")
        XCTAssertFalse(DeviceSandboxes.offered(old))
        XCTAssertTrue(DeviceSandboxes.offered(nil, platform: "linux"))
    }

    func testConfirmationsUseTheWebTexts() {
        let ask = DeviceSandbox(id: sandboxId, name: "api", image: "rust", state: "running", autonomy: "ask")
        let free = DeviceSandbox(id: sandboxId, name: "api", image: "rust", state: "running", autonomy: "inside_sandbox")
        let on = DeviceSandboxRequest(sandbox: ask, action: nil)
        XCTAssertTrue(on.isAutonomy)
        XCTAssertEqual(on.nextAutonomy, "inside_sandbox")
        XCTAssertEqual(on.title, "Yapay zekâ bu ortamda onaysız komut çalıştırabilsin mi?")
        XCTAssertEqual(on.confirmButton, "İzin ver")
        XCTAssertEqual(on.doneText, "Yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırabilir.")
        XCTAssertTrue(on.text(device: "web-1").hasPrefix("api · web-1\nKomutlar yalnızca bu ortamın içinde çalışır"))
        let off = DeviceSandboxRequest(sandbox: free, action: nil)
        XCTAssertEqual(off.nextAutonomy, "ask")
        XCTAssertEqual(off.title, "Her komut için onay sorulsun mu?")
        XCTAssertEqual(off.confirmButton, "Onay sorulsun")
        XCTAssertEqual(off.doneText, "Artık her komut için onay sorulacak.")
        let delete = DeviceSandboxRequest(sandbox: ask, action: .delete)
        XCTAssertTrue(delete.destructive)
        XCTAssertEqual(delete.title, "Test ortamı silinsin mi?")
        XCTAssertEqual(delete.body, "Ortam ve içindeki bütün dosyalar silinir. Bu geri alınamaz.")
        XCTAssertEqual(delete.confirmButton, "Sil")
        XCTAssertEqual(delete.doneText, "Test ortamı silindi.")
        XCTAssertNotEqual(delete.id, off.id)
        let reset = DeviceSandboxRequest(sandbox: ask, action: .reset)
        XCTAssertTrue(reset.destructive)
        XCTAssertEqual(reset.doneText, "Test ortamı ilk haline döndürüldü.")
        let stop = DeviceSandboxRequest(sandbox: ask, action: .stop)
        XCTAssertFalse(stop.destructive)
        XCTAssertEqual(stop.body, "Ortamda çalışan her şey durur; dosyalar kalır.")
        XCTAssertEqual(DeviceSandboxes.autonomyTitle(ask), "Her komut için onay sorulur")
        XCTAssertEqual(DeviceSandboxes.autonomyText(ask, canChange: false),
                       "Açarsanız yapay zekâ bu ortamın içinde onay beklemeden komut çalıştırır. Bunu yalnızca yöneticiler değiştirebilir.")
    }

    func testCreatorTexts() {
        XCTAssertEqual(DeviceSandboxes.creatorText("oauth:cursor"), "Yapay zekâ (Cursor)")
        XCTAssertEqual(DeviceSandboxes.creatorText("oauth:"), "Yapay zekâ")
        XCTAssertEqual(DeviceSandboxes.creatorText("token:abc"), "Yapay zekâ (API anahtarı)")
        XCTAssertEqual(DeviceSandboxes.creatorText("user:42"), "Bir ekip üyesi")
        let now = Date(timeIntervalSince1970: 1_800_000_000 + 3 * 86_400)
        let s = DeviceSandbox(id: sandboxId, name: "x", image: "rust", state: "ready",
                              createdAt: Date(timeIntervalSince1970: 1_800_000_000), createdBy: "user:42")
        XCTAssertEqual(DeviceSandboxes.originText(s, now: now), "Oluşturan: Bir ekip üyesi · 3 gün önce")
        XCTAssertNil(DeviceSandboxes.originText(DeviceSandbox(id: "y", name: "y", image: "rust", state: "ready")))
    }

    // MARK: the one-click install

    private let taskId = "7C9E6679-7425-40DE-944B-E07FC1F90AE7"

    func testInstallIsOfferedOnWindowsAndMacToAdminsWhileOff() {
        let off = DeviceSandboxList(enabled: false)
        let on = DeviceSandboxList(enabled: true)
        XCTAssertTrue(DeviceSandboxes.canInstall(platform: "windows"))
        XCTAssertTrue(DeviceSandboxes.canInstall(platform: "macos"))
        XCTAssertTrue(DeviceSandboxes.canInstall(platform: "darwin"))
        XCTAssertFalse(DeviceSandboxes.canInstall(platform: "linux"))
        XCTAssertFalse(DeviceSandboxes.canInstall(platform: nil))
        XCTAssertTrue(DeviceSandboxes.showsInstall(off, platform: "windows", role: "admin", online: true))
        XCTAssertTrue(DeviceSandboxes.showsInstall(off, platform: "macos", role: "owner", online: nil))
        XCTAssertTrue(DeviceSandboxes.showsInstall(off, platform: "macos", role: nil, online: true), "an unknown role is let through")
        XCTAssertFalse(DeviceSandboxes.showsInstall(off, platform: "windows", role: "admin", online: false))
        XCTAssertFalse(DeviceSandboxes.showsInstall(off, platform: "windows", role: "operator", online: true))
        XCTAssertFalse(DeviceSandboxes.showsInstall(off, platform: "linux", role: "admin", online: true))
        XCTAssertFalse(DeviceSandboxes.showsInstall(on, platform: "windows", role: "admin", online: true))
    }

    func testInstallPathsAndReplies() throws {
        XCTAssertEqual(DeviceSandboxes.installPath(deviceId: deviceId), base + "/install")
        XCTAssertEqual(DeviceSandboxes.installStatusPath(deviceId: deviceId, taskId: taskId),
                       base + "/install/7c9e6679-7425-40de-944b-e07fc1f90ae7")
        XCTAssertNil(DeviceSandboxes.installPath(deviceId: "x"))
        XCTAssertNil(DeviceSandboxes.installStatusPath(deviceId: deviceId, taskId: "../x"))

        let start = try DeviceSandboxes.parseInstallStart(Data(#"{"taskId":"abc","startedAt":"2026-12-27T10:00:00.000Z"}"#.utf8))
        XCTAssertEqual(start.taskId, "abc")
        XCTAssertEqual(start.startedAt, GatewayDates.parse("2026-12-27T10:00:00.000Z"))
        XCTAssertThrowsError(try DeviceSandboxes.parseInstallStart(Data(#"{"startedAt":"x"}"#.utf8)))

        let running = try DeviceSandboxes.parseInstallStatus(Data(#"{"state":"running","output":"  a\nb","enabled":false}"#.utf8))
        XCTAssertTrue(running.running)
        XCTAssertNil(running.exitCode)
        XCTAssertEqual(running.output, "  a\nb", "the output is kept as sent")
        let failed = try DeviceSandboxes.parseInstallStatus(Data(#"{"state":"FAILED","exitCode":3,"output":"x","error":" boom ","enabled":false}"#.utf8))
        XCTAssertTrue(failed.failed)
        XCTAssertEqual(failed.exitCode, 3)
        XCTAssertEqual(failed.error, "boom")
        let done = try DeviceSandboxes.parseInstallStatus(Data(#"{"state":"succeeded","exitCode":0,"output":"","enabled":true}"#.utf8))
        XCTAssertTrue(done.succeeded)
        XCTAssertTrue(done.enabled)
        XCTAssertEqual(try DeviceSandboxes.parseInstallStatus(Data(#"{"state":"running"}"#.utf8)).output, "")
        XCTAssertTrue(try DeviceSandboxes.parseInstallStatus(Data(#"{"state":"queued"}"#.utf8)).running)
        XCTAssertThrowsError(try DeviceSandboxes.parseInstallStatus(Data(#"{"output":"x"}"#.utf8)))
    }

    func testInstallTextsTailAndWsl() {
        XCTAssertEqual(DeviceSandboxes.installRunningText(elapsed: 59), "Kuruluyor… 0 dk")
        XCTAssertEqual(DeviceSandboxes.installRunningText(elapsed: 200), "Kuruluyor… 3 dk")
        XCTAssertEqual(DeviceSandboxes.installRunningText(elapsed: -120), "Kuruluyor… 0 dk")
        XCTAssertTrue(DeviceSandboxes.installConfirmText(platform: "windows").contains("WSL2"))
        XCTAssertTrue(DeviceSandboxes.installConfirmText(platform: "macos").contains("Lima"))

        let lines = (1...20).map { "line \($0)" }.joined(separator: "\r\n") + "\r\n\r\n"
        let tail = DeviceSandboxes.outputTail(lines)
        XCTAssertEqual(tail.components(separatedBy: "\n").count, 15)
        XCTAssertTrue(tail.hasPrefix("line 6\n"))
        XCTAssertTrue(tail.hasSuffix("line 20"))
        XCTAssertEqual(DeviceSandboxes.outputTail("only\n"), "only")
        XCTAssertEqual(DeviceSandboxes.outputTail("\n\n"), "")
        XCTAssertEqual(DeviceSandboxes.outputTail(nil), "")
        XCTAssertEqual(DeviceSandboxes.outputTail("a\rb\rc", lines: 2), "b\nc")

        XCTAssertTrue(DeviceSandboxes.isWslMissing(output: "ERROR wsl_missing: WSL is not installed"))
        XCTAssertTrue(DeviceSandboxes.isWslMissing(output: "", error: "wsl_missing"))
        XCTAssertFalse(DeviceSandboxes.isWslMissing(output: "wsl ok"))

        XCTAssertTrue(DeviceSandboxes.isTaskLost(GatewayError(.http, 422, "task not found", "x")))
        XCTAssertTrue(DeviceSandboxes.isTaskLost(GatewayError(.http, 422, "", "x", serverMessage: "Task not found")))
        XCTAssertFalse(DeviceSandboxes.isTaskLost(GatewayError(.http, 422, "podman failed", "x")))
        XCTAssertFalse(DeviceSandboxes.isTaskLost(GatewayError(.http, 409, "task not found", "x")))
        XCTAssertTrue(DeviceSandboxes.installReadIsFinal(GatewayError(.http, 403, "forbidden", "x")))
        XCTAssertFalse(DeviceSandboxes.installReadIsFinal(GatewayError(.http, 409, "device_offline", "x")))
        XCTAssertFalse(DeviceSandboxes.installReadIsFinal(GatewayError(.http, 502, "", "x")))
        XCTAssertFalse(DeviceSandboxes.installReadIsFinal(GatewayError(.network, 0, "timeout", "x")))

        XCTAssertEqual(DeviceSandboxes.error(GatewayError(.http, 409, "already_enabled", "x")), "Test ortamları bu cihazda zaten açık.")
        XCTAssertEqual(DeviceSandboxes.error(GatewayError(.http, 409, "install_not_supported", "x")),
                       "Bu cihazda tek tıkla kurulum yapılamıyor; komutu cihazda kendiniz çalıştırın.")
    }

    func testInstallTaskFollowsItsStatus() {
        let started = Date(timeIntervalSince1970: 1_800_000_000)
        var task = DeviceSandboxInstallTask(taskId: taskId, startedAt: started)
        XCTAssertEqual(task.phase, .running)
        XCTAssertEqual(task.runningText(now: started.addingTimeInterval(12.5 * 60)), "Kuruluyor… 12 dk")
        task.update(DeviceSandboxInstallStatus(state: "running", output: "x"))
        XCTAssertEqual(task.phase, .running)
        task.update(DeviceSandboxInstallStatus(state: "succeeded", exitCode: 0, output: "ok", enabled: true))
        XCTAssertEqual(task.phase, .succeeded)

        var failed = DeviceSandboxInstallTask(taskId: taskId, startedAt: started)
        failed.update(DeviceSandboxInstallStatus(state: "failed", exitCode: 1, output: "a\nwsl_missing\n", error: "exit 1"))
        XCTAssertEqual(failed.phase, .failed)
        XCTAssertEqual(failed.headline, "Kurulum tamamlanamadı.")
        XCTAssertEqual(failed.tail, "a\nwsl_missing")
        XCTAssertEqual(failed.error, "exit 1")
        XCTAssertTrue(failed.wslMissing)

        var lost = DeviceSandboxInstallTask(taskId: taskId, startedAt: started)
        lost.update(DeviceSandboxInstallStatus(state: "running", output: "wsl_missing"))
        lost.fail(DeviceSandboxes.installTaskLostText)
        XCTAssertEqual(lost.phase, .failed)
        XCTAssertEqual(lost.headline, "Kurulum görevi bulunamadı (ajan yeniden başlamış olabilir). Tekrar deneyin.")
        XCTAssertEqual(lost.tail, "")
        XCTAssertNil(lost.error)
        XCTAssertFalse(lost.wslMissing)
    }

    func testInstallOverTheGateway() async throws {
        let fake = FakeTransport { r in
            r.httpMethod == "POST"
                ? (202, #"{"taskId":"7c9e6679-7425-40de-944b-e07fc1f90ae7","startedAt":"2026-12-27T10:00:00Z"}"#)
                : (200, #"{"state":"failed","exitCode":2,"output":"wsl_missing","error":"WSL missing","enabled":false}"#)
        }
        let client = GatewayClient(baseURL: "https://wecommander.app", transport: fake)
        let start = try await client.startSandboxInstall(token: "tok", deviceId: deviceId)
        XCTAssertEqual(start.taskId, "7c9e6679-7425-40de-944b-e07fc1f90ae7")
        let status = try await client.sandboxInstallStatus(token: "tok", deviceId: deviceId, taskId: start.taskId)
        XCTAssertTrue(status.failed)
        XCTAssertTrue(DeviceSandboxes.isWslMissing(output: status.output, error: status.error))
        XCTAssertEqual(fake.calls[0].method, "POST")
        XCTAssertEqual(fake.calls[0].path, base + "/install")
        XCTAssertEqual(fake.calls[0].body?.count, 0)
        XCTAssertEqual(fake.calls[1].method, "GET")
        XCTAssertEqual(fake.calls[1].path, base + "/install/7c9e6679-7425-40de-944b-e07fc1f90ae7")

        let refusing = FakeTransport { r in
            r.httpMethod == "POST" ? (409, #"{"error":"already_enabled"}"#) : (422, #"{"error":"task not found"}"#)
        }
        let c2 = GatewayClient(baseURL: "https://wecommander.app", transport: refusing)
        do {
            _ = try await c2.startSandboxInstall(token: "tok", deviceId: deviceId)
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual((error as? GatewayError)?.code, "already_enabled")
        }
        do {
            _ = try await c2.sandboxInstallStatus(token: "tok", deviceId: deviceId, taskId: taskId)
            XCTFail("expected a refusal")
        } catch {
            XCTAssertTrue(DeviceSandboxes.isTaskLost(error))
        }
    }
}
