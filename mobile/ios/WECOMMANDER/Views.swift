import SwiftUI
import CenterCore

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        switch model.phase {
        case .signedOut: SignInView()
        case .linking: LinkingView()
        case .signedIn: MainTabs()
        }
    }
}

// MARK: sign in

struct SignInView: View {
    @EnvironmentObject var model: AppModel
    @State private var showServer = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Spacer()
                Image("Logo").resizable().scaledToFit().frame(width: 96, height: 96)
                    .clipShape(RoundedRectangle(cornerRadius: 22))
                Text("WECOMMANDER").font(.largeTitle.bold())
                Text(L.t("Bu telefon tüm cihazlarındaki onay isteklerini alır; tek dokunuşla onaylar ya da reddeder, otonom modu yönetirsin. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın."))
                    .multilineTextAlignment(.center).foregroundStyle(.secondary)
                if let error = model.error { Text(error).foregroundStyle(.red).font(.callout).multilineTextAlignment(.center) }
                Button {
                    Task { await model.connect() }
                } label: {
                    Text(L.t("Tarayıcıda oturum aç")).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).controlSize(.large).disabled(model.busy)
                Spacer()
                DisclosureGroup(L.t("Sunucu adresi"), isExpanded: $showServer) {
                    TextField(CenterSettings.defaultServer, text: $model.server)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .textFieldStyle(.roundedBorder)
                }
                .font(.footnote)
            }
            .padding(24)
        }
    }
}

struct LinkingView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(spacing: 20) {
            Spacer()
            ProgressView().controlSize(.large)
            Text(L.t("Açılan sayfada hesabınla giriş yap ve \"Bu Yönetim Merkezini bağla\"ya bas. Onaylayınca burası kendiliğinden açılır."))
                .multilineTextAlignment(.center)
            Button(L.t("Sayfayı yeniden aç")) { model.openLink() }.buttonStyle(.bordered)
            Button(L.t("Vazgeç"), role: .cancel) { model.cancelLink() }
            Spacer()
        }
        .padding(24)
    }
}

// MARK: tabs

struct MainTabs: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        // Seven tabs: on an iPhone the last three (Uç noktalar, Cihazlar, Ayarlar) sit under "More";
        // Alarmlar also has a button that opens Uç noktalar.
        TabView(selection: $model.tab) {
            ApprovalsView()
                .tabItem { Label(L.t("Onaylar"), systemImage: "checkmark.shield") }
                // Pending requests, proposals waiting for a decision (Öneriler) and operations that need attention (İşlemler).
                .badge(model.pending.count + model.remediationPending + model.operationAttention)
                .tag(MainTab.approvals)
            PhoneAlertsView()
                .tabItem { Label(L.t("Alarmlar"), systemImage: "bell.badge") }
                .badge(model.openAlertCount)
                .tag(MainTab.alerts)
            AutonomyView()
                .tabItem { Label(L.t("Otonom mod"), systemImage: "bolt.shield") }
                .tag(MainTab.autonomy)
            FleetView()
                .tabItem { Label(L.t("İzleme"), systemImage: "waveform.path.ecg") }
                .tag(MainTab.fleet)
            PhoneEndpointsView()
                .tabItem { Label(L.t("Uç noktalar"), systemImage: "network") }
                .tag(MainTab.endpoints)
            DevicesView()
                .tabItem { Label(L.t("Cihazlar"), systemImage: "desktopcomputer") }
                .tag(MainTab.devices)
            SettingsView()
                .tabItem { Label(L.t("Ayarlar"), systemImage: "gearshape") }
                .tag(MainTab.settings)
        }
        .modifier(FleetUpdateDialogs(model: model))
    }
}

/// The last error, under the title of each tab.
private struct ErrorBanner: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if let error = model.error {
            Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
        }
    }
}

