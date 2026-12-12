import SwiftUI
import UIKit
import CenterCore

// "Servisler — <device>": the services of an agent device (systemd on Linux, the
// Service Control Manager on Windows), opened from
// its İzleme card (and the device's swipe action in Cihazlar), next to Süreçler
// and Konteynerler. Read over the WECOMMANDER server every 5 seconds while the
// screen is on and the app is in the foreground; "Loglar" shows a service's
// journal (a Windows service's Event Log lines) and "Başlat" / "Durdur" / "Yeniden başlat" / "Açılışta başlat(ma)"
// ask first (admin or owner, and an agent with root or passwordless sudo). Same
// calls and wording as the Mac app (DeviceServices in CenterCore). The same
// screen serves a shared SSH server (İzleme's SSH cards): routes under
// /api/ssh-targets/{target_id} ("Loglar" included) and no actions when it is
// shared read-only.

/// The device or shared SSH server whose services are shown (pushed onto İzleme's or Cihazlar's navigation).
struct ServicesTarget: Hashable, Identifiable {
    let subject: ServerSubject
    var id: String { subject.key }
    var name: String { subject.name }

    init(subject: ServerSubject) { self.subject = subject }

    /// An agent device; its platform tells a Windows one.
    init(id: String, name: String, platform: String? = nil) { subject = .device(id: id, name: name, platform: platform) }
}

@MainActor
final class DeviceServicesModel: ObservableObject {
    /// The agent device or shared SSH server; its read-only flag comes from /api/ssh-targets.
    @Published private(set) var subject: ServerSubject
    var deviceName: String { subject.name }

    @Published private(set) var list: DeviceServiceList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    /// The agent refused the whole list (no systemd, not Linux): shown as the empty state.
    @Published private(set) var unavailable: String?
    @Published var confirming: DeviceServiceActionRequest?
    /// The unit an action runs on; every action waits until the answer.
    @Published private(set) var actingId: String?
    @Published var message: (text: String, failed: Bool)?

    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast
    private(set) var credentials: () -> (GatewayClient, String)? = { nil }
    private(set) var role: () -> String? = { nil }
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
        role = { [weak model] in model?.me?.role }
    }

    /// The actions the row offers: the role, the agent's privilege, the unit and a read-only SSH server decide.
    /// A Windows device: its platform says so, or its list does (start types and wording differ).
    var isWindows: Bool { subject.isWindows || list?.isWindows == true }

    func actions(for s: DeviceService) -> [DeviceServiceAction] {
        DeviceServices.actions(for: s, privilege: list?.privilege ?? "", role: role(), subject: subject)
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
        if Date().timeIntervalSince(lastLoad) >= DeviceServices.refreshEvery { await load() }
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
            list = try await gateway.services(token: token, subject: subject)
            loadError = nil
            unavailable = nil
        } catch {
            if DeviceServices.isEmptyState(error) {
                unavailable = DeviceServices.error(error, subject: subject)
                loadError = nil
                list = nil
                return
            }
            loadError = DeviceServices.error(error, subject: subject)
            // A refusal (offline, removed) makes the old list untrue; a network blip keeps it.
            if let g = error as? GatewayError, g.kind == .network {} else { list = nil }
        }
    }

    func ask(_ s: DeviceService, _ action: DeviceServiceAction) {
        guard actingId == nil, actions(for: s).contains(action) else { return }
        confirming = DeviceServiceActionRequest(service: s, action: action, windows: isWindows)
    }

    func run(_ request: DeviceServiceActionRequest) {
        guard actingId == nil, let creds = credentials() else { return }
        let (gateway, token) = creds
        let s = request.service
        actingId = s.id
        let subject = self.subject
        Task {
            do {
                let result = try await gateway.serviceAction(token: token, subject: subject,
                                                             service: s, action: request.action)
                let text = DeviceServices.doneText(result, windows: request.windows)
                message = (text, false)
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 6_000_000_000)
                    if self?.message?.text == text { self?.message = nil }
                }
            } catch {
                message = (s.unit + ": " + DeviceServices.error(error, subject: subject), true)
                // Shared read-only after all: the actions go away.
                if DeviceContainers.isReadonlyRefusal(error) { self.subject = self.subject.withReadonly(true) }
            }
            actingId = nil
            await load()
        }
    }
}

