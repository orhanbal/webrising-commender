import SwiftUI
import UIKit
import CenterCore

// "Öneriler" (P6b, INF-23): the AI's remediation proposals, pushed from Onaylar
// (with the count of those waiting for a decision) and opened from a
// notification about one. The list has state badges, pending ones first, and
// the chips Onay bekleyen / Süren / Biten / Tümü; the detail shows the target,
// the linked alert, the diagnosis, the risk, every step (tool in words,
// arguments, why, and once it ran its result), the verification checks and the
// expiry. Onayla first lists every step, then asks for Face ID when that setting
// is on, and sends the stepsHash of exactly the detail on screen; Reddet takes an
// optional reason; İptal stops an approved or running proposal before its next
// step. Nothing runs without Onayla, also on a device with full trust. Same calls
// and wording as the Mac app (Remediations in CenterCore). Also opened from a
// device's İzleme card with that device's proposals only (?deviceId=). Onayla
// shows only when the server says this person may approve (`canApprove`:
// admin); an operator sees Reddet and İptal.

/// A proposal to open (a tapped notification).
struct RemediationTarget: Hashable, Identifiable {
    let id: String
}

/// Whose proposals are listed: every device (deviceId nil) or one agent device (its İzleme card).
struct RemediationsTarget: Hashable, Identifiable {
    let deviceId: String?
    let name: String?
    var id: String { deviceId ?? "all" }
}

@MainActor
final class PhoneRemediationsModel: ObservableObject {
    @Published private(set) var items: [RemediationProposal] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published var filter = RemediationFilter.all
    /// AI device-removal proposals (DeviceRemovals in CenterCore), shown above the list.
    @Published private(set) var removals = DeviceRemovalPage.empty
    /// The removal proposal whose decision is in flight.
    @Published private(set) var removalWorking: String?
    @Published private(set) var removalError: String?
    @Published private(set) var removalDone: String?

    private weak var app: AppModel?
    private var generation = 0
    /// nil: every device; otherwise one agent device.
    private(set) var deviceId: String?

    func attach(_ model: AppModel, deviceId: String? = nil) {
        app = model
        self.deviceId = deviceId
    }

    func shown(now: Date) -> [RemediationProposal] { Remediations.filter(items, filter, now: now) }

    func count(_ f: RemediationFilter, now: Date) -> Int { Remediations.filter(items, f, now: now).count }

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
        // The device-removal proposals belong to the list of every device.
        if deviceId == nil, let page = try? await app.gateway.deviceRemovals(token: token), mine == generation {
            removals = page
            app.noteRemovals(page)
        }
    }

    /// "Onayla ve kaldır" after the confirmation (and Face ID when that setting is on).
    func approveRemoval(_ item: DeviceRemovalItem) async {
        guard let app else { return }
        if app.confirmWithBiometrics, !(await Biometrics.confirm(DeviceRemovals.confirmTitle(item))) { return }
        await actRemoval(item.id, done: DeviceRemovals.removedText) { gateway, token in
            try await gateway.approveDeviceRemoval(token: token, id: item.id)
        }
    }

    func rejectRemoval(_ id: String, reason: String) async {
        await actRemoval(id, done: DeviceRemovals.rejectedText) { gateway, token in
            try await gateway.rejectDeviceRemoval(token: token, id: id, reason: reason)
        }
    }

    private func actRemoval(_ id: String, done: String,
                            _ call: (GatewayClient, String) async throws -> DeviceRemovalItem) async {
        guard let app, let token = app.token, removalWorking == nil else { return }
        removalWorking = id
        removalError = nil
        removalDone = nil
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

/// The colour of a proposal's or a step's tone.
enum PhoneRemediationColors {
    static func color(_ tone: Remediations.Tone) -> Color {
        switch tone {
        case .success: return Brand.success
        case .failure: return Brand.danger
        case .warning: return Color.orange
        case .pending: return Brand.accent
        case .progress: return Color.blue
        case .neutral: return Color.secondary
        }
    }
}

struct PhoneRemediationBadge: View {
    let text: String
    let tone: Remediations.Tone

    var body: some View {
        let color = PhoneRemediationColors.color(tone)
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(color.opacity(0.16), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

/// Onaylar → Öneriler, with the count of proposals waiting for a decision.
struct RemediationsEntryLabel: View {
    let pending: Int

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "wand.and.stars").foregroundStyle(Brand.accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(L.t("Öneriler"))
                Text(pending > 0 ? L.f("{0} düzeltme önerisi onayını bekliyor.", pending)
                                 : L.t("Yapay zekânın önerdiği düzeltmeler; sen onaylamadan çalışmaz."))
                    .font(.caption).foregroundStyle(pending > 0 ? Brand.accent : Color.secondary)
            }
            Spacer(minLength: 0)
            if pending > 0 {
                Text("\(pending)").font(.caption.weight(.bold)).foregroundStyle(Color.black)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Brand.accent, in: Capsule())
            }
        }
    }
}