struct ApprovalsView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            List {
                ErrorBanner()
                if !model.autonomy.isEmpty {
                    Label(L.f("{0} cihazda onay istenmiyor.", model.autonomy.count), systemImage: "bolt.fill")
                        .foregroundStyle(Brand.warning)
                }
                NavigationLink {
                    PhoneRemediationsView()
                } label: {
                    RemediationsEntryLabel(pending: model.remediationPending)
                }
                .brandRow()
                NavigationLink {
                    PhoneOperationsView(target: OperationsTarget(deviceId: nil, name: nil))
                } label: {
                    OperationsEntryLabel(attention: model.operationAttention)
                }
                .brandRow()
                if model.pending.isEmpty {
                    Text(L.t("Bekleyen onay yok. Yapay zekâ yüksek riskli bir işlem istediğinde bildirim gelir; oradan ya da buradan onaylarsın."))
                        .foregroundStyle(.secondary)
                }
                ForEach(model.pending) { item in
                    ApprovalRow(item: item)
                        .listRowBackground(
                            RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                                .padding(.vertical, 6)
                        )
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
                }
            }
            .navigationTitle(L.t("Onaylar"))
            .brandScreen()
            .refreshable { await model.refresh() }
            // A tapped proposal notification.
            .navigationDestination(item: $model.remediationOpen) { target in
                PhoneRemediationDetailView(id: target.id, initial: nil)
            }
            // A tapped device-removal notification.
            .navigationDestination(isPresented: $model.remediationsListOpen) {
                PhoneRemediationsView()
            }
        }
    }
}

/// Onaylar → İşlemler: orange with a count when an operation of the last 24 hours ended UNKNOWN or INTERRUPTED.
struct OperationsEntryLabel: View {
    let attention: Int

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: attention > 0 ? "exclamationmark.triangle.fill" : "list.bullet.rectangle")
                .foregroundStyle(attention > 0 ? Brand.warning : Brand.accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(L.t("İşlemler"))
                Text(attention > 0 ? L.f("{0} işlem dikkat gerektiriyor: çalışmış olabilir.", attention)
                                   : L.t("Onaylanan işlemler ve cihaza ulaşıp ulaşmadıkları."))
                    .font(.caption).foregroundStyle(attention > 0 ? Brand.warning : Color.secondary)
            }
            Spacer(minLength: 0)
            if attention > 0 {
                Text("\(attention)").font(.caption.weight(.bold)).foregroundStyle(Color.black)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Brand.warning, in: Capsule())
            }
        }
    }
}

struct ApprovalRow: View {
    @EnvironmentObject var model: AppModel
    let item: ApprovalRequest
    @State private var working = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Circle().fill(Brand.warning).frame(width: 8, height: 8)
                Text(Texts.kindLabel(item.actionKind)).font(.headline)
                Spacer()
                Text(timerInterval: model.now...max(model.now, item.expiresAt), countsDown: true)
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(model.placeName(item)).font(.subheadline).foregroundStyle(.secondary)
            if !item.summary.isEmpty {
                Text(item.summary).font(.system(.callout, design: .monospaced)).lineLimit(6)
                    .foregroundStyle(Brand.code)
                    .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                    .background(Brand.background, in: RoundedRectangle(cornerRadius: 12))
            }
            HStack {
                Button(role: .destructive) { act(false) } label: {
                    Text(L.t("Reddet")).fontWeight(.semibold).frame(maxWidth: .infinity, minHeight: 34)
                }
                .buttonStyle(.bordered).tint(Brand.danger)
                Button { act(true) } label: {
                    Text(L.t("Onayla")).fontWeight(.semibold).frame(maxWidth: .infinity, minHeight: 34)
                }
                .buttonStyle(.borderedProminent).foregroundStyle(Color.black)
            }
            .disabled(working)
        }
        .padding(.vertical, 4)
    }

    private func act(_ approve: Bool) {
        working = true
        Task {
            await model.decide(item, approve: approve)
            working = false
        }
    }
}

struct AutonomyView: View {
    @EnvironmentObject var model: AppModel
    @State private var scopeAll = true
    @State private var selected = Set<String>()
    @State private var duration = 1
    @State private var password = ""
    @State private var working = false
    @State private var message: String?

