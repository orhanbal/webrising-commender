import SwiftUI
import UIKit
import CenterCore

// "Konteynerler — <device>": the Docker containers of an agent device, opened
// from its İzleme card (and the device's swipe action in Cihazlar), next to
// Süreçler. Read over the WECOMMANDER server every 5 seconds while the screen
// is on and the app is in the foreground; "Loglar" shows a container's log and
// "Başlat" / "Durdur" / "Yeniden başlat" ask first (admin or owner). Same
// calls and wording as the Mac app (DeviceContainers in CenterCore). The same
// screen serves a shared SSH server (İzleme's SSH cards): routes under
// /api/ssh-targets/{target_id}, no actions when it is shared read-only.

/// The device or shared SSH server whose containers are shown (pushed onto İzleme's or Cihazlar's navigation).
struct ContainersTarget: Hashable, Identifiable {
    let subject: ServerSubject
    var id: String { subject.key }
    var name: String { subject.name }

    init(subject: ServerSubject) { self.subject = subject }

    /// An agent device.
    init(id: String, name: String) { subject = .device(id: id, name: name) }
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
    @Published var message: (text: String, failed: Bool)?

    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast
    private(set) var credentials: () -> (GatewayClient, String)? = { nil }
    /// An SSH server's preset was read (once per screen).
    private var presetChecked = false

    init(subject: ServerSubject) {
        self.subject = subject
    }

    func attach(_ model: AppModel) {
        credentials = { [weak model] in
            guard let model, let token = model.token else { return nil }
            return (model.gateway, token)
        }
    }

    /// Reads now, then every 5 seconds until `stop`.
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

    func stop() {
        loop?.cancel()
        loop = nil
    }

    private func tick() async {
        if Date().timeIntervalSince(lastLoad) >= DeviceContainers.refreshEvery { await load() }
    }

    func load() async {
        if loading { return }
        guard let creds = credentials() else {
            loadError = L.t("Önce oturum aç.")
            list = nil
            return
        }
        let (gateway, token) = creds
        loading = true
        lastLoad = Date()
        defer { loading = false }
        if subject.isSsh && !presetChecked, let targets = try? await gateway.sshTargets(token: token) {
            presetChecked = true
            subject = subject.updated(from: targets)
        }
        do {
            list = try await gateway.containers(token: token, subject: subject)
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
        guard actingId == nil, subject.canChange, DeviceContainers.actions(for: c.state).contains(action) else { return }
        confirming = DeviceContainerActionRequest(container: c, action: action)
    }

    func run(_ request: DeviceContainerActionRequest) {
        guard actingId == nil, let creds = credentials() else { return }
        let (gateway, token) = creds
        let c = request.container
        actingId = c.id
        let subject = self.subject
        Task {
            do {
                let result = try await gateway.containerAction(token: token, subject: subject,
                                                               container: c, action: request.action)
                let text = DeviceContainers.doneText(result)
                message = (text, false)
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 6_000_000_000)
                    if self?.message?.text == text { self?.message = nil }
                }
            } catch {
                message = (c.name + ": " + DeviceContainers.error(error, subject: subject), true)
                // Shared read-only after all: the actions go away.
                if DeviceContainers.isReadonlyRefusal(error) { self.subject = self.subject.withReadonly(true) }
            }
            actingId = nil
            await load()
        }
    }
}

