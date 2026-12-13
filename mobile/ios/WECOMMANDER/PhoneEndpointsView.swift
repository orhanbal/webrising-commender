import SwiftUI
import CenterCore

/// Uç noktalar (P5b): the HTTP / TCP / TLS checks the server runs on a schedule, from the gateway or through
/// one online agent. The list shows each check's state, last latency, TLS days left and 24 h uptime (down
/// first, then by name); a tap opens its recent results and certificate. Admins and owners add, change,
/// pause / resume, delete ("Sil" asks first), run now ("Şimdi dene") and try an unsaved check in the editor
/// ("Dene"); everyone else reads. Parsing and requests are CenterCore's (EndpointChecks.swift), shared with the Mac.
struct PhoneEndpointsView: View {
    @EnvironmentObject var model: AppModel
    @State private var route: EndpointRoute?
    @State private var editor: PhoneEndpointEditorRequest?
    @State private var deleting: EndpointCheck?
    @State private var notice: String?

    var body: some View {
        NavigationStack {
            List {
                Text(L.t("Sunucunun düzenli olarak denediği adresler: web sayfaları (HTTP), bağlantı noktaları (TCP) ve TLS sertifikaları. Erişilemeyen, yavaşlayan ya da sertifikası biten uç nokta Alarmlar'da görünür."))
                    .font(.footnote).foregroundStyle(.secondary)
                if let error = model.endpointsError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                }
                if let notice {
                    Text(notice).font(.footnote).foregroundStyle(.secondary)
                }
                if !model.endpointsLoaded {
                    ProgressView()
                } else if model.endpointChecks.isEmpty {
                    Text(model.canEditEndpoints ? L.t("Henüz uç nokta yok. \"Ekle\" ile bir adres ekle.") : L.t("Henüz uç nokta yok."))
                        .foregroundStyle(.secondary)
                } else if !model.canEditEndpoints {
                    Text(L.t("Uç noktaları yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                ForEach(model.endpointChecks) { check in
                    Button { route = EndpointRoute(id: check.id) } label: { PhoneEndpointRow(check: check) }
                        .buttonStyle(.plain)
                        .endpointCard()
                        .swipeActions(edge: .trailing) {
                            if model.canEditEndpoints {
                                Button(L.t("Sil"), role: .destructive) { deleting = check }
                                Button(check.enabled ? L.t("Duraklat") : L.t("Sürdür")) {
                                    Task { notice = await setEnabled(check, !check.enabled) }
                                }
                                .tint(Brand.warning)
                            }
                        }
                }
            }
            .navigationTitle(L.t("Uç noktalar"))
            .toolbar {
                if model.canEditEndpoints {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button { editor = PhoneEndpointEditorRequest(existing: nil) } label: {
                            Label(L.t("Ekle"), systemImage: "plus")
                        }
                        .disabled(model.endpointChecks.count >= EndpointChecks.maxChecks)
                    }
                }
            }
            .navigationDestination(item: $route) { r in
                PhoneEndpointDetailView(checkId: r.id, edit: { editor = PhoneEndpointEditorRequest(existing: $0) },
                                        delete: { deleting = $0 })
            }
            .sheet(item: $editor) { request in
                PhoneEndpointEditorView(existing: request.existing) { saved in
                    editor = nil
                    if let saved { notice = L.f("{0} kaydedildi.", saved.shownName) }
                }
                .environmentObject(model)
            }
            .confirmationDialog(L.f("{0} silinsin mi?", deleting?.shownName ?? ""),
                                isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                                titleVisibility: .visible,
                                presenting: deleting) { check in
                Button(L.t("Sil"), role: .destructive) {
                    Task {
                        let failure = await model.changeEndpoint { try await $0.deleteEndpointCheck(token: $1, id: check.id) }
                        notice = failure ?? L.f("{0} silindi.", check.shownName)
                        if failure == nil, route?.id == check.id { route = nil }
                    }
                }
                Button(L.t("Vazgeç"), role: .cancel) {}
            } message: { _ in
                Text(L.t("Denetim ve sonuçları silinir; bu geri alınamaz."))
            }
            .brandScreen()
            .refreshable { await model.refreshEndpoints() }
        }
        .task {
            // Every 30 seconds while the tab is on screen (the task ends when it leaves).
            while !Task.isCancelled {
                await model.refreshEndpoints()
                openFocus()
                try? await Task.sleep(nanoseconds: UInt64(ServerAlerts.pollEvery * 1_000_000_000))
            }
        }
        .onChange(of: model.endpointFocus) { _, _ in openFocus() }
    }

