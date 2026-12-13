import AppKit
import CenterCore
import SwiftUI

/// "Uç noktalar" (P5b): the HTTP / TCP / TLS checks the server runs on a
/// schedule, from the gateway or through one online agent. The list shows
/// each check's state, last latency, TLS days left and 24 h uptime (down
/// first, then by name); a row opens its recent results and certificate
/// (EndpointDetailSheet, "Şimdi dene"). Admins and owners add, change,
/// pause / resume and delete checks (EndpointEditorSheet with "Dene");
/// everyone else reads. Failures raise alarms in Alarmlar, whose endpoint
/// rows open the details here.
struct EndpointsPage: View {
    @ObservedObject var app: AppModel
    @State private var checks: [EndpointCheck] = []
    @State private var loaded = false
    @State private var loading = false
    @State private var loadError: String?
    @State private var notice: String?
    @State private var busy = false
    @State private var detailFor: EndpointCheck?
    @State private var editor: EndpointEditorRequest?
    @State private var deleting: EndpointCheck?

    let ticker = Timer.publish(every: ServerAlerts.pollEvery, on: .main, in: .common).autoconnect()

    private var canEdit: Bool { EndpointChecks.canEdit(role: app.me?.role) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(L.t("Uç noktalar")).font(.title2.weight(.semibold))
                Spacer()
                if loading { ProgressView().controlSize(.small) }
                Button { Task { await load() } } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(loading)
                if canEdit {
                    Button { editor = EndpointEditorRequest(existing: nil) } label: { Label(L.t("Ekle"), icon: .add) }
                        .disabled(app.phase != .signedIn || checks.count >= EndpointChecks.maxChecks)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 16)
            if let notice {
                Text(notice).font(.callout).foregroundStyle(.secondary)
                    .padding(.horizontal, 20).padding(.top, 8)
            }
            if app.phase != .signedIn {
                Text(L.t("Uç noktaları görmek için oturum aç.")).foregroundStyle(.secondary).padding(20)
                Spacer()
            } else {
                list
            }
        }
        .navigationTitle(L.t("Uç noktalar"))
        .sheet(item: $detailFor) { check in
            EndpointDetailSheet(app: app, check: check, canEdit: canEdit,
                                changed: { Task { await load() } }) { detailFor = nil }
        }
        .sheet(item: $editor) { request in
            EndpointEditorSheet(app: app, existing: request.existing) { saved in
                editor = nil
                if let saved { notice = L.f("{0} kaydedildi.", saved.shownName) }
                Task { await load() }
            }
        }
        .confirmationDialog(L.f("{0} silinsin mi?", deleting?.shownName ?? ""),
                            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible,
                            presenting: deleting) { check in
            Button(L.t("Sil"), role: .destructive) { delete(check) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { _ in
            Text(L.t("Denetim ve sonuçları silinir; bu geri alınamaz."))
        }
        .task { await load() }
        .onReceive(ticker) { _ in
            if !loading && !busy && detailFor == nil && editor == nil { Task { await load() } }
        }
    }

    private var list: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(L.t("Sunucunun düzenli olarak denediği adresler: web sayfaları (HTTP), bağlantı noktaları (TCP) ve TLS sertifikaları. Erişilemeyen, yavaşlayan ya da sertifikası biten uç nokta Alarmlar'da görünür."))
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if let loadError {
                    Text(loadError).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
                } else if !loaded {
                    HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                } else if checks.isEmpty {
                    Text(canEdit ? L.t("Henüz uç nokta yok. \"Ekle\" ile bir adres ekle.") : L.t("Henüz uç nokta yok."))
                        .foregroundStyle(.secondary)
                } else {
                    let down = checks.filter(\.isDown).count
                    Text(down == 0 ? L.f("{0} uç nokta", checks.count) : L.f("{0} uç nokta erişilemiyor", down))
                        .font(.callout.weight(.semibold))
                }
                if !canEdit && loaded && !checks.isEmpty {
                    Text(L.t("Uç noktaları yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(checks) { check in row(check) }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func row(_ check: EndpointCheck) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Circle().fill(EndpointColors.state(check.state)).frame(width: 10, height: 10)
                .help(EndpointChecks.stateText(check.state))
            Button { detailFor = check } label: {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 8) {
                        Text(check.shownName).fontWeight(.semibold).lineLimit(1)
                        EndpointKindBadge(kind: check.kind)
                        Text(EndpointChecks.stateText(check.state)).font(.caption)
                            .foregroundStyle(EndpointColors.state(check.state))
                        if check.isMuted(now: app.now) { EndpointMutedBadge(until: check.mutedUntil, now: app.now) }
                    }
                    Text(check.target).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle)
                    Text(summary(check)).font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Spacer(minLength: 8)
            if canEdit {
                Button(check.enabled ? L.t("Duraklat") : L.t("Sürdür")) { setEnabled(check, !check.enabled) }
                    .disabled(busy)
                Button(L.t("Düzenle")) { editor = EndpointEditorRequest(existing: check) }
                    .disabled(busy)
                Button { deleting = check } label: { WCIcon(.delete) }
                    .buttonStyle(.borderless)
                    .disabled(busy)
                    .help(L.t("Sil"))
                    .accessibilityLabel(L.t("Sil"))
            }
            Button(L.t("Ayrıntılar")) { detailFor = check }
        }
        .padding(12)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.secondary.opacity(0.2)))
    }

    /// "120 ms · TLS: 42 gün kaldı · 24 sa: %99,5 · her 5 dk · Ağ geçidinden".
    private func summary(_ check: EndpointCheck) -> String {
        var parts: [String] = []
        if let last = check.last {
            parts.append(last.ok ? EndpointChecks.latencyText(last.latencyMs) : EndpointChecks.resultText(last))
        }
        if let tls = EndpointChecks.tlsText(check.tlsExpiresAt, now: app.now) { parts.append(tls) }
        parts.append(L.f("24 sa: {0}", EndpointChecks.uptimeText(check.uptime24h)))
        parts.append(L.f("her {0}", EndpointChecks.intervalText(check.intervalSeconds)))
        parts.append(viaText(check))
        return parts.joined(separator: " · ")
    }

    private func viaText(_ check: EndpointCheck) -> String {
        let name = check.viaDeviceId.flatMap { id in app.devices.first { $0.id.lowercased() == id.lowercased() }?.name }
        return EndpointChecks.viaText(check.viaDeviceId, deviceName: name)
    }

    private func load() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        loading = true
        defer { loading = false }
        do {
            checks = try await gateway.endpointChecks(token: token)
            loadError = nil
            loaded = true
            if let focus = app.endpointFocus {
                app.endpointFocus = nil
                if let check = checks.first(where: { $0.id == focus }) {
                    detailFor = check
                } else {
                    notice = L.t("Uç nokta bulunamadı (silinmiş olabilir).")
                }
            }
        } catch let error as GatewayError {
            loadError = error.status == 404 && error.code.isEmpty ? L.t("Bu sunucu uç nokta denetimini henüz desteklemiyor.") : error.message
            loaded = true
        } catch {
            loadError = error.localizedDescription
            loaded = true
        }
    }

    private func change(_ done: String, _ action: @escaping (GatewayClient, String) async throws -> Void) {
        guard let token = app.token, !busy else { return }
        let gateway = app.gateway
        busy = true
        Task {
            do {
                try await action(gateway, token)
                notice = done
            } catch let error as GatewayError {
                notice = EndpointChecks.errorText(code: error.code, field: error.field, fallback: error.message)
            } catch {
                notice = error.localizedDescription
            }
            await load()
            busy = false
        }
    }

    private func setEnabled(_ check: EndpointCheck, _ enabled: Bool) {
        change(enabled ? L.f("{0} sürdürüldü.", check.shownName) : L.f("{0} duraklatıldı.", check.shownName)) {
            _ = try await $0.updateEndpointCheck(token: $1, id: check.id, body: EndpointChecks.enabledBody(enabled))
        }
    }

    private func delete(_ check: EndpointCheck) {
        change(L.f("{0} silindi.", check.shownName)) { try await $0.deleteEndpointCheck(token: $1, id: check.id) }
    }
}

