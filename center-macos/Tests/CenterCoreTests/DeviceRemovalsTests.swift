import Foundation
import XCTest
@testable import CenterCore

/// AI device-removal proposals in Öneriler: parsing GET /api/device-removals, the pending list, canApprove,
/// the paths, the notices of new proposals, the 409 device_online text, and "Store'da güncel".
final class DeviceRemovalsTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let pendingId = "0193b0a0-0000-7000-8000-0000000000b1"
    private let removedId = "0193b0a0-0000-7000-8000-0000000000b2"
    private let now = GatewayDates.parse("2026-12-13T12:00:00.000Z")!

    private var page: [String: Any] {
        [
            "items": [
                ["id": pendingId, "deviceId": "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "deviceName": "venture",
                 "hostname": "venture.local", "platform": "macos", "lastSeenAt": "2026-12-01T10:00:00.000Z",
                 "online": false, "reason": "Re-enrolled as a new record", "createdBy": "mcp:Claude", "state": "PROPOSED",
                 "createdAt": "2026-12-13T10:00:00.000Z", "expiresAt": "2026-12-20T10:00:00.000Z"],
                ["id": removedId, "deviceId": "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e60", "deviceName": "",
                 "hostname": "old-box", "lastSeenAt": NSNull(), "online": false, "reason": "gone", "state": "REMOVED"],
                ["id": "not-a-uuid", "deviceId": "x"],
                ["id": "0193b0a0-0000-7000-8000-0000000000b3"],
            ],
            "pendingCount": 1,
            "canApprove": true,
        ]
    }

    func testParsesThePageAndSkipsBrokenItems() {
        let parsed = DeviceRemovals.parse(page)
        XCTAssertEqual(parsed.items.map(\.id), [pendingId, removedId])
        XCTAssertEqual(parsed.pendingCount, 1)
        XCTAssertTrue(parsed.canApprove)
        XCTAssertEqual(parsed.items[0].name, "venture")
        XCTAssertEqual(parsed.items[1].name, "old-box")
        XCTAssertNil(parsed.items[1].lastSeenAt)
        XCTAssertEqual(parsed.pending(now: now).map(\.id), [pendingId])
        XCTAssertTrue(parsed.pending(now: GatewayDates.parse("2026-12-21T00:00:00.000Z")!).isEmpty)
    }

    func testWithoutCanApproveTheButtonIsHidden() {
        let parsed = DeviceRemovals.parse(["items": []])
        XCTAssertFalse(parsed.canApprove)
        XCTAssertEqual(parsed.pendingCount, 0)
        XCTAssertEqual(DeviceRemovals.parse(nil), .empty)
    }

    func testPaths() {
        XCTAssertEqual(DeviceRemovals.path(id: pendingId.uppercased(), action: "approve"),
                       "/api/device-removals/\(pendingId)/approve")
        XCTAssertEqual(DeviceRemovals.path(id: pendingId), "/api/device-removals/\(pendingId)")
        XCTAssertNil(DeviceRemovals.path(id: pendingId, action: "cancel"))
        XCTAssertNil(DeviceRemovals.path(id: "../x"))
    }

    func testFreshAnnouncesEachPendingProposalOnce() {
        let items = DeviceRemovals.parse(page).items
        XCTAssertEqual(DeviceRemovals.fresh(known: [], items: items, now: now).map(\.id), [pendingId])
        XCTAssertTrue(DeviceRemovals.fresh(known: [pendingId], items: items, now: now).isEmpty)
    }

    func testDeviceOnlineHasItsOwnText() {
        XCTAssertEqual(DeviceRemovals.errorText(GatewayError(.http, 409, "device_online", "x")),
                       "Bu cihaz yeniden bağlandı; kaldırılmadı.")
        XCTAssertEqual(DeviceRemovals.errorText(GatewayError(.http, 403, "forbidden", "x")),
                       "Kaldırmayı yalnız yönetici onaylayabilir.")
    }

    func testStoreCopyReadsUpToDateInTheStore() throws {
        let store = try GatewayDates.decoder().decode(Device.self, from: Data(
            #"{"id":"a","name":"iPhone","online":true,"update_available":false,"app_store":true}"#.utf8))
        let direct = try GatewayDates.decoder().decode(Device.self, from: Data(
            #"{"id":"b","name":"Mac","online":true,"update_available":false}"#.utf8))
        XCTAssertTrue(store.appStore)
        XCTAssertFalse(direct.appStore)
        XCTAssertEqual(FleetUpdate.upToDateText(store), "Store'da güncel")
        XCTAssertEqual(FleetUpdate.upToDateText(direct), "Güncel")
    }
}