    var body: some View {
        NavigationStack {
            Form {
                if !model.autonomy.isEmpty {
                    Section(L.t("Şu an açık")) {
                        ForEach(model.autonomy) { a in
                            LabeledContent(a.name, value: Texts.until(a.trustFullUntil))
                        }
                        Button(L.t("Hepsini durdur"), role: .destructive) { run { try await model.stopAutonomy() } }
                    }
                }
                Section {
                    Picker(L.t("Kapsam"), selection: $scopeAll) {
                        Text(L.t("Tüm cihazlar")).tag(true)
                        Text(L.t("Seçtiğim cihazlar")).tag(false)
                    }
                    .pickerStyle(.segmented)
                    if !scopeAll {
                        ForEach(model.devices) { d in
                            Toggle(d.name, isOn: Binding(
                                get: { selected.contains(d.id) },
                                set: { if $0 { selected.insert(d.id) } else { selected.remove(d.id) } }))
                        }
                    }
                    Picker(L.t("Süre"), selection: $duration) {
                        ForEach(Array(Durations.choices.enumerated()), id: \.offset) { i, label in Text(label).tag(i) }
                    }
                    SecureField(L.t("Hesap şifren"), text: $password).textContentType(.password)
                } footer: {
                    Text(L.t("Seçilen cihazlarda yüksek riskli işlemler onay istemeden çalışır. Cihazın kendi sınırları (izinli klasörler, yazma/komut kapalı, sır gizleme) yine geçerlidir; her işlem denetim kaydına girer. Süre bitince onaylar kendiliğinden geri gelir."))
                }
                if let message { Text(message).foregroundStyle(.red) }
                Button {
                    let ids = scopeAll ? nil : Array(selected)
                    run {
                        try await model.startAutonomy(choice: duration, deviceIds: ids, password: password)
                        password = ""
                    }
                } label: { Text(L.t("Otonom modu başlat")).frame(maxWidth: .infinity) }
                .disabled(password.isEmpty || working || (!scopeAll && selected.isEmpty))
            }
            .navigationTitle(L.t("Otonom mod"))
            .brandScreen()
        }
    }

    private func run(_ action: @escaping () async throws -> Void) {
        working = true
        message = nil
        Task {
            do { try await action() } catch { message = error.localizedDescription }
            working = false
        }
    }
}

struct DevicesView: View {
    @EnvironmentObject var model: AppModel
    /// The device whose "Yapay zekâ yetkileri" is open (a tap on its row).
    @State private var permissions: AiPermissionsTarget?
    @State private var processes: ProcessesTarget?
    @State private var containers: ContainersTarget?
    @State private var services: ServicesTarget?
    @State private var workspace: WorkspaceTarget?
    @State private var operations: OperationsTarget?

    var body: some View {
        NavigationStack {
            List {
                ErrorBanner()
                NavigationLink {
                    ScheduledTasksView()
                } label: {
                    Label(L.t("Zamanlanmış görevler"), systemImage: "calendar.badge.clock")
                }
                .brandRow()
                if model.devices.isEmpty { Text(L.t("Henüz cihaz yok.")).foregroundStyle(.secondary) }
                ForEach(model.devices) { d in
                    DeviceListRow(device: d)
                        .onTapGesture { permissions = AiPermissionsTarget(kind: .device, id: d.id, name: d.name) }
                        .accessibilityAddTraits(.isButton)
                        .swipeActions(edge: .trailing) {
                            Button(L.t("İşlemler")) { operations = OperationsTarget(deviceId: d.id, name: d.name) }
                                .tint(Brand.warning.opacity(0.7))
                            if FleetUpdate.action(d, progress: d.update) == .update && model.canUpdateDevices {
                                Button(L.t("Güncelle")) { model.askUpdate(d) }
                                    .tint(Brand.accent)
                            }
                            if d.online {
                                Button(L.t("Süreçler")) { processes = ProcessesTarget(id: d.id, name: d.name) }
                                    .tint(Brand.surfaceHigh)
                                Button(L.t("Konteynerler")) { containers = ContainersTarget(id: d.id, name: d.name) }
                                    .tint(Brand.accent.opacity(0.6))
                                Button(L.t("Servisler")) { services = ServicesTarget(id: d.id, name: d.name, platform: d.platform) }
                                    .tint(Brand.accent.opacity(0.4))
                                Button(L.t("Terminal")) { workspace = WorkspaceTarget(deviceId: d.id, name: d.name, screen: .terminal) }
                                    .tint(Brand.surface)
                                Button(L.t("Dosyalar")) { workspace = WorkspaceTarget(deviceId: d.id, name: d.name, screen: .files) }
                                    .tint(Brand.stroke)
                            }
                        }
                    // P6b: the agent refuses new high-risk operations until a person resets its journal.
                    if Remediations.journalCorrupt(d.operationJournal) {
                        PhoneJournalWarning(deviceId: d.id, deviceName: d.name)
                            .listRowBackground(Color.clear)
                    }
                }
            }
            .navigationTitle(L.t("Cihazlar"))
            .brandScreen()
            .refreshable { await model.refresh() }
            .navigationDestination(item: $permissions) { target in AiPermissionsView(target: target) }
            .navigationDestination(item: $processes) { target in DeviceProcessesView(target: target) }
            .navigationDestination(item: $containers) { target in DeviceContainersView(target: target) }
            .navigationDestination(item: $services) { target in DeviceServicesView(target: target) }
            .navigationDestination(item: $workspace) { target in WorkspaceDestination(target: target) }
            .navigationDestination(item: $operations) { target in PhoneOperationsView(target: target) }
        }
    }
}