struct EndpointEditorRequest: Identifiable {
    let id = UUID()
    let existing: EndpointCheck?
}

enum EndpointColors {
    static func state(_ state: String) -> Color {
        switch state {
        case "up": return LiveColors.success
        case "down": return LiveColors.danger
        case "paused": return LiveColors.warning
        default: return Color.secondary
        }
    }
}

/// "Sessizde": the check's alerts open but send no push or e-mail until the mute ends.
struct EndpointMutedBadge: View {
    let until: Date?
    let now: Date
    var body: some View {
        Text(L.t("Sessizde"))
            .font(.caption2.weight(.semibold))
            .foregroundStyle(LiveColors.warning)
            .padding(.horizontal, 5).padding(.vertical, 1)
            .overlay(RoundedRectangle(cornerRadius: 4).stroke(LiveColors.warning.opacity(0.7)))
            .help(until.map { ServerAlerts.mutedUntilText($0, now: now) } ?? "")
    }
}

struct EndpointKindBadge: View {
    let kind: String
    var body: some View {
        Text(verbatim: EndpointChecks.kindText(kind))
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 5).padding(.vertical, 1)
            .background(Color.accentColor.opacity(0.18), in: RoundedRectangle(cornerRadius: 4))
    }
}

/// A row's details: the check, the last result and certificate, the results of the last day,
/// and "Şimdi dene" for admins.
struct EndpointDetailSheet: View {
    @ObservedObject var app: AppModel
    let check: EndpointCheck
    let canEdit: Bool
    let changed: () -> Void
    let close: () -> Void
    @State private var results: [EndpointResult] = []
    @State private var loading = false
    @State private var loadError: String?
    @State private var running = false
    @State private var ran: EndpointResult?
    @State private var runError: String?
    /// After "Sessize al" / "Sessizliği kaldır" here (nil: as the list said).
    @State private var mute: EndpointMute?
    @State private var muting = false
    @State private var customMute = false
    @State private var customHours = 2

