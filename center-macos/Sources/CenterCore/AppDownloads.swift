import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// "Uygulamaları indir": every WECOMMANDER app lists the other apps' packages
// itself, so nobody has to go to the website. The list comes from the
// gateway's GET /api/public/downloads (verified GitHub release assets, no
// sign-in); the QR code for the phone from GET /api/public/download-qr/<p>.svg,
// which encodes the short <server>/download/<p> link. Foundation only: this
// file is also compiled into the iPhone app.

/// The platforms shown, in screen order. iOS has no downloadable build yet.
public enum DownloadPlatform: String, CaseIterable, Sendable {
    case windows, macos, linux, android, ios
}

/// One published package, as /api/public/downloads sends it under `assets`.
public struct AppDownloadAsset: Equatable, Sendable {
    public let name: String
    /// Bytes; 0 when the server did not know it.
    public let size: Int64
    public let url: String
    public let platform: DownloadPlatform

    public init(name: String, size: Int64, url: String, platform: DownloadPlatform) {
        self.name = name; self.size = size; self.url = url; self.platform = platform
    }
}

/// The answer of GET /api/public/downloads.
public struct AppDownloadsInfo: Equatable, Sendable {
    /// false: nothing is published (or GitHub could not be read); the screen says so.
    public let available: Bool
    public let releaseUrl: String
    /// The release of the Windows app, the Linux agent and the Android app (ubuntu-preview-N).
    public let tagName: String?
    public let assets: [AppDownloadAsset]
    /// The newest macos-preview-N build: the Mac app numbers its own builds.
    public let macosBuild: Int?

    public init(available: Bool, releaseUrl: String = "", tagName: String? = nil, assets: [AppDownloadAsset] = [],
                macosBuild: Int? = nil) {
        self.available = available; self.releaseUrl = releaseUrl; self.tagName = tagName; self.assets = assets
        self.macosBuild = macosBuild
    }

    public func asset(_ platform: DownloadPlatform) -> AppDownloadAsset? {
        assets.first { $0.platform == platform }
    }
}

/// One line of the screen.
public struct AppDownloadRow: Equatable, Sendable, Identifiable {
    public var id: String { platform.rawValue }
    public let platform: DownloadPlatform
    /// "Windows — Yönetim Merkezi".
    public let title: String
    /// nil: nothing to download for this platform (iOS, or not published).
    public let asset: AppDownloadAsset?
    /// "macos-preview-60" / "ubuntu-preview-412"; nil when not known.
    public let releaseTag: String?
    /// The app runs on this platform ("Bu cihaz").
    public let isThisDevice: Bool
    /// "Yüklü: 1.0.58 · En yeni: 1.0.60" on this device's row when the app knows its version; "" otherwise.
    public let versionLine: String
    /// A note instead of a button (iOS, or a package that is not published).
    public let note: String?
}

public enum AppDownloads {
    /// Every package is a GitHub release asset of the releases repository; the apps download nothing else.
    public static let trustedPrefix = "https://github.com/\(AgentUpdate.releasesRepo)/releases/download/"
    /// Where the releases were before the code repository was made private; the
    /// server lists them from there until then, so they stay trusted.
    public static let legacyTrustedPrefix = "https://github.com/orhanbal/webrising-commender/releases/download/"

    /// The screen's states.
    public enum Phase: Equatable, Sendable {
        case loading
        case failed
        case unavailable
        case ready([AppDownloadRow])
    }

    // MARK: parsing

