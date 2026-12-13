import Foundation

// Onaylar → "Öneriler" (P6b, INF-23): AI remediation proposals. An AI client
// proposes typed steps (remediation_propose); nothing runs until a person
// approves exactly those steps here, also on a device with full trust or in
// autonomous mode (owner decision 2). GET /api/remediations, GET
// /api/remediations/:id, POST …/approve {stepsHash} | …/reject {reason?} |
// …/cancel (docs/REMEDIATION.md). Approve echoes the stepsHash of the detail
// the person is looking at, so the server refuses it if the steps are not the
// ones shown. Also here: the "İşlem günlüğü bozuk" warning of a device card and
// POST /api/devices/:id/operation-journal/reset. The Mac app and the iPhone app
// both use it.

/// A `key: value` line of a step's or a check's arguments.
public struct RemediationArg: Equatable, Sendable {
    public var key: String
    public var value: String

    public init(key: String, value: String) {
        self.key = key; self.value = value
    }
}

/// What happened to one step once the run started.
public struct RemediationStepResult: Equatable, Sendable {
    /// An operation state (SUCCEEDED, FAILED, UNKNOWN…), RUNNING while it runs, or SKIPPED.
    public var state: String
    public var operationId: String?
    public var error: String?
    public var runId: String?

    public init(state: String, operationId: String? = nil, error: String? = nil, runId: String? = nil) {
        self.state = state; self.operationId = operationId; self.error = error; self.runId = runId
    }
}

/// One step: a typed tool call with its exact arguments and the AI's reason.
public struct RemediationStep: Equatable, Identifiable, Sendable {
    /// 0-based position.
    public var index: Int
    public var tool: String
    public var args: [RemediationArg]
    public var why: String
    public var risk: String
    public var result: RemediationStepResult?
    public var id: Int { index }

    public init(index: Int, tool: String, args: [RemediationArg] = [], why: String = "", risk: String = "",
                result: RemediationStepResult? = nil) {
        self.index = index; self.tool = tool; self.args = args; self.why = why; self.risk = risk; self.result = result
    }
}

/// One read-only verification check and, after the run, its outcome.
public struct RemediationCheck: Equatable, Identifiable, Sendable {
    public var index: Int
    public var kind: String
    public var args: [RemediationArg]
    public var expect: String
    /// nil until checked.
    public var ok: Bool?
    public var observed: String?
    public var id: Int { index }

    public init(index: Int, kind: String, args: [RemediationArg] = [], expect: String = "", ok: Bool? = nil,
                observed: String? = nil) {
        self.index = index; self.kind = kind; self.args = args; self.expect = expect; self.ok = ok; self.observed = observed
    }
}

/// One proposal as the server reports it (the list item, or the detail with its steps).
/// Odd or missing fields never fail the parse.
public struct RemediationProposal: Equatable, Identifiable, Sendable {
    public var id: String
    public var deviceId: String?
    public var deviceName: String?
    /// "agent" or "ssh".
    public var targetKind: String
    public var alertId: String?
    public var title: String
    /// "low", "medium" or "high": the highest step risk.
    public var risk: String
    /// The raw state (PROPOSED … VERIFY_FAILED); an unknown one is kept as sent.
    public var state: String
    public var createdBy: String
    public var createdAt: Date?
    public var expiresAt: Date?
    public var decidedBy: String?
    public var finishedAt: Date?
    // Detail only.
    /// True when this came from GET /api/remediations/:id (steps, verify and stepsHash are known).
    public var isDetail: Bool
    public var diagnosis: String
    public var steps: [RemediationStep]
    public var verify: [RemediationCheck]
    public var waitSeconds: Int?
    /// The sha256 the person echoes when approving; nil when the server did not send a valid one.
    public var stepsHash: String?
    public var decidedAt: Date?
    public var decisionReason: String?
    public var startedAt: Date?
    public var updatedAt: Date?
    public var error: String?
    public var message: String?
    /// The detail reply's `canApprove`: this person may approve (admin, in an app). An older server
    /// does not send it: true, so nothing regresses (the server still checks).
    public var viewerCanApprove: Bool = true

