import AppKit
import CenterCore
import SwiftUI

// The account and this Mac in the main window (they used to be the separate
// "Yönetim Merkezi" panel): the sign-in page, the problem banners at the top
// of the window, and the Ayarlar sections for notifications, this Mac's
// agent, the AI's folders, start at login, the account and the devices.

/// A coloured box with an icon, a title, a text and its buttons.
struct Callout<Actions: View>: View {
    let icon: WCIconName
    let tint: Color
    let title: String
    let text: String
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            WCIcon(icon, size: 15).foregroundStyle(tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.callout.weight(.semibold))
                if !text.isEmpty { Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                actions().controlSize(.small)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
    }
}

// MARK: - problem banners

/// One problem at the top of the main window.
struct ProblemBanner: Identifiable {
    let id: String
    let icon: WCIconName
    let tint: Color
    let title: String
    let text: String
    var actions: [BannerAction] = []
}

struct BannerAction {
    let title: String
    let run: () -> Void
}

/// The problems at the top of the main window. Uzman shows them all; Basit
/// says the rest on Ana sayfa, but an active autonomous mode and an error
/// stay visible on every page.
struct ProblemBanners: View {
    @ObservedObject var app: AppModel
    @ObservedObject var alerts: AlertMonitor
    /// The page on screen (no "open alarms" banner on Alarmlar itself).
    let current: String?
    let go: (String) -> Void

    private var banners: [ProblemBanner] {
        var out: [ProblemBanner] = []
        let expert = app.viewMode == .expert
        let signedIn = app.phase == .signedIn
        if expert && signedIn {
            if app.notificationsBlocked {
                out.append(ProblemBanner(id: "notifications", icon: .notification, tint: .orange, title: L.t("macOS bildirimleri kapalı"),
                                         text: Texts.notificationBlockedMessage(app.notificationState),
                                         actions: [BannerAction(title: L.t("Bildirimlere izin ver"), run: { Notifier.openSettings() })]))
            } else if app.settings.notifications && app.notificationState == "notDetermined" {
                let model = app
                out.append(ProblemBanner(id: "notifications", icon: .notificationBadge, tint: .blue, title: L.t("Bildirim izni"),
                                         text: Texts.notificationBlockedMessage("notDetermined"),
                                         actions: [BannerAction(title: L.t("Bildirimlere izin ver"), run: { model.notifier.requestPermission() })]))
            }
            if let agent = app.agent, agent.state == .stopped, !app.agentBusy {
                let model = app
                out.append(ProblemBanner(id: "agent", icon: .flashOff, tint: .red,
                                         title: agent.enabled ? L.t("Bu Mac'teki ajan çalışmıyor") : L.t("Bu Mac'teki ajan kapalı"),
                                         text: Texts.agentOffWarning,
                                         actions: [BannerAction(title: L.t("Ajanı başlat"), run: { Task { await model.setAgentEnabled(true) } })]))
            }
        }
        if signedIn && !app.autonomy.isEmpty {
            let model = app
            var actions: [BannerAction] = [BannerAction(title: L.t("Hepsini durdur"), run: {
                Task {
                    do { try await model.stopAutonomy() } catch { model.error = error.localizedDescription }
                }
            })]
            if current != ServersView.approvalsPage {
                actions.append(BannerAction(title: L.t("Onaylar"), run: { go(ServersView.approvalsPage) }))
            }
            out.append(ProblemBanner(id: "autonomy", icon: .flash, tint: .orange, title: L.t("Otonom mod açık"),
                                     text: L.f("{0} cihazda onay istenmiyor.", app.autonomy.count), actions: actions))
        }
        if expert && signedIn && alerts.openCount > 0 && current != ServersView.alertsPage {
            out.append(ProblemBanner(id: "alerts", icon: .notification, tint: .red, title: L.f("{0} açık alarm", alerts.openCount),
                                     text: "", actions: [BannerAction(title: L.t("Alarmlar"), run: { go(ServersView.alertsPage) })]))
        }
        if expert && app.agentUpdateAvailable && !app.updating {
            let model = app
            out.append(ProblemBanner(id: "update", icon: .refresh, tint: .blue, title: L.t("Yeni sürüm var"),
                                     text: model.isEmbedded ? L.t("WECOMMANDER'ın yeni sürümü yayımlandı.") : L.t("Ajan için yeni sürüm var."),
                                     actions: [BannerAction(title: model.isEmbedded ? L.t("Uygulamayı güncelle") : L.t("Ajanı güncelle"), run: { model.updateAgent() })]))
        }
        if let error = app.error {
            let model = app
            out.append(ProblemBanner(id: "error", icon: .warning, tint: .red, title: L.t("Hata"), text: error,
                                     actions: [BannerAction(title: L.t("Kapat"), run: { model.error = nil })]))
        }
        return out
    }

