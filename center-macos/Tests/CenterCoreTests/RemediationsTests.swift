import Foundation
import XCTest
@testable import CenterCore

/// Onaylar → "Öneriler" (P6b): parsing GET /api/remediations and /api/remediations/:id, the state → badge
/// colour / text / warning mapping, the chips, the pending count, the actions each state allows, the approval
/// that echoes the stepsHash of the detail, the notices, the paths, the errors and the operation journal reset.
final class RemediationsTests: XCTestCase {
    override func setUp() { L.use("tr") }
    override func tearDown() { L.use("tr") }

    private let deviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
    private let pendingId = "0193b0a0-0000-7000-8000-0000000000a1"
    private let sampleHash = String(repeating: "ab", count: 32)
    /// Before every expiry in the fixtures.
    private let now = GatewayDates.parse("2026-12-13T10:00:00Z")!

    private func json(_ text: String) throws -> Any {
        try JSONSerialization.jsonObject(with: Data(text.utf8))
    }

    private var list: String {
        """
        {"items":[
          {"id":"0193b0a0-0000-7000-8000-0000000000a3","deviceId":"\(deviceId)","deviceName":"web-1","targetKind":"agent",
           "alertId":null,"title":"Old fix","risk":"low","state":"SUCCEEDED","createdBy":"claude",
           "createdAt":"2026-12-12T08:00:00.000Z","expiresAt":"2026-12-13T08:00:00.000Z","decidedBy":"ali",
           "finishedAt":"2026-12-12T08:05:00.000Z"},
          {"id":"\(pendingId)","deviceId":"\(deviceId)","deviceName":"web-1","targetKind":"agent",
           "alertId":"0193b0a0-0000-7000-8000-0000000000f1","title":"Restart nginx","risk":"medium","state":"PROPOSED",
           "createdBy":"claude","createdAt":"2026-12-13T09:00:00.000Z","expiresAt":"2026-12-14T09:00:00.000Z",
           "decidedBy":null,"finishedAt":null},
          {"id":"0193b0a0-0000-7000-8000-0000000000a2","deviceId":"\(deviceId)","deviceName":null,"targetKind":"agent",
           "title":"Free disk","risk":"high","state":"RUNNING","createdBy":"claude",
           "createdAt":"2026-12-13T09:30:00.000Z","expiresAt":"2026-12-14T09:30:00.000Z"},
          {"id":"0193b0a0-0000-7000-8000-0000000000a4","title":"Stale","risk":"low","state":"PROPOSED",
           "createdAt":"2026-12-12T07:00:00.000Z","expiresAt":"2026-12-12T09:00:00.000Z"},
          {"title":"no id","state":"PROPOSED"},
          "not an object"
        ],"pendingCount":1,"observedAt":"2026-12-13T10:00:00.000Z"}
        """
    }

    private var detail: String {
        """
        {"item":{"id":"\(pendingId)","deviceId":"\(deviceId)","deviceName":"web-1","targetKind":"agent",
          "alertId":"0193b0a0-0000-7000-8000-0000000000f1","title":"Restart nginx","risk":"medium","state":"PROPOSED",
          "createdBy":"claude","createdAt":"2026-12-13T09:00:00.000Z","expiresAt":"2026-12-14T09:00:00.000Z",
          "decidedBy":null,"finishedAt":null,"diagnosis":"nginx is down since 08:55.",
          "steps":[
            {"tool":"service_action","args":{"unit":"nginx","action":"restart"},"why":"It stopped.","risk":"medium"},
            {"tool":"fs_delete","args":{"path":"/tmp/x.lock","recursive":false},"why":"Stale lock.","risk":"high"},
            {"args":{}}
          ],
          "verify":[
            {"kind":"service_active","args":{"unit":"nginx"},"expect":"active"},
            {"kind":"metric_below","args":{"metric":"cpu","value":90,"samples":3},"expect":"below"}
          ],
          "waitSeconds":30,"stepsHash":"\(sampleHash)","decidedAt":null,"decisionReason":null,"startedAt":null,
          "updatedAt":"2026-12-13T09:00:00.000Z","error":null,
          "message":"Waiting for the person to approve in the WECOMMANDER app. Nothing has run."}}
        """
    }