    public init(id: String, deviceId: String? = nil, deviceName: String? = nil, targetKind: String = "agent",
                alertId: String? = nil, title: String = "", risk: String = "", state: String = "PROPOSED",
                createdBy: String = "", createdAt: Date? = nil, expiresAt: Date? = nil, decidedBy: String? = nil,
                finishedAt: Date? = nil, isDetail: Bool = false, diagnosis: String = "", steps: [RemediationStep] = [],
                verify: [RemediationCheck] = [], waitSeconds: Int? = nil, stepsHash: String? = nil,
                decidedAt: Date? = nil, decisionReason: String? = nil, startedAt: Date? = nil, updatedAt: Date? = nil,
                error: String? = nil, message: String? = nil) {
        self.id = id; self.deviceId = deviceId; self.deviceName = deviceName; self.targetKind = targetKind
        self.alertId = alertId; self.title = title; self.risk = risk; self.state = state; self.createdBy = createdBy
        self.createdAt = createdAt; self.expiresAt = expiresAt; self.decidedBy = decidedBy; self.finishedAt = finishedAt
        self.isDetail = isDetail; self.diagnosis = diagnosis; self.steps = steps; self.verify = verify
        self.waitSeconds = waitSeconds; self.stepsHash = stepsHash; self.decidedAt = decidedAt
        self.decisionReason = decisionReason; self.startedAt = startedAt; self.updatedAt = updatedAt
        self.error = error; self.message = message
    }

    /// One list item or the detail's `item`; nil without an id.
    public init?(json value: Any?) {
        guard let o = value as? [String: Any], let id = Remediations.string(o["id"]) else { return nil }
        let s = Remediations.string
        let d = Remediations.date
        let isDetail = o["steps"] is [Any] || o["stepsHash"] != nil
        let steps = (o["steps"] as? [Any] ?? []).enumerated().compactMap { Remediations.step($0.element, index: $0.offset) }
        let verify = (o["verify"] as? [Any] ?? []).enumerated().compactMap { Remediations.check($0.element, index: $0.offset) }
        self.init(id: id, deviceId: s(o["deviceId"]), deviceName: s(o["deviceName"]),
                  targetKind: s(o["targetKind"]) ?? "agent", alertId: s(o["alertId"]), title: o["title"] as? String ?? "",
                  risk: s(o["risk"])?.lowercased() ?? "", state: s(o["state"])?.uppercased() ?? "PROPOSED",
                  createdBy: o["createdBy"] as? String ?? "", createdAt: d(o["createdAt"]), expiresAt: d(o["expiresAt"]),
                  decidedBy: s(o["decidedBy"]), finishedAt: d(o["finishedAt"]), isDetail: isDetail,
                  diagnosis: o["diagnosis"] as? String ?? "", steps: steps, verify: verify,
                  waitSeconds: (o["waitSeconds"] as? NSNumber)?.intValue,
                  stepsHash: Remediations.validHash(o["stepsHash"]), decidedAt: d(o["decidedAt"]),
                  decisionReason: s(o["decisionReason"]), startedAt: d(o["startedAt"]), updatedAt: d(o["updatedAt"]),
                  error: s(o["error"]), message: s(o["message"]))
    }

    public var isSsh: Bool { targetKind == "ssh" || (deviceId?.hasPrefix("ssh-") ?? false) }
    public var tone: Remediations.Tone { Remediations.tone(state) }
    /// PROPOSED and not past its expiry: waits for the person's decision.
    public func isPending(now: Date) -> Bool {
        state == "PROPOSED" && (expiresAt.map { $0 > now } ?? true)
    }
    /// The state the person sees: a PROPOSED one past its expiry reads as EXPIRED at once (as on the server).
    public func effectiveState(now: Date) -> String {
        state == "PROPOSED" && !isPending(now: now) ? "EXPIRED" : state
    }
    /// The newest time it moved.
    public var lastChange: Date? { finishedAt ?? updatedAt ?? createdAt }
}

/// The list reply: the proposals and how many wait for a decision.
public struct RemediationList: Equatable, Sendable {
    public var items: [RemediationProposal]
    public var pendingCount: Int
    /// `canApprove` of the reply: an admin or owner signed in here. Missing (an older server): true.
    public var canApprove: Bool

    public init(items: [RemediationProposal], pendingCount: Int, canApprove: Bool = true) {
        self.items = items; self.pendingCount = pendingCount; self.canApprove = canApprove
    }
}

