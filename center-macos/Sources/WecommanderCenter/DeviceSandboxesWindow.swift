import AppKit
import CenterCore
import SwiftUI

// "Test ortamları — <device>": the isolated Linux environments of an agent device
// where AI builds and tries code without touching the computer, opened from its
// İzleme card (and the agent device's menu in Servers) next to Konteynerler. The
// same screen as the web panel's device page: a card per sandbox with Başlat /
// Durdur (operator), Sıfırla / Sil and the autonomy switch (admin), each asked
// first; "Yeni test ortamı" (admin) opens the form. A device without the sandbox
// helper shows the one command its owner runs to turn it on; a Windows or macOS device
// also offers "Bu cihazda kur" (admin, online, asked first), whose task is followed every
// 10 s and remembered per device while the app runs, so a reopened window goes on waiting.
// Logic and texts: DeviceSandboxes in CenterCore. The look of DeviceContainersWindow.

@MainActor
enum DeviceSandboxesWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceSandboxesModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String, platform: String? = nil) -> NSWindow {
        let key = deviceId.lowercased()
        if let window = windows[key] {
            models[key]?.start()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceSandboxesModel(app: app, deviceId: deviceId, deviceName: name, platform: platform)
        let hosting = NSHostingController(rootView: DeviceSandboxesView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceSandboxes.title(device: name)
        w.setContentSize(NSSize(width: 860, height: 640))
        w.contentMinSize = NSSize(width: 600, height: 420)
        WindowChrome.apply(w, hosting: hosting, id: "sandboxes")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceSandboxes")
        let d = ServerWindowDelegate {
            DeviceSandboxesWindows.models[key]?.stop()
            DeviceSandboxesWindows.windows[key] = nil
            DeviceSandboxesWindows.models[key] = nil
            DeviceSandboxesWindows.delegates[key] = nil
        }
        w.delegate = d
        m.isOnScreen = { [weak w] in w.map { $0.isVisible && $0.occlusionState.contains(.visible) } ?? false }
        windows[key] = w
        models[key] = m
        delegates[key] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        m.start()
        return w
    }
}

@MainActor
final class DeviceSandboxesModel: ObservableObject {
    let deviceId: String
    let deviceName: String
    /// The platform the window was opened with; the device list's when not given.
    private let openedPlatform: String?

    @Published private(set) var list: DeviceSandboxList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var confirming: DeviceSandboxRequest?
    /// The sandbox an action runs on; every action waits until the answer.
    @Published private(set) var actingId: String?
    @Published var message: ScheduledTasksModel.Message?
    /// The "Yeni test ortamı" form is open.
    @Published var creating = false

    /// The one-click install followed on this device (kept per device while the app runs).
    @Published private(set) var install: DeviceSandboxInstallTask?
    /// POST …/sandboxes/install is on its way.
    @Published private(set) var installing = false
    /// "Test ortamları bu cihaza kurulsun mu?" is open.
    @Published var confirmingInstall = false

    /// Whether the window is on screen (not closed, minimised or covered); set by the window.
    var isOnScreen: () -> Bool = { true }

    private(set) weak var app: AppModel?
    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast
    private var lastInstallPoll = Date.distantPast

    /// The install task started on each device; a closed and reopened window goes on following it.
    private static var installs: [String: DeviceSandboxInstallTask] = [:]

    init(app: AppModel, deviceId: String, deviceName: String, platform: String? = nil) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.openedPlatform = platform
        install = Self.installs[deviceId.lowercased()]
    }

    private func setInstall(_ task: DeviceSandboxInstallTask?) {
        install = task
        Self.installs[deviceId.lowercased()] = task
    }

    /// The device list's word on whether the device is online; nil when it is not in the list.
    var online: Bool? {
        app?.devices.first { $0.id.caseInsensitiveCompare(deviceId) == .orderedSame }?.online
    }

    /// "Bu cihazda kur" is offered (Windows or macOS, not enabled, admin, not known offline).
    var offersInstall: Bool {
        guard let list else { return false }
        return DeviceSandboxes.showsInstall(list, platform: platform, role: role, online: online)
    }

