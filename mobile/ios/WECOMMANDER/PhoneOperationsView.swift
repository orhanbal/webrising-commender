import SwiftUI
import UIKit
import CenterCore

// "İşlemler" (P6a, V2 B03): every approval-gated high-risk operation and where
// its delivery stands, pushed from Onaylar (every device) and from a device's
// card in İzleme / a swipe in Cihazlar (that device only). Read-only: a state
// badge per operation, the chips Tümü / Dikkat gerektiren / Süren / Biten, and a
// detail screen with the server's message and the result. UNKNOWN / INTERRUPTED
// carry a warning: it may have run and a retry needs a new approval; nothing
// here runs an operation again. Read every 10 seconds while on screen and on a
// pull. Same calls and wording as the Mac app (ApprovedOperations in CenterCore).

/// Whose operations are shown: every device (deviceId nil) or one device / SSH server.
struct OperationsTarget: Hashable, Identifiable {
    let deviceId: String?
    let name: String?
    var id: String { deviceId ?? "all" }
}

@MainActor
final class PhoneOperationsModel: ObservableObject {
    let target: OperationsTarget
    @Published private(set) var items: [ApprovedOperation] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published var filter = OperationFilter.all

    private weak var app: AppModel?
    /// The newest request; an older answer that arrives late is dropped.
    private var generation = 0

    init(target: OperationsTarget) {
        self.target = target
    }

    func attach(_ model: AppModel) { app = model }

    var shown: [ApprovedOperation] { ApprovedOperations.filter(items, filter) }

    func count(_ f: OperationFilter) -> Int { ApprovedOperations.filter(items, f).count }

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
            let list = try await app.gateway.approvedOperations(token: token, deviceId: target.deviceId)
            guard mine == generation else { return }
            items = list
            loaded = true
            error = nil
            if target.deviceId == nil { app.noteOperations(list) }
        } catch {
            guard mine == generation else { return }
            self.error = ApprovedOperations.errorText(error)
            loaded = true
        }
    }
}

/// The state badge: green succeeded, red failed, orange UNKNOWN / INTERRUPTED,
/// grey not run / denied, blue in progress.
struct PhoneOperationBadge: View {
    let state: String

    static func color(_ tone: ApprovedOperations.Tone) -> Color {
        switch tone {
        case .success: return Brand.success
        case .failure: return Brand.danger
        case .warning: return Color.orange
        case .neutral: return Color.secondary
        case .progress: return Color.blue
        }
    }

    var body: some View {
        let color = Self.color(ApprovedOperations.tone(state))
        Text(ApprovedOperations.stateText(state))
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(color.opacity(0.16), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

struct PhoneOperationsView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model: PhoneOperationsModel

    init(target: OperationsTarget) {
        _model = StateObject(wrappedValue: PhoneOperationsModel(target: target))
    }

    private var title: String {
        guard let name = model.target.name, !name.isEmpty else { return L.t("İşlemler") }
        return L.f("İşlemler — {0}", name)
    }

    var body: some View {
        List {
            Section {
                Picker(L.t("Göster"), selection: $model.filter) {
                    ForEach(OperationFilter.allCases) { f in
                        let n = model.count(f)
                        Text(f == .all || n == 0 ? f.title : "\(f.title) (\(n))").tag(f)
                    }
                }
                .pickerStyle(.menu)
                if let error = model.error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
            } footer: {
                Text(L.t("Onayla çalışan yüksek riskli işlemler ve cihaza ulaşıp ulaşmadıkları. Hiçbir işlem buradan yeniden çalıştırılmaz."))
            }
            .brandRow()
            if !model.loaded {
                HStack(spacing: 8) { ProgressView(); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                    .brandRow()
            } else if model.shown.isEmpty {
                Text(model.items.isEmpty ? L.t("Henüz onaylı işlem yok.") : L.t("Bu filtrede işlem yok."))
                    .foregroundStyle(.secondary)
                    .brandRow()
            } else {
                Section {
                    ForEach(model.shown) { op in
                        NavigationLink {
                            PhoneOperationDetailView(operation: op)
                        } label: {
                            PhoneOperationRow(op: op, now: app.now)
                        }
                        .brandRow()
                    }
                }
            }
        }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .refreshable { await model.load() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if model.loading { ProgressView() }
            }
        }
        .task {
            model.attach(app)
            // Read now and every 10 seconds while on screen (the task ends when the screen goes).
            while !Task.isCancelled {
                await model.load()
                try? await Task.sleep(nanoseconds: UInt64(ApprovedOperations.refreshEvery * 1_000_000_000))
            }
        }
    }
}

private struct PhoneOperationRow: View {
    let op: ApprovedOperation
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                PhoneOperationBadge(state: op.state)
                Text(ApprovedOperations.actionText(op)).font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 4)
                Text(ApprovedOperations.timeText(op.createdAt, now: now))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(op.summary).font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
                .lineLimit(2).truncationMode(.middle)
            Text(op.requestedBy.isEmpty ? ApprovedOperations.targetText(op)
                 : "\(ApprovedOperations.targetText(op)) · \(op.requestedBy)")
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            if op.needsAttention, let warning = ApprovedOperations.warning(op.state) {
                Label(warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(Color.orange)
            }
        }
        .padding(.vertical, 2)
    }
}