struct PhoneRemediationsView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model = PhoneRemediationsModel()
    let target: RemediationsTarget

    /// Every device (Onaylar), or one agent device from its İzleme card.
    init(target: RemediationsTarget = RemediationsTarget(deviceId: nil, name: nil)) {
        self.target = target
    }

    var body: some View {
        let now = app.now
        List {
            Section {
                Picker(L.t("Göster"), selection: $model.filter) {
                    ForEach(RemediationFilter.allCases) { f in
                        let n = model.count(f, now: now)
                        Text(f == .all || n == 0 ? f.title : "\(f.title) (\(n))").tag(f)
                    }
                }
                .pickerStyle(.menu)
                if let error = model.error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
            } footer: {
                Text(L.t("Yapay zekânın önerdiği düzeltmeler. Sen adımları görüp onaylamadan hiçbiri çalışmaz; cihaz tam yetkide olsa bile."))
            }
            .brandRow()
            PhoneDeviceRemovalsSection(model: model, now: now)
            let shown = model.shown(now: now)
            if !model.loaded {
                HStack(spacing: 8) { ProgressView(); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                    .brandRow()
            } else if shown.isEmpty {
                Text(model.items.isEmpty ? L.t("Henüz düzeltme önerisi yok.") : L.t("Bu filtrede öneri yok."))
                    .foregroundStyle(.secondary)
                    .brandRow()
            } else {
                Section {
                    ForEach(shown) { p in
                        NavigationLink {
                            PhoneRemediationDetailView(id: p.id, initial: p)
                        } label: {
                            PhoneRemediationRow(p: p, now: now)
                        }
                        .brandRow()
                    }
                }
            }
        }
        .navigationTitle(Remediations.title(deviceName: target.deviceId == nil ? nil : target.name))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .refreshable { await model.load() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if model.loading { ProgressView() }
            }
        }
        .task {
            model.attach(app, deviceId: target.deviceId)
            // Read now and every few seconds while on screen (the task ends when the screen goes).
            while !Task.isCancelled {
                await model.load()
                try? await Task.sleep(nanoseconds: UInt64(Remediations.refreshEvery * 2 * 1_000_000_000))
            }
        }
    }
}

/// Pending AI device-removal proposals: the device, when it was last seen and the AI's reason,
/// "Onayla ve kaldır" (admins only, after a confirmation) and "Reddet".
private struct PhoneDeviceRemovalsSection: View {
    @ObservedObject var model: PhoneRemediationsModel
    let now: Date
    @State private var approveAsk: DeviceRemovalItem?
    @State private var rejectAsk: DeviceRemovalItem?
    @State private var reason = ""

