import SwiftUI
import CenterCore

// "Terminal — <device>": a shell on an agent device, opened from its İzleme
// card (and the device's swipe action in Cihazlar). The shell runs on the
// device through the WECOMMANDER server (DeviceTerminalDriver in CenterCore);
// its output is shown as plain text (DeviceTerminalText drops the colours and
// cursor moves). A line field sends what was typed with Return; the key row
// sends Tab, Ctrl+C, Esc, ↑, ↓ and Ctrl+D. Admins and owners only; leaving
// the screen stops the shell. A shared SSH server's İzleme card opens the same
// screens (/api/ssh-targets/{target_id}); its Terminal not on a read-only share.

/// A device or shared SSH server whose Terminal or Dosyalar is open (pushed onto İzleme's or Cihazlar's navigation).
struct WorkspaceTarget: Hashable, Identifiable {
    enum Screen: Hashable { case terminal, files }
    let subject: ServerSubject
    let screen: Screen

    init(subject: ServerSubject, screen: Screen) {
        self.subject = subject
        self.screen = screen
    }

    init(deviceId: String, name: String, screen: Screen) {
        self.init(subject: .device(id: deviceId, name: name), screen: screen)
    }

    var name: String { subject.name }
    var id: String { subject.key + (screen == .terminal ? "/terminal" : "/files") }
}

/// The screen for a target.
struct WorkspaceDestination: View {
    let target: WorkspaceTarget

    var body: some View {
        switch target.screen {
        case .terminal: DeviceShellView(subject: target.subject)
        case .files: DeviceFilesView(subject: target.subject)
        }
    }
}

@MainActor
final class DeviceShellModel: ObservableObject {
    let subject: ServerSubject
    var deviceName: String { subject.name }

    @Published private(set) var screen = DeviceTerminalText()
    @Published private(set) var state = DeviceTerminalDriver.State.idle
    @Published private(set) var notice: String?
    @Published var line = ""

    private var driver: DeviceTerminalDriver?
    private var cols = 80
    private var rows = 24

    init(subject: ServerSubject) {
        self.subject = subject
    }

    var endedText: String? {
        if case .ended(let text) = state { return text }
        return nil
    }

    var running: Bool { state == .running }

    func start(_ app: AppModel) {
        guard driver == nil || endedText != nil else { return }
        guard let token = app.token else {
            state = .ended(L.t("Önce oturum aç."))
            return
        }
        guard DeviceTerminal.canUse(role: app.me?.role) else {
            state = .ended(DeviceWorkspace.forbiddenText)
            return
        }
        guard subject.canChange else {
            state = .ended(ServerSubject.readonlyText)
            return
        }
        driver?.stop()
        let d = DeviceTerminalDriver(gateway: app.gateway, token: token, subject: subject)
        d.onOutput = { [weak self, weak d] bytes in
            guard let self else { return }
            self.screen.feed(bytes)
            for reply in self.screen.takeReplies() { d?.send(reply) }
        }
        d.onState = { [weak self] s in self?.state = s }
        d.onNotice = { [weak self] text in self?.notice = text }
        d.resize(cols: cols, rows: rows)
        driver = d
        d.start()
    }

    /// "Yeniden başlat": a new shell below the old output.
    func restart(_ app: AppModel) {
        screen.feed("\n")
        notice = nil
        driver?.stop()
        driver = nil
        start(app)
    }

    func stop() {
        driver?.stop()
        driver = nil
        if state != .idle, endedText == nil { state = .idle }
    }

    func send(_ bytes: [UInt8]) { driver?.send(bytes) }

    /// Return: the line and a newline.
    func submit() {
        send(Array((line + "\n").utf8))
        line = ""
    }

    /// A key of the key row; the line typed so far goes first (Tab completes it).
    func key(_ bytes: [UInt8]) {
        if !line.isEmpty {
            send(Array(line.utf8))
            line = ""
        }
        send(bytes)
    }

    func resize(width: CGFloat, height: CGFloat, charWidth: CGFloat, lineHeight: CGFloat) {
        guard width > 0, height > 0 else { return }
        cols = max(20, Int(width / charWidth))
        rows = max(5, Int(height / lineHeight))
        driver?.resize(cols: cols, rows: rows)
    }
}

struct DeviceShellView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model: DeviceShellModel
    @FocusState private var typing: Bool

    /// The monospaced font of the output and its cell size, for the shell's columns and rows.
    private static let fontSize: CGFloat = 12
    private static let charWidth: CGFloat = 7.2
    private static let lineHeight: CGFloat = 15

    init(subject: ServerSubject) {
        _model = StateObject(wrappedValue: DeviceShellModel(subject: subject))
    }

    var body: some View {
        VStack(spacing: 0) {
            if let text = model.endedText {
                HStack(spacing: 10) {
                    Label(text, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                    Spacer(minLength: 4)
                    Button(L.t("Yeniden başlat")) { model.restart(app) }
                        .buttonStyle(.bordered).controlSize(.small).tint(Brand.accent)
                }
                .padding(.horizontal, 12).padding(.vertical, 8)
            } else if let notice = model.notice {
                Label(notice, systemImage: "wifi.exclamationmark").font(.footnote).foregroundStyle(Brand.warning)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12).padding(.vertical, 6)
            }
            output
            keyRow
            inputLine
        }
        .background(Brand.background)
        .navigationTitle(DeviceTerminal.title(device: model.deviceName))
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { model.start(app) }
        .onDisappear { model.stop() }
    }

    private var output: some View {
        GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(model.screen.text)
                            .font(.system(size: Self.fontSize, design: .monospaced))
                            .foregroundStyle(Brand.code)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if model.state == .starting {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text(L.t("Terminal açılıyor…")).font(.footnote).foregroundStyle(.secondary)
                            }
                            .padding(.top, 8)
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(10)
                }
                .onChange(of: model.screen) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
                .onTapGesture { typing = true }
            }
            .onAppear { resize(geo.size) }
            .onChange(of: geo.size) { _, size in resize(size) }
        }
        .background(Color.black)
    }

    private func resize(_ size: CGSize) {
        model.resize(width: size.width - 20, height: size.height - 20, charWidth: Self.charWidth, lineHeight: Self.lineHeight)
    }

    private var keyRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                key("Tab", DeviceTerminal.tab)
                key("Ctrl+C", DeviceTerminal.ctrlC)
                key("Esc", DeviceTerminal.escape)
                key("↑", DeviceTerminal.arrowUp)
                key("↓", DeviceTerminal.arrowDown)
                key("Ctrl+D", DeviceTerminal.ctrlD)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(Brand.surface)
        .disabled(!model.running)
    }

    private func key(_ title: String, _ bytes: [UInt8]) -> some View {
        Button(title) { model.key(bytes) }
            .font(.system(.footnote, design: .monospaced).weight(.semibold))
            .buttonStyle(.bordered)
            .tint(Brand.accent)
            .controlSize(.small)
    }

    private var inputLine: some View {
        HStack(spacing: 8) {
            Text("$").font(.system(.body, design: .monospaced)).foregroundStyle(.secondary)
            TextField(L.t("Komut yaz, Return ile gönder"), text: $model.line)
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.send)
                .focused($typing)
                .onSubmit {
                    model.submit()
                    typing = true
                }
            Button { model.submit() } label: { Image(systemName: "return") }
                .accessibilityLabel(L.t("Gönder"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Brand.surfaceHigh)
        .disabled(!model.running)
    }
}
