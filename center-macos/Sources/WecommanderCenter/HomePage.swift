import AppKit
import CenterCore
import SwiftUI

/// Ana sayfa (Basit's first page): how things are, in plain words. Status
/// pills for this Mac, notifications and the app version (each with its fix
/// when it is not fine), the most important open alert, the devices, the
/// requests waiting for an answer and a few shortcuts. Every button opens or
/// runs something the app already has; nothing new happens from here.
struct HomePage: View {
    @ObservedObject var app: AppModel
    @ObservedObject var alerts: AlertMonitor
    @ObservedObject var fleet: FleetMonitor
    let go: (String) -> Void
    /// "Yeni sunucu ekle": the main window's new server sheet.
    let addServer: () -> Void
    /// "Nasıl çalışır?": the getting-started tutorial from its first step.
    let tutorial: () -> Void
    @State private var detailsFor: ServerAlert?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                header
                attention
                HStack(alignment: .top, spacing: 20) {
                    devices.frame(maxWidth: .infinity, alignment: .topLeading)
                    VStack(alignment: .leading, spacing: 20) {
                        waiting
                        quickActions
                    }
                    .frame(width: 280)
                }
            }
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .navigationTitle(L.t("Ana sayfa"))
        .sheet(item: $detailsFor) { item in
            AlertContextSheet(app: app, item: item) { detailsFor = nil }
        }
        .onAppear { fleet.setHomeShown(true) }
        .onDisappear { fleet.setHomeShown(false) }
    }

    // MARK: header and pills

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(PlainHome.greeting(hour: Calendar.current.component(.hour, from: app.now)))
                .font(.title3).foregroundStyle(.secondary)
            Text(L.t("Bilgisayarlarına bir göz atalım")).font(.largeTitle.weight(.semibold))
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { pills }
                VStack(alignment: .leading, spacing: 6) { pills }
            }
            .padding(.top, 8)
        }
    }

    @ViewBuilder private var pills: some View {
        agentPill
        notificationPill
        updatePill
    }

    private var agentPill: some View {
        let state = app.agent?.state
        if state == .running {
            return StatusPill(icon: .check, text: L.t("Bu bilgisayar bağlı"), level: .good)
        }
        if app.agentBusy || app.pairing {
            return StatusPill(icon: .clock, text: L.t("Bu bilgisayar bağlanıyor…"), level: .warning)
        }
        if state == .notInstalled {
            let model = app
            return StatusPill(icon: .warning, text: L.t("Bu bilgisayar bağlı değil"), level: .warning,
                              action: model.isEmbedded ? L.t("Bağla") : L.t("Ajanı kur"),
                              run: { if model.isEmbedded { Task { await model.setAgentEnabled(true) } } else { model.updateAgent() } })
        }
        if state == .stopped {
            let model = app
            return StatusPill(icon: .flashOff, text: L.t("Bu bilgisayar bağlı değil"), level: .danger,
                              action: L.t("Ajanı başlat"), run: { Task { await model.setAgentEnabled(true) } })
        }
        return StatusPill(icon: .clock, text: L.t("Bu bilgisayar denetleniyor…"), level: .neutral)
    }

    private var notificationPill: some View {
        let model = app
        if !app.settings.notifications {
            return StatusPill(icon: .notification, text: L.t("Bildirimler kapalı"), level: .warning,
                              action: L.t("Aç"), run: { model.update { $0.notifications = true } })
        }
        if app.notificationsBlocked {
            return StatusPill(icon: .notification, text: L.t("Bildirimler kapalı"), level: .warning,
                              action: L.t("İzin ver"), run: { Notifier.openSettings() })
        }
        if app.notificationState == "notDetermined" {
            return StatusPill(icon: .notificationBadge, text: L.t("Bildirim izni bekleniyor"), level: .warning,
                              action: L.t("İzin ver"), run: { model.notifier.requestPermission() })
        }
        return StatusPill(icon: .notification, text: L.t("Bildirimler açık"), level: .good)
    }

    private var updatePill: some View {
        let model = app
        if app.updating {
            return StatusPill(icon: .refresh, text: L.t("Güncelleniyor…"), level: .neutral)
        }
        if app.agentUpdateAvailable {
            return StatusPill(icon: .refresh, text: L.t("Yeni sürüm var"), level: .warning,
                              action: L.t("Güncelle"), run: { model.updateAgent() })
        }
        return StatusPill(icon: .refresh, text: L.t("Uygulama güncel"), level: .good)
    }

    // MARK: attention

    /// The most important open alert (critical first, newest first).
    private var topAlert: ServerAlert? {
        ServerAlerts.order(alerts.items, now: app.now).first(where: \.isOpen)
    }

    @ViewBuilder private var attention: some View {
        if app.phase == .signedIn, let alert = topAlert {
            let tint: Color = alert.isCritical ? .red : .orange
            HStack(alignment: .center, spacing: 16) {
                WCIcon(.warning, size: 28)
                    .foregroundStyle(tint)
                    .frame(width: 52, height: 52)
                    .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(alerts.openCount > 1 ? L.f("{0} konu dikkatini bekliyor", alerts.openCount) : L.t("Bir konu dikkatini bekliyor"))
                        .font(.title3.weight(.semibold))
                    Text(PlainAlerts.sentence(alert)).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 8) {
                    AlertFixBar(app: app, alert: alert, compact: true)
                    Button(L.t("Ayrıntılar")) { detailsFor = alert }
                    if alerts.openCount > 1 {
                        Button(L.t("Tüm alarmlar")) { go(ServersView.alertsPage) }
                            .buttonStyle(.link)
                    }
                }
            }
            .padding(18)
            .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(tint.opacity(0.4)))
        } else if app.phase == .signedIn {
            HStack(spacing: 10) {
                WCIcon(.check, size: 18).foregroundStyle(.green).accessibilityHidden(true)
                Text(L.t("Her şey yolunda. Dikkatini bekleyen bir konu yok.")).font(.callout)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.green.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        }
    }

    // MARK: devices

    private struct DeviceTile: Identifiable {
        let id: String
        let name: String
        let note: String
        let icon: WCIconName
        var platform: String? = nil
        let state: PlainDeviceState
    }

    private var tiles: [DeviceTile] {
        let now = app.now
        let cards = Dictionary(fleet.cards.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var out: [DeviceTile] = []
        for device in app.devices where device.revokedAt == nil && device.supersededBy == nil {
            let health = cards[device.id]?.item.health
            let bootedDisk = device.presence?.metrics?.fullestDisk?.percent
            let state = PlainDevices.state(
                online: device.online, booted: device.isBooted,
                unresponsive: cards[device.id]?.item.status == .unresponsive,
                diskPercent: device.online ? health?.diskPercent : bootedDisk,
                memoryPercent: device.online ? health?.memoryPercent : nil,
                cpuPercent: device.online ? health?.cpuPercent : nil,
                lastSeen: device.lastSeenAt.flatMap { GatewayDates.parse($0) }, now: now)
            let platform = AgentDevices.platformName(device.platform)
            out.append(DeviceTile(id: device.id, name: device.name, note: platform, icon: .monitor,
                                  platform: device.platform, state: state))
        }
        // Saved SSH servers shared through a computer, as İzleme lists them.
        for card in fleet.cards where card.item.isSSH {
            let item = card.item
            let state = PlainDevices.state(online: item.online, booted: false, unresponsive: item.status == .unresponsive,
                                           diskPercent: item.health?.diskPercent, memoryPercent: item.health?.memoryPercent,
                                           cpuPercent: item.health?.cpuPercent,
                                           lastSeen: item.lastSeenAt.flatMap { GatewayDates.parse($0) }, now: now)
            out.append(DeviceTile(id: item.id, name: item.name, note: item.viaText ?? "SSH", icon: .server, state: state))
        }
        // Problems first, then on, then off; by name inside each.
        func rank(_ level: PlainDeviceLevel) -> Int {
            switch level {
            case .warning: return 0
            case .good: return 1
            case .neutral: return 2
            case .off: return 3
            }
        }
        return out.sorted { a, b in
            rank(a.state.level) != rank(b.state.level) ? rank(a.state.level) < rank(b.state.level)
                : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
    }

    /// The device's or SSH server's open alert, critical first.
    private func openAlert(for id: String) -> ServerAlert? {
        let key = id.lowercased()
        return ServerAlerts.order(alerts.items, now: app.now).first {
            $0.isOpen && !$0.isEndpoint && ($0.deviceId?.lowercased() == key || $0.sshTargetId?.lowercased() == key)
        }
    }

    private var devices: some View {
        let all = tiles
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(L.t("Cihazlarım")).font(.title3.weight(.semibold))
                Spacer()
                Button(L.t("Tümünü gör →")) { go(ServersView.hostsPage) }.buttonStyle(.link)
            }
            if app.phase != .signedIn {
                Text(L.t("Cihazlarını görmek için oturum aç.")).foregroundStyle(.secondary)
            } else if all.isEmpty {
                Text(L.t("Henüz cihaz yok. Başka bir bilgisayarı bağlamak için WECOMMANDER'ı ona da kur."))
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 200), spacing: 12)], spacing: 12) {
                ForEach(all.prefix(9)) { tile in
                    // A device with an open alert opens it (what is wrong, the evidence and "Çöz").
                    let alert = openAlert(for: tile.id)
                    Button { if let alert { detailsFor = alert } else { go(ServersView.hostsPage) } } label: {
                        DeviceTileView(name: tile.name, note: tile.note, icon: tile.icon, platform: tile.platform, state: tile.state)
                    }
                    .buttonStyle(.plain)
                    .help(alert == nil ? "" : L.t("Ayrıntılar ve çözüm"))
                }
            }
        }
    }

    // MARK: waiting and shortcuts

    private var waiting: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(L.t("Onayını bekliyor")).font(.title3.weight(.semibold))
                Spacer()
                Button(L.t("Onaylar →")) { go(ServersView.approvalsPage) }.buttonStyle(.link)
            }
            if app.pending.isEmpty {
                Text(L.t("Şu an onayını bekleyen bir şey yok.")).font(.callout).foregroundStyle(.secondary)
            }
            ForEach(app.pending.prefix(3)) { item in
                PendingMiniCard(app: app, item: item, details: { go(ServersView.approvalsPage) })
            }
        }
    }

    private var quickActions: some View {
        let model = app
        return VStack(alignment: .leading, spacing: 8) {
            Text(L.t("Hızlı işlemler")).font(.title3.weight(.semibold))
            QuickActionRow(icon: .add, title: L.t("Yeni sunucu ekle"), detail: L.t("Adresini ve giriş bilgini yaz"), run: addServer)
            QuickActionRow(icon: .monitor, title: L.t("Başka bir bilgisayarı bağla"), detail: L.t("Uygulamaları indir"), run: {
                AppDownloadsWindow.show(server: model.settings.server, installedVersion: model.appBuild.map(AppVersion.of))
            })
            QuickActionRow(icon: .ai, title: L.t("Yapay zekâyı bağla"), detail: L.t("ChatGPT, Claude, Cursor…"),
                           run: { go(ServersView.aiPage) })
            QuickActionRow(icon: .info, title: L.t("Nasıl çalışır?"), detail: L.t("Kısa tanıtım turu"), run: tutorial)
        }
    }
}