struct DeviceContainersView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: DeviceContainersModel
    /// The container whose log is open.
    @State private var logsFor: DeviceContainer?

    init(target: ContainersTarget) {
        _model = StateObject(wrappedValue: DeviceContainersModel(subject: target.subject))
    }

    /// The role allows actions and the server is not shared read-only; until the
    /// role is known they show and the server decides.
    private var canAct: Bool { DeviceContainers.canAct(role: app.me?.role, subject: model.subject) }

    var body: some View {
        List {
            if let m = model.message {
                Label(m.text, systemImage: m.failed ? "exclamationmark.triangle" : "checkmark.circle")
                    .font(.footnote)
                    .foregroundStyle(m.failed ? Brand.danger : Brand.success)
                    .onTapGesture { model.message = nil }
            }
            if let error = model.loadError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            }
            if model.subject.readonly {
                Label(ServerSubject.readonlyText, systemImage: "lock").font(.footnote).foregroundStyle(.secondary)
            }
            summary
            if let unavailable = model.unavailable {
                Text(unavailable).foregroundStyle(.secondary)
            } else if let list = model.list {
                ForEach(list.daemons) { d in
                    if let text = DeviceContainers.daemonErrorText(d) {
                        Label(text, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.warning)
                    }
                }
                if list.truncated {
                    Label(DeviceContainers.truncatedText, systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                }
                if !list.dockerInstalled {
                    Text(DeviceContainers.subjectNotInstalledText(model.subject)).foregroundStyle(.secondary)
                } else if list.containers.isEmpty {
                    Text(DeviceContainers.subjectEmptyText(model.subject)).foregroundStyle(.secondary)
                }
                ForEach(DeviceContainers.groups(list)) { g in
                    Section(g.title) {
                        ForEach(g.containers) { c in
                            row(c)
                        }
                    }
                }
            } else if model.loadError == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("Konteynerler okunuyor…")).foregroundStyle(.secondary)
                }
            }
        }
        .brandScreen()
        .navigationTitle(DeviceContainers.title(device: model.deviceName))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.load() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if model.loading || model.actingId != nil {
                    ProgressView()
                } else {
                    Button { Task { await model.load() } } label: {
                        Label(L.t("Yenile"), systemImage: "arrow.clockwise")
                    }
                }
            }
        }
        .alert(model.confirming?.title ?? "",
               isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
               presenting: model.confirming) { r in
            Button(r.action.title, role: r.action == .start ? ButtonRole?.none : ButtonRole.destructive) { model.run(r) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { r in
            Text(r.text)
        }
        .sheet(item: $logsFor) { c in
            DeviceContainerLogsView(subject: model.subject, container: c)
                .environmentObject(app)
        }
        .onAppear {
            model.attach(app)
            if scenePhase == .active { model.start() }
        }
        .onDisappear { model.stop() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { model.start() } else { model.stop() }
        }
    }

    /// "3 çalışıyor · 1 durdu", the warnings, the time of the reading.
    @ViewBuilder
    private var summary: some View {
        if let list = model.list, list.dockerInstalled {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(DeviceContainers.summaryText(list.summary)).foregroundStyle(.secondary)
                    if let warning = DeviceContainers.summaryWarning(list.summary) {
                        Text(warning).fontWeight(.semibold).foregroundStyle(Brand.warning)
                    }
                }
                .font(.caption.monospacedDigit())
                Text([DeviceContainers.observedText(list.observedAt), L.t("Canlı · 5 saniyede bir")]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.caption2).foregroundStyle(.secondary)
            }
            .listRowBackground(Color.clear)
        }
    }

    private func row(_ c: DeviceContainer) -> some View {
        let actions = canAct ? DeviceContainers.actions(for: c.state) : []
        return ContainerRow(container: c, busy: model.actingId == c.id)
            .brandRow()
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                // Not role .destructive: that would animate the row away before the confirmation.
                ForEach(actions, id: \.self) { a in
                    Button(a.title) { model.ask(c, a) }
                        .tint(a == .start ? Brand.success : (a == .stop ? Brand.danger : Brand.warning))
                        .disabled(model.actingId != nil)
                }
                Button(L.t("Loglar")) { logsFor = c }
                    .tint(Brand.surfaceHigh)
            }
            .contextMenu {
                Button { logsFor = c } label: { Label(L.t("Loglar"), systemImage: "doc.plaintext") }
                ForEach(actions, id: \.self) { a in
                    Button(role: a == .start ? ButtonRole?.none : ButtonRole.destructive) { model.ask(c, a) } label: {
                        Label(a.title, systemImage: a == .start ? "play" : (a == .stop ? "stop" : "arrow.clockwise"))
                    }
                    .disabled(model.actingId != nil)
                }
            }
    }
}

/// One container: name and badges, the image, Docker's status, ports and restarts.
private struct ContainerRow: View {
    let container: DeviceContainer
    let busy: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(container.name).font(.body.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if busy { ProgressView().controlSize(.small) }
                ContainerBadge(text: DeviceContainers.stateText(container.state), tone: DeviceContainers.stateTone(container.state))
                if let health = DeviceContainers.healthText(container.health) {
                    ContainerBadge(text: health, tone: DeviceContainers.healthTone(container.health))
                }
            }
            Text(container.image).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            let detail = DeviceContainers.detailText(container)
            if !detail.isEmpty {
                Text(detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(2).truncationMode(.tail)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

private struct ContainerBadge: View {
    let text: String
    let tone: DeviceContainerTone

    private var color: Color {
        switch tone {
        case .good: return Brand.success
        case .neutral: return Color.secondary
        case .warning: return Brand.warning
        case .bad: return Brand.danger
        }
    }

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

// MARK: - logs

/// "Loglar — <container>": the end of its log, filtered, copied.
struct DeviceContainerLogsView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    let subject: ServerSubject
    let container: DeviceContainer

    @State private var logs: DeviceContainerLogs?
    @State private var loading = false
    @State private var loadError: String?
    @State private var tail = DeviceContainers.defaultTail
    @State private var query = ""

    init(subject: ServerSubject, container: DeviceContainer) {
        self.subject = subject
        self.container = container
    }

    private var shown: String { DeviceContainers.visibleLog(logs?.text ?? "", query: query) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 6) {
                if let error = loadError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                        .padding(.horizontal)
                }
                if logs?.truncated == true {
                    Text(DeviceContainers.logsTruncatedText).font(.caption).foregroundStyle(.secondary)
                        .padding(.horizontal)
                }
                ScrollViewReader { proxy in
                    ScrollView([.vertical, .horizontal]) {
                        VStack(alignment: .leading, spacing: 0) {
                            Text(shown)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(Brand.code)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: true, vertical: true)
                                .padding(10)
                            Color.clear.frame(height: 1).id("end")
                        }
                    }
                    .onChange(of: shown) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
                }
            }
            .background(Brand.background)
            .navigationTitle(DeviceContainers.logsTitle(container.name))
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: L.t("Bul"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L.t("Kapat")) { dismiss() }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Menu {
                        Picker(L.t("Satır"), selection: $tail) {
                            ForEach(DeviceContainers.tailChoices, id: \.self) { n in Text(L.f("{0} satır", n)).tag(n) }
                        }
                        Button { UIPasteboard.general.string = shown } label: {
                            Label(L.t("Kopyala"), systemImage: "doc.on.doc")
                        }
                        .disabled(shown.isEmpty)
                    } label: {
                        Label(L.t("Seçenekler"), systemImage: "ellipsis.circle")
                    }
                    if loading {
                        ProgressView()
                    } else {
                        Button { Task { await load() } } label: {
                            Label(L.t("Yenile"), systemImage: "arrow.clockwise")
                        }
                    }
                }
            }
            .task { await load() }
            .onChange(of: tail) { _, _ in Task { await load() } }
        }
    }

    private func load() async {
        if loading { return }
        guard let token = app.token else {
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
