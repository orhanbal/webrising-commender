import Foundation

// Onaylar → "İşlemler" (P6a, V2 B03): every approval-gated high-risk operation
// and where its delivery stands, GET /api/operations?deviceId=&limit= and
// GET /api/operations/:id (docs/OPERATION_STATE_MACHINE.md). Read-only: the apps
// list them, warn about UNKNOWN / INTERRUPTED (it may have run; a retry needs a
// new approval) and show one operation's detail with its result. Nothing here
// runs an operation again. The Mac app and the iPhone app both use it.
//
// Not `Operation`: Foundation already has a class of that name.

/// One operation as the server reports it. Odd or missing fields never fail the parse.
public struct ApprovedOperation: Equatable, Identifiable, Sendable {
    public var id: String
    /// The device uuid, or the SSH server's target_id ("ssh-" + 24 hex).
    public var deviceId: String?
    public var deviceName: String?
    /// "agent" (the server also says "device" in its plan) or "ssh".
    public var targetKind: String
    public var actionKind: String
    /// Masked by the server: the kind and the identifiers the audit log keeps, never a command body.
    public var summary: String
    /// The raw state (APPROVED … DENIED); an unknown one is kept as sent.
    public var state: String
    public var error: String?
    public var requestedBy: String
    public var createdAt: Date?
    public var updatedAt: Date?
    public var finishedAt: Date?
    /// Detail only: the server's sentence about the state.
    public var message: String?
    /// Detail only (operator and up): the stored result as pretty JSON, nil when absent or null.
    public var resultText: String?

    public init(id: String, deviceId: String? = nil, deviceName: String? = nil, targetKind: String = "agent",
                actionKind: String = "", summary: String = "", state: String = "UNKNOWN", error: String? = nil,
                requestedBy: String = "", createdAt: Date? = nil, updatedAt: Date? = nil, finishedAt: Date? = nil,
                message: String? = nil, resultText: String? = nil) {
        self.id = id; self.deviceId = deviceId; self.deviceName = deviceName; self.targetKind = targetKind
        self.actionKind = actionKind; self.summary = summary; self.state = state; self.error = error
        self.requestedBy = requestedBy; self.createdAt = createdAt; self.updatedAt = updatedAt
        self.finishedAt = finishedAt; self.message = message; self.resultText = resultText
    }

    /// One item of the list or the detail's `item`; nil without an id.
    public init?(json value: Any?) {
        guard let o = value as? [String: Any], let id = ApprovedOperations.string(o["id"]) else { return nil }
        let s = ApprovedOperations.string
        let d = ApprovedOperations.date
        self.init(id: id, deviceId: s(o["deviceId"]), deviceName: s(o["deviceName"]),
                  targetKind: s(o["targetKind"]) ?? "agent", actionKind: s(o["actionKind"]) ?? "",
                  summary: o["summary"] as? String ?? "", state: s(o["state"])?.uppercased() ?? "UNKNOWN",
                  error: s(o["error"]), requestedBy: o["requestedBy"] as? String ?? "",
                  createdAt: d(o["createdAt"]), updatedAt: d(o["updatedAt"]), finishedAt: d(o["finishedAt"]),
                  message: s(o["message"]), resultText: ApprovedOperations.resultText(o["result"]))
    }

    public var isSsh: Bool { targetKind == "ssh" || (deviceId?.hasPrefix("ssh-") ?? false) }
    public var tone: ApprovedOperations.Tone { ApprovedOperations.tone(state) }
    public var needsAttention: Bool { ApprovedOperations.needsAttention(state) }
    /// The newest time the operation moved (for the list and the badge window).
    public var lastChange: Date? { finishedAt ?? updatedAt ?? createdAt }
}

/// The list's chips: Tümü / Dikkat gerektiren / Süren / Biten.
public enum OperationFilter: String, CaseIterable, Identifiable, Sendable {
    case all, attention, running, finished
    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: return L.t("Tümü")
        case .attention: return L.t("Dikkat gerektiren")
        case .running: return L.t("Süren")
        case .finished: return L.t("Biten")
        }
    }

    public func matches(_ op: ApprovedOperation) -> Bool {
        switch self {
        case .all: return true
        case .attention: return op.needsAttention
        case .running: return ApprovedOperations.inProgressStates.contains(op.state)
        case .finished: return ApprovedOperations.finalStates.contains(op.state)
        }
    }
}