    /// An endpoint alert was tapped: its check's details.
    private func openFocus() {
        guard let focus = model.endpointFocus, model.endpointsLoaded else { return }
        model.endpointFocus = nil
        if model.endpointChecks.contains(where: { $0.id == focus }) {
            route = EndpointRoute(id: focus)
        } else {
            notice = L.t("Uç nokta bulunamadı (silinmiş olabilir).")
        }
    }

    private func setEnabled(_ check: EndpointCheck, _ enabled: Bool) async -> String {
        let failure = await model.changeEndpoint {
            _ = try await $0.updateEndpointCheck(token: $1, id: check.id, body: EndpointChecks.enabledBody(enabled))
        }
        return failure ?? (enabled ? L.f("{0} sürdürüldü.", check.shownName) : L.f("{0} duraklatıldı.", check.shownName))
    }
}

struct EndpointRoute: Hashable {
    let id: String
}

struct PhoneEndpointEditorRequest: Identifiable {
    let id = UUID()
    let existing: EndpointCheck?
}

enum PhoneEndpointColors {
    static func state(_ state: String) -> Color {
        switch state {
        case "up": return Brand.success
        case "down": return Brand.danger
        case "paused": return Brand.warning
        default: return .secondary
        }
    }
}

private extension View {
    func endpointCard() -> some View {
        listRowBackground(
            RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                .padding(.vertical, 6)
        )
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
    }
}

struct PhoneEndpointKindBadge: View {
    let kind: String
    var body: some View {
        Text(verbatim: EndpointChecks.kindText(kind)).font(.caption2.weight(.semibold)).foregroundStyle(Brand.accent)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(Capsule().stroke(Brand.accent.opacity(0.6), lineWidth: 1))
    }
}

/// "Sessizde": the check's alerts open but send no push or e-mail until the mute ends.
struct PhoneEndpointMutedBadge: View {
    var body: some View {
        Label(L.t("Sessizde"), systemImage: "bell.slash")
            .labelStyle(.titleAndIcon)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Brand.warning)
    }
}

struct PhoneEndpointRow: View {
    @EnvironmentObject var model: AppModel
    let check: EndpointCheck

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(PhoneEndpointColors.state(check.state)).frame(width: 10, height: 10)
                Text(check.shownName).font(.headline).lineLimit(1)
                PhoneEndpointKindBadge(kind: check.kind)
                if check.isMuted(now: model.now) { PhoneEndpointMutedBadge() }
                Spacer()
                Text(EndpointChecks.stateText(check.state)).font(.caption)
                    .foregroundStyle(PhoneEndpointColors.state(check.state))
            }
            Text(check.target).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            Text(summary).font(.caption).foregroundStyle(.secondary)
        }
        .contentShape(Rectangle())
    }

    private var summary: String {
        var parts: [String] = []
        if let last = check.last {
            parts.append(last.ok ? EndpointChecks.latencyText(last.latencyMs) : EndpointChecks.resultText(last))
        }
        if let tls = EndpointChecks.tlsText(check.tlsExpiresAt, now: model.now) { parts.append(tls) }
        parts.append(L.f("24 sa: {0}", EndpointChecks.uptimeText(check.uptime24h)))
        return parts.joined(separator: " · ")
    }
}

/// A check's details: state, the certificate, the results of the last day, and for admins "Şimdi dene",
/// "Düzenle", "Duraklat / Sürdür" and "Sil".
struct PhoneEndpointDetailView: View {
    @EnvironmentObject var model: AppModel
    let checkId: String
    let edit: (EndpointCheck) -> Void
    let delete: (EndpointCheck) -> Void
    @State private var results: [EndpointResult] = []
    @State private var loading = false
    @State private var loadError: String?
    @State private var running = false
    @State private var ran: EndpointResult?
    @State private var notice: String?
    @State private var customMute = false
    @State private var customHours = ""

    private var check: EndpointCheck? { model.endpointChecks.first { $0.id == checkId } }

