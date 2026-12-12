import AppKit
import CenterCore
import SwiftUI

// "Ağ ve güvenlik — <device>": a read-only look at an agent device or a shared
// SSH server, opened from its İzleme card next to Konteynerler and Servisler:
// the security summary (GET …/security), the firewall and the listening ports
// (GET …/network). Read when the window opens and on "Yenile"; nothing here
// changes the machine. Logic and texts: DeviceNetworkSecurity in CenterCore.

@MainActor
enum DeviceNetworkWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceNetworkModel] = [:]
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
        let m = DeviceNetworkModel(app: app, subject: subject)
        let hosting = NSHostingController(rootView: DeviceNetworkView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceNetworkSecurity.title(device: subject.name)
        w.setContentSize(NSSize(width: 820, height: 680))
        w.contentMinSize = NSSize(width: 560, height: 420)
        WindowChrome.apply(w, hosting: hosting, id: "network")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceNetwork")
        let d = ServerWindowDelegate {
            DeviceNetworkWindows.windows[key] = nil
            DeviceNetworkWindows.models[key] = nil
            DeviceNetworkWindows.delegates[key] = nil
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
final class DeviceNetworkModel: ObservableObject {
    let subject: ServerSubject
    @Published private(set) var network: DeviceNetwork?
    @Published private(set) var security: SecuritySummary?
    @Published private(set) var networkError: String?
    @Published private(set) var securityError: String?
    @Published private(set) var loading = false
    @Published var exposedOnly = false

    private(set) weak var app: AppModel?

    init(app: AppModel, subject: ServerSubject) {
        self.app = app
        self.subject = subject
    }

    var visiblePorts: [ListeningPort] {
        DeviceNetworkSecurity.visiblePorts(network?.ports?.ports ?? [], exposedOnly: exposedOnly)
    }

    func refresh() { Task { await load() } }

    /// Both answers at once; one failing leaves the other on screen.
    func load() async {
        if loading { return }
        guard let app, let token = app.token else {
            networkError = L.t("Önce oturum aç.")
            securityError = nil
            return
        }
        loading = true
        defer { loading = false }
        let gateway = app.gateway
        let subject = self.subject
        let netTask = Task { try await gateway.network(token: token, subject: subject) }
        let secTask = Task { try await gateway.security(token: token, subject: subject) }
        let n = await netTask.result
        let s = await secTask.result
        switch n {
        case .success(let value): network = value; networkError = nil
        case .failure(let error):
            networkError = DeviceNetworkSecurity.error(error, subject: subject)
            if let g = error as? GatewayError, g.kind == .network {} else { network = nil }
        }
        switch s {
        case .success(let value): security = value; securityError = nil
        case .failure(let error):
            securityError = DeviceNetworkSecurity.error(error, subject: subject)
            if let g = error as? GatewayError, g.kind == .network {} else { security = nil }
        }
    }
}

// MARK: - view

struct DeviceNetworkView: View {
    @ObservedObject var model: DeviceNetworkModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    securitySection
                    firewallSection
                    portsSection
                }
                .padding(.bottom, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(12)
        .frame(minWidth: 560, maxWidth: .infinity, minHeight: 420, maxHeight: .infinity, alignment: .top)
        .navigationTitle(DeviceNetworkSecurity.title(device: model.subject.name))
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Ağ ve güvenlik")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.subject.name).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading { ProgressView().controlSize(.small) }
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            HStack(spacing: 8) {
                if let observed = DeviceContainers.observedText(model.security?.generatedAt) {
                    Text(observed).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                Text(DeviceNetworkSecurity.readonlyNote).font(.caption).foregroundStyle(.secondary)
            }
            .lineLimit(1)
        }
    }

    // MARK: Güvenlik özeti

    @ViewBuilder
    private var securitySection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(L.t("Güvenlik özeti")).font(.headline)
                if let s = model.security, let text = DeviceNetworkSecurity.summaryText(s) {
                    Text(text).font(.callout.weight(.semibold)).foregroundStyle(.orange)
                }
            }
            if let error = model.securityError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            } else if let s = model.security {
                if s.checks.isEmpty {
                    Text(DeviceNetworkSecurity.noChecksText).foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(s.checks) { c in
                            SecurityCheckRow(check: c)
                            if c.id != s.checks.last?.id { Divider() }
                        }
                    }
                    .padding(.horizontal, 10)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                }
            } else {
                loadingLine
            }
        }
    }

    // MARK: Güvenlik duvarı

    @ViewBuilder
    private var firewallSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L.t("Güvenlik duvarı")).font(.headline)
            if let error = model.networkError {
                ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
            } else if let net = model.network {
                if let fw = net.firewall {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            NetworkBadge(text: DeviceNetworkSecurity.firewallStateText(fw),
                                         tone: DeviceNetworkSecurity.firewallTone(fw))
                            let detail = DeviceNetworkSecurity.firewallDetailText(fw)
                            if !detail.isEmpty { Text(detail).foregroundStyle(.secondary) }
                        }
                        if !fw.summary.isEmpty {
                            Text(fw.summary).font(.callout).textSelection(.enabled)
                        }
                        ForEach(fw.profiles) { p in
                            HStack(spacing: 6) {
                                Text(p.name).fontWeight(.semibold)
                                Text(DeviceNetworkSecurity.profileText(p)).foregroundStyle(.secondary)
                            }
                            .font(.callout)
                        }
                        if let e = fw.error {
                            Text(e).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                } else if let e = net.firewallError {
                    ServerNotice(title: nil, text: e, kind: .warning)
                }
            } else {
                loadingLine
            }
        }
    }

    // MARK: Dinleyen portlar

    @ViewBuilder
    private var portsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(L.t("Dinleyen portlar")).font(.headline)
                if let ports = model.network?.ports {
                    Text(DeviceNetworkSecurity.countText(ports)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Toggle(DeviceNetworkSecurity.exposedOnlyText, isOn: $model.exposedOnly)
                    .toggleStyle(.checkbox)
                    .disabled(model.network?.ports == nil)
            }
            if model.networkError != nil {
                EmptyView()
            } else if let net = model.network {
                if let ports = net.ports {
                    if let note = DeviceNetworkSecurity.partialText(ports) {
                        Text(note).font(.caption).foregroundStyle(.secondary)
                    }
                    let rows = model.visiblePorts
                    if rows.isEmpty {
                        Text(model.exposedOnly ? DeviceNetworkSecurity.noExposedText : DeviceNetworkSecurity.noPortsText)
                            .foregroundStyle(.secondary)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(rows) { p in
                                ListeningPortRow(port: p)
                                Divider()
                            }
                        }
                        .padding(.horizontal, 10)
                        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                    }
                } else if let e = net.portsError {
                    ServerNotice(title: nil, text: e, kind: .warning)
                }
            } else {
                loadingLine
            }
        }
    }

    private var loadingLine: some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(L.t("Ağ ve güvenlik okunuyor…")).foregroundStyle(.secondary)
        }
    }
}