    private var finished: String {
        """
        {"ok":true,"item":{"id":"\(pendingId)","deviceId":"\(deviceId)","deviceName":"web-1","title":"Restart nginx",
          "risk":"high","state":"PARTIAL","createdBy":"claude","expiresAt":"2026-12-14T09:00:00.000Z",
          "steps":[
            {"tool":"service_action","args":{"unit":"nginx","action":"restart"},"why":"a","risk":"medium",
             "result":{"state":"SUCCEEDED","operationId":"0193b0a0-0000-7000-8000-0000000000c1","error":null}},
            {"tool":"process_kill","args":{"pid":42},"why":"b","risk":"high",
             "result":{"state":"UNKNOWN","operationId":"0193b0a0-0000-7000-8000-0000000000c2","error":"timeout"}},
            {"tool":"fs_delete","args":{"path":"/tmp/x"},"why":"c","risk":"high",
             "result":{"state":"SKIPPED","operationId":null,"error":null}}
          ],
          "verify":[{"kind":"alert_resolved","args":{"alert_id":"x"},"expect":"resolved","result":{"ok":false,"observed":"open"}}],
          "waitSeconds":0,"stepsHash":"\(sampleHash)","error":"step 2 ended UNKNOWN"}}
        """
    }

    func testParsesTheListPendingFirst() throws {
        let parsed = Remediations.parseList(try json(list), now: now)
        XCTAssertEqual(parsed.pendingCount, 1)
        // The pending one first, then newest first; the expired PROPOSED one is not pending.
        XCTAssertEqual(parsed.items.map(\.title), ["Restart nginx", "Free disk", "Old fix", "Stale"])
        let pending = parsed.items[0]
        XCTAssertEqual(pending.id, pendingId)
        XCTAssertEqual(pending.risk, "medium")
        XCTAssertEqual(pending.alertId, "0193b0a0-0000-7000-8000-0000000000f1")
        XCTAssertFalse(pending.isDetail)
        XCTAssertTrue(pending.steps.isEmpty)
        XCTAssertNil(pending.stepsHash)
        XCTAssertTrue(pending.isPending(now: now))
        XCTAssertEqual(Remediations.targetText(parsed.items[1]), "6f1c2d3e-4a5")
        let stale = parsed.items[3]
        XCTAssertFalse(stale.isPending(now: now))
        XCTAssertEqual(stale.effectiveState(now: now), "EXPIRED")
        // Without pendingCount the app counts.
        let counted = Remediations.parseList(try json(#"{"items":[{"id":"a","state":"PROPOSED"},{"id":"b","state":"FAILED"}]}"#), now: now)
        XCTAssertEqual(counted.pendingCount, 1)
        XCTAssertTrue(Remediations.parseList(try json("{}")).items.isEmpty)
    }

    func testParsesTheDetail() throws {
        let p = try XCTUnwrap(Remediations.parseDetail(try json(detail)))
        XCTAssertTrue(p.isDetail)
        XCTAssertEqual(p.diagnosis, "nginx is down since 08:55.")
        XCTAssertEqual(p.stepsHash, sampleHash)
        XCTAssertEqual(p.waitSeconds, 30)
        // The step without a tool is left out; arguments are sorted key: value lines.
        XCTAssertEqual(p.steps.map(\.tool), ["service_action", "fs_delete"])
        XCTAssertEqual(Remediations.argsLine(p.steps[0].args), "action: restart · unit: nginx")
        XCTAssertEqual(Remediations.argsLine(p.steps[1].args), "path: /tmp/x.lock · recursive: false")
        XCTAssertEqual(p.steps[1].risk, "high")
        XCTAssertNil(p.steps[0].result)
        XCTAssertEqual(p.verify.count, 2)
        XCTAssertEqual(p.verify[1].kind, "metric_below")
        XCTAssertEqual(Remediations.argsLine(p.verify[1].args), "metric: cpu · samples: 3 · value: 90")
        XCTAssertNil(p.verify[0].ok)
        XCTAssertEqual(p.message, "Waiting for the person to approve in the WECOMMANDER app. Nothing has run.")
        // An invalid stepsHash is not kept: Onayla stays off.
        let bad = try XCTUnwrap(Remediations.parseDetail(try json(#"{"item":{"id":"x","steps":[{"tool":"process_kill","args":{"pid":1}}],"stepsHash":"XYZ"}}"#)))
        XCTAssertNil(bad.stepsHash)
        XCTAssertFalse(Remediations.canApprove(bad, role: "owner", now: now))
        XCTAssertNil(Remediations.parseDetail(try json(#"{"error":"remediation_not_found"}"#)))
    }

    func testResultsAndWarnings() throws {
        let p = try XCTUnwrap(Remediations.parseDetail(try json(finished)))
        XCTAssertEqual(p.state, "PARTIAL")
        XCTAssertEqual(p.steps.map { $0.result?.state }, ["SUCCEEDED", "UNKNOWN", "SKIPPED"])
        XCTAssertEqual(p.steps[1].result?.error, "timeout")
        XCTAssertEqual(Remediations.stepStateText("SKIPPED"), "Atlandı")
        XCTAssertEqual(Remediations.stepStateText("UNKNOWN"), "Belirsiz")
        XCTAssertEqual(Remediations.stepTone("UNKNOWN"), .warning)
        XCTAssertEqual(Remediations.stepTone("SKIPPED"), .neutral)
        XCTAssertNotNil(Remediations.stepWarning(p.steps[1].result))
        XCTAssertNil(Remediations.stepWarning(p.steps[0].result))
        XCTAssertEqual(p.verify[0].ok, false)
        XCTAssertEqual(p.verify[0].observed, "open")
        XCTAssertEqual(p.error, "step 2 ended UNKNOWN")
        XCTAssertTrue(Remediations.isWarning("PARTIAL"))
        XCTAssertTrue(Remediations.isWarning("VERIFY_FAILED"))
        XCTAssertFalse(Remediations.isWarning("FAILED"))
        XCTAssertNotNil(Remediations.warning("PARTIAL"))
        XCTAssertNotNil(Remediations.warning("VERIFY_FAILED"))
        XCTAssertNotNil(Remediations.warning("PROPOSED"))
        XCTAssertNil(Remediations.warning("SUCCEEDED"))
    }

    func testStateMapping() {
        XCTAssertEqual(Remediations.tone("SUCCEEDED"), .success)
        XCTAssertEqual(Remediations.tone("FAILED"), .failure)
        XCTAssertEqual(Remediations.tone("PARTIAL"), .warning)
        XCTAssertEqual(Remediations.tone("VERIFY_FAILED"), .warning)
        XCTAssertEqual(Remediations.tone("PROPOSED"), .pending)
        for s in ["APPROVED", "RUNNING", "VERIFYING"] { XCTAssertEqual(Remediations.tone(s), .progress, s) }
        for s in ["REJECTED", "EXPIRED", "CANCELLED", "NEW_THING"] { XCTAssertEqual(Remediations.tone(s), .neutral, s) }
        XCTAssertEqual(Remediations.stateText("PROPOSED"), "Onay bekliyor")
        XCTAssertEqual(Remediations.stateText("VERIFY_FAILED"), "Doğrulama geçmedi")
        XCTAssertEqual(Remediations.stateText("NEW_THING"), "NEW_THING")
        for s in Remediations.allStates { XCTAssertNotEqual(Remediations.stateText(s), s, s) }
        XCTAssertEqual(Remediations.toolText("service_action"), "Servis işlemi")
        XCTAssertEqual(Remediations.toolText("machine_power"), "Makineyi yeniden başlat")
        XCTAssertEqual(Remediations.toolText("custom"), "custom")
        XCTAssertEqual(Remediations.checkText("endpoint_ok"), "Uç nokta kontrolü")
        XCTAssertEqual(Remediations.expectText("active"), "çalışıyor")
        XCTAssertEqual(Remediations.riskText("high"), "Yüksek risk")
        XCTAssertEqual(Remediations.riskTone("high"), .failure)
        // Every state is in exactly one chip besides Tümü.
        for s in Remediations.allStates {
            let p = RemediationProposal(id: "x", state: s, expiresAt: now.addingTimeInterval(60))
            let chips = [RemediationFilter.pending, .running, .finished].filter { $0.matches(p, now: now) }
            XCTAssertEqual(chips.count, 1, s)
        }
    }

    func testActions() throws {
        let p = try XCTUnwrap(Remediations.parseDetail(try json(detail)))
        XCTAssertTrue(Remediations.canApprove(p, role: "operator", now: now))
        XCTAssertTrue(Remediations.canApprove(p, role: nil, now: now))
        XCTAssertFalse(Remediations.canApprove(p, role: "viewer", now: now))
        XCTAssertTrue(Remediations.canReject(p, role: "admin", now: now))
        XCTAssertFalse(Remediations.canCancel(p, role: "admin"))
        // After the expiry neither Onayla nor Reddet.
        let later = GatewayDates.parse("2026-12-14T09:00:01Z")!
        XCTAssertFalse(Remediations.canApprove(p, role: "owner", now: later))
        XCTAssertFalse(Remediations.canReject(p, role: "owner", now: later))
        // The list item has no steps or hash: approve only from the detail.
        let item = try XCTUnwrap(Remediations.parseList(try json(list), now: now).items.first)
        XCTAssertFalse(Remediations.canApprove(item, role: "owner", now: now))
        var running = p
        running.state = "RUNNING"
        XCTAssertTrue(Remediations.canCancel(running, role: "operator"))
        XCTAssertFalse(Remediations.canCancel(running, role: "viewer"))
        XCTAssertFalse(Remediations.canApprove(running, role: "owner", now: now))
        running.state = "VERIFYING"
        XCTAssertFalse(Remediations.canCancel(running, role: "owner"))
        // The confirmation lists every step in order.
        XCTAssertEqual(Remediations.approvalSteps(p),
                       "1. Servis işlemi — action: restart · unit: nginx\n2. Dosya sil — path: /tmp/x.lock · recursive: false")
        XCTAssertEqual(Remediations.approvalTitle(p), "Bu 2 adım web-1 üzerinde çalışsın mı?")
        XCTAssertEqual(Remediations.reason("  "), nil)
        XCTAssertEqual(Remediations.reason(" disk is fine "), "disk is fine")
        XCTAssertEqual(Remediations.reason(String(repeating: "x", count: 900))?.count, 500)
    }

    func testProgressText() throws {
        var p = try XCTUnwrap(Remediations.parseDetail(try json(finished)))
        p.state = "RUNNING"
        p.steps[1].result = RemediationStepResult(state: "RUNNING")
        p.steps[2].result = nil
        XCTAssertEqual(Remediations.progressText(p), "Adım 2/3")
        p.state = "SUCCEEDED"
        XCTAssertNil(Remediations.progressText(p))
    }

    func testNotices() throws {
        let first = Remediations.parseList(try json(list), now: now).items
        // First read: the pending one is announced (not the expired one, not the finished ones).
        let initial = Remediations.notices(known: [:], items: first, now: now)
        XCTAssertEqual(initial.map(\.id), [pendingId])
        XCTAssertEqual(initial.first?.kind, .proposed)
        XCTAssertEqual(initial.first?.title, "Düzeltme önerisi onay bekliyor · web-1")
        XCTAssertEqual(initial.first?.body, "Restart nginx")
        var known = Remediations.states(first, now: now)
        XCTAssertEqual(known["0193b0a0-0000-7000-8000-0000000000a4"], "EXPIRED")
        // Nothing moved: nothing new.
        XCTAssertTrue(Remediations.notices(known: known, items: first, now: now).isEmpty)
        // The running one ended PARTIAL, the pending one was approved: one notice.
        var next = first
        next[1].state = "PARTIAL"
        next[0].state = "APPROVED"
        let moved = Remediations.notices(known: known, items: next, now: now)
        XCTAssertEqual(moved.map(\.kind), [.finished])
        XCTAssertEqual(moved.first?.state, "PARTIAL")
        known = Remediations.states(next, now: now)
        XCTAssertTrue(Remediations.notices(known: known, items: next, now: now).isEmpty)
    }

    func testPaths() {
        XCTAssertEqual(Remediations.listPath(), "/api/remediations?limit=200")
        XCTAssertEqual(Remediations.listPath(state: "PROPOSED", limit: 500), "/api/remediations?state=PROPOSED&limit=200")
        XCTAssertNil(Remediations.listPath(state: "proposed;x"))
        XCTAssertEqual(Remediations.detailPath(id: pendingId.uppercased()), "/api/remediations/\(pendingId)")
        XCTAssertEqual(Remediations.detailPath(id: pendingId, action: "approve"), "/api/remediations/\(pendingId)/approve")
        XCTAssertNil(Remediations.detailPath(id: pendingId, action: "delete"))
        XCTAssertNil(Remediations.detailPath(id: "../x"))
        XCTAssertEqual(Remediations.journalResetPath(deviceId: deviceId.uppercased()),
                       "/api/devices/\(deviceId)/operation-journal/reset")
        XCTAssertNil(Remediations.journalResetPath(deviceId: "ssh-0123456789abcdef01234567"))
    }

    func testErrors() {
        XCTAssertEqual(Remediations.errorText(GatewayError(.http, 409, "steps_hash_mismatch", "x")),
                       "Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak.")
        XCTAssertEqual(Remediations.errorText(GatewayError(.http, 409, "remediation_expired", "x")),
                       "Önerinin süresi doldu; artık onaylanamaz.")
        XCTAssertEqual(Remediations.errorText(GatewayError(.http, 403, "human_approval_required", "x")),
                       "Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.")
        XCTAssertEqual(Remediations.errorText(GatewayError(.http, 404, "not_found", "x")),
                       "Bu sunucu düzeltme önerilerini henüz desteklemiyor.")
        XCTAssertEqual(Remediations.errorText(GatewayError(.network, 0, "network", "offline")), "offline")
        XCTAssertEqual(Remediations.journalErrorText(GatewayError(.http, 409, "device_offline", "x")),
                       "Cihaz çevrimdışı; çevrimiçi olunca yeniden dene.")
        XCTAssertEqual(Remediations.journalErrorText(GatewayError(.http, 409, "journal_not_corrupt", "x")),
                       "Günlük zaten sağlam; sıfırlamaya gerek yok.")
        XCTAssertEqual(Remediations.journalErrorText(GatewayError(.http, 422, "disk full", "x")),
                       "Günlük sıfırlanamadı: disk full")
    }

    func testJournalFields() throws {
        let device = try GatewayDates.decoder().decode(Device.self, from: Data(
            #"{"id":"\#(deviceId)","name":"web-1","online":true,"operationJournal":"corrupt"}"#.utf8))
        XCTAssertEqual(device.operationJournal, "corrupt")
        XCTAssertTrue(Remediations.journalCorrupt(device.operationJournal))
        let old = try GatewayDates.decoder().decode(Device.self, from: Data(#"{"id":"\#(deviceId)","name":"x"}"#.utf8))
        XCTAssertNil(old.operationJournal)
        XCTAssertFalse(Remediations.journalCorrupt(old.operationJournal))
        let item = try JSONDecoder().decode(FleetItem.self, from: Data(
            #"{"id":"\#(deviceId)","name":"web-1","online":true,"operationJournal":"ok"}"#.utf8))
        XCTAssertEqual(item.operationJournal, "ok")
        XCTAssertFalse(Remediations.journalCorrupt(item.operationJournal))
        XCTAssertTrue(Remediations.canResetJournal(deviceId: deviceId, role: "operator"))
        XCTAssertFalse(Remediations.canResetJournal(deviceId: deviceId, role: "viewer"))
        XCTAssertFalse(Remediations.canResetJournal(deviceId: "ssh-0123456789abcdef01234567", role: "owner"))
    }

    func testGatewayCalls() async throws {
        let fake = FakeTransport { request in
            let path = request.url!.path
            if path == "/api/remediations" { return (200, self.list) }
            if path.hasSuffix("/approve") || path.hasSuffix("/cancel") || path.hasSuffix("/reject") { return (200, self.finished) }
            if path.hasSuffix("/operation-journal/reset") { return (200, #"{"ok":true,"operationJournal":"ok","movedTo":"ops.jsonl.corrupt-1"}"#) }
            if path == "/api/remediations/\(self.pendingId)" { return (200, self.detail) }
            return (409, #"{"error":"steps_hash_mismatch"}"#)
        }
        let client = GatewayClient(baseURL: "https://example.com", transport: fake)
        let listed = try await client.remediations(token: "t")
        XCTAssertEqual(listed.pendingCount, 1)
        XCTAssertEqual(fake.calls.last?.path, "/api/remediations?limit=200")
        let shown = try await client.remediation(token: "t", id: pendingId)
        // Approve echoes the hash of the detail on screen.
        _ = try await client.approveRemediation(token: "t", id: shown.id, stepsHash: try XCTUnwrap(shown.stepsHash))
        XCTAssertEqual(fake.calls.last?.method, "POST")
        XCTAssertEqual(fake.calls.last?.path, "/api/remediations/\(pendingId)/approve")
        XCTAssertEqual(fake.calls.last?.body?["stepsHash"] as? String, sampleHash)
        XCTAssertEqual(fake.calls.last?.body?.count, 1)
        // A malformed hash is never sent.
        let before = fake.calls.count
        do {
            _ = try await client.approveRemediation(token: "t", id: pendingId, stepsHash: "nope")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual((error as? GatewayError)?.code, "steps_hash_mismatch")
        }
        XCTAssertEqual(fake.calls.count, before)
        let rejected = try await client.rejectRemediation(token: "t", id: pendingId, reason: "  not now ")
        XCTAssertEqual(rejected.state, "PARTIAL")
        XCTAssertEqual(fake.calls.last?.body?["reason"] as? String, "not now")
        _ = try await client.rejectRemediation(token: "t", id: pendingId, reason: nil)
        XCTAssertNil(fake.calls.last?.body?["reason"])
        _ = try await client.cancelRemediation(token: "t", id: pendingId)
        XCTAssertEqual(fake.calls.last?.path, "/api/remediations/\(pendingId)/cancel")
        let moved = try await client.resetOperationJournal(token: "t", deviceId: deviceId)
        XCTAssertEqual(moved, "ops.jsonl.corrupt-1")
        XCTAssertEqual(fake.calls.last?.path, "/api/devices/\(deviceId)/operation-journal/reset")
        do {
            _ = try await client.remediation(token: "t", id: "0193b0a0-0000-7000-8000-0000000000ff")
            XCTFail("expected a 409")
        } catch {
            XCTAssertEqual(Remediations.errorText(error), "Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak.")
        }
    }

    /// Onayla only for a person the server lets approve (`canApprove`, admin); a missing field (an older
    /// gateway) keeps it, so nothing regresses.
    func testCanApproveFromTheServer() throws {
        let operatorView = try XCTUnwrap(Remediations.parseDetail(
            try json(detail.replacingOccurrences(of: #"{"item":"#, with: #"{"canApprove":false,"item":"#))))
        XCTAssertFalse(operatorView.viewerCanApprove)
        XCTAssertFalse(Remediations.canApprove(operatorView, role: "operator", now: now))
        XCTAssertTrue(Remediations.canReject(operatorView, role: "operator", now: now), "Reddet stays")
        let adminView = try XCTUnwrap(Remediations.parseDetail(
            try json(detail.replacingOccurrences(of: #"{"item":"#, with: #"{"canApprove":true,"item":"#))))
        XCTAssertTrue(Remediations.canApprove(adminView, role: "admin", now: now))
        let older = try XCTUnwrap(Remediations.parseDetail(try json(detail)))
        XCTAssertTrue(older.viewerCanApprove)
        XCTAssertTrue(Remediations.canApprove(older, role: "admin", now: now))
        XCTAssertTrue(Remediations.parseList(try json(list), now: now).canApprove)
        XCTAssertFalse(Remediations.parseList(
            try json(list.replacingOccurrences(of: #"{"items":"#, with: #"{"canApprove":false,"items":"#)), now: now).canApprove)
        XCTAssertFalse(Remediations.adminOnlyText.isEmpty)
    }

    /// The device card's Öneriler: the list of that device only.
    func testDeviceListPath() {
        XCTAssertEqual(Remediations.listPath(deviceId: deviceId.uppercased()), "/api/remediations?deviceId=\(deviceId)&limit=200")
        XCTAssertEqual(Remediations.listPath(deviceId: "ssh-0123456789abcdef01234567"),
                       "/api/remediations?deviceId=ssh-0123456789abcdef01234567&limit=200")
        XCTAssertNil(Remediations.listPath(deviceId: "../devices"))
        XCTAssertEqual(Remediations.title(deviceName: nil), "Öneriler")
        XCTAssertEqual(Remediations.title(deviceName: "web-1"), "Öneriler — web-1")
    }
}