/// The list's chips: Onay bekleyen / Süren / Biten / Tümü.
public enum RemediationFilter: String, CaseIterable, Identifiable, Sendable {
    case pending, running, finished, all
    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .pending: return L.t("Onay bekleyen")
        case .running: return L.t("Süren")
        case .finished: return L.t("Biten")
        case .all: return L.t("Tümü")
        }
    }

    public func matches(_ p: RemediationProposal, now: Date) -> Bool {
        let state = p.effectiveState(now: now)
        switch self {
        case .all: return true
        case .pending: return state == "PROPOSED"
        case .running: return Remediations.runningStates.contains(state)
        case .finished: return Remediations.finalStates.contains(state)
        }
    }
}

/// A local notification about a proposal (the gateway pushes the same events to phones with FCM).
public struct RemediationNotice: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case proposed, finished }
    public var id: String
    public var kind: Kind
    public var state: String
    public var title: String
    public var body: String
}

/// Texts, paths, the state mapping and the parsing helpers of proposals and the journal reset.
public enum Remediations {
    /// The colour of a state badge.
    public enum Tone: String, Sendable {
        /// SUCCEEDED: green.
        case success
        /// FAILED: red.
        case failure
        /// PARTIAL / VERIFY_FAILED (and an UNKNOWN / INTERRUPTED step): orange.
        case warning
        /// PROPOSED: waits for the person (accent colour).
        case pending
        /// APPROVED / RUNNING / VERIFYING: blue.
        case progress
        /// REJECTED / EXPIRED / CANCELLED, a skipped step, a state this app does not know: grey.
        case neutral
    }

    public static let allStates = ["PROPOSED", "APPROVED", "REJECTED", "EXPIRED", "CANCELLED", "RUNNING", "VERIFYING",
                                   "SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED"]
    public static let runningStates: Set<String> = ["APPROVED", "RUNNING", "VERIFYING"]
    public static let finalStates: Set<String> = ["REJECTED", "EXPIRED", "CANCELLED", "SUCCEEDED", "FAILED", "PARTIAL",
                                                  "VERIFY_FAILED"]
    /// The ends the server notifies about (and so do the apps).
    public static let notifiedEnds: Set<String> = ["SUCCEEDED", "FAILED", "PARTIAL", "VERIFY_FAILED"]
    /// İptal: before the next step starts.
    public static let cancellableStates: Set<String> = ["APPROVED", "RUNNING"]

    /// The list asks for this many (the server allows 1–200).
    public static let listLimit = 200
    /// While the list or a moving proposal is open it is read again this often.
    public static let refreshEvery: TimeInterval = 5
    /// The count on Onaylar is read this often while signed in.
    public static let badgeEvery: TimeInterval = 30
    /// The reason of a rejection (the server allows 500 characters).
    public static let maxReason = 500

    public static func tone(_ state: String) -> Tone {
        switch state {
        case "SUCCEEDED": return .success
        case "FAILED": return .failure
        case "PARTIAL", "VERIFY_FAILED": return .warning
        case "PROPOSED": return .pending
        case "APPROVED", "RUNNING", "VERIFYING": return .progress
        default: return .neutral
        }
    }

    /// The badge text of a proposal's state, in the app's language.
    public static func stateText(_ state: String) -> String {
        switch state {
        case "PROPOSED": return L.t("Onay bekliyor")
        case "APPROVED": return L.t("Onay alındı")
        case "REJECTED": return L.t("Reddedildi")
        case "EXPIRED": return L.t("Süresi doldu")
        case "CANCELLED": return L.t("İptal edildi")
        case "RUNNING": return L.t("Çalışıyor")
        case "VERIFYING": return L.t("Doğrulanıyor")
        case "SUCCEEDED": return L.t("Başarılı")
        case "FAILED": return L.t("Başarısız")
        case "PARTIAL": return L.t("Kısmen çalıştı")
        case "VERIFY_FAILED": return L.t("Doğrulama geçmedi")
        default: return state
        }
    }