    private var mutedUntil: Date? {
        let until: Date? = mute != nil ? mute?.until : check.mutedUntil
        guard let until, until > app.now else { return nil }
        return until
    }
    private var muteId: String? { mute != nil ? mute?.id : check.muteId }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(EndpointColors.state(check.state)).frame(width: 10, height: 10)
                Text(check.shownName).font(.title2.weight(.semibold)).lineLimit(1)
                EndpointKindBadge(kind: check.kind)
                Spacer(minLength: 8)
                if loading || running { ProgressView().controlSize(.small) }
                Button { Task { await load() } } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(loading)
                if canEdit {
                    Button(L.t("Şimdi dene")) { Task { await run() } }
                        .disabled(running)
                        .help(L.t("Denetimi hemen çalıştırır ve sonucu kaydeder."))
                }
            }
            Text(check.target).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
            Text([EndpointChecks.stateText(check.state), L.f("24 sa: {0}", EndpointChecks.uptimeText(check.uptime24h)),
                  L.f("her {0}", EndpointChecks.intervalText(check.intervalSeconds)), viaText].joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
            if let alert = check.openAlert {
                Text(ServerAlerts.severityText(alert.severity) + " · " + ServerAlerts.ruleName(alert.rule))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(alert.severity == ServerAlerts.critical ? LiveColors.danger : LiveColors.warning)
            }
            muteRow
            if let ran {
                Text(L.f("Şimdi denendi: {0}", EndpointChecks.resultText(ran)))
                    .font(.callout).foregroundStyle(ran.ok ? LiveColors.success : LiveColors.danger)
            }
            if let runError { Text(runError).font(.callout).foregroundStyle(.red) }
            if let loadError { Text(loadError).font(.callout).foregroundStyle(.red) }
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    tlsSection
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L.t("Son sonuçlar (24 saat)")).font(.headline)
                        if results.isEmpty {
                            Text(loading ? L.t("Yükleniyor…") : L.t("Bu aralıkta sonuç yok.")).font(.callout).foregroundStyle(.secondary)
                        } else {
                            Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 3) {
                                GridRow {
                                    Text(L.t("Saat"))
                                    Text(L.t("Durum"))
                                    Text(L.t("Gecikme"))
                                    Text(verbatim: "HTTP")
                                    Text(L.t("Hata"))
                                }
                                .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                ForEach(results) { r in
                                    GridRow {
                                        Text(ServerAlertContexts.timeText(r.at, now: app.now))
                                        Text(r.ok ? L.t("Başarılı") : L.t("Başarısız"))
                                            .foregroundStyle(r.ok ? LiveColors.success : LiveColors.danger)
                                        Text(EndpointChecks.latencyText(r.latencyMs))
                                        Text(verbatim: r.status.map { String($0) } ?? "–")
                                        Text(r.error.map(EndpointChecks.resultErrorText) ?? "")
                                            .foregroundStyle(.secondary).textSelection(.enabled)
                                    }
                                    .font(.callout.monospacedDigit())
                                }
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Spacer()
                Button(L.t("Kapat")) { close() }.keyboardShortcut(.cancelAction)
            }
        }
        .padding(14)
        .frame(minWidth: 680, idealWidth: 780, minHeight: 480, idealHeight: 620)
        .task { await load() }
    }

    /// "Sessize al" (1 / 8 / 24 saat, Özel) or "Sessizliği kaldır"; admins only.
    @ViewBuilder
    private var muteRow: some View {
        if let until = mutedUntil {
            HStack(spacing: 8) {
                Text(L.f("{0} tarihine kadar sessizde: telefon bildirimi ve e-posta gitmez.", ServerAlertContexts.timeText(until, now: app.now)))
                    .font(.callout).foregroundStyle(LiveColors.warning).fixedSize(horizontal: false, vertical: true)
                if canEdit, let id = muteId {
                    Button(L.t("Sessizliği kaldır")) { Task { await unmute(id) } }.disabled(muting)
                }
            }
        } else if canEdit {
            HStack(spacing: 8) {
                Menu(L.t("Sessize al")) {
                    ForEach(ServerAlerts.muteChoices, id: \.self) { minutes in
                        Button(ServerAlerts.muteChoiceText(minutes)) { Task { await muteFor(minutes) } }
                    }
                    Button(L.t("Özel")) { customMute = true }
                }
                .fixedSize()
                .disabled(muting)
                .help(L.t("Kontrol çalışmaya devam eder ve alarmları yine açılır; ama süre bitene kadar telefon bildirimi ve e-posta gönderilmez."))
                if customMute {
                    Stepper(value: $customHours, in: 1...(ServerAlerts.maxMuteMinutes / 60)) { Text(L.f("{0} saat", customHours)) }
                        .fixedSize()
                    Button(L.t("Sessize al")) { Task { await muteFor(customHours * 60) } }.disabled(muting)
                }
            }
        }
    }

    private func muteFor(_ minutes: Int) async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        muting = true
        defer { muting = false }
        do {
            mute = try await gateway.muteEndpointCheck(token: token, id: check.id, minutes: minutes)
            customMute = false
            runError = nil
            changed()
        } catch let error as GatewayError {
            runError = EndpointChecks.errorText(code: error.code, field: error.field, fallback: error.message)
        } catch {
            runError = error.localizedDescription
        }
    }

    private func unmute(_ id: String) async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        muting = true
        defer { muting = false }
        do {
            try await gateway.removeServerAlertMute(token: token, id: id)
            mute = EndpointMute()
            runError = nil
            changed()
        } catch let error as GatewayError {
            runError = EndpointChecks.errorText(code: error.code, field: error.field, fallback: error.message)
        } catch {
            runError = error.localizedDescription
        }
    }

    private var viaText: String {
        let name = check.viaDeviceId.flatMap { id in app.devices.first { $0.id.lowercased() == id.lowercased() }?.name }
        return EndpointChecks.viaText(check.viaDeviceId, deviceName: name)
    }

    /// The certificate of the newest result that has one.
    private var tlsResult: EndpointResult? {
        if let ran, ran.tlsExpiresAt != nil { return ran }
        return results.first { $0.tlsExpiresAt != nil } ?? (check.last?.tlsExpiresAt != nil ? check.last : nil)
    }

    @ViewBuilder
    private var tlsSection: some View {
        if let r = tlsResult {
            VStack(alignment: .leading, spacing: 4) {
                Text(L.t("TLS sertifikası")).font(.headline)
                if let text = EndpointChecks.tlsText(r.tlsExpiresAt, now: app.now) {
                    Text(text + " · " + L.f("bitiş: {0}", ServerAlertContexts.timeText(r.tlsExpiresAt, now: app.now)))
                        .font(.callout)
                }
                if let subject = r.tlsSubject {
                    Text(L.f("Konu: {0}", subject)).font(.callout).textSelection(.enabled)
                }
                if let issuer = r.tlsIssuer {
                    Text(L.f("Veren: {0}", issuer)).font(.callout).textSelection(.enabled)
                }
            }
        }
    }

    private func load() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        loading = true
        defer { loading = false }
        do {
            results = try await gateway.endpointResults(token: token, id: check.id)
            loadError = nil
        } catch let error as GatewayError {
            loadError = EndpointChecks.errorText(code: error.code, field: error.field, fallback: error.message)
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func run() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        running = true
        defer { running = false }
        do {
            ran = try await gateway.runEndpointCheck(token: token, id: check.id)
            runError = nil
            changed()
            await load()
        } catch let error as GatewayError {
            runError = EndpointChecks.errorText(code: error.code, field: error.field, fallback: error.message)
        } catch {
            runError = error.localizedDescription
        }
    }
}

