import AppKit
import CenterCore
import SwiftUI

// "Öneriler" (P6b, INF-23): the AI's remediation proposals, opened from Onaylar
// and from a notification about a proposal. A list with state badges (pending
// ones first) and the chips Onay bekleyen / Süren / Biten / Tümü; on the right
// the selected proposal: target, linked alert, diagnosis, risk, every step (tool
// in words, arguments, why, and once it ran its result), the verification
// checks and the expiry. Onayla first shows every step and then sends the
// stepsHash of exactly the detail on screen; Reddet takes an optional reason;
// İptal stops an approved or running proposal before its next step. Nothing
// runs without Onayla, also on a device with full trust. Read every 5 seconds
// while the window is open. Logic and texts: Remediations in CenterCore.
// One window for every device, and one per device opened from its İzleme card
// (GET /api/remediations?deviceId=…; no device-removal section there). Onayla
// shows only when the server says this person may approve (`canApprove`:
// admin); an operator sees Reddet and İptal.

@MainActor
enum RemediationsWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: RemediationsModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    /// `focus`: the proposal to select (a tapped notification). `deviceId` nil: every device;
    /// otherwise that agent device only (its İzleme card).
    @discardableResult
    static func show(app: AppModel, focus: String? = nil, deviceId: String? = nil, deviceName: String? = nil) -> NSWindow {
        let key = deviceId?.lowercased() ?? "all"
        if let window = windows[key], let model = models[key] {
            if let focus { model.filter = .all; model.select(focus) }
            model.refresh()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = RemediationsModel(app: app, deviceId: deviceId, deviceName: deviceName)
        let hosting = NSHostingController(rootView: RemediationsView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = m.title
        w.setContentSize(NSSize(width: 980, height: 680))
        w.contentMinSize = NSSize(width: 700, height: 440)
        WindowChrome.apply(w, hosting: hosting, id: "remediations")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderRemediations")
        let d = ServerWindowDelegate {
            RemediationsWindows.models[key]?.stop()
            RemediationsWindows.windows[key] = nil
            RemediationsWindows.models[key] = nil
            RemediationsWindows.delegates[key] = nil
        }
        w.delegate = d
        windows[key] = w
        models[key] = m
        delegates[key] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if let focus { m.select(focus) }
        m.start()
        return w
    }
}

@MainActor
final class RemediationsModel: ObservableObject {
    /// nil: every device; otherwise one agent device (its İzleme card).
    let deviceId: String?
    let deviceName: String?
    @Published private(set) var items: [RemediationProposal] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published var filter = RemediationFilter.all
    @Published private(set) var selectedId: String?
    @Published private(set) var detail: RemediationProposal?
    @Published private(set) var detailError: String?
    @Published private(set) var detailLoading = false
    /// Onayla / Reddet / İptal in flight.
    @Published private(set) var working = false
    @Published private(set) var actionError: String?
    @Published private(set) var actionDone: String?
    /// AI device-removal proposals (DeviceRemovals in CenterCore), shown above the list.
    @Published private(set) var removals = DeviceRemovalPage.empty
    /// The removal proposal whose decision is in flight.
    @Published private(set) var removalWorking: String?
    @Published private(set) var removalError: String?
    @Published private(set) var removalDone: String?

    private(set) weak var app: AppModel?
    private var timer: Timer?
    private var generation = 0
    private var detailGeneration = 0

    init(app: AppModel, deviceId: String? = nil, deviceName: String? = nil) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
    }

    var title: String { Remediations.title(deviceName: deviceId == nil ? nil : deviceName) }

    var now: Date { app?.now ?? Date() }
    var role: String? { app?.me?.role }

    var shown: [RemediationProposal] { Remediations.filter(items, filter, now: now) }

    func count(_ f: RemediationFilter) -> Int { Remediations.filter(items, f, now: now).count }

    func start() {
        refresh()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: Remediations.refreshEvery, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
    }

    func refresh() { Task { await load() } }

    func select(_ id: String?) {
        guard id != selectedId else { return }
        selectedId = id
        detail = nil
        detailError = nil
        actionError = nil
        actionDone = nil
        if id != nil { Task { await loadDetail() } }
    }

    func load() async {
        guard let app, let token = app.token else {
            error = L.t("Önce oturum aç.")
            return
        }
        generation += 1
        let mine = generation
        loading = true
        defer { if mine == generation { loading = false } }
        do {
            let list = try await app.gateway.remediations(token: token, deviceId: deviceId)
            guard mine == generation else { return }
            items = list.items
            loaded = true
            error = nil
            // One device's list must not reset the notices' memory of every proposal.
            if deviceId == nil { app.noteRemediations(list) }
        } catch {
            guard mine == generation else { return }
            self.error = Remediations.errorText(error)
            loaded = true
        }
        // The device-removal proposals belong to the window of every device.
        if deviceId == nil, let page = try? await app.gateway.deviceRemovals(token: token), mine == generation {
            removals = page
            app.noteRemovals(page)
        }
        // The open detail follows the run (steps and checks move while it runs).
        if let id = selectedId {
            let fresh = items.first(where: { $0.id == id })
            let moving = detail.map { Remediations.runningStates.contains($0.state) } ?? true
            if detail == nil || moving || fresh?.state != detail?.state { await loadDetail() }
        }
    }

    func loadDetail() async {
        guard let app, let token = app.token, let id = selectedId else { return }
        detailGeneration += 1
        let mine = detailGeneration
        detailLoading = true
        defer { if mine == detailGeneration { detailLoading = false } }
        do {
            let p = try await app.gateway.remediation(token: token, id: id)
            guard mine == detailGeneration, selectedId == id else { return }
            detail = p
            detailError = nil
        } catch {
            guard mine == detailGeneration, selectedId == id else { return }
            detailError = Remediations.errorText(error)
        }
    }

    /// Onayla with the stepsHash of `shown`: the detail the person confirmed, not a newer read.
    func approve(_ shown: RemediationProposal) {
        guard let hash = shown.stepsHash else { return }
        act(shown.id, done: L.t("Onaylandı; adımlar sırayla çalışıyor.")) { gateway, token in
            try await gateway.approveRemediation(token: token, id: shown.id, stepsHash: hash)
        }
    }

    func reject(_ id: String, reason: String) {
        act(id, done: L.t("Öneri reddedildi; hiçbir adım çalışmadı.")) { gateway, token in
            try await gateway.rejectRemediation(token: token, id: id, reason: reason)
        }
    }

    func cancel(_ id: String) {
        act(id, done: L.t("İptal edildi; sonraki adımlar çalışmayacak.")) { gateway, token in
            try await gateway.cancelRemediation(token: token, id: id)
        }
    }

    /// "Onayla ve kaldır", after the confirmation (an admin; the server re-checks that the device is offline).
    func approveRemoval(_ id: String) {
        actRemoval(id, done: DeviceRemovals.removedText) { gateway, token in
            try await gateway.approveDeviceRemoval(token: token, id: id)
        }
    }

    func rejectRemoval(_ id: String, reason: String) {
        actRemoval(id, done: DeviceRemovals.rejectedText) { gateway, token in
            try await gateway.rejectDeviceRemoval(token: token, id: id, reason: reason)
        }
    }

    private func actRemoval(_ id: String, done: String,
                            _ call: @escaping (GatewayClient, String) async throws -> DeviceRemovalItem) {
        guard let app, let token = app.token, removalWorking == nil else { return }
        removalWorking = id
        removalError = nil
        removalDone = nil
        Task {
            do {
                _ = try await call(app.gateway, token)
                removalDone = done
            } catch {
                removalError = DeviceRemovals.errorText(error)
            }
            removalWorking = nil
            await load()
        }
    }

    private func act(_ id: String, done: String,
                     _ call: @escaping (GatewayClient, String) async throws -> RemediationProposal) {
        guard let app, let token = app.token, !working else { return }
        working = true
        actionError = nil
        actionDone = nil
        Task {
            do {
                let p = try await call(app.gateway, token)
                if selectedId == id {
                    detail = p
                    detailError = nil
                }
                actionDone = done
            } catch {
                actionError = Remediations.errorText(error)
                // An expired / already decided / changed proposal: show what the server has now.
                await loadDetail()
            }
            working = false
            await load()
        }
    }
}