private struct SecurityCheckRow: View {
    let check: SecurityCheck

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            NetworkBadge(text: DeviceNetworkSecurity.statusText(check.status),
                         tone: DeviceNetworkSecurity.statusTone(check.status))
                .frame(minWidth: 70, alignment: .leading)
            VStack(alignment: .leading, spacing: 2) {
                Text(DeviceNetworkSecurity.checkTitle(check)).fontWeight(.semibold)
                if !check.detail.isEmpty {
                    Text(check.detail).font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .textSelection(.enabled)
            Spacer(minLength: 0)
        }
        .padding(.vertical, 6)
    }
}

private struct ListeningPortRow: View {
    let port: ListeningPort

    var body: some View {
        HStack(spacing: 10) {
            Text(port.proto.uppercased()).font(.caption.monospaced()).foregroundStyle(.secondary)
                .frame(width: 34, alignment: .leading)
            Text(DeviceNetworkSecurity.endpointText(port)).font(.callout.monospaced())
                .lineLimit(1).truncationMode(.middle)
                .frame(minWidth: 160, alignment: .leading)
            Text(DeviceNetworkSecurity.processText(port)).font(.callout).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 8)
            if port.exposed {
                NetworkBadge(text: DeviceNetworkSecurity.exposedBadge, tone: .warning)
            }
        }
        .textSelection(.enabled)
        .padding(.vertical, 4)
    }
}

/// A small coloured capsule: a status or the firewall's state.
private struct NetworkBadge: View {
    let text: String
    let tone: DeviceContainerTone

    private var color: Color {
        switch tone {
        case .good: return .green
        case .neutral: return .gray
        case .warning: return .orange
        case .bad: return .red
        }
    }

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(color.opacity(0.15), in: RoundedRectangle(cornerRadius: 5))
            .lineLimit(1)
            .fixedSize()
    }
}
