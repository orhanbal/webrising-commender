import AppKit
import CenterCore
import SwiftUI

// Onaylar in the main window (it used to be a tab of the menu bar panel).
// Uzman: the request as it is (device, risk, tool, reason, command, expiry,
// requester) with Reddet / Onayla, and the autonomous mode beside it. Basit:
// the same request in plain language (PlainLanguage.swift) with Hayır /
// Evet, yap. Both decide through AppModel.decide, the same call as the
// notification's Onayla / Reddet; approving always asks once more.

/// The buttons of one request and their confirmation.
struct DecisionBar: View {
    enum Style { case expert, plain, compact }

    @ObservedObject var app: AppModel
    let item: ApprovalRequest
    let style: Style
    @State private var confirming: Bool?
    @State private var working = false
    @State private var failure: String?

    var body: some View {
        let expired = item.expiresAt <= app.now
        VStack(alignment: .leading, spacing: 6) {
            if let failure {
                Text(failure).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            }
            if let approve = confirming {
                Text(question(approve)).font(.caption).fixedSize(horizontal: false, vertical: true)
                HStack {
                    Button(approve ? (style == .expert ? L.t("Evet, onayla") : L.t("Evet, izin ver")) : L.t("Evet, reddet")) { decide(approve) }
                        .buttonStyle(.borderedProminent).tint(approve ? .accentColor : .red)
                    Button(L.t("Vazgeç")) { confirming = nil }
                    if working { ProgressView().controlSize(.small) }
                }
                .disabled(working)
            } else if style == .expert {
                HStack {
                    Button(L.t("Onayla")) { confirming = true }.buttonStyle(.borderedProminent)
                    Button(L.t("Reddet")) { confirming = false }
                }
                .disabled(expired || working)
            } else {
                HStack(spacing: 8) {
                    // "Hayır" changes nothing, so it needs no second question.
                    Button { decide(false) } label: { Text(L.t("Hayır")).frame(maxWidth: .infinity) }
                    Button { confirming = true } label: {
                        Label(L.t("Evet, yap"), icon: .check).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    if working { ProgressView().controlSize(.small) }
                }
                .controlSize(style == .compact ? .regular : .large)
                .disabled(expired || working)
            }
        }
    }

    private func question(_ approve: Bool) -> String {
        if !approve { return L.t("Bu isteği reddetmek istiyor musun?") }
        return style == .expert ? L.t("Bu işlemi bir kez çalıştırmasına izin veriyor musun?")
            : L.t("Yapay zekâ bunu bir kez yapacak. İzin veriyor musun?")
    }

    private func decide(_ approve: Bool) {
        working = true
        failure = nil
        Task {
            do {
                try await app.decide(id: item.id, approve: approve)
            } catch {
                failure = error.localizedDescription
            }
            working = false
            confirming = nil
        }
    }
}

/// "Yapay zekâ izin istiyor · web-01 · 2 dk önce".
@MainActor private func whoLine(_ app: AppModel, _ item: ApprovalRequest) -> String {
    L.f("Yapay zekâ izin istiyor · {0} · {1}", app.placeName(item), FleetText.ago(min(item.createdAt, app.now), now: app.now))
}

/// Basit: one request in plain language.
struct PlainApprovalCard: View {
    @ObservedObject var app: AppModel
    let item: ApprovalRequest
    /// The menu bar's short form: no technical details, no note.
    var compact = false

    var body: some View {
        let e = PlainApprovals.explain(item)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                WCIcon(.ai, size: 13).accessibilityHidden(true)
                Text(whoLine(app, item)).lineLimit(1).truncationMode(.middle)
            }
            .font(.caption).foregroundStyle(.secondary)
            Text(e.title).font(compact ? .headline : .title3.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            if !compact {
                question(L.t("Neden?"), e.reason ?? PlainApprovals.noReason)
            }
            question(L.t("Ne olacak?"), e.what)
            if let caution = e.caution {
                HStack(alignment: .top, spacing: 6) {
                    WCIcon(.warning, size: 14).accessibilityHidden(true)
                    Text(caution).fixedSize(horizontal: false, vertical: true)
                }
                .font(.callout)
                .foregroundStyle(.orange)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
                .accessibilityElement(children: .combine)
                .accessibilityLabel(L.t("Dikkat") + ": " + caution)
            }
            if !compact {
                DisclosureGroup(L.t("Teknik ayrıntılar")) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(e.tool) · \(Texts.kindLabel(e.tool))").font(.caption.monospaced())
                        if !e.detail.isEmpty {
                            Text(e.detail)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(6)
                                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                        }
                        Text(L.f("Kalan süre: {0}", Texts.remaining(item.expiresAt, now: app.now))).font(.caption)
                        if let who = item.requestedBy, !who.isEmpty {
                            Text(L.f("İsteyen: {0}", who)).font(.caption).textSelection(.enabled)
                        }
                    }
                    .foregroundStyle(.secondary)
                    .padding(.top, 4)
                }
                .font(.callout)
            }
            DecisionBar(app: app, item: item, style: compact ? .compact : .plain)
            if !compact {
                Text(L.t("Emin değilsen “Hayır” de; hiçbir şey değişmez."))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(compact ? 12 : 16)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.08)))
    }

    private func question(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.callout.weight(.semibold))
            Text(text).font(.callout).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Uzman: the request as the gateway sent it.
