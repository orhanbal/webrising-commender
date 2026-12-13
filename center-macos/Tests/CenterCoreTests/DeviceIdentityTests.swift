import Foundation
import XCTest
@testable import CenterCore

/// docs/DEVICE_IDENTITY.md: an old record of a re-enrolled machine and a long-offline device
/// never show a "waiting for the update" bar.
final class DeviceIdentityTests: XCTestCase {
    override func tearDown() { L.use("tr") }

    private let now = GatewayDates.parse("2026-12-13T12:00:00Z")!
    private let waiting = DeviceUpdateProgress(stage: "waiting_app", percent: 5, startedAt: "2026-12-13T11:00:00Z")

    func testOfflineTooLongAfterTenMinutes() {
        XCTAssertFalse(DeviceIdentity.offlineTooLong(online: true, lastSeenAt: nil, now: now))
        XCTAssertFalse(DeviceIdentity.offlineTooLong(online: false, lastSeenAt: "2026-12-13T11:55:00Z", now: now))
        XCTAssertTrue(DeviceIdentity.offlineTooLong(online: false, lastSeenAt: "2026-12-13T11:49:00.000Z", now: now))
        XCTAssertTrue(DeviceIdentity.offlineTooLong(online: false, lastSeenAt: nil, now: now))
    }

    func testShown() {
        let longAgo = "2026-12-10T10:00:00Z"
        XCTAssertEqual(DeviceIdentity.shown(supersededBy: "new", updateOffline: true, progress: waiting,
                                            online: false, lastSeenAt: longAgo, now: now), .superseded)
        // An older server still sends the running stage; a newer one sends updateOffline.
        XCTAssertEqual(DeviceIdentity.shown(supersededBy: nil, updateOffline: false, progress: waiting,
                                            online: false, lastSeenAt: longAgo, now: now), .offlineWaiting)
        XCTAssertEqual(DeviceIdentity.shown(supersededBy: nil, updateOffline: true, progress: nil,
                                            online: false, lastSeenAt: longAgo, now: now), .offlineWaiting)
        XCTAssertEqual(DeviceIdentity.shown(supersededBy: nil, updateOffline: false, progress: waiting,
                                            online: true, lastSeenAt: nil, now: now), .normal(waiting))
        let failed = DeviceUpdateProgress(stage: "failed", message: "timeout")
        XCTAssertEqual(DeviceIdentity.shown(supersededBy: nil, updateOffline: false, progress: failed,
                                            online: false, lastSeenAt: longAgo, now: now), .normal(failed))
    }

    func testDecodesTheNewFields() throws {
        let device = try GatewayDates.decoder().decode(Device.self, from: Data(
            #"{"id":"a","name":"PC","last_seen_at":"2026-12-10T10:00:00Z","supersededBy":"b","updateOffline":true}"#.utf8))
        XCTAssertEqual(device.supersededBy, "b")
        XCTAssertTrue(device.updateOffline)
        XCTAssertEqual(device.lastSeenAt, "2026-12-10T10:00:00Z")
        let older = try GatewayDates.decoder().decode(Device.self, from: Data(#"{"id":"a","name":"PC","supersededBy":null}"#.utf8))
        XCTAssertNil(older.supersededBy)
        XCTAssertFalse(older.updateOffline)
        let item = try JSONDecoder().decode(FleetItem.self, from: Data(
            #"{"id":"a","name":"PC","online":false,"supersededBy":"b","updateOffline":true}"#.utf8))
        XCTAssertEqual(item.supersededBy, "b")
        XCTAssertTrue(item.updateOffline)
    }

    func testTexts() {
        L.use("tr")
        XCTAssertEqual(DeviceIdentity.supersededText, "Bu cihaz yeniden kaydedilmiş — eski kayıt")
        XCTAssertEqual(DeviceIdentity.removeButton, "Eski kaydı kaldır")
        XCTAssertEqual(DeviceIdentity.removeTitle("PC"), "PC eski kaydı kaldırılsın mı?")
        XCTAssertEqual(DeviceIdentity.removeErrorText(GatewayError(.http, 409, "device_online", "x")),
                       "Bu cihaz yeniden bağlandı; kaldırılmadı.")
        L.use("en")
        XCTAssertEqual(DeviceIdentity.offlineUpdateText, "Offline — the update will run when it connects")
    }
}
