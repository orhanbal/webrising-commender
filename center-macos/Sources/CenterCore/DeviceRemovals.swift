import Foundation

/// AI device-removal proposals (docs/DEVICE_IDENTITY.md): the AI may only propose removing an
/// old, offline device record; a person decides in "Öneriler". "Onayla ve kaldır" needs an
/// admin in the app (the server's `canApprove`); the gateway refuses it with 409 device_online
/// when the device connected again meanwhile, and the proposal keeps waiting.
/// GET /api/device-removals, GET /api/device-removals/<id>, POST …/approve, POST …/reject.
public struct DeviceRemovalItem: Equatable, Identifiable, Sendable {
    public var id: String
    public var deviceId: String
    public var deviceName: String?
    public var hostname: String?
    public var platform: String?
    public var lastSeenAt: Date?
    public var online: Bool
    /// The AI's reason, as it wrote it.
    public var reason: String
    public var createdBy: String
    /// PROPOSED, REMOVED, REJECTED or EXPIRED.
    public var state: String
    public var createdAt: Date?
    public var expiresAt: Date?
    public var decidedBy: String?
    public var decidedAt: Date?

    public init(id: String, deviceId: String, deviceName: String? = nil, hostname: String? = nil,
                platform: String? = nil, lastSeenAt: Date? = nil, online: Bool = false, reason: String = "",
                createdBy: String = "", state: String = "PROPOSED", createdAt: Date? = nil, expiresAt: Date? = nil,
                decidedBy: String? = nil, decidedAt: Date? = nil) {
        self.id = id; self.deviceId = deviceId; self.deviceName = deviceName; self.hostname = hostname
        self.platform = platform; self.lastSeenAt = lastSeenAt; self.online = online; self.reason = reason
        self.createdBy = createdBy; self.state = state; self.createdAt = createdAt; self.expiresAt = expiresAt
        self.decidedBy = decidedBy; self.decidedAt = decidedAt
    }

    /// One list item or the detail's `item`; nil without an id or device id.
    public init?(json value: Any?) {
        let s = Remediations.string
        let d = Remediations.date
        guard let o = value as? [String: Any], let id = s(o["id"]), UUID(uuidString: id) != nil,
              let deviceId = s(o["deviceId"]) else { return nil }
        self.init(id: id.lowercased(), deviceId: deviceId, deviceName: s(o["deviceName"]), hostname: s(o["hostname"]),
                  platform: s(o["platform"]), lastSeenAt: d(o["lastSeenAt"]), online: (o["online"] as? Bool) ?? false,
                  reason: o["reason"] as? String ?? "", createdBy: o["createdBy"] as? String ?? "",
                  state: s(o["state"])?.uppercased() ?? "PROPOSED", createdAt: d(o["createdAt"]),
                  expiresAt: d(o["expiresAt"]), decidedBy: s(o["decidedBy"]), decidedAt: d(o["decidedAt"]))
    }

    /// Waits for a decision (and has not expired on this clock).
    public func isPending(now: Date) -> Bool {
        state == "PROPOSED" && (expiresAt.map { $0 > now } ?? true)
    }

    /// The name a person knows the device by.
    public var name: String {
        if let deviceName, !deviceName.isEmpty { return deviceName }
        if let hostname, !hostname.isEmpty { return hostname }
        return L.t("Bilinmeyen cihaz")
    }
}

public struct DeviceRemovalPage: Equatable, Sendable {
    public var items: [DeviceRemovalItem]
    public var pendingCount: Int
    /// This person may "Onayla ve kaldır" (an admin in the app); the button is hidden otherwise.
    public var canApprove: Bool

    public init(items: [DeviceRemovalItem] = [], pendingCount: Int = 0, canApprove: Bool = false) {
        self.items = items; self.pendingCount = pendingCount; self.canApprove = canApprove
    }

    public func pending(now: Date) -> [DeviceRemovalItem] { items.filter { $0.isPending(now: now) } }

    public static let empty = DeviceRemovalPage()
}

public enum DeviceRemovals {
    public static let listPath = "/api/device-removals"

    /// GET /api/device-removals/<uuid> (and …/approve, …/reject); nil for anything else.
    public static func path(id: String, action: String? = nil) -> String? {
        guard let uuid = UUID(uuidString: id) else { return nil }
        let base = listPath + "/" + uuid.uuidString.lowercased()
        guard let action else { return base }
        guard ["approve", "reject"].contains(action) else { return nil }
        return base + "/" + action
    }