struct ExpertApprovalCard: View {
    @ObservedObject var app: AppModel
    let item: ApprovalRequest

    var body: some View {
        let e = PlainApprovals.explain(item)
        let expired = item.expiresAt <= app.now
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                chip(app.placeName(item), icon: item.deviceId.isEmpty ? .server : .monitor, tint: .secondary)
                chip(e.risk.text, icon: nil, tint: e.risk == .high ? .red : .orange)
                Spacer(minLength: 8)
                Text(FleetText.ago(min(item.createdAt, app.now), now: app.now) + " · " + Texts.remaining(item.expiresAt, now: app.now))
                    .font(.caption.monospacedDigit()).foregroundStyle(expired ? .red : .secondary)
            }
            Text("\(e.tool) · \(Texts.kindLabel(e.tool))").font(.callout.monospaced()).foregroundStyle(.secondary)
            if let reason = e.reason {
                Text(reason).font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if !item.summary.isEmpty {
                Text(item.summary)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(8)
                    .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
            }
            if e.runsAsRoot {
                Text(L.t("root olarak çalışır")).font(.caption.weight(.semibold)).foregroundStyle(.red)
            }
            ProgressView(value: Texts.remainingFraction(created: item.createdAt, expires: item.expiresAt, now: app.now))
                .progressViewStyle(.linear).tint(expired ? .red : .accentColor)
            HStack(alignment: .bottom) {
                if let who = item.requestedBy, !who.isEmpty {
                    Text(L.f("İsteyen: {0}", who)).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                DecisionBar(app: app, item: item, style: .expert)
            }
        }
        .padding(12)
        .background(.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.08)))
    }

    private func chip(_ text: String, icon: WCIconName?, tint: Color) -> some View {
        HStack(spacing: 4) {
            if let icon { WCIcon(icon, size: 12).accessibilityHidden(true) }
            Text(text).lineLimit(1)
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(tint)
        .padding(.horizontal, 7).padding(.vertical, 2)
        .background(tint.opacity(0.12), in: Capsule())
    }
}

/// Home and the menu bar: one waiting request in a line and two buttons.
struct PendingMiniCard: View {
    @ObservedObject var app: AppModel
    let item: ApprovalRequest
    let details: () -> Void
    @State private var confirming = false
    @State private var working = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                WCIcon(.ai, size: 13).accessibilityHidden(true)
                Text(L.f("Yapay zekâ · {0} · {1}", app.placeName(item), FleetText.ago(min(item.createdAt, app.now), now: app.now)))
                    .lineLimit(1).truncationMode(.middle)
            }
            .font(.caption).foregroundStyle(.secondary)
            Text(PlainApprovals.explain(item).title).font(.callout.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
            if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
            if confirming {
                Text(L.t("Yapay zekâ bunu bir kez yapacak. İzin veriyor musun?")).font(.caption)
                HStack {
                    Button(L.t("Evet, izin ver")) { approve() }.buttonStyle(.borderedProminent)
                    Button(L.t("Vazgeç")) { confirming = false }
                }
                .disabled(working)
            } else {
                HStack(spacing: 8) {
                    Button { details() } label: { Text(L.t("Ayrıntılar")).frame(maxWidth: .infinity) }
                    Button { confirming = true } label: { Label(L.t("Evet, yap"), icon: .check).frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(item.expiresAt <= app.now)
                }
            }
        }
        .padding(12)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.primary.opacity(0.08)))
    }

    private func approve() {
        working = true
        failure = nil
        Task {
            do { try await app.decide(id: item.id, approve: true) } catch { failure = error.localizedDescription }
            working = false
            confirming = false
        }
    }
}