/// Texts, paths, the state mapping and the parsing helpers of `ApprovedOperation`.
public enum ApprovedOperations {
    /// The colour of a state badge.
    public enum Tone: String, Sendable {
        /// SUCCEEDED: green.
        case success
        /// FAILED: red.
        case failure
        /// UNKNOWN / INTERRUPTED: orange.
        case warning
        /// NOT_EXECUTED_PROVEN / DENIED (and a state this app does not know): grey.
        case neutral
        /// APPROVED / DISPATCHED / ACCEPTED / RUNNING: blue.
        case progress
    }

    public static let inProgressStates: Set<String> = ["APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING"]
    public static let finalStates: Set<String> = ["SUCCEEDED", "FAILED", "INTERRUPTED", "NOT_EXECUTED_PROVEN", "DENIED"]
    public static let attentionStates: Set<String> = ["UNKNOWN", "INTERRUPTED"]

    /// The list asks for this many (the server allows 1–200); the chips filter on the phone / Mac.
    public static let listLimit = 200
    /// While the list is open it is read again this often.
    public static let refreshEvery: TimeInterval = 10
    /// The badge on Onaylar counts UNKNOWN / INTERRUPTED operations that moved within this window
    /// (an INTERRUPTED one is final and stays in the list for 90 days; the badge should not).
    public static let attentionWindow: TimeInterval = 24 * 3600
    /// The badge is read this often while the app is signed in.
    public static let badgeEvery: TimeInterval = 30
    /// The detail shows at most this much of the result (the server keeps up to 64 KiB).
    public static let maxResultCharacters = 16_000

    public static func tone(_ state: String) -> Tone {
        switch state {
        case "SUCCEEDED": return .success
        case "FAILED": return .failure
        case "UNKNOWN", "INTERRUPTED": return .warning
        case "APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING": return .progress
        default: return .neutral
        }
    }

    public static func needsAttention(_ state: String) -> Bool { attentionStates.contains(state) }

    /// The badge text of a state, in the app's language.
    public static func stateText(_ state: String) -> String {
        switch state {
        case "APPROVED": return L.t("Onay alındı")
        case "DISPATCHED": return L.t("Gönderildi")
        case "ACCEPTED": return L.t("Cihaz aldı")
        case "RUNNING": return L.t("Çalışıyor")
        case "SUCCEEDED": return L.t("Başarılı")
        case "FAILED": return L.t("Başarısız")
        case "INTERRUPTED": return L.t("Yarıda kaldı")
        case "UNKNOWN": return L.t("Belirsiz")
        case "NOT_EXECUTED_PROVEN": return L.t("Çalışmadı")
        case "DENIED": return L.t("Reddedildi")
        default: return state
        }
    }

    /// The warning under an operation (nil: nothing to warn about).
    public static func warning(_ state: String) -> String? {
        switch state {
        case "UNKNOWN": return L.t("Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister.")
        case "INTERRUPTED": return L.t("Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister.")
        case "NOT_EXECUTED_PROVEN": return L.t("Çalışmadı; onay iade edildi.")
        default: return nil
        }
    }

    /// GET /api/operations?deviceId=…&limit=…; nil for a device id the server would refuse.
    public static func listPath(deviceId: String? = nil, state: String? = nil, limit: Int = listLimit) -> String? {
        var query: [String] = []
        if let state {
            guard inProgressStates.contains(state) || finalStates.contains(state) || state == "UNKNOWN" else { return nil }
            query.append("state=\(state)")
        }
        if let deviceId {
            guard let id = validDeviceId(deviceId) else { return nil }
            query.append("deviceId=\(id)")
        }
        query.append("limit=\(min(max(limit, 1), 200))")
        return "/api/operations?" + query.joined(separator: "&")
    }

    /// GET /api/operations/<uuid>; nil for an id that is not a UUID.
    public static func detailPath(id: String) -> String? {
        guard let uuid = UUID(uuidString: id) else { return nil }
        return "/api/operations/\(uuid.uuidString.lowercased())"
    }

    /// A device uuid or an SSH server's "ssh-" + 24 hex, lower-cased; nil otherwise.
    public static func validDeviceId(_ id: String) -> String? {
        let lower = id.lowercased()
        if UUID(uuidString: lower) != nil { return lower }
        if lower.count == 28, lower.hasPrefix("ssh-"), lower.dropFirst(4).allSatisfy({ "0123456789abcdef".contains($0) }) {
            return lower
        }
        return nil
    }