    var body: some View {
        let pending = model.removals.pending(now: now)
        if !pending.isEmpty || model.removalError != nil || model.removalDone != nil {
            Section {
                if let error = model.removalError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                        .brandRow()
                } else if let done = model.removalDone {
                    Text(done).font(.footnote).foregroundStyle(.secondary).brandRow()
                }
                ForEach(pending) { item in
                    row(item).brandRow()
                }
            } header: {
                if !pending.isEmpty { Text(DeviceRemovals.sectionTitle) }
            } footer: {
                if !pending.isEmpty && !model.removals.canApprove { Text(DeviceRemovals.adminOnlyText) }
            }
            .alert(approveAsk.map(DeviceRemovals.confirmTitle) ?? "", isPresented: Binding(
                get: { approveAsk != nil }, set: { if !$0 { approveAsk = nil } }), presenting: approveAsk) { item in
                Button(DeviceRemovals.approveButton, role: .destructive) {
                    approveAsk = nil
                    Task { await model.approveRemoval(item) }
                }
                Button(L.t("Vazgeç"), role: .cancel) { approveAsk = nil }
            } message: { _ in
                Text(DeviceRemovals.confirmText)
            }
            .alert(rejectAsk.map { L.f("{0} için kaldırma önerisi reddedilsin mi?", $0.name) } ?? "", isPresented: Binding(
                get: { rejectAsk != nil }, set: { if !$0 { rejectAsk = nil } }), presenting: rejectAsk) { item in
                TextField(L.t("Gerekçe (isteğe bağlı)"), text: $reason)
                Button(DeviceRemovals.rejectButton, role: .destructive) {
                    let text = reason
                    reason = ""
                    rejectAsk = nil
                    Task { await model.rejectRemoval(item.id, reason: text) }
                }
                Button(L.t("Vazgeç"), role: .cancel) { reason = ""; rejectAsk = nil }
            } message: { _ in
                Text(L.t("Öneri reddedilir; cihaz kaldırılmaz."))
            }
        }
    }

    private func row(_ item: DeviceRemovalItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(item.name).font(.headline).lineLimit(1)
                Spacer(minLength: 4)
                if model.removalWorking == item.id { ProgressView() }
            }
            Text(item.online ? L.t("Çevrimiçi") : DeviceRemovals.lastSeenText(item, now: now))
                .font(.caption).foregroundStyle(item.online ? Brand.warning : .secondary)
            if !item.reason.isEmpty {
                Text(item.reason).font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                if model.removals.canApprove {
                    Button(DeviceRemovals.approveButton, role: .destructive) { approveAsk = item }
                        .buttonStyle(.borderedProminent).tint(.red)
                }
                Button(DeviceRemovals.rejectButton) { reason = ""; rejectAsk = item }
                    .buttonStyle(.bordered)
            }
            .disabled(model.removalWorking != nil)
        }
        .padding(.vertical, 4)
    }
}

private struct PhoneRemediationRow: View {
    let p: RemediationProposal
    let now: Date

    var body: some View {
        let state = p.effectiveState(now: now)
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                PhoneRemediationBadge(text: Remediations.stateText(state), tone: Remediations.tone(state))
                Text(p.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                Spacer(minLength: 4)
                Text(ApprovedOperations.timeText(p.createdAt, now: now))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text("\(Remediations.targetText(p)) · \(Remediations.riskText(p.risk))")
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            if p.isPending(now: now), let at = p.expiresAt {
                Text(L.f("Onay için kalan süre: {0}", Texts.remaining(at, now: now)))
                    .font(.caption).foregroundStyle(Brand.accent)
            }
            if Remediations.isWarning(state), let warning = Remediations.warning(state) {
                Label(warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(Color.orange).lineLimit(3)
            }
        }
        .padding(.vertical, 2)
    }
}

/// One proposal: everything the person needs to decide, and the run's progress once approved.
struct PhoneRemediationDetailView: View {
    @EnvironmentObject var app: AppModel
    let id: String
    /// What the list had; replaced by the server's detail once it arrives.
    let initial: RemediationProposal?
    @State private var detail: RemediationProposal?
    @State private var error: String?
    @State private var loading = false
    @State private var working = false
    @State private var actionError: String?
    @State private var actionDone: String?
    /// The detail the person is confirming: Onayla sends its stepsHash.
    @State private var approveAsk: RemediationProposal?
    @State private var rejectAsk = false
    @State private var reason = ""
    @State private var cancelAsk = false

