import AppKit
import CenterCore
import SwiftUI

/// The brand colours of the terminal-like Canlı Akış screen and the update progress bars.
enum LiveColors {
    static let background = Color(red: 0.043, green: 0.051, blue: 0.067)   // #0B0D11
    static let stroke = Color(red: 0.165, green: 0.188, blue: 0.235)       // #2A303C
    static let accent = Color(red: 0.376, green: 0.804, blue: 1.0)         // #60CDFF
    static let success = Color(red: 0.290, green: 0.871, blue: 0.502)      // #4ADE80
    static let warning = Color(red: 0.984, green: 0.749, blue: 0.141)      // #FBBF24
    static let danger = Color(red: 1.0, green: 0.420, blue: 0.478)         // #FF6B7A
    static let text = Color(red: 0.949, green: 0.957, blue: 0.973)         // #F2F4F8
    static let muted = Color(red: 0.604, green: 0.639, blue: 0.698)        // #9AA3B2

    static func tone(_ tone: LiveFormat.Tone) -> Color {
        switch tone {
        case .accent: return accent
        case .success: return success
        case .danger: return danger
        case .warning: return warning
        case .muted: return muted
        }
    }
}

/// Canlı Akış: long-polls GET /api/live/activity while the tab is on screen in
/// a visible window (AppModel's tick decides), keeps the last 1000 lines in
/// memory and never writes them to disk. "Duraklat" freezes what is shown
/// while the lines keep coming in.
@MainActor
final class LiveActivityMonitor: ObservableObject {
    /// What the screen shows (frozen while paused).
    @Published private(set) var lines: [LiveLine] = []
    /// Lines that came in while paused.
    @Published private(set) var waiting = 0
    @Published private(set) var errorText: String?
    @Published var paused = false {
        didSet { if !paused { show() } }
    }

    private var feed = LiveFeed()
    private var loop: Task<Void, Never>?
    private var shown = false
    /// 403 (or signed out): no retries until the tab is opened again.
    private var blocked = false

    /// The Canlı Akış tab appeared or went away.
    func setShown(_ on: Bool) {
        shown = on
        if on { blocked = false }
    }

    /// Called every second from AppModel's tick.
    func tick(visible: Bool, server: String, token: String?) {
        let wanted = shown && visible && token != nil && !blocked
        if wanted, loop == nil, let token {
            start(server: server, token: token)
        } else if !wanted, loop != nil {
            stop()
        }
    }

    private func start(server: String, token: String) {
        let client = GatewayClient(baseURL: server, transport: URLSessionTransport(timeout: LiveFeed.timeout))
        loop = Task { [weak self] in
            while !Task.isCancelled {
                guard let after = self?.feed.cursor else { return }
                do {
                    let page = try await client.liveActivity(token: token, after: after)
                    if Task.isCancelled { return }
                    self?.receive(page)
                } catch {
                    if Task.isCancelled { return }
                    let fatal = LiveFormat.isForbidden(error) || (error as? GatewayError)?.kind == .unauthorized
                    self?.failed(LiveFormat.errorText(error), stop: fatal)
                    if fatal { return }
                    try? await Task.sleep(nanoseconds: UInt64(LiveFeed.retryAfter * 1_000_000_000))
                }
            }
        }
    }

    private func failed(_ text: String, stop: Bool) {
        errorText = text
        if stop {
            blocked = true
            loop = nil
        }
    }

    private func receive(_ page: LivePage) {
        if errorText != nil { errorText = nil }
        guard feed.apply(page) else { return }
        if paused {
            let lastShown = lines.last?.seq ?? 0
            waiting = feed.lines.filter { $0.seq > lastShown }.count
        } else {
            show()
        }
    }

    private func show() {
        lines = feed.lines
        waiting = 0
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    /// "Temizle".
    func clear() {
        feed.clear()
        lines = []
        waiting = 0
    }

    /// Signed out: nothing of the old account stays.
    func reset() {
        stop()
        feed.reset()
        lines = []
        waiting = 0
        errorText = nil
        blocked = false
        paused = false
    }
}

/// The Canlı Akış tab of İzleme.
struct LiveActivityView: View {
    @ObservedObject var app: AppModel
    @ObservedObject var live: LiveActivityMonitor
    /// "" = every device; otherwise a lowercased device id.
    @State private var deviceFilter = ""
    @State private var errorsOnly = false
    @State private var atTop = true
    @State private var unseen = false
    @State private var copied = false

    private static let topId = "live-top"

    private var names: [String: String] { LiveFormat.names(app.devices) }

    /// Oldest first, as received ("Kopyala" keeps this order).
    private var shownLines: [LiveLine] {
        LiveFormat.filter(live.lines, deviceId: deviceFilter.isEmpty ? nil : deviceFilter, errorsOnly: errorsOnly)
    }

    /// What the screen lists: the newest line at the top.
    private var screenLines: [LiveLine] { LiveFormat.newestFirst(shownLines) }

