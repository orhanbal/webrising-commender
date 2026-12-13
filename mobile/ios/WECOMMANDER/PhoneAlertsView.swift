import SwiftUI
import CenterCore

/// Alarmlar: the server's open alerts (critical first, newest first) and those resolved in the last 24
/// hours. "Onayla" tells the team someone is on it; a tap opens the device's relevant screen (Servisler,
/// Konteynerler, or İzleme). The settings (rules, mutes, my notifications) are one tap away, in the app.
struct PhoneAlertsView: View {
    @EnvironmentObject var model: AppModel
    @State private var services: ServicesTarget?
    @State private var containers: ContainersTarget?
    /// "Ayrıntılar": the evidence the server gathered around the alert.
    @State private var details: PhoneAlerts.Item?

    private var open: [PhoneAlerts.Item] { model.alerts.filter(\.isOpen) }
    private var resolved: [PhoneAlerts.Item] { model.alerts.filter { !$0.isOpen } }

    var body: some View {
        NavigationStack {
            List {
                if let error = model.alertsError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
                if !model.alertsLoaded {
                    ProgressView()
                } else if open.isEmpty {
                    Text(resolved.isEmpty ? L.t("Açık alarm yok. Son 24 saatte düzelen de yok.") : L.t("Açık alarm yok."))
                        .foregroundStyle(.secondary)
                }
                ForEach(open) { item in
                    PhoneAlertRow(item: item, open: { go(item) }, details: { details = item }).alertCard()
                }
                if !resolved.isEmpty {
                    Section(L.t("Son 24 saatte düzelenler")) {
                        ForEach(resolved) { item in
                            PhoneAlertRow(item: item, open: { go(item) }, details: { details = item }).alertCard()
                        }
                    }
                }
            }
            .navigationTitle(L.t("Alarmlar"))
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { model.tab = .endpoints } label: {
                        Label(L.t("Uç noktalar"), systemImage: "network")
                    }
                    .accessibilityLabel(L.t("Uç noktalar"))
                }
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        PhoneAlertSettingsView()
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                    }
                    .accessibilityLabel(L.t("Alarm ayarları"))
                }
            }
            .navigationDestination(item: $services) { target in DeviceServicesView(target: target) }
            .navigationDestination(item: $containers) { target in DeviceContainersView(target: target) }
            .navigationDestination(item: $details) { item in PhoneAlertContextView(item: item) }
            .brandScreen()
            .refreshable { await model.refreshAlerts() }
        }
        .task { if !model.alertsLoaded { await model.refreshAlerts() } }
    }

    /// Servisler or Konteynerler of the device or server; İzleme for the rest.
    private func go(_ item: PhoneAlerts.Item) {
        let subject: ServerSubject?
        if let id = item.deviceId {
            let platform = model.devices.first { $0.id.lowercased() == id.lowercased() }?.platform
            subject = .device(id: id, name: item.targetName, platform: platform)
        } else if let id = item.sshTargetId {
            subject = .ssh(targetId: id, name: item.targetName)
        } else {
            subject = nil
        }
        switch PhoneAlerts.destination(item.rule) {
        case .services:
            if let subject { services = ServicesTarget(subject: subject) } else { model.tab = .fleet }
        case .containers:
            if let subject { containers = ContainersTarget(subject: subject) } else { model.tab = .fleet }
        case .monitor:
            model.tab = .fleet
        case .endpoint:
            model.openEndpoint(item.checkId)
        }
    }
}

private extension View {
    func alertCard() -> some View {
        listRowBackground(
            RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                .padding(.vertical, 6)
        )
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
    }
}

struct PhoneAlertRow: View {
    @EnvironmentObject var model: AppModel
    let item: PhoneAlerts.Item
    let open: () -> Void
    let details: () -> Void

    private var color: Color {
        if !item.isOpen { return Brand.success }
        return item.isCritical ? Brand.danger : Brand.warning
    }

    private var icon: String {
        if !item.isOpen { return "checkmark.circle.fill" }
        return item.isCritical ? "exclamationmark.octagon.fill" : "exclamationmark.triangle.fill"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: open) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Image(systemName: icon).foregroundStyle(color)
                        Text(item.targetName.isEmpty ? L.t("Cihaz") : item.targetName)
                            .font(.headline).lineLimit(1)
                        Spacer()
                        Text(FleetText.ago(item.isOpen ? item.openedAt : (item.resolvedAt ?? item.updatedAt), now: model.now))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Text(PhoneAlerts.ruleText(item))
                    HStack(spacing: 6) {
                        AlertBadge(text: PhoneAlerts.severityText(item.severity), color: item.isCritical && item.isOpen ? Brand.danger : .secondary)
                        AlertBadge(text: PhoneAlerts.stateText(item.state), color: item.isOpen ? color : Brand.success)
                    }
                    if item.state == "acknowledged", let by = item.acknowledgedBy {
                        Text(L.f("onaylayan: {0}", by)).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            HStack(spacing: 8) {
                if item.state == "open" {
                    Button(L.t("Onayla")) { Task { await model.acknowledge(item) } }
                        .buttonStyle(.bordered)
                        .disabled(model.acknowledging.contains(item.id))
                }
                Button(L.t("Ayrıntılar"), action: details)
                    .buttonStyle(.bordered)
            }
        }
    }
}