/// "Ekle" / "Düzenle": the check's fields, "Dene" (the unsaved check once) and "Kaydet".
struct EndpointEditorSheet: View {
    @ObservedObject var app: AppModel
    let existing: EndpointCheck?
    let done: (EndpointCheck?) -> Void
    @State private var draft: EndpointDraft
    @State private var expectChoice: String
    @State private var expectCode: String
    @State private var saving = false
    @State private var testing = false
    @State private var tested: EndpointResult?
    @State private var error: String?

    init(app: AppModel, existing: EndpointCheck?, done: @escaping (EndpointCheck?) -> Void) {
        _app = ObservedObject(wrappedValue: app)
        self.existing = existing
        self.done = done
        let draft = existing.map { EndpointDraft(check: $0) } ?? EndpointDraft()
        _draft = State(initialValue: draft)
        let fixed = ["2xx", "2xx-3xx"].contains(draft.expectStatus)
        _expectChoice = State(initialValue: fixed ? draft.expectStatus : "code")
        _expectCode = State(initialValue: fixed ? "200" : draft.expectStatus)
    }

    /// The online agent devices (and the one the check already uses, even when offline).
    private var devices: [Device] {
        app.devices.filter { d in
            d.revokedAt == nil && (d.online || d.id.lowercased() == draft.viaDeviceId?.lowercased())
        }
    }

