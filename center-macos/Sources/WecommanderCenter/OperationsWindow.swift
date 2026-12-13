import AppKit
import CenterCore
import SwiftUI

// "İşlemler" (P6a, V2 B03): every approval-gated high-risk operation and where
// its delivery stands, opened from Onaylar (all devices) and from a device's
// İzleme card (that device only). Read-only: a state badge per operation, the
// chips Tümü / Dikkat gerektiren / Süren / Biten, and on the right the selected
// operation with the server's message and its result. UNKNOWN / INTERRUPTED
// carry a warning: it may have run and a retry needs a new approval; nothing
// here runs an operation again. Read every 10 seconds while the window is open.
// Logic and texts: ApprovedOperations in CenterCore.

@MainActor
enum OperationsWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: OperationsModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    /// `deviceId` nil: every device and SSH server; otherwise that one (a device uuid or "ssh-…").
    @discardableResult
    static func show(app: AppModel, deviceId: String? = nil, deviceName: String? = nil) -> NSWindow {
        let key = deviceId ?? "all"
        if let window = windows[key] {
            models[key]?.refresh()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = OperationsModel(app: app, deviceId: deviceId, deviceName: deviceName)
        let hosting = NSHostingController(rootView: OperationsView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = m.title
        w.setContentSize(NSSize(width: 900, height: 620))
        w.contentMinSize = NSSize(width: 640, height: 400)
        WindowChrome.apply(w, hosting: hosting, id: "operations")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderOperations")
        let d = ServerWindowDelegate {
            OperationsWindows.models[key]?.stop()
            OperationsWindows.windows[key] = nil
            OperationsWindows.models[key] = nil
            OperationsWindows.delegates[key] = nil
        }
        w.delegate = d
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
final class OperationsModel: ObservableObject {
    let deviceId: String?
    let deviceName: String?
    @Published private(set) var items: [ApprovedOperation] = []
    @Published private(set) var loaded = false
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published var filter = OperationFilter.all
    @Published private(set) var selectedId: String?
    @Published private(set) var detail: ApprovedOperation?
    @Published private(set) var detailError: String?
    @Published private(set) var detailLoading = false

    private(set) weak var app: AppModel?
    private var timer: Timer?
    /// The newest request; an older answer that arrives late is dropped.
    private var generation = 0
    private var detailGeneration = 0

    init(app: AppModel, deviceId: String?, deviceName: String?) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
    }

    var title: String {
        guard let deviceName, !deviceName.isEmpty else { return L.t("İşlemler") }
        return L.f("İşlemler — {0}", deviceName)
    }

    var shown: [ApprovedOperation] { ApprovedOperations.filter(items, filter) }

    func count(_ f: OperationFilter) -> Int { ApprovedOperations.filter(items, f).count }

    func start() {
        refresh()
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: ApprovedOperations.refreshEvery, repeats: true) { [weak self] _ in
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
            let list = try await app.gateway.approvedOperations(token: token, deviceId: deviceId)
            guard mine == generation else { return }
            items = list
            loaded = true
            error = nil
            if deviceId == nil { app.noteOperations(list) }
        } catch {
            guard mine == generation else { return }
            self.error = ApprovedOperations.errorText(error)
            loaded = true
        }
        // The open detail follows the list (its state may have moved).
        if let id = selectedId, let fresh = items.first(where: { $0.id == id }),
           fresh.state != detail?.state || fresh.updatedAt != detail?.updatedAt {
            await loadDetail()
        }
    }

    func loadDetail() async {
        guard let app, let token = app.token, let id = selectedId else { return }
        detailGeneration += 1
        let mine = detailGeneration
        detailLoading = true
        defer { if mine == detailGeneration { detailLoading = false } }
        do {
            let op = try await app.gateway.approvedOperation(token: token, id: id)
            guard mine == detailGeneration, selectedId == id else { return }
            detail = op
            detailError = nil
        } catch {
            guard mine == detailGeneration, selectedId == id else { return }
            detailError = ApprovedOperations.errorText(error)
        }
    }
}

// MARK: - view

struct OperationsView: View {
    @ObservedObject var model: OperationsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let error = model.error {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            HSplitView {
                list.frame(minWidth: 320, idealWidth: 420)
                OperationDetailView(model: model).frame(minWidth: 280, maxWidth: .infinity)
            }
        }
        .padding(12)
        .frame(minWidth: 640, maxWidth: .infinity, minHeight: 400, maxHeight: .infinity, alignment: .top)
        .navigationTitle(model.title)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("İşlemler")).font(.title.weight(.semibold)).lineLimit(1)
                if let name = model.deviceName, !name.isEmpty {
                    Text(name).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                }
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            Text(L.t("Onayla çalışan yüksek riskli işlemler ve cihaza ulaşıp ulaşmadıkları. Hiçbir işlem buradan yeniden çalıştırılmaz."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker(L.t("Göster"), selection: $model.filter) {
                ForEach(OperationFilter.allCases) { f in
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
                Text(model.items.isEmpty ? L.t("Henüz onaylı işlem yok.") : L.t("Bu filtrede işlem yok."))
                    .foregroundStyle(.secondary).multilineTextAlignment(.center)
                Spacer()
            }
            .padding(.top, 30)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            List(selection: Binding(get: { model.selectedId }, set: { model.select($0) })) {
                ForEach(shown) { op in
                    OperationRow(op: op, now: model.app?.now ?? Date()).tag(op.id)
                }
            }
            .listStyle(.inset)
        }
    }
}

/// The state badge: green succeeded, red failed, orange UNKNOWN / INTERRUPTED,
/// grey not run / denied, blue in progress.
struct OperationStateBadge: View {
    let state: String

    static func color(_ tone: ApprovedOperations.Tone) -> Color {
        switch tone {
        case .success: return .green
        case .failure: return .red
        case .warning: return .orange
        case .neutral: return .secondary
        case .progress: return .blue
        }
    }

    var body: some View {
        let color = Self.color(ApprovedOperations.tone(state))
        Text(ApprovedOperations.stateText(state))
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}

private struct OperationRow: View {
    let op: ApprovedOperation
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                OperationStateBadge(state: op.state)
                Text(ApprovedOperations.actionText(op)).fontWeight(.medium).lineLimit(1)
                Spacer(minLength: 4)
                Text(ApprovedOperations.timeText(op.createdAt, now: now))
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(op.summary).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
            HStack(spacing: 4) {
                Text(ApprovedOperations.targetText(op))
                if !op.requestedBy.isEmpty {
                    Text("·")
                    Text(op.requestedBy).truncationMode(.middle)
                }
            }
            .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            if op.needsAttention, let warning = ApprovedOperations.warning(op.state) {
                Label { Text(warning) } icon: { WCIcon(.warning, size: 12) }
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 3)
    }
}

private struct OperationDetailView: View {
    @ObservedObject var model: OperationsModel

    var body: some View {
        Group {
            if let op = model.detail ?? model.items.first(where: { $0.id == model.selectedId }) {
                content(op)
            } else {
                VStack {
                    Text(L.t("Ayrıntılarını görmek için bir işlem seç.")).foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.top, 30)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func content(_ op: ApprovedOperation) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    OperationStateBadge(state: op.state)
                    Text(ApprovedOperations.actionText(op)).font(.title3.weight(.semibold)).lineLimit(2)
                    Spacer(minLength: 4)
                    if model.detailLoading { ProgressView().controlSize(.small) }
                }
                if let warning = ApprovedOperations.warning(op.state) {
                    ServerNotice(title: nil, text: warning, kind: op.needsAttention ? .warning : .info)
                }
                if let error = model.detailError {
                    ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"),
                                 action: { Task { await model.loadDetail() } })
                }
                Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 6) {
                    row(L.t("Cihaz"), ApprovedOperations.targetText(op))
                    row(L.t("İşlem"), op.actionKind)
                    row(L.t("Özet"), op.summary, mono: true)
                    row(L.t("Durum"), ApprovedOperations.stateText(op.state))
                    if let error = op.error { row(L.t("Hata"), error) }
                    row(L.t("İsteyen"), op.requestedBy.isEmpty ? "–" : op.requestedBy)
                    row(L.t("Oluşturuldu"), ApprovedOperations.fullTimeText(op.createdAt))
                    row(L.t("Güncellendi"), ApprovedOperations.fullTimeText(op.updatedAt))
                    row(L.t("Bitiş"), ApprovedOperations.fullTimeText(op.finishedAt))
                    row(L.t("İşlem kimliği"), op.id, mono: true)
                }
                if let message = op.message {
                    Text(message).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                if let result = op.resultText {
                    HStack {
                        Text(L.t("Sonuç")).font(.headline)
                        Spacer()
                        Button(L.t("Kopyala")) {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(result, forType: .string)
                        }
                        .controlSize(.small)
                    }
                    Text(result)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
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
