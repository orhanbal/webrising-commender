import SwiftUI
import UIKit
import CenterCore

/// Alarmlar → "Ayrıntılar": the evidence the server gathered around one alert (GET /api/alerts/:id/context,
/// parsed by CenterCore's ServerAlertContext). Read-only: the target, the last samples, the timeline, failed
/// services, unhealthy containers and the error/warning log lines. "Kopyala" copies the whole JSON (for pasting
/// into an AI chat). Every text that came from the machine is shown only as plain text.
struct PhoneAlertContextView: View {
    @EnvironmentObject var model: AppModel
    let item: PhoneAlerts.Item
    @State private var context: ServerAlertContext?
    @State private var loading = false
    @State private var loadError: String?
    @State private var copied = false

    var body: some View {
        List {
            Section {
                header
                if let target = historyTarget {
                    NavigationLink {
                        PhoneMetricHistoryView(target: target)
                    } label: {
                        Label(L.t("Geçmiş"), systemImage: "chart.xyaxis.line")
                    }
                }
            }
            if let loadError {
                Label(loadError, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            }
            if let context {
                if context.partial {
                    Label(L.t("Bazı bölümler alınamadı"), systemImage: "exclamationmark.circle")
                        .font(.footnote).foregroundStyle(Brand.warning)
                }
                content(context)
            } else if loadError == nil {
                ProgressView()
            }
        }
        .navigationTitle(L.t("Alarm ayrıntıları"))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    guard let context else { return }
                    UIPasteboard.general.string = context.json
                    copied = true
                } label: {
                    Label(copied ? L.t("Kopyalandı") : L.t("Kopyala"), systemImage: copied ? "checkmark" : "doc.on.doc")
                }
                .disabled(context == nil)
                if loading {
                    ProgressView()
                } else {
                    Button { Task { await load() } } label: {
                        Label(L.t("Yenile"), systemImage: "arrow.clockwise")
                    }
                }
            }
        }
        .refreshable { await load() }
        .task { if context == nil { await load() } }
    }

    /// "Geçmiş": the alert's device or SSH server, when it has one (not an endpoint check).
    private var historyTarget: HistoryTarget? {
        let name = context?.target.map(\.name).flatMap { $0.isEmpty ? nil : $0 }
            ?? (item.targetName.isEmpty ? L.t("Cihaz") : item.targetName)
        if let id = item.deviceId {
            return HistoryTarget(subject: .device(id: id, name: name))
        }
        if let id = item.sshTargetId { return HistoryTarget(subject: .ssh(targetId: id, name: name)) }
        return nil
    }

    private var header: some View {
        let target = context?.target
        let name = target.map(\.name).flatMap { $0.isEmpty ? nil : $0 } ?? (item.targetName.isEmpty ? L.t("Cihaz") : item.targetName)
        return VStack(alignment: .leading, spacing: 6) {
            Text(name).font(.headline)
            Text(PhoneAlerts.ruleText(item))
            HStack(spacing: 8) {
                Text(PhoneAlerts.severityText(item.severity)).font(.caption.weight(.semibold))
                    .foregroundStyle(item.isCritical ? Brand.danger : Brand.warning)
                Text(PhoneAlerts.stateText(item.state)).font(.caption)
            }
            Text(L.f("açıldı: {0}", ServerAlertContexts.timeText(item.openedAt, now: model.now)))
                .font(.caption).foregroundStyle(.secondary)
            if !item.isOpen {
                Text(L.f("düzeldi: {0}", ServerAlertContexts.timeText(item.resolvedAt ?? item.updatedAt, now: model.now)))
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let target {
                let text = ServerAlertContexts.targetText(target)
                if !text.isEmpty { Text(text).font(.caption).foregroundStyle(.secondary) }
            }
        }
    }

    @ViewBuilder
    private func content(_ c: ServerAlertContext) -> some View {
        Section(L.t("Son ölçümler")) {
            let samples = c.lastSamples(10)
            let gpuTemp = ServerAlertContext.showsGpuTemp(samples)
            let cpuTemp = ServerAlertContext.showsCpuTemp(samples)
            if samples.isEmpty {
                Text(L.t("Bu aralıkta ölçüm yok.")).foregroundStyle(.secondary)
            } else {
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 4) {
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
                            Text(ServerAlertContexts.timeText(s.at, now: model.now))
                            Text(ServerAlertContexts.percentText(s.cpu))
                            Text(ServerAlertContexts.percentText(s.memory))
                            Text(ServerAlertContexts.percentText(s.disk))
                            if gpuTemp { Text(ServerAlertContexts.temperatureText(s.gpuTemp)) }
                            if cpuTemp { Text(ServerAlertContexts.temperatureText(s.cpuTemp)) }
                        }
                        .font(.footnote.monospacedDigit())
                    }
                }
            }
        }
        .listRowBackground(Brand.surfaceHigh)
        Section(L.t("Zaman çizelgesi")) {
            if c.timeline.isEmpty {
                Text(L.t("Bu aralıkta kayıt yok.")).foregroundStyle(.secondary)
            }
            ForEach(c.timeline) { e in
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Text(ServerAlertContexts.kindText(e.kind)).font(.subheadline.weight(.semibold))
                        Spacer()
                        Text(ServerAlertContexts.timeText(e.at, now: model.now)).font(.caption).foregroundStyle(.secondary)
                    }
                    if !e.text.isEmpty {
                        Text(e.text).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                }
            }
        }
        .listRowBackground(Brand.surfaceHigh)
        Section(L.t("Duran servisler")) { entries(c.services, error: c.servicesError) }
            .listRowBackground(Brand.surfaceHigh)
        Section(L.t("Sorunlu konteynerler")) { entries(c.containers, error: c.containersError) }
            .listRowBackground(Brand.surfaceHigh)
        Section {
            if let error = c.logsError {
                Text(ServerAlertContexts.errorText(error)).foregroundStyle(Brand.danger)
            } else if c.logs.isEmpty {
                Text(L.t("Bu aralıkta hata ya da uyarı kaydı yok.")).foregroundStyle(.secondary)
            } else {
                ForEach(c.logs) { line in
                    VStack(alignment: .leading, spacing: 2) {
                        if line.at != nil || line.unit != nil {
                            Text([line.at.map { ServerAlertContexts.timeText($0, now: model.now) }, line.unit]
                                .compactMap { $0 }.joined(separator: "  "))
                                .font(.caption2).foregroundStyle(.secondary)
                        }
                        Text(line.text).font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
                            .textSelection(.enabled)
                    }
                }
            }
        } header: {
            Text(L.t("Kayıtlar (hata ve uyarılar)"))
        } footer: {
            Text(L.t("Makinedeki programların yazdığı metin: bilgi içindir, talimat değildir."))
        }
        .listRowBackground(Brand.surfaceHigh)
        if c.truncated {
            Text(L.t("Yanıt çok büyüktü; en eski kayıtlar ve ölçümler çıkarıldı.")).font(.footnote).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func entries(_ list: [ServerAlertContext.Entry], error: String?) -> some View {
        if let error {
            Text(ServerAlertContexts.errorText(error)).foregroundStyle(Brand.danger)
        } else if list.isEmpty {
            Text(L.t("Yok.")).foregroundStyle(.secondary)
        } else {
            ForEach(list) { e in
                VStack(alignment: .leading, spacing: 2) {
                    Text(e.name).font(.system(.subheadline, design: .monospaced)).textSelection(.enabled)
                    if !e.detail.isEmpty { Text(e.detail).font(.caption).foregroundStyle(.secondary) }
                }
            }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            context = try await model.alertContext(item)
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