/// One operation: every field, the server's message and (operator and up) the result.
struct PhoneOperationDetailView: View {
    @EnvironmentObject var app: AppModel
    /// What the list had; replaced by the server's detail once it arrives.
    let operation: ApprovedOperation
    @State private var detail: ApprovedOperation?
    @State private var error: String?
    @State private var loading = false

    var body: some View {
        let op = detail ?? operation
        List {
            Section {
                HStack(spacing: 8) {
                    PhoneOperationBadge(state: op.state)
                    Text(ApprovedOperations.actionText(op)).font(.headline)
                }
                if let warning = ApprovedOperations.warning(op.state) {
                    Label(warning, systemImage: op.needsAttention ? "exclamationmark.triangle.fill" : "info.circle")
                        .font(.footnote).foregroundStyle(op.needsAttention ? Color.orange : Color.secondary)
                }
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
            }
            .brandRow()
            Section {
                LabeledContent(L.t("Cihaz"), value: ApprovedOperations.targetText(op))
                LabeledContent(L.t("İşlem"), value: op.actionKind)
                VStack(alignment: .leading, spacing: 4) {
                    Text(L.t("Özet")).foregroundStyle(.secondary).font(.caption)
                    Text(op.summary).font(.system(.callout, design: .monospaced)).foregroundStyle(Brand.code)
                        .textSelection(.enabled)
                }
                LabeledContent(L.t("Durum"), value: ApprovedOperations.stateText(op.state))
                if let e = op.error { LabeledContent(L.t("Hata"), value: e) }
                LabeledContent(L.t("İsteyen"), value: op.requestedBy.isEmpty ? "–" : op.requestedBy)
                LabeledContent(L.t("Oluşturuldu"), value: ApprovedOperations.fullTimeText(op.createdAt))
                LabeledContent(L.t("Güncellendi"), value: ApprovedOperations.fullTimeText(op.updatedAt))
                LabeledContent(L.t("Bitiş"), value: ApprovedOperations.fullTimeText(op.finishedAt))
                VStack(alignment: .leading, spacing: 4) {
                    Text(L.t("İşlem kimliği")).foregroundStyle(.secondary).font(.caption)
                    Text(op.id).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                }
            }
            .brandRow()
            if let message = op.message {
                Section { Text(message).font(.footnote).foregroundStyle(.secondary) }
                    .brandRow()
            }
            if let result = op.resultText {
                Section {
                    ScrollView(.horizontal) {
                        Text(result).font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
                            .textSelection(.enabled)
                    }
                    Button(L.t("Kopyala")) { UIPasteboard.general.string = result }
                } header: {
                    Text(L.t("Sonuç"))
                }
                .brandRow()
            }
        }
        .navigationTitle(L.t("İşlem"))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .refreshable { await load() }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if loading { ProgressView() }
            }
        }
        .task {
            // Read now and every 10 seconds while the operation is still moving.
            while !Task.isCancelled {
                await load()
                if ApprovedOperations.finalStates.contains((detail ?? operation).state) { break }
                try? await Task.sleep(nanoseconds: UInt64(ApprovedOperations.refreshEvery * 1_000_000_000))
            }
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
            detail = try await app.gateway.approvedOperation(token: token, id: operation.id)
            error = nil
        } catch {
            self.error = ApprovedOperations.errorText(error)
        }
    }
}
