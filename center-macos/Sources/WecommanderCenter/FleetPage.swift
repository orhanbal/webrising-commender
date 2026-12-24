import AppKit
import CenterCore
import SwiftUI

/// "Güncelle" waiting for the person's confirmation: one device or "Tümünü güncelle".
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
    /// A Linux agent without root: show the one-time sudo command with a copy button.
    let needsRoot: Bool
}

extension AppModel {
    /// Admins and owners see "Güncelle"; until the role is known it is shown too (the server answers 403 otherwise).
    var canUpdateDevices: Bool { FleetUpdate.canUpdate(role: me?.role) }

    func askUpdate(_ device: Device) {
        updateConfirm = FleetUpdateTarget(devices: [(id: device.id, name: device.name)], all: false)
    }

    /// "Tümünü güncelle": every online device with an update, confirmed once.
    func askUpdateAll() {
        let targets = FleetUpdate.updateAllTargets(devices, inFlight: updatesInFlight)
        guard !targets.isEmpty else {
            updateOutcome = FleetUpdateOutcome(text: L.t("Güncellenecek çevrimiçi cihaz yok."), needsRoot: false)
            return
        }
        updateConfirm = FleetUpdateTarget(devices: targets.map { (id: $0.id, name: $0.name) }, all: true)
    }

    /// Posts the update for each device (one request per device at a time), then refreshes the device list.
    func runUpdate(_ target: FleetUpdateTarget) async {
        guard let token else {
            updateOutcome = FleetUpdateOutcome(text: L.t("Önce oturum aç."), needsRoot: false)
            return
        }
        let gateway = self.gateway
        var lines: [String] = []
        var needsRoot = false
        for device in target.devices {
            guard updatesInFlight.insert(device.id).inserted else { continue }
            do {
                let result = try await gateway.requestAgentUpdate(token: token, deviceId: device.id)
                lines.append(FleetUpdate.resultText(result, name: device.name))
            } catch {
                if FleetUpdate.needsRoot(error) {
                    needsRoot = true
                    lines.append(device.name + ": " + FleetUpdate.errorText(error, name: device.name))
                } else {
                    lines.append(FleetUpdate.errorText(error, name: device.name))
                }
            }
            updatesInFlight.remove(device.id)
        }
        requestSync()
        guard !lines.isEmpty else { return }
        updateOutcome = FleetUpdateOutcome(text: lines.joined(separator: "\n"), needsRoot: needsRoot)
    }

    /// "İzleme geçmişini kaydet"; with no folder yet the picker opens first (the AI log's folder).
    func setMonitorHistoryEnabled(_ on: Bool) {
        if on && (settings.aiLogFolder ?? "").isEmpty {
            guard let path = AiLogRecorder.pickFolder(current: nil) else { return }
            update { $0.aiLogFolder = path }
            aiLog.restart()
        }
        update { $0.monitorHistoryEnabled = on }
        fleet.restartHistory()
    }

    func setMonitorAlerts(_ on: Bool) {
        update { $0.monitorAlerts = on }
    }

    /// İzleme's chip ("Tümü", "Sorunlu"…), remembered in the settings.
    var fleetFilter: FleetFilter { FleetFilter(saved: settings.fleetFilter) }

    func setFleetFilter(_ filter: FleetFilter) {
        guard filter != fleetFilter else { return }
        update { $0.fleetFilter = filter == .all ? nil : filter.rawValue }
    }
}

/// The confirmation and the result of "Güncelle", for the İzleme page and the Servers list.
struct FleetUpdateDialogs: ViewModifier {
    @ObservedObject var app: AppModel

    func body(content: Content) -> some View {
        content
            .alert(L.t("Güncelle"), isPresented: Binding(get: { app.updateConfirm != nil }, set: { if !$0 { app.updateConfirm = nil } }),
                   presenting: app.updateConfirm) { target in
                Button(L.t("Güncelle")) { Task { await app.runUpdate(target) } }
                Button(L.t("Vazgeç"), role: .cancel) {}
            } message: { target in
                Text(target.question)
            }
            .sheet(item: $app.updateOutcome) { outcome in
                FleetUpdateResultSheet(outcome: outcome) { app.updateOutcome = nil }
            }
    }
}