private struct AlertBadge: View {
    let text: String
    let color: Color
    var body: some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(Capsule().stroke(color.opacity(0.6), lineWidth: 1))
    }
}

// MARK: settings

private func untilText(_ date: Date) -> String {
    date.formatted(.dateTime.day().month().hour().minute().locale(L.locale))
}

/// Alarm ayarları: my notifications (anyone), mutes and rules (admins; viewers read them), and the
/// rules of one device or server with "Varsayılana dön".
struct PhoneAlertSettingsView: View {
    @EnvironmentObject var model: AppModel
    @State private var targetId: String?
    @State private var customFor: PhoneAlerts.Scope?
    @State private var customHours = ""

    var body: some View {
        Form {
            if let settings = model.alertSettings {
                content(settings)
            } else if let error = model.alertSettingsError {
                Text(error).foregroundStyle(.red)
            } else {
                ProgressView()
            }
        }
        .navigationTitle(L.t("Alarm ayarları"))
        .brandScreen()
        .disabled(model.alertSaving)
        .refreshable { await model.loadAlertSettings() }
        .task { await model.loadAlertSettings() }
        .alert(L.t("Sessize alma"), isPresented: Binding(get: { customFor != nil }, set: { if !$0 { customFor = nil } })) {
            TextField(L.t("Saat (en çok 720)"), text: $customHours).keyboardType(.decimalPad)
            Button(L.t("Tamam")) {
                if let scope = customFor, let minutes = PhoneAlerts.customMinutes(customHours) {
                    Task { await model.muteAlerts(scope, minutes: minutes) }
                }
                customFor = nil
            }
            Button(L.t("Vazgeç"), role: .cancel) { customFor = nil }
        }
    }

    @ViewBuilder
    private func content(_ settings: PhoneAlerts.Settings) -> some View {
        let now = model.now
        if let error = model.alertSettingsError {
            Text(error).font(.footnote).foregroundStyle(.red)
        }
        if !settings.canEdit {
            Text(L.t("Kuralları ve sessize almayı yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."))
                .font(.footnote).foregroundStyle(.secondary)
        }

        Section(L.t("Bildirimlerim")) {
            Toggle(L.t("Telefona anlık bildirim"), isOn: Binding(
                get: { settings.preferences.push },
                set: { value in Task { await model.setAlertPreferences(push: value) } }))
            Toggle(L.t("E-posta"), isOn: Binding(
                get: { settings.preferences.email },
                set: { value in Task { await model.setAlertPreferences(email: value) } }))
            Picker(L.t("En düşük önem"), selection: Binding(
                get: { settings.preferences.minSeverity },
                set: { value in Task { await model.setAlertPreferences(minSeverity: value) } })) {
                Text(L.t("Tüm alarmlar (uyarı ve kritik)")).tag("warning")
                Text(L.t("Yalnız kritik alarmlar")).tag("critical")
            }
        }

        Section {
            let mutes = settings.mutes.filter { $0.until > now }
            if mutes.isEmpty {
                Text(L.t("Sessize alınmış bir şey yok.")).foregroundStyle(.secondary)
            }
            ForEach(mutes) { mute in
                HStack {
                    VStack(alignment: .leading) {
                        Text(mute.isWorkspace ? L.t("Tüm çalışma alanı")
                             : mute.isEndpoint ? L.f("Uç nokta: {0}", mute.targetName.isEmpty ? L.t("Bu uç nokta artık yok.") : mute.targetName)
                             : (mute.targetName.isEmpty ? L.t("Cihaz") : mute.targetName))
                        Text(L.f("sessiz · bitiş: {0}", untilText(mute.until))).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if settings.canEdit {
                        Button(L.t("Kaldır"), role: .destructive) { Task { await model.unmuteAlerts(mute) } }
                            .buttonStyle(.borderless)
                    }
                }
            }
            if settings.canEdit {
                muteMenu(.workspace, title: L.t("Tüm çalışma alanı"))
            }
        } header: {
            Text(L.t("Sessize alma"))
        } footer: {
            Text(L.t("Sessizken alarmlar yine kaydedilir, yalnız bildirim gönderilmez."))
        }

        Section {
            ForEach(settings.rules) { rule in
                PhoneAlertRuleRow(rule: rule, scope: .workspace, canEdit: settings.canEdit)
            }
        } header: {
            Text(L.t("Çalışma alanı (tüm cihazlar)"))
        } footer: {
            Text(L.t("Çalışma alanının kuralları tüm cihazlara uygulanır; bir cihaz seçip yalnız ona özel değer verebilirsin."))
        }

        Section(L.t("Cihaz")) {
            Picker(L.t("Cihaz"), selection: $targetId) {
                Text("–").tag(String?.none)
                ForEach(settings.targets) { target in
                    Text(target.kind == "ssh" ? L.f("{0} (SSH)", target.name) : target.name).tag(String?.some(target.id))
                }
            }
            if let target = settings.targets.first(where: { $0.id == targetId }) {
                if let until = target.mutedUntil, until > now {
                    Text(L.f("sessiz · bitiş: {0}", untilText(until))).font(.caption).foregroundStyle(Brand.warning)
                }
                if settings.canEdit {
                    muteMenu(target.scope, title: target.name)
                    if target.hasOverrides {
                        Button(L.t("Varsayılana dön")) { Task { await model.resetAlertTarget(target) } }
                    }
                }
                ForEach(target.rules) { rule in
                    PhoneAlertRuleRow(rule: rule, scope: target.scope, canEdit: settings.canEdit)
                }
            }
        }
    }

    /// Sessize alma: 1 h, 8 h, 24 h or "Diğer" (a number of hours).
    private func muteMenu(_ scope: PhoneAlerts.Scope, title: String) -> some View {
        Menu {
            Button(L.t("1 saat")) { Task { await model.muteAlerts(scope, minutes: 60) } }
            Button(L.t("8 saat")) { Task { await model.muteAlerts(scope, minutes: 480) } }
            Button(L.t("24 saat")) { Task { await model.muteAlerts(scope, minutes: 1_440) } }
            Button(L.t("Diğer")) {
                customHours = ""
                customFor = scope
            }
        } label: {
            Label(L.t("Sessize alma") + " · " + title, systemImage: "bell.slash")
        }
    }
}

/// One rule: on/off, and (with a threshold) the threshold and how many readings in a row.
struct PhoneAlertRuleRow: View {
    @EnvironmentObject var model: AppModel
    let rule: PhoneAlerts.RuleView
    let scope: PhoneAlerts.Scope
    let canEdit: Bool
    @State private var threshold = ""
    @State private var samples = ""

