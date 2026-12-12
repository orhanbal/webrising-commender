import AppKit
import CenterCore
import SwiftUI

// "Konteynerler — <device>": the Docker containers of an agent device, opened
// from its İzleme card (and the agent device's menu in Servers), next to
// Süreçler. Read over the WECOMMANDER server (GET /api/devices/{id}/containers)
// every 5 seconds while the window is on screen; "Loglar" shows a container's
// log, and "Başlat" / "Durdur" / "Yeniden başlat" ask first (admin or owner).
// The same window serves a shared SSH server (İzleme's SSH cards, a saved host
// shared with remote AI): its routes are under /api/ssh-targets/{target_id}, and
// a server shared read-only shows no actions.
// Logic and texts: DeviceContainers in CenterCore. The look of DeviceProcessesWindow.

@MainActor
enum DeviceContainersWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceContainersModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String) -> NSWindow {
        show(app: app, subject: .device(id: deviceId, name: name))
    }

    /// A saved SSH host shared with remote AI: its target id comes from the computer that serves it.
    static func show(app: AppModel, host: CoreHost) {
        Task {
            let centerId = await app.myCenterId()
            guard let subject = ServerSubject.ssh(host: host, myCenterId: centerId) else { return }
            show(app: app, subject: subject)
        }
    }

    @discardableResult
    static func show(app: AppModel, subject: ServerSubject) -> NSWindow {
        let key = subject.key
        if let window = windows[key] {
            models[key]?.start()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceContainersModel(app: app, subject: subject)
        let hosting = NSHostingController(rootView: DeviceContainersView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceContainers.title(device: subject.name)
        w.setContentSize(NSSize(width: 860, height: 620))
        w.contentMinSize = NSSize(width: 600, height: 400)
        WindowChrome.apply(w, hosting: hosting, id: "containers")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceContainers")
        let d = ServerWindowDelegate {
            DeviceContainersWindows.models[key]?.stop()
            DeviceContainersWindows.windows[key] = nil
            DeviceContainersWindows.models[key] = nil
            DeviceContainersWindows.delegates[key] = nil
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
final class DeviceContainersModel: ObservableObject {
    /// The agent device or shared SSH server; its read-only flag comes from /api/ssh-targets.
    @Published private(set) var subject: ServerSubject
    var deviceName: String { subject.name }

    @Published private(set) var list: DeviceContainerList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    /// The agent refused the whole list (no Docker, not Linux): shown as the empty state.
    @Published private(set) var unavailable: String?
    @Published var confirming: DeviceContainerActionRequest?
    /// The container an action runs on; every action waits until the answer.
    @Published private(set) var actingId: String?
    @Published var message: ScheduledTasksModel.Message?
    /// The container whose log is open.
    @Published var logsFor: DeviceContainer?

    /// Whether the window is on screen (not closed, minimised or covered); set by the window.
    var isOnScreen: () -> Bool = { true }

    private(set) weak var app: AppModel?
    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast
    /// An SSH server's preset was read (once per window).
    private var presetChecked = false

    init(app: AppModel, subject: ServerSubject) {
        self.app = app
        self.subject = subject
    }

    /// The role allows actions and the server is not shared read-only; until the
    /// role is known they show and the server decides.
    var canAct: Bool { DeviceContainers.canAct(role: app?.me?.role, subject: subject) }

    var groups: [DeviceContainerGroup] { list.map { DeviceContainers.groups($0) } ?? [] }

    /// Reads now, then every 5 seconds while the window is on screen.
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
        if isOnScreen(), Date().timeIntervalSince(lastLoad) >= DeviceContainers.refreshEvery {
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
        if subject.isSsh && !presetChecked, let targets = try? await app.gateway.sshTargets(token: token) {
            presetChecked = true
            subject = subject.updated(from: targets)
        }
        do {
            list = try await app.gateway.containers(token: token, subject: subject)
            loadError = nil
            unavailable = nil
        } catch {
            if DeviceContainers.isEmptyState(error) {
                unavailable = DeviceContainers.error(error, subject: subject)
                loadError = nil
                list = nil
                return
            }
            loadError = DeviceContainers.error(error, subject: subject)
            // A refusal (offline, removed) makes the old list untrue; a network blip keeps it.
            if let g = error as? GatewayError, g.kind == .network {} else { list = nil }
        }
    }

    func ask(_ c: DeviceContainer, _ action: DeviceContainerAction) {
        guard actingId == nil, canAct, DeviceContainers.actions(for: c.state).contains(action) else { return }
        confirming = DeviceContainerActionRequest(container: c, action: action)
    }

    func run(_ request: DeviceContainerActionRequest) {
        guard actingId == nil, let app, let token = app.token else { return }
        let c = request.container
        actingId = c.id
        let gateway = app.gateway
        let subject = self.subject
        Task {
            do {
                let result = try await gateway.containerAction(token: token, subject: subject,
                                                               container: c, action: request.action)
                message = .init(text: DeviceContainers.doneText(result), kind: .success)
                let shown = message
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 6_000_000_000)
                    if self?.message == shown { self?.message = nil }
                }
            } catch {
                message = .init(text: c.name + ": " + DeviceContainers.error(error, subject: subject), kind: .error)
                // Shared read-only after all: the actions go away.
                if DeviceContainers.isReadonlyRefusal(error) { self.subject = self.subject.withReadonly(true) }
            }
            actingId = nil
            await load()
        }
    }
}

// MARK: - view

struct DeviceContainersView: View {
    @ObservedObject var model: DeviceContainersModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let m = model.message {
                ServerNotice(title: nil, text: m.text, kind: m.kind, onClose: { model.message = nil })
            }
            if let error = model.loadError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            if model.subject.readonly {
                ServerNotice(title: nil, text: ServerSubject.readonlyText, kind: .info)
            }
            if let list = model.list {
                ForEach(list.daemons) { d in
                    if let text = DeviceContainers.daemonErrorText(d) {
                        ServerNotice(title: nil, text: text, kind: .warning)
                    }
                }
                if list.truncated {
                    ServerNotice(title: nil, text: DeviceContainers.truncatedText, kind: .info)
                }
            }
            content
        }
        .padding(12)
        .frame(minWidth: 600, maxWidth: .infinity, minHeight: 400, maxHeight: .infinity, alignment: .top)
        .navigationTitle(DeviceContainers.title(device: model.deviceName))
        .confirmationDialog(model.confirming?.title ?? "",
                            isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirming) { r in
            Button(r.action.title, role: r.action == .start ? ButtonRole?.none : ButtonRole.destructive) { model.run(r) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { r in
            Text(r.text)
        }
        .sheet(item: $model.logsFor) { c in
            if let app = model.app {
                DeviceContainerLogsView(model: DeviceContainerLogsModel(app: app, subject: model.subject, container: c),
                                        close: { model.logsFor = nil })
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Konteynerler")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.deviceName).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            HStack(spacing: 8) {
                if let list = model.list, list.dockerInstalled {
                    Text(DeviceContainers.summaryText(list.summary)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                    if let warning = DeviceContainers.summaryWarning(list.summary) {
                        Text(warning).font(.callout.monospacedDigit().weight(.semibold)).foregroundStyle(.orange)
                    }
                }
                if let observed = DeviceContainers.observedText(model.list?.observedAt) {
                    Text(observed).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Text(L.t("Canlı · 5 saniyede bir")).font(.caption).foregroundStyle(.secondary)
            }
            .lineLimit(1)
        }
    }

    @ViewBuilder
    private var content: some View {
        if let unavailable = model.unavailable {
            emptyState(unavailable)
        } else if let list = model.list {
            if !list.dockerInstalled {
                emptyState(DeviceContainers.subjectNotInstalledText(model.subject))
            } else if list.containers.isEmpty {
                emptyState(DeviceContainers.subjectEmptyText(model.subject))
            } else {
                List {
                    ForEach(model.groups) { g in
                        Section(g.title) {
                            ForEach(g.containers) { c in
                                DeviceContainerRow(model: model, container: c)
                                    .contextMenu { DeviceContainerMenuItems(model: model, container: c) }
                            }
                        }
                    }
                }
                .listStyle(.inset)
            }
        } else if model.loadError == nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(L.t("Konteynerler okunuyor…")).foregroundStyle(.secondary)
            }
            .padding()
            Spacer()
        } else {
            Spacer()
        }
    }

    private func emptyState(_ text: String) -> some View {
        VStack {
            Spacer()
            Text(text).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 420)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

/// "Loglar" and, for admins, the actions the container's state takes.
private struct DeviceContainerMenuItems: View {
    @ObservedObject var model: DeviceContainersModel
    let container: DeviceContainer

    var body: some View {
        Button(L.t("Loglar…")) { model.logsFor = container }
        if model.canAct {
            let actions = DeviceContainers.actions(for: container.state)
            if !actions.isEmpty { Divider() }
            ForEach(actions, id: \.self) { a in
                Button(a.title + "…") { model.ask(container, a) }
                    .disabled(model.actingId != nil)
            }
        }
    }
}

private struct DeviceContainerRow: View {
    @ObservedObject var model: DeviceContainersModel
    let container: DeviceContainer

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(container.name).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
                    DeviceContainerBadge(text: DeviceContainers.stateText(container.state),
                                         tone: DeviceContainers.stateTone(container.state))
                    if let health = DeviceContainers.healthText(container.health) {
                        DeviceContainerBadge(text: health, tone: DeviceContainers.healthTone(container.health))
                    }
                }
                Text(container.image).font(.callout).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                let detail = DeviceContainers.detailText(container)
                if !detail.isEmpty {
                    Text(detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.tail).help(detail)
                }
            }
            .textSelection(.enabled)
            Spacer(minLength: 8)
            if model.actingId == container.id { ProgressView().controlSize(.small) }
            Button(L.t("Loglar")) { model.logsFor = container }
                .controlSize(.small)
            if model.canAct {
                ForEach(DeviceContainers.actions(for: container.state), id: \.self) { a in
                    Button(a.title) { model.ask(container, a) }
                        .controlSize(.small)
                        .disabled(model.actingId != nil)
                }
            }
        }
        .padding(.vertical, 3)
    }
}

