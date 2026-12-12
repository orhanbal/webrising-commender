import SwiftUI
import CenterCore

// "Geçmiş — <device>": the server's metric history of an agent device or a
// shared SSH server (GET …/metrics?range=…), pushed from its İzleme card and
// from an alert's Ayrıntılar. Read-only. One chart per series the server has;
// lines break at gaps, offline stretches are shaded, a touch shows the value
// under the finger. Same calls, math and wording as the Mac app (MetricHistory
// in CenterCore).

/// The device or shared SSH server whose history is shown (pushed onto a navigation).
struct HistoryTarget: Hashable, Identifiable {
    let subject: ServerSubject
    var id: String { subject.key }
}

@MainActor
final class MetricHistoryModel: ObservableObject {
    let subject: ServerSubject
    @Published private(set) var history: MetricHistory?
    @Published private(set) var error: String?
    @Published private(set) var loading = false
    @Published private(set) var range = MetricRange.standard

    private(set) var credentials: () -> (GatewayClient, String)? = { nil }
    /// The newest request; an older answer that arrives late is dropped.
    private var generation = 0

    init(subject: ServerSubject) {
        self.subject = subject
    }

    func attach(_ model: AppModel) {
        credentials = { [weak model] in
            guard let model, let token = model.token else { return nil }
            return (model.gateway, token)
        }
    }

    func select(_ next: MetricRange) {
        guard next != range else { return }
        range = next
        history = nil
        Task { await load() }
    }

    func load() async {
        guard let creds = credentials() else {
            error = L.t("Önce oturum aç.")
            return
        }
        let (gateway, token) = creds
        generation += 1
        let mine = generation
        let range = self.range
        loading = true
        defer { if mine == generation { loading = false } }
        do {
            let h = try await gateway.metricHistory(token: token, subject: subject, range: range)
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

struct PhoneMetricHistoryView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model: MetricHistoryModel

    init(target: HistoryTarget) {
        _model = StateObject(wrappedValue: MetricHistoryModel(subject: target.subject))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Picker(L.t("Aralık"), selection: Binding(get: { model.range }, set: { model.select($0) })) {
                    ForEach(MetricRange.allCases) { r in Text(r.title).tag(r) }
                }
                .pickerStyle(.segmented)
                if let error = model.error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                }
                if let h = model.history {
                    if h.isEmpty {
                        Text(L.t("Bu aralıkta ölçüm yok.")).foregroundStyle(.secondary)
                    } else {
                        ForEach(h.series) { s in
                            PhoneMetricChart(history: h, series: s)
                                .padding(12)
                                .background(Brand.surfaceHigh, in: RoundedRectangle(cornerRadius: 14))
                        }
                        if h.points.contains(where: \.isOffline) {
                            HStack(spacing: 6) {
                                Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 14, height: 10)
                                Text(L.t("Gölgeli: cihaz çevrimdışıydı")).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                } else if model.error == nil {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L.t("Yükleniyor…")).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(16)
        }
        .background(Brand.background)
        .navigationTitle(MetricHistories.title(model.subject.name))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.load() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if model.loading {
                    ProgressView()
                } else {
                    Button { Task { await model.load() } } label: {
                        Label(L.t("Yenile"), systemImage: "arrow.clockwise")
                    }
                }
            }
        }
        .task {
            model.attach(app)
            if model.history == nil { await model.load() }
        }
    }
}

/// One series: the average line (CPU and memory with their maximum as a faint line), offline
/// bands, a 0–100 axis for percents, local times below; a touch shows the value under the finger.
struct PhoneMetricChart: View {
    let history: MetricHistory
    let series: MetricSeries
    /// The point under the finger (nil over a gap).
    @State private var touched: MetricHistory.Point?

    private static let height: CGFloat = 120

    private var color: Color {
        switch series {
        case .cpu: return Brand.accent
        case .mem: return .purple
        case .disk: return .orange
        case .load1: return .teal
        case .swap: return .pink
        case .gpuTemp, .cpuTemp: return Brand.danger
        case .gpuUtil, .gpuMem: return Brand.success
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(series.title).font(.subheadline.weight(.semibold))
                Spacer(minLength: 6)
                if let touched {
                    Text(MetricHistories.pointText(touched, series: series, stepSeconds: history.stepSeconds))
                        .font(.caption2.monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            HStack(alignment: .top, spacing: 6) {
                GeometryReader { geo in
                    let layout = MetricChartLayout(history: history, series: series,
                                                   width: geo.size.width, height: geo.size.height)
                    ZStack(alignment: .topLeading) {
                        ForEach(Array(layout.offlineBands.enumerated()), id: \.offset) { _, band in
                            Rectangle().fill(Color.secondary.opacity(0.25))
                                .frame(width: max(band.x1 - band.x0, 1), height: geo.size.height)
                                .offset(x: band.x0)
                        }
                        Path { p in
                            for v in layout.valueTicks {
                                p.move(to: CGPoint(x: 0, y: layout.y(v)))
                                p.addLine(to: CGPoint(x: geo.size.width, y: layout.y(v)))
                            }
                        }
                        .stroke(Color.white.opacity(0.08), lineWidth: 1)
                        linePath(layout.maxLines).stroke(color.opacity(0.35), style: StrokeStyle(lineWidth: 1, lineJoin: .round))
                        linePath(layout.lines).stroke(color, style: StrokeStyle(lineWidth: 1.8, lineJoin: .round))
                        dots(layout.lines).fill(color)
                        if let point = touched {
                            let x = layout.x(point.t)
                            Path { p in
                                p.move(to: CGPoint(x: x, y: 0))
                                p.addLine(to: CGPoint(x: x, y: geo.size.height))
                            }
                            .stroke(Color.white.opacity(0.4), lineWidth: 1)
                            if let v = point.value(series) {
                                Circle().fill(color).frame(width: 7, height: 7)
                                    .offset(x: x - 3.5, y: layout.y(v) - 3.5)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                    // Simultaneous, so the page still scrolls when the finger starts on a chart.
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 0)
                            .onChanged { touched = layout.point(atX: $0.location.x) }
                    )
                }
                .frame(height: Self.height)
                valueAxis
            }
            timeAxis
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(series.title)
    }

    private var valueAxis: some View {
        let layout = MetricChartLayout(history: history, series: series, width: 1, height: Double(Self.height))
        return ZStack(alignment: .topLeading) {
            ForEach(Array(layout.valueTicks.enumerated()), id: \.offset) { _, v in
                Text(MetricHistories.axisValueText(series, v))
                    .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    .fixedSize()
                    .offset(y: min(max(layout.y(v) - 7, -2), Self.height - 12))
            }
        }
        .frame(width: 40, height: Self.height, alignment: .topLeading)
    }

    private var timeAxis: some View {
        GeometryReader { geo in
            let layout = MetricChartLayout(history: history, series: series, width: geo.size.width, height: 1)
            let ticks = layout.timeTicks(count: 3)
            ZStack(alignment: .topLeading) {
                ForEach(Array(ticks.enumerated()), id: \.offset) { i, t in
                    let x = CGFloat(layout.x(t))
                    Text(MetricHistories.axisText(t, range: history.range))
                        .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        .fixedSize()
                        .frame(width: 50, alignment: i == 0 ? .leading : i == ticks.count - 1 ? .trailing : .center)
                        .offset(x: i == 0 ? x : i == ticks.count - 1 ? x - 50 : x - 25)
                }
            }
        }
        .frame(height: 14)
        .padding(.trailing, 46)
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
