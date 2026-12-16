import Foundation
import XCTest
@testable import CenterCore

final class AgentLinkTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    func testConnectedOnlyWhenTheServerSeesThisMacOnline() {
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: true, ownOnline: true, lastSync: t0, now: t0), .connected)
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: true, ownOnline: false, lastSync: t0, now: t0), .disconnected)
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: false, ownOnline: false, lastSync: t0, now: t0), .unknown)
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: true, ownOnline: nil, lastSync: t0, now: t0), .unknown)
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: true, ownOnline: false, lastSync: nil, now: t0), .unknown)
        XCTAssertEqual(AgentLinkWatch.classify(agentRunning: true, ownOnline: false, lastSync: t0, now: t0 + 180), .unknown)
    }

    func testRestartsAfterTheGraceThenWaitsTheCooldown() {
        var watch = AgentLinkWatch()
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0, now: t0))
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0 + 120, now: t0 + 120))
        XCTAssertTrue(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0 + 180, now: t0 + 180))
        watch.restarted(now: t0 + 180)
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0 + 480, now: t0 + 480))
        XCTAssertTrue(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0 + 780, now: t0 + 780))
    }

    func testAConnectionInBetweenStartsTheWaitAgain() {
        var watch = AgentLinkWatch()
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0, now: t0))
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: true, lastSync: t0 + 120, now: t0 + 120))
        XCTAssertEqual(watch.state, .connected)
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0 + 240, now: t0 + 240))
    }

    func testAStaleListNeverRestarts() {
        var watch = AgentLinkWatch()
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0, now: t0))
        XCTAssertFalse(watch.observe(agentRunning: true, ownOnline: false, lastSync: t0, now: t0 + 600))
    }
}