/// A small coloured capsule: a state or a health.
private struct DeviceContainerBadge: View {
    let text: String
    let tone: DeviceContainerTone

    private var color: Color {
        switch tone {
        case .good: return .green
        case .neutral: return .gray
        case .warning: return .orange
        case .bad: return .red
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

// MARK: - logs

@MainActor
final class DeviceContainerLogsModel: ObservableObject {
    let subject: ServerSubject
    let container: DeviceContainer

    @Published private(set) var logs: DeviceContainerLogs?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var tail = DeviceContainers.defaultTail
    @Published var query = ""

    private weak var app: AppModel?

    init(app: AppModel, subject: ServerSubject, container: DeviceContainer) {
        self.app = app
        self.subject = subject
        self.container = container
    }

    var shown: String { DeviceContainers.visibleLog(logs?.text ?? "", query: query) }

    func refresh() { Task { await load() } }

    func load() async {
        if loading { return }
        guard let app, let token = app.token else {
            loadError = L.t("Önce oturum aç.")
            return
        }
        loading = true
        defer { loading = false }
        do {
            logs = try await app.gateway.containerLogs(token: token, subject: subject, daemon: container.daemon,
                                                       container: container.containerId, tail: tail)
            loadError = nil
        } catch {
            loadError = DeviceContainers.error(error, subject: subject)
        }
    }
}

struct DeviceContainerLogsView: View {
    @StateObject private var model: DeviceContainerLogsModel
    let close: () -> Void

    init(model: DeviceContainerLogsModel, close: @escaping () -> Void) {
        _model = StateObject(wrappedValue: model)
        self.close = close
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(DeviceContainers.logsTitle(model.container.name)).font(.title2.weight(.semibold))
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
            }
            HStack(spacing: 8) {
                TextField(L.t("Bul"), text: $model.query)
                    .textFieldStyle(.roundedBorder)
                    .frame(maxWidth: 240)
                Picker("", selection: $model.tail) {
                    ForEach(DeviceContainers.tailChoices, id: \.self) { n in Text(L.f("{0} satır", n)).tag(n) }
                }
                .labelsHidden()
                .frame(width: 120)
                Spacer(minLength: 0)
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
                Button(L.t("Kopyala")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(model.shown, forType: .string)
                }
                .disabled(model.shown.isEmpty)
            }
            if let error = model.loadError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            if model.logs?.truncated == true {
                Text(DeviceContainers.logsTruncatedText).font(.caption).foregroundStyle(.secondary)
            }
            ScrollViewReader { proxy in
                ScrollView([.vertical, .horizontal]) {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(model.shown)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                            .fixedSize(horizontal: true, vertical: true)
                            .padding(8)
                        Color.clear.frame(height: 1).id("end")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 6))
                .onChange(of: model.shown) { _ in proxy.scrollTo("end", anchor: .bottom) }
            }
            HStack {
                Spacer()
                Button(L.t("Kapat")) { close() }.keyboardShortcut(.cancelAction)
            }
        }
        .padding(14)
        .frame(minWidth: 720, idealWidth: 860, minHeight: 480, idealHeight: 600)
        .task { await model.load() }
        .onChange(of: model.tail) { _ in model.refresh() }
    }
}