    private var sourceText: String {
        switch rule.source {
        case "target": return L.t("bu cihaza özel")
        case "workspace": return L.t("çalışma alanı")
        default: return L.t("varsayılan")
        }
    }

    private var newThreshold: Int? { rule.hasThreshold ? PhoneAlerts.parseThreshold(threshold, rule) : nil }
    private var newSamples: Int? { rule.maxSamples > 1 ? PhoneAlerts.parseSamples(samples, rule) : nil }
    private var thresholdChanged: Bool { newThreshold.map { Double($0) != rule.threshold } ?? false }
    private var samplesChanged: Bool { newSamples.map { $0 != rule.samples } ?? false }
    private var canReset: Bool { canEdit && scope != .workspace && rule.source == "target" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: Binding(
                get: { rule.enabled },
                set: { value in Task { await model.setAlertRule(scope, rule: rule.rule, enabled: value) } })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(PhoneAlerts.ruleName(rule.rule))
                    Text(PhoneAlerts.severityText(rule.severity) + " · " + sourceText).font(.caption).foregroundStyle(.secondary)
                }
            }
            .disabled(!canEdit)
            if rule.hasThreshold || rule.maxSamples > 1 {
                HStack(spacing: 12) {
                    if rule.hasThreshold {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(rule.unit?.label ?? L.t("Eşik (adet)")).font(.caption).foregroundStyle(.secondary)
                            TextField("", text: $threshold).keyboardType(.numberPad).textFieldStyle(.roundedBorder)
                        }
                    }
                    if rule.maxSamples > 1 {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L.t("Art arda ölçüm")).font(.caption).foregroundStyle(.secondary)
                            TextField("", text: $samples).keyboardType(.numberPad).textFieldStyle(.roundedBorder)
                        }
                    }
                }
                .disabled(!canEdit)
                if canEdit {
                    HStack {
                        Button(L.t("Kaydet")) {
                            let t = thresholdChanged ? newThreshold : nil
                            let s = samplesChanged ? newSamples : nil
                            Task { await model.setAlertRule(scope, rule: rule.rule, threshold: t, samples: s) }
                        }
                        .disabled(!(thresholdChanged || samplesChanged)
                                  || (rule.hasThreshold && newThreshold == nil)
                                  || (rule.maxSamples > 1 && newSamples == nil))
                        if canReset {
                            Button(L.t("Varsayılana dön")) { Task { await model.resetAlertRule(scope, rule: rule.rule) } }
                        }
                    }
                    .buttonStyle(.bordered)
                }
            } else if canReset {
                Button(L.t("Varsayılana dön")) { Task { await model.resetAlertRule(scope, rule: rule.rule) } }
                    .buttonStyle(.bordered)
            }
        }
        .onAppear(perform: fill)
        .onChange(of: rule) { _, _ in fill() }
    }

    private func fill() {
        threshold = rule.threshold.map { String(Int($0.rounded())) } ?? ""
        samples = rule.samples.map(String.init) ?? ""
    }
}