struct FleetUpdateResultSheet: View {
    let outcome: FleetUpdateOutcome
    let close: () -> Void
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L.t("Güncelle")).font(.headline)
            Text(outcome.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            if outcome.needsRoot {
                Text(L.t("O sunucuda bir kez bu komutu çalıştır; sonraki güncellemeler buradan yapılır:"))
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Text(FleetUpdate.rootCommand)
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                Button(copied ? L.t("Kopyalandı") : L.t("Komutu kopyala")) {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(FleetUpdate.rootCommand, forType: .string)
                    copied = true
                }
            }
            HStack {
                Spacer()
                Button(L.t("Tamam")) { close() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 460)
    }
}

// MARK: - the page

/// The two tabs of İzleme.
enum FleetTab: Hashable { case devices, live }

/// İzleme: "Cihazlar", a card per device with live CPU, memory, disk, network,
/// load and uptime, ten minutes of CPU and memory, "Güncelle" and its progress;
/// "Canlı Akış", the AI's tool calls as they happen (LiveActivityView.swift).
struct FleetPage: View {
    @ObservedObject var app: AppModel
    @ObservedObject var fleet: FleetMonitor
    @State private var tab = FleetTab.devices
    @State private var query = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Picker(L.t("İzleme"), selection: $tab) {
                Text(L.t("Cihazlar")).tag(FleetTab.devices)
                Text(L.t("Canlı Akış")).tag(FleetTab.live)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 320)
            .padding(.horizontal, 20)
            .padding(.top, 16)
            if tab == .live {
                LiveActivityView(app: app, live: app.live)
                    .padding(20)
            } else {
                devicesTab
            }
        }
        .navigationTitle(L.t("İzleme"))
        .onAppear {
            fleet.setShown(true)
            // "İzleme'de göster" on Alarmlar: the device's card.
            if let focus = app.fleetFocus {
                query = focus
                tab = .devices
                app.setFleetFilter(.all)
                app.fleetFocus = nil
            }
        }
        .onDisappear { fleet.setShown(false) }
    }

    /// "2 cihaz güncelleniyor" while updates run.
    private var updatingText: String? {
        let count = max(UpdateProgressText.runningCount(app.devices), fleet.updatingCount)
        return UpdateProgressText.summary(running: count)
    }

    private var devicesTab: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                header
                if let error = fleet.errorText {
                    Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                }
                if app.phase != .signedIn {
                    Text(L.t("Önce oturum aç.")).foregroundStyle(.secondary)
                } else if !fleet.loaded {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(L.t("Cihazlar okunuyor…")).foregroundStyle(.secondary)
                    }
                } else if fleet.cards.isEmpty {
                    Text(L.t("Henüz cihaz yok.")).foregroundStyle(.secondary)
                } else {
                    filterBar
                    let cards = fleet.visibleCards(filter: app.fleetFilter, query: query)
                    if cards.isEmpty {
                        Text(L.t("Eşleşen cihaz yok.")).foregroundStyle(.secondary)
                    } else {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 300), spacing: 12)], spacing: 12) {
                            ForEach(cards) { card in
                                FleetCardView(app: app, card: card, device: app.devices.first { $0.id == card.id })
                            }
                        }
                    }
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// "Tümü / Sorunlu / Çevrimiçi / Çevrimdışı" and the search box.
    private var filterBar: some View {
        HStack(spacing: 12) {
            Picker(L.t("Filtre"), selection: Binding(get: { app.fleetFilter }, set: { app.setFleetFilter($0) })) {
                ForEach(FleetFilter.allCases, id: \.self) { filter in
                    Text(filter.title).tag(filter)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 380)
            TextField(L.t("Ad, ana makine adı veya IP ara"), text: $query)
                .textFieldStyle(.roundedBorder)
                .frame(maxWidth: 280)
            Spacer(minLength: 0)
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(L.t("İzleme")).font(.title2.weight(.semibold))
                Text(L.t("Canlı · 5 saniyede bir")).font(.caption).foregroundStyle(.secondary)
                if let updatingText {
                    Text(updatingText).font(.caption.weight(.semibold)).foregroundStyle(LiveColors.accent)
                }
            }
            Spacer()
            Toggle(L.t("Alarm bildirimleri"), isOn: Binding(get: { app.settings.monitorAlerts }, set: { app.setMonitorAlerts($0) }))
                .toggleStyle(.switch)
                .help(L.t("Sunucu bir alarm açtığında ya da alarm düzeldiğinde bu bilgisayarda bildirim gösterilir. Kurallar Alarmlar sayfasında."))
            if app.canUpdateDevices && FleetUpdate.showsUpdateAll(app.devices) {
                Button(L.t("Tümünü güncelle")) { app.askUpdateAll() }
            }
        }
    }
}