    /// The device's platform ("linux", "windows", "macos"), for the command that turns sandboxes on.
    var platform: String? {
        openedPlatform ?? app?.devices.first { $0.id.caseInsensitiveCompare(deviceId) == .orderedSame }?.platform
    }

    var role: String? { app?.me?.role }
    /// New, reset, delete and the autonomy switch; until the role is known they show and the server decides.
    var canManage: Bool { DeviceSandboxes.canManage(role: role) }
    var sandboxes: [DeviceSandbox] { list?.sandboxes ?? [] }

    /// Reads now, then every 30 seconds while the window is on screen (5 while one is busy).
    func start() {
        guard loop == nil else { return }
        lastLoad = .distantPast
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard await self?.tick() != nil else { return }
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private func tick() async {
        guard isOnScreen() else { return }
        if install?.phase == .running, Date().timeIntervalSince(lastInstallPoll) >= DeviceSandboxes.installPollEvery {
            await pollInstall()
        }
        // While an install is followed the list is read every 10 s too: it says enabled once the agent is back.
        let every = install != nil && list?.enabled == false ? DeviceSandboxes.installPollEvery
            : list?.busy == true ? DeviceSandboxes.busyRefreshEvery : DeviceSandboxes.refreshEvery
        if actingId == nil, Date().timeIntervalSince(lastLoad) >= every {
            await load()
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    func refresh() { Task { await load() } }

    func load() async {
        if loading { return }
        guard let app, let token = app.token else {
            loadError = L.t("Önce oturum aç.")
            list = nil
            return
        }
        loading = true
        lastLoad = Date()
        defer { loading = false }
        do {
            let read = try await app.gateway.sandboxes(token: token, deviceId: deviceId)
            // Sandboxes are on: the install is over and the list takes over.
            if read.enabled, install != nil { setInstall(nil) }
            list = read
            loadError = nil
        } catch {
            loadError = DeviceSandboxes.error(error)
            // A refusal (offline, removed) makes the old list untrue; a network blip keeps it, and so does
            // an install being followed (the agent may be away for a moment while it finishes).
            if let g = error as? GatewayError, g.kind == .network {
            } else if install != nil, list?.enabled == false {
            } else {
                list = nil
            }
        }
    }

    /// Reads how the install task is going (while it runs); a lost or refused task ends the wait as failed.
    private func pollInstall() async {
        guard var task = install, task.phase == .running, let app, let token = app.token else { return }
        lastInstallPoll = Date()
        do {
            let status = try await app.gateway.sandboxInstallStatus(token: token, deviceId: deviceId, taskId: task.taskId)
            task.update(status)
        } catch {
            if DeviceSandboxes.isTaskLost(error) {
                task.fail(DeviceSandboxes.installTaskLostText)
            } else if DeviceSandboxes.installReadIsFinal(error) {
                task.fail(DeviceSandboxes.installFailedText, error: DeviceSandboxes.error(error))
            } else {
                return  // network trouble, offline for a moment, a server error: the next round tries again
            }
        }
        // "Tekrar dene" may have started another task meanwhile.
        guard install?.taskId == task.taskId else { return }
        setInstall(task)
    }

    /// "Bu cihazda kur" / "Tekrar dene": asks first.
    func askInstall() {
        guard !installing, actingId == nil, offersInstall else { return }
        confirmingInstall = true
    }

    /// Starts the install task on the device (the confirmation was the approval) and follows it.
    func runInstall() {
        guard !installing, let app, let token = app.token else { return }
        installing = true
        let gateway = app.gateway
        let deviceId = self.deviceId
        Task {
            do {
                let start = try await gateway.startSandboxInstall(token: token, deviceId: deviceId)
                setInstall(DeviceSandboxInstallTask(taskId: start.taskId, startedAt: Date()))
                lastInstallPoll = .distantPast
            } catch {
                message = .init(text: DeviceSandboxes.error(error), kind: .error)
            }
            installing = false
            await load()
        }
    }

    func ask(_ s: DeviceSandbox, _ action: DeviceSandboxAction) {
        guard actingId == nil, DeviceSandboxes.canRun(action, role: role), DeviceSandboxes.enabled(action, for: s) else { return }
        confirming = DeviceSandboxRequest(sandbox: s, action: action)
    }

    func askAutonomy(_ s: DeviceSandbox) {
        guard actingId == nil, canManage else { return }
        confirming = DeviceSandboxRequest(sandbox: s, action: nil)
    }

    func run(_ request: DeviceSandboxRequest) {
        guard actingId == nil, let app, let token = app.token else { return }
        let s = request.sandbox
        actingId = s.id
        let gateway = app.gateway
        let deviceId = self.deviceId
        Task {
            do {
                if let action = request.action {
                    try await gateway.sandboxAction(token: token, deviceId: deviceId, sandboxId: s.id, action: action)
                } else {
                    try await gateway.setSandboxAutonomy(token: token, sandboxId: s.id, autonomy: request.nextAutonomy)
                }
                show(.init(text: request.doneText, kind: .success))
            } catch {
                message = .init(text: s.name + ": " + DeviceSandboxes.error(error), kind: .error)
            }
            actingId = nil
            await load()
        }
    }

    /// After the form created one.
    func created() {
        creating = false
        show(.init(text: DeviceSandboxes.createdText, kind: .success))
        refresh()
    }

    private func show(_ m: ScheduledTasksModel.Message) {
        message = m
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            if self?.message == m { self?.message = nil }
        }
    }
}

// MARK: - view

struct DeviceSandboxesView: View {
    @ObservedObject var model: DeviceSandboxesModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let m = model.message {
                ServerNotice(title: nil, text: m.text, kind: m.kind, onClose: { model.message = nil })
            }
            if let error = model.loadError {
                ServerNotice(title: L.t("İşlem yapılamadı."), text: error, kind: .error,
                             actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            content
        }
        .padding(12)
        .frame(minWidth: 600, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
        .navigationTitle(DeviceSandboxes.title(device: model.deviceName))
        .confirmationDialog(model.confirming?.title ?? "",
                            isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirming) { r in
            Button(r.confirmButton, role: !r.destructive ? ButtonRole?.none : ButtonRole.destructive) { model.run(r) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { r in
            Text(r.text(device: model.deviceName))
        }
        .sheet(isPresented: $model.creating) {
            if let app = model.app {
                DeviceSandboxCreateView(
                    model: DeviceSandboxCreateModel(app: app, deviceId: model.deviceId, deviceName: model.deviceName,
                                                    maxDiskGb: model.list?.limits?.diskGb ?? 20),
                    close: { model.creating = false },
                    created: { model.created() })
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Test ortamları")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.deviceName).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
                if model.list?.enabled == true && model.canManage {
                    Button { model.creating = true } label: { Label(L.t("Yeni test ortamı"), icon: .add) }
                        .disabled(model.list?.full == true)
                }
            }
            HStack(spacing: 8) {
                Text(DeviceSandboxes.subtitle).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let observed = DeviceContainers.observedText(model.list?.observedAt) {
                    Text(observed).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let list = model.list {
            if !list.enabled {
                notEnabled
            } else {
                if let q = list.limits { quota(q) }
                if list.sandboxes.isEmpty {
                    emptyState
                } else {
                    ScrollView {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 340), spacing: 10, alignment: .top)],
                                  alignment: .leading, spacing: 10) {
                            ForEach(list.sandboxes) { s in
                                DeviceSandboxCard(model: model, sandbox: s)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
                HStack(spacing: 6) {
                    WCIcon(.shieldLock, size: 13).foregroundStyle(.secondary)
                    Text(DeviceSandboxes.isolationText).font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        } else if model.loadError == nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(L.t("Test ortamları okunuyor…")).foregroundStyle(.secondary)
            }
            .padding()
            Spacer()
        } else {
            Spacer()
        }
    }

    private func quota(_ q: DeviceSandboxQuota) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(DeviceSandboxes.quotaText(q)).font(.callout.weight(.semibold).monospacedDigit())
                Text("·").foregroundStyle(.secondary)
                Text(DeviceSandboxes.quotaDiskText(q)).font(.callout).foregroundStyle(.secondary)
                Spacer(minLength: 0)
            }
            ProgressView(value: q.fraction)
            if q.full {
                Text(DeviceSandboxes.fullText).font(.caption).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(10)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
    }

    private var emptyState: some View {
        VStack(spacing: 6) {
            Spacer()
            Text(DeviceSandboxes.emptyText).font(.headline)
            if model.canManage {
                Text(DeviceSandboxes.emptyAdminText).foregroundStyle(.secondary).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 440)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }

    private var notEnabled: some View {
        let offer = model.offersInstall
        let showsInstall = offer || model.install != nil || model.installing
        return VStack(spacing: 10) {
            Spacer()
            Text(DeviceSandboxes.notEnabledTitle).font(.headline).multilineTextAlignment(.center)
            Text(showsInstall ? DeviceSandboxes.notEnabledInstallText : DeviceSandboxes.notEnabledText)
                .foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 520)
            if showsInstall {
                installPart(offer: offer)
                    .padding(.vertical, 4)
                Text(DeviceSandboxes.installManualText).font(.callout).foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 520)
                    .padding(.top, 6)
            }
            HStack(spacing: 8) {
                Text(DeviceSandboxes.enableCommand(platform: model.platform))
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                Button(L.t("Kopyala")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(DeviceSandboxes.enableCommand(platform: model.platform), forType: .string)
                }
            }
            .frame(maxWidth: 620)
            Text(DeviceSandboxes.enableNote(platform: model.platform)).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 520)
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .alert(DeviceSandboxes.installConfirmTitle, isPresented: $model.confirmingInstall) {
            Button(DeviceSandboxes.installConfirmButton) { model.runInstall() }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(DeviceSandboxes.installConfirmText(platform: model.platform))
        }
    }

    /// The button, or the running / done / failed state of the device's install task.
    @ViewBuilder
    private func installPart(offer: Bool) -> some View {
        if model.installing {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(DeviceSandboxes.installRunningText(elapsed: 0))
            }
        } else if let task = model.install {
            switch task.phase {
            case .running:
                TimelineView(.periodic(from: .now, by: 10)) { context in
                    VStack(spacing: 6) {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(task.runningText(now: context.date))
                        }
                        ProgressView().progressViewStyle(.linear).frame(maxWidth: 320)
                    }
                }
            case .succeeded:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(DeviceSandboxes.installSucceededText).foregroundStyle(.green)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: 520)
            case .failed:
                VStack(alignment: .leading, spacing: 8) {
                    Text(task.headline).font(.callout.weight(.semibold)).foregroundStyle(.red)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if !task.tail.isEmpty {
                        ScrollView {
                            Text(task.tail)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(8)
                        }
                        .frame(maxHeight: 180)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                    }
                    if let error = task.error, error != task.headline {
                        Text(error).font(.caption).foregroundStyle(.red).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if task.wslMissing {
                        Text(DeviceSandboxes.wslMissingText).font(.callout).foregroundStyle(.orange).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if offer {
                        Button(DeviceSandboxes.installRetryText) { model.askInstall() }
                            .buttonStyle(.borderedProminent)
                            .disabled(model.actingId != nil)
                    }
                }
                .frame(maxWidth: 620, alignment: .leading)
            }
        } else if offer {
            Button(DeviceSandboxes.installButtonText) { model.askInstall() }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .disabled(model.actingId != nil)
        }
    }
}

/// One sandbox: name and state, template, internet and creator, the limits, the
/// autonomy switch and the buttons the role allows.
private struct DeviceSandboxCard: View {
    @ObservedObject var model: DeviceSandboxesModel
    let sandbox: DeviceSandbox

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(sandbox.name).font(.headline).lineLimit(2).truncationMode(.middle).textSelection(.enabled)
                Spacer(minLength: 8)
                if model.actingId == sandbox.id { ProgressView().controlSize(.small) }
                DeviceSandboxBadge(text: DeviceSandboxes.stateText(sandbox.state), tone: DeviceSandboxes.stateTone(sandbox.state))
            }
            HStack(spacing: 6) {
                chip(DeviceSandboxes.imageText(sandbox.image))
                chip(DeviceSandboxes.networkText(sandbox.network))
            }
            if let origin = DeviceSandboxes.originText(sandbox) {
                Text(origin).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail).help(origin)
            }
            HStack(alignment: .top, spacing: 12) {
                figure(DeviceSandboxes.cpuText(sandbox), L.t("işlemci sınırı"))
                figure(DeviceSandboxes.gbText(memoryMb: sandbox.limits.memoryMb), L.t("bellek sınırı"))
                figure(DeviceSandboxes.diskText(sandbox), L.t("disk"))
            }
            if sandbox.state == "error", let detail = sandbox.stateDetail {
                Text(detail).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.red.opacity(0.1), in: RoundedRectangle(cornerRadius: 6))
            }
            autonomy
            HStack(spacing: 6) {
                ForEach(DeviceSandboxes.actions(for: sandbox, role: model.role), id: \.self) { a in
                    Button(a.title) { model.ask(sandbox, a) }
                        .controlSize(.small)
                        .disabled(model.actingId != nil || !DeviceSandboxes.enabled(a, for: sandbox))
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
    }

    /// The switch asks first; only admins can change it.
    private var autonomy: some View {
        let canChange = model.canManage
        return HStack(alignment: .top, spacing: 10) {
            Toggle("", isOn: Binding(get: { sandbox.autonomous }, set: { _ in model.askAutonomy(sandbox) }))
                .toggleStyle(.switch)
                .labelsHidden()
                .controlSize(.small)
                .disabled(!canChange || model.actingId != nil)
            VStack(alignment: .leading, spacing: 2) {
                Text(DeviceSandboxes.autonomyTitle(sandbox)).font(.callout.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                Text(DeviceSandboxes.autonomyText(sandbox, canChange: canChange)).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(8)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
    }

    private func chip(_ text: String) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
            .lineLimit(1)
    }

    private func figure(_ value: String, _ label: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(value).font(.callout.weight(.semibold).monospacedDigit()).lineLimit(1)
            Text(label).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A small coloured capsule: a sandbox's state.
private struct DeviceSandboxBadge: View {
    let text: String
    let tone: DeviceSandboxTone

    private var color: Color {
        switch tone {
        case .success: return .green
        case .info: return .accentColor
        case .muted: return .gray
        case .warning: return .orange
        case .danger: return .red
        }
    }

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(color.opacity(0.15), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

// MARK: - new sandbox

@MainActor
final class DeviceSandboxCreateModel: ObservableObject {
    let deviceId: String
    let deviceName: String
    let maxDiskGb: Int

    @Published var draft: DeviceSandboxDraft
    /// The usable disks; nil while they are read.
    @Published private(set) var storage: [DeviceSandboxStorage]?
    @Published private(set) var busy = false
    @Published private(set) var error: String?

    private weak var app: AppModel?

    init(app: AppModel, deviceId: String, deviceName: String, maxDiskGb: Int) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.maxDiskGb = maxDiskGb
        draft = DeviceSandboxDraft(size: DeviceSandboxSize.preferred(maxDiskGb: maxDiskGb))
    }

    func loadStorage() async {
        guard storage == nil, let app, let token = app.token else { return }
        do {
            let all = try await app.gateway.sandboxStorage(token: token, deviceId: deviceId)
            let usable = DeviceSandboxes.usable(all)
            storage = usable
            if draft.storageRoot.isEmpty || !usable.contains(where: { $0.mountPoint == draft.storageRoot }) {
                draft.storageRoot = usable.first?.mountPoint ?? ""
            }
        } catch {
            storage = []
            self.error = DeviceSandboxes.error(error)
        }
    }

    func submit(done: @escaping () -> Void) {
        guard !busy, draft.canSubmit, let app, let token = app.token else { return }
        busy = true
        error = nil
        let gateway = app.gateway
        let deviceId = self.deviceId
        let draft = self.draft
        Task {
            do {
                try await gateway.createSandbox(token: token, deviceId: deviceId, draft: draft)
                busy = false
                done()
            } catch {
                busy = false
                self.error = DeviceSandboxes.error(error)
            }
        }
    }
}

struct DeviceSandboxCreateView: View {
    @StateObject private var model: DeviceSandboxCreateModel
    let close: () -> Void
    let created: () -> Void

    init(model: DeviceSandboxCreateModel, close: @escaping () -> Void, created: @escaping () -> Void) {
        _model = StateObject(wrappedValue: model)
        self.close = close
        self.created = created
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 2) {
                Text(L.t("Yeni test ortamı")).font(.title2.weight(.semibold))
                Text(DeviceSandboxes.createSubtitle(device: model.deviceName)).font(.callout).foregroundStyle(.secondary)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    section(L.t("Ad")) {
                        TextField(L.t("Ad"), text: $model.draft.name)
                            .textFieldStyle(.roundedBorder)
                    }
                    section(L.t("Şablon")) {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                            ForEach(DeviceSandboxImage.allCases) { i in
                                tile(selected: model.draft.image == i, title: i.title, hint: i.hint) { model.draft.image = i }
                            }
                        }
                    }
                    section(L.t("Boyut")) {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                            ForEach(DeviceSandboxSize.allCases) { z in
                                tile(selected: model.draft.size == z, title: z.title, hint: z.detail) { model.draft.size = z }
                                    .disabled(!z.allowed(maxDiskGb: model.maxDiskGb))
                                    .opacity(z.allowed(maxDiskGb: model.maxDiskGb) ? 1 : 0.5)
                            }
                        }
                    }
                    section(L.t("İnternet")) {
                        VStack(spacing: 8) {
                            ForEach(DeviceSandboxNetwork.allCases) { n in
                                tile(selected: model.draft.network == n, title: n.title, hint: n.hint) { model.draft.network = n }
                            }
                        }
                    }
                    section(L.t("Depolama")) {
                        if let storage = model.storage {
                            if storage.isEmpty {
                                Text(DeviceSandboxes.noStorageText).font(.callout).foregroundStyle(.orange)
                                    .fixedSize(horizontal: false, vertical: true)
                            } else {
                                Picker(L.t("Depolama"), selection: $model.draft.storageRoot) {
                                    ForEach(storage) { c in Text(DeviceSandboxes.storageText(c)).tag(c.mountPoint) }
                                }
                                .labelsHidden()
                                .frame(maxWidth: 360, alignment: .leading)
                            }
                        } else {
                            ProgressView().controlSize(.small)
                        }
                    }
                    HStack(alignment: .top, spacing: 6) {
                        WCIcon(.shieldLock, size: 13).foregroundStyle(.secondary)
                        Text(DeviceSandboxes.createIsolationText).font(.caption).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let error = model.error {
                        ServerNotice(title: nil, text: error, kind: .error)
                    }
                }
                .padding(.trailing, 4)
            }
            HStack {
                Spacer()
                if model.busy {
                    ProgressView().controlSize(.small)
                    Text(L.t("Oluşturuluyor…")).foregroundStyle(.secondary)
                }
                Button(L.t("Vazgeç")) { close() }
                    .keyboardShortcut(.cancelAction)
                    .disabled(model.busy)
                Button(L.t("Oluştur")) { model.submit(done: created) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(model.busy || !model.draft.canSubmit)
            }
        }
        .padding(18)
        .frame(width: 560, height: 640)
        .task { await model.loadStorage() }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.callout.weight(.semibold))
            content()
        }
    }

    /// A choice as a card, as on the web: the chosen one has the accent outline.
    private func tile(selected: Bool, title: String, hint: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.callout.weight(.semibold))
                Text(hint).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(selected ? Color.accentColor.opacity(0.1) : Color.primary.opacity(0.04),
                        in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8)
                .stroke(selected ? Color.accentColor : Color.primary.opacity(0.12), lineWidth: selected ? 1.5 : 1))
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