    var body: some View {
        let now = app.now
        let p = detail ?? initial
        List {
            if let p {
                content(p, now: now)
            } else if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                    .brandRow()
            } else {
                HStack(spacing: 8) { ProgressView(); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                    .brandRow()
            }
        }
        .navigationTitle(L.t("Öneri"))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .refreshable { await load() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if loading || working { ProgressView() }
            }
        }
        .task {
            // Read now and every few seconds while it waits or runs (steps and checks move).
            while !Task.isCancelled {
                await load()
                if let state = detail?.effectiveState(now: Date()), Remediations.finalStates.contains(state) { break }
                try? await Task.sleep(nanoseconds: UInt64(Remediations.refreshEvery * 1_000_000_000))
            }
        }
        .alert(approveAsk.map(Remediations.approvalTitle) ?? "", isPresented: Binding(
            get: { approveAsk != nil }, set: { if !$0 { approveAsk = nil } }), presenting: approveAsk) { shown in
            Button(L.t("Onayla")) {
                approveAsk = nil
                Task { await approve(shown) }
            }
            Button(L.t("Vazgeç"), role: .cancel) { approveAsk = nil }
        } message: { shown in
            Text(Remediations.approvalSteps(shown) + "\n\n" + Remediations.approvalNote)
        }
        .alert(L.t("Öneri reddedilsin mi?"), isPresented: $rejectAsk) {
            TextField(L.t("Gerekçe (isteğe bağlı)"), text: $reason)
            Button(L.t("Reddet"), role: .destructive) {
                let text = reason
                reason = ""
                Task { await act(done: L.t("Öneri reddedildi; hiçbir adım çalışmadı.")) { gateway, token in
                    try await gateway.rejectRemediation(token: token, id: id, reason: text)
                } }
            }
            Button(L.t("Vazgeç"), role: .cancel) { reason = "" }
        } message: {
            Text(L.t("Hiçbir adım çalışmaz. Yapay zekâ gerekirse yeni bir öneri yapabilir."))
        }
        .alert(L.t("Öneri iptal edilsin mi?"), isPresented: $cancelAsk) {
            Button(L.t("Evet, iptal et"), role: .destructive) {
                Task { await act(done: L.t("İptal edildi; sonraki adımlar çalışmayacak.")) { gateway, token in
                    try await gateway.cancelRemediation(token: token, id: id)
                } }
            }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(L.t("Şu an çalışan adım biter; sonraki adımlar çalışmaz. Çalışmış adımlar geri alınmaz."))
        }
    }

