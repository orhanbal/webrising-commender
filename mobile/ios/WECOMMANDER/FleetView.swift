import SwiftUI
import UIKit
import CenterCore

/// "Güncelle" waiting for confirmation: one device or "Tümünü güncelle".
struct FleetUpdateTarget: Identifiable {
    let devices: [(id: String, name: String)]
    let all: Bool
    var id: String { devices.map { $0.id }.joined(separator: ",") }

    var question: String {
        if !all, let only = devices.first { return FleetUpdate.confirmText(only.name) }
        return L.f("{0} cihaz güncellensin mi? Cihazlardaki WECOMMANDER kısa bir süre yeniden başlayacak.", devices.count)
    }
}

/// What the server answered, shown after "Güncelle".
struct FleetUpdateOutcome: Identifiable {
    let id = UUID()
    let text: String
    /// A Linux agent without root: the one-time sudo command is shown with a copy button.
    let needsRoot: Bool
}

/// The two tabs of İzleme.
enum FleetTab: Hashable { case devices, live }

/// İzleme: "Cihazlar", a card per device with its CPU, memory and disk as
/// numbers and bars, network, load, uptime and update progress, read every 5
/// seconds while on screen (3 while an update runs); "Canlı Akış", the AI's
/// tool calls as they happen (LiveView.swift).
struct FleetView: View {
    @EnvironmentObject var model: AppModel
    @State private var tab = FleetTab.devices
    @State private var query = ""
    /// The device whose "Süreçler" is open (pushed onto this navigation).
    @State private var processes: ProcessesTarget?
    /// The device or shared SSH server whose "Konteynerler" is open.
    @State private var containers: ContainersTarget?
    /// The device or shared SSH server whose "Servisler" is open.
    @State private var services: ServicesTarget?
    /// The device or shared SSH server whose "Ağ ve güvenlik" is open.
    @State private var network: NetworkTarget?
    /// The device or shared SSH server whose Terminal or Dosyalar is open.
    @State private var workspace: WorkspaceTarget?
    /// The device or SSH server whose "Yapay zekâ yetkileri" is open.
    @State private var permissions: AiPermissionsTarget?
    /// The device or SSH server whose "Geçmiş" (the server's metric history) is open.
    @State private var history: HistoryTarget?
    /// The device or SSH server whose "İşlemler" (approved operations) is open.
    @State private var operations: OperationsTarget?
    /// The agent device whose "Öneriler" (AI remediation proposals) is open.
    @State private var remediations: RemediationsTarget?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker(L.t("İzleme"), selection: $tab) {
                    Text(L.t("Cihazlar")).tag(FleetTab.devices)
                    Text(L.t("Canlı Akış")).tag(FleetTab.live)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                if tab == .live {
                    LiveActivityView(live: model.live)
                } else {
                    devicesList
                }
            }
            .background(Brand.background)
            .navigationTitle(L.t("İzleme"))
            .navigationDestination(item: $processes) { target in DeviceProcessesView(target: target) }
            .navigationDestination(item: $containers) { target in DeviceContainersView(target: target) }
            .navigationDestination(item: $services) { target in DeviceServicesView(target: target) }
            .navigationDestination(item: $network) { target in DeviceNetworkView(target: target) }
            .navigationDestination(item: $workspace) { target in WorkspaceDestination(target: target) }
            .navigationDestination(item: $permissions) { target in AiPermissionsView(target: target) }
            .navigationDestination(item: $history) { target in PhoneMetricHistoryView(target: target) }
            .navigationDestination(item: $operations) { target in PhoneOperationsView(target: target) }
            .navigationDestination(item: $remediations) { target in PhoneRemediationsView(target: target) }
        }
        .onAppear { model.fleetVisible = true }
        .onDisappear { model.fleetVisible = false }
    }

    /// "2 cihaz güncelleniyor" while updates run.
    private var updatingText: String? { UpdateProgressText.summary(running: model.updatingCount) }

    private var devicesList: some View {
        List {
            if let error = model.fleetError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
            }
            if let updatingText {
                Label(updatingText, systemImage: "arrow.triangle.2.circlepath")
                    .font(.footnote.weight(.semibold)).foregroundStyle(Brand.accent)
            }
            if model.canUpdateDevices && FleetUpdate.showsUpdateAll(model.devices) {
                Button { model.askUpdateAll() } label: {
                    Label(L.t("Tümünü güncelle"), systemImage: "arrow.down.circle")
                }
                .brandRow()
            }
            if !model.fleetLoaded {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("Cihazlar okunuyor…")).foregroundStyle(.secondary)
                }
            } else if model.fleet.isEmpty {
                Text(L.t("Henüz cihaz yok.")).foregroundStyle(.secondary)
            } else {
                Picker(L.t("Filtre"), selection: $model.fleetFilter) {
                    ForEach(FleetFilter.allCases, id: \.self) { filter in
                        Text(filter.title).tag(filter)
                    }
                }
                .pickerStyle(.segmented)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                if visible.isEmpty {
                    Text(L.t("Eşleşen cihaz yok.")).foregroundStyle(.secondary)
                }
            }
            ForEach(visible) { item in
                FleetCardRow(item: item, device: model.devices.first { $0.id == item.id },
                             openProcesses: {
                                 processes = ProcessesTarget(id: item.id, name: item.name, agentCanEnd: item.canEndProcesses)
                             },
                             // An SSH server's İzleme id is its target_id: the same screens over its computer.
                             openContainers: { containers = ContainersTarget(subject: ServerSubject(fleetItem: item)) },
                             openServices: { services = ServicesTarget(subject: ServerSubject(fleetItem: item)) },
                             openNetwork: { network = NetworkTarget(subject: ServerSubject(fleetItem: item)) },
                             openTerminal: { workspace = WorkspaceTarget(subject: ServerSubject(fleetItem: item), screen: .terminal) },
                             openFiles: { workspace = WorkspaceTarget(subject: ServerSubject(fleetItem: item), screen: .files) },
                             // An SSH server's İzleme id is its target_id.
                             openPermissions: {
                                 permissions = AiPermissionsTarget(kind: item.isSSH ? .ssh : .device, id: item.id, name: item.name)
                             },
                             openHistory: { history = HistoryTarget(subject: ServerSubject(fleetItem: item)) },
                             // An SSH server's İzleme id is its target_id ("ssh-…"), as the operations list expects.
                             openOperations: { operations = OperationsTarget(deviceId: item.id, name: item.name) },
                             // A remediation proposal cannot target an SSH server: agent devices only.
                             openRemediations: remediationsAction(item))
                    .listRowBackground(
                        RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                            .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                            .padding(.vertical, 6)
                    )
                    .listRowSeparator(.hidden)
                    .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
            }
        }
        .brandScreen()
        .searchable(text: $query, prompt: L.t("Ad, ana makine adı veya IP ara"))
        .refreshable { await model.refreshFleet() }
    }

    /// "Öneriler" of an agent device; nil for an SSH server (a remediation proposal cannot target one).
    private func remediationsAction(_ item: FleetItem) -> (() -> Void)? {
        guard !item.isSSH else { return nil }
        return { remediations = RemediationsTarget(deviceId: item.id, name: item.name) }
    }

    /// The cards for the chip and the search, most important first (FleetSort in CenterCore).
    private var visible: [FleetItem] {
        FleetSort.visible(model.fleet, filter: model.fleetFilter, query: query)
    }
}

