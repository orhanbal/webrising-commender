import SwiftUI
import CenterCore

// "Test ortamları" in the sidebar: every device of the workspace with its
// sandboxes. Linux devices (or any whose agent reports the sandbox service)
// are read and get a Yönet button that opens the device's Test ortamları
// window, where sandboxes are created, started and deleted.

private enum SandboxPageState: Int { case ready, offline, unsupported }

private func pageState(_ d: Device) -> SandboxPageState {
    !DeviceSandboxes.offered(d) ? .unsupported : d.online ? .ready : .offline
}

private struct SandboxRead { var list: DeviceSandboxList?; var error: String? }

struct SandboxesPage: View {
    @ObservedObject var app: AppModel
    @State private var reads: [String: SandboxRead] = [:]
    @State private var loading = false

    private var devices: [Device] {
        app.devices.filter { $0.revokedAt == nil }.sorted {
            let a = pageState($0).rawValue, b = pageState($1).rawValue
            return a != b ? a < b : $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(L.t("Yapay zekânın kodu bilgisayarınıza dokunmadan derleyip denediği yalıtılmış alanlar. Her cihazın test ortamları burada; birini yönetmek için cihazın Yönet düğmesine basın."))
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                content
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .navigationTitle(L.t("Test ortamları"))
        .toolbar {
            ToolbarItemGroup {
                Button { Task { await load() } } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(loading || app.token == nil)
            }
        }
        .task { await load() }
    }

    @ViewBuilder private var content: some View {
        if app.token == nil {
            ServerNotice(title: nil, text: L.t("Test ortamlarını görmek için oturum aç."), kind: .info)
        } else if devices.isEmpty {
            ServerNotice(title: nil, text: L.t("Henüz bağlı cihaz yok. Bir bilgisayara WECOMMANDER ajanını kurunca burada görünür."), kind: .info)
        } else {
            if let quota = reads.values.compactMap({ $0.list?.limits }).first {
                HStack(spacing: 10) {
                    Text(DeviceSandboxes.quotaText(quota)).bold()
                    Text(DeviceSandboxes.quotaDiskText(quota)).foregroundStyle(.secondary)
                    ProgressView(value: Double(min(quota.used, quota.count)), total: Double(max(quota.count, 1)))
                        .frame(minWidth: 120)
                }
                .font(.callout)
            }
            ForEach(devices) { device in card(device) }
        }
    }

    private func note(_ d: Device, _ state: SandboxPageState) -> String? {
        switch state {
        case .unsupported: return L.t("Test ortamları şimdilik yalnızca Linux cihazlarda. Windows ve macOS desteği sonra gelecek.")
        case .offline: return L.t("Cihaz çevrimdışı.")
        case .ready:
            guard let read = reads[d.id] else { return nil }
            if let e = read.error { return e }
            guard let list = read.list else { return nil }
            if !list.enabled { return L.t("Bu cihazda test ortamları henüz açık değil; Yönet'e basınca kurulum komutu görünür.") }
            switch list.sandboxes.count {
            case 0: return L.t("Bu cihazda henüz test ortamı yok.")
            case 1: return L.t("1 test ortamı")
            default: return L.f("{0} test ortamı", list.sandboxes.count)
            }
        }
    }

    private func card(_ d: Device) -> some View {
        let state = pageState(d)
        let items = reads[d.id]?.list?.sandboxes ?? []
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                WCIcon(.server, size: 18).foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 1) {
                    Text(d.name).bold()
                    Text(AgentDevices.platformName(d.platform)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if state == .ready {
                    Button { _ = DeviceSandboxesWindows.show(app: app, deviceId: d.id, name: d.name) } label: {
                        Label(L.t("Yönet"), icon: .sandbox)
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            if let text = note(d, state) {
                Text(text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else if state == .ready {
                ProgressView().controlSize(.small)
            }
            ForEach(items) { s in
                HStack(spacing: 8) {
                    Text(s.name).bold()
                    Spacer()
                    Text(DeviceSandboxes.imageText(s.image)).font(.caption).foregroundStyle(.secondary)
                    Text(DeviceSandboxes.stateText(s.state)).font(.caption)
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.secondary.opacity(0.08)))
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 10).strokeBorder(Color.secondary.opacity(0.25)))
    }

    private func load() async {
        guard !loading, let token = app.token else { return }
        loading = true
        defer { loading = false }
        let gateway = app.gateway
        let ready = devices.filter { pageState($0) == .ready }.map(\.id)
        var next: [String: SandboxRead] = [:]
        await withTaskGroup(of: (String, SandboxRead).self) { group in
            for id in ready {
                group.addTask {
                    do { return (id, SandboxRead(list: try await gateway.sandboxes(token: token, deviceId: id))) }
                    catch { return (id, SandboxRead(error: DeviceSandboxes.error(error))) }
                }
            }
            for await (id, read) in group { next[id] = read }
        }
        reads = next
    }
}