    var body: some View {
        List {
            if let check {
                Section { header(check) }
                if model.canEditEndpoints {
                    Section {
                        Button {
                            Task { await run() }
                        } label: {
                            Label(L.t("Şimdi dene"), systemImage: "play.circle")
                        }
                        .disabled(running)
                        Button { edit(check) } label: { Label(L.t("Düzenle"), systemImage: "pencil") }
                        Button {
                            Task { await setEnabled(check, !check.enabled) }
                        } label: {
                            Label(check.enabled ? L.t("Duraklat") : L.t("Sürdür"), systemImage: check.enabled ? "pause.circle" : "play.circle")
                        }
                        muteControl(check)
                        Button(role: .destructive) { delete(check) } label: { Label(L.t("Sil"), systemImage: "trash") }
                    }
                }
                if let ran {
                    Text(L.f("Şimdi denendi: {0}", EndpointChecks.resultText(ran)))
                        .font(.footnote).foregroundStyle(ran.ok ? Brand.success : Brand.danger)
                }
                if let notice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
                if let loadError {
                    Label(loadError, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                }
                if let tls = tlsResult(check) {
                    Section(L.t("TLS sertifikası")) {
                        if let text = EndpointChecks.tlsText(tls.tlsExpiresAt, now: model.now) {
                            Text(text + " · " + L.f("bitiş: {0}", ServerAlertContexts.timeText(tls.tlsExpiresAt, now: model.now)))
                        }
                        if let subject = tls.tlsSubject { Text(L.f("Konu: {0}", subject)).font(.footnote).textSelection(.enabled) }
                        if let issuer = tls.tlsIssuer { Text(L.f("Veren: {0}", issuer)).font(.footnote).textSelection(.enabled) }
                    }
                }
                Section(L.t("Son sonuçlar (24 saat)")) {
                    if results.isEmpty {
                        if loading { ProgressView() } else { Text(L.t("Bu aralıkta sonuç yok.")).foregroundStyle(.secondary) }
                    }
                    ForEach(results) { r in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Image(systemName: r.ok ? "checkmark.circle.fill" : "xmark.octagon.fill")
                                .foregroundStyle(r.ok ? Brand.success : Brand.danger)
                            Text(ServerAlertContexts.timeText(r.at, now: model.now)).font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                            Text(EndpointChecks.resultText(r)).font(.callout)
                        }
                    }
                }
            } else {
                Text(L.t("Uç nokta bulunamadı (silinmiş olabilir).")).foregroundStyle(.secondary)
            }
        }
        .navigationTitle(check?.shownName ?? L.t("Uç noktalar"))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if loading || running {
                    ProgressView()
                } else {
                    Button { Task { await load() } } label: { Label(L.t("Yenile"), systemImage: "arrow.clockwise") }
                }
            }
        }
        .refreshable { await load() }
        .task { await load() }
        .alert(L.t("Sessize al"), isPresented: $customMute) {
            TextField(L.t("Saat (en çok 720)"), text: $customHours).keyboardType(.decimalPad)
            Button(L.t("Tamam")) {
                if let check, let minutes = PhoneAlerts.customMinutes(customHours) {
                    Task { await mute(check, minutes: minutes) }
                }
            }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(L.t("Kontrol çalışmaya devam eder ve alarmları yine açılır; ama süre bitene kadar telefon bildirimi ve e-posta gönderilmez."))
        }
    }

    /// "Sessize al" (1 / 8 / 24 saat, Özel) or "Sessizliği kaldır".
    @ViewBuilder
    private func muteControl(_ check: EndpointCheck) -> some View {
        if check.isMuted(now: model.now), let muteId = check.muteId {
            Button {
                Task { await unmute(check, muteId: muteId) }
            } label: {
                Label(L.t("Sessizliği kaldır"), systemImage: "bell")
            }
        } else {
            Menu {
                ForEach(ServerAlerts.muteChoices, id: \.self) { minutes in
                    Button(ServerAlerts.muteChoiceText(minutes)) { Task { await mute(check, minutes: minutes) } }
                }
                Button(L.t("Özel")) {
                    customHours = ""
                    customMute = true
                }
            } label: {
                Label(L.t("Sessize al"), systemImage: "bell.slash")
            }
        }
    }

    private func mute(_ check: EndpointCheck, minutes: Int) async {
        let failure = await model.changeEndpoint {
            _ = try await $0.muteEndpointCheck(token: $1, id: check.id, minutes: minutes)
        }
        notice = failure ?? L.f("{0} sessize alındı.", check.shownName)
    }

    private func unmute(_ check: EndpointCheck, muteId: String) async {
        let failure = await model.changeEndpoint { try await $0.removeServerAlertMute(token: $1, id: muteId) }
        notice = failure ?? L.f("{0} için sessizlik kaldırıldı.", check.shownName)
    }

    private func header(_ check: EndpointCheck) -> some View {
        let deviceName = check.viaDeviceId.flatMap { id in model.devices.first { $0.id.lowercased() == id.lowercased() }?.name }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(PhoneEndpointColors.state(check.state)).frame(width: 10, height: 10)
                Text(EndpointChecks.stateText(check.state)).font(.headline)
                PhoneEndpointKindBadge(kind: check.kind)
            }
            Text(check.target).font(.callout.monospaced()).textSelection(.enabled)
            Text([L.f("24 sa: {0}", EndpointChecks.uptimeText(check.uptime24h)),
                  L.f("her {0}", EndpointChecks.intervalText(check.intervalSeconds)),
                  EndpointChecks.viaText(check.viaDeviceId, deviceName: deviceName)].joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
            if let alert = check.openAlert {
                Text(PhoneAlerts.severityText(alert.severity) + " · " + PhoneAlerts.ruleName(alert.rule))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(alert.severity == "critical" ? Brand.danger : Brand.warning)
            }
            if let until = check.mutedUntil, until > model.now {
                Text(L.f("{0} tarihine kadar sessizde: telefon bildirimi ve e-posta gitmez.", ServerAlertContexts.timeText(until, now: model.now)))
                    .font(.caption).foregroundStyle(Brand.warning)
            }
        }
    }

    private func tlsResult(_ check: EndpointCheck) -> EndpointResult? {
        if let ran, ran.tlsExpiresAt != nil { return ran }
        return results.first { $0.tlsExpiresAt != nil } ?? (check.last?.tlsExpiresAt != nil ? check.last : nil)
    }

    private func load() async {
        guard let token = model.token else { return }
        loading = true
        defer { loading = false }
        do {
            results = try await model.gateway.endpointResults(token: token, id: checkId)
            loadError = nil
        } catch {
            loadError = model.endpointErrorText(error)
        }
    }

    private func run() async {
        guard let token = model.token else { return }
        running = true
        defer { running = false }
        do {
            ran = try await model.gateway.runEndpointCheck(token: token, id: checkId)
            notice = nil
            await model.refreshEndpoints()
            await load()
        } catch {
            notice = model.endpointErrorText(error)
        }
    }

    private func setEnabled(_ check: EndpointCheck, _ enabled: Bool) async {
        let failure = await model.changeEndpoint {
            _ = try await $0.updateEndpointCheck(token: $1, id: check.id, body: EndpointChecks.enabledBody(enabled))
        }
        notice = failure ?? (enabled ? L.f("{0} sürdürüldü.", check.shownName) : L.f("{0} duraklatıldı.", check.shownName))
    }
}