struct DeviceServicesView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: DeviceServicesModel
    /// The service whose journal is open.
    @State private var logsFor: DeviceService?
    @State private var filter = DeviceServiceFilter.all
    @State private var query = ""

    init(target: ServicesTarget) {
        _model = StateObject(wrappedValue: DeviceServicesModel(subject: target.subject))
    }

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
                if list.privilege.isEmpty && model.subject.canChange && DeviceServices.canAct(role: app.me?.role) {
                    Label(DeviceServices.subjectNoPrivilegeText(model.subject, windows: model.isWindows), systemImage: "lock")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if list.truncated {
                    Label(DeviceServices.truncatedText, systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                }
                Picker(L.t("Durum"), selection: $filter) {
                    ForEach(DeviceServiceFilter.allCases) { f in Text(f.title).tag(f) }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                let rows = DeviceServices.visible(list.items, filter: filter, query: query)
                if list.items.isEmpty {
                    Text(DeviceServices.subjectEmptyText(model.subject)).foregroundStyle(.secondary)
                } else if rows.isEmpty {
                    Text(DeviceServices.noMatchText).foregroundStyle(.secondary)
                }
                ForEach(rows) { s in
                    row(s)
                }
            } else if model.loadError == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(DeviceServices.loadingText).foregroundStyle(.secondary)
                }
            }
        }
        .brandScreen()
        .navigationTitle(DeviceServices.title(device: model.deviceName))
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: DeviceServices.searchPrompt)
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
            Button(r.buttonTitle, role: !r.action.isDestructive ? ButtonRole?.none : ButtonRole.destructive) { model.run(r) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { r in
            Text(r.text)
        }
        .sheet(item: $logsFor) { s in
            DeviceServiceLogsView(subject: model.subject, service: s)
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

    /// "12 çalışıyor · 140 servis", the failed count, the time of the reading.
    @ViewBuilder
    private var summary: some View {
        if let list = model.list {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(DeviceServices.summaryText(list.summary)).foregroundStyle(.secondary)
                    if let failed = DeviceServices.summaryFailed(list.summary) {
                        Text(failed).fontWeight(.semibold).foregroundStyle(Brand.danger)
                    }
                }
                .font(.caption.monospacedDigit())
                Text([DeviceServices.observedText(list.observedAt), L.t("Canlı · 5 saniyede bir")]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.caption2).foregroundStyle(.secondary)
            }
            .listRowBackground(Color.clear)
        }
    }

    private func row(_ s: DeviceService) -> some View {
        let actions = model.actions(for: s)
        let windows = model.isWindows
        return ServiceRow(service: s, busy: model.actingId == s.id, windows: windows)
            .brandRow()
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                // Not role .destructive: that would animate the row away before the confirmation.
                ForEach(actions, id: \.self) { a in
                    Button(a.title(windows: windows)) { model.ask(s, a) }
                        .tint(tint(a))
                        .disabled(model.actingId != nil)
                }
                Button(L.t("Loglar")) { logsFor = s }
                    .tint(Brand.surfaceHigh)
            }
            .contextMenu {
                Button { logsFor = s } label: { Label(L.t("Loglar"), systemImage: "doc.plaintext") }
                ForEach(actions, id: \.self) { a in
                    Button(role: !a.isDestructive ? ButtonRole?.none : ButtonRole.destructive) { model.ask(s, a) } label: {
                        Label(a.title(windows: windows), systemImage: icon(a))
                    }
                    .disabled(model.actingId != nil)
                }
            }
    }

    private func tint(_ a: DeviceServiceAction) -> Color {
        switch a {
        case .start, .enable: return Brand.success
        case .stop, .disable: return Brand.danger
        case .restart: return Brand.warning
        }
    }

    private func icon(_ a: DeviceServiceAction) -> String {
        switch a {
        case .start: return "play"
        case .stop: return "stop"
        case .restart: return "arrow.clockwise"
        case .enable: return "power"
        case .disable: return "poweroff"
        }
    }
}

