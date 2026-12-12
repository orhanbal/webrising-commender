import AppKit
import CenterCore
import SwiftUI

// "Servisler — <device>": the systemd services of an agent device, opened from
// its İzleme card (and the agent device's menu in Servers), next to Süreçler and
// Konteynerler. Read over the WECOMMANDER server (GET /api/devices/{id}/services)
// every 5 seconds while the window is on screen; "Loglar" shows a service's
// journal, and "Başlat" / "Durdur" / "Yeniden başlat" / "Açılışta başlat(ma)" ask
// first (admin or owner, and an agent with root or passwordless sudo).
// Logic and texts: DeviceServices in CenterCore. The look of DeviceContainersWindow.

@MainActor
enum DeviceServicesWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceServicesModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String) -> NSWindow {
        if let window = windows[deviceId] {
            models[deviceId]?.start()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceServicesModel(app: app, deviceId: deviceId, deviceName: name)
        let hosting = NSHostingController(rootView: DeviceServicesView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceServices.title(device: name)
        w.setContentSize(NSSize(width: 900, height: 640))
        w.contentMinSize = NSSize(width: 640, height: 420)
        WindowChrome.apply(w, hosting: hosting, id: "services")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceServices")
        let d = ServerWindowDelegate {
            DeviceServicesWindows.models[deviceId]?.stop()
            DeviceServicesWindows.windows[deviceId] = nil
            DeviceServicesWindows.models[deviceId] = nil
            DeviceServicesWindows.delegates[deviceId] = nil
        }
        w.delegate = d
        m.isOnScreen = { [weak w] in w.map { $0.isVisible && $0.occlusionState.contains(.visible) } ?? false }
        windows[deviceId] = w
        models[deviceId] = m
        delegates[deviceId] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        m.start()
        return w
    }
}

@MainActor
final class DeviceServicesModel: ObservableObject {
    let deviceId: String
    let deviceName: String

    @Published private(set) var list: DeviceServiceList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    /// The agent refused the whole list (no systemd, not Linux): shown as the empty state.
    @Published private(set) var unavailable: String?
    @Published var confirming: DeviceServiceActionRequest?
    /// The unit an action runs on; every action waits until the answer.
    @Published private(set) var actingId: String?
    @Published var message: ScheduledTasksModel.Message?
    /// The service whose journal is open.
    @Published var logsFor: DeviceService?
    @Published var filter = DeviceServiceFilter.all
    @Published var query = ""

    /// Whether the window is on screen (not closed, minimised or covered); set by the window.
    var isOnScreen: () -> Bool = { true }

    private(set) weak var app: AppModel?
    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast

    init(app: AppModel, deviceId: String, deviceName: String) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
    }

    /// The role allows actions; until it is known they show and the server decides.
    var canAct: Bool { DeviceServices.canAct(role: app?.me?.role) }

    /// The rows for the chip and the search, sorted.
    var visible: [DeviceService] {
        list.map { DeviceServices.visible($0.items, filter: filter, query: query) } ?? []
    }

    func actions(for s: DeviceService) -> [DeviceServiceAction] {
        DeviceServices.actions(for: s, privilege: list?.privilege ?? "", canAct: canAct)
    }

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
        if isOnScreen(), Date().timeIntervalSince(lastLoad) >= DeviceServices.refreshEvery {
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
            list = try await app.gateway.deviceServices(token: token, deviceId: deviceId)
            loadError = nil
            unavailable = nil
        } catch {
            if DeviceServices.isEmptyState(error) {
                unavailable = DeviceServices.error(error)
                loadError = nil
                list = nil
                return
            }
            loadError = DeviceServices.error(error)
            // A refusal (offline, removed) makes the old list untrue; a network blip keeps it.
            if let g = error as? GatewayError, g.kind == .network {} else { list = nil }
        }
    }

    func ask(_ s: DeviceService, _ action: DeviceServiceAction) {
        guard actingId == nil, actions(for: s).contains(action) else { return }
        confirming = DeviceServiceActionRequest(service: s, action: action)
    }

    func run(_ request: DeviceServiceActionRequest) {
        guard actingId == nil, let app, let token = app.token else { return }
        let s = request.service
        actingId = s.id
        let gateway = app.gateway
        let deviceId = self.deviceId
        Task {
            do {
                let result = try await gateway.deviceServiceAction(token: token, deviceId: deviceId,
                                                                   service: s, action: request.action)
                message = .init(text: DeviceServices.doneText(result), kind: .success)
                let shown = message
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 6_000_000_000)
                    if self?.message == shown { self?.message = nil }
                }
            } catch {
                message = .init(text: s.unit + ": " + DeviceServices.error(error), kind: .error)
            }
            actingId = nil
            await load()
        }
    }
}