/// "Ekle" / "Düzenle": name, kind, target, where it runs from (the gateway or an online agent device),
/// interval, timeout, HTTP options and TLS warning days; "Dene" tries the unsaved check once.
struct PhoneEndpointEditorView: View {
    @EnvironmentObject var model: AppModel
    let existing: EndpointCheck?
    let done: (EndpointCheck?) -> Void
    @State private var draft: EndpointDraft
    @State private var expectChoice: String
    @State private var expectCode: String
    @State private var saving = false
    @State private var testing = false
    @State private var tested: EndpointResult?
    @State private var error: String?

    init(existing: EndpointCheck?, done: @escaping (EndpointCheck?) -> Void) {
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
        model.devices.filter { d in
            d.revokedAt == nil && (d.online || d.id.lowercased() == draft.viaDeviceId?.lowercased())
        }
    }

    private var current: EndpointDraft {
        var d = draft
        d.expectStatus = expectChoice == "code" ? expectCode : expectChoice
        return d
    }

    private var targetHelp: String {
        switch draft.kind {
        case "tcp": return L.t("Ana makine ve bağlantı noktası: db.example.com:5432")
        case "tls": return L.t("Ana makine, isteğe bağlı bağlantı noktasıyla (varsayılan 443).")
        default: return L.t("Tam adres: http:// ya da https:// ile başlar.")
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(L.t("Ad"), text: $draft.name)
                    Picker(L.t("Tür"), selection: $draft.kind) {
                        ForEach(EndpointChecks.kinds, id: \.self) { k in Text(verbatim: EndpointChecks.kindText(k)).tag(k) }
                    }
                    .pickerStyle(.segmented)
                    TextField(L.t("Hedef"), text: $draft.target, prompt: Text(verbatim: EndpointChecks.targetHint(draft.kind)))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } footer: {
                    Text(targetHelp)
                }
                Section {
                    Picker(L.t("Nereden"), selection: $draft.viaDeviceId) {
                        Text(L.t("Ağ geçidinden")).tag(String?.none)
                        ForEach(devices) { d in
                            Text(d.online ? d.name : L.f("{0} (çevrimdışı)", d.name)).tag(String?.some(d.id))
                        }
                    }
                    Picker(L.t("Sıklık"), selection: $draft.intervalSeconds) {
                        ForEach(EndpointChecks.intervals, id: \.self) { s in Text(EndpointChecks.intervalText(s)).tag(s) }
                    }
                    Stepper(value: $draft.timeoutMs, in: EndpointChecks.timeoutRange, step: 1000) {
                        Text(L.t("Zaman aşımı (ms)") + ": " + String(draft.timeoutMs))
                    }
                } footer: {
                    Text(draft.viaDeviceId == nil
                         ? L.t("Ağ geçidi yalnız herkese açık adreslere ulaşır. İç ağdaki bir adres için o ağdaki çevrimiçi bir cihazı seç.")
                         : L.t("Denetim bu cihazın ajanında çalışır; iç ağdaki adreslere de ulaşır."))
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
                            TextField(L.t("HTTP kodu"), text: $expectCode).keyboardType(.numberPad)
                        }
                        TextField(L.t("İçermesi gereken metin"), text: $draft.contains, prompt: Text(L.t("isteğe bağlı")))
                        Toggle(L.t("Yönlendirmeleri izle"), isOn: $draft.followRedirects)
                    } header: {
                        Text(verbatim: "HTTP")
                    }
                }
                Section {
                    if draft.kind == "tls" || (draft.kind == "http" && draft.target.lowercased().hasPrefix("https:")) {
                        Stepper(value: $draft.tlsWarnDays, in: EndpointChecks.tlsWarnRange) {
                            Text(L.t("TLS uyarısı (gün önce)") + ": " + String(draft.tlsWarnDays))
                        }
                    }
                    Toggle(L.t("Açık"), isOn: $draft.enabled)
                }
                Section {
                    Button {
                        Task { await test() }
                    } label: {
                        HStack {
                            Text(L.t("Dene"))
                            if testing { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(testing || saving)
                    if let tested {
                        Text(L.f("Deneme: {0}", EndpointChecks.resultText(tested))
                             + (EndpointChecks.tlsText(tested.tlsExpiresAt, now: model.now).map { " · " + $0 } ?? ""))
                            .font(.footnote).foregroundStyle(tested.ok ? Brand.success : Brand.danger)
                    }
                    if let error { Text(error).font(.footnote).foregroundStyle(Brand.danger) }
                } footer: {
                    Text(L.t("Kaydetmeden bir kez dener; sonuç saklanmaz."))
                }
            }
            .brandScreen()
            .disabled(saving)
            .navigationTitle(existing == nil ? L.t("Uç nokta ekle") : L.t("Uç noktayı düzenle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L.t("Vazgeç")) { done(nil) } }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button(L.t("Kaydet")) { Task { await save() } }.disabled(testing) }
                }
            }
        }
    }

    private func checked() -> EndpointDraft? {
        let d = current
        if let field = d.invalidField {
            error = L.f("Geçersiz alan: {0}", EndpointChecks.fieldText(field))
            return nil
        }
        return d
    }

    private func test() async {
        guard let token = model.token, let d = checked() else { return }
        testing = true
        defer { testing = false }
        do {
            tested = try await model.gateway.testEndpointCheck(token: token, body: d.body)
            error = tested == nil ? L.t("Sunucudan beklenmeyen yanıt.") : nil
        } catch let failure {
            tested = nil
            error = model.endpointErrorText(failure)
        }
    }

    private func save() async {
        guard let token = model.token, let d = checked() else { return }
        saving = true
        defer { saving = false }
        do {
            let saved: EndpointCheck?
            if let existing {
                saved = try await model.gateway.updateEndpointCheck(token: token, id: existing.id, body: d.body)
            } else {
                saved = try await model.gateway.createEndpointCheck(token: token, body: d.body)
            }
            error = nil
            await model.refreshEndpoints()
            done(saved ?? existing ?? EndpointCheck(id: "", name: d.name))
        } catch let failure {
            error = model.endpointErrorText(failure)
        }
    }
}