/// One service: name and badges, the description, PID, memory, since and restarts.
private struct ServiceRow: View {
    let service: DeviceService
    let busy: Bool
    /// A Windows device: the start type in its words, never "Maskeli".
    let windows: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(service.shortName).font(.body.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if busy { ProgressView().controlSize(.small) }
                ServiceBadge(text: DeviceServices.stateText(service), tone: DeviceServices.stateTone(service))
            }
            if !service.description.isEmpty {
                Text(service.description).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            }
            let boot = DeviceServices.bootText(service.unitFileState, windows: windows)
            if boot != nil || service.isProtected {
                HStack(spacing: 6) {
                    if let boot {
                        ServiceBadge(text: boot, tone: DeviceServices.bootTone(service.unitFileState, windows: windows))
                    }
                    if service.isProtected {
                        ServiceBadge(text: DeviceServices.protectedText, tone: .neutral)
                    }
                }
            }
            let detail = DeviceServices.detailText(service, now: Date())
            if !detail.isEmpty {
                Text(detail).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(2).truncationMode(.tail)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

private struct ServiceBadge: View {
    let text: String
    let tone: DeviceServiceTone

    private var color: Color {
        switch tone {
        case .good: return Brand.success
        case .goodMuted: return Brand.success.opacity(0.6)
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

/// "Loglar — <unit>": the service's journal (a Windows service's Event Log lines, "Olay Günlüğü — <name>")
/// for a time window and level, filtered, copied.
struct DeviceServiceLogsView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.dismiss) private var dismiss
    let subject: ServerSubject
    let service: DeviceService

    @State private var logs: DeviceServiceLogs?
    @State private var loading = false
    @State private var loadError: String?
    @State private var window = DeviceServices.defaultWindow
    @State private var level = DeviceServiceLogLevel.all
    @State private var query = ""

    init(subject: ServerSubject, service: DeviceService) {
        self.subject = subject
        self.service = service
    }

    private var shown: [DeviceServiceLogEntry] { DeviceServices.filterEntries(logs?.entries ?? [], query: query) }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 6) {
                if let subtitle = DeviceServices.logsSubtitle(service.unit, platform: DeviceServices.logsPlatform(subject)) {
                    Text(subtitle).font(.caption).foregroundStyle(.secondary).padding(.horizontal)
                }
                if let error = loadError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                        .padding(.horizontal)
                }
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            if let logs {
                                ForEach(logs.repeated) { r in
                                    Text(DeviceServices.repeatText(r)).font(.caption2).foregroundStyle(Brand.warning)
                                        .lineLimit(2)
                                }
                                if logs.truncated {
                                    Text(DeviceServices.logsTruncatedText).font(.caption2).foregroundStyle(.secondary)
                                }
                                ForEach(Array(logs.limitations.enumerated()), id: \.offset) { item in
                                    Text(item.element).font(.caption2).foregroundStyle(.secondary)
                                }
                                if shown.isEmpty {
                                    Text(DeviceServices.logsEmptyText).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            ForEach(shown) { e in
                                ServiceLogLine(entry: e)
                            }
                            Color.clear.frame(height: 1).id("end")
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .onChange(of: shown) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
                }
            }
            .background(Brand.background)
            .navigationTitle(DeviceServices.logsTitle(service.unit, platform: DeviceServices.logsPlatform(subject)))
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: L.t("Bul"))
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L.t("Kapat")) { dismiss() }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Menu {
                        Picker(L.t("Zaman aralığı"), selection: $window) {
                            ForEach(DeviceServices.windowChoices, id: \.self) { m in Text(DeviceServices.windowText(m)).tag(m) }
                        }
                        Picker(L.t("Düzey"), selection: $level) {
                            ForEach(DeviceServiceLogLevel.allCases) { l in Text(l.title).tag(l) }
                        }
                        Button { UIPasteboard.general.string = DeviceServices.copyText(shown) } label: {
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
            .onChange(of: window) { _, _ in Task { await load() } }
            .onChange(of: level) { _, _ in Task { await load() } }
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
            logs = try await app.gateway.serviceLogs(token: token, subject: subject, unit: service.unit,
                                                     sinceMinutes: window, level: level)
            loadError = nil
        } catch {
            // 422: the agent's own words (system logs turned off) shown as they are.
            loadError = DeviceServices.error(error, subject: subject)
            logs = nil
        }
    }
}

/// One journal line: the local time, then the message in its level's colour.
private struct ServiceLogLine: View {
    let entry: DeviceServiceLogEntry

    private var color: Color {
        switch DeviceServices.levelTone(entry.level) {
        case .bad: return Brand.danger
        case .warning: return Brand.warning
        default: return Brand.code
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(DeviceServices.logTimeText(entry.time))
                .foregroundStyle(.secondary)
                .fixedSize()
            Text(entry.message)
                .foregroundStyle(color)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(.caption2, design: .monospaced))
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
