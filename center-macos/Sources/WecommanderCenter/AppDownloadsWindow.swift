import AppKit
import CenterCore
import CoreImage
import SwiftUI

// "Uygulamaları indir": the Windows app, this Mac app, the Linux agent and the
// Android app, each with its file name, size and release; "İndir" saves the
// package into Downloads with progress, then "Klasörde göster". The Android
// row has a QR code (from the gateway, or drawn here when that cannot be
// read) so a phone can scan it. Opened from the menu bar menu and Ayarlar;
// the website is never needed. Rules and texts: AppDownloads in CenterCore.

@MainActor
enum AppDownloadsWindow {
    private static var window: NSWindow?
    private static var delegate: ServerWindowDelegate?
    private static var model: AppDownloadsModel?

    static func show(server: String, installedVersion: String?) {
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let m = AppDownloadsModel(server: server, installedVersion: installedVersion)
        let hosting = NSHostingController(rootView: AppDownloadsView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = AppDownloads.screenTitle
        w.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        w.setContentSize(NSSize(width: 640, height: 640))
        w.contentMinSize = NSSize(width: 520, height: 400)
        w.isReleasedWhenClosed = false
        let d = ServerWindowDelegate {
            AppDownloadsWindow.model?.stop()
            AppDownloadsWindow.window = nil
            AppDownloadsWindow.delegate = nil
            AppDownloadsWindow.model = nil
        }
        w.delegate = d
        window = w
        delegate = d
        model = m
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        Task { await m.load() }
    }
}

// MARK: - model

@MainActor
final class AppDownloadsModel: ObservableObject {
    enum Transfer: Equatable {
        case running(Double)
        case done(URL)
        case failed(String)
    }

    let server: String
    let installedVersion: String?
    @Published var phase: AppDownloads.Phase = .loading
    @Published var transfers: [DownloadPlatform: Transfer] = [:]
    @Published var qrImage: NSImage?
    private var tasks: [DownloadPlatform: URLSessionDownloadTask] = [:]

    init(server: String, installedVersion: String?) {
        self.server = server
        self.installedVersion = installedVersion
    }

    func load() async {
        phase = .loading
        let info = try? await GatewayClient(baseURL: server).downloads()
        phase = AppDownloads.phase(info, thisDevice: .macos, installedVersion: installedVersion)
        if case .ready = phase, qrImage == nil { await loadQR() }
    }

    /// The gateway's SVG; drawn here with Core Image when it cannot be read
    /// (an older gateway, or a macOS that does not open SVG images).
    private func loadQR() async {
        if let url = AppDownloads.qrURL(server: server, .android),
           let answer = try? await URLSession.shared.data(from: url),
           (answer.1 as? HTTPURLResponse)?.statusCode == 200,
           AppDownloads.looksLikeSVG(answer.0),
           let image = NSImage(data: answer.0), image.isValid {
            qrImage = image
            return
        }
        if let link = AppDownloads.shortLink(server: server, .android) {
            qrImage = Self.localQR(link.absoluteString)
        }
    }

    nonisolated static func localQR(_ text: String) -> NSImage? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)) else { return nil }
        let rep = NSCIImageRep(ciImage: output)
        let image = NSImage(size: rep.size)
        image.addRepresentation(rep)
        return image
    }

    func download(_ row: AppDownloadRow) {
        guard let asset = row.asset, AppDownloads.isTrusted(asset.url), let url = URL(string: asset.url) else { return }
        if case .running = transfers[row.platform] { return }
        let platform = row.platform
        let name = asset.name
        transfers[platform] = .running(0)
        let task = Self.fetch(url, name: name, progress: { [weak self] fraction in
            Task { @MainActor in
                guard let self, case .running = self.transfers[platform] else { return }
                self.transfers[platform] = .running(fraction)
            }
        }, done: { [weak self] result in
            Task { @MainActor in self?.finish(platform, result) }
        })
        tasks[platform] = task
        task.resume()
    }

    /// Downloads `url` and moves it into Downloads (never over an existing file).
    nonisolated private static func fetch(_ url: URL, name: String, progress: @escaping @Sendable (Double) -> Void,
                                          done: @escaping @Sendable (Result<URL, Error>) -> Void) -> URLSessionDownloadTask {
        var observation: NSKeyValueObservation?
        let task = URLSession.shared.downloadTask(with: url) { file, response, error in
            observation?.invalidate()
            if let error { done(.failure(error)); return }
            guard let file, (response as? HTTPURLResponse)?.statusCode == 200 else {
                done(.failure(URLError(.badServerResponse))); return
            }
            // The system removes `file` when this returns: move it first.
            do {
                let folder = try FileManager.default.url(for: .downloadsDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
                let target = AppDownloads.destination(folder: folder, name: name) { FileManager.default.fileExists(atPath: $0.path) }
                try FileManager.default.moveItem(at: file, to: target)
                done(.success(target))
            } catch {
                done(.failure(error))
            }
        }
        observation = task.progress.observe(\.fractionCompleted) { value, _ in progress(value.fractionCompleted) }
        return task
    }

    private func finish(_ platform: DownloadPlatform, _ result: Result<URL, Error>) {
        tasks[platform] = nil
        switch result {
        case .success(let file): transfers[platform] = .done(file)
        case .failure(let error):
            if (error as? URLError)?.code == .cancelled { transfers[platform] = nil; return }
            transfers[platform] = .failed(error.localizedDescription)
        }
    }

    func cancel(_ platform: DownloadPlatform) {
        tasks[platform]?.cancel()
        tasks[platform] = nil
        transfers[platform] = nil
    }

    func stop() {
        for task in tasks.values { task.cancel() }
        tasks = [:]
    }
}

