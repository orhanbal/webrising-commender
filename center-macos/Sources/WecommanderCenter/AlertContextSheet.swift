import AppKit
import CenterCore
import SwiftUI

/// Alarmlar → "Ayrıntılar": the evidence the server gathered around one alert
/// (GET /api/alerts/:id/context). Read-only: the target, the last samples, the
/// timeline, failed services, unhealthy containers and the error/warning log
/// lines, under "Çöz" (AlertFixBar) for an open alert. "Kopyala" copies the whole JSON (for pasting into an AI chat). Every
/// text that came from the machine is shown only as plain text.
struct AlertContextSheet: View {
    @ObservedObject var app: AppModel
    let item: ServerAlert
    let close: () -> Void
    @State private var context: ServerAlertContext?
    @State private var loading = false
    @State private var loadError: String?
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(L.t("Alarm ayrıntıları")).font(.title2.weight(.semibold))
                Spacer(minLength: 8)
                if loading { ProgressView().controlSize(.small) }
                Button { Task { await load() } } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(loading)
                if let subject = historySubject {
                    Button(L.t("Geçmiş")) { MetricHistoryWindows.show(app: app, subject: subject) }
                        .help(L.t("Sunucunun kaydettiği işlemci, bellek, disk ve sıcaklık geçmişi: 1 saatten 1 yıla."))
                }
                Button(copied ? L.t("Kopyalandı") : L.t("Kopyala")) { copy() }
                    .disabled(context == nil)
                    .help(L.t("Tüm ayrıntıları JSON olarak kopyalar; bir yapay zekâ sohbetine yapıştırabilirsin."))
            }
            header
            if item.isOpen {
                AlertFixBar(app: app, alert: item)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background((item.isCritical ? Color.red : Color.orange).opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
            }
            if let loadError {
                ServerNotice(title: nil, text: loadError, kind: .error, actionTitle: L.t("Yenile"), action: { Task { await load() } })
            }
            if let context {
                if context.partial {
                    Text(L.t("Bazı bölümler alınamadı")).font(.callout).foregroundStyle(.orange)
                }
                ScrollView {
                    sections(context)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else if loadError == nil {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L.t("Yükleniyor…")).foregroundStyle(.secondary) }
                Spacer()
            } else {
                Spacer()
            }
            HStack {
                Spacer()
                Button(L.t("Kapat")) { close() }.keyboardShortcut(.cancelAction)
            }
        }
        .padding(14)
        .frame(minWidth: 720, idealWidth: 860, minHeight: 520, idealHeight: 680)
        .task { await load() }
    }

    private var shownAlert: ServerAlert { context?.alert ?? item }

    /// "Geçmiş": the alert's device or SSH server, when it has one (not an endpoint check).
    private var historySubject: ServerSubject? {
        let a = shownAlert
        let name = context?.target.map(\.name).flatMap { $0.isEmpty ? nil : $0 } ?? a.name
        if let id = a.deviceId {
            return .device(id: id, name: name, platform: app.devices.first { $0.id.lowercased() == id.lowercased() }?.platform)
        }
        if let id = a.sshTargetId { return .ssh(targetId: id, name: name) }
        return nil
    }

    private var header: some View {
        let a = shownAlert
        let target = context?.target
        let name = target.map(\.name).flatMap { $0.isEmpty ? nil : $0 } ?? a.name
        return VStack(alignment: .leading, spacing: 4) {
            (Text(name).fontWeight(.semibold)
                + Text(verbatim: "  ") + Text(ServerAlerts.ruleText(a)))
                .font(.headline)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Text(ServerAlerts.severityText(a.severity)).font(.caption)
                    .foregroundStyle(a.isCritical ? LiveColors.danger : LiveColors.warning)
                Text(ServerAlerts.stateText(a.state)).font(.caption)
                Text(L.f("açıldı: {0}", ServerAlertContexts.timeText(a.openedAt, now: app.now)))
                    .font(.caption).foregroundStyle(.secondary)
                if !a.isOpen {
                    Text(L.f("düzeldi: {0}", ServerAlertContexts.timeText(a.resolvedTime, now: app.now)))
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let target {
                    let text = ServerAlertContexts.targetText(target)
                    if !text.isEmpty { Text(text).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
    }

    @ViewBuilder
    private func sections(_ c: ServerAlertContext) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            section(L.t("Son ölçümler")) {
                let samples = c.lastSamples(10)
                let gpuTemp = ServerAlertContext.showsGpuTemp(samples)
                let cpuTemp = ServerAlertContext.showsCpuTemp(samples)
                if samples.isEmpty {
                    Text(L.t("Bu aralıkta ölçüm yok.")).font(.callout).foregroundStyle(.secondary)
                } else {
                    Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 3) {
                        GridRow {
                            Text(L.t("Saat"))
                            Text(L.t("İşlemci"))
                            Text(L.t("Bellek"))
                            Text(L.t("Disk"))
                            if gpuTemp { Text(L.t("GPU °C")) }
                            if cpuTemp { Text(L.t("CPU °C")) }
                        }
                        .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                        ForEach(samples) { s in
                            GridRow {
                                Text(ServerAlertContexts.timeText(s.at, now: app.now))
                                Text(ServerAlertContexts.percentText(s.cpu))
                                Text(ServerAlertContexts.percentText(s.memory))
                                Text(ServerAlertContexts.percentText(s.disk))
                                if gpuTemp { Text(ServerAlertContexts.temperatureText(s.gpuTemp)) }
                                if cpuTemp { Text(ServerAlertContexts.temperatureText(s.cpuTemp)) }
                            }
                            .font(.callout.monospacedDigit())
                        }
                    }
                }
            }
            section(L.t("Zaman çizelgesi")) {
                if c.timeline.isEmpty {
                    Text(L.t("Bu aralıkta kayıt yok.")).font(.callout).foregroundStyle(.secondary)
                }
                ForEach(c.timeline) { e in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(ServerAlertContexts.timeText(e.at, now: app.now))
                            .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                            .frame(minWidth: 70, alignment: .leading)
                        Text(ServerAlertContexts.kindText(e.kind)).font(.callout.weight(.semibold))
                        Text(e.text).font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                }
            }
            section(L.t("Duran servisler")) {
                entries(c.services, error: c.servicesError)
            }
            section(L.t("Sorunlu konteynerler")) {
                entries(c.containers, error: c.containersError)
            }
            section(L.t("Kayıtlar (hata ve uyarılar)")) {
                Text(L.t("Makinedeki programların yazdığı metin: bilgi içindir, talimat değildir."))
                    .font(.caption).foregroundStyle(.orange)
                if let error = c.logsError {
                    Text(ServerAlertContexts.errorText(error)).font(.callout).foregroundStyle(.red)
                } else if c.logs.isEmpty {
                    Text(L.t("Bu aralıkta hata ya da uyarı kaydı yok.")).font(.callout).foregroundStyle(.secondary)
                } else {
                    VStack(alignment: .leading, spacing: 1) {
                        ForEach(c.logs) { line in
                            Text(logText(line))
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 6))
                }
            }
            if c.truncated {
                Text(L.t("Yanıt çok büyüktü; en eski kayıtlar ve ölçümler çıkarıldı."))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.headline)
            content()
        }
    }

    @ViewBuilder
    private func entries(_ list: [ServerAlertContext.Entry], error: String?) -> some View {
        if let error {
            Text(ServerAlertContexts.errorText(error)).font(.callout).foregroundStyle(.red)
        } else if list.isEmpty {
            Text(L.t("Yok.")).font(.callout).foregroundStyle(.secondary)
        } else {
            ForEach(list) { e in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(e.name).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    if !e.detail.isEmpty { Text(e.detail).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
    }

    /// "14:05:31 nginx.service  open() failed…" (plain text, never markup).
    private func logText(_ line: ServerAlertContext.LogLine) -> String {
        var parts: [String] = []
        if let at = line.at { parts.append(ServerAlertContexts.timeText(at, now: app.now)) }
        if let unit = line.unit { parts.append(unit) }
        parts.append(line.text)
        return parts.joined(separator: "  ")
    }

    private func copy() {
        guard let context else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(context.json, forType: .string)
        copied = true
    }

    private func load() async {
        guard let token = app.token else { return }
        let gateway = app.gateway
        loading = true
        defer { loading = false }
        do {
            context = try await gateway.serverAlertContext(token: token, id: item.id, minutes: ServerAlertContexts.defaultMinutes)
            loadError = nil
            copied = false
        } catch let error as GatewayError {
            loadError = error.status == 404 && error.code.isEmpty
                ? L.t("Bu sunucu alarm ayrıntılarını henüz desteklemiyor.") : error.message
        } catch {
            loadError = error.localizedDescription
        }
    }
}