// MARK: - view

struct RemediationsView: View {
    @ObservedObject var model: RemediationsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let error = model.error {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            DeviceRemovalsSection(model: model)
            HSplitView {
                list.frame(minWidth: 320, idealWidth: 400)
                RemediationDetailView(model: model).frame(minWidth: 340, maxWidth: .infinity)
            }
        }
        .padding(12)
        .frame(minWidth: 700, maxWidth: .infinity, minHeight: 440, maxHeight: .infinity, alignment: .top)
        .navigationTitle(model.title)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(model.title).font(.title.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            Text(L.t("Yapay zekânın önerdiği düzeltmeler. Sen adımları görüp onaylamadan hiçbiri çalışmaz; cihaz tam yetkide olsa bile."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker(L.t("Göster"), selection: $model.filter) {
                ForEach(RemediationFilter.allCases) { f in
                    let n = model.count(f)
                    Text(f == .all || n == 0 ? f.title : "\(f.title) (\(n))").tag(f)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 560)
        }
    }

    @ViewBuilder
    private var list: some View {
        let shown = model.shown
        if !model.loaded {
            VStack {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else if shown.isEmpty {
            VStack(spacing: 8) {
                WCIcon(.check, size: 28).foregroundStyle(.secondary)
                Text(model.items.isEmpty ? L.t("Henüz düzeltme önerisi yok.") : L.t("Bu filtrede öneri yok."))
                    .foregroundStyle(.secondary).multilineTextAlignment(.center)
                Spacer()
            }
            .padding(.top, 30)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            List(selection: Binding(get: { model.selectedId }, set: { model.select($0) })) {
                ForEach(shown) { p in
                    RemediationRow(p: p, now: model.now).tag(p.id)
                }
            }
            .listStyle(.inset)
        }
    }
}

/// Pending AI device-removal proposals above the list: the device, when it was last seen and
/// the AI's reason, "Onayla ve kaldır" (admins only, after a confirmation) and "Reddet".
private struct DeviceRemovalsSection: View {
    @ObservedObject var model: RemediationsModel
    @State private var approveAsk: DeviceRemovalItem?
    @State private var rejecting: String?
    @State private var reason = ""

    var body: some View {
        let pending = model.removals.pending(now: model.now)
        if !pending.isEmpty || model.removalDone != nil || model.removalError != nil {
            VStack(alignment: .leading, spacing: 6) {
                if !pending.isEmpty {
                    Text(DeviceRemovals.sectionTitle).font(.headline)
                }
                if let error = model.removalError {
                    Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                } else if let done = model.removalDone {
                    Text(done).font(.callout).foregroundStyle(.secondary)
                }
                ForEach(pending) { item in row(item) }
            }
            .alert(approveAsk.map(DeviceRemovals.confirmTitle) ?? "", isPresented: Binding(
                get: { approveAsk != nil }, set: { if !$0 { approveAsk = nil } }), presenting: approveAsk) { item in
                Button(DeviceRemovals.approveButton, role: .destructive) { model.approveRemoval(item.id); approveAsk = nil }
                Button(L.t("Vazgeç"), role: .cancel) { approveAsk = nil }
            } message: { _ in
                Text(DeviceRemovals.confirmText)
            }
        }
    }

    private func row(_ item: DeviceRemovalItem) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                RemediationBadge(text: Remediations.stateText("PROPOSED"), tone: .warning)
                Text(item.name).fontWeight(.medium).lineLimit(1)
                Spacer(minLength: 4)
                Text(item.online ? L.t("Çevrimiçi") : DeviceRemovals.lastSeenText(item, now: model.now))
                    .font(.caption).foregroundStyle(item.online ? .orange : .secondary)
            }
            if !item.reason.isEmpty {
                Text(item.reason).font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if rejecting == item.id {
                HStack {
                    TextField(L.t("Gerekçe (isteğe bağlı)"), text: $reason).textFieldStyle(.roundedBorder)
                    Button(L.t("Evet, reddet")) {
                        model.rejectRemoval(item.id, reason: reason)
                        rejecting = nil
                        reason = ""
                    }
                    .buttonStyle(.borderedProminent).tint(.red)
                    Button(L.t("Vazgeç")) { rejecting = nil; reason = "" }
                }
            } else {
                HStack {
                    if model.removals.canApprove {
                        Button(DeviceRemovals.approveButton) { approveAsk = item }
                            .buttonStyle(.borderedProminent).tint(.red)
                    }
                    Button(DeviceRemovals.rejectButton) { rejecting = item.id; reason = "" }
                    if model.removalWorking == item.id { ProgressView().controlSize(.small) }
                    if !model.removals.canApprove {
                        Text(DeviceRemovals.adminOnlyText).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .disabled(model.removalWorking != nil)
        .padding(10)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.orange.opacity(0.5)))
    }
}

/// The colour of a proposal's or a step's tone.
enum RemediationColors {
    static func color(_ tone: Remediations.Tone) -> Color {
        switch tone {
        case .success: return .green
        case .failure: return .red
        case .warning: return .orange
        case .pending: return .accentColor
        case .progress: return .blue
        case .neutral: return .secondary
        }
    }
}

struct RemediationBadge: View {
    let text: String
    let tone: Remediations.Tone

    var body: some View {
        let color = RemediationColors.color(tone)
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

private struct RemediationRow: View {
    let p: RemediationProposal
    let now: Date

    var body: some View {
        let state = p.effectiveState(now: now)
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                RemediationBadge(text: Remediations.stateText(state), tone: Remediations.tone(state))
                Text(p.title).fontWeight(.medium).lineLimit(1)
                Spacer(minLength: 4)
                Text(ApprovedOperations.timeText(p.createdAt, now: now))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            HStack(spacing: 4) {
                Text(Remediations.targetText(p))
                Text("·")
                Text(Remediations.riskText(p.risk)).foregroundStyle(RemediationColors.color(Remediations.riskTone(p.risk)))
                if !p.createdBy.isEmpty {
                    Text("·")
                    Text(p.createdBy).truncationMode(.middle)
                }
            }
            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            if p.isPending(now: now), let at = p.expiresAt {
                Text(L.f("Onay için kalan süre: {0}", Texts.remaining(at, now: now)))
                    .font(.caption).foregroundStyle(Color.accentColor)
            }
            if Remediations.isWarning(state), let warning = Remediations.warning(state) {
                Label { Text(warning) } icon: { WCIcon(.warning, size: 12) }
                    .font(.caption).foregroundStyle(.orange).lineLimit(2)
            }
        }
        .padding(.vertical, 3)
    }
}

private struct RemediationDetailView: View {
    @ObservedObject var model: RemediationsModel
    /// The detail the person is confirming: Onayla sends its stepsHash.
    @State private var approveAsk: RemediationProposal?
    @State private var rejecting = false
    @State private var reason = ""
    @State private var cancelAsk = false

    var body: some View {
        Group {
            if let p = model.detail ?? model.items.first(where: { $0.id == model.selectedId }) {
                content(p)
            } else {
                VStack {
                    Text(L.t("Ayrıntılarını görmek için bir öneri seç.")).foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.top, 30)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onChange(of: model.selectedId) { _ in
            approveAsk = nil
            rejecting = false
            reason = ""
            cancelAsk = false
        }
        .alert(approveAsk.map(Remediations.approvalTitle) ?? "", isPresented: Binding(
            get: { approveAsk != nil }, set: { if !$0 { approveAsk = nil } }), presenting: approveAsk) { p in
            Button(L.t("Onayla")) { model.approve(p); approveAsk = nil }
            Button(L.t("Vazgeç"), role: .cancel) { approveAsk = nil }
        } message: { p in
            Text(Remediations.approvalSteps(p) + "\n\n" + Remediations.approvalNote)
        }
        .alert(L.t("Öneri iptal edilsin mi?"), isPresented: $cancelAsk) {
            Button(L.t("Evet, iptal et"), role: .destructive) {
                if let id = model.selectedId { model.cancel(id) }
            }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(L.t("Şu an çalışan adım biter; sonraki adımlar çalışmaz. Çalışmış adımlar geri alınmaz."))
        }
    }

    private func content(_ p: RemediationProposal) -> some View {
        let now = model.now
        let state = p.effectiveState(now: now)
        return ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    RemediationBadge(text: Remediations.stateText(state), tone: Remediations.tone(state))
                    RemediationBadge(text: Remediations.riskText(p.risk), tone: Remediations.riskTone(p.risk))
                    Spacer(minLength: 4)
                    if model.detailLoading || model.working { ProgressView().controlSize(.small) }
                }
                Text(p.title).font(.title3.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                if let warning = Remediations.warning(state) {
                    ServerNotice(title: nil, text: warning, kind: noticeKind(state))
                }
                if let error = model.detailError {
                    ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"),
                                 action: { Task { await model.loadDetail() } })
                }
                if let error = model.actionError {
                    ServerNotice(title: nil, text: error, kind: .error)
                }
                if let done = model.actionDone {
                    ServerNotice(title: nil, text: done, kind: .success)
                }
                actions(p, state: state)
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                    row(L.t("Hedef"), Remediations.targetText(p))
                    row(L.t("Durum"), Remediations.stateText(state) + (Remediations.progressText(p).map { " · " + $0 } ?? ""))
                    row(L.t("Öneren"), p.createdBy.isEmpty ? "–" : p.createdBy)
                    row(L.t("Oluşturuldu"), ApprovedOperations.fullTimeText(p.createdAt))
                    if state == "PROPOSED" {
                        row(L.t("Onay için kalan süre"), Remediations.expiryText(p, now: now))
                    }
                    row(L.t("Geçerlilik sonu"), ApprovedOperations.fullTimeText(p.expiresAt))
                    if let by = p.decidedBy { row(L.t("Karar veren"), by) }
                    if let reason = p.decisionReason { row(L.t("Gerekçe"), reason) }
                    if p.startedAt != nil { row(L.t("Başladı"), ApprovedOperations.fullTimeText(p.startedAt)) }
                    if p.finishedAt != nil { row(L.t("Bitiş"), ApprovedOperations.fullTimeText(p.finishedAt)) }
                    if let error = p.error { row(L.t("Hata"), error) }
                    row(L.t("Öneri kimliği"), p.id, mono: true)
                }
                if let alertId = p.alertId {
                    HStack(spacing: 8) {
                        Text(L.t("Bağlı alarm")).foregroundStyle(.secondary)
                        Text(String(alertId.prefix(8))).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                        Button(L.t("Alarmlar'da aç")) { model.app?.showAlerts?() }.controlSize(.small)
                    }
                }
                if !p.diagnosis.isEmpty {
                    Text(L.t("Teşhis")).font(.headline)
                    Text(p.diagnosis).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                if p.isDetail {
                    Text(L.t("Adımlar")).font(.headline)
                    ForEach(p.steps) { step in RemediationStepView(step: step) }
                    if !p.verify.isEmpty {
                        Text(L.t("Doğrulama")).font(.headline)
                        if let wait = Remediations.waitText(p.waitSeconds) {
                            Text(wait).font(.caption).foregroundStyle(.secondary)
                        }
                        ForEach(p.verify) { check in RemediationCheckView(check: check) }
                    }
                } else if model.detailLoading {
                    HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                }
                if let message = p.message {
                    Text(message).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func noticeKind(_ state: String) -> ServerManagementModel.Kind {
        if state == "FAILED" { return .error }
        return Remediations.isWarning(state) ? .warning : .info
    }

    @ViewBuilder
    private func actions(_ p: RemediationProposal, state: String) -> some View {
        let now = model.now
        let role = model.role
        if rejecting && Remediations.canReject(p, role: role, now: now) {
            VStack(alignment: .leading, spacing: 6) {
                TextField(L.t("Gerekçe (isteğe bağlı)"), text: $reason)
                    .textFieldStyle(.roundedBorder)
                HStack {
                    Button(L.t("Evet, reddet")) {
                        model.reject(p.id, reason: reason)
                        rejecting = false
                        reason = ""
                    }
                    .buttonStyle(.borderedProminent).tint(.red)
                    Button(L.t("Vazgeç")) { rejecting = false; reason = "" }
                }
            }
            .disabled(model.working)
        } else if Remediations.canReject(p, role: role, now: now) || Remediations.canCancel(p, role: role) {
            HStack {
                if Remediations.canReject(p, role: role, now: now) {
                    // Only a person the server lets approve (admin) sees Onayla: never a button that ends in a 403.
                    if p.viewerCanApprove {
                        Button(L.t("Onayla")) { approveAsk = p }
                            .buttonStyle(.borderedProminent)
                            .disabled(!Remediations.canApprove(p, role: role, now: now))
                            .help(L.t("Önce her adımı gösterir; onaylarsan yalnız bu adımlar çalışır."))
                    }
                    Button(L.t("Reddet")) { rejecting = true }
                }
                if Remediations.canCancel(p, role: role) {
                    Button(L.t("İptal")) { cancelAsk = true }
                        .help(L.t("Sonraki adım başlamadan durdurur."))
                }
            }
            .disabled(model.working)
            if !p.viewerCanApprove, Remediations.canReject(p, role: role, now: now) {
                Text(Remediations.adminOnlyText)
                    .font(.caption).foregroundStyle(.secondary)
            }
        } else if state == "PROPOSED", !Remediations.canDecide(role: role) {
            Text(L.t("Önerileri operatör ya da daha yüksek bir rol onaylar."))
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func row(_ label: String, _ value: String, mono: Bool = false) -> some View {
        GridRow {
            Text(label).foregroundStyle(.secondary).gridColumnAlignment(.trailing)
            Text(value)
                .font(mono ? .system(.callout, design: .monospaced) : .callout)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct RemediationStepView: View {
    let step: RemediationStep

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text("\(step.index + 1).").font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                Text(Remediations.toolText(step.tool)).font(.callout.weight(.semibold))
                if !step.risk.isEmpty {
                    RemediationBadge(text: Remediations.riskText(step.risk), tone: Remediations.riskTone(step.risk))
                }
                Spacer(minLength: 4)
                if let result = step.result {
                    RemediationBadge(text: Remediations.stepStateText(result.state), tone: Remediations.stepTone(result.state))
                }
            }
            if !step.args.isEmpty {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(step.args.enumerated()), id: \.offset) { _, arg in
                        Text("\(arg.key): \(arg.value)")
                    }
                }
                .font(.system(.caption, design: .monospaced))
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(6)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
            }
            if !step.why.isEmpty {
                Text(L.f("Neden: {0}", step.why)).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            if let error = step.result?.error {
                Text(error).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            if let warning = Remediations.stepWarning(step.result) {
                Label { Text(warning) } icon: { WCIcon(.warning, size: 12) }
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(8)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
    }
}

private struct RemediationCheckView: View {
    let check: RemediationCheck

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(Remediations.checkText(check.kind)).font(.callout.weight(.medium))
                Spacer(minLength: 4)
                if let ok = check.ok {
                    RemediationBadge(text: ok ? L.t("Geçti") : L.t("Geçmedi"), tone: ok ? .success : .failure)
                }
            }
            if !check.args.isEmpty {
                Text(Remediations.argsLine(check.args)).font(.system(.caption, design: .monospaced))
                    .foregroundStyle(.secondary).textSelection(.enabled)
            }
            if !check.expect.isEmpty {
                Text(L.f("Beklenen: {0}", Remediations.expectText(check.expect))).font(.caption).foregroundStyle(.secondary)
            }
            if let observed = check.observed {
                Text(L.f("Görülen: {0}", observed)).font(.caption)
                    .foregroundStyle(check.ok == false ? Color.red : Color.secondary).textSelection(.enabled)
            }
        }
        .padding(8)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
    }
}

// MARK: - operation journal

/// A device card's red "İşlem günlüğü bozuk" with "Günlüğü sıfırla" (operators and up; a dialog explains it first).
struct OperationJournalWarning: View {
    @ObservedObject var app: AppModel
    let deviceId: String
    let deviceName: String
    @State private var asking = false
    @State private var working = false
    @State private var failure: String?
    @State private var done = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                WCIcon(.warning, size: 13).foregroundStyle(.red)
                Text(Remediations.journalTitle).font(.caption.weight(.semibold)).foregroundStyle(.red)
                Spacer(minLength: 4)
                if working { ProgressView().controlSize(.small) }
                if !done && Remediations.canResetJournal(deviceId: deviceId, role: app.me?.role) {
                    Button(Remediations.journalButton) { asking = true }
                        .controlSize(.small)
                        .disabled(working)
                }
            }
            Text(done ? Remediations.journalDone : Remediations.journalText)
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let failure {
                Text(failure).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(8)
        .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
        .alert(Remediations.journalConfirmTitle, isPresented: $asking) {
            Button(Remediations.journalButton, role: .destructive) { reset() }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(deviceName + "\n\n" + Remediations.journalConfirmText)
        }
    }

    private func reset() {
        working = true
        failure = nil
        Task {
            do {
                try await app.resetOperationJournal(deviceId: deviceId)
                done = true
            } catch {
                failure = Remediations.journalErrorText(error)
            }
            working = false
        }
    }
}