    @ViewBuilder
    private func content(_ p: RemediationProposal, now: Date) -> some View {
        let state = p.effectiveState(now: now)
        Section {
            HStack(spacing: 8) {
                PhoneRemediationBadge(text: Remediations.stateText(state), tone: Remediations.tone(state))
                PhoneRemediationBadge(text: Remediations.riskText(p.risk), tone: Remediations.riskTone(p.risk))
            }
            Text(p.title).font(.headline)
            if let warning = Remediations.warning(state) {
                Label(warning, systemImage: Remediations.isWarning(state) || state == "FAILED"
                      ? "exclamationmark.triangle.fill" : "info.circle")
                    .font(.footnote)
                    .foregroundStyle(state == "FAILED" ? Brand.danger : Remediations.isWarning(state) ? Color.orange : Color.secondary)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
            if let actionError {
                Label(actionError, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
            if let actionDone {
                Label(actionDone, systemImage: "checkmark.circle").font(.footnote).foregroundStyle(Brand.success)
            }
            actions(p, state: state, now: now)
        }
        .brandRow()
        Section {
            LabeledContent(L.t("Hedef"), value: Remediations.targetText(p))
            LabeledContent(L.t("Durum"), value: Remediations.stateText(state) + (Remediations.progressText(p).map { " · " + $0 } ?? ""))
            LabeledContent(L.t("Öneren"), value: p.createdBy.isEmpty ? "–" : p.createdBy)
            LabeledContent(L.t("Oluşturuldu"), value: ApprovedOperations.fullTimeText(p.createdAt))
            if state == "PROPOSED" {
                LabeledContent(L.t("Onay için kalan süre"), value: Remediations.expiryText(p, now: now))
            }
            LabeledContent(L.t("Geçerlilik sonu"), value: ApprovedOperations.fullTimeText(p.expiresAt))
            if let by = p.decidedBy { LabeledContent(L.t("Karar veren"), value: by) }
            if let reason = p.decisionReason { LabeledContent(L.t("Gerekçe"), value: reason) }
            if p.startedAt != nil { LabeledContent(L.t("Başladı"), value: ApprovedOperations.fullTimeText(p.startedAt)) }
            if p.finishedAt != nil { LabeledContent(L.t("Bitiş"), value: ApprovedOperations.fullTimeText(p.finishedAt)) }
            if let e = p.error { LabeledContent(L.t("Hata"), value: e) }
            if let alertId = p.alertId {
                Button {
                    Task { await app.openAlerts() }
                } label: {
                    LabeledContent(L.t("Bağlı alarm"), value: String(alertId.prefix(8)))
                }
            }
        }
        .brandRow()
        if !p.diagnosis.isEmpty {
            Section {
                Text(p.diagnosis).font(.callout).textSelection(.enabled)
            } header: {
                Text(L.t("Teşhis"))
            }
            .brandRow()
        }
        if p.isDetail {
            Section {
                ForEach(p.steps) { step in PhoneRemediationStepRow(step: step) }
            } header: {
                Text(L.t("Adımlar"))
            }
            .brandRow()
            if !p.verify.isEmpty {
                Section {
                    ForEach(p.verify) { check in PhoneRemediationCheckRow(check: check) }
                } header: {
                    Text(L.t("Doğrulama"))
                } footer: {
                    if let wait = Remediations.waitText(p.waitSeconds) { Text(wait) }
                }
                .brandRow()
            }
        }
        if let message = p.message {
            Section { Text(message).font(.footnote).foregroundStyle(.secondary) }
                .brandRow()
        }
    }

    @ViewBuilder
    private func actions(_ p: RemediationProposal, state: String, now: Date) -> some View {
        let role = app.me?.role
        if Remediations.canReject(p, role: role, now: now) {
            HStack(spacing: 12) {
                // Only a person the server lets approve (admin) sees Onayla: never a button that ends in a 403.
                if p.viewerCanApprove {
                    Button(L.t("Onayla")) { approveAsk = p }
                        .buttonStyle(.borderedProminent)
                        .disabled(working || !Remediations.canApprove(p, role: role, now: now))
                }
                Button(L.t("Reddet"), role: .destructive) { rejectAsk = true }
                    .buttonStyle(.bordered)
                    .disabled(working)
            }
            if !p.viewerCanApprove {
                Text(Remediations.adminOnlyText).font(.caption).foregroundStyle(.secondary)
            }
        } else if Remediations.canCancel(p, role: role) {
            Button(L.t("İptal"), role: .destructive) { cancelAsk = true }
                .buttonStyle(.bordered)
                .disabled(working)
        } else if state == "PROPOSED", !Remediations.canDecide(role: role) {
            Text(L.t("Önerileri operatör ya da daha yüksek bir rol onaylar.")).font(.caption).foregroundStyle(.secondary)
        }
    }

    private func load() async {
        guard let token = app.token else {
            error = L.t("Önce oturum aç.")
            return
        }
        loading = true
        defer { loading = false }
        do {
            detail = try await app.gateway.remediation(token: token, id: id)
            error = nil
        } catch {
            self.error = Remediations.errorText(error)
        }
    }

    /// Onayla: the steps were listed; Face ID / the passcode when that setting is on; then the hash of `shown`.
    private func approve(_ shown: RemediationProposal) async {
        guard let hash = shown.stepsHash else { return }
        if app.confirmWithBiometrics,
           !(await Biometrics.confirm(Remediations.approvalTitle(shown))) { return }
        await act(done: L.t("Onaylandı; adımlar sırayla çalışıyor.")) { gateway, token in
            try await gateway.approveRemediation(token: token, id: shown.id, stepsHash: hash)
        }
    }

    private func act(done: String, _ call: (GatewayClient, String) async throws -> RemediationProposal) async {
        guard let token = app.token, !working else { return }
        working = true
        actionError = nil
        actionDone = nil
        defer { working = false }
        do {
            detail = try await call(app.gateway, token)
            actionDone = done
        } catch {
            actionError = Remediations.errorText(error)
            // An expired / already decided / changed proposal: show what the server has now.
            await load()
        }
        await app.refreshRemediations()
    }
}

private struct PhoneRemediationStepRow: View {
    let step: RemediationStep

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text("\(step.index + 1).").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                Text(Remediations.toolText(step.tool)).font(.subheadline.weight(.semibold))
                Spacer(minLength: 4)
                if let result = step.result {
                    PhoneRemediationBadge(text: Remediations.stepStateText(result.state), tone: Remediations.stepTone(result.state))
                } else if !step.risk.isEmpty {
                    PhoneRemediationBadge(text: Remediations.riskText(step.risk), tone: Remediations.riskTone(step.risk))
                }
            }
            if !step.args.isEmpty {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(step.args.enumerated()), id: \.offset) { _, arg in
                        Text("\(arg.key): \(arg.value)")
                    }
                }
                .font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
                .textSelection(.enabled)
            }
            if !step.why.isEmpty {
                Text(L.f("Neden: {0}", step.why)).font(.caption).foregroundStyle(.secondary)
            }
            if let error = step.result?.error {
                Text(error).font(.caption).foregroundStyle(Brand.danger)
            }
            if let warning = Remediations.stepWarning(step.result) {
                Label(warning, systemImage: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Color.orange)
            }
        }
        .padding(.vertical, 2)
    }
}

