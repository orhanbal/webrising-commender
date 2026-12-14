import Foundation
import XCTest
@testable import CenterCore

/// Basit view: approvals, alerts and device states in plain language.
final class PlainLanguageTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private func request(_ kind: String, _ fields: [String: JSONValue]) -> ApprovalRequest {
        ApprovalRequest(id: "99413e59-492a-4b60-b53a-9c36d5433112", deviceId: "d", actionKind: kind, action: .object(fields),
                        expiresAt: Date().addingTimeInterval(600), createdAt: Date())
    }

    func testViewModeDefaults() {
        XCTAssertEqual(ViewMode.of(nil), .expert)
        XCTAssertEqual(ViewMode.of("simple"), .simple)
        XCTAssertEqual(ViewMode.of("expert"), .expert)
        XCTAssertEqual(ViewMode.of("weird"), .expert)
        XCTAssertEqual(ViewMode.initial(settingsExisted: false, signedIn: false), .simple)
        XCTAssertEqual(ViewMode.initial(settingsExisted: true, signedIn: false), .expert)
        XCTAssertEqual(ViewMode.initial(settingsExisted: false, signedIn: true), .expert)
    }

    func testViewModeIsSavedAndOldSettingsHaveNone() throws {
        var settings = CenterSettings()
        XCTAssertNil(settings.viewMode)
        settings.viewMode = ViewMode.simple.rawValue
        let data = try JSONEncoder().encode(settings)
        XCTAssertEqual(try JSONDecoder().decode(CenterSettings.self, from: data).viewMode, "simple")
        let old = try JSONDecoder().decode(CenterSettings.self, from: Data(#"{"server":"https://x.example"}"#.utf8))
        XCTAssertEqual(ViewMode.of(old.viewMode), .expert)
    }

    func testCommandIsExplainedWithTheExactCommandAndReason() {
        let e = PlainApprovals.explain(request("process_exec", ["command": .string("systemctl restart nginx"),
                                                                 "reason": .string("  502 hataları arttı.  ")]))
        XCTAssertEqual(e.title, "Bir komut çalıştırmak istiyor")
        XCTAssertEqual(e.detail, "systemctl restart nginx")
        XCTAssertEqual(e.reason, "502 hataları arttı.")
        XCTAssertEqual(e.risk, .high)
        XCTAssertEqual(e.tool, "process_exec")
        XCTAssertNotNil(e.caution)
        XCTAssertFalse(e.runsAsRoot)
    }

    func testDeleteNamesThePath() {
        let e = PlainApprovals.explain(request("fs_delete", ["path": .string("/var/log/old.log")]))
        XCTAssertEqual(e.title, "Bir dosyayı silmek istiyor")
        XCTAssertTrue(e.what.contains("/var/log/old.log"))
        XCTAssertNil(e.reason)
    }

    func testRootIsAlwaysHighRiskAndSaid() {
        let e = PlainApprovals.explain(request("scheduled_task_delete", ["taskId": .string("t"), "runAs": .string("root")]))
        XCTAssertEqual(e.risk, .high)
        XCTAssertTrue(e.runsAsRoot)
        XCTAssertTrue(e.caution?.contains("root") == true)
        XCTAssertEqual(PlainApprovals.explain(request("scheduled_task_delete", ["taskId": .string("t")])).risk, .medium)
    }

    func testActionsPickTheirSentence() {
        XCTAssertEqual(PlainApprovals.explain(request("docker_container_action", ["container": .string("web"), "action": .string("stop")])).title,
                       "Bir konteyneri durdurmak istiyor")
        XCTAssertEqual(PlainApprovals.explain(request("docker_container_action", ["container": .string("web"), "action": .string("start")])).risk,
                       .medium)
        XCTAssertEqual(PlainApprovals.explain(request("machine_power", ["action": .string("shutdown")])).title, "Bilgisayarı kapatmak istiyor")
        XCTAssertEqual(PlainApprovals.explain(request("machine_power", ["action": .string("restart")])).title, "Bilgisayarı yeniden başlatmak istiyor")
        XCTAssertEqual(PlainApprovals.explain(request("server_restart_owner", ["name": .string("nginx")])).title, "Bir servisi yeniden başlatmak istiyor")
    }

    func testUnknownToolFallsBackSafely() {
        let e = PlainApprovals.explain(kind: "something_new", action: nil)
        XCTAssertEqual(e.title, "Bir işlem yapmak istiyor")
        XCTAssertEqual(e.risk, .high)
        XCTAssertNotNil(e.caution)
        XCTAssertEqual(e.detail, "")
        XCTAssertNil(e.reason)
    }

    func testLongReasonIsBounded() {
        let long = String(repeating: "a", count: 1000)
        let reason = PlainApprovals.reason(["reason": .string(long)])
        XCTAssertEqual(reason?.count, 401)
        XCTAssertNil(PlainApprovals.reason(["reason": .string("   ")]))
        XCTAssertEqual(PlainApprovals.reason(["justification": .string("x")]), "x")
    }

    func testEveryKnownToolIsTranslated() {
        L.use("en")
        for kind in ["process_exec", "fs_delete", "docker_container_action", "scheduled_task_run_now", "something_new"] {
            let e = PlainApprovals.explain(kind: kind, action: nil)
            XCTAssertFalse(e.title.isEmpty, kind)
            XCTAssertNil(e.title.range(of: "istiyor"), kind)
        }
    }

    func testAlertSentences() {
        let now = Date()
        let disk = ServerAlert(id: "1", targetName: "web-01", rule: "disk_full", openedAt: now, value: 94, updatedAt: now)
        XCTAssertTrue(PlainAlerts.sentence(disk).hasPrefix("web-01 bilgisayarının diski neredeyse dolu"))
        XCTAssertTrue(PlainAlerts.sentence(disk).contains("94"))
        let noValue = ServerAlert(id: "2", targetName: "web-01", rule: "disk_full", openedAt: now, updatedAt: now)
        XCTAssertFalse(PlainAlerts.sentence(noValue).contains("?"))
        let service = ServerAlert(id: "3", targetName: "db", rule: "service_failed", subject: "postgresql", openedAt: now, updatedAt: now)
        XCTAssertTrue(PlainAlerts.sentence(service).hasSuffix("postgresql"))
    }

    func testDeviceStates() {
        let now = Date()
        XCTAssertEqual(PlainDevices.state(online: true, booted: false, now: now), PlainDeviceState(text: "Açık ve sağlıklı", level: .good))
        XCTAssertEqual(PlainDevices.state(online: true, booted: false, diskPercent: 94, now: now).level, .warning)
        XCTAssertEqual(PlainDevices.state(online: true, booted: false, diskPercent: 94, now: now).text, "Açık · diski dolmak üzere")
        XCTAssertEqual(PlainDevices.state(online: false, booted: true, now: now).text, "Açık, oturum açılmadı")
        XCTAssertEqual(PlainDevices.state(online: false, booted: false, now: now), PlainDeviceState(text: "Kapalı", level: .off))
        XCTAssertEqual(PlainDevices.state(online: false, booted: false, lastSeen: now.addingTimeInterval(-3 * 86400), now: now).text,
                       "Kapalı · 3 gün önce")
    }

    func testGreeting() {
        XCTAssertEqual(PlainHome.greeting(hour: 8), "Günaydın")
        XCTAssertEqual(PlainHome.greeting(hour: 14), "İyi günler")
        XCTAssertEqual(PlainHome.greeting(hour: 21), "İyi akşamlar")
        XCTAssertEqual(PlainHome.greeting(hour: 2), "İyi geceler")
    }
}
