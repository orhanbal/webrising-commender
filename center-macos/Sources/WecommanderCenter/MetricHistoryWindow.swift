import AppKit
import CenterCore
import SwiftUI

// "Geçmiş — <device>": the server's metric history of an agent device or a
// shared SSH server (GET …/metrics?range=…), opened from its İzleme card and
// from an alert's Ayrıntılar. Read-only. One chart per series the server has
// (CPU with its maximum as a faint line, memory, disk, load, swap, GPU and CPU
// temperatures); lines break at gaps, offline stretches are shaded, the
// pointer shows the value under it. Logic and texts: MetricHistory in CenterCore.

@MainActor
enum MetricHistoryWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: MetricHistoryModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    @discardableResult
    static func show(app: AppModel, subject: ServerSubject) -> NSWindow {
        let key = subject.key
        if let window = windows[key] {
            models[key]?.refresh()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = MetricHistoryModel(app: app, subject: subject)
        let hosting = NSHostingController(rootView: MetricHistoryView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = MetricHistories.title(subject.name)
        w.setContentSize(NSSize(width: 860, height: 720))
        w.contentMinSize = NSSize(width: 560, height: 420)
        WindowChrome.apply(w, hosting: hosting, id: "metrics")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderMetricHistory")
        let d = ServerWindowDelegate {
            MetricHistoryWindows.windows[key] = nil
            MetricHistoryWindows.models[key] = nil
            MetricHistoryWindows.delegates[key] = nil
        }
        w.delegate = d
        windows[key] = w
        models[key] = m
        delegates[key] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        m.refresh()
        return w
    }
}

@MainActor
final class MetricHistoryModel: ObservableObject {
    let subject: ServerSubject
    @Published private(set) var history: MetricHistory?
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published private(set) var range = MetricRange.standard

    private(set) weak var app: AppModel?
    /// The newest request; an older answer that arrives late is dropped.
    private var generation = 0

    init(app: AppModel, subject: ServerSubject) {
        self.app = app
        self.subject = subject
    }

    func refresh() { Task { await load() } }

    func select(_ next: MetricRange) {
        guard next != range else { return }
        range = next
        history = nil
        refresh()
    }

    func load() async {
        guard let app, let token = app.token else {
            error = L.t("Önce oturum aç.")
            return
        }
        generation += 1
        let mine = generation
        let range = self.range
        loading = true
        defer { if mine == generation { loading = false } }
        do {
            let h = try await app.gateway.metricHistory(token: token, subject: subject, range: range)
            guard mine == generation else { return }
            history = h
            error = nil
        } catch {
            guard mine == generation else { return }
            self.error = MetricHistories.errorText(error, subject: subject)
            if let g = error as? GatewayError, g.kind == .network {} else { history = nil }
        }
    }
}

// MARK: - view

struct MetricHistoryView: View {
    @ObservedObject var model: MetricHistoryModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let error = model.error {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            }
            if let h = model.history {
                if h.isEmpty {
                    Text(L.t("Bu aralıkta ölçüm yok.")).foregroundStyle(.secondary)
                    Spacer()
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            ForEach(h.series) { s in
                                MetricChartView(history: h, series: s)
                            }
                            if h.points.contains(where: \.isOffline) {
                                HStack(spacing: 6) {
                                    Rectangle().fill(Color.secondary.opacity(0.18)).frame(width: 14, height: 10)
                                    Text(L.t("Gölgeli: cihaz çevrimdışıydı")).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .padding(.bottom, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else if model.error == nil {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                Spacer()
            } else {
                Spacer()
            }
        }
        .padding(12)
        .frame(minWidth: 560, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
        .navigationTitle(MetricHistories.title(model.subject.name))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Geçmiş")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.subject.name).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            Picker(L.t("Aralık"), selection: Binding(get: { model.range }, set: { model.select($0) })) {
                ForEach(MetricRange.allCases) { r in Text(r.title).tag(r) }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 520)
        }
    }
}

/// One series: the average line (CPU and memory with their maximum as a faint line), offline
/// bands, a 0–100 axis for percents, local times below; the pointer shows the value under it.
struct MetricChartView: View {
    let history: MetricHistory
    let series: MetricSeries
    /// The point under the pointer (nil over a gap or outside the chart).
    @State private var hovered: MetricHistory.Point?

    private var color: Color {
        switch series {
        case .cpu: return .accentColor
        case .mem: return .purple
        case .disk: return .orange
        case .load1: return .teal
        case .swap: return .pink
        case .gpuTemp, .cpuTemp: return .red
        case .gpuUtil, .gpuMem: return .green
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(series.title).font(.headline)
                Spacer(minLength: 8)
                if let text = hoverText {
                    Text(text).font(.caption.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            HStack(alignment: .top, spacing: 6) {
                GeometryReader { geo in
                    let layout = MetricChartLayout(history: history, series: series,
                                                   width: geo.size.width, height: geo.size.height)
                    ZStack(alignment: .topLeading) {
                        ForEach(Array(layout.offlineBands.enumerated()), id: \.offset) { _, band in
                            Rectangle().fill(Color.secondary.opacity(0.18))
                                .frame(width: max(band.x1 - band.x0, 1), height: geo.size.height)
                                .offset(x: band.x0)
                        }
                        Path { p in
                            for v in layout.valueTicks {
                                p.move(to: CGPoint(x: 0, y: layout.y(v)))
                                p.addLine(to: CGPoint(x: geo.size.width, y: layout.y(v)))
                            }
                        }
                        .stroke(Color.primary.opacity(0.08), lineWidth: 1)
                        linePath(layout.maxLines).stroke(color.opacity(0.35), style: StrokeStyle(lineWidth: 1, lineJoin: .round))
                        linePath(layout.lines).stroke(color, style: StrokeStyle(lineWidth: 1.6, lineJoin: .round))
                        dots(layout.lines).fill(color)
                        if let point = hovered {
                            let x = layout.x(point.t)
                            Path { p in
                                p.move(to: CGPoint(x: x, y: 0))
                                p.addLine(to: CGPoint(x: x, y: geo.size.height))
                            }
                            .stroke(Color.primary.opacity(0.35), lineWidth: 1)
                            if let v = point.value(series) {
                                Circle().fill(color).frame(width: 6, height: 6)
                                    .offset(x: x - 3, y: layout.y(v) - 3)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                    .onContinuousHover { phase in
                        switch phase {
                        case .active(let location): hovered = layout.point(atX: location.x)
                        case .ended: hovered = nil
                        }
                    }
                }
                .frame(height: 110)
                .background(Color.primary.opacity(0.03), in: RoundedRectangle(cornerRadius: 4))
                valueAxis
            }
            timeAxis
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(series.title)
    }

    private var hoverText: String? {
        hovered.map { MetricHistories.pointText($0, series: series, stepSeconds: history.stepSeconds) }
    }

    private var valueAxis: some View {
        let layout = MetricChartLayout(history: history, series: series, width: 1, height: 110)
        return ZStack(alignment: .topLeading) {
            ForEach(Array(layout.valueTicks.enumerated()), id: \.offset) { _, v in
                Text(MetricHistories.axisValueText(series, v))
                    .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    .fixedSize()
                    .offset(y: min(max(layout.y(v) - 7, -2), 98))
            }
        }
        .frame(width: 48, height: 110, alignment: .topLeading)
    }

    private var timeAxis: some View {
        GeometryReader { geo in
            let layout = MetricChartLayout(history: history, series: series, width: geo.size.width, height: 1)
            let ticks = layout.timeTicks(count: 4)
            ZStack(alignment: .topLeading) {
                ForEach(Array(ticks.enumerated()), id: \.offset) { i, t in
                    let text = MetricHistories.axisText(t, range: history.range)
                    let x = CGFloat(layout.x(t))
                    Text(text)
                        .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        .fixedSize()
                        .frame(width: 60, alignment: i == 0 ? .leading : i == ticks.count - 1 ? .trailing : .center)
                        .offset(x: i == 0 ? x : i == ticks.count - 1 ? x - 60 : x - 30)
                }
            }
        }
        .frame(height: 14)
        .padding(.trailing, 54)
    }

    private func linePath(_ pieces: [[MetricXY]]) -> Path {
        Path { p in
            for piece in pieces where piece.count > 1 {
                p.move(to: CGPoint(x: piece[0].x, y: piece[0].y))
                for pt in piece.dropFirst() { p.addLine(to: CGPoint(x: pt.x, y: pt.y)) }
            }
        }
    }

    /// A piece of one point (a lone sample between gaps) as a small dot.
    private func dots(_ pieces: [[MetricXY]]) -> Path {
        Path { p in
            for piece in pieces where piece.count == 1 {
                p.addEllipse(in: CGRect(x: piece[0].x - 1.5, y: piece[0].y - 1.5, width: 3, height: 3))
            }
        }
    }
}