    var body: some View {
        let list = banners
        if !list.isEmpty {
            VStack(spacing: 6) {
                ForEach(list) { banner in
                    Callout(icon: banner.icon, tint: banner.tint, title: banner.title, text: banner.text) {
                        if !banner.actions.isEmpty {
                            HStack(spacing: 8) {
                                ForEach(Array(banner.actions.enumerated()), id: \.offset) { _, action in
                                    Button(action.title, action: action.run)
                                }
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
    }
}

// MARK: - sign in

/// The account gate: signed out, the main window shows only this (sign in or
/// create an account in the browser), with no sidebar and no page.
struct AccountGate: View {
    @ObservedObject var app: AppModel
    @State private var server = ""
    @State private var name = Host.current().localizedName ?? "Mac"
    @State private var advanced = false

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 72, height: 72)
                    .accessibilityHidden(true)
                if app.phase == .linking { linking } else { welcome }
            }
            .multilineTextAlignment(.center)
            .padding(32)
            .frame(maxWidth: 460)
            .frame(maxWidth: .infinity, minHeight: 480)
        }
        .onAppear { if server.isEmpty { server = app.settings.server } }
    }

    private var welcome: some View {
        VStack(spacing: 14) {
            Text(L.t("WECOMMANDER'a hoş geldin")).font(.largeTitle.weight(.semibold))
            Text(L.t("Devam etmek için hesabınla oturum aç ya da yeni bir hesap oluştur. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let error = app.error, !error.isEmpty {
                Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            Button {
                Task { await app.connect(server: server, name: name) }
            } label: {
                Label(L.t("Oturum aç"), icon: .signIn).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large)
            .keyboardShortcut(.defaultAction)
            .disabled(app.busy)
            Button {
                Task { await app.connect(server: server, name: name, signup: true) }
            } label: {
                Label(L.t("Hesap oluştur"), icon: .user).frame(maxWidth: .infinity)
            }
            .controlSize(.large)
            .disabled(app.busy)
            // The server and this Mac's name only for those who need them (a self-hosted server).
            Button(L.t("Gelişmiş")) { advanced.toggle() }.buttonStyle(.link)
            if advanced {
                Form {
                    TextField(L.t("Sunucu adresi"), text: $server)
                    TextField(L.t("Bu bilgisayarın adı"), text: $name)
                }
                .formStyle(.grouped)
                .frame(height: 130)
                .multilineTextAlignment(.leading)
            }
            Button(L.t("WECOMMANDER'dan çık")) { NSApp.terminate(nil) }.buttonStyle(.link).foregroundStyle(.secondary)
        }
    }

    private var linking: some View {
        VStack(spacing: 12) {
            Text(L.t("Tarayıcıda onayla")).font(.largeTitle.weight(.semibold))
            Text(L.t("Açılan sayfada hesabınla giriş yap ya da yeni hesap oluştur, sonra 'Bu Yönetim Merkezini bağla'ya bas. Onaylayınca burası kendiliğinden açılır."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ProgressView().controlSize(.small)
            HStack {
                Button(L.t("Sayfayı yeniden aç")) { app.reopenLink() }
                Button(L.t("Vazgeç")) { app.cancelLink() }
            }
        }
    }
}

/// Signed out: the whole page asks for the server and this Mac's name, then
/// waits for the browser ("Tarayıcıda onayla").
struct SignInPage: View {
    @ObservedObject var app: AppModel
    @State private var server = ""
    @State private var name = Host.current().localizedName ?? "Mac"
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let image = NSImage(named: scheme == .dark ? "wordmark-light-text" : "wordmark-dark-text") {
                    Image(nsImage: image).resizable().scaledToFit().frame(height: 20)
                        .accessibilityLabel("WECOMMANDER")
                } else {
                    Text("WECOMMANDER").font(.title2.weight(.semibold))
                }
                // An error shows in the banner above the page.
                if app.phase == .linking { linking } else { signIn }
            }
            .padding(32)
            .frame(maxWidth: 480, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle(L.t("Oturum aç"))
        .onAppear { if server.isEmpty { server = app.settings.server } }
    }

    private var signIn: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L.t("Oturum aç")).font(.largeTitle.weight(.semibold))
            Text(L.t("Bu Mac tüm cihazlarındaki onay isteklerini bildirim olarak alır; onaylar, reddeder ve otonom modu yönetirsin. Şifren bu uygulamaya girmez: oturumu tarayıcıda açarsın."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Form {
                TextField(L.t("Sunucu adresi"), text: $server)
                TextField(L.t("Bu bilgisayarın adı"), text: $name)
            }
            .formStyle(.grouped)
            .frame(height: 130)
            Button {
                Task { await app.connect(server: server, name: name) }
            } label: {
                Text(L.t("Tarayıcıda oturum aç")).frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent).controlSize(.large)
            .disabled(app.busy)
        }
    }

    private var linking: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L.t("Tarayıcıda onayla")).font(.largeTitle.weight(.semibold))
            Text(L.t("Açılan sayfada hesabınla giriş yap ve \"Bu Yönetim Merkezini bağla\"ya bas. Onaylayınca burası kendiliğinden açılır."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ProgressView().controlSize(.small)
            HStack {
                Button(L.t("Sayfayı yeniden aç")) { app.reopenLink() }
                Button(L.t("Vazgeç")) { app.cancelLink() }
            }
        }
    }
}

// MARK: - Ayarlar: the old panel's settings

/// Görünüm, Bildirimler, Bu bilgisayar, Başlangıç, Hesap and Cihazlar: the
/// sections at the top of Ayarlar (everything the old panel held).
struct AppSettingsSections: View {
    @ObservedObject var app: AppModel
    /// Opens a page of the main window (the sign-in page).
    let go: (String) -> Void
    @State private var loginItem = LoginItem.enabled

    var body: some View {
        Section(L.t("Görünüm")) {
            Picker(L.t("Görünüm"), selection: Binding(get: { app.viewMode }, set: { app.setViewMode($0) })) {
                ForEach(ViewMode.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            Text(L.t("Basit görünüm sade bir menü ve sade bir dil kullanır; Uzman görünümde tüm araçlar açıktır."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            LanguagePicker(model: app)
        }
        Section(L.t("Bildirimler")) {
            Toggle(L.t("Yeni onay isteğinde bildirim (Onayla / Reddet)"), isOn: Binding(
                get: { app.settings.notifications }, set: { v in app.update { $0.notifications = v } }))
            Toggle(L.t("Yeni onay isteğinde uygulamayı öne getir"), isOn: Binding(
                get: { app.settings.openPanelOnRequest }, set: { v in app.update { $0.openPanelOnRequest = v } }))
            if app.notificationsBlocked {
                Text(Texts.notificationBlockedMessage(app.notificationState))
                    .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button(L.t("Test bildirimi gönder")) { app.sendTestNotification() }
                Button(L.t("Bildirim ayarlarını aç")) { Notifier.openSettings() }
            }
            Text(L.t("Bildirimin ekranda kalması için Sistem Ayarları › Bildirimler › WECOMMANDER Yönetim Merkezi'nde stili \"Uyarılar\" yap. Onayla / Reddet bildirimin \"Seçenekler\" düğmesinde de görünür."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        Section(L.t("Bu bilgisayar")) {
            AgentCard(model: app)
            if app.canManageFolders {
                FoldersCard(model: app)
            }
        }
        Section(L.t("Başlangıç")) {
            Toggle(L.t("Oturum açılışında başlat"), isOn: Binding(
                get: { loginItem }, set: { v in LoginItem.set(v); loginItem = LoginItem.enabled }))
            Text(L.t("Menü çubuğunda küçük bir simge olarak bekler; pencereyi kapatınca da çalışmaya devam eder."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        Section(L.t("Hesap")) {
            if app.phase == .signedIn {
                if let me = app.me {
                    Text([me.email, me.organizationName].compactMap { $0 }.joined(separator: " · "))
                        .textSelection(.enabled)
                }
                Text(app.settings.server).font(.caption).foregroundStyle(.secondary)
                if let last = app.lastSync {
                    Text(L.f("Son eşitleme: {0} sn önce", max(0, Int(app.now.timeIntervalSince(last)))))
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Button { app.openDashboard() } label: { Label(L.t("Paneli tarayıcıda aç"), icon: .openWindow) }
                    Button { Task { await app.signOut() } } label: { Label(L.t("Oturumu kapat"), icon: .signOut) }
                }
            } else {
                Text(L.t("Oturum açılmadı")).foregroundStyle(.secondary)
                Button { go(ServersView.signInPage) } label: { Label(L.t("Oturum aç…"), icon: .signIn) }
            }
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
            Text(L.f("Sürüm {0}{1} · {2}", version, app.me.map { L.f(" · bu merkez: {0}", $0.name) } ?? "", app.settings.server))
                .font(.caption2).foregroundStyle(.tertiary)
        }
        if app.phase == .signedIn {
            Section(L.t("Cihazlar")) {
                DeviceList(model: app)
            }
        }
    }
}

/// Every device of the account: state, trust and its AI permissions (the old panel's Cihazlar tab).
struct DeviceList: View {
    @ObservedObject var model: AppModel

    var body: some View {
        if model.devices.isEmpty {
            Text(L.t("Henüz cihaz yok.")).font(.callout).foregroundStyle(.secondary)
        }
        ForEach(model.devices) { d in
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 10) {
                    Circle().fill(d.online ? Color.green : d.isBooted ? Color.orange : Color.secondary.opacity(0.4)).frame(width: 8, height: 8)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(d.name).font(.callout.weight(.medium))
                        Text([d.platform ?? "", d.online ? L.t("çevrimiçi") : d.isBooted ? DevicePresence.label : L.t("çevrimdışı"),
                              Texts.trustLabel(d.trustLevel),
                              d.runAs == "root" ? "root" : "", d.safetyNet == false ? L.t("güvenlik ağı kapalı") : ""]
                                .filter { !$0.isEmpty }.joined(separator: " · "))
                            .font(.caption).foregroundStyle(.secondary)
                        // On, no one signed in (docs/DEVICE_PRESENCE.md): its health, and why nothing can be done yet.
                        if d.isBooted {
                            let summary = DevicePresence.summary(d.presence, now: Date())
                            if !summary.isEmpty { Text(summary).font(.caption).foregroundStyle(.secondary) }
                            Text(DevicePresence.banner).font(.caption).foregroundStyle(.orange)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer()
                    // AI permissions (trust, run as, safety net, allowed commands) in their own window; widening asks for the password.
                    Button(L.t("Yapay zekâ yetkileri")) { model.openDevicePermissions(d) }
                        .buttonStyle(.link).font(.caption)
                }
                if Remediations.journalCorrupt(d.operationJournal) {
                    OperationJournalWarning(app: model, deviceId: d.id, deviceName: d.name)
                }
                // An old record of a re-enrolled machine (DeviceIdentity.swift).
                if d.supersededBy != nil {
                    SupersededRecordRow(app: model, deviceId: d.id, deviceName: d.name)
                }
            }
            .padding(.vertical, 2)
        }
    }
}

/// "Bu Mac'teki ajan": state and the "Ajan çalışsın" switch, version and update.
struct AgentCard: View {
    @ObservedObject var model: AppModel
    @State private var confirmOff = false

    private var color: Color {
        switch model.agent?.state {
        case .running: return .green
        case .stopped: return .red
        default: return .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L.t("Bu Mac'teki ajan")).font(.callout.weight(.semibold))
            HStack(spacing: 8) {
                Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(model.agentBusy ? L.t("İşleniyor…") : Texts.agentStateLabel(model.agent)).font(.callout)
                if model.agentBusy { ProgressView().controlSize(.small) }
                Spacer()
                Toggle(L.t("Ajan çalışsın"), isOn: Binding(
                    get: { model.agent?.running ?? model.settings.agentKeepRunning },
                    set: { on in
                        if on { Task { await model.setAgentEnabled(true) } } else { confirmOff = true }
                    }))
                    .toggleStyle(.switch)
                    .labelsHidden()
                    .accessibilityLabel(L.t("Ajan çalışsın"))
                    .disabled(model.agentBusy || model.agent == nil || model.agent?.state == .notInstalled)
            }
            // Running is not connected: the server's view of this Mac, and one button to start it again.
            if model.agent?.running == true {
                switch model.agentLink {
                case .connected:
                    Text(L.t("Sunucuya bağlı")).font(.caption).foregroundStyle(.secondary)
                case .disconnected:
                    Text(L.t("Ajan çalışıyor ama sunucuya bağlanamıyor. Birkaç dakika sürerse uygulama onu kendiliğinden yeniden başlatır; beklemeden \"Ajanı yeniden başlat\"a basabilirsin."))
                        .font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                case .unknown:
                    EmptyView()
                }
            }
            Text(help).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if model.agent != nil && model.agent?.state != .notInstalled {
                let label = model.agent?.running == true ? L.t("Ajanı yeniden başlat") : L.t("Ajanı başlat")
                if model.agentLink == .disconnected {
                    Button(label) { Task { await model.restartAgent() } }
                        .buttonStyle(.borderedProminent).disabled(model.agentBusy)
                } else {
                    Button(label) { Task { await model.restartAgent() } }
                        .disabled(model.agentBusy)
                }
            }
            if model.isEmbedded {
                // The agent ships with the app: one version, one update button.
                HStack(spacing: 8) {
                    if model.agentUpdateAvailable {
                        Button(L.t("Yeni sürüm var — Uygulamayı güncelle")) { model.updateAgent() }
                            .buttonStyle(.borderedProminent)
                            .disabled(model.updating)
                    } else {
                        Button(L.t("Güncellemeleri denetle")) { model.updateAgent() }
                            .disabled(model.updating)
                    }
                    if model.updating { ProgressView().controlSize(.small) }
                    Text(versionLine).font(.caption).foregroundStyle(.secondary)
                }
                // A real bar while the update runs: the percent while it downloads, moving while it waits.
                if model.updating {
                    if let progress = model.updateProgress { ProgressView(value: progress) } else { ProgressView().progressViewStyle(.linear) }
                }
                if let message = model.updateMessage {
                    Text(message).font(.caption).foregroundStyle(.secondary)
                }
                Toggle(L.t("Otomatik güncelle"), isOn: Binding(
                    get: { model.settings.autoUpdate },
                    set: { on in model.update { $0.autoUpdate = on } }))
                    .toggleStyle(.switch)
                    .padding(.top, 4)
                Text(L.t("Yeni sürüm çıkınca uygulama ve içindeki ajan kendiliğinden güncellenir. Mac 10 dakika boşta kalınca ve açık terminal yokken yapılır; işini bölmez."))
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else {
                HStack(spacing: 8) {
                    if model.agent?.state == .notInstalled || model.agentUpdateAvailable {
                        Button(model.agent?.state == .notInstalled ? L.t("Ajanı kur") : L.t("Yeni sürüm var — Ajanı güncelle")) { model.updateAgent() }
                            .buttonStyle(.borderedProminent)
                            .disabled(model.agentBusy)
                    } else {
                        Button(L.t("Ajanı güncelle")) { model.updateAgent() }
                            .disabled(model.agentBusy)
                    }
                    if let version = model.agentVersion {
                        Text(installedLine(version)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .confirmationDialog(L.t("Ajan kapatılsın mı?"), isPresented: $confirmOff) {
            Button(L.t("Ajanı kapat"), role: .destructive) { Task { await model.setAgentEnabled(false) } }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(Texts.agentOffWarning + L.t(" Yeniden açana kadar oturum açılışında da başlamaz."))
        }
    }

    // Built outside the view body to keep the type checker fast.
    private var versionLine: String {
        let current: String = model.appBuild.map(AppVersion.of) ?? model.agentVersion ?? L.t("geliştirici sürümü")
        let suffix: String
        if model.agentUpdateAvailable {
            suffix = L.f(" · yeni: {0}", AppVersion.of(model.latestApp?.build ?? 0))
        } else {
            suffix = model.latestApp != nil ? L.t(" · güncel") : ""
        }
        return L.t("Sürüm: ") + current + suffix
    }

    private func installedLine(_ version: String) -> String {
        let suffix: String
        if model.agentUpdateAvailable {
            suffix = L.f(" · yeni: {0}", AppVersion.of(model.latestAgentBuild ?? 0))
        } else {
            suffix = model.latestAgentBuild != nil ? L.t(" · güncel") : ""
        }
        return L.f("Kurulu sürüm: {0}", version) + suffix
    }

    private var help: String {
        if model.isEmbedded {
            switch model.agent?.state {
            case .notInstalled: return model.pairing ? L.t("Bu Mac hesabına bağlanıyor…") : Texts.embeddedNotPaired
            case .running: return Texts.embeddedRunning
            default: return Texts.agentOffWarning
            }
        }
        switch model.agent?.state {
        case .notInstalled: return Texts.agentNotInstalled
        case .running: return L.t("Açıkken ajan durursa Yönetim Merkezi onu kendiliğinden yeniden başlatır ve bildirim gösterir.")
        default: return Texts.agentOffWarning
        }
    }
}

/// The folders the AI may use on this Mac: added with the folder picker,
/// removed with a button. The agent checks and stores the list and restarts.
struct FoldersCard: View {
    @ObservedObject var model: AppModel
    @State private var pendingAdd: (list: [String], folder: AllowedFolder, warning: String)?
    @State private var pendingRemove: String?
    @State private var pendingWholeComputer = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L.t("Yapay zekânın kullanabileceği klasörler")).font(.callout.weight(.semibold))
            Text(L.t("Yapay zekâ bu bilgisayarda yalnız bu klasörlerdeki dosyaları okuyup değiştirebilir ve komutları bu klasörlerde çalıştırır. Değiştirince ajan yeniden başlar."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let error = model.foldersError {
                Text(error).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            if let folders = model.allowedFolders {
                ForEach(folders) { folder in
                    HStack(alignment: .top, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(folder.path).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                            if let note = folder.exists ? AllowedFolder.warningText(folder.warnings) : L.t("Bu klasör artık yok; kaldırmazsan ajan başlayamaz.") {
                                Text(note).font(.caption).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Spacer()
                        Button(L.t("Kaldır")) { pendingRemove = folder.path }
                            .disabled(model.foldersBusy || folders.count <= 1)
                            .help(folders.count > 1 ? L.t("Yapay zekâ bu klasöre artık erişemez.") : L.t("En az bir klasör kalmalı."))
                    }
                }
                HStack(spacing: 8) {
                    Button(L.t("Klasör ekle…")) { pick(current: folders) }
                        .disabled(model.foldersBusy)
                    if !folders.contains(where: { $0.path == "/" }) {
                        Button(L.t("Tüm bilgisayara izin ver")) { pendingWholeComputer = true }
                            .disabled(model.foldersBusy)
                    }
                    if model.foldersBusy { ProgressView().controlSize(.small) }
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .task { if model.allowedFolders == nil { await model.loadAllowedFolders() } }
        .confirmationDialog(L.t("Bu klasöre izin verilsin mi?"), isPresented: Binding(
            get: { pendingAdd != nil }, set: { if !$0 { pendingAdd = nil } })) {
            Button(L.t("İzin ver")) {
                if let list = pendingAdd?.list { Task { await model.saveAllowedFolders(list) } }
                pendingAdd = nil
            }
            Button(L.t("Vazgeç"), role: .cancel) { pendingAdd = nil }
        } message: {
            Text(addMessage)
        }
        .confirmationDialog(L.t("Tüm bilgisayara izin verilsin mi?"), isPresented: $pendingWholeComputer) {
            Button(L.t("Tüm bilgisayara izin ver")) {
                if let folders = model.allowedFolders {
                    Task { await model.saveAllowedFolders(folders.map(\.path) + ["/"]) }
                }
                pendingWholeComputer = false
            }
            Button(L.t("Vazgeç"), role: .cancel) { pendingWholeComputer = false }
        } message: {
            Text("/\n\n" + L.t("Yapay zekâ bu disklerdeki tüm dosyaları okuyup değiştirebilir. WECOMMANDER'ın kendi ayarları ve anahtarları yine kapalı kalır; silme ve komut çalıştırma gibi işlemler yine onayına düşer."))
        }
        .confirmationDialog(L.t("Klasör kaldırılsın mı?"), isPresented: Binding(
            get: { pendingRemove != nil }, set: { if !$0 { pendingRemove = nil } })) {
            Button(L.t("Kaldır"), role: .destructive) {
                if let path = pendingRemove, let folders = model.allowedFolders {
                    Task { await model.saveAllowedFolders(folders.map(\.path).filter { $0 != path }) }
                }
                pendingRemove = nil
            }
            Button(L.t("Vazgeç"), role: .cancel) { pendingRemove = nil }
        } message: {
            Text(removeMessage)
        }
    }

    // Built outside the view body: one long `+` chain of optionals made the
    // type checker give up on the whole modifier chain above.
    private var addMessage: String {
        let path: String = pendingAdd?.folder.path ?? ""
        let warning: String = pendingAdd?.warning ?? ""
        let note: String = L.t(" Silme ve komut çalıştırma gibi işlemler yine onayına düşer.")
        return path + "\n\n" + warning + note
    }

    private var removeMessage: String {
        let path: String = pendingRemove ?? ""
        let note: String = L.t("Yapay zekâ bu klasöre artık erişemez. Klasörün kendisi ve içindekiler silinmez.")
        return path + "\n\n" + note
    }

    private func pick(current: [AllowedFolder]) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = L.t("Klasör ekle…")
        NSApp.activate(ignoringOtherApps: true)
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let list = current.map(\.path) + [url.path]
        Task {
            // The agent says what the new folder means before anything is saved.
            guard let checked = await model.checkAllowedFolders(list) else { return }
            guard let added = checked.first(where: { new in !current.contains { $0.path == new.path } }) else {
                model.error = L.t("Bu klasör zaten listede.")
                return
            }
            if let warning = AllowedFolder.warningText(added.warnings) {
                pendingAdd = (checked.map(\.path), added, warning)
            } else {
                await model.saveAllowedFolders(checked.map(\.path))
            }
        }
    }
}