    /// What the state means for the person (nil: nothing to add).
    public static func warning(_ state: String) -> String? {
        switch state {
        case "PROPOSED":
            return L.t("Sen onaylamadan hiçbir adım çalışmaz; cihaz tam yetkide ya da otonom modda olsa bile.")
        case "PARTIAL":
            return L.t("Bazı adımlar çalıştı ya da çalışmış olabilir, sonra çalışma durdu; kalan adımlar çalışmadı. Cihazı kontrol et; hiçbir şey yeniden denenmez.")
        case "VERIFY_FAILED":
            return L.t("Adımlar çalıştı ama bir doğrulama geçmedi. Hiçbir şey yeniden denenmez; sonuçlara bak.")
        case "FAILED":
            return L.t("Bir adım başarısız oldu ve önceki hiçbir adım başarılı olmadı; kalan adımlar çalışmadı. Hiçbir şey yeniden denenmez.")
        case "EXPIRED":
            return L.t("Zamanında onaylanmadı; hiçbir adım çalışmadı.")
        default:
            return nil
        }
    }

    /// PARTIAL and VERIFY_FAILED are shown as warnings (orange); FAILED as an error; the rest as information.
    public static func isWarning(_ state: String) -> Bool { state == "PARTIAL" || state == "VERIFY_FAILED" }

    public static func riskText(_ risk: String) -> String {
        switch risk {
        case "low": return L.t("Düşük risk")
        case "medium": return L.t("Orta risk")
        case "high": return L.t("Yüksek risk")
        default: return risk
        }
    }

    public static func riskTone(_ risk: String) -> Tone {
        switch risk {
        case "high": return .failure
        case "medium": return .warning
        default: return .neutral
        }
    }

    /// A step's tool in words.
    public static func toolText(_ tool: String) -> String {
        switch tool {
        case "service_action": return L.t("Servis işlemi")
        case "docker_container_action": return L.t("Konteyner işlemi")
        case "server_restart_owner": return L.t("Sahip süreci yeniden başlat")
        case "server_process_signal": return L.t("Sürece sinyal")
        case "server_cleanup_run": return L.t("Sunucu temizliği")
        case "process_kill": return L.t("Süreci sonlandır")
        case "fs_delete": return L.t("Dosya sil")
        case "scheduled_task_run_now": return L.t("Zamanlanmış görevi şimdi çalıştır")
        case "machine_power": return L.t("Makineyi yeniden başlat")
        default: return tool
        }
    }

    /// A verification check's kind in words.
    public static func checkText(_ kind: String) -> String {
        switch kind {
        case "service_active": return L.t("Servis durumu")
        case "container_running": return L.t("Konteyner durumu")
        case "disk_below": return L.t("Disk doluluğu sınırın altında")
        case "endpoint_ok": return L.t("Uç nokta kontrolü")
        case "alert_resolved": return L.t("Alarm çözüldü")
        case "metric_below": return L.t("Ölçüm sınırın altında")
        default: return kind
        }
    }

    /// The expected outcome of a check in words ("çalışıyor", "durmuş"…).
    public static func expectText(_ expect: String) -> String {
        switch expect {
        case "active", "running": return L.t("çalışıyor")
        case "inactive", "stopped": return L.t("durmuş")
        case "below": return L.t("sınırın altında")
        case "ok": return L.t("başarılı")
        case "resolved": return L.t("çözüldü")
        default: return expect
        }
    }

    /// The text of a step's result state (an operation state, or SKIPPED).
    public static func stepStateText(_ state: String) -> String {
        state == "SKIPPED" ? L.t("Atlandı") : ApprovedOperations.stateText(state)
    }

    public static func stepTone(_ state: String) -> Tone {
        switch ApprovedOperations.tone(state) {
        case .success: return .success
        case .failure: return .failure
        case .warning: return .warning
        case .progress: return .progress
        case .neutral: return .neutral
        }
    }

    /// The warning under a step that ended UNKNOWN / INTERRUPTED (it may have run).
    public static func stepWarning(_ result: RemediationStepResult?) -> String? {
        guard let state = result?.state, ApprovedOperations.needsAttention(state) else { return nil }
        return ApprovedOperations.warning(state)
    }

    /// "service: nginx · action: restart": the arguments on one line.
    public static func argsLine(_ args: [RemediationArg]) -> String {
        args.map { "\($0.key): \($0.value)" }.joined(separator: " · ")
    }

