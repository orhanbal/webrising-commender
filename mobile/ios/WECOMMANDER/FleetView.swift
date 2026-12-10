import SwiftUI
import UIKit
import CenterCore

/// "Güncelle" waiting for confirmation: one device or "Tümünü güncelle".
struct FleetUpdateTarget: Identifiable {
    let devices: [(id: String, name: String)]
    let all: Bool
    var id: String { devices.map { $0.id }.joined(separator: ",") }

    var question: String {
        if !all, let only = devices.first { return FleetUpdate.confirmText(only.name) }
        return L.f("{0} cihaz güncellensin mi? Cihazlardaki WECOMMANDER kısa bir süre yeniden başlayacak.", devices.count)
    }
}

/// What the server answered, shown after "Güncelle".
struct FleetUpdateOutcome: Identifiable {
    let id = UUID()
    let text: String
    /// A Linux agent without root: the one-time sudo command is shown with a copy button.
    let needsRoot: Bool
}

/// İzleme: a card per device with its CPU, memory and disk as numbers and
/// bars, network, load and uptime; read every 5 seconds while on screen.
struct FleetView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationStack {
            List {
                if let error = model.fleetError {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(.red)
                }
                if model.canUpdateDevices && FleetUpdate.showsUpdateAll(model.devices) {
                    Button { model.askUpdateAll() } label: {
                        Label(L.t("Tümünü güncelle"), systemImage: "arrow.down.circle")
                    }
                    .brandRow()
                }
                if !model.fleetLoaded {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text(L.t("Cihazlar okunuyor…")).foregroundStyle(.secondary)
                    }
                } else if model.fleet.isEmpty {
                    Text(L.t("Henüz cihaz yok.")).foregroundStyle(.secondary)
                }
                ForEach(model.fleet) { item in
                    FleetCardRow(item: item, device: model.devices.first { $0.id == item.id })
                        .listRowBackground(
                            RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                                .padding(.vertical, 6)
                        )
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
                }
            }
            .navigationTitle(L.t("İzleme"))
            .brandScreen()
            .refreshable { await model.refreshFleet() }
        }
        .onAppear { model.fleetVisible = true }
        .onDisappear { model.fleetVisible = false }
    }
}

struct FleetCardRow: View {
    @EnvironmentObject var model: AppModel
    let item: FleetItem
    let device: Device?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle().fill(item.online ? Brand.success : Color.secondary).frame(width: 10, height: 10)
                Text(item.name).font(.headline).lineLimit(1)
                Spacer()
                Text(item.online ? L.t("Çevrimiçi") : L.t("Çevrimdışı")).font(.caption).foregroundStyle(.secondary)
            }
            if !subtitle.isEmpty {
                Text(subtitle).font(.caption).foregroundStyle(.secondary)
            }
            if let device { FleetUpdateLine(device: device) }
            if item.online, let health = item.health {
                FleetBar(title: L.t("İşlemci"), value: health.cpuPercent)
                FleetBar(title: L.t("Bellek"), value: health.memoryPercent)
                FleetBar(title: L.t("Disk"), value: health.diskPercent)
                if let disk = FleetMath.diskText(health) {
                    Text(disk).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
                let rates = model.fleetRates[item.id]
                let parts = [
                    FleetMath.networkText(rx: rates?.rx, tx: rates?.tx).map { L.f("Ağ {0}", $0) },
                    health.load1.map { L.f("Yük {0}", Sizes.number($0, digits: 2)) },
                    FleetMath.uptimeText(health.uptimeSeconds).map { L.f("Açık {0}", $0) },
                ].compactMap { $0 }
                if !parts.isEmpty {
                    Text(parts.joined(separator: "  ·  ")).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            } else if item.online, let error = item.errorText {
                Text(error).font(.caption).foregroundStyle(Brand.warning)
            }
        }
        .padding(.vertical, 4)
    }

    private var subtitle: String {
        let platform = AgentDevices.platformName(item.platform)
        let version = (item.agentVersion ?? device?.agentVersion).map { L.f("Sürüm {0}", $0) } ?? ""
        return [platform, version].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// "Güncelleme var" with "Güncelle", or "Güncelleme bekleniyor…".
struct FleetUpdateLine: View {
    @EnvironmentObject var model: AppModel
    let device: Device

    var body: some View {
        switch FleetUpdate.state(device) {
        case .upToDate:
            EmptyView()
        case .available:
            HStack {
                Text(L.t("Güncelleme var"))
                    .font(.caption.weight(.semibold)).foregroundStyle(Brand.warning)
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(Brand.warning.opacity(0.15), in: Capsule())
                Spacer()
                if model.canUpdateDevices {
                    Button(L.t("Güncelle")) { model.askUpdate(device) }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(model.updatesInFlight.contains(device.id))
                }
            }
        case .pending:
            HStack {
                Button(L.t("Güncelleme bekleniyor…")) {}
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(true)
                Spacer()
            }
        }
    }
}

/// A number and a simple bar: accent, warning from 75 %, danger from 90 %.
struct FleetBar: View {
    let title: String
    let value: Double?

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(title).font(.caption)
                Spacer()
                Text(value.map { Percent.text($0) } ?? "–").font(.caption.monospacedDigit().weight(.semibold))
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Brand.stroke)
                    Capsule().fill(color)
                        .frame(width: geo.size.width * CGFloat(min(max(value ?? 0, 0), 100)) / 100)
                }
            }
            .frame(height: 6)
        }
    }

    private var color: Color {
        switch FleetMath.level(value) {
        case .danger: return Brand.danger
        case .warning: return Brand.warning
        case .normal: return Brand.accent
        }
    }
}

/// The confirmation and the result of "Güncelle", shared by İzleme and Cihazlar.
struct FleetUpdateDialogs: ViewModifier {
    @ObservedObject var model: AppModel

    func body(content: Content) -> some View {
        content
            .alert(L.t("Güncelle"), isPresented: Binding(get: { model.updateConfirm != nil }, set: { if !$0 { model.updateConfirm = nil } }),
                   presenting: model.updateConfirm) { target in
                Button(L.t("Güncelle")) { Task { await model.runUpdate(target) } }
                Button(L.t("Vazgeç"), role: .cancel) {}
            } message: { target in
                Text(target.question)
            }
            .alert(L.t("Güncelle"), isPresented: Binding(get: { model.updateOutcome != nil }, set: { if !$0 { model.updateOutcome = nil } }),
                   presenting: model.updateOutcome) { outcome in
                if outcome.needsRoot {
                    Button(L.t("Komutu kopyala")) { UIPasteboard.general.string = FleetUpdate.rootCommand }
                }
                Button(L.t("Tamam"), role: .cancel) {}
            } message: { outcome in
                Text(outcome.needsRoot
                     ? outcome.text + "\n\n" + L.t("O sunucuda bir kez bu komutu çalıştır; sonraki güncellemeler buradan yapılır:") + "\n" + FleetUpdate.rootCommand
                     : outcome.text)
            }
    }
}