    public static func parse(_ value: Any?) -> DeviceRemovalPage {
        guard let o = value as? [String: Any] else { return .empty }
        let items = (o["items"] as? [Any] ?? []).compactMap { DeviceRemovalItem(json: $0) }
        let pending = (o["pendingCount"] as? NSNumber)?.intValue ?? items.filter { $0.state == "PROPOSED" }.count
        return DeviceRemovalPage(items: items, pendingCount: max(0, pending), canApprove: (o["canApprove"] as? Bool) ?? false)
    }

    public static func parseDetail(_ value: Any?) -> DeviceRemovalItem? {
        DeviceRemovalItem(json: (value as? [String: Any])?["item"])
    }

    /// New pending proposals since the last read (`known`: ids seen before; empty on the first read).
    public static func fresh(known: Set<String>, items: [DeviceRemovalItem], now: Date) -> [DeviceRemovalItem] {
        items.filter { $0.isPending(now: now) && !known.contains($0.id) }
    }

    // MARK: texts

    public static var sectionTitle: String { L.t("Cihaz kaldırma önerileri") }
    public static var approveButton: String { L.t("Onayla ve kaldır") }
    public static var rejectButton: String { L.t("Reddet") }
    public static var adminOnlyText: String { L.t("Kaldırmayı yalnız yönetici onaylayabilir.") }
    public static var confirmText: String {
        L.t("Bu cihaz kaydı kaldırılır: erişimi iptal edilir, geçmişi denetim kaydında kalır. Cihaz bu arada yeniden bağlandıysa kaldırılmaz.")
    }
    public static var removedText: String { L.t("Cihaz kaldırıldı.") }
    public static var rejectedText: String { L.t("Öneri reddedildi; cihaz kaldırılmadı.") }

    public static func confirmTitle(_ item: DeviceRemovalItem) -> String { L.f("{0} kaldırılsın mı?", item.name) }

    /// "Son görülme: 14:30", or "Hiç bağlanmadı".
    public static func lastSeenText(_ item: DeviceRemovalItem, now: Date) -> String {
        guard let seen = item.lastSeenAt else { return L.t("Hiç bağlanmadı") }
        return L.f("Son görülme: {0}", ApprovedOperations.timeText(seen, now: now))
    }

    public static func notificationTitle(_ item: DeviceRemovalItem) -> String {
        L.f("Yapay zekâ bir cihazın kaldırılmasını öneriyor · {0}", item.name)
    }

    /// The text of a refused read or decision; 409 device_online has its own.
    public static func errorText(_ e: Error) -> String {
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch (g.status, g.code) {
        case (409, "device_online"): return L.t("Bu cihaz yeniden bağlandı; kaldırılmadı.")
        case (403, "human_approval_required"): return L.t("Bunu yalnız oturum açmış bir kişi uygulamadan yapabilir.")
        case (403, _): return L.t("Kaldırmayı yalnız yönetici onaylayabilir.")
        case (404, "removal_not_found"): return L.t("Öneri bulunamadı.")
        case (409, "removal_not_pending"): return L.t("Bu öneri artık onay beklemiyor.")
        default: return g.message
        }
    }
}

extension GatewayClient {
    /// The organization's device-removal proposals; a gateway without the route answers an empty page.
    public func deviceRemovals(token: String) async throws -> DeviceRemovalPage {
        do {
            let json = try await sendJSON("GET", DeviceRemovals.listPath, token: token, body: nil)
            return DeviceRemovals.parse(json)
        } catch let g as GatewayError where g.kind == .http && g.status == 404 && g.code.isEmpty {
            return .empty
        }
    }

    public func deviceRemoval(token: String, id: String) async throws -> DeviceRemovalItem {
        try await removalCall("GET", id: id, action: nil, token: token, body: nil)
    }

    /// "Onayla ve kaldır" (an admin in the app). 409 device_online when the device connected again.
    public func approveDeviceRemoval(token: String, id: String) async throws -> DeviceRemovalItem {
        try await removalCall("POST", id: id, action: "approve", token: token, body: [:])
    }

    /// Reddet, with an optional reason (at most 500 characters).
    public func rejectDeviceRemoval(token: String, id: String, reason: String?) async throws -> DeviceRemovalItem {
        var body: [String: Any] = [:]
        if let reason = reason.flatMap(Remediations.reason) { body["reason"] = reason }
        return try await removalCall("POST", id: id, action: "reject", token: token, body: body)
    }

    private func removalCall(_ method: String, id: String, action: String?, token: String,
                             body: [String: Any]?) async throws -> DeviceRemovalItem {
        guard let path = DeviceRemovals.path(id: id, action: action) else {
            throw GatewayError(.http, 404, "removal_not_found", L.t("Öneri bulunamadı."))
        }
        let json = try await sendJSON(method, path, token: token, body: body)
        guard let item = DeviceRemovals.parseDetail(json) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return item
    }
}