/// Öneriler: the AI's remediation proposals (RemediationsWindow.swift), with the count of those
/// waiting for a decision. Nothing in a proposal runs until it is approved there.
struct RemediationsEntry: View {
    @ObservedObject var model: AppModel

    var body: some View {
        let pending = model.remediationPending
        HStack(spacing: 8) {
            WCIcon(.ai, size: 15).foregroundStyle(pending > 0 ? Color.accentColor : Color.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(pending > 0 ? L.f("Öneriler ({0})", pending) : L.t("Öneriler")).font(.callout.weight(.semibold))
                Text(pending > 0 ? L.f("{0} düzeltme önerisi onayını bekliyor.", pending)
                                 : L.t("Yapay zekânın önerdiği düzeltmeler; sen onaylamadan çalışmaz."))
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button(L.t("Aç")) { RemediationsWindows.show(app: model) }.controlSize(.small)
        }
        .padding(10)
        .background((pending > 0 ? Color.accentColor : Color.primary).opacity(pending > 0 ? 0.10 : 0.04),
                    in: RoundedRectangle(cornerRadius: 8))
    }
}

/// İşlemler: the approved operations and their delivery (OperationsWindow.swift). Orange with a
/// count when an operation of the last 24 hours ended UNKNOWN or INTERRUPTED.
struct OperationsEntry: View {
    @ObservedObject var model: AppModel

    var body: some View {
        let attention = model.operationAttention
        HStack(spacing: 8) {
            WCIcon(attention > 0 ? .warning : .history, size: 15).foregroundStyle(attention > 0 ? Color.orange : Color.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(L.t("İşlemler")).font(.callout.weight(.semibold))
                Text(attention > 0 ? L.f("{0} işlem dikkat gerektiriyor: çalışmış olabilir.", attention)
                                   : L.t("Onaylanan işlemler ve cihaza ulaşıp ulaşmadıkları."))
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button(L.t("Aç")) { OperationsWindows.show(app: model) }.controlSize(.small)
        }
        .padding(10)
        .background((attention > 0 ? Color.orange : Color.primary).opacity(attention > 0 ? 0.10 : 0.04),
                    in: RoundedRectangle(cornerRadius: 8))
    }
}

/// Otonom mod while it is on: the devices, a stop per device and for all.
struct AutonomyCard: View {
    @ObservedObject var app: AppModel
    @State private var working = false
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(L.t("Otonom mod açık"), icon: .flash, active: true).font(.headline).foregroundStyle(.orange)
            Text(L.f("{0} cihazda onay istenmiyor.", app.autonomy.count)).font(.caption).foregroundStyle(.secondary)
            ForEach(app.autonomy) { a in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(a.name).font(.callout)
                        Text(Texts.until(a.trustFullUntil)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button(L.t("Durdur")) { run { try await app.stopAutonomy(deviceIds: [a.id]) } }
                        .controlSize(.small)
                        .accessibilityLabel(L.f("Durdur: {0}", a.name))
                }
            }
            if let message { Text(message).font(.caption).foregroundStyle(.red) }
            Button { run { try await app.stopAutonomy() } } label: { Label(L.t("Hepsini durdur"), icon: .stop) }
                .disabled(working)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.orange.opacity(0.4)))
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

/// Starting the autonomous mode: scope, duration and the account password.
struct AutonomyStartForm: View {
    @ObservedObject var model: AppModel
    @State private var scopeAll = true
    @State private var selected = Set<String>()
    @State private var duration = 1
    @State private var password = ""
    @State private var working = false
    @State private var message: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(L.t("Otonom modu başlat"), icon: .flash).font(.headline)
            Text(L.t("Seçilen cihazlarda yüksek riskli işlemler onay istemeden çalışır. Cihazın kendi sınırları (izinli klasörler, yazma/komut kapalı, sır gizleme) yine geçerlidir; her işlem denetim kaydına girer. Süre bitince onaylar kendiliğinden geri gelir."))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Picker(L.t("Kapsam"), selection: $scopeAll) {
                Text(L.t("Tüm cihazlar")).tag(true)
                Text(L.t("Seçtiğim cihazlar")).tag(false)
            }
            .pickerStyle(.radioGroup)
            if !scopeAll {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(model.devices) { d in
                        Toggle(d.name, isOn: Binding(
                            get: { selected.contains(d.id) },
                            set: { if $0 { selected.insert(d.id) } else { selected.remove(d.id) } }))
                    }
                }
                .padding(.leading, 18)
            }
            Picker(L.t("Süre"), selection: $duration) {
                ForEach(Array(Durations.choices.enumerated()), id: \.offset) { i, label in
                    Text(label).tag(i)
                }
            }
            SecureField(L.t("Hesap şifren"), text: $password)
                .textFieldStyle(.roundedBorder)
            if let message { Text(message).font(.caption).foregroundStyle(.red) }
            Button {
                let ids = scopeAll ? nil : Array(selected)
                run {
                    try await model.startAutonomy(choice: duration, deviceIds: ids, password: password)
                    password = ""
                }
            } label: { Text(L.t("Otonom modu başlat")).frame(maxWidth: .infinity) }
            .buttonStyle(.borderedProminent)
            .disabled(password.isEmpty || working || (!scopeAll && selected.isEmpty))
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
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

/// "Son kararların": what was decided in this app since it started.
struct RecentDecisionsCard: View {
    @ObservedObject var app: AppModel

