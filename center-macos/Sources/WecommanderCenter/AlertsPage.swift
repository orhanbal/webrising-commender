import AppKit
import CenterCore
import SwiftUI

/// The two tabs of Alarmlar.
enum AlertsTab: Hashable { case list, settings }

/// "Alarmlar": the server's alerts (AlertMonitor reads them every 30 s). The
/// first tab lists the open ones (critical first, newest first) and the ones
/// resolved in the last 24 hours, with "Onayla", "Ayrıntılar" (the server's
/// evidence bundle, AlertContextSheet) and a button that opens the device's
/// İzleme card, Servisler or Konteynerler. "Alarm ayarları" has the
/// person's own notification choices, the mutes (the whole workspace or one
/// device: 1 h / 8 h / 24 h / custom) and the rules of the workspace or of one
/// device ("Varsayılana dön"). Rules and mutes are for admins; everyone else
/// sees them read-only.
struct AlertsPage: View {
    @ObservedObject var app: AppModel
    @ObservedObject var alerts: AlertMonitor
    /// The device's İzleme card (its name as the search).
    var openFleet: (String) -> Void
    /// An endpoint alert: the check's details in Uç noktalar (its id).
    var openEndpoint: (String) -> Void = { _ in }
    @State private var tab = AlertsTab.list
    /// The page's own read of the last day (also alerts resolved before the app started).
    @State private var loaded: [ServerAlert] = []
    @State private var loadError: String?
    @State private var notice: String?
    @State private var busy = false
    @State private var settings: ServerAlertSettings?
    @State private var settingsError: String?
    @State private var ruleScope = ""
    @State private var muteScope = ""
    @State private var customHours = 2
    /// "Ayrıntılar": the evidence the server gathered around this alert.
    @State private var detailsFor: ServerAlert?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Picker(L.t("Alarmlar"), selection: $tab) {
                    Text(L.t("Alarmlar")).tag(AlertsTab.list)
                    Text(L.t("Alarm ayarları")).tag(AlertsTab.settings)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 320)
                Spacer()
                Button { refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(busy)
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            if let notice {
                Text(notice).font(.callout).foregroundStyle(.secondary)
                    .padding(.horizontal, 20).padding(.top, 8)
            }
            if app.phase != .signedIn {
                Text(L.t("Alarmları görmek için oturum aç.")).foregroundStyle(.secondary).padding(20)
                Spacer()
            } else if tab == .list {
                listTab
            } else {
                settingsTab
            }
        }
        .navigationTitle(L.t("Alarmlar"))
        .sheet(item: $detailsFor) { item in
            AlertContextSheet(app: app, item: item) { detailsFor = nil }
        }
        .task { await loadList() }
        .onChange(of: tab) { next in
            notice = nil
            if next == .settings { Task { await loadSettings() } }
        }
    }

    private func refresh() {
        notice = nil
        alerts.requestNow(settings: true)
        Task {
            if tab == .list { await loadList() } else { await loadSettings() }
        }
    }

    // MARK: list

    private var shown: [ServerAlert] {
        ServerAlerts.order(loaded + alerts.items, now: app.now)
    }

    private var listTab: some View {
        let items = shown
        let open = ServerAlerts.openCount(items)
        let firstResolved = items.firstIndex { !$0.isOpen }
        return ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(L.t("Sunucunun izlediği sorunlar: dolan disk, yüksek işlemci ya da bellek, çevrimdışı cihaz, duran servis ya da konteyner. 30 saniyede bir yenilenir."))
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let error = loadError ?? alerts.errorText {
                    Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                } else {
                    Text(items.isEmpty ? L.t("Açık alarm yok. Son 24 saatte düzelen de yok.")
                         : open == 0 ? L.t("Açık alarm yok.") : L.f("{0} açık alarm", open))
                        .font(.callout.weight(.semibold))
                }
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if index == firstResolved {
                        Text(L.t("Son 24 saatte düzelenler")).font(.headline).padding(.top, 10)
                    }
                    row(item)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func color(_ item: ServerAlert) -> Color {
        !item.isOpen ? LiveColors.success : item.isCritical ? LiveColors.danger : LiveColors.warning
    }

    private func row(_ item: ServerAlert) -> some View {
        HStack(alignment: .center, spacing: 12) {
            WCIcon(item.isOpen ? .error : .check, active: true)
                .foregroundStyle(color(item))
            VStack(alignment: .leading, spacing: 3) {
                (Text(item.name).fontWeight(.semibold) + Text(verbatim: "  ") + Text(ServerAlerts.ruleText(item)))
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 8) {
                    Text(ServerAlerts.stateText(item.state))
                        .font(.caption)
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(color(item).opacity(0.2), in: RoundedRectangle(cornerRadius: 4))
                    if item.isOpen {
                        Text(ServerAlerts.severityText(item.severity)).font(.caption).foregroundStyle(color(item))
                    }
                    Text(whenText(item)).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if item.state == ServerAlerts.open {
                Button(L.t("Onayla")) { Task { await acknowledge(item) } }
                    .disabled(busy)
                    .help(L.t("Ekibe ilgilendiğini bildirir; cihazda hiçbir şey değişmez."))
            }
            Button(L.t("Ayrıntılar")) { detailsFor = item }
                .help(L.t("Sunucunun bu alarm için topladığı kanıtlar: ölçümler, olaylar, kayıtlar. Yalnız okunur."))
            Button(destinationText(item)) { open(item) }
        }
        .padding(12)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.2)))
    }

    private func whenText(_ item: ServerAlert) -> String {
        var text = ServerAlerts.when(item, now: app.now)
        if item.state == ServerAlerts.acknowledged, let by = item.acknowledgedBy, !by.isEmpty {
            text += " · " + L.f("onaylayan: {0}", by)
        }
        return text
    }

    private func destinationText(_ item: ServerAlert) -> String {
        switch ServerAlerts.destination(item.rule) {
        case .services: return L.t("Servisler")
        case .containers: return L.t("Konteynerler")
        case .monitor: return L.t("İzleme'de göster")
        case .endpoint: return L.t("Uç noktayı aç")
        }
    }

    private func open(_ item: ServerAlert) {
        let subject: ServerSubject?
        if let id = item.deviceId {
            subject = .device(id: id, name: item.name, platform: app.devices.first { $0.id.lowercased() == id.lowercased() }?.platform)
        } else if let id = item.sshTargetId {
            subject = .ssh(targetId: id, name: item.name)
        } else {
            subject = nil
        }
        switch (ServerAlerts.destination(item.rule), subject) {
        case (.services, let subject?): DeviceServicesWindows.show(app: app, subject: subject)
        case (.containers, let subject?): DeviceContainersWindows.show(app: app, subject: subject)
        case (.endpoint, _): openEndpoint(item.checkId)
        default: openFleet(item.name)
        }
    }

    private func loadList() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        do {
            let since = ServerAlerts.sinceText(Date().addingTimeInterval(-ServerAlerts.recentResolved))
            let open = try await gateway.serverAlerts(token: token, path: ServerAlerts.listPath(state: ServerAlerts.open, since: nil))
            let recent = try await gateway.serverAlerts(token: token, path: ServerAlerts.listPath(state: "all", since: since))
            loaded = open.items + recent.items
            loadError = nil
        } catch let error as GatewayError {
            loadError = error.status == 404 && error.code.isEmpty ? L.t("Bu sunucu alarmları henüz desteklemiyor.") : error.message
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func acknowledge(_ item: ServerAlert) async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        busy = true
        defer { busy = false }
        do {
            let next = try await alerts.acknowledge(gateway: gateway, token: token, id: item.id)
            loaded.removeAll { $0.id == next.id }
            loaded.append(next)
        } catch let error as GatewayError {
            notice = error.code == "already_resolved" ? L.t("Bu alarm zaten düzelmiş.") : error.message
            alerts.requestNow()
            await loadList()
        } catch {
            notice = error.localizedDescription
        }
    }

    // MARK: settings

    private func loadSettings() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        if settings == nil { settings = alerts.settings }
        do {
            let next = try await gateway.serverAlertSettings(token: token)
            settings = next
            alerts.setSettings(next)
            settingsError = nil
        } catch {
            settingsError = (error as? GatewayError)?.message ?? error.localizedDescription
        }
    }

    /// One settings change, then the settings are read again.
    private func change(_ done: String?, _ action: @escaping (GatewayClient, String) async throws -> Void) {
        guard let token = app.token, !busy else { return }
        let gateway = app.gateway
        busy = true
        Task {
            do {
                try await action(gateway, token)
                notice = done
            } catch let error as GatewayError {
                notice = error.status == 400 ? (error.serverMessage ?? error.message) : error.message
            } catch {
                notice = error.localizedDescription
            }
            await loadSettings()
            busy = false
        }
    }

    @ViewBuilder
    private var settingsTab: some View {
        if let settings {
            Form {
                preferencesSection(settings)
                if !settings.canEdit {
                    Section {
                        Text(L.t("Kuralları ve sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."))
                            .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                }
                mutesSection(settings)
                rulesSection(settings)
            }
            .formStyle(.grouped)
            .disabled(busy)
        } else {
            VStack(alignment: .leading) {
                if let settingsError {
                    Text(settingsError).foregroundStyle(.red)
                } else {
                    HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                }
                Spacer()
            }
            .padding(20)
        }
    }

    private func preferencesSection(_ s: ServerAlertSettings) -> some View {
        Section(L.t("Bildirimlerim")) {
            Toggle(L.t("Bu bilgisayarda bildirim göster"), isOn: Binding(get: { app.settings.monitorAlerts }, set: { app.setMonitorAlerts($0) }))
            Toggle(L.t("Telefona anlık bildirim"), isOn: Binding(get: { s.preferences.push }, set: { on in
                change(nil) { try await $0.putServerAlertPreferences(token: $1, body: ServerAlerts.preferencesBody(push: on)) }
            }))
            Toggle(L.t("E-posta"), isOn: Binding(get: { s.preferences.email }, set: { on in
                change(nil) { try await $0.putServerAlertPreferences(token: $1, body: ServerAlerts.preferencesBody(email: on)) }
            }))
            Picker(L.t("En düşük önem"), selection: Binding(get: { s.preferences.minSeverity == ServerAlerts.critical ? ServerAlerts.critical : ServerAlerts.warning },
                                                         set: { level in
                change(nil) { try await $0.putServerAlertPreferences(token: $1, body: ServerAlerts.preferencesBody(minSeverity: level)) }
            })) {
                Text(L.t("Tüm alarmlar (uyarı ve kritik)")).tag(ServerAlerts.warning)
                Text(L.t("Yalnız kritik alarmlar")).tag(ServerAlerts.critical)
            }
        }
    }

    private func scopeName(_ t: ServerAlertTarget) -> String {
        t.kind == "ssh" ? L.f("{0} (SSH)", t.name) : t.name
    }

    private func mutesSection(_ s: ServerAlertSettings) -> some View {
        Section(L.t("Sessize alma")) {
            Text(L.t("Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if s.mutes.isEmpty {
                Text(L.t("Sessize alınmış bir şey yok.")).foregroundStyle(.secondary)
            }
            ForEach(s.mutes) { mute in
                HStack {
                    Text((mute.isWorkspace ? L.t("Tüm çalışma alanı") : mute.targetName) + " · "
                         + (mute.until.map { ServerAlerts.mutedUntilText($0, now: app.now) } ?? ""))
                    Spacer()
                    if s.canEdit {
                        Button(L.t("Kaldır")) {
                            change(L.t("Sessize alma kaldırıldı.")) { try await $0.removeServerAlertMute(token: $1, id: mute.id) }
                        }
                    }
                }
            }
            if s.canEdit {
                Picker(L.t("Sessize al"), selection: $muteScope) {
                    Text(L.t("Tüm çalışma alanı")).tag("")
                    ForEach(s.targets) { t in Text(scopeName(t)).tag(t.scopeKey) }
                }
                HStack(spacing: 8) {
                    ForEach(ServerAlerts.muteChoices, id: \.self) { minutes in
                        Button(ServerAlerts.muteChoiceText(minutes)) { mute(minutes, s) }
                    }
                    Stepper(value: $customHours, in: 1...(ServerAlerts.maxMuteMinutes / 60)) {
                        Text(L.f("{0} saat", customHours))
                    }
                    .fixedSize()
                    Button(L.t("Sessize al")) { mute(customHours * 60, s) }
                }
            }
        }
    }

    private func mute(_ minutes: Int, _ s: ServerAlertSettings) {
        let scope = muteScope
        let name = s.targets.first { $0.scopeKey == scope }?.name ?? L.t("Tüm çalışma alanı")
        change(L.f("{0} sessize alındı.", name)) {
            try await $0.addServerAlertMute(token: $1, body: ServerAlerts.muteBody(scope: scope, minutes: minutes))
        }
    }

    private func rulesSection(_ s: ServerAlertSettings) -> some View {
        let target = s.targets.first { $0.scopeKey == ruleScope }
        let rules = target?.rules ?? s.rules
        let scope = target?.scopeKey ?? ""
        return Section(L.t("Kurallar")) {
            Text(L.t("Çalışma alanının kuralları tüm cihazlara uygulanır; bir cihaz seçip yalnız ona özel değer verebilirsin."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker(L.t("Kurallar"), selection: $ruleScope) {
                Text(L.t("Çalışma alanı (tüm cihazlar)")).tag("")
                ForEach(s.targets) { t in Text(scopeName(t)).tag(t.scopeKey) }
            }
            ForEach(rules) { rule in
                AlertRuleEditor(rule: rule, scope: scope, canEdit: s.canEdit,
                                save: { enabled, threshold, samples in
                                    change(L.t("Kural kaydedildi.")) {
                                        try await $0.putServerAlertRule(token: $1, body: ServerAlerts.ruleBody(
                                            scope: scope, rule: rule.rule, enabled: enabled, threshold: threshold, samples: samples))
                                    }
                                },
                                reset: {
                                    change(L.t("Kural varsayılana döndü.")) {
                                        try await $0.putServerAlertRule(token: $1, body: ServerAlerts.resetBody(scope: scope, rule: rule.rule))
                                    }
                                })
                    .id("\(scope)|\(rule.rule)|\(rule.source)|\(rule.enabled)|\(rule.threshold ?? -1)|\(rule.samples)")
            }
        }
    }
}

/// One rule: on/off, the threshold (percent or count rules) and the samples in a row.
struct AlertRuleEditor: View {
    let rule: ServerAlertRule
    /// "" the workspace, "d:…" / "s:…" one device.
    let scope: String
    let canEdit: Bool
    let save: (_ enabled: Bool?, _ threshold: Double?, _ samples: Int?) -> Void
    let reset: () -> Void
    @State private var enabled: Bool
    @State private var threshold: Double
    @State private var samples: Int

    init(rule: ServerAlertRule, scope: String, canEdit: Bool,
         save: @escaping (_ enabled: Bool?, _ threshold: Double?, _ samples: Int?) -> Void, reset: @escaping () -> Void) {
        self.rule = rule; self.scope = scope; self.canEdit = canEdit; self.save = save; self.reset = reset
        _enabled = State(initialValue: rule.enabled)
        _threshold = State(initialValue: rule.threshold ?? 90)
        _samples = State(initialValue: rule.samples)
    }

    private var thresholdLabel: String {
        if rule.kind == "percent" { return L.t("Eşik (%)") }
        if rule.rule == "endpoint_slow" || rule.kind == "ms" { return L.t("Eşik (ms)") }
        if rule.rule == "tls_expiry" || rule.kind == "days" { return L.t("Eşik (gün)") }
        return L.t("Eşik (adet)")
    }

    /// The scope has its own value: "Varsayılana dön" removes it.
    private var own: Bool { scope.isEmpty ? rule.source == "workspace" : rule.source == "target" }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(ServerAlerts.ruleName(rule.rule)).fontWeight(.semibold)
                Text(ServerAlerts.severityText(rule.severity) + " · " + ServerAlerts.sourceText(rule.source))
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Toggle(L.t("Açık"), isOn: $enabled).toggleStyle(.switch).labelsHidden().disabled(!canEdit)
            }
            HStack(spacing: 16) {
                if rule.kind != "state" {
                    Stepper(value: $threshold, in: 1...(rule.kind == "percent" ? 100 : 100_000),
                            step: rule.kind == "percent" ? 1 : rule.rule == "endpoint_slow" ? 250 : 5) {
                        Text(thresholdLabel + ": " + String(Int(threshold)))
                    }
                    .fixedSize()
                    .disabled(!canEdit)
                }
                Stepper(value: $samples, in: 1...rule.maxSamples) {
                    Text(L.t("Art arda ölçüm") + ": " + String(samples))
                }
                .fixedSize()
                .disabled(!canEdit)
                .help(L.t("Alarm açılmadan önce kaç ölçüm (dakikada bir) üst üste eşiği aşmalı."))
            }
            if canEdit {
                HStack {
                    Button(L.t("Kaydet")) {
                        let t: Double? = rule.kind != "state" && threshold != rule.threshold ? threshold : nil
                        save(enabled != rule.enabled ? enabled : nil, t, samples != rule.samples ? samples : nil)
                    }
                    .disabled(enabled == rule.enabled && samples == rule.samples && (rule.kind == "state" || threshold == rule.threshold))
                    if own {
                        Button(L.t("Varsayılana dön")) { reset() }
                            .help(scope.isEmpty ? L.t("Çalışma alanının değeri kalkar, kural varsayılan değerlere döner.")
                                  : L.t("Bu cihaza özel değer kalkar, çalışma alanının kuralı geçerli olur."))
                    }
                }
            }
        }
        .padding(.vertical, 4)
    }
}