// MARK: - view

struct AppDownloadsView: View {
    @ObservedObject var model: AppDownloadsModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(L.t("WECOMMANDER uygulamalarını buradan indir; web sitesine gitmen gerekmez."))
                .font(.callout).foregroundStyle(.secondary)
                .padding(.horizontal, 20).padding(.vertical, 12)
            Divider()
            content
        }
        .frame(minWidth: 520, minHeight: 400)
    }

    @ViewBuilder private var content: some View {
        switch model.phase {
        case .loading:
            VStack { Spacer(); ProgressView(L.t("İndirme bilgisi alınıyor…")); Spacer() }.frame(maxWidth: .infinity)
        case .failed:
            message(L.t("İndirme bilgisi alınamadı"), icon: "exclamationmark.triangle")
        case .unavailable:
            message(L.t("Şu an indirilebilir bir sürüm yok."), icon: "shippingbox")
        case .ready(let rows):
            ScrollView {
                VStack(spacing: 12) {
                    ForEach(rows) { row in
                        AppDownloadRowView(model: model, row: row)
                    }
                }
                .padding(20)
            }
        }
    }

    private func message(_ text: String, icon: String) -> some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: icon).font(.largeTitle).foregroundStyle(.secondary)
            Text(text).font(.headline)
            Button(L.t("Yeniden dene")) { Task { await model.load() } }
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

private struct AppDownloadRowView: View {
    @ObservedObject var model: AppDownloadsModel
    let row: AppDownloadRow

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: AppDownloads.symbol(row.platform))
                    .font(.title2).frame(width: 32).foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(row.title).font(.headline)
                        if row.isThisDevice {
                            Text(L.t("Bu cihaz"))
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 6).padding(.vertical, 1)
                                .background(Capsule().fill(Color.accentColor.opacity(0.18)))
                        }
                    }
                    if let asset = row.asset {
                        Text(details(asset)).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    if !row.versionLine.isEmpty {
                        Text(row.versionLine).font(.callout)
                    }
                    if let note = row.note {
                        Text(note).font(.callout).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 8)
                actions
            }
            if row.platform == .android, row.asset != nil {
                qr
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.secondary.opacity(0.2)))
    }

    private func details(_ asset: AppDownloadAsset) -> String {
        [asset.name, AppDownloads.sizeText(asset.size), row.releaseTag ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    @ViewBuilder private var actions: some View {
        if row.asset != nil {
            VStack(alignment: .trailing, spacing: 6) {
                switch model.transfers[row.platform] {
                case .running(let fraction):
                    ProgressView(value: min(max(fraction, 0), 1)).frame(width: 140)
                    HStack(spacing: 6) {
                        Text(AppDownloads.progressText(fraction)).font(.caption).monospacedDigit()
                        Button(L.t("Vazgeç")) { model.cancel(row.platform) }.controlSize(.small)
                    }
                case .done(let file):
                    Button(L.t("Klasörde göster")) { NSWorkspace.shared.activateFileViewerSelecting([file]) }
                    Text(L.f("İndirildi: {0}", file.lastPathComponent)).font(.caption).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle).frame(maxWidth: 200, alignment: .trailing)
                case .failed(let reason):
                    Button(L.t("İndir")) { model.download(row) }
                    Text(L.f("İndirilemedi: {0}", reason)).font(.caption).foregroundStyle(.red)
                        .lineLimit(2).frame(maxWidth: 200, alignment: .trailing)
                case nil:
                    Button(L.t("İndir")) { model.download(row) }.buttonStyle(.borderedProminent)
                }
            }
        }
    }

    private var qr: some View {
        HStack(alignment: .center, spacing: 14) {
            Group {
                if let image = model.qrImage {
                    Image(nsImage: image).resizable().interpolation(.none).scaledToFit()
                } else {
                    ProgressView()
                }
            }
            .frame(width: 132, height: 132)
            .padding(6)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.white))
            VStack(alignment: .leading, spacing: 4) {
                Text(L.t("Telefonun kamerasıyla tara; Android uygulaması iner.")).font(.callout)
                if let link = AppDownloads.shortLink(server: model.server, .android) {
                    Text(link.absoluteString).font(.callout.monospaced()).textSelection(.enabled)
                }
            }
        }
        .padding(.leading, 44)
    }
}