    var body: some View {
        if !app.recentDecisions.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Text(L.t("Son kararların")).font(.headline)
                ForEach(app.recentDecisions) { d in
                    HStack(alignment: .top, spacing: 8) {
                        WCIcon(d.approved ? .check : .closeCircle, size: 15)
                            .foregroundStyle(d.approved ? Color.green : Color.secondary)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("\(d.place) · \(d.title)").font(.callout)
                            Text(FleetText.ago(min(d.date, app.now), now: app.now) + " · " + (d.approved ? L.t("Evet dedin") : L.t("Hayır dedin")))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
        }
    }
}

/// Onaylar: the main window's page.
struct ApprovalsPage: View {
    @ObservedObject var app: AppModel
    let go: (String) -> Void

    var body: some View {
        Group {
            if app.viewMode == .simple { simple } else { expert }
        }
        .navigationTitle(L.t("Onaylar"))
    }

    private var emptyText: String {
        L.t("Bekleyen onay yok. Yapay zekâ yüksek riskli bir işlem istediğinde bildirim gelir; oradan ya da buradan onaylarsın.")
    }

    private var simple: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(L.t("Onaylar")).font(.largeTitle.weight(.semibold))
                Text(L.t("Yapay zekâ önemli bir şey yapmadan önce senden izin ister. Sen “Evet” demeden hiçbir şey olmaz."))
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                if app.remediationPending > 0 { RemediationsEntry(model: app) }
                if app.operationAttention > 0 { OperationsEntry(model: app) }
                if app.pending.isEmpty {
                    HStack(spacing: 8) {
                        WCIcon(.check, size: 18).foregroundStyle(.green).accessibilityHidden(true)
                        Text(L.t("Şu an onayını bekleyen bir şey yok.")).font(.callout)
                    }
                    .padding(.vertical, 8)
                }
                ForEach(app.pending) { item in
                    PlainApprovalCard(app: app, item: item)
                }
                RecentDecisionsCard(app: app)
            }
            .padding(24)
            .frame(maxWidth: 680, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var expert: some View {
        ScrollView {
            HStack(alignment: .top, spacing: 20) {
                VStack(alignment: .leading, spacing: 10) {
                    RemediationsEntry(model: app)
                    OperationsEntry(model: app)
                    if app.pending.isEmpty {
                        VStack(spacing: 8) {
                            WCIcon(.check, size: 32).foregroundStyle(.secondary).accessibilityHidden(true)
                            Text(emptyText).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 30)
                    }
                    ForEach(app.pending) { item in
                        ExpertApprovalCard(app: app, item: item)
                    }
                    RecentDecisionsCard(app: app)
                }
                .frame(maxWidth: .infinity, alignment: .topLeading)
                VStack(alignment: .leading, spacing: 12) {
                    if !app.autonomy.isEmpty { AutonomyCard(app: app) }
                    AutonomyStartForm(model: app)
                    VStack(alignment: .leading, spacing: 4) {
                        Label(L.t("Nasıl çalışır?"), icon: .info).font(.headline)
                        Text(L.t("Yüksek riskli her işlem burada ve macOS bildiriminde onay bekler. Karar verilmezse süre dolunca düşer."))
                            .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
                }
                .frame(width: 300)
            }
            .padding(20)
        }
    }
}