    private var current: EndpointDraft {
        var d = draft
        d.expectStatus = expectChoice == "code" ? expectCode : expectChoice
        return d
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(existing == nil ? L.t("Uç nokta ekle") : L.t("Uç noktayı düzenle")).font(.title2.weight(.semibold))
            Form {
                TextField(L.t("Ad"), text: $draft.name)
                Picker(L.t("Tür"), selection: $draft.kind) {
                    ForEach(EndpointChecks.kinds, id: \.self) { k in Text(verbatim: EndpointChecks.kindText(k)).tag(k) }
                }
                .pickerStyle(.segmented)
                TextField(L.t("Hedef"), text: $draft.target, prompt: Text(verbatim: EndpointChecks.targetHint(draft.kind)))
                Text(targetHelp).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Picker(L.t("Nereden"), selection: $draft.viaDeviceId) {
                    Text(L.t("Ağ geçidinden")).tag(String?.none)
                    ForEach(devices) { d in
                        Text(d.online ? d.name : L.f("{0} (çevrimdışı)", d.name)).tag(String?.some(d.id))
                    }
                }
                Text(draft.viaDeviceId == nil
                     ? L.t("Ağ geçidi yalnız herkese açık adreslere ulaşır. İç ağdaki bir adres için o ağdaki çevrimiçi bir cihazı seç.")
                     : L.t("Denetim bu cihazın ajanında çalışır; iç ağdaki adreslere de ulaşır."))
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Picker(L.t("Sıklık"), selection: $draft.intervalSeconds) {
                    ForEach(EndpointChecks.intervals, id: \.self) { s in Text(EndpointChecks.intervalText(s)).tag(s) }
                }
                Stepper(value: $draft.timeoutMs, in: EndpointChecks.timeoutRange, step: 1000) {
                    Text(L.t("Zaman aşımı (ms)") + ": " + String(draft.timeoutMs))
                }
                if draft.kind == "http" {
                    Section {
                        Picker(L.t("Yöntem"), selection: $draft.method) {
                            Text(verbatim: "GET").tag("GET")
                            Text(verbatim: "HEAD").tag("HEAD")
                        }
                        .pickerStyle(.segmented)
                        Picker(L.t("Beklenen durum"), selection: $expectChoice) {
                            Text(verbatim: "2xx").tag("2xx")
                            Text(verbatim: "2xx-3xx").tag("2xx-3xx")
                            Text(L.t("Belirli kod")).tag("code")
                        }
                        if expectChoice == "code" {
                            TextField(L.t("HTTP kodu"), text: $expectCode)
                        }
                        TextField(L.t("İçermesi gereken metin"), text: $draft.contains, prompt: Text(L.t("isteğe bağlı")))
                        Toggle(L.t("Yönlendirmeleri izle"), isOn: $draft.followRedirects)
                    } header: {
                        Text(verbatim: "HTTP")
                    }
                }
                if draft.kind == "tls" || (draft.kind == "http" && draft.target.lowercased().hasPrefix("https:")) {
                    Stepper(value: $draft.tlsWarnDays, in: EndpointChecks.tlsWarnRange) {
                        Text(L.t("TLS uyarısı (gün önce)") + ": " + String(draft.tlsWarnDays))
                    }
                }
                Toggle(L.t("Açık"), isOn: $draft.enabled)
            }
            .formStyle(.grouped)
            if let tested {
                Text(L.f("Deneme: {0}", EndpointChecks.resultText(tested))
                     + (EndpointChecks.tlsText(tested.tlsExpiresAt, now: app.now).map { " · " + $0 } ?? ""))
                    .font(.callout).foregroundStyle(tested.ok ? LiveColors.success : LiveColors.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let error { Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
            HStack {
                Button(L.t("Dene")) { Task { await test() } }
                    .disabled(testing || saving)
                    .help(L.t("Kaydetmeden bir kez dener; sonuç saklanmaz."))
                if testing { ProgressView().controlSize(.small) }
                Spacer()
                Button(L.t("Vazgeç")) { done(nil) }.keyboardShortcut(.cancelAction)
                Button(L.t("Kaydet")) { Task { await save() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(saving || testing)
            }
        }
        .padding(14)
        .frame(minWidth: 560, idealWidth: 620, minHeight: 560, idealHeight: 680)
    }

    private var targetHelp: String {
        switch draft.kind {
        case "tcp": return L.t("Ana makine ve bağlantı noktası: db.example.com:5432")
        case "tls": return L.t("Ana makine, isteğe bağlı bağlantı noktasıyla (varsayılan 443).")
        default: return L.t("Tam adres: http:// ya da https:// ile başlar.")
        }
    }

    /// The fields as the server takes them, or nil after showing which field is wrong.
    private func checked() -> EndpointDraft? {
        let d = current
        if let field = d.invalidField {
            error = L.f("Geçersiz alan: {0}", EndpointChecks.fieldText(field))
            return nil
        }
        return d
    }

    private func show(_ e: Error) {
        if let g = e as? GatewayError {
            error = EndpointChecks.errorText(code: g.code, field: g.field, fallback: g.message)
        } else {
            error = e.localizedDescription
        }
    }

    private func test() async {
        guard let token = app.token, let d = checked() else { return }
        let gateway = app.gateway
        testing = true
        defer { testing = false }
        do {
            tested = try await gateway.testEndpointCheck(token: token, body: d.body)
            error = tested == nil ? L.t("Sunucudan beklenmeyen yanıt.") : nil
        } catch {
            tested = nil
            show(error)
        }
    }

    private func save() async {
        guard let token = app.token, let d = checked() else { return }
        let gateway = app.gateway
        saving = true
        defer { saving = false }
        do {
            let saved: EndpointCheck?
            if let existing {
                saved = try await gateway.updateEndpointCheck(token: token, id: existing.id, body: d.body)
            } else {
                saved = try await gateway.createEndpointCheck(token: token, body: d.body)
            }
            error = nil
            done(saved ?? existing ?? EndpointCheck(id: "", name: d.name))
        } catch {
            show(error)
        }
    }
}