    private var pausedText: String? {
        guard live.paused else { return nil }
        return L.f("Duraklatıldı · {0} yeni satır bekliyor", live.waiting)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            toolbar
            if let error = live.errorText {
                Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            terminal
        }
        .onAppear { live.setShown(true) }
        .onDisappear { live.setShown(false) }
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            Button(live.paused ? L.t("Devam") : L.t("Duraklat")) { live.paused.toggle() }
            Button(L.t("Temizle")) { live.clear() }
            Picker(L.t("Cihaz"), selection: $deviceFilter) {
                Text(L.t("Tümü")).tag("")
                ForEach(app.devices) { device in
                    Text(device.name).tag(device.id.lowercased())
                }
            }
            .frame(maxWidth: 240)
            Toggle(L.t("Sadece hatalar"), isOn: $errorsOnly).toggleStyle(.checkbox)
            Spacer(minLength: 0)
            if let pausedText {
                Text(pausedText).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Button(copied ? L.t("Kopyalandı") : L.t("Kopyala")) { copy() }
        }
    }

    private func copy() {
        let text = LiveFormat.text(shownLines, names: names)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copied = true
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            copied = false
        }
    }

    private var terminal: some View {
        let names = self.names
        let width = LiveFormat.padWidth(names)
        let rows = screenLines
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    Color.clear
                        .frame(height: 1)
                        .id(Self.topId)
                        .onAppear {
                            atTop = true
                            unseen = false
                        }
                        .onDisappear { atTop = false }
                    if rows.isEmpty {
                        Text(L.t("Henüz satır yok. Yapay zekâ bir araç kullandığında burada anında görünür."))
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundColor(LiveColors.muted)
                    }
                    ForEach(rows) { line in
                        LiveLineText(row: LiveFormat.row(line, names: names, width: width))
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(LiveColors.background)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(LiveColors.stroke, lineWidth: 1))
            .overlay(alignment: .topTrailing) {
                if unseen && !atTop {
                    Button(L.t("↑ Yeni satırlar")) {
                        proxy.scrollTo(Self.topId, anchor: .top)
                        unseen = false
                    }
                    .padding(12)
                }
            }
            .onAppear { proxy.scrollTo(Self.topId, anchor: .top) }
            .onChange(of: rows.first?.seq) { _ in
                if atTop {
                    proxy.scrollTo(Self.topId, anchor: .top)
                } else {
                    unseen = true
                }
            }
        }
    }
}

/// One line: time and device muted, the mark in its colour, the rest after it.
struct LiveLineText: View {
    let row: LiveFormat.Row

    private var restColor: Color {
        row.tone == .accent ? LiveColors.text : LiveColors.tone(row.tone)
    }

    private var line: Text {
        let head = Text(row.time + "  " + row.device + "  ").foregroundColor(LiveColors.muted)
        let mark = Text(row.mark + " ").foregroundColor(LiveColors.tone(row.tone))
        let rest = Text(row.text).foregroundColor(restColor)
        return head + mark + rest
    }

    var body: some View {
        line
            .font(.system(size: 12, design: .monospaced))
            .lineLimit(1)
            .truncationMode(.tail)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The progress bar under a machine and its status line with the elapsed time
/// while the update runs; afterwards only a short green or red line.
struct FleetProgressBar: View {
    let progress: DeviceUpdateProgress
    let now: Date

    private var color: Color {
        switch UpdateProgressText.tone(progress) {
        case .done: return LiveColors.success
        case .failed: return LiveColors.danger
        case .running: return LiveColors.accent
        }
    }

    private var status: String { UpdateProgressText.line(progress, now: now) }

    private var showsBar: Bool { UpdateProgressText.showsBar(progress) }

    /// Running: muted under the bar; finished: green; failed: red.
    private var statusColor: Color {
        switch UpdateProgressText.tone(progress) {
        case .done: return LiveColors.success
        case .failed: return LiveColors.danger
        case .running: return Color.secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if showsBar {
                bar
            }
            Text(status)
                .font(.caption)
                .foregroundStyle(statusColor)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var bar: some View {
        if let fraction = UpdateProgressText.fraction(progress) {
            ProgressView(value: fraction).progressViewStyle(.linear).tint(color)
        } else {
            ProgressView().progressViewStyle(.linear).tint(color)
        }
    }
}

/// Sends this Mac's own update progress to the server, in order, while a
/// remote request for it exists. Failures are ignored: they never stop the update.
@MainActor
final class UpdateProgressReporter {
    private let client: GatewayClient
    private let token: String
    private let deviceId: String
    private var chain: Task<Void, Never>?
    private var pending = 0
    private var throttle = UpdateProgressThrottle()

    init(server: String, token: String, deviceId: String) {
        client = GatewayClient(baseURL: server, transport: URLSessionTransport(timeout: 5))
        self.token = token
        self.deviceId = deviceId
    }

    func send(_ stage: String, percent: Int? = nil, message: String? = nil) {
        let previous = chain
        let client = self.client
        let token = self.token
        let deviceId = self.deviceId
        pending += 1
        chain = Task {
            await previous?.value
            try? await client.reportUpdateProgress(token: token, deviceId: deviceId, stage: stage, percent: percent, message: message)
            self.pending -= 1
        }
    }

    /// "downloading", at most every 2 seconds (always on 0 and 100).
    func downloading(_ percent: Int) {
        guard throttle.shouldSend(percent: percent, at: Date()) else { return }
        send("downloading", percent: percent)
    }

    /// Waits up to `seconds` for the reports sent so far (before the app quits to restart).
    func flush(seconds: Double) async {
        var waited = 0.0
        while pending > 0 && waited < seconds {
            try? await Task.sleep(nanoseconds: 100_000_000)
            waited += 0.1
        }
    }
}