// MARK: - view

struct DeviceServicesView: View {
    @ObservedObject var model: DeviceServicesModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let m = model.message {
                ServerNotice(title: nil, text: m.text, kind: m.kind, onClose: { model.message = nil })
            }
            if let error = model.loadError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            if let list = model.list {
                if list.privilege.isEmpty && model.canAct {
                    ServerNotice(title: nil, text: DeviceServices.noPrivilegeText, kind: .info)
                }
                if list.truncated {
                    ServerNotice(title: nil, text: DeviceServices.truncatedText, kind: .info)
                }
            }
            content
        }
        .padding(12)
        .frame(minWidth: 640, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
        .navigationTitle(DeviceServices.title(device: model.deviceName))
        .confirmationDialog(model.confirming?.title ?? "",
                            isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirming) { r in
            Button(r.action.title, role: !r.action.isDestructive ? ButtonRole?.none : ButtonRole.destructive) { model.run(r) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { r in
            Text(r.text)
        }
        .sheet(item: $model.logsFor) { s in
            if let app = model.app {
                DeviceServiceLogsView(model: DeviceServiceLogsModel(app: app, deviceId: model.deviceId, service: s),
                                      close: { model.logsFor = nil })
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Servisler")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.deviceName).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            HStack(spacing: 8) {
                if let list = model.list {
                    Text(DeviceServices.summaryText(list.summary)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                    if let failed = DeviceServices.summaryFailed(list.summary) {
                        Text(failed).font(.callout.monospacedDigit().weight(.semibold)).foregroundStyle(.red)
                    }
                }
                if let observed = DeviceServices.observedText(model.list?.observedAt) {
                    Text(observed).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Text(L.t("Canlı · 5 saniyede bir")).font(.caption).foregroundStyle(.secondary)
            }
            .lineLimit(1)
            if model.list != nil {
                HStack(spacing: 8) {
                    Picker("", selection: $model.filter) {
                        ForEach(DeviceServiceFilter.allCases) { f in Text(f.title).tag(f) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(maxWidth: 340)
                    Spacer(minLength: 8)
                    TextField(DeviceServices.searchPrompt, text: $model.query)
                        .textFieldStyle(.roundedBorder)
                        .frame(maxWidth: 260)
                }
            }
        }
    }

    @ViewBuilder
    private var content: some View {
        if let unavailable = model.unavailable {
            emptyState(unavailable)
        } else if let list = model.list {
            let rows = model.visible
            if list.items.isEmpty {
                emptyState(DeviceServices.emptyText)
            } else if rows.isEmpty {
                emptyState(DeviceServices.noMatchText)
            } else {
                List {
                    ForEach(rows) { s in
                        DeviceServiceRow(model: model, service: s)
                            .contextMenu { DeviceServiceMenuItems(model: model, service: s) }
                    }
                }
                .listStyle(.inset)
            }
        } else if model.loadError == nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(DeviceServices.loadingText).foregroundStyle(.secondary)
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

/// "Loglar" and, for admins, the actions the unit takes.
private struct DeviceServiceMenuItems: View {
    @ObservedObject var model: DeviceServicesModel
    let service: DeviceService

    var body: some View {
        Button(L.t("Loglar…")) { model.logsFor = service }
        let actions = model.actions(for: service)
        if !actions.isEmpty { Divider() }
        ForEach(actions, id: \.self) { a in
            Button(a.title + "…") { model.ask(service, a) }
                .disabled(model.actingId != nil)
        }
    }
}

private struct DeviceServiceRow: View {
    @ObservedObject var model: DeviceServicesModel
    let service: DeviceService

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(service.shortName).fontWeight(.semibold).lineLimit(1).truncationMode(.middle)
                        .help(service.unit)
                    DeviceServiceBadge(text: DeviceServices.stateText(service), tone: DeviceServices.stateTone(service))
                    if let boot = DeviceServices.bootText(service.unitFileState) {
                        DeviceServiceBadge(text: boot, tone: DeviceServices.bootTone(service.unitFileState))
                    }
                    if service.isProtected {
                        DeviceServiceBadge(text: DeviceServices.protectedText, tone: .neutral)
                    }
                }
                if !service.description.isEmpty {
                    Text(service.description).font(.callout).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                }
                let detail = DeviceServices.detailText(service, now: Date())
                if !detail.isEmpty {
                    Text(detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.tail).help(detail)
                }
            }
            .textSelection(.enabled)
            Spacer(minLength: 8)
            if model.actingId == service.id { ProgressView().controlSize(.small) }
            Button(L.t("Loglar")) { model.logsFor = service }
                .controlSize(.small)
            ForEach(model.actions(for: service), id: \.self) { a in
                Button(a.title) { model.ask(service, a) }
                    .controlSize(.small)
                    .disabled(model.actingId != nil)
            }
        }
        .padding(.vertical, 3)
    }
}

/// A small coloured capsule: a state, the boot setting or "Korunan".
private struct DeviceServiceBadge: View {
    let text: String
    let tone: DeviceServiceTone

    private var color: Color {
        switch tone {
        case .good: return .green
        case .goodMuted: return Color(nsColor: .systemGreen).opacity(0.55)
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
final class DeviceServiceLogsModel: ObservableObject {
    let deviceId: String
    let service: DeviceService

    @Published private(set) var logs: DeviceServiceLogs?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var window = DeviceServices.defaultWindow
    @Published var level = DeviceServiceLogLevel.all
    @Published var query = ""

    private weak var app: AppModel?

    init(app: AppModel, deviceId: String, service: DeviceService) {
        self.app = app
        self.deviceId = deviceId
        self.service = service
    }

    var shown: [DeviceServiceLogEntry] { DeviceServices.filterEntries(logs?.entries ?? [], query: query) }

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
            logs = try await app.gateway.deviceServiceLogs(token: token, deviceId: deviceId, unit: service.unit,
                                                           sinceMinutes: window, level: level)
            loadError = nil
        } catch {
            // 422: the agent's own words (system logs turned off) shown as they are.
            loadError = DeviceServices.error(error)
            logs = nil
        }
    }
}

struct DeviceServiceLogsView: View {
    @StateObject private var model: DeviceServiceLogsModel
    let close: () -> Void

    init(model: DeviceServiceLogsModel, close: @escaping () -> Void) {
        _model = StateObject(wrappedValue: model)
        self.close = close
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(DeviceServices.logsTitle(model.service.unit)).font(.title2.weight(.semibold))
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
            }
            HStack(spacing: 8) {
                TextField(L.t("Bul"), text: $model.query)
                    .textFieldStyle(.roundedBorder)
                    .frame(maxWidth: 220)
                Picker("", selection: $model.window) {
                    ForEach(DeviceServices.windowChoices, id: \.self) { m in Text(DeviceServices.windowText(m)).tag(m) }
                }
                .labelsHidden()
                .frame(width: 130)
                Picker("", selection: $model.level) {
                    ForEach(DeviceServiceLogLevel.allCases) { l in Text(l.title).tag(l) }
                }
                .labelsHidden()
                .frame(width: 140)
                Spacer(minLength: 0)
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
                Button(L.t("Kopyala")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(DeviceServices.copyText(model.shown), forType: .string)
                }
                .disabled(model.shown.isEmpty)
            }
            if let error = model.loadError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            if let logs = model.logs {
                ForEach(logs.repeated) { r in
                    Text(DeviceServices.repeatText(r)).font(.caption).foregroundStyle(.orange)
                        .lineLimit(2).truncationMode(.tail).textSelection(.enabled)
                }
                if logs.truncated {
                    Text(DeviceServices.logsTruncatedText).font(.caption).foregroundStyle(.secondary)
                }
                ForEach(Array(logs.limitations.enumerated()), id: \.offset) { item in
                    Text(item.element).font(.caption2).foregroundStyle(.secondary)
                }
            }
            ScrollViewReader { proxy in
                ScrollView(.vertical) {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        if model.logs != nil && model.shown.isEmpty {
                            Text(DeviceServices.logsEmptyText).font(.caption).foregroundStyle(.secondary)
                        }
                        ForEach(model.shown) { e in
                            DeviceServiceLogLine(entry: e)
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(8)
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
        .frame(minWidth: 760, idealWidth: 900, minHeight: 500, idealHeight: 620)
        .task { await model.load() }
        .onChange(of: model.window) { _ in model.refresh() }
        .onChange(of: model.level) { _ in model.refresh() }
    }
}

/// One journal line: the local time, then the message in its level's colour.
private struct DeviceServiceLogLine: View {
    let entry: DeviceServiceLogEntry

    private var color: Color {
        switch DeviceServices.levelTone(entry.level) {
        case .bad: return .red
        case .warning: return .orange
        default: return .primary
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(DeviceServices.logTimeText(entry.time))
                .foregroundStyle(.secondary)
                .fixedSize()
            Text(entry.message)
                .foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(.caption, design: .monospaced))
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
