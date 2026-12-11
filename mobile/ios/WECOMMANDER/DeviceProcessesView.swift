import SwiftUI
import CenterCore

// "<device> · Süreçler": the processes of an agent device, opened from its
// İzleme card (and the device's swipe action in Cihazlar). Read over the
// WECOMMANDER server every 5 seconds while the screen is on and the app is in
// the foreground; "Sonlandır" ends a process and its children after a
// confirmation (admin or owner). Same calls and wording as the Mac app
// (DeviceProcesses in CenterCore).

/// The device whose processes are shown (pushed onto İzleme's or Cihazlar's navigation).
struct ProcessesTarget: Hashable, Identifiable {
    let id: String
    let name: String
    /// The İzleme card's `canEndProcesses` (false: the agent is too old and "Sonlandır"
    /// is off); nil when opened from Cihazlar (the server refuses if needed).
    var agentCanEnd: Bool? = nil
}

@MainActor
final class DeviceProcessesModel: ObservableObject {
    let deviceId: String
    let deviceName: String

    @Published private(set) var list: DeviceProcessList?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var sort = DeviceProcessSort.cpu
    @Published var confirming: DeviceProcess?
    /// The process being ended; every "Sonlandır" waits until the answer.
    @Published private(set) var endingId: String?
    @Published var message: (text: String, failed: Bool)?
    @Published private(set) var now = Date()

    private var loop: Task<Void, Never>?
    private var lastLoad = Date.distantPast
    private var credentials: () -> (GatewayClient, String)? = { nil }

    init(deviceId: String, deviceName: String) {
        self.deviceId = deviceId
        self.deviceName = deviceName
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
        if Date().timeIntervalSince(lastLoad) >= DeviceProcesses.refreshEvery { await load() }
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
        now = Date()
        defer { loading = false }
        do {
            list = try await gateway.deviceProcesses(token: token, deviceId: deviceId)
            loadError = nil
        } catch {
            loadError = DeviceProcesses.error(error)
            // A refusal (offline, failed, removed) makes the old list untrue; a network blip keeps it.
            if let g = error as? GatewayError, g.kind == .network {} else { list = nil }
        }
    }

    func askEnd(_ p: DeviceProcess) {
        guard p.canEnd, endingId == nil else { return }
        confirming = p
    }

    func end(_ p: DeviceProcess) {
        guard endingId == nil, let creds = credentials() else { return }
        let (gateway, token) = creds
        endingId = p.id
        let deviceId = self.deviceId
        Task {
            do {
                try await gateway.endDeviceProcess(token: token, deviceId: deviceId, process: p)
                message = (L.f("{0} (PID {1}) sonlandırıldı.", p.name, p.pid), false)
            } catch {
                message = (L.f("{0} sonlandırılamadı: {1}", p.name, DeviceProcesses.error(error)), true)
            }
            endingId = nil
            await load()
        }
    }
}

struct DeviceProcessesView: View {
    @EnvironmentObject var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model: DeviceProcessesModel
    @State private var query = ""
    private let agentCanEnd: Bool?

    init(target: ProcessesTarget) {
        _model = StateObject(wrappedValue: DeviceProcessesModel(deviceId: target.id, deviceName: target.name))
        agentCanEnd = target.agentCanEnd
    }

    /// The role allows ending processes.
    private var roleCanEnd: Bool { DeviceProcesses.canEnd(role: app.me?.role) }
    /// The agent is known to be too old to end a process safely (opened from İzleme).
    private var agentTooOld: Bool { DeviceProcesses.agentTooOld(agentCanEnd) }
    /// "Sonlandır" can be used at all.
    private var canEnd: Bool { DeviceProcesses.endAllowed(role: app.me?.role, agentCanEnd: agentCanEnd) }
    private var shown: [DeviceProcess] { DeviceProcesses.visible(model.list?.items ?? [], sort: model.sort, query: query) }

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
            if agentTooOld {
                Label(DeviceProcesses.agentTooOldText, systemImage: "info.circle")
                    .font(.footnote).foregroundStyle(Brand.warning)
            }
            Picker(L.t("Sırala"), selection: $model.sort) {
                ForEach(DeviceProcessSort.allCases, id: \.self) { s in Text(s.title).tag(s) }
            }
            .pickerStyle(.segmented)
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            if let list = model.list {
                Text(DeviceProcesses.countText(shown: shown.count, total: list.items.count) + " · " + L.t("Canlı · 5 saniyede bir"))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
                if shown.isEmpty {
                    Text(L.t("Eşleşen süreç yok.")).foregroundStyle(.secondary)
                }
                ForEach(shown) { p in
                    ProcessRow(process: p, now: model.now)
                        .brandRow()
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if canEnd && p.canEnd {
                                // Not role .destructive: that would animate the row away before the confirmation.
                                Button(L.t("Sonlandır")) { model.askEnd(p) }
                                    .tint(Brand.danger)
                                    .disabled(model.endingId != nil)
                            }
                        }
                        .contextMenu {
                            if canEnd && p.canEnd {
                                Button(L.t("Sonlandır"), role: .destructive) { model.askEnd(p) }
                                    .disabled(model.endingId != nil)
                            }
                        }
                }
            } else if model.loadError == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("Süreçler okunuyor…")).foregroundStyle(.secondary)
                }
            }
            if !roleCanEnd {
                Text(L.t("Süreçleri yalnız sahip ve yöneticiler sonlandırabilir."))
                    .font(.footnote).foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
            }
        }
        .brandScreen()
        .navigationTitle(DeviceProcesses.title(device: model.deviceName))
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: L.t("Ara (ad, kullanıcı, PID)"))
        .refreshable { await model.load() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if model.loading || model.endingId != nil {
                    ProgressView()
                } else {
                    Button { Task { await model.load() } } label: {
                        Label(L.t("Yenile"), systemImage: "arrow.clockwise")
                    }
                }
            }
        }
        .alert(model.confirming.map { DeviceProcesses.confirmText($0) } ?? "",
               isPresented: Binding(get: { model.confirming != nil }, set: { if !$0 { model.confirming = nil } }),
               presenting: model.confirming) { p in
            Button(L.t("Sonlandır"), role: .destructive) { model.end(p) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { _ in
            Text(L.t("Süreç ve başlattığı alt süreçler hemen kapanır; kaydedilmemiş işleri kaybolabilir."))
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
}

/// One process: name and the numbers; PID, user and start under it.
private struct ProcessRow: View {
    let process: DeviceProcess
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(process.name).font(.body.weight(.semibold)).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                Text(DeviceProcesses.cpuText(process.cpu))
                    .font(.callout.monospacedDigit().weight(.semibold))
                    .foregroundStyle(cpuColor)
                Text(DeviceProcesses.memoryText(process.memory))
                    .font(.callout.monospacedDigit())
                    .frame(minWidth: 64, alignment: .trailing)
            }
            Text(details).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var details: String {
        [
            "PID " + String(process.pid),
            process.user,
            L.f("Başlangıç: {0}", DeviceProcesses.startedText(process.startTime, now: now)),
        ].compactMap { $0 }.joined(separator: "  ·  ")
    }

    private var cpuColor: Color {
        switch FleetMath.level(process.cpu) {
        case .danger: return Brand.danger
        case .warning: return Brand.warning
        case .normal: return Color.primary
        }
    }
}
