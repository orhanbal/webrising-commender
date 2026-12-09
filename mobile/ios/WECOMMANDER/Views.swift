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
        TabView {
            ApprovalsView()
                .tabItem { Label(L.t("Onaylar"), systemImage: "checkmark.shield") }
                .badge(model.pending.count)
            AutonomyView()
                .tabItem { Label(L.t("Otonom mod"), systemImage: "bolt.shield") }
            DevicesView()
                .tabItem { Label(L.t("Cihazlar"), systemImage: "desktopcomputer") }
            SettingsView()
                .tabItem { Label(L.t("Ayarlar"), systemImage: "gearshape") }
        }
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
                        .foregroundStyle(.orange)
                }
                if model.pending.isEmpty {
                    Text(L.t("Bekleyen onay yok. Yapay zekâ yüksek riskli bir işlem istediğinde bildirim gelir; oradan ya da buradan onaylarsın."))
                        .foregroundStyle(.secondary)
                }
                ForEach(model.pending) { item in ApprovalRow(item: item) }
            }
            .navigationTitle(L.t("Onaylar"))
            .refreshable { await model.refresh() }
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
                Text(Texts.kindLabel(item.actionKind)).font(.headline)
                Spacer()
                Text(timerInterval: model.now...max(model.now, item.expiresAt), countsDown: true)
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
            Text(model.placeName(item)).font(.subheadline).foregroundStyle(.secondary)
            if !item.summary.isEmpty {
                Text(item.summary).font(.system(.callout, design: .monospaced)).lineLimit(6)
                    .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            }
            HStack {
                Button(role: .destructive) { act(false) } label: { Text(L.t("Reddet")).frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
                Button { act(true) } label: { Text(L.t("Onayla")).frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent)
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

    var body: some View {
        NavigationStack {
            List {
                ErrorBanner()
                if model.devices.isEmpty { Text(L.t("Henüz cihaz yok.")).foregroundStyle(.secondary) }
                ForEach(model.devices) { d in
                    HStack {
                        Circle().fill(d.online ? Color.green : Color.secondary).frame(width: 10, height: 10)
                        VStack(alignment: .leading) {
                            Text(d.name)
                            if let host = d.hostname, !host.isEmpty, host != d.name {
                                Text(host).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Text(d.online ? L.t("çevrimiçi") : L.t("çevrimdışı")).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle(L.t("Cihazlar"))
            .refreshable { await model.refresh() }
        }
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
        }
    }
}