    /// Reads /api/public/downloads; nil when the answer is not that shape. Assets
    /// of an unknown platform, without a name or from anywhere but the
    /// repository's releases are left out.
    public static func parse(_ json: Any?) -> AppDownloadsInfo? {
        guard let o = json as? [String: Any], let available = o["available"] as? Bool else { return nil }
        var assets: [AppDownloadAsset] = []
        for raw in (o["assets"] as? [Any]) ?? [] {
            guard let a = raw as? [String: Any],
                  let name = a["name"] as? String, !name.isEmpty,
                  let url = a["url"] as? String, isTrusted(url),
                  let platform = (a["platform"] as? String).flatMap(platformOf),
                  platform != .ios,
                  !assets.contains(where: { $0.platform == platform }) else { continue }
            let size = (a["size"] as? NSNumber).map { max(0, $0.int64Value) } ?? 0
            assets.append(AppDownloadAsset(name: name, size: size, url: url, platform: platform))
        }
        let tag = (o["tagName"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let build = (o["macosBuild"] as? NSNumber).map { $0.intValue }.flatMap { $0 > 0 ? $0 : nil }
        return AppDownloadsInfo(available: available && !assets.isEmpty, releaseUrl: o["releaseUrl"] as? String ?? "",
                                tagName: tag, assets: assets, macosBuild: build)
    }

    public static func parse(data: Data) -> AppDownloadsInfo? {
        parse(try? JSONSerialization.jsonObject(with: data))
    }

    /// The server's platform name; nil for one this app does not know.
    public static func platformOf(_ value: String) -> DownloadPlatform? {
        DownloadPlatform(rawValue: value.lowercased())
    }

    public static func isTrusted(_ url: String) -> Bool {
        (url.hasPrefix(trustedPrefix) || url.hasPrefix(legacyTrustedPrefix)) && !url.contains("..") && URL(string: url) != nil
    }

    // MARK: texts

    public static var screenTitle: String { L.t("Uygulamaları indir") }

    public static func title(_ platform: DownloadPlatform) -> String {
        switch platform {
        case .windows: return L.t("Windows — Yönetim Merkezi")
        case .macos: return L.t("macOS — Yönetim Merkezi")
        case .linux: return L.t("Linux — ajan")
        case .android: return L.t("Android")
        case .ios: return L.t("iPhone (iOS)")
        }
    }

    /// The SF Symbol of each row (both apps use SF Symbols).
    public static func symbol(_ platform: DownloadPlatform) -> String {
        switch platform {
        case .windows: return "pc"
        case .macos: return "laptopcomputer"
        case .linux: return "server.rack"
        case .android: return "candybarphone"
        case .ios: return "iphone"
        }
    }

    /// "45,2 MB" (1 MB = 1 048 576 bytes, as the other apps count it); "" when not known.
    public static func sizeText(_ bytes: Int64) -> String {
        guard bytes > 0 else { return "" }
        let mb = Double(bytes) / 1_048_576
        return L.f("{0} MB", Sizes.number(max(mb, 0.1), digits: 1))
    }

    /// The release a platform's package comes from.
    public static func releaseTag(_ platform: DownloadPlatform, _ info: AppDownloadsInfo) -> String? {
        switch platform {
        case .macos: return info.macosBuild.map { "macos-preview-\($0)" }
        case .ios: return nil
        default: return info.tagName
        }
    }

    /// "Yüklü: 1.0.58 · En yeni: 1.0.60", "Yüklü: 1.0.60 (güncel)" or "Yüklü: 1.0.58".
    public static func versionLine(installed: String?, latest: String?, upToDate: Bool?) -> String {
        guard let installed, !installed.isEmpty else { return "" }
        if let latest, !latest.isEmpty, upToDate != true { return L.f("Yüklü: {0} · En yeni: {1}", installed, latest) }
        if upToDate == true { return L.f("Yüklü: {0} (güncel)", installed) }
        return L.f("Yüklü: {0}", installed)
    }

    /// The iOS row: there is no package to download yet.
    public static var iosNote: String { L.t("App Store'a yakında; şimdilik Mac'te Xcode ile kurulur") }

    /// The rows in screen order. `installedVersion` is this app's own version
    /// ("1.0.58" on the Mac, the bundle version on the iPhone), compared with
    /// the release only on the Mac, whose builds are numbered like its release.
    public static func rows(_ info: AppDownloadsInfo, thisDevice: DownloadPlatform, installedVersion: String?) -> [AppDownloadRow] {
        DownloadPlatform.allCases.map { p in
            let asset = info.asset(p)
            var line = ""
            if p == thisDevice {
                if p == .macos {
                    let installed = AgentUpdate.build(installedVersion)
                    let latest = info.macosBuild
                    let upToDate: Bool? = (installed != nil && latest != nil) ? installed! >= latest! : nil
                    line = versionLine(installed: installedVersion, latest: latest.map(AppVersion.of), upToDate: upToDate)
                } else {
                    line = versionLine(installed: installedVersion, latest: nil, upToDate: nil)
                }
            }
            let note: String? = p == .ios ? iosNote : (asset == nil ? L.t("Bu paket şu an yayımlanmış değil.") : nil)
            return AppDownloadRow(platform: p, title: title(p), asset: asset, releaseTag: releaseTag(p, info),
                                  isThisDevice: p == thisDevice, versionLine: line, note: note)
        }
    }

    /// The screen for an answer (nil: it could not be read).
    public static func phase(_ info: AppDownloadsInfo?, thisDevice: DownloadPlatform, installedVersion: String?) -> Phase {
        guard let info else { return .failed }
        guard info.available else { return .unavailable }
        return .ready(rows(info, thisDevice: thisDevice, installedVersion: installedVersion))
    }

    // MARK: links

    /// The short link that always leads to the newest package: <server>/download/<p>.
    public static func shortLink(server: String, _ platform: DownloadPlatform) -> URL? {
        guard platform != .ios else { return nil }
        return URL(string: trimmed(server) + "/download/" + platform.rawValue)
    }

    /// The QR code (SVG) of the short link.
    public static func qrURL(server: String, _ platform: DownloadPlatform) -> URL? {
        guard platform != .ios else { return nil }
        return URL(string: trimmed(server) + "/api/public/download-qr/" + platform.rawValue + ".svg")
    }

    /// Whether a QR answer looks like an SVG image (anything else is not drawn).
    public static func looksLikeSVG(_ data: Data) -> Bool {
        let head = String(decoding: data.prefix(512), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return head.hasPrefix("<svg") || (head.hasPrefix("<?xml") && head.contains("<svg"))
    }

    private static func trimmed(_ server: String) -> String {
        var s = server.trimmingCharacters(in: .whitespaces)
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }

    // MARK: saving

    /// A safe file name for the Downloads folder: the last path part, no
    /// separators or leading dots; "WECOMMANDER-download" when nothing is left.
    public static func safeFileName(_ name: String) -> String {
        var n = (name as NSString).lastPathComponent
        n = String(n.map { "/\\:\0".contains($0) ? "_" : $0 })
        while n.hasPrefix(".") { n.removeFirst() }
        n = n.trimmingCharacters(in: .whitespacesAndNewlines)
        return n.isEmpty ? "WECOMMANDER-download" : String(n.prefix(200))
    }

    /// Where a download is saved: <folder>/<name>, or "<stem> (2).<ext>" and
    /// up when a file of that name is already there (nothing is overwritten).
    public static func destination(folder: URL, name: String, exists: (URL) -> Bool) -> URL {
        let safe = safeFileName(name)
        let first = folder.appendingPathComponent(safe)
        guard exists(first) else { return first }
        let ext = (safe as NSString).pathExtension
        let stem = (safe as NSString).deletingPathExtension
        for i in 2...999 {
            let candidate = folder.appendingPathComponent(ext.isEmpty ? "\(stem) (\(i))" : "\(stem) (\(i)).\(ext)")
            if !exists(candidate) { return candidate }
        }
        return folder.appendingPathComponent(UUID().uuidString + "-" + safe)
    }

    /// "İndiriliyor… %42".
    public static func progressText(_ fraction: Double) -> String {
        let percent = Int((min(max(fraction.isFinite ? fraction : 0, 0), 1) * 100).rounded(.down))
        return L.f("İndiriliyor… %{0}", percent)
    }
}

extension GatewayClient {
    /// GET /api/public/downloads (no sign-in): the published packages; nil when the answer is not that shape.
    public func downloads() async throws -> AppDownloadsInfo {
        let json = try await sendJSON("GET", "/api/public/downloads", token: nil, body: nil)
        guard let info = AppDownloads.parse(json) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return info
    }
}
