import AppKit
import CenterCore
import SwiftUI

// "<device> · Süreçler": the processes of an agent device, opened from its
// İzleme card (and the agent device's menu in Servers). Read over the
// WECOMMANDER server (GET /api/devices/{id}/processes) every 5 seconds while
// the window is on screen; "Sonlandır" ends a process and its children after a
// confirmation (admin or owner). The look of the Task Manager window
// (TaskManagerWindow.swift), which is for this Mac and SSH hosts.

@MainActor
enum DeviceProcessesWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceProcessesModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    /// `agentCanEnd`: the İzleme card's `canEndProcesses` (false: the agent is too old and
    /// every "Sonlandır" is off); nil when opened elsewhere (the server refuses if needed).
    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String, agentCanEnd: Bool? = nil) -> NSWindow {
        if let window = windows[deviceId] {
            if let agentCanEnd { models[deviceId]?.agentCanEnd = agentCanEnd }
            models[deviceId]?.start()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceProcessesModel(app: app, deviceId: deviceId, deviceName: name, agentCanEnd: agentCanEnd)
        let hosting = NSHostingController(rootView: DeviceProcessesView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceProcesses.title(device: name)
        w.setContentSize(NSSize(width: 900, height: 620))
        w.contentMinSize = NSSize(width: 640, height: 400)
        WindowChrome.apply(w, hosting: hosting, id: "processes")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceProcesses")
        let d = ServerWindowDelegate {
            DeviceProcessesWindows.models[deviceId]?.stop()
            DeviceProcessesWindows.windows[deviceId] = nil
            DeviceProcessesWindows.models[deviceId] = nil
            DeviceProcessesWindows.delegates[deviceId] = nil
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
final class DeviceProcessesModel: ObservableObject {
    let deviceId: String
    let deviceName: String

    @Published private(set) var list: DeviceProcessList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var sort = DeviceProcessSort.cpu
    @Published var query = ""
    @Published var selection: String?
    @Published var confirming: DeviceProcess?
    /// The process being ended; every "Sonlandır" waits until the answer.
    @Published private(set) var endingId: String?
    @Published var message: ScheduledTasksModel.Message?
    @Published private(set) var now = Date()
    /// The İzleme card's `canEndProcesses`; nil when opened from elsewhere.
    @Published var agentCanEnd: Bool?

    /// Whether the window is on screen (not closed, minimised or covered); set by the window.
    var isOnScreen: () -> Bool = { true }

    private weak var app: AppModel?
    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast

    init(app: AppModel, deviceId: String, deviceName: String, agentCanEnd: Bool? = nil) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.agentCanEnd = agentCanEnd
    }

    /// The role allows ending processes (the hint for viewers is shown when not).
    var roleCanEnd: Bool { DeviceProcesses.canEnd(role: app?.me?.role) }

    /// The agent is known to be too old to end a process safely (opened from İzleme).
    var agentTooOld: Bool { DeviceProcesses.agentTooOld(agentCanEnd) }

    /// "Sonlandır" can be pressed at all.
    var canEnd: Bool { DeviceProcesses.endAllowed(role: app?.me?.role, agentCanEnd: agentCanEnd) }

    var shown: [DeviceProcess] { DeviceProcesses.visible(list?.items ?? [], sort: sort, query: query) }

    var selected: DeviceProcess? { (list?.items ?? []).first { $0.id == selection } }

    var countText: String {
        guard let list else { return "" }
        return DeviceProcesses.countText(shown: shown.count, total: list.items.count)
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

    /// Once a second: reads when the window is on screen and the last reading is 5 seconds old.
    private func tick() async {
        if isOnScreen(), Date().timeIntervalSince(lastLoad) >= DeviceProcesses.refreshEvery {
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
        now = Date()
        defer { loading = false }
        do {
            list = try await app.gateway.deviceProcesses(token: token, deviceId: deviceId)
            loadError = nil
        } catch {
            loadError = DeviceProcesses.error(error)
            // A refusal (offline, failed, removed) makes the old list untrue; a network blip keeps it.
            if let g = error as? GatewayError, g.kind == .network {} else { list = nil }
        }
    }

    func askEnd(_ p: DeviceProcess) {
        guard p.canEnd, canEnd, endingId == nil else { return }
        confirming = p
    }

    func end(_ p: DeviceProcess) {
        guard endingId == nil, let app, let token = app.token else { return }
        endingId = p.id
        let gateway = app.gateway
        let deviceId = self.deviceId
        Task {
            do {
                try await gateway.endDeviceProcess(token: token, deviceId: deviceId, process: p)
                message = .init(text: L.f("{0} (PID {1}) sonlandırıldı.", p.name, p.pid), kind: .success)
            } catch {
                message = .init(text: L.f("{0} sonlandırılamadı: {1}", p.name, DeviceProcesses.error(error)), kind: .error)
            }
            endingId = nil
            await load()
        }
    }
}

// MARK: - view

struct DeviceProcessesView: View {
    @ObservedObject var model: DeviceProcessesModel

    var body: some View {
        HSplitView {
            VStack(alignment: .leading, spacing: 8) {
                header
                if let m = model.message {
                    ServerNotice(title: nil, text: m.text, kind: m.kind, onClose: { model.message = nil })
                }
                if let error = model.loadError {
                    ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
                }
                if model.agentTooOld {
                    ServerNotice(title: nil, text: DeviceProcesses.agentTooOldText, kind: .warning)
                }
                DeviceProcessTable(model: model)
            }
            .padding(12)
            .frame(minWidth: 460, maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            DeviceProcessDetails(model: model)
                .frame(minWidth: 220, idealWidth: 260, maxWidth: 340, maxHeight: .infinity, alignment: .top)
        }
        .frame(minWidth: 640, minHeight: 400)
        .navigationTitle(DeviceProcesses.title(device: model.deviceName))
        .confirmationDialog(model.confirming.map { DeviceProcesses.confirmText($0) } ?? "",
                            isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirming) { p in
            Button(L.t("Sonlandır"), role: .destructive) { model.end(p) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { _ in
            Text(L.t("Süreç ve başlattığı alt süreçler hemen kapanır; kaydedilmemiş işleri kaybolabilir."))
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Süreçler")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.deviceName).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
            }
            HStack(spacing: 8) {
                Text(model.countText).font(.callout.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                Text(L.t("Canlı · 5 saniyede bir")).font(.caption).foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                TextField(L.t("Ara (ad, kullanıcı, PID)"), text: $model.query)
                    .textFieldStyle(.roundedBorder)
                    .frame(maxWidth: 260)
                Picker("", selection: $model.sort) {
                    ForEach(DeviceProcessSort.allCases, id: \.self) { s in Text(s.title).tag(s) }
                }
                .labelsHidden()
                .frame(width: 170)
                Spacer(minLength: 0)
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
        }
    }
}

private struct DeviceProcessTable: View {
    @ObservedObject var model: DeviceProcessesModel

    var body: some View {
        let shown = model.shown
        VStack(spacing: 0) {
            DeviceProcessRowView(process: nil, now: model.now, sort: model.sort) { model.sort = $0 }
                .padding(.horizontal, 8)
            Divider()
            if model.list == nil {
                if model.loadError == nil {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(L.t("Süreçler okunuyor…")).foregroundStyle(.secondary)
                    }
                    .padding()
                }
                Spacer()
            } else if shown.isEmpty {
                Text(L.t("Eşleşen süreç yok.")).foregroundStyle(.secondary).padding()
                Spacer()
            } else {
                List(selection: $model.selection) {
                    ForEach(shown) { p in
                        DeviceProcessRowView(process: p, now: model.now, sort: model.sort) { _ in }
                            .tag(p.id)
                            .contextMenu {
                                Button(L.t("Sonlandır")) { model.askEnd(p) }
                                    .disabled(!p.canEnd || !model.canEnd || model.endingId != nil)
                            }
                    }
                }
                .listStyle(.inset)
            }
        }
    }
}

/// A process row, or (process nil) the column headers that sort the list.
private struct DeviceProcessRowView: View {
    let process: DeviceProcess?
    let now: Date
    let sort: DeviceProcessSort
    let choose: (DeviceProcessSort) -> Void

    var body: some View {
        HStack(spacing: 10) {
            nameCell.frame(minWidth: 150, maxWidth: .infinity, alignment: .leading)
            plain("PID", process.map { String($0.pid) }, width: 64)
            sortable(L.t("İşlemci"), process.map { DeviceProcesses.cpuText($0.cpu) }, key: .cpu, width: 64)
            sortable(L.t("Bellek"), process.map { DeviceProcesses.memoryText($0.memory) }, key: .memory, width: 84)
            plain(L.t("Kullanıcı"), process.map { $0.user ?? "–" }, width: 110)
            plain(L.t("Başlangıç"), process.map { DeviceProcesses.startedText($0.startTime, now: now) }, width: 100)
                .help(process.map { DeviceProcesses.startedFull($0.startTime) } ?? "")
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private var nameCell: some View {
        if let process {
            Text(process.name).lineLimit(1).truncationMode(.tail).help(process.exe ?? process.name)
        } else {
            Button(L.t("Ad")) { choose(.name) }
                .buttonStyle(.plain).fontWeight(sort == .name ? .bold : .semibold).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func sortable(_ title: String, _ value: String?, key: DeviceProcessSort, width: CGFloat) -> some View {
        if process == nil {
            Button(title) { choose(key) }
                .buttonStyle(.plain)
                .fontWeight(sort == key ? .bold : .semibold)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .frame(width: width, alignment: .leading)
        } else {
            Text(value ?? "").monospacedDigit().lineLimit(1).truncationMode(.tail)
                .frame(width: width, alignment: .leading)
        }
    }

    @ViewBuilder
    private func plain(_ title: String, _ value: String?, width: CGFloat) -> some View {
        if process == nil {
            Text(title).fontWeight(.semibold).foregroundStyle(.secondary).lineLimit(1)
                .frame(width: width, alignment: .leading)
        } else {
            Text(value ?? "").monospacedDigit().lineLimit(1).truncationMode(.tail)
                .frame(width: width, alignment: .leading)
        }
    }
}

private struct DeviceProcessDetails: View {
    @ObservedObject var model: DeviceProcessesModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let p = model.selected {
                    details(p)
                } else {
                    Text(L.t("Ayrıntılar ve işlemler için bir süreç seç.")).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func details(_ p: DeviceProcess) -> some View {
        Text(p.name).font(.title2.weight(.semibold)).lineLimit(2).textSelection(.enabled)
        Group {
            Text("PID " + String(p.pid))
            Text(L.f("Kullanıcı: {0}", p.user ?? "–"))
            Text(L.f("İşlemci: {0}", DeviceProcesses.cpuText(p.cpu)))
            Text(L.f("Bellek: {0}", DeviceProcesses.memoryText(p.memory)))
            Text(L.f("Başlangıç: {0}", DeviceProcesses.startedFull(p.startTime)))
        }
        .foregroundStyle(.secondary)
        .textSelection(.enabled)
        if let exe = p.exe {
            Text(exe).font(.caption.monospaced()).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        if !model.roleCanEnd {
            ServerNotice(title: nil, text: L.t("Süreçleri yalnız sahip ve yöneticiler sonlandırabilir."), kind: .info)
        }
        HStack(spacing: 8) {
            Button(L.t("Sonlandır")) { model.askEnd(p) }
                .disabled(!p.canEnd || !model.canEnd || model.endingId != nil)
            if model.endingId == p.id { ProgressView().controlSize(.small) }
        }
    }
}