private struct PhoneRemediationCheckRow: View {
    let check: RemediationCheck

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(Remediations.checkText(check.kind)).font(.subheadline.weight(.medium))
                Spacer(minLength: 4)
                if let ok = check.ok {
                    PhoneRemediationBadge(text: ok ? L.t("Geçti") : L.t("Geçmedi"), tone: ok ? .success : .failure)
                }
            }
            if !check.args.isEmpty {
                Text(Remediations.argsLine(check.args)).font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
            }
            if !check.expect.isEmpty {
                Text(L.f("Beklenen: {0}", Remediations.expectText(check.expect))).font(.caption).foregroundStyle(.secondary)
            }
            if let observed = check.observed {
                Text(L.f("Görülen: {0}", observed)).font(.caption)
                    .foregroundStyle(check.ok == false ? Brand.danger : Color.secondary)
            }
        }
        .padding(.vertical, 2)
    }
}

/// A device's red "İşlem günlüğü bozuk" with "Günlüğü sıfırla" (operators and up; an alert explains it first).
struct PhoneJournalWarning: View {
    @EnvironmentObject var app: AppModel
    let deviceId: String
    let deviceName: String
    @State private var asking = false
    @State private var working = false
    @State private var failure: String?
    @State private var done = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(Remediations.journalTitle, systemImage: "exclamationmark.octagon.fill")
                .font(.caption.weight(.semibold)).foregroundStyle(Brand.danger)
            Text(done ? Remediations.journalDone : Remediations.journalText)
                .font(.caption).foregroundStyle(.secondary)
            if let failure {
                Text(failure).font(.caption).foregroundStyle(Brand.danger)
            }
            if !done && Remediations.canResetJournal(deviceId: deviceId, role: app.me?.role) {
                HStack(spacing: 8) {
                    Button(Remediations.journalButton, role: .destructive) { asking = true }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(working)
                    if working { ProgressView() }
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Brand.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 10))
        .alert(Remediations.journalConfirmTitle, isPresented: $asking) {
            Button(Remediations.journalButton, role: .destructive) { Task { await reset() } }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(deviceName + "\n\n" + Remediations.journalConfirmText)
        }
    }

    private func reset() async {
        working = true
        failure = nil
        defer { working = false }
        do {
            try await app.resetOperationJournal(deviceId: deviceId)
            done = true
        } catch {
            failure = Remediations.journalErrorText(error)
        }
    }
}
