import SwiftUI
import UIKit
import CenterCore

// "Ağ ve güvenlik — <device>": a read-only look at an agent device or a shared
// SSH server, opened from its İzleme card next to Konteynerler and Servisler:
// the security summary, the firewall and the listening ports. Read when the
// screen opens, on "Yenile" and on pull to refresh; nothing here changes the
// machine. Same calls and wording as the Mac app (DeviceNetworkSecurity in CenterCore).

/// The device or shared SSH server whose network and security are shown (pushed onto İzleme's navigation).
struct NetworkTarget: Hashable, Identifiable {
    let subject: ServerSubject
    var id: String { subject.key }
    var name: String { subject.name }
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

    private(set) var credentials: () -> (GatewayClient, String)? = { nil }

    init(subject: ServerSubject) {
        self.subject = subject
    }

    func attach(_ model: AppModel) {
        credentials = { [weak model] in
            guard let model, let token = model.token else { return nil }
            return (model.gateway, token)
        }
    }

    var visiblePorts: [ListeningPort] {
        DeviceNetworkSecurity.visiblePorts(network?.ports?.ports ?? [], exposedOnly: exposedOnly)
    }

    /// Both answers at once; one failing leaves the other on screen.
    func load() async {
        if loading { return }
        guard let creds = credentials() else {
            networkError = L.t("Önce oturum aç.")
            securityError = nil
            return
        }
        let (gateway, token) = creds
        loading = true
        defer { loading = false }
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

struct DeviceNetworkView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model: DeviceNetworkModel

    init(target: NetworkTarget) {
        _model = StateObject(wrappedValue: DeviceNetworkModel(subject: target.subject))
    }

    var body: some View {
        List {
            Section {
                Text(DeviceNetworkSecurity.readonlyNote).font(.caption).foregroundStyle(.secondary)
                if let observed = DeviceContainers.observedText(model.security?.generatedAt) {
                    Text(observed).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            .listRowBackground(Color.clear)
            securitySection
            firewallSection
            portsSection
        }
        .brandScreen()
        .navigationTitle(DeviceNetworkSecurity.title(device: model.subject.name))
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
            await model.load()
        }
    }

    // MARK: Güvenlik özeti

    private var securitySection: some View {
        Section {
            if let error = model.securityError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            } else if let s = model.security {
                if s.checks.isEmpty {
                    Text(DeviceNetworkSecurity.noChecksText).foregroundStyle(.secondary)
                }
                ForEach(s.checks) { c in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(DeviceNetworkSecurity.checkTitle(c)).font(.body.weight(.semibold))
                            Spacer(minLength: 4)
                            NetworkBadge(text: DeviceNetworkSecurity.statusText(c.status),
                                         tone: DeviceNetworkSecurity.statusTone(c.status))
                        }
                        if !c.detail.isEmpty {
                            Text(c.detail).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .combine)
                    .brandRow()
                }
            } else {
                loadingRow
            }
        } header: {
            HStack(spacing: 6) {
                Text(L.t("Güvenlik özeti"))
                if let s = model.security, let text = DeviceNetworkSecurity.summaryText(s) {
                    Text(text).foregroundStyle(Brand.warning)
                }
            }
        }
    }

    // MARK: Güvenlik duvarı

    private var firewallSection: some View {
        Section(L.t("Güvenlik duvarı")) {
            if let error = model.networkError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            } else if let net = model.network {
                if let fw = net.firewall {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            NetworkBadge(text: DeviceNetworkSecurity.firewallStateText(fw),
                                         tone: DeviceNetworkSecurity.firewallTone(fw))
                            let detail = DeviceNetworkSecurity.firewallDetailText(fw)
                            if !detail.isEmpty {
                                Text(detail).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        if !fw.summary.isEmpty {
                            Text(fw.summary).font(.callout)
                        }
                        if let e = fw.error {
                            Text(e).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .brandRow()
                    ForEach(fw.profiles) { p in
                        HStack {
                            Text(p.name).font(.callout.weight(.semibold))
                            Spacer(minLength: 4)
                            Text(DeviceNetworkSecurity.profileText(p)).font(.caption).foregroundStyle(.secondary)
                        }
                        .brandRow()
                    }
                } else if let e = net.firewallError {
                    Label(e, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.warning)
                }
            } else {
                loadingRow
            }
        }
    }

    // MARK: Dinleyen portlar

    private var portsSection: some View {
        Section {
            if model.networkError != nil {
                EmptyView()
            } else if let net = model.network {
                if let ports = net.ports {
                    Toggle(DeviceNetworkSecurity.exposedOnlyText, isOn: $model.exposedOnly)
                        .tint(Brand.accent)
                        .brandRow()
                    if let note = DeviceNetworkSecurity.partialText(ports) {
                        Label(note, systemImage: "info.circle").font(.footnote).foregroundStyle(.secondary)
                    }
                    let rows = model.visiblePorts
                    if rows.isEmpty {
                        Text(model.exposedOnly ? DeviceNetworkSecurity.noExposedText : DeviceNetworkSecurity.noPortsText)
                            .foregroundStyle(.secondary)
                    }
                    ForEach(rows) { p in
                        PortRow(port: p).brandRow()
                    }
                } else if let e = net.portsError {
                    Label(e, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.warning)
                }
            } else {
                loadingRow
            }
        } header: {
            HStack(spacing: 6) {
                Text(L.t("Dinleyen portlar"))
                if let ports = model.network?.ports {
                    Text(DeviceNetworkSecurity.countText(ports)).monospacedDigit()
                }
            }
        }
    }

    private var loadingRow: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(L.t("Ağ ve güvenlik okunuyor…")).foregroundStyle(.secondary)
        }
    }
}

/// One listening port: protocol and address, the process, "dışa açık".
private struct PortRow: View {
    let port: ListeningPort

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(port.proto.uppercased()).font(.caption.monospaced()).foregroundStyle(.secondary)
                Text(DeviceNetworkSecurity.endpointText(port)).font(.callout.monospaced())
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 4)
                if port.exposed {
                    NetworkBadge(text: DeviceNetworkSecurity.exposedBadge, tone: .warning)
                }
            }
            Text(DeviceNetworkSecurity.processText(port)).font(.caption).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.tail)
        }
        .padding(.vertical, 1)
        .accessibilityElement(children: .combine)
    }
}

private struct NetworkBadge: View {
    let text: String
    let tone: DeviceContainerTone

    private var color: Color {
        switch tone {
        case .good: return Brand.success
        case .neutral: return Color.secondary
        case .warning: return Brand.warning
        case .bad: return Brand.danger
        }
    }

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }
}