/// A rounded status line ("Bu bilgisayar bağlı"); with a button when something needs doing.
struct StatusPill: View {
    enum Level { case good, warning, danger, neutral }

    let icon: WCIconName
    let text: String
    let level: Level
    var action: String? = nil
    var run: () -> Void = {}

    private var tint: Color {
        switch level {
        case .good: return .green
        case .warning: return .orange
        case .danger: return .red
        case .neutral: return .secondary
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            WCIcon(icon, size: 14).accessibilityHidden(true)
            Text(text).font(.callout.weight(.semibold)).lineLimit(1)
            if let action {
                Button(action, action: run)
                    .buttonStyle(.borderless)
                    .font(.callout.weight(.semibold))
            }
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 11).padding(.vertical, 5)
        .background(tint.opacity(0.12), in: Capsule())
        .fixedSize()
    }
}

struct DeviceTileView: View {
    let name: String
    let note: String
    let icon: WCIconName
    var platform: String? = nil
    let state: PlainDeviceState

    private var tint: Color {
        switch state.level {
        case .good: return .green
        case .warning: return .orange
        case .neutral: return .secondary
        case .off: return .secondary
        }
    }

    private var stateIcon: WCIconName {
        switch state.level {
        case .good: return .check
        case .warning: return .warning
        case .neutral: return .clock
        case .off: return .info
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                DeviceLogo(platform: platform, fallback: icon)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(name).font(.body.weight(.semibold)).lineLimit(1)
                    if !note.isEmpty { Text(note).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
                }
            }
            HStack(spacing: 5) {
                WCIcon(stateIcon, size: 14).accessibilityHidden(true)
                Text(state.text).font(.callout).lineLimit(2)
            }
            .foregroundStyle(tint)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.08)))
        .contentShape(RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .combine)
    }
}

