import Foundation
import XCTest
@testable import CenterCore

/// docs/DEVICE_PRESENCE.md: "booted" reads as on, no one signed in, with the helper's numbers.
final class DevicePresenceTests: XCTestCase {
    override func tearDown() { L.use("tr") }

    private let now = GatewayDates.parse("2026-12-14T12:37:00Z")!
    private let booted = #"""
        {"id":"a","name":"PC","online":false,"status":"offline","state":"booted",
         "presence":{"at":"2026-12-14T12:36:30.000Z","bootedAt":"2026-12-14T11:54:00.000Z",
           "metrics":{"cpuPercent":7.5,"memUsedBytes":4000000000,"memTotalBytes":16000000000,
             "disks":[{"mount":"C:\\","usedBytes":120000000000,"totalBytes":500000000000},
                      {"mount":"D:\\","usedBytes":900,"totalBytes":1000}]}}}
        """#

    func testStateIsDerivedForOlderGatewaysAndConnectedWins() {
        XCTAssertEqual(DevicePresence.state(online: true, raw: nil), "online")
        XCTAssertEqual(DevicePresence.state(online: false, raw: nil), "offline")
        XCTAssertEqual(DevicePresence.state(online: false, raw: "booted"), "booted")
        XCTAssertEqual(DevicePresence.state(online: true, raw: "booted"), "online")
        XCTAssertEqual(DevicePresence.state(online: false, raw: "later"), "offline")
    }

    func testDeviceDecodesStateAndPresence() throws {
        let device = try GatewayDates.decoder().decode(Device.self, from: Data(booted.utf8))
        XCTAssertTrue(device.isBooted)
        XCTAssertEqual(device.presence?.bootedAt, "2026-12-14T11:54:00.000Z")
        let metrics = try XCTUnwrap(device.presence?.metrics)
        XCTAssertEqual(metrics.cpuPercent, 7.5)
        XCTAssertEqual(metrics.disks.count, 2)
        XCTAssertEqual(try XCTUnwrap(metrics.memoryPercent), 25, accuracy: 0.001)
        XCTAssertEqual(metrics.fullestDisk?.mount, "D:\\")
        XCTAssertEqual(try XCTUnwrap(metrics.fullestDisk?.percent), 90, accuracy: 0.001)
        let older = try GatewayDates.decoder().decode(Device.self, from: Data(#"{"id":"b","name":"Old","online":false}"#.utf8))
        XCTAssertFalse(older.isBooted)
        XCTAssertNil(older.presence)
        XCTAssertEqual(older.state, "offline")
    }

    func testFleetItemStaysOfflineButReadsAsBooted() throws {
        let item = try JSONDecoder().decode(FleetItem.self, from: Data(booted.utf8))
        XCTAssertEqual(item.status, .offline)
        XCTAssertTrue(item.isBooted)
        L.use("tr")
        let text = item.statusText(now: now)
        XCTAssertTrue(text.hasPrefix("Açık, oturum açılmadı · Açılış: 43 dk önce · CPU "), text)
        XCTAssertTrue(text.contains("Bellek "), text)
        XCTAssertTrue(text.hasSuffix("(D:\\)"), text)
        let ssh = try JSONDecoder().decode(FleetItem.self, from: Data(
            #"{"id":"s","name":"web","kind":"ssh","online":false,"state":"booted"}"#.utf8))
        XCTAssertFalse(ssh.isBooted)
        let made = FleetItem(id: "c", name: "PC", online: false, state: "booted", presence: PresenceInfo())
        XCTAssertTrue(made.isBooted)
        XCTAssertEqual(made.statusText(now: now), "Açık, oturum açılmadı")
    }

    func testTexts() {
        L.use("tr")
        XCTAssertEqual(DevicePresence.label, "Açık, oturum açılmadı")
        XCTAssertEqual(DevicePresence.summary(nil, now: now), "")
        XCTAssertTrue(DevicePresence.banner.contains("oturum açılınca"))
        L.use("en")
        XCTAssertEqual(DevicePresence.label, "On, no one signed in")
    }
}
