import Foundation
import XCTest
@testable import CenterCore

final class AutoUpdatePolicyTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func start(enabled: Bool = true, canUpdate: Bool = true, updating: Bool = false, current: Int? = 100, latest: Int? = 101,
                       idle: TimeInterval = 15 * 60, terminals: Int = 0, triedBuild: Int? = nil, triedAt: Date? = nil,
                       required: Bool = false) -> Bool {
        AutoUpdatePolicy.shouldStart(enabled: enabled, canUpdate: canUpdate, updating: updating, current: current, latest: latest,
                                     idle: idle, openTerminals: terminals, lastTriedBuild: triedBuild, lastTriedAt: triedAt, now: now,
                                     required: required)
    }

    func testARequiredUpdateSkipsTheIdleWaitAndTheSwitchButNotOpenTerminals() {
        XCTAssertTrue(start(idle: 0, required: true))
        XCTAssertTrue(start(enabled: false, idle: 0, required: true))
        XCTAssertFalse(start(terminals: 1, required: true))
        XCTAssertFalse(start(canUpdate: false, required: true))
        XCTAssertFalse(start(latest: 100, required: true))
    }

    func testANewerVersionOnAnIdleMacIsInstalled() { XCTAssertTrue(start()) }

    func testNothingHappensWhenTurnedOffOrNotPossible() {
        XCTAssertFalse(start(enabled: false))
        XCTAssertFalse(start(canUpdate: false))
        XCTAssertFalse(start(updating: true))
        XCTAssertFalse(start(current: nil))
        XCTAssertFalse(start(latest: nil))
        XCTAssertFalse(start(latest: 100))
    }

    func testItNeverCutsIntoWork() {
        XCTAssertFalse(start(idle: 9 * 60))
        XCTAssertTrue(start(idle: AutoUpdatePolicy.idleNeeded))
        XCTAssertFalse(start(terminals: 1))
    }

    func testATriedVersionWaitsSixHoursButANewerOneDoesNot() {
        XCTAssertFalse(start(triedBuild: 101, triedAt: now.addingTimeInterval(-3600)))
        XCTAssertTrue(start(triedBuild: 101, triedAt: now.addingTimeInterval(-7 * 3600)))
        XCTAssertTrue(start(triedBuild: 100, triedAt: now.addingTimeInterval(-60)))
    }

    func testOldSettingsTurnItOn() throws {
        let settings = try JSONDecoder().decode(CenterSettings.self, from: Data("{\"server\":\"https://wecommander.app\"}".utf8))
        XCTAssertTrue(settings.autoUpdate)
        XCTAssertNil(settings.autoUpdateTriedBuild)
    }
}