    /// The confirmation before Onayla: every step in order, as the person will approve it.
    public static func approvalSteps(_ p: RemediationProposal) -> String {
        p.steps.map { step in
            let args = argsLine(step.args)
            return "\(step.index + 1). \(toolText(step.tool))" + (args.isEmpty ? "" : " — \(args)")
        }.joined(separator: "\n")
    }

    public static func approvalTitle(_ p: RemediationProposal) -> String {
        L.f("Bu {0} adım {1} üzerinde çalışsın mı?", p.steps.count, targetText(p))
    }

    public static var approvalNote: String {
        L.t("Yalnız bu adımlar, bu sırayla ve bir kez çalışır. Bir adım başarısız olursa çalışma durur; hiçbir şey yeniden denenmez.")
    }

    /// "web-1", "web-1 (SSH)", or the id's start when the device is gone.
    public static func targetText(_ p: RemediationProposal) -> String {
        let name = p.deviceName ?? p.deviceId.map { String($0.prefix(12)) } ?? "–"
        return p.isSsh ? L.f("{0} (SSH)", name) : name
    }

    /// "3 sa", "4 dk 10 sn", "süresi doldu": until a pending proposal can no longer be approved.
    public static func expiryText(_ p: RemediationProposal, now: Date) -> String {
        guard let at = p.expiresAt else { return "–" }
        return Texts.remaining(at, now: now)
    }

    /// "Doğrulamadan önce 30 sn beklenir."
    public static func waitText(_ seconds: Int?) -> String? {
        guard let seconds, seconds > 0 else { return nil }
        return L.f("Doğrulamadan önce {0} sn beklenir.", seconds)
    }

    /// The list's progress text of a running proposal: "Adım 2/3", "Doğrulanıyor".
    public static func progressText(_ p: RemediationProposal) -> String? {
        guard p.state == "RUNNING" || p.state == "APPROVED" else { return nil }
        guard !p.steps.isEmpty else { return nil }
        let done = p.steps.filter { step in
            guard let s = step.result?.state else { return false }
            return s != "RUNNING" && !ApprovedOperations.inProgressStates.contains(s)
        }.count
        return L.f("Adım {0}/{1}", min(done + 1, p.steps.count), p.steps.count)
    }

    // MARK: actions

    /// Approve / reject need an operator or higher (the server checks again); an unknown role is let through.
    public static func canDecide(role: String?) -> Bool { DeviceFiles.allows(role, least: 1) }

    /// Onayla: a pending proposal whose detail (with a valid stepsHash) is on screen, for a person
    /// the server lets approve (`canApprove`: admin; an operator only rejects or cancels).
    public static func canApprove(_ p: RemediationProposal, role: String?, now: Date) -> Bool {
        p.viewerCanApprove && p.isDetail && p.isPending(now: now) && p.stepsHash != nil && !p.steps.isEmpty && canDecide(role: role)
    }

    public static func canReject(_ p: RemediationProposal, role: String?, now: Date) -> Bool {
        p.isPending(now: now) && canDecide(role: role)
    }

    /// İptal: an approved or running proposal (stops before the next step).
    public static func canCancel(_ p: RemediationProposal, role: String?) -> Bool {
        cancellableStates.contains(p.state) && canDecide(role: role)
    }

