import AppKit
import CenterCore
import SwiftTerm
import SwiftUI

// "Terminal — <device>": a shell on an agent device, opened from its İzleme
// card (and the agent device's menu in Servers). The shell runs on the device
// through the WECOMMANDER server (DeviceTerminalDriver in CenterCore polls its
// output and sends the keys); SwiftTerm draws it, as in the Servers window.
// Admins and owners only; closing the window stops the shell. A shared SSH
// server's İzleme card opens the same window (its shell runs as the SSH user,
// through the computer that reaches the server); not on a read-only share.

@MainActor
enum DeviceTerminalWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceTerminalModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]
    /// Device terminal windows now open (an automatic update waits while any is).
    static var openCount: Int { windows.count }

    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String) -> NSWindow {
        show(app: app, subject: .device(id: deviceId, name: name))
    }

    @discardableResult
    static func show(app: AppModel, subject: ServerSubject) -> NSWindow {
        let key = subject.key
        let name = subject.name
        if let window = windows[key] {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceTerminalModel(app: app, subject: subject)
        let hosting = NSHostingController(rootView: DeviceTerminalScreen(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceTerminal.title(device: name)
        w.setContentSize(NSSize(width: 860, height: 540))
        w.contentMinSize = NSSize(width: 480, height: 300)
        WindowChrome.apply(w, hosting: hosting, id: "device-terminal")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceTerminal")
        let d = ServerWindowDelegate {
            DeviceTerminalWindows.models[key]?.close()
            DeviceTerminalWindows.windows[key] = nil
            DeviceTerminalWindows.models[key] = nil
            DeviceTerminalWindows.delegates[key] = nil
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
final class DeviceTerminalModel: ObservableObject {
    let subject: ServerSubject
    var deviceName: String { subject.name }

    @Published private(set) var state = DeviceTerminalDriver.State.idle
    /// A passing problem (network); the shell keeps running.
    @Published private(set) var notice: String?

    /// Set by the terminal view; output that arrives earlier is kept until then.
    var feed: (([UInt8]) -> Void)? {
        didSet { if let feed, !pending.isEmpty { feed(pending); pending.removeAll() } }
    }
    private var pending: [UInt8] = []

    private weak var app: AppModel?
    private var driver: DeviceTerminalDriver?
    private var cols = 100
    private var rows = 30

    init(app: AppModel, subject: ServerSubject) {
        self.app = app
        self.subject = subject
    }

    /// The text of an ended or refused shell (nil while it runs).
    var endedText: String? {
        if case .ended(let text) = state { return text }
        return nil
    }

    var starting: Bool { state == .starting }

    func start() {
        guard let app, let token = app.token else {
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
        d.onOutput = { [weak self] bytes in self?.receive(bytes) }
        d.onState = { [weak self] s in self?.state = s }
        d.onNotice = { [weak self] text in self?.notice = text }
        d.resize(cols: cols, rows: rows)
        driver = d
        d.start()
    }

    /// "Yeniden başlat": a new shell below the old output.
    func restart() {
        receive(Array("\r\n".utf8))
        notice = nil
        start()
    }

    func close() {
        driver?.stop()
        driver = nil
        feed = nil
    }

    func send(_ bytes: [UInt8]) { driver?.send(bytes) }

    func resize(cols: Int, rows: Int) {
        self.cols = cols
        self.rows = rows
        driver?.resize(cols: cols, rows: rows)
    }

    private func receive(_ bytes: [UInt8]) {
        if let feed { feed(bytes) } else { pending.append(contentsOf: bytes) }
    }
}

struct DeviceTerminalScreen: View {
    @ObservedObject var model: DeviceTerminalModel

    var body: some View {
        VStack(spacing: 0) {
            if let text = model.endedText {
                ServerNotice(title: nil, text: text, kind: .error, actionTitle: L.t("Yeniden başlat"), action: { model.restart() })
                    .padding(8)
            } else if let notice = model.notice {
                ServerNotice(title: nil, text: notice, kind: .warning)
                    .padding(8)
            }
            ZStack {
                DeviceTerminalHost(model: model)
                if model.starting {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(L.t("Terminal açılıyor…")).foregroundStyle(.secondary)
                    }
                    .padding(10)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
                }
            }
        }
        .frame(minWidth: 480, minHeight: 300)
        .navigationTitle(DeviceTerminal.title(device: model.deviceName))
    }
}

/// SwiftTerm's view, fed by the model and sending the keys back to it.
struct DeviceTerminalHost: NSViewRepresentable {
    @ObservedObject var model: DeviceTerminalModel

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeNSView(context: Context) -> TerminalView {
        let view = TerminalView(frame: .zero)
        view.terminalDelegate = context.coordinator
        let size = UserDefaults.standard.double(forKey: "terminalFontSize")
        view.font = NSFont.monospacedSystemFont(ofSize: size >= 8 ? size : 13, weight: .regular)
        TerminalTheme.named(UserDefaults.standard.string(forKey: "terminalTheme") ?? "dark").apply(to: view)
        context.coordinator.shortcuts = TerminalShortcuts(view)
        model.feed = { [weak view] bytes in view?.feed(byteArray: bytes[...]) }
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return view
    }

    func updateNSView(_ view: TerminalView, context: Context) {}

    static func dismantleNSView(_ view: TerminalView, coordinator: Coordinator) {
        coordinator.model.feed = nil
        coordinator.shortcuts?.stop()
    }

    @MainActor
    final class Coordinator: NSObject, TerminalViewDelegate {
        let model: DeviceTerminalModel
        var shortcuts: TerminalShortcuts?
        init(model: DeviceTerminalModel) { self.model = model }

        nonisolated func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            MainActor.assumeIsolated { model.resize(cols: newCols, rows: newRows) }
        }
        nonisolated func send(source: TerminalView, data: ArraySlice<UInt8>) {
            let bytes = Array(data)
            // Outside SwiftTerm's callback (it may hold the terminal lock here).
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { self?.model.send(bytes) }
            }
        }
        nonisolated func setTerminalTitle(source: TerminalView, title: String) {}
        nonisolated func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        nonisolated func scrolled(source: TerminalView, position: Double) {}
        nonisolated func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            if let url = URL(string: link), ["http", "https"].contains(url.scheme) { NSWorkspace.shared.open(url) }
        }
        nonisolated func bell(source: TerminalView) { NSSound.beep() }
        nonisolated func clipboardCopy(source: TerminalView, content: Data) {
            if let text = String(data: content, encoding: .utf8) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
            }
        }
        nonisolated func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        nonisolated func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