struct FleetCardView: View {
    @ObservedObject var app: AppModel
    let card: FleetCard
    let device: Device?

    private var item: FleetItem { card.item }
    /// Yeniden başlat / Kapat waiting for the typed name.
    @State private var powerAsk: PowerAction?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle().fill(statusColor).frame(width: 8, height: 8)
                Text(item.name).font(.callout.weight(.semibold)).lineLimit(1).truncationMode(.tail)
                if item.isSSH {
                    FleetSSHBadge()
                }
                Spacer(minLength: 4)
                Text(item.statusText(now: app.now))
                    .font(.caption).foregroundStyle(item.status == .unresponsive || item.isBooted ? Color.orange : Color.secondary)
                    .lineLimit(1)
                    .help(item.isBooted ? DevicePresence.banner : "")
            }
            if let viaText = item.viaText {
                Text(viaText).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            }
            if !subtitle.isEmpty {
                Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            if let os = item.health?.osVersion {
                Text(os).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
            }
            // "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi" (red), "Kapatıldı".
            let power = MachinePower.stateText(item.powerOperation)
            if !power.isEmpty {
                Text(power)
                    .font(.caption.weight(MachinePower.isCritical(item.powerOperation) ? .semibold : .regular))
                    .foregroundStyle(MachinePower.isCritical(item.powerOperation) ? Color.red
                        : item.powerOperation?.state == "back" ? Color.green : Color.orange)
                    .lineLimit(2)
            }
            // P6b: the agent refuses new high-risk operations until a person resets its journal.
            if !item.isSSH, Remediations.journalCorrupt(item.operationJournal ?? device?.operationJournal) {
                OperationJournalWarning(app: app, deviceId: item.id, deviceName: item.name)
            }
            // SSH servers have no agent: no update button or progress. An old record of a
            // re-enrolled machine, or a device offline for more than 10 minutes, never shows a
            // "waiting for the update" bar (DeviceIdentity.swift).
            if !item.isSSH {
                switch DeviceIdentity.shown(
                    supersededBy: item.supersededBy ?? device?.supersededBy,
                    updateOffline: item.updateOffline || device?.updateOffline == true,
                    progress: UpdateProgressText.newest(item.update, device?.update),
                    online: item.online, lastSeenAt: item.lastSeenAt ?? device?.lastSeenAt, now: app.now) {
                case .superseded:
                    SupersededRecordRow(app: app, deviceId: item.id, deviceName: item.name)
                case .offlineWaiting:
                    Text(DeviceIdentity.offlineUpdateText).font(.caption).foregroundStyle(.secondary)
                case .normal:
                    if let device {
                        FleetUpdateRow(app: app, device: device, progress: item.update)
                    } else if let progress = item.update {
                        FleetProgressBar(progress: progress, now: app.now)
                    }
                }
            }
            if item.status == .online, let health = item.health {
                FleetMeter(title: L.t("İşlemci"), value: health.cpuPercent, note: FleetTemperature.cpuText(health),
                           noteLevel: FleetTemperature.cpuLevel(health.cpuTemperatureC))
                FleetMeter(title: L.t("Bellek"), value: health.memoryPercent)
                FleetMeter(title: L.t("Disk"), value: health.diskPercent)
                if let disk = FleetMath.diskText(health) {
                    Text(disk).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                FleetGpuLines(health: health)
                if card.cpuHistory.count > 1 || card.memoryHistory.count > 1 {
                    HStack(spacing: 10) {
                        history(L.t("İşlemci"), card.cpuHistory, .accentColor)
                        history(L.t("Bellek"), card.memoryHistory, .purple)
                    }
                }
                details(health)
                // The address and the buttons on one row when they fit, else the buttons below.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        if let address = FleetText.primaryAddress(health) {
                            FleetAddressButton(address: address)
                        }
                        Spacer(minLength: 0)
                        processesButton
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        if let address = FleetText.primaryAddress(health) {
                            FleetAddressButton(address: address)
                        }
                        HStack(spacing: 8) {
                            Spacer(minLength: 0)
                            processesButton
                        }
                    }
                }
            } else if item.status == .unresponsive {
                Text(item.errorText ?? L.t("Yanıt vermiyor"))
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                if !item.isSSH, let latency = FleetText.latency(item.rttMs) {
                    Text(latency).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                HStack { Spacer(minLength: 0); historyButton }
            } else if item.status == .offline {
                // The server keeps the history: it is there while the machine is off too.
                HStack { Spacer(minLength: 0); historyButton }
            } else if item.status == .online {
                HStack(spacing: 8) {
                    Text(L.t("ölçülüyor")).font(.caption).foregroundStyle(.secondary)
                    Spacer(minLength: 0)
                    processesButton
                }
            }
        }
        .padding(12)
        .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
        .contextMenu {
            if item.status == .online && !item.isSSH {
                Button(L.t("Süreçler…")) { openProcesses() }
                Button(L.t("Konteynerler…")) { openContainers() }
                if offersSandboxes {
                    Button(L.t("Test ortamları…")) { openSandboxes() }
                }
                Button(L.t("Servisler…")) { openServices() }
                Button(L.t("Ağ ve güvenlik…")) { openNetwork() }
                Button(L.t("Terminal…")) { openTerminal() }
                Button(L.t("Dosyalar…")) { openFiles() }
            }
            // A shared SSH server: the same Konteynerler and Servisler over its computer.
            if item.status == .online && item.isSSH {
                Button(L.t("Konteynerler…")) { openContainers() }
                Button(L.t("Servisler…")) { openServices() }
                Button(L.t("Ağ ve güvenlik…")) { openNetwork() }
            }
            Button(L.t("Geçmiş…")) { openHistory() }
            Button(L.t("İşlemler…")) { openOperations() }
            // Öneriler (P6b): the AI's remediation proposals for this device; a proposal cannot target an SSH server.
            if !item.isSSH {
                Button(L.t("Öneriler…")) { openRemediations() }
            }
            // SSH servers open their target's permissions: the İzleme id is the target_id.
            Button(L.t("Yapay zekâ yetkileri…")) {
                AiPermissionsWindows.show(app: app, kind: item.isSSH ? .ssh : .device, id: item.id, name: item.name)
            }
            if let address = FleetText.primaryAddress(item.health) {
                Button(L.t("IP adresini kopyala")) { FleetAddressButton.copy(address) }
            }
            // Admins only; never for an SSH server shared read-only (canPower is false there).
            if MachinePower.shows(item, role: app.me?.role) {
                Divider()
                Button(MachinePower.menuText(.restart)) { powerAsk = .restart }
                Button(MachinePower.menuText(.shutdown)) { powerAsk = .shutdown }
            }
        }
        .sheet(item: $powerAsk) { action in
            MachinePowerSheet(app: app, subject: ServerSubject(fleetItem: item), action: action) { powerAsk = nil }
        }
    }

    /// "Platform · Sürüm 1.2.3"; an SSH server has no agent version.
    private var subtitle: String {
        let platform = AgentDevices.platformName(item.platform)
        let version = item.isSSH ? nil : (item.agentVersion ?? device?.agentVersion)
        return [platform, version.map { L.f("Sürüm {0}", $0) } ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "Süreçler", "Konteynerler", "Servisler", "Ağ ve güvenlik", "Terminal" and "Dosyalar": the device's processes,
    /// Docker containers, systemd services, ports and firewall, shell and allowed folders in their own windows (online agent
    /// devices); an online shared SSH server has "Konteynerler", "Servisler", "Ağ ve güvenlik", "Dosyalar" and, for
    /// admins and owners when it is not shared read-only, "Terminal".
    /// "Geçmiş": the server's metric history (any state; read-only).
    @ViewBuilder
    private var historyButton: some View {
        Button(L.t("Geçmiş")) { openHistory() }
            .controlSize(.small)
            .help(L.t("Sunucunun kaydettiği işlemci, bellek, disk ve sıcaklık geçmişi: 1 saatten 1 yıla."))
        Button(L.t("İşlemler")) { openOperations() }
            .controlSize(.small)
            .help(L.t("Bu cihazda onayla çalışan yüksek riskli işlemler ve cihaza ulaşıp ulaşmadıkları."))
    }

    @ViewBuilder
    private var processesButton: some View {
        historyButton
        if item.isSSH {
            Button(L.t("Konteynerler")) { openContainers() }
                .controlSize(.small)
                .help(L.t("Bu sunucudaki Docker konteynerlerini gör, loglarını oku, başlat ya da durdur."))
            Button(L.t("Servisler")) { openServices() }
                .controlSize(.small)
                .help(L.t("Bu sunucudaki systemd servislerini gör, başlat ya da durdur."))
            Button(L.t("Ağ ve güvenlik")) { openNetwork() }
                .controlSize(.small)
                .help(L.t("Bu sunucudaki dinleyen portları, güvenlik duvarını ve güvenlik özetini gör."))
            if DeviceTerminal.shows(item, role: app.me?.role) {
                Button(L.t("Terminal")) { openTerminal() }
                    .controlSize(.small)
                    .help(L.t("Bu sunucuda bir terminal aç."))
            }
            Button(L.t("Dosyalar")) { openFiles() }
                .controlSize(.small)
                .help(L.t("Bu sunucudaki dosyaları gör; salt okunur paylaşılmıyorsa düzenle."))
        } else {
            Button(L.t("Süreçler")) { openProcesses() }
                .controlSize(.small)
                .help(L.t("Bu cihazdaki süreçleri gör ve gerekirse sonlandır."))
            Button(L.t("Konteynerler")) { openContainers() }
                .controlSize(.small)
                .help(L.t("Bu cihazdaki Docker konteynerlerini gör, loglarını oku, başlat ya da durdur."))
            if offersSandboxes {
                Button(L.t("Test ortamları")) { openSandboxes() }
                    .controlSize(.small)
                    .help(DeviceSandboxes.subtitle)
            }
            Button(L.t("Servisler")) { openServices() }
                .controlSize(.small)
                .help(L.t("Bu cihazdaki servisleri gör, loglarını oku, başlat ya da durdur."))
            Button(L.t("Ağ ve güvenlik")) { openNetwork() }
                .controlSize(.small)
                .help(L.t("Bu cihazdaki dinleyen portları, güvenlik duvarını ve güvenlik özetini gör."))
            Button(L.t("Terminal")) { openTerminal() }
                .controlSize(.small)
                .help(L.t("Bu cihazda bir terminal aç."))
            Button(L.t("Dosyalar")) { openFiles() }
                .controlSize(.small)
                .help(L.t("Bu cihazın izin verilen klasörlerindeki dosyaları gör ve düzenle."))
        }
    }

    /// Öneriler of this agent device only.
    private func openRemediations() {
        RemediationsWindows.show(app: app, deviceId: item.id, deviceName: item.name)
    }

    /// İşlemler of this device or SSH server only (an SSH item's id is its target_id, "ssh-…").
    private func openOperations() {
        OperationsWindows.show(app: app, deviceId: item.id, deviceName: item.name)
    }

    /// An SSH item's id is its target_id.
    private func openHistory() {
        MetricHistoryWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    /// An SSH item's id is its target_id; the Files window reads whether it is shared read-only.
    private func openTerminal() {
        DeviceTerminalWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    private func openFiles() {
        DeviceFilesWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    /// An SSH item's id is its target_id; the window reads whether it is shared read-only.
    private func openContainers() {
        DeviceContainersWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    private func openServices() {
        DeviceServicesWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    /// Test ortamları: agent devices on Linux, Windows or macOS or with the sandbox capability, as on the web.
    private var offersSandboxes: Bool {
        !item.isSSH && DeviceSandboxes.offered(device, platform: item.platform)
    }

    private func openSandboxes() {
        guard !item.isSSH else { return }
        DeviceSandboxesWindows.show(app: app, deviceId: item.id, name: item.name, platform: device?.platform ?? item.platform)
    }

    /// Ağ ve güvenlik: read-only, the same for agent devices and shared SSH servers.
    private func openNetwork() {
        DeviceNetworkWindows.show(app: app, subject: ServerSubject(fleetItem: item))
    }

    private func openProcesses() {
        guard !item.isSSH else { return }
        DeviceProcessesWindows.show(app: app, deviceId: item.id, name: item.name, agentCanEnd: item.canEndProcesses)
    }

    private var statusColor: Color {
        switch item.status {
        case .online: return .green
        case .unresponsive: return .orange
        // On, no one signed in (DevicePresence.swift): amber, not the grey of offline.
        case .offline: return item.isBooted ? .orange : .gray
        }
    }

    private func history(_ title: String, _ values: [Double], _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Sparkline(values: values, color: color).frame(height: 26)
        }
        .frame(maxWidth: .infinity)
        .accessibilityLabel(L.f("{0} geçmişi", title))
    }

    @ViewBuilder
    private func details(_ health: FleetHealth) -> some View {
        // SSH servers: no network speed or ping (nothing is shown, never 0).
        let ssh = item.isSSH
        let candidates: [String?] = [
            ssh ? nil : FleetMath.networkText(rx: card.rx, tx: card.tx).map { L.f("Ağ {0}", $0) },
            FleetText.load(health, platform: item.platform),
            FleetText.swap(health),
            FleetMath.uptimeText(health.uptimeSeconds).map { L.f("Açık {0}", $0) },
            ssh ? nil : FleetText.latency(item.rttMs),
            FleetText.networkErrors(health.networkErrors),
        ]
        let parts = candidates.compactMap { $0 }
        if !parts.isEmpty {
            Text(parts.joined(separator: "  ·  ")).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// The agent's update state on a device card: the progress bar while an
/// update runs (a short green or red line once it ended) and one button:
/// "Güncelleme var" (asks to update), a muted "Güncel", or "Güncelleme bekleniyor…".
/// No button while an update runs or when the server does not know.
struct FleetUpdateRow: View {
    @ObservedObject var app: AppModel
    let device: Device
    /// The same device's progress from İzleme (GET /api/fleet/health); the fresher of the two is shown.
    var progress: DeviceUpdateProgress? = nil

    private var current: DeviceUpdateProgress? { UpdateProgressText.newest(progress, device.update) }

    private var action: FleetUpdate.Action { FleetUpdate.action(device, progress: current) }

    private var busy: Bool { app.updatesInFlight.contains(device.id) }

    var body: some View {
        if current != nil || action != .hidden {
            VStack(alignment: .leading, spacing: 6) {
                if let current {
                    FleetProgressBar(progress: current, now: app.now)
                }
                button
            }
        }
    }

    @ViewBuilder
    private var button: some View {
        switch action {
        case .hidden:
            EmptyView()
        case .update:
            Button(L.t("Güncelleme var")) { app.askUpdate(device) }
                .controlSize(.small)
                .tint(.orange)
                .disabled(!app.canUpdateDevices || busy)
        case .upToDate:
            Button(FleetUpdate.upToDateText(device)) {}
                .controlSize(.small)
                .disabled(true)
        case .waiting:
            Button(L.t("Güncelleme bekleniyor…")) {}
                .controlSize(.small)
                .disabled(true)
        }
    }
}

/// An old record of a machine that enrolled again (DeviceIdentity.swift): the note and, for
/// admins and owners, "Eski kaydı kaldır" after a confirmation (the server's normal revoke).
struct SupersededRecordRow: View {
    @ObservedObject var app: AppModel
    let deviceId: String
    let deviceName: String
    @State private var asking = false
    @State private var working = false
    @State private var failure: String?
    @State private var done = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(done ? DeviceIdentity.removedText : DeviceIdentity.supersededText)
                    .font(.caption.weight(.semibold)).foregroundStyle(done ? Color.green : Color.orange)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                if working { ProgressView().controlSize(.small) }
                if !done && app.canUpdateDevices {
                    Button(DeviceIdentity.removeButton) { asking = true }
                        .controlSize(.small)
                        .disabled(working)
                }
            }
            if let failure {
                Text(failure).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
        }
        .alert(DeviceIdentity.removeTitle(deviceName), isPresented: $asking) {
            Button(DeviceIdentity.removeButton, role: .destructive) { remove() }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(DeviceIdentity.removeText)
        }
    }

    private func remove() {
        working = true
        failure = nil
        Task {
            do {
                try await app.removeOldRecord(deviceId: deviceId)
                done = true
            } catch {
                failure = DeviceIdentity.removeErrorText(error)
            }
            working = false
        }
    }
}

/// The small "SSH" mark of a saved SSH server's card.
private struct FleetSSHBadge: View {
    var body: some View {
        Text("SSH")
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .foregroundStyle(Color.accentColor)
            .background(Color.accentColor.opacity(0.14), in: Capsule())
            .accessibilityLabel(L.t("SSH sunucusu"))
    }
}

/// The device's first address; a click copies it.
private struct FleetAddressButton: View {
    let address: String
    @State private var copied = false

    static func copy(_ address: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(address, forType: .string)
    }

    var body: some View {
        Button {
            Self.copy(address)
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
        .buttonStyle(.plain)
        .foregroundStyle(Color.accentColor)
        .help(L.t("IP adresini kopyala"))
    }
}

/// One line per graphics card (at most two, "+N GPU" for the rest): name, use, VRAM and
/// temperature (orange from 85 °C, red from 95 °C). Nothing when the device reported none.
private struct FleetGpuLines: View {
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
                            Text(temp).foregroundStyle(FleetTemperatureColor.color(FleetTemperature.gpuLevel(gpu.temperatureC)))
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

/// A temperature's colour: secondary, orange or red.
private enum FleetTemperatureColor {
    static func color(_ level: FleetLevel) -> Color {
        switch level {
        case .danger: return .red
        case .warning: return .orange
        case .normal: return .secondary
        }
    }
}

private struct FleetMeter: View {
    let title: String
    let value: Double?
    /// "CPU 72 °C" next to the bar; nil: nothing.
    var note: String? = nil
    var noteLevel: FleetLevel = .normal

    var body: some View {
        HStack(spacing: 8) {
            Text(title).font(.caption).lineLimit(1).truncationMode(.tail).frame(width: 64, alignment: .leading)
            ProgressView(value: min(max(value ?? 0, 0), 100), total: 100)
                .tint(Self.color(value))
            if let note {
                Text(note).font(.caption.monospacedDigit()).lineLimit(1).fixedSize()
                    .foregroundStyle(FleetTemperatureColor.color(noteLevel))
            }
            Text(value.map { Percent.text($0) } ?? "–")
                .font(.caption.monospacedDigit()).frame(width: 48, alignment: .trailing)
        }
    }

    static func color(_ value: Double?) -> Color {
        switch FleetMath.level(value) {
        case .danger: return .red
        case .warning: return .orange
        case .normal: return .accentColor
        }
    }
}

// MARK: - settings

/// Settings → Kayıtlar: the monitoring history, in the same folder as the AI log.
struct MonitorHistorySection: View {
    @ObservedObject var app: AppModel
    @ObservedObject var fleet: FleetMonitor

    var body: some View {
        Toggle(L.t("İzleme geçmişini kaydet"), isOn: Binding(
            get: { app.settings.monitorHistoryEnabled }, set: { app.setMonitorHistoryEnabled($0) }))
        Text(L.t("Her dakika, çevrimiçi her cihazın işlemci, bellek, disk ve ağ değerleri yukarıdaki klasöre cihaz başına günlük bir CSV dosyasına yazılır. Kayıtlar WECOMMANDER sunucusuna gönderilmez."))
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if app.settings.monitorHistoryEnabled {
            if let error = fleet.historyError {
                Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            } else if let last = fleet.lastHistoryWrite {
                Text(L.f("Son yazma: {0}", last.formatted(date: .abbreviated, time: .shortened)))
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                Text(L.t("İlk kayıtlar alınıyor…")).font(.callout).foregroundStyle(.secondary)
            }
        }
    }
}

/// Settings → İzleme.
struct MonitorAlertsSection: View {
    @ObservedObject var app: AppModel

    var body: some View {
        Toggle(L.t("Alarm bildirimleri"), isOn: Binding(get: { app.settings.monitorAlerts }, set: { app.setMonitorAlerts($0) }))
        Text(L.t("Sunucu bir alarm açtığında ya da alarm düzeldiğinde bu bilgisayarda bildirim gösterilir. Kurallar Alarmlar sayfasında."))
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }
}
