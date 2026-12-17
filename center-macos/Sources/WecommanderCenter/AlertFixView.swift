import CenterCore
import SwiftUI

/// "Çöz" of an alert (Ana sayfa and Alarm ayrıntıları): a full disk is
/// scanned and the chosen safe categories are cleaned; a stopped service or
/// container is restarted after a confirmation; high CPU or memory lists the
/// busiest programs to end; an offline device restarts this Mac's agent or
/// shows the steps for another one; anything else is handed to the person's
/// AI over MCP (never a link out of the app), whose fix comes back as a
/// proposal to approve in Onaylar.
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
    @State private var processes: [DeviceProcess]?
    @State private var chosenPid: String?
    @State private var endConfirming = false
    @State private var offlineSteps = false
    @State private var restartingAgent = false

    private var kind: AlertFixKind {
        let platform = app.devices.first { $0.id.lowercased() == (alert.deviceId ?? "").lowercased() }?.platform
        return AlertFix.kind(for: alert, platform: platform)
    }

    private var own: Bool { app.isThisComputer(alert.deviceId) }
    private var explainText: String { AlertFix.explain(kind, alert, own: own) }
    private var platform: String? {
        app.devices.first { $0.id.lowercased() == (alert.deviceId ?? "").lowercased() }?.platform
    }

    var body: some View {
        VStack(alignment: compact ? .trailing : .leading, spacing: 6) {
            if !compact {
                Text(explainText).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Button { start() } label: { Label(L.t("Çöz"), icon: kind == .ai ? .ai : .check) }
                    .buttonStyle(.borderedProminent)
                    .controlSize(compact ? .large : .regular)
                    .disabled(busy)
                    .help(explainText)
                if !compact && kind != .ai {
                    Button { Task { await handToAI() } } label: { Label(L.t("Yapay zekâma bırak"), icon: .ai) }
                        .disabled(busy)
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
        .alert(L.t("Ajanı yeniden başlat"), isPresented: $restartingAgent) {
            Button(L.t("Yeniden başlat")) { Task { await restartOwnAgent() } }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            Text(L.t("Bu bilgisayardaki ajan yeniden başlatılsın mı? Birkaç saniye içinde yeniden bağlanır."))
        }
        .sheet(isPresented: $asking) { aiSheet }
        .sheet(isPresented: Binding(get: { processes != nil }, set: { if !$0 { processes = nil } })) {
            if let processes { processesSheet(processes) }
        }
        .sheet(isPresented: $offlineSteps) { offlineSheet }
    }

    private func start() {
        message = nil
        switch kind {
        case .cleanup: Task { await loadScan() }
        case .restartService, .restartContainer: confirming = true
        case .processes: Task { await loadProcesses() }
        case .offline: if own { restartingAgent = true } else { offlineSteps = true }
        case .ai: Task { await handToAI() }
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
                Button(L.t("Yapay zekâma bırak")) {
                    self.scan = nil
                    Task { await handToAI() }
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

    // ---- high CPU or memory: the busiest programs ----

    private func loadProcesses() async {
        guard let token = app.token, let deviceId = alert.deviceId else { message = (L.t("Önce oturum aç."), false); return }
        busy = true
        defer { busy = false }
        do {
            let list = try await app.gateway.deviceProcesses(token: token, deviceId: deviceId)
            chosenPid = nil
            processes = AlertFix.busiestProcesses(alert, list.items)
        } catch { fail(error) }
    }

    private func processesSheet(_ items: [DeviceProcess]) -> some View {
        let cpu = AlertFix.byCpu(alert)
        let canEnd = DeviceProcesses.canEnd(role: app.me?.role)
        return VStack(alignment: .leading, spacing: 12) {
            Text(cpu ? L.f("{0}: işlemci yüksek", alert.name) : L.f("{0}: bellek dolu", alert.name)).font(.title2.weight(.semibold))
            Text(cpu ? L.t("İşlemciyi en çok kullanan programlar. Kapatmak istediğini seç; kaydedilmemiş işi varsa kaybolabilir.")
                     : L.t("Belleği en çok kullanan programlar. Kapatmak istediğini seç; kaydedilmemiş işi varsa kaybolabilir."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !canEnd { Text(L.t("Bunun için yönetici veya sahip rolü gerekir")).foregroundStyle(.orange) }
            if items.isEmpty {
                Text(L.t("Kapatılabilecek bir program bulunamadı."))
            } else {
                Picker("", selection: $chosenPid) {
                    ForEach(items) { p in
                        Text("\(p.name) · " + (cpu ? DeviceProcesses.cpuText(p.cpu) : DeviceProcesses.memoryText(p.memory)) + " · PID \(p.pid)")
                            .tag(Optional(p.id))
                    }
                }
                .pickerStyle(.radioGroup)
                .labelsHidden()
                .disabled(!canEnd)
            }
            HStack {
                Button(L.t("Yapay zekâma bırak")) {
                    processes = nil
                    Task { await handToAI() }
                }
                Spacer()
                Button(items.isEmpty || !canEnd ? L.t("Kapat") : L.t("Vazgeç")) { processes = nil }.keyboardShortcut(.cancelAction)
                if !items.isEmpty && canEnd {
                    Button(L.t("Programı kapat")) { endConfirming = true }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                        .disabled(chosenPid == nil)
                }
            }
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 560)
        .alert(L.t("Süreç sonlandırılsın mı?"), isPresented: $endConfirming) {
            Button(L.t("Sonlandır"), role: .destructive) {
                if let p = items.first(where: { $0.id == chosenPid }) { Task { await end(p) } }
            }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: {
            if let p = items.first(where: { $0.id == chosenPid }) { Text(DeviceProcesses.confirmText(p)) }
        }
    }

    private func end(_ p: DeviceProcess) async {
        guard let token = app.token, let deviceId = alert.deviceId else { return }
        processes = nil
        busy = true
        defer { busy = false }
        do {
            try await app.gateway.endDeviceProcess(token: token, deviceId: deviceId, process: p)
            message = (L.f("{0} (PID {1}) sonlandırıldı.", p.name, p.pid), true)
        } catch { message = (DeviceProcesses.error(error), false) }
    }

    // ---- offline ----

    private func restartOwnAgent() async {
        busy = true
        defer { busy = false }
        await app.restartAgent()
        message = (L.t("Ajan yeniden başlatıldı; bağlanınca uyarı kendiliğinden kapanır."), true)
    }

    private var offlineSheet: some View {
        let steps = AlertFix.offlineSteps(platform: platform)
        return VStack(alignment: .leading, spacing: 10) {
            Text(L.f("{0}: çevrimdışı", alert.name)).font(.title2.weight(.semibold))
            Text(L.f("{0} sunucuya bağlanmıyor. Uzaktan ulaşılamadığı için şunları o cihazda yap:", alert.name))
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                Text("\(index + 1). \(step)").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button(L.t("Kapat")) { offlineSteps = false }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(minWidth: 480, idealWidth: 520)
    }

    // ---- handed to the person's AI ----

    /// Marks the alert for the person's AI (alerts_list ai_requested, MCP prompt fix_alerts), then says how to ask it.
    private func handToAI() async {
        guard let token = app.token else { message = (L.t("Önce oturum aç."), false); return }
        busy = true
        defer { busy = false }
        do {
            _ = try await app.gateway.handAlertToAI(token: token, id: alert.id)
            app.requestSync()
            // One sheet at a time: this one opens once another has closed.
            try? await Task.sleep(nanoseconds: 400_000_000)
            asking = true
        } catch { fail(error) }
    }

    private var aiSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L.t("Yapay zekâma bırak")).font(.title2.weight(.semibold))
            Text(L.t("Uyarı yapay zekâna bırakıldı. WECOMMANDER'a bağlı yapay zekâ uygulamanda şunu yaz:"))
                .fixedSize(horizontal: false, vertical: true)
            Text(AlertFix.aiAsk).font(.body.weight(.semibold)).textSelection(.enabled)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            Text(L.t("Komut listesi olan uygulamalarda \"WECOMMANDER uyarılarını çöz\" komutunu da seçebilirsin. Yapay zekân bu uyarıyı inceler ve bir çözüm önerir; öneri Onaylar'a gelir ve sen onaylamadan hiçbir şey çalışmaz."))
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button(L.t("Tamam")) { asking = false }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(minWidth: 520, idealWidth: 560)
    }
}