    /// The reason sent with Reddet: trimmed, at most 500 characters, nil when empty.
    public static func reason(_ raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(maxReason))
    }

    // MARK: list

    /// Pending first (the oldest expiry first), then the rest newest first.
    public static func sort(_ items: [RemediationProposal], now: Date) -> [RemediationProposal] {
        items.sorted { a, b in
            let pa = a.isPending(now: now), pb = b.isPending(now: now)
            if pa != pb { return pa }
            let x = a.createdAt ?? .distantPast, y = b.createdAt ?? .distantPast
            return x != y ? x > y : a.id > b.id
        }
    }

    public static func filter(_ items: [RemediationProposal], _ filter: RemediationFilter, now: Date) -> [RemediationProposal] {
        items.filter { filter.matches($0, now: now) }
    }

    /// The count on Onaylar when the server's pendingCount is missing.
    public static func pendingCount(_ items: [RemediationProposal], now: Date) -> Int {
        items.filter { $0.isPending(now: now) }.count
    }

    /// The list reply {items, pendingCount, observedAt}: items without an id left out.
    public static func parseList(_ value: Any?, now: Date = Date()) -> RemediationList {
        let o = value as? [String: Any]
        let items = sort((o?["items"] as? [Any] ?? []).compactMap { RemediationProposal(json: $0) }, now: now)
        let count = (o?["pendingCount"] as? NSNumber)?.intValue ?? pendingCount(items, now: now)
        return RemediationList(items: items, pendingCount: max(0, count), canApprove: flag(o?["canApprove"]))
    }

    /// The detail reply {item: {...}, canApprove} (also the answer of approve / reject / cancel, without canApprove).
    public static func parseDetail(_ value: Any?) -> RemediationProposal? {
        let o = value as? [String: Any]
        guard var p = RemediationProposal(json: o?["item"]) else { return nil }
        p.viewerCanApprove = flag(o?["canApprove"])
        return p
    }

    /// `canApprove`: only an explicit false hides Onayla (an older server sends none).
    static func flag(_ value: Any?) -> Bool { (value as? Bool) ?? true }

    /// Under a pending proposal for a person who may not approve (an operator).
    public static var adminOnlyText: String { L.t("Öneriyi yalnız yönetici onaylayabilir; siz reddedebilirsiniz.") }

    /// The window's title: every device, or one device opened from its card.
    public static func title(deviceName: String?) -> String {
        guard let deviceName, !deviceName.isEmpty else { return L.t("Öneriler") }
        return L.f("Öneriler — {0}", deviceName)
    }

    /// What to notify about after a read: a new pending proposal, or one this app saw running that ended.
    /// `known` maps ids to the state of the previous read (empty on the first read: pending ones are announced).
    public static func notices(known: [String: String], items: [RemediationProposal], now: Date) -> [RemediationNotice] {
        items.compactMap { p in
            let state = p.effectiveState(now: now)
            let before = known[p.id]
            if state == "PROPOSED", before == nil {
                return RemediationNotice(id: p.id, kind: .proposed, state: state,
                                         title: L.f("Düzeltme önerisi onay bekliyor · {0}", targetText(p)), body: p.title)
            }
            if notifiedEnds.contains(state), let before, before != state, !finalStates.contains(before) {
                return RemediationNotice(id: p.id, kind: .finished, state: state,
                                         title: stateText(state) + " · " + targetText(p), body: p.title)
            }
            return nil
        }
    }

    /// The states of a read, for the next `notices`.
    public static func states(_ items: [RemediationProposal], now: Date) -> [String: String] {
        Dictionary(items.map { ($0.id, $0.effectiveState(now: now)) }, uniquingKeysWith: { a, _ in a })
    }

    // MARK: paths

    /// GET /api/remediations?state=&deviceId=&limit=; nil for a state the server does not know or a
    /// device id it would refuse (`deviceId`: the device card's Öneriler, a device uuid or "ssh-…").
    public static func listPath(state: String? = nil, deviceId: String? = nil, limit: Int = listLimit) -> String? {
        var query: [String] = []
        if let state {
            guard allStates.contains(state) else { return nil }
            query.append("state=\(state)")
        }
        if let deviceId {
            guard let id = ApprovedOperations.validDeviceId(deviceId) else { return nil }
            query.append("deviceId=\(id)")
        }
        query.append("limit=\(min(max(limit, 1), 200))")
        return "/api/remediations?" + query.joined(separator: "&")
    }

    /// GET /api/remediations/<uuid> (and …/approve, …/reject, …/cancel); nil for an id that is not a UUID.
    public static func detailPath(id: String, action: String? = nil) -> String? {
        guard let uuid = UUID(uuidString: id) else { return nil }
        let base = "/api/remediations/\(uuid.uuidString.lowercased())"
        guard let action else { return base }
        guard ["approve", "reject", "cancel"].contains(action) else { return nil }
        return base + "/" + action
    }

    /// POST /api/devices/<uuid>/operation-journal/reset; nil for an SSH server or an id that is not a UUID.
    public static func journalResetPath(deviceId: String) -> String? {
        guard let uuid = UUID(uuidString: deviceId) else { return nil }
        return "/api/devices/\(uuid.uuidString.lowercased())/operation-journal/reset"
    }

    // MARK: errors

    /// The text of a refused read or decision.
    public static func errorText(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch (g.status, g.code) {
        case (404, "remediation_not_found"): return L.t("Öneri bulunamadı.")
        case (404, _): return L.t("Bu sunucu düzeltme önerilerini henüz desteklemiyor.")
        case (409, "remediation_expired"): return L.t("Önerinin süresi doldu; artık onaylanamaz.")
        case (409, "remediation_not_pending"): return L.t("Bu öneri artık onay beklemiyor.")
        case (409, "steps_hash_mismatch"): return L.t("Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak.")
        case (409, "remediation_not_cancellable"): return L.t("Bu öneri artık iptal edilemez.")
        case (403, "human_approval_required"): return L.t("Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.")
        case (403, _): return L.t("Bu işlem için operatör ya da daha yüksek bir rol gerekiyor.")
        case (400, _): return L.t("Geçersiz istek.")
        default: return g.message
        }
    }

    // MARK: operation journal

    /// The device card's warning when the agent reports `operationJournal: "corrupt"`.
    public static func journalCorrupt(_ value: String?) -> Bool { value == "corrupt" }

    /// "Günlüğü sıfırla" is offered to operators and higher on an agent device (not an SSH server).
    public static func canResetJournal(deviceId: String, role: String?) -> Bool {
        journalResetPath(deviceId: deviceId) != nil && DeviceFiles.allows(role, least: 1)
    }

    public static var journalTitle: String { L.t("İşlem günlüğü bozuk") }
    public static var journalText: String { L.t("Cihazın işlem günlüğü okunamıyor. Ajan, günlük sıfırlanana kadar yeni yüksek riskli işlemleri reddeder.") }
    public static var journalButton: String { L.t("Günlüğü sıfırla") }
    public static var journalConfirmTitle: String { L.t("İşlem günlüğü sıfırlansın mı?") }
    public static var journalConfirmText: String { L.t("Bozuk günlük silinmez: cihazda yanına taşınır (en çok 3 kopya saklanır) ve yeni, boş bir günlük başlar. Cihaz eski işlemlerin durumunu bu günlükten artık okuyamaz; sunucudaki İşlemler listesi kalır. Tekrar kullanım koruması olduğu gibi kalır.") }
    public static var journalDone: String { L.t("Günlük sıfırlandı.") }

    /// The text of a refused reset.
    public static func journalErrorText(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch (g.status, g.code) {
        case (403, "human_approval_required"): return L.t("Bu kararı yalnız uygulamada oturum açmış bir kişi verebilir.")
        case (403, _): return L.t("Bu işlem için operatör ya da daha yüksek bir rol gerekiyor.")
        case (404, "device_not_found"): return L.t("Cihaz bulunamadı.")
        case (404, _): return L.t("Bu sunucu günlük sıfırlamayı henüz desteklemiyor.")
        case (409, "agent_update_required"): return L.t("Bu cihazın ajanı günlüğü sıfırlayamıyor; önce ajanı güncelle.")
        case (409, "device_offline"): return L.t("Cihaz çevrimdışı; çevrimiçi olunca yeniden dene.")
        case (409, "journal_not_corrupt"): return L.t("Günlük zaten sağlam; sıfırlamaya gerek yok.")
        case (422, let code) where !code.isEmpty: return L.f("Günlük sıfırlanamadı: {0}", code)
        default: return g.message
        }
    }

    // MARK: parsing helpers

    static func string(_ value: Any?) -> String? {
        guard let text = value as? String, !text.isEmpty else { return nil }
        return text
    }

    static func date(_ value: Any?) -> Date? {
        string(value).flatMap(GatewayDates.parse)
    }

    /// A lower-case 64-hex sha256, else nil.
    static func validHash(_ value: Any?) -> String? {
        guard let text = value as? String, text.count == 64,
              text.allSatisfy({ "0123456789abcdef".contains($0) }) else { return nil }
        return text
    }

    /// The arguments as sorted `key: value` lines; a nested value is compact JSON.
    static func args(_ value: Any?) -> [RemediationArg] {
        guard let o = value as? [String: Any] else { return [] }
        return o.keys.sorted().compactMap { key in
            guard let text = argText(o[key]) else { return nil }
            return RemediationArg(key: key, value: text)
        }
    }

    static func argText(_ value: Any?) -> String? {
        guard let value, !(value is NSNull) else { return nil }
        if let s = value as? String { return s }
        if let n = value as? NSNumber {
            return CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
        }
        if JSONSerialization.isValidJSONObject(value),
           let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]),
           let s = String(data: data, encoding: .utf8) {
            return s
        }
        return nil
    }

    static func step(_ value: Any, index: Int) -> RemediationStep? {
        guard let o = value as? [String: Any], let tool = string(o["tool"]) else { return nil }
        var result: RemediationStepResult?
        if let r = o["result"] as? [String: Any], let state = string(r["state"]) {
            result = RemediationStepResult(state: state.uppercased(), operationId: string(r["operationId"]),
                                           error: string(r["error"]), runId: string(r["runId"]))
        }
        return RemediationStep(index: index, tool: tool, args: args(o["args"]), why: o["why"] as? String ?? "",
                               risk: string(o["risk"])?.lowercased() ?? "", result: result)
    }

    static func check(_ value: Any, index: Int) -> RemediationCheck? {
        guard let o = value as? [String: Any], let kind = string(o["kind"]) else { return nil }
        let r = o["result"] as? [String: Any]
        let ok = (r?["ok"] as? NSNumber).map(\.boolValue)
        let observed = r.flatMap { argText($0["observed"]) }
        return RemediationCheck(index: index, kind: kind, args: args(o["args"]), expect: string(o["expect"]) ?? "",
                                ok: ok, observed: observed)
    }
}