    /// The list reply {items: [...], observedAt}: newest first, items without an id left out.
    public static func parseList(_ value: Any?) -> [ApprovedOperation] {
        let items = (value as? [String: Any])?["items"] as? [Any] ?? []
        return sort(items.compactMap { ApprovedOperation(json: $0) })
    }

    /// The detail reply {item: {...}}.
    public static func parseDetail(_ value: Any?) -> ApprovedOperation? {
        ApprovedOperation(json: (value as? [String: Any])?["item"])
    }

    /// Newest first (by creation; the id is a UUIDv7, so it breaks ties in time order).
    public static func sort(_ items: [ApprovedOperation]) -> [ApprovedOperation] {
        items.sorted { a, b in
            let x = a.createdAt ?? .distantPast, y = b.createdAt ?? .distantPast
            return x != y ? x > y : a.id > b.id
        }
    }

    public static func filter(_ items: [ApprovedOperation], _ filter: OperationFilter) -> [ApprovedOperation] {
        items.filter(filter.matches)
    }

    /// The badge on Onaylar: UNKNOWN / INTERRUPTED operations that moved within the last 24 hours.
    public static func attentionCount(_ items: [ApprovedOperation], now: Date) -> Int {
        items.filter { op in
            guard op.needsAttention else { return false }
            guard let at = op.lastChange else { return true }
            return now.timeIntervalSince(at) <= attentionWindow
        }.count
    }

    /// The action's name: the approvals' wording, else the raw kind.
    public static func actionText(_ op: ApprovedOperation) -> String {
        let label = Texts.kindLabel(op.actionKind)
        return label.isEmpty ? L.t("İşlem") : label
    }

    /// "web-1", "web-1 (SSH)", or the id's start when the device is gone.
    public static func targetText(_ op: ApprovedOperation) -> String {
        let name = op.deviceName ?? op.deviceId.map { String($0.prefix(12)) } ?? "–"
        return op.isSsh ? L.f("{0} (SSH)", name) : name
    }

    /// The list's time: "14:05" today, with the date otherwise.
    public static func timeText(_ date: Date?, now: Date) -> String {
        ServerAlertContexts.timeText(date, now: now)
    }

    /// The detail's full time.
    public static func fullTimeText(_ date: Date?) -> String {
        guard let date else { return "–" }
        let f = DateFormatter()
        f.locale = L.locale
        f.dateStyle = .medium
        f.timeStyle = .medium
        return f.string(from: date)
    }

    /// The stored result as readable JSON, at most `maxResultCharacters`; nil when absent or null.
    public static func resultText(_ value: Any?) -> String? {
        guard let value, !(value is NSNull) else { return nil }
        var text: String
        if let s = value as? String {
            text = s
        } else if JSONSerialization.isValidJSONObject(value),
                  let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
                  let s = String(data: data, encoding: .utf8) {
            text = s
        } else if let n = value as? NSNumber {
            text = CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
        } else {
            return nil
        }
        if text.count > maxResultCharacters {
            text = String(text.prefix(maxResultCharacters)) + "\n" + L.t("… (kısaltıldı)")
        }
        return text
    }

    /// The text of a refused read.
    public static func errorText(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch (g.status, g.code) {
        case (404, "operation_not_found"): return L.t("İşlem bulunamadı.")
        case (404, _): return L.t("Bu sunucu işlem listesini henüz desteklemiyor.")
        case (400, _): return L.t("Geçersiz istek.")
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
}

extension GatewayClient {
    /// "İşlemler": GET /api/operations (newest first; the chips filter locally).
    public func approvedOperations(token: String, deviceId: String? = nil,
                                   limit: Int = ApprovedOperations.listLimit) async throws -> [ApprovedOperation] {
        guard let path = ApprovedOperations.listPath(deviceId: deviceId, limit: limit) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return ApprovedOperations.parseList(json)
    }

    /// One operation with the server's message and (operator and up) its result.
    public func approvedOperation(token: String, id: String) async throws -> ApprovedOperation {
        guard let path = ApprovedOperations.detailPath(id: id) else {
            throw GatewayError(.http, 404, "operation_not_found", L.t("İşlem bulunamadı."))
        }
        let json = try await sendJSON("GET", path, token: token, body: nil)
        guard let op = ApprovedOperations.parseDetail(json) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return op
    }
}