struct QuickActionRow: View {
    let icon: WCIconName
    let title: String
    let detail: String
    let run: () -> Void

    var body: some View {
        Button(action: run) {
            HStack(spacing: 10) {
                WCIcon(icon, size: 18)
                    .frame(width: 34, height: 34)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).font(.callout.weight(.semibold))
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
                WCIcon(.arrowRight, size: 14).foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .padding(10)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
            .contentShape(RoundedRectangle(cornerRadius: 10))
        }
        .buttonStyle(.plain)
    }
}

/// A device's logo on a dark rounded tile: its operating system's logo in
/// colour (AgentDevices.platformLogo), or `fallback` in white.
struct DeviceLogo: View {
    let platform: String?
    let fallback: WCIconName
    var size: CGFloat = 38

    private static func color(_ rgb: UInt32) -> Color {
        Color(red: Double((rgb >> 16) & 0xFF) / 255, green: Double((rgb >> 8) & 0xFF) / 255, blue: Double(rgb & 0xFF) / 255)
    }

    var body: some View {
        let layers = AgentDevices.platformLogo(platform) ?? [LogoLayer(icon: fallback, bold: false, rgb: 0xFFFFFF)]
        ZStack {
            ForEach(Array(layers.enumerated()), id: \.offset) { _, layer in
                WCIcon(layer.icon, active: layer.bold, size: (size * 0.55).rounded())
                    .foregroundStyle(LinearGradient(colors: [Self.color(layer.rgb), Self.color(layer.rgbEnd ?? layer.rgb)],
                                                    startPoint: .topLeading, endPoint: .bottomTrailing))
            }
        }
        .frame(width: size, height: size)
        .background(Self.color(AgentDevices.logoTile), in: RoundedRectangle(cornerRadius: size * 0.225))
        .overlay(RoundedRectangle(cornerRadius: size * 0.225).strokeBorder(Color.white.opacity(0.08)))
    }
}
