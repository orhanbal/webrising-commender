import AppKit
import CenterCore
import SwiftUI

/// "Çöz" of an alert (Ana sayfa and Alarm ayrıntıları): a full disk is
/// scanned and the chosen safe categories are cleaned; a stopped service or
/// container is restarted after a confirmation; anything else goes to the
/// person's AI, whose fix comes back as a proposal to approve in Onaylar.
/// Decisions and texts: CenterCore/AlertFix.swift.
struct AlertFixBar: View {
    @ObservedObject var app: AppModel
    let alert: ServerAlert
    /// Ana sayfa shows only the button; the details sheet also says what it does.
    var compact = false
    @State private var busy = false
    @State private var message: (text: String, ok: Bool)?
    @State private var scan: CleanupScan?
    @State private var chosen: Set<String> = []
    @State private var confirming = false
    @State private var asking = false

    private var kind: AlertFixKind {
        let platform = app.devices.first { $0.id.lowercased() == (alert.deviceId ?? "").lowercased() }?.platform
        return AlertFix.kind(for: alert, platform: platform)
    }

    var body: some View {
        VStack(alignment: compact ? .trailing : .leading, spacing: 6) {
            if !compact {
                Text(AlertFix.explain(kind, alert)).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Button { start() } label: { Label(L.t("Çöz"), icon: kind == .ai ? .ai : .check) }
                    .buttonStyle(.borderedProminent)
                    .controlSize(compact ? .large : .regular)
                    .disabled(busy)
                    .help(AlertFix.explain(kind, alert))
                if !compact && kind != .ai {
                    Button { asking = true } label: { Label(L.t("Yapay zekâya sor"), icon: .ai) }
                }
                if busy { ProgressView().controlSize(.small) }
            }
            if let message {
                Text(message.text).font(.callout).foregroundStyle(message.ok ? .green : .orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .alert(confirmTitle, isPresented: $confirming) {
            Button(L.t("Yeniden başlat")) { Task { await restart() } }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(confirmText)
        }
        .sheet(isPresented: Binding(get: { scan != nil }, set: { if !$0 { scan = nil } })) {
            if let scan { cleanupSheet(scan) }
        }
        .sheet(isPresented: $asking) { aiSheet }
    }

    private func start() {
        message = nil
        switch kind {
        case .cleanup: Task { await loadScan() }
        case .restartService, .restartContainer: confirming = true
        case .ai: asking = true
        }
    }

    private var confirmTitle: String {
        kind == .restartContainer ? L.t("Konteyneri yeniden başlat") : L.t("Hizmeti yeniden başlat")
    }

    private var confirmText: String {
        kind == .restartContainer
            ? L.f("{0} üzerindeki {1} konteyneri yeniden başlatılsın mı?", alert.name, alert.subject)
            : L.f("{0} üzerindeki {1} hizmeti yeniden başlatılsın mı?", alert.name, alert.subject)
    }

    private func fail(_ error: Error) {
        message = ((error as? GatewayError)?.message ?? (error as? LocalizedError)?.errorDescription ?? L.t("Çözüm başlatılamadı."), false)
    }

    private func restart() async {
        guard let token = app.token, let deviceId = alert.deviceId else { message = (L.t("Önce oturum aç."), false); return }
        busy = true
        defer { busy = false }
        let platform = app.devices.first { $0.id.lowercased() == deviceId.lowercased() }?.platform
        let subject = ServerSubject.device(id: deviceId, name: alert.name, platform: platform)
        do {
            if kind == .restartContainer {
                let container = DeviceContainer(containerId: alert.subject, name: alert.subject, state: "")
                _ = try await app.gateway.containerAction(token: token, subject: subject, container: container, action: .restart)
            } else {
                let service = DeviceService(unit: alert.subject, activeState: "failed")
                _ = try await app.gateway.serviceAction(token: token, subject: subject, service: service, action: .restart)
            }
            message = (L.f("{0} yeniden başlatıldı.", alert.subject), true)
        } catch { fail(error) }
    }

    private func loadScan() async {
        guard let token = app.token, let deviceId = alert.deviceId else { message = (L.t("Önce oturum aç."), false); return }
        busy = true
        defer { busy = false }
        do {
            let result = try await app.gateway.cleanupScan(token: token, deviceId: deviceId)
            chosen = Set(result.items.filter { AlertFix.preselect($0) && allowed($0, in: result) }.map(\.id))
            scan = result
        } catch { fail(error) }
    }

    private func allowed(_ item: CleanupItem, in scan: CleanupScan) -> Bool {
        ["user", "root", "sudo"].contains(scan.privilege) || !item.docker.isEmpty
    }

    private func clean(_ scan: CleanupScan) async {
        guard let token = app.token, let deviceId = alert.deviceId else { return }
        let items = scan.items.filter { chosen.contains($0.id) }
        self.scan = nil
        guard !items.isEmpty else { message = (L.t("Temizlenecek bir şey seçilmedi."), false); return }
        busy = true
        defer { busy = false }
        do {
            let results = try await app.gateway.cleanupRun(token: token, deviceId: deviceId, ids: items.map(\.id))
            let estimate = items.reduce(UInt64(0)) { $0 + $1.kb }
            message = (AlertFix.cleanupDone(results, estimateKb: estimate), results.allSatisfy(\.ok))
        } catch { fail(error) }
    }

    private func cleanupSheet(_ scan: CleanupScan) -> some View {
        let total = scan.items.filter { chosen.contains($0.id) }.reduce(UInt64(0)) { $0 + $1.kb }
        return VStack(alignment: .leading, spacing: 12) {
            Text(L.f("{0}: disk temizliği", alert.name)).font(.title2.weight(.semibold))
            Text(L.t("Yalnız bilinen, yeniden oluşturulabilen dosyalar listelenir. Kişisel dosyalarına, programlara ve veritabanlarına dokunulmaz."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let d = scan.disk, d.usedKb + d.availKb > 0 {
                Text(L.f("Disk {0}: %{1} dolu, {2} boş.", d.mount, Int((Double(d.usedKb) * 100 / Double(d.usedKb + d.availKb)).rounded()), Sizes.kb(d.availKb)))
            }
            if !["user", "root", "sudo"].contains(scan.privilege) {
                Text(L.t("Bu sunucuda temizlik için yetki yok; boyutlar eksik ölçülmüş olabilir.")).foregroundStyle(.orange)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if scan.items.isEmpty { Text(L.t("Güvenle silinebilecek bir şey bulunamadı.")) }
                    ForEach(scan.items) { item in
                        Toggle(isOn: Binding(get: { chosen.contains(item.id) }, set: { on in
                            if on {
                                if !item.group.isEmpty { for other in scan.items where other.group == item.group { chosen.remove(other.id) } }
                                chosen.insert(item.id)
                            } else { chosen.remove(item.id) }
                        })) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L.t(item.title) + " · " + (item.kb > 0 ? Sizes.kb(item.kb) : L.t("boş"))).fontWeight(.semibold)
                                Text(L.t(item.detail)).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                if !item.warning.isEmpty { Text(L.t(item.warning)).font(.caption).foregroundStyle(.orange) }
                            }
                        }
                        .toggleStyle(.checkbox)
                        .disabled(item.kb == 0 || !allowed(item, in: scan))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Text(L.f("Seçilenler: {0}", Sizes.kb(total))).fontWeight(.semibold)
            HStack {
                Button(L.t("Yapay zekâya sor")) {
                    self.scan = nil
                    // One sheet at a time: the AI request opens once this one has closed.
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { asking = true }
                }
                Spacer()
                Button(L.t("Vazgeç")) { self.scan = nil }.keyboardShortcut(.cancelAction)
                Button(L.t("Temizle")) { Task { await clean(scan) } }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(chosen.isEmpty)
            }
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 560, minHeight: 380, idealHeight: 480)
    }

    private var aiSheet: some View {
        let prompt = AlertFix.aiPrompt(alert)
        return VStack(alignment: .leading, spacing: 12) {
            Text(L.t("Yapay zekâya sor")).font(.title2.weight(.semibold))
            Text(L.t("Bu isteği yapay zekâ uygulamana ver. WECOMMANDER'a bağlıysa sorunu inceler ve bir çözüm önerir; öneri Onaylar'a gelir ve sen onaylamadan hiçbir şey çalışmaz."))
                .fixedSize(horizontal: false, vertical: true)
            ScrollView {
                Text(prompt).font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 200)
            .padding(8)
            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            Text(L.t("İstek panoya kopyalandı; başka bir yapay zekâ uygulaması kullanıyorsan oraya yapıştırabilirsin."))
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button(L.t("Kapat")) { asking = false }.keyboardShortcut(.cancelAction)
                Button(L.t("Claude'da aç")) {
                    if let url = AlertFix.claudeURL(prompt) { NSWorkspace.shared.open(url) }
                    asking = false
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 560)
        .onAppear {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(prompt, forType: .string)
        }
    }
}
