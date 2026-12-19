import Foundation
import XCTest
@testable import CenterCore

/// "Uygulamaları indir" (shared with the iPhone app): reading
/// /api/public/downloads, the platforms, sizes, rows, links and file names.
final class AppDownloadsTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private static let base = "https://github.com/orhanbal/webrising-commender/releases/download/"

    private static let sample = """
    {"available":true,"releaseUrl":"https://github.com/orhanbal/webrising-commender/releases/tag/ubuntu-preview-412",
     "tagName":"ubuntu-preview-412","macosBuild":60,
     "assets":[
      {"name":"WECOMMANDER-Center-windows-x64.zip","size":47400000,"url":"\(base)ubuntu-preview-412/WECOMMANDER-Center-windows-x64.zip","platform":"windows"},
      {"name":"WECOMMANDER-Center-macos.zip","size":31457280,"url":"\(base)macos-preview-60/WECOMMANDER-Center-macos.zip","platform":"macos"},
      {"name":"wecommander-agent_1.0.412_amd64.deb","size":9000000,"url":"\(base)ubuntu-preview-412/wecommander-agent_1.0.412_amd64.deb","platform":"linux"},
      {"name":"WECOMMANDER-android.apk","size":12000000,"url":"\(base)ubuntu-preview-412/WECOMMANDER-android.apk","platform":"android"},
      {"name":"second.apk","size":1,"url":"\(base)ubuntu-preview-411/second.apk","platform":"android"},
      {"name":"evil.zip","size":1,"url":"https://example.com/evil.zip","platform":"windows"},
      {"name":"x.ipa","size":1,"url":"\(base)x/x.ipa","platform":"ios"},
      {"name":"y.bin","size":1,"url":"\(base)x/y.bin","platform":"solaris"}
     ]}
    """

    private func sampleInfo() throws -> AppDownloadsInfo {
        try XCTUnwrap(AppDownloads.parse(data: Data(Self.sample.utf8)))
    }

    func testParsesThePublishedPackages() throws {
        let info = try sampleInfo()
        XCTAssertTrue(info.available)
        XCTAssertEqual(info.tagName, "ubuntu-preview-412")
        XCTAssertEqual(info.macosBuild, 60)
        XCTAssertEqual(info.assets.map(\.platform), [.windows, .macos, .linux, .android])
        XCTAssertEqual(info.asset(.windows)?.size, 47_400_000)
        XCTAssertEqual(info.asset(.android)?.name, "WECOMMANDER-android.apk", "the first package of a platform wins")
        XCTAssertNil(info.asset(.ios))
        XCTAssertFalse(info.assets.contains { $0.url.contains("example.com") }, "only the repository's releases")
    }

    func testRefusesOtherShapes() {
        XCTAssertNil(AppDownloads.parse(nil))
        XCTAssertNil(AppDownloads.parse([1, 2] as [Any]))
        XCTAssertNil(AppDownloads.parse(["assets": [Any]()] as [String: Any]))
        XCTAssertNil(AppDownloads.parse(data: Data("not json".utf8)))
        let none = AppDownloads.parse(["available": false, "releaseUrl": "x", "tagName": NSNull(), "assets": [Any]()] as [String: Any])
        XCTAssertEqual(none?.available, false)
        XCTAssertNil(none?.tagName)
        XCTAssertNil(none?.macosBuild)
        let empty = AppDownloads.parse(["available": true, "assets": [["name": "a.zip", "url": "https://example.com/a.zip", "platform": "windows"]]] as [String: Any])
        XCTAssertEqual(empty?.available, false, "nothing usable is not available")
        let noSize = AppDownloads.parse(["available": true, "assets": [["name": "a.zip", "url": Self.base + "t/a.zip", "platform": "WINDOWS"]]] as [String: Any])
        XCTAssertEqual(noSize?.asset(.windows)?.size, 0)
    }

    func testPlatformsAndTrust() {
        XCTAssertEqual(AppDownloads.platformOf("android"), .android)
        XCTAssertEqual(AppDownloads.platformOf("MacOS"), .macos)
        XCTAssertNil(AppDownloads.platformOf("solaris"))
        XCTAssertEqual(DownloadPlatform.allCases, [.windows, .macos, .linux, .android, .ios])
        XCTAssertTrue(AppDownloads.isTrusted(Self.base + "ubuntu-preview-1/a.zip"))
        XCTAssertTrue(AppDownloads.isTrusted("https://github.com/orhanbal/wecommander-releases/releases/download/ubuntu-preview-1/a.zip"))
        XCTAssertFalse(AppDownloads.isTrusted("http://github.com/orhanbal/webrising-commender/releases/download/a.zip"))
        XCTAssertFalse(AppDownloads.isTrusted("https://github.com/someone/else/releases/download/a.zip"))
        XCTAssertFalse(AppDownloads.isTrusted(Self.base + "../../evil"))
        XCTAssertEqual(AppDownloads.title(.windows), "Windows — Yönetim Merkezi")
        XCTAssertEqual(AppDownloads.title(.linux), "Linux — ajan")
    }

    func testSizesInMegabytes() {
        XCTAssertEqual(AppDownloads.sizeText(0), "")
        XCTAssertEqual(AppDownloads.sizeText(-5), "")
        XCTAssertEqual(AppDownloads.sizeText(47_400_000), "45,2 MB")
        XCTAssertEqual(AppDownloads.sizeText(1_048_576), "1 MB")
        XCTAssertEqual(AppDownloads.sizeText(500), "0,1 MB")
        L.use("en")
        XCTAssertEqual(AppDownloads.sizeText(47_400_000), "45.2 MB")
    }

    func testRowsOnTheMac() throws {
        let rows = AppDownloads.rows(try sampleInfo(), thisDevice: .macos, installedVersion: "1.0.58")
        XCTAssertEqual(rows.map(\.platform), [.windows, .macos, .linux, .android, .ios])
        XCTAssertEqual(rows.filter(\.isThisDevice).map(\.platform), [.macos])
        let mac = rows[1]
        XCTAssertEqual(mac.releaseTag, "macos-preview-60")
        XCTAssertEqual(mac.versionLine, "Yüklü: 1.0.58 · En yeni: 1.0.60")
        XCTAssertNil(mac.note)
        XCTAssertEqual(rows[0].releaseTag, "ubuntu-preview-412")
        XCTAssertEqual(rows[0].versionLine, "")
        let ios = rows[4]
        XCTAssertNil(ios.asset)
        XCTAssertNil(ios.releaseTag)
        XCTAssertEqual(ios.note, "App Store'a yakında; şimdilik Mac'te Xcode ile kurulur")

        let current = AppDownloads.rows(try sampleInfo(), thisDevice: .macos, installedVersion: "1.0.60")
        XCTAssertEqual(current[1].versionLine, "Yüklü: 1.0.60 (güncel)")
        let dev = AppDownloads.rows(try sampleInfo(), thisDevice: .macos, installedVersion: nil)
        XCTAssertEqual(dev[1].versionLine, "")
    }

    func testRowsOnTheIPhoneAndMissingPackages() {
        let info = AppDownloadsInfo(available: true, tagName: "ubuntu-preview-9",
                                    assets: [AppDownloadAsset(name: "a.apk", size: 10, url: Self.base + "t/a.apk", platform: .android)])
        let rows = AppDownloads.rows(info, thisDevice: .ios, installedVersion: "1.0.3")
        XCTAssertEqual(rows.filter(\.isThisDevice).map(\.platform), [.ios])
        XCTAssertEqual(rows[4].versionLine, "Yüklü: 1.0.3")
        XCTAssertEqual(rows[1].versionLine, "")
        XCTAssertNil(rows[1].releaseTag, "no macOS build known")
        XCTAssertEqual(rows[2].note, "Bu paket şu an yayımlanmış değil.")
        XCTAssertNil(rows[3].note)
    }

    func testScreenStates() throws {
        XCTAssertEqual(AppDownloads.phase(nil, thisDevice: .macos, installedVersion: nil), .failed)
        XCTAssertEqual(AppDownloads.phase(AppDownloadsInfo(available: false), thisDevice: .macos, installedVersion: nil), .unavailable)
        guard case .ready(let rows) = AppDownloads.phase(try sampleInfo(), thisDevice: .ios, installedVersion: nil) else {
            return XCTFail("ready expected")
        }
        XCTAssertEqual(rows.count, 5)
        L.use("en")
        XCTAssertEqual(AppDownloads.screenTitle, "Download the apps")
        XCTAssertEqual(AppDownloads.title(.windows), "Windows — Management Center")
    }

    func testShortLinkAndQRCode() {
        XCTAssertEqual(AppDownloads.shortLink(server: "https://wecommander.app/", .android)?.absoluteString,
                       "https://wecommander.app/download/android")
        XCTAssertEqual(AppDownloads.qrURL(server: "https://wecommander.app", .android)?.absoluteString,
                       "https://wecommander.app/api/public/download-qr/android.svg")
        XCTAssertNil(AppDownloads.shortLink(server: "https://wecommander.app", .ios))
        XCTAssertNil(AppDownloads.qrURL(server: "https://wecommander.app", .ios))
        XCTAssertTrue(AppDownloads.looksLikeSVG(Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)))
        XCTAssertTrue(AppDownloads.looksLikeSVG(Data("<?xml version=\"1.0\"?>\n<svg></svg>".utf8)))
        XCTAssertFalse(AppDownloads.looksLikeSVG(Data("<html>login</html>".utf8)))
        XCTAssertFalse(AppDownloads.looksLikeSVG(Data()))
    }

    func testSavedFileNamesNeverOverwrite() {
        XCTAssertEqual(AppDownloads.safeFileName("WECOMMANDER-android.apk"), "WECOMMANDER-android.apk")
        XCTAssertEqual(AppDownloads.safeFileName("../../etc/passwd"), "passwd")
        XCTAssertEqual(AppDownloads.safeFileName(".hidden"), "hidden")
        XCTAssertEqual(AppDownloads.safeFileName(""), "WECOMMANDER-download")
        XCTAssertEqual(AppDownloads.safeFileName("a:b.zip"), "a_b.zip")
        let folder = URL(fileURLWithPath: "/Users/me/Downloads")
        XCTAssertEqual(AppDownloads.destination(folder: folder, name: "a.zip") { _ in false }.lastPathComponent, "a.zip")
        let taken: Set<String> = ["a.zip", "a (2).zip"]
        XCTAssertEqual(AppDownloads.destination(folder: folder, name: "a.zip") { taken.contains($0.lastPathComponent) }.lastPathComponent,
                       "a (3).zip")
        XCTAssertEqual(AppDownloads.destination(folder: folder, name: "README") { $0.lastPathComponent == "README" }.lastPathComponent,
                       "README (2)")
    }

    func testProgressText() {
        XCTAssertEqual(AppDownloads.progressText(0.429), "İndiriliyor… %42")
        XCTAssertEqual(AppDownloads.progressText(2), "İndiriliyor… %100")
        XCTAssertEqual(AppDownloads.progressText(.nan), "İndiriliyor… %0")
        L.use("en")
        XCTAssertEqual(AppDownloads.progressText(0.5), "Downloading… 50%")
    }

    func testTheClientReadsThePublicListWithoutSignIn() async throws {
        let transport = FakeTransport { _ in (200, Self.sample) }
        let info = try await GatewayClient(baseURL: "https://wecommander.app/", transport: transport).downloads()
        XCTAssertEqual(info.assets.count, 4)
        XCTAssertEqual(transport.calls.first?.method, "GET")
        XCTAssertEqual(transport.calls.first?.path, "/api/public/downloads")
        XCTAssertNil(transport.calls.first?.auth)

        let broken = FakeTransport { _ in (200, "{\"hello\":1}") }
        do {
            _ = try await GatewayClient(baseURL: "https://wecommander.app", transport: broken).downloads()
            XCTFail("expected an error")
        } catch let error as GatewayError {
            XCTAssertEqual(error.code, "bad_response")
        }
    }
}