/// One device in Cihazlar: name, state, approval level, update state and, while
/// an update runs or just ended, its progress bar.
struct DeviceListRow: View {
    @EnvironmentObject var model: AppModel
    let device: Device

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Circle().fill(device.online ? Brand.success : device.isBooted ? Brand.warning : Color.secondary).frame(width: 10, height: 10)
                VStack(alignment: .leading) {
                    Text(device.name)
                    if let host = device.hostname, !host.isEmpty, host != device.name {
                        Text(host).font(.caption).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                VStack(alignment: .trailing) {
                    Text(device.online ? L.t("çevrimiçi") : device.isBooted ? DevicePresence.label : L.t("çevrimdışı"))
                        .font(.caption).foregroundStyle(device.isBooted ? Brand.warning : Color.secondary)
                    Text(trustLabel(device)).font(.caption).foregroundStyle(device.trustLevel == "full" ? Brand.warning : Color.secondary)
                    if shown != .superseded { updateState }
                }
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            // On, no one signed in (docs/DEVICE_PRESENCE.md): its health, and why nothing can be done yet.
            if device.isBooted {
                let summary = DevicePresence.summary(device.presence, now: model.now)
                if !summary.isEmpty { Text(summary).font(.caption).foregroundStyle(.secondary) }
                Text(DevicePresence.banner).font(.caption).foregroundStyle(Brand.warning)
            }
            // An old record or a device offline for more than 10 minutes: no "waiting" bar
            // ("Eski kaydı kaldır" is on its İzleme card).
            switch shown {
            case .superseded:
                Text(DeviceIdentity.supersededText).font(.caption).foregroundStyle(Brand.warning)
            case .offlineWaiting:
                Text(DeviceIdentity.offlineUpdateText).font(.caption).foregroundStyle(.secondary)
            case .normal(let progress):
                if let progress {
                    UpdateProgressBar(progress: progress, now: model.now)
                }
            }
        }
        .contentShape(Rectangle())
    }

    private var shown: DeviceIdentity.Shown {
        DeviceIdentity.shown(supersededBy: device.supersededBy, updateOffline: device.updateOffline, progress: device.update,
                             online: device.online, lastSeenAt: device.lastSeenAt, now: model.now)
    }

    /// The version and the one update button ("Güncelleme var", "Güncel" or nothing).
    @ViewBuilder
    private var updateState: some View {
        if let version = versionText {
            Text(version).font(.caption).foregroundStyle(.secondary)
        }
        UpdateActionButton(device: device, action: FleetUpdate.action(device, progress: device.update))
    }

    private var versionText: String? {
        guard let version = device.agentVersion, !version.isEmpty else { return nil }
        return L.f("Sürüm {0}", version)
    }
}

private func trustLabel(_ d: Device) -> String {
    switch d.trustLevel {
    case "full": return L.t("Otonom: onay istenmez")
    case "strict": return L.t("Sıkı: okuma dahil her işlem onay ister")
    default: return L.t("Standart: okuma serbest, değişiklikler onay ister")
    }
}

struct SettingsView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            Form {
                if let me = model.me {
                    Section {
                        LabeledContent(me.email ?? me.name, value: me.organizationName ?? "")
                    }
                }
                Section {
                    Toggle(L.t("Onaylamadan önce Face ID iste"), isOn: $model.confirmWithBiometrics)
                    Toggle(L.t("Yeni onay isteğinde bildirim (Onayla / Reddet)"), isOn: $model.notifications)
                    Picker(L.t("Dil"), selection: Binding(get: { model.language }, set: { model.setLanguage($0) })) {
                        Text(L.t("Sistem")).tag("system")
                        ForEach(L.languages, id: \.code) { lang in Text(lang.name).tag(lang.code) }
                    }
                }
                Section {
                    NavigationLink {
                        PhoneAppDownloadsView()
                    } label: {
                        Label(L.t("Uygulamaları indir"), systemImage: "arrow.down.circle")
                    }
                }
                Section {
                    LabeledContent(L.t("Sunucu adresi"), value: model.server)
                    if let url = URL(string: model.server + "/approvals") {
                        Link(L.t("Web panelinde aç"), destination: url)
                    }
                    Button(L.t("Oturumu kapat"), role: .destructive) { Task { await model.signOut() } }
                } footer: {
                    Text(L.f("Sürüm {0}", GatewayClient.appVersion))
                }
            }
            .navigationTitle(L.t("Ayarlar"))
            .brandScreen()
        }
    }
}
