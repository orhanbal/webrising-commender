import SwiftUI
import CenterCore

/// "Uygulamaları indir" (Ayarlar): the Windows and Mac apps, the Linux agent and the Android app, each with its
/// file name, size and release. An iPhone cannot install them, so each has "Bağlantıyı paylaş" (the share sheet)
/// to send the link to a computer or an Android phone. iOS itself has no download yet (App Store later; for now
/// installed from a Mac with Xcode). The list comes from the gateway's public GET /api/public/downloads; parsing
/// and texts are CenterCore's (AppDownloads.swift), shared with the Mac.
struct PhoneAppDownloadsView: View {
    @EnvironmentObject var model: AppModel
    @State private var phase: AppDownloads.Phase = .loading

    var body: some View {
        List {
            Text(L.t("WECOMMANDER uygulamalarını buradan indir; web sitesine gitmen gerekmez."))
                .font(.footnote).foregroundStyle(.secondary)
            switch phase {
            case .loading:
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("İndirme bilgisi alınıyor…")).foregroundStyle(.secondary)
                }
            case .failed:
                notice(L.t("İndirme bilgisi alınamadı"), icon: "exclamationmark.triangle", tint: Brand.danger)
            case .unavailable:
                notice(L.t("Şu an indirilebilir bir sürüm yok."), icon: "shippingbox", tint: .secondary)
            case .ready(let rows):
                ForEach(rows) { row in
                    PhoneAppDownloadRow(row: row)
                }
            }
        }
        .navigationTitle(AppDownloads.screenTitle)
        .refreshable { await load() }
        .task { await load() }
        .brandScreen()
    }

    @ViewBuilder private func notice(_ text: String, icon: String, tint: Color) -> some View {
        Label(text, systemImage: icon).foregroundStyle(tint)
        Button(L.t("Yeniden dene")) { Task { await load() } }
    }

    private func load() async {
        if case .ready = phase {} else { phase = .loading }
        let info = try? await model.gateway.downloads()
        let version = GatewayClient.appVersion
        phase = AppDownloads.phase(info, thisDevice: .ios, installedVersion: version == "dev" ? nil : version)
    }
}

private struct PhoneAppDownloadRow: View {
    let row: AppDownloadRow

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: AppDownloads.symbol(row.platform)).foregroundStyle(Brand.accent).frame(width: 24)
                Text(row.title).font(.headline)
                if row.isThisDevice {
                    Text(L.t("Bu cihaz"))
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Capsule().fill(Brand.accent.opacity(0.2)))
                }
            }
            if let asset = row.asset {
                Text(details(asset)).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
            }
            if !row.versionLine.isEmpty {
                Text(row.versionLine).font(.footnote)
            }
            if let note = row.note {
                Text(note).font(.footnote).foregroundStyle(.secondary)
            }
            if let asset = row.asset, AppDownloads.isTrusted(asset.url), let url = URL(string: asset.url) {
                ShareLink(item: url, subject: Text(row.title), message: Text(asset.name)) {
                    Label(L.t("Bağlantıyı paylaş"), systemImage: "square.and.arrow.up")
                }
                .buttonStyle(.bordered)
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
    }

    private func details(_ asset: AppDownloadAsset) -> String {
        [asset.name, AppDownloads.sizeText(asset.size), row.releaseTag ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
