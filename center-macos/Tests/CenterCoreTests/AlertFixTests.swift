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
        XCTAssertEqual(AlertFix.kind(for: alert("cpu_high"), platform: "windows"), .processes)
        XCTAssertEqual(AlertFix.kind(for: alert("memory_high"), platform: "macos"), .processes)
        XCTAssertEqual(AlertFix.kind(for: alert("memory_high", device: nil, ssh: "ssh-1"), platform: "linux"), .ai)
        XCTAssertEqual(AlertFix.kind(for: alert("offline"), platform: "macos"), .offline)
        XCTAssertEqual(AlertFix.kind(for: alert("zombies"), platform: "linux"), .ai)
    }

    func testTheBusiestProgramsForTheAlert() {
        func p(_ pid: Int, _ cpu: Double, _ mem: UInt64, _ start: Int64? = 100) -> DeviceProcess {
            DeviceProcess(pid: pid, name: "p\(pid)", cpu: cpu, memory: mem, startTime: start)
        }
        let items = [p(10, 5, 900), p(11, 80, 100), p(12, 40, 500), p(1, 99, 999), p(13, 90, 950, nil)]
        XCTAssertEqual(AlertFix.busiestProcesses(alert("cpu_high"), items).map(\.pid), [11, 12, 10])
        XCTAssertEqual(AlertFix.busiestProcesses(alert("memory_high"), items).map(\.pid), [10, 12, 11])
        XCTAssertEqual(AlertFix.busiestProcesses(alert("memory_high"), items, count: 1).count, 1)
    }

    func testAnOfflineDeviceGetsStepsForItsPlatform() {
        XCTAssertTrue(AlertFix.offlineSteps(platform: "linux").contains { $0.contains("systemctl restart webrising-commender") })
        XCTAssertTrue(AlertFix.offlineSteps(platform: "windows").contains { $0.contains("Ajanı yeniden başlat") })
        XCTAssertFalse(AlertFix.offlineSteps(platform: "macos").contains { $0.contains("systemctl") })
        XCTAssertTrue(AlertFix.explain(.offline, alert("offline"), own: true).contains("ajanı"))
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