extension GatewayClient {
    /// "Öneriler": GET /api/remediations (pending first; the chips filter locally) and the count of pending ones.
    /// `deviceId`: one device's proposals only (the device card's Öneriler).
    public func remediations(token: String, deviceId: String? = nil, limit: Int = Remediations.listLimit) async throws -> RemediationList {
        guard let path = Remediations.listPath(deviceId: deviceId, limit: limit) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return Remediations.parseList(json)
    }

    /// One proposal with its diagnosis, steps, checks, results and stepsHash.
    public func remediation(token: String, id: String) async throws -> RemediationProposal {
        try await remediationCall("GET", id: id, action: nil, token: token, body: nil)
    }

    /// Onayla: `stepsHash` must be the one of the detail the person looked at (else 409 steps_hash_mismatch).
    public func approveRemediation(token: String, id: String, stepsHash: String) async throws -> RemediationProposal {
        guard let hash = Remediations.validHash(stepsHash) else {
            throw GatewayError(.http, 409, "steps_hash_mismatch",
                               L.t("Adımlar gördüğünden farklı. Öneriyi yeniden okuyup adımlara tekrar bak."))
        }
        return try await remediationCall("POST", id: id, action: "approve", token: token, body: ["stepsHash": hash])
    }

    /// Reddet, with an optional reason (at most 500 characters).
    public func rejectRemediation(token: String, id: String, reason: String?) async throws -> RemediationProposal {
        var body: [String: Any] = [:]
        if let reason = reason.flatMap(Remediations.reason) { body["reason"] = reason }
        return try await remediationCall("POST", id: id, action: "reject", token: token, body: body)
    }

    /// İptal: no further step starts (the one in flight finishes).
    public func cancelRemediation(token: String, id: String) async throws -> RemediationProposal {
        try await remediationCall("POST", id: id, action: "cancel", token: token, body: [:])
    }

    private func remediationCall(_ method: String, id: String, action: String?, token: String,
                                 body: [String: Any]?) async throws -> RemediationProposal {
        guard let path = Remediations.detailPath(id: id, action: action) else {
            throw GatewayError(.http, 404, "remediation_not_found", L.t("Öneri bulunamadı."))
        }
        let json = try await sendJSON(method, path, token: token, body: body)
        guard let p = Remediations.parseDetail(json) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return p
    }

    /// "Günlüğü sıfırla": the corrupt journal is moved aside on the device; returns where (nil when not said).
    @discardableResult
    public func resetOperationJournal(token: String, deviceId: String) async throws -> String? {
        guard let path = Remediations.journalResetPath(deviceId: deviceId) else {
            throw GatewayError(.http, 404, "device_not_found", L.t("Cihaz bulunamadı."))
        }
        let json = try await sendJSON("POST", path, token: token, body: [:])
        return (json as? [String: Any])?["movedTo"] as? String
    }
}
