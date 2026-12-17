import XCTest
@testable import CenterCore

/// Same cases as center-windows/Core.Tests/AgentDevicesTests.cs.
final class AgentDevicesTests: XCTestCase {
    private func devices(_ json: String) throws -> [Device] {
        try JSONDecoder().decode([Device].self, from: Data(json.utf8))
    }

    private func host(_ label: String, _ address: String, _ proto: String = "ssh") throws -> CoreHost {
        let json = #"{"id":"h","label":"\#(label)","target":"root@\#(address)","authKind":"key","savedSecret":false,"host":"\#(address)","protocol":"\#(proto)"}"#
        return try JSONDecoder().decode(CoreHost.self, from: Data(json.utf8))
    }

    func testOnlineDevicesComeFirstAndRevokedOnesAreHidden() throws {
        let list = try devices(#"[{"id":"1","name":"venture","platform":"windows","online":false},{"id":"2","name":"Ubuntu Server","platform":"linux","online":true},{"id":"3","name":"content","platform":"windows","online":true},{"id":"4","name":"old","platform":"linux","online":true,"revoked_at":0}]"#)
        XCTAssertEqual(AgentDevices.visible(list, query: "").map(\.name), ["content", "Ubuntu Server", "venture"])
    }

    func testSearchMatchesNameHostNameAndPlatform() throws {
        let all = try devices(#"[{"id":"1","name":"venture","platform":"windows","online":true},{"id":"2","name":"web","platform":"linux","online":true,"hostname":"web-01.example.com"},{"id":"3","name":"MacOS","platform":"darwin","online":true}]"#)
        XCTAssertEqual(AgentDevices.visible(all, query: "web-01").map(\.name), ["web"])
        XCTAssertEqual(AgentDevices.visible(all, query: "WINDOWS").map(\.name), ["venture"])
        XCTAssertEqual(AgentDevices.visible(all, query: "macos").map(\.name), ["MacOS"])
        XCTAssertTrue(AgentDevices.visible(all, query: "nothing").isEmpty)
    }

    func testPlatformNamesAndPrefilledAddress() throws {
        XCTAssertEqual(AgentDevices.platformName("linux"), "Linux")
        XCTAssertEqual(AgentDevices.platformName("darwin"), "macOS")
        XCTAssertEqual(AgentDevices.platformName("windows"), "Windows")
        XCTAssertEqual(AgentDevices.platformIcon("windows"), .osWindows)
        XCTAssertEqual(AgentDevices.platformIcon("darwin"), .osApple)
        XCTAssertEqual(AgentDevices.platformIcon("linux"), .osLinux)
        XCTAssertNil(AgentDevices.platformIcon("freebsd"))
        XCTAssertEqual(AgentDevices.platformLogo("linux")?.map(\.icon), [.osLinux, .osLinuxLight, .osLinuxAccent])
        XCTAssertEqual(AgentDevices.platformLogo("windows")?.first, LogoLayer(icon: .osWindowsLogo, bold: false, rgb: 0x7CDCFF, rgbEnd: 0x0A9BFF))
        XCTAssertEqual(AgentDevices.platformLogo("darwin")?.first?.icon, .osAppleLogo)
        XCTAssertNil(AgentDevices.platformLogo("freebsd"))
        XCTAssertEqual(AgentDevices.platformName("freebsd"), "freebsd")
        let list = try devices(#"[{"id":"1","name":"web","platform":"linux","hostname":" web-01.example.com "},{"id":"2","name":"Ubuntu Server","platform":"linux"}]"#)
        XCTAssertEqual(AgentDevices.address(list[0]), "web-01.example.com")
        XCTAssertEqual(AgentDevices.address(list[1]), "Ubuntu Server")
    }

    func testASavedSshHostIsRecognisedByAddressShortNameOrLabel() throws {
        let device = try devices(#"[{"id":"1","name":"web","platform":"linux","hostname":"web-01.example.com"}]"#)[0]
        XCTAssertTrue(AgentDevices.hasSavedHost(device, hosts: [try host("Prod", "web-01.example.com")]))
        XCTAssertTrue(AgentDevices.hasSavedHost(device, hosts: [try host("Prod", "web-01")]))
        XCTAssertTrue(AgentDevices.hasSavedHost(device, hosts: [try host("web", "10.0.0.5")]))
        XCTAssertFalse(AgentDevices.hasSavedHost(device, hosts: [try host("db", "db.example.com")]))
        XCTAssertFalse(AgentDevices.hasSavedHost(device, hosts: [try host("web", "web.example.com", "telnet")]))
        let ten = try devices(#"[{"id":"2","name":"10","platform":"linux"}]"#)[0]
        XCTAssertFalse(AgentDevices.hasSavedHost(ten, hosts: [try host("x", "10.0.0.5")]))
    }
}
