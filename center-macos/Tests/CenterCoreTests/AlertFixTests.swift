import Foundation
import XCTest
@testable import CenterCore

final class AlertFixTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func alert(_ rule: String, subject: String = "", device: String? = "d1", ssh: String? = nil) -> ServerAlert {
        ServerAlert(id: "a1", deviceId: device, sshTargetId: ssh, targetName: "web-01", rule: rule, subject: subject,
                    openedAt: now, value: 94, updatedAt: now)
    }

    func testTheAppFixesWhatItCanAndHandsTheRestToTheAi() {
        XCTAssertEqual(AlertFix.kind(for: alert("disk_full"), platform: "windows"), .cleanup)
        XCTAssertEqual(AlertFix.kind(for: alert("disk_full"), platform: "linux"), .cleanup)
        XCTAssertEqual(AlertFix.kind(for: alert("disk_full"), platform: "macos"), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("disk_full", device: nil, ssh: "ssh-1"), platform: "linux"), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("disk_full"), platform: nil), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("service_failed", subject: "nginx.service"), platform: "linux"), .restartService)
        XCTAssertEqual(AlertFix.kind(for: alert("service_failed"), platform: "linux"), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("container_down", subject: "web-1"), platform: "linux"), .restartContainer)
        XCTAssertEqual(AlertFix.kind(for: alert("container_down", subject: "-rm"), platform: "linux"), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("cpu_high"), platform: "windows"), .ai)
    }

    func testTheAiRequestNamesTheAlertAndAsksForAProposal() {
        let prompt = AlertFix.aiPrompt(alert("disk_full"))
        XCTAssertTrue(prompt.contains("a1"))
        XCTAssertTrue(prompt.contains("d1"))
        XCTAssertTrue(prompt.contains("remediation_propose"))
        let url = AlertFix.claudeURL(prompt)?.absoluteString ?? ""
        XCTAssertTrue(url.hasPrefix("https://claude.ai/new?q="))
        XCTAssertFalse(url.contains(" "))
    }

    func testTheRecycleBinIsNeverPreselected() {
        XCTAssertTrue(AlertFix.preselect(CleanupItem(id: "temp", title: "t", kb: 10, command: "c")))
        XCTAssertFalse(AlertFix.preselect(CleanupItem(id: "recycle-bin", title: "t", kb: 10, command: "c", warning: "geri getirilemez")))
        XCTAssertFalse(AlertFix.preselect(CleanupItem(id: "temp", title: "t", kb: 0, command: "c")))
    }

    func testACleanupResultInOneSentence() {
        XCTAssertTrue(AlertFix.cleanupDone([CleanupResult(id: "temp", ok: true, message: "ok")], estimateKb: 2048).contains("bitti"))
        XCTAssertTrue(AlertFix.cleanupDone([CleanupResult(id: "x", ok: false, message: "hata")], estimateKb: 2048).contains("hata"))
    }
}