struct FleetCardRow: View {
    @EnvironmentObject var model: AppModel
    let item: FleetItem
    let device: Device?
    /// "Süreçler" of an online device.
    var openProcesses: (() -> Void)? = nil
    /// "Konteynerler" of an online device: its Docker containers.
    var openContainers: (() -> Void)? = nil
    /// "Servisler" of an online device: its systemd services.
    var openServices: (() -> Void)? = nil
    /// "Ağ ve güvenlik" of an online device or shared SSH server: ports, firewall, security summary (read-only).
    var openNetwork: (() -> Void)? = nil
    /// "Terminal" and "Dosyalar" of an online device or shared SSH server (an SSH server's
    /// Terminal: admins and owners, not on a read-only share).
    var openTerminal: (() -> Void)? = nil
    var openFiles: (() -> Void)? = nil
    /// "Yapay zekâ yetkileri" of the device or SSH server (in the card's menu).
    var openPermissions: (() -> Void)? = nil
    /// "Geçmiş": the server's metric history of the device or SSH server (any state).
    var openHistory: (() -> Void)? = nil
    /// "İşlemler": the approved operations of the device or SSH server (in the card's menu).
    var openOperations: (() -> Void)? = nil
    /// "Öneriler": the AI's remediation proposals of the agent device (in the card's menu; nil for an SSH server).
    var openRemediations: (() -> Void)? = nil
    /// Yeniden başlat / Kapat waiting for the typed name.
    @State private var powerAsk: PowerAction?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle().fill(statusColor).frame(width: 10, height: 10)
                Text(item.name).font(.headline).lineLimit(1)
                if item.isSSH {
                    FleetSSHBadge()
                }
                Spacer()
                Text(item.statusText(now: model.now)).font(.caption)
                    .foregroundStyle(item.status == .unresponsive || item.isBooted ? Brand.warning : Color.secondary)
                    .lineLimit(1)
            }
            if let viaText = item.viaText {
                Text(viaText).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            if !subtitle.isEmpty {
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            if let os = item.health?.osVersion {
                Text(os).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            // "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi" (red), "Kapatıldı".
            let power = MachinePower.stateText(item.powerOperation)
            if !power.isEmpty {
                Text(power)
                    .font(.caption.weight(MachinePower.isCritical(item.powerOperation) ? .semibold : .regular))
                    .foregroundStyle(MachinePower.isCritical(item.powerOperation) ? Brand.danger
                        : item.powerOperation?.state == "back" ? Brand.success : Brand.warning)
            }
            // P6b: the agent refuses new high-risk operations until a person resets its journal.
            if !item.isSSH, Remediations.journalCorrupt(item.operationJournal ?? device?.operationJournal) {
                PhoneJournalWarning(deviceId: item.id, deviceName: item.name)
            }
            // SSH servers have no agent: no update button or progress. An old record of a
            // re-enrolled machine, or a device offline for more than 10 minutes, never shows a
            // "waiting for the update" bar (CenterCore DeviceIdentity).
            if !item.isSSH {
                switch DeviceIdentity.shown(
                    supersededBy: item.supersededBy ?? device?.supersededBy,
                    updateOffline: item.updateOffline || device?.updateOffline == true,
                    progress: UpdateProgressText.newest(item.update, device?.update),
                    online: item.online, lastSeenAt: item.lastSeenAt ?? device?.lastSeenAt, now: model.now) {
                case .superseded:
                    PhoneSupersededRecord(deviceId: item.id, deviceName: item.name)
                case .offlineWaiting:
                    Text(DeviceIdentity.offlineUpdateText).font(.caption).foregroundStyle(.secondary)
                case .normal:
                    if let device {
                        FleetUpdateLine(device: device, progress: item.update)
                    } else if let progress = item.update {
                        UpdateProgressBar(progress: progress, now: model.now)
                    }
                }
            }
            if item.status == .online, let health = item.health {
                FleetBar(title: L.t("İşlemci"), value: health.cpuPercent, note: FleetTemperature.cpuText(health),
                         noteLevel: FleetTemperature.cpuLevel(health.cpuTemperatureC))
                FleetBar(title: L.t("Bellek"), value: health.memoryPercent)
                FleetBar(title: L.t("Disk"), value: health.diskPercent)
                if let disk = FleetMath.diskText(health) {
                    Text(disk).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                FleetGpuLines(health: health)
                let parts = detailParts(health)
                if !parts.isEmpty {
                    Text(parts.joined(separator: "  ·  ")).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                HStack(spacing: 8) {
                    if let address = FleetText.primaryAddress(health) {
                        FleetAddressButton(address: address)
                    }
                    Spacer(minLength: 0)
                    processesButton
                }
            } else if item.status == .online {
                HStack { Spacer(minLength: 0); processesButton }
            } else if item.status == .unresponsive {
                Text(item.errorText ?? L.t("Yanıt vermiyor")).font(.caption).foregroundStyle(Brand.warning)
                if !item.isSSH, let latency = FleetText.latency(item.rttMs) {
                    Text(latency).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                HStack { Spacer(minLength: 0); historyButton }
            } else {
                // The server keeps the history: it is there while the machine is off too.
                HStack { Spacer(minLength: 0); historyButton }
            }
        }
        .padding(.vertical, 4)
        .contextMenu {
            if item.status == .online, !item.isSSH {
                if let openProcesses {
                    Button { openProcesses() } label: { Label(L.t("Süreçler"), systemImage: "list.bullet.rectangle") }
                }
                if let openContainers {
                    Button { openContainers() } label: { Label(L.t("Konteynerler"), systemImage: "shippingbox") }
                }
                if let openServices {
                    Button { openServices() } label: { Label(L.t("Servisler"), systemImage: "gearshape.2") }
                }
                if let openNetwork {
                    Button { openNetwork() } label: { Label(L.t("Ağ ve güvenlik"), systemImage: "network.badge.shield.half.filled") }
                }
                if let openTerminal {
                    Button { openTerminal() } label: { Label(L.t("Terminal"), systemImage: "terminal") }
                }
                if let openFiles {
                    Button { openFiles() } label: { Label(L.t("Dosyalar"), systemImage: "folder") }
                }
            }
            // A shared SSH server: Konteynerler, Servisler, Terminal and Dosyalar over the computer that reaches it.
            if item.status == .online, item.isSSH {
                if let openContainers {
                    Button { openContainers() } label: { Label(L.t("Konteynerler"), systemImage: "shippingbox") }
                }
                if let openServices {
                    Button { openServices() } label: { Label(L.t("Servisler"), systemImage: "gearshape.2") }
                }
                if let openNetwork {
                    Button { openNetwork() } label: { Label(L.t("Ağ ve güvenlik"), systemImage: "network.badge.shield.half.filled") }
                }
                if let openTerminal, sshTerminal {
                    Button { openTerminal() } label: { Label(L.t("Terminal"), systemImage: "terminal") }
                }
                if let openFiles {
                    Button { openFiles() } label: { Label(L.t("Dosyalar"), systemImage: "folder") }
                }
            }
            if let openHistory {
                Button { openHistory() } label: { Label(L.t("Geçmiş"), systemImage: "chart.xyaxis.line") }
            }
            if let openOperations {
                Button { openOperations() } label: { Label(L.t("İşlemler"), systemImage: "list.bullet.rectangle") }
            }
            if let openRemediations {
                Button { openRemediations() } label: { Label(L.t("Öneriler"), systemImage: "wand.and.stars") }
            }
            if let openPermissions {
                Button { openPermissions() } label: { Label(L.t("Yapay zekâ yetkileri"), systemImage: "lock.shield") }
            }
            // Admins only; never for an SSH server shared read-only (canPower is false there).
            if MachinePower.shows(item, role: model.me?.role) {
                Divider()
                Button(role: .destructive) { powerAsk = .restart } label: {
                    Label(MachinePower.menuText(.restart), systemImage: "arrow.clockwise.circle")
                }
                Button(role: .destructive) { powerAsk = .shutdown } label: {
                    Label(MachinePower.menuText(.shutdown), systemImage: "power")
                }
            }
        }
        .sheet(item: $powerAsk) { action in
            MachinePowerView(subject: ServerSubject(fleetItem: item), action: action)
                .environmentObject(model)
        }
    }

    /// "Süreçler": the device's processes, listed and ended over the server.
    /// "Terminal" and "Dosyalar" next to it, the same rule: online agent devices.
    /// An online shared SSH server has "Konteynerler", "Servisler", "Dosyalar" and, for admins
    /// and owners when it is not shared read-only, "Terminal".
    /// "Geçmiş": the server's metric history (read-only).
    @ViewBuilder
    private var historyButton: some View {
        if let openHistory {
            Button { openHistory() } label: {
                Label(L.t("Geçmiş"), systemImage: "chart.xyaxis.line")
            }
            .labelStyle(.iconOnly)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .tint(Brand.accent)
            .accessibilityLabel(L.t("Geçmiş"))
        }
    }

    @ViewBuilder
    private var processesButton: some View {
        historyButton
        if item.isSSH {
            if let openContainers {
                Button { openContainers() } label: {
                    Label(L.t("Konteynerler"), systemImage: "shippingbox")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Konteynerler"))
            }
            if let openServices {
                Button { openServices() } label: {
                    Label(L.t("Servisler"), systemImage: "gearshape.2")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Servisler"))
            }
            if let openNetwork {
                Button { openNetwork() } label: {
                    Label(L.t("Ağ ve güvenlik"), systemImage: "network.badge.shield.half.filled")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Ağ ve güvenlik"))
            }
            if let openTerminal, sshTerminal {
                Button { openTerminal() } label: {
                    Label(L.t("Terminal"), systemImage: "terminal")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Terminal"))
            }
            if let openFiles {
                Button { openFiles() } label: {
                    Label(L.t("Dosyalar"), systemImage: "folder")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Dosyalar"))
            }
        } else {
            if let openProcesses {
                Button { openProcesses() } label: {
                    Label(L.t("Süreçler"), systemImage: "list.bullet.rectangle")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
            }
            if let openContainers {
                Button { openContainers() } label: {
                    Label(L.t("Konteynerler"), systemImage: "shippingbox")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Konteynerler"))
            }
            if let openServices {
                Button { openServices() } label: {
                    Label(L.t("Servisler"), systemImage: "gearshape.2")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Servisler"))
            }
            if let openNetwork {
                Button { openNetwork() } label: {
                    Label(L.t("Ağ ve güvenlik"), systemImage: "network.badge.shield.half.filled")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Ağ ve güvenlik"))
            }
            if let openTerminal {
                Button { openTerminal() } label: {
                    Label(L.t("Terminal"), systemImage: "terminal")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Terminal"))
            }
            if let openFiles {
                Button { openFiles() } label: {
                    Label(L.t("Dosyalar"), systemImage: "folder")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.accent)
                .accessibilityLabel(L.t("Dosyalar"))
            }
        }
    }

    /// An SSH server's Terminal: admins and owners, online, not shared read-only.
    private var sshTerminal: Bool { DeviceTerminal.shows(item, role: model.me?.role) }

    private var statusColor: Color {
        switch item.status {
        case .online: return Brand.success
        case .unresponsive: return Brand.warning
        // On, no one signed in (DevicePresence.swift): amber, not the grey of offline.
        case .offline: return item.isBooted ? Brand.warning : Color.secondary
        }
    }

    /// "Platform · Sürüm 1.2.3"; an SSH server has no agent version.
    private var subtitle: String {
        let platform = AgentDevices.platformName(item.platform)
        let agentVersion = item.isSSH ? nil : (item.agentVersion ?? device?.agentVersion)
        let version = agentVersion.map { L.f("Sürüm {0}", $0) } ?? ""
        return [platform, version].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Network, load, swap, uptime, ping and network errors; SSH servers have no
    /// network speed or ping (nothing is shown, never 0).
    private func detailParts(_ health: FleetHealth) -> [String] {
        let ssh = item.isSSH
        let rates = ssh ? nil : model.fleetRates[item.id]
        let candidates: [String?] = [
            ssh ? nil : FleetMath.networkText(rx: rates?.rx, tx: rates?.tx).map { L.f("Ağ {0}", $0) },
            FleetText.load(health, platform: item.platform),
            FleetText.swap(health),
            FleetMath.uptimeText(health.uptimeSeconds).map { L.f("Açık {0}", $0) },
            ssh ? nil : FleetText.latency(item.rttMs),
            FleetText.networkErrors(health.networkErrors),
        ]
        return candidates.compactMap { $0 }
    }
}

/// The small "SSH" mark of a saved SSH server's card.
struct FleetSSHBadge: View {
    var body: some View {
        Text("SSH")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .foregroundStyle(Brand.accent)
            .background(Brand.accent.opacity(0.16), in: Capsule())
            .accessibilityLabel(L.t("SSH sunucusu"))
    }
}

/// The device's first address; a tap copies it.
struct FleetAddressButton: View {
    let address: String
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = address
            copied = true
            Task {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                copied = false
            }
        } label: {
            Text(copied ? L.t("Kopyalandı") : address)
                .font(.caption.monospacedDigit())
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .buttonStyle(.borderless)
        .tint(Brand.accent)
        .accessibilityHint(L.t("IP adresini kopyala"))
    }
}

/// An old record of a machine that enrolled again (CenterCore DeviceIdentity): the note and,
/// for admins and owners, "Eski kaydı kaldır" after a confirmation (the server's normal revoke).
struct PhoneSupersededRecord: View {
    @EnvironmentObject var model: AppModel
    let deviceId: String
    let deviceName: String
    @State private var asking = false
    @State private var working = false
    @State private var failure: String?
    @State private var done = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(done ? DeviceIdentity.removedText : DeviceIdentity.supersededText)
                .font(.caption.weight(.semibold)).foregroundStyle(done ? Brand.success : Brand.warning)
            if let failure {
                Text(failure).font(.caption).foregroundStyle(Brand.danger)
            }
            if !done && model.canUpdateDevices {
                HStack(spacing: 8) {
                    Button(DeviceIdentity.removeButton, role: .destructive) { asking = true }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(working)
                    if working { ProgressView() }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .alert(DeviceIdentity.removeTitle(deviceName), isPresented: $asking) {
            Button(DeviceIdentity.removeButton, role: .destructive) { Task { await remove() } }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(DeviceIdentity.removeText)
        }
    }

    private func remove() async {
        working = true
        failure = nil
        defer { working = false }
        do {
            try await model.removeOldRecord(deviceId: deviceId)
            done = true
        } catch {
            failure = DeviceIdentity.removeErrorText(error)
        }
    }
}

/// The progress bar while an update runs (a short green or red line once it
/// ended) and the one update button (UpdateActionButton).
struct FleetUpdateLine: View {
    @EnvironmentObject var model: AppModel
    let device: Device
    /// The same device's progress from İzleme; the fresher of the two is shown.
    var progress: DeviceUpdateProgress? = nil

    private var current: DeviceUpdateProgress? { UpdateProgressText.newest(progress, device.update) }
    private var action: FleetUpdate.Action { FleetUpdate.action(device, progress: current) }

    var body: some View {
        if current != nil || action != .hidden {
            VStack(alignment: .leading, spacing: 6) {
                if let current {
                    UpdateProgressBar(progress: current, now: model.now)
                }
                UpdateActionButton(device: device, action: action)
            }
        }
    }
}

/// One button per device: "Güncelleme var" (asks to update, as "Güncelle" did),
/// a muted "Güncel", "Güncelleme bekleniyor…", or nothing.
struct UpdateActionButton: View {
    @EnvironmentObject var model: AppModel
    let device: Device
    let action: FleetUpdate.Action

    private var busy: Bool { model.updatesInFlight.contains(device.id) }

    var body: some View {
        switch action {
        case .hidden:
            EmptyView()
        case .update:
            Button(L.t("Güncelleme var")) { model.askUpdate(device) }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(Brand.warning)
                .disabled(!model.canUpdateDevices || busy)
        case .upToDate:
            Button(FleetUpdate.upToDateText(device)) {}
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(true)
        case .waiting:
            Button(L.t("Güncelleme bekleniyor…")) {}
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(true)
        }
    }
}

/// One line per graphics card (at most two, "+N GPU" for the rest): name, use, VRAM and
/// temperature (warning from 85 °C, danger from 95 °C). Nothing when the device reported none.
struct FleetGpuLines: View {
    let health: FleetHealth

    var body: some View {
        let shown = FleetTemperature.shown(health)
        if !shown.gpus.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(shown.gpus.enumerated()), id: \.offset) { _, gpu in
                    HStack(spacing: 6) {
                        Text(FleetTemperature.gpuText(gpu, temperature: false))
                            .foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                        if let temp = FleetTemperature.celsius(gpu.temperatureC) {
                            Text(temp).foregroundStyle(FleetBar.temperatureColor(FleetTemperature.gpuLevel(gpu.temperatureC)))
                        }
                    }
                    .font(.caption.monospacedDigit())
                }
                if let more = FleetTemperature.moreText(shown.more) {
                    Text(more).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
    }
}

/// A number and a simple bar: accent, warning from 75 %, danger from 90 %.
struct FleetBar: View {
    let title: String
    let value: Double?
    /// "CPU 72 °C" next to the number; nil: nothing.
    var note: String? = nil
    var noteLevel: FleetLevel = .normal

    /// A temperature's colour: secondary, warning or danger.
    static func temperatureColor(_ level: FleetLevel) -> Color {
        switch level {
        case .danger: return Brand.danger
        case .warning: return Brand.warning
        case .normal: return .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(title).font(.caption)
                Spacer()
                if let note {
                    Text(note).font(.caption.monospacedDigit()).foregroundStyle(Self.temperatureColor(noteLevel))
                }
                Text(value.map { Percent.text($0) } ?? "–").font(.caption.monospacedDigit().weight(.semibold))
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Brand.stroke)
                    Capsule().fill(color)
                        .frame(width: geo.size.width * CGFloat(min(max(value ?? 0, 0), 100)) / 100)
                }
            }
            .frame(height: 6)
        }
    }

    private var color: Color {
        switch FleetMath.level(value) {
        case .danger: return Brand.danger
        case .warning: return Brand.warning
        case .normal: return Brand.accent
        }
    }
}

/// The confirmation and the result of "Güncelle", shared by İzleme and Cihazlar.
struct FleetUpdateDialogs: ViewModifier {
    @ObservedObject var model: AppModel

    func body(content: Content) -> some View {
        content
            .alert(L.t("Güncelle"), isPresented: Binding(get: { model.updateConfirm != nil }, set: { if !$0 { model.updateConfirm = nil } }),
                   presenting: model.updateConfirm) { target in
                Button(L.t("Güncelle")) { Task { await model.runUpdate(target) } }
                Button(L.t("Vazgeç"), role: .cancel) {}
            } message: { target in
                Text(target.question)
            }
            .alert(L.t("Güncelle"), isPresented: Binding(get: { model.updateOutcome != nil }, set: { if !$0 { model.updateOutcome = nil } }),
                   presenting: model.updateOutcome) { outcome in
                if outcome.needsRoot {
                    Button(L.t("Komutu kopyala")) { UIPasteboard.general.string = FleetUpdate.rootCommand }
                }
                Button(L.t("Tamam"), role: .cancel) {}
            } message: { outcome in
                Text(outcome.needsRoot
                     ? outcome.text + "\n\n" + L.t("O sunucuda bir kez bu komutu çalıştır; sonraki güncellemeler buradan yapılır:") + "\n" + FleetUpdate.rootCommand
                     : outcome.text)
            }
    }
}
