import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum GatewayErrorKind: Equatable { case unauthorized, http, network }

public struct GatewayError: Error, Equatable, LocalizedError {
    public let kind: GatewayErrorKind
    public let status: Int
    public let code: String
    public let message: String
    /// The server's own explanation of a refused request (the JSON `message`), e.g. why a schedule is invalid.
    public let serverMessage: String?
    public var errorDescription: String? { message }

    public init(_ kind: GatewayErrorKind, _ status: Int, _ code: String, _ message: String, serverMessage: String? = nil) {
        self.kind = kind; self.status = status; self.code = code; self.message = message; self.serverMessage = serverMessage
    }
}

/// How requests leave the app; URLSession in the app, a fake in tests.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, Int)
}

public struct URLSessionTransport: HTTPTransport {
    private let session: URLSession
    public init(timeout: TimeInterval = 20) {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.waitsForConnectivity = false
        session = URLSession(configuration: config)
    }
    public func send(_ request: URLRequest) async throws -> (Data, Int) {
        let (data, response) = try await session.data(for: request)
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}

/// Gateway calls of the Management Center. Every call except sign-in carries
/// the center token; the gateway lets it reach only approvals, autonomous
/// mode, the device list and /api/center/*. Same contract as the Windows app.
public struct GatewayClient: Sendable {
    public let base: String
    private let transport: HTTPTransport

    public init(baseURL: String, transport: HTTPTransport = URLSessionTransport()) {
        var b = baseURL
        while b.hasSuffix("/") { b.removeLast() }
        base = b
        self.transport = transport
    }

    func sendJSON(_ method: String, _ path: String, token: String?, body: [String: Any]?) async throws -> Any? {
        try await send(method, path, token: token, body: body)
    }

    private func send(_ method: String, _ path: String, token: String?, body: [String: Any]?) async throws -> Any? {
        guard let url = URL(string: base + path) else {
            throw GatewayError(.network, 0, "bad_url", L.t("Sunucu adresi geçersiz."))
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data
        let status: Int
        do {
            (data, status) = try await transport.send(request)
        } catch let error as URLError where error.code == .timedOut {
            throw GatewayError(.network, 0, "timeout", L.t("Sunucuya ulaşılamıyor (zaman aşımı)."))
        } catch is GatewayError {
            throw GatewayError(.network, 0, "network", L.t("Sunucuya ulaşılamıyor (bağlantı kurulamadı)."))
        } catch {
            throw GatewayError(.network, 0, "network", L.t("Sunucuya ulaşılamıyor (bağlantı kurulamadı)."))
        }
        let json = data.isEmpty ? nil : try? JSONSerialization.jsonObject(with: data)
        if status == 401 {
            throw GatewayError(.unauthorized, status, "unauthorized", Texts.signedOutByServer)
        }
        guard (200..<300).contains(status) else {
            let code = ((json as? [String: Any])?["error"] as? String) ?? ""
            let explained = (json as? [String: Any])?["message"] as? String
            throw GatewayError(.http, status, code, Texts.forErrorCode(code, status: status), serverMessage: explained)
        }
        return json
    }

    func decode<T: Decodable>(_ type: T.Type, _ value: Any?) throws -> T {
        guard let value, JSONSerialization.isValidJSONObject(value),
              let data = try? JSONSerialization.data(withJSONObject: value),
              let result = try? GatewayDates.decoder().decode(T.self, from: data) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return result
    }

    func items<T: Decodable>(_ path: String, token: String) async throws -> [T] {
        let json = try await send("GET", path, token: token, body: nil)
        guard let items = (json as? [String: Any])?["items"] else { return [] }
        return try decode([T].self, items)
    }

    public func linkStart(name: String) async throws -> LinkStart {
        try decode(LinkStart.self, try await send("POST", "/api/center-link/start", token: nil,
                                                    body: ["name": name, "platform": Self.platform]))
    }

    public func linkPoll(id: String, secret: String) async throws -> LinkPoll {
        try decode(LinkPoll.self, try await send("POST", "/api/center-link/poll", token: nil,
                                                 body: ["requestId": id, "requestSecret": secret]))
    }

    /// `version` (this app's 1.0.N, "dev" in a developer build) and the interface language go along for the console's usage breakdown.
    public func me(token: String, version: String? = nil) async throws -> CenterMe {
        let path = Self.mePath(version: version ?? Self.appVersion, language: L.current)
        return try decode(CenterMe.self, try await send("GET", path, token: token, body: nil))
    }

    /// Which app this is, for the gateway: the Mac app or the iPhone app.
    #if os(iOS)
    public static let platform = "ios"
    #else
    public static let platform = "macos"
    #endif

    /// This app's version from its bundle; "dev" when it has none.
    public static var appVersion: String {
        let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        return v.isEmpty ? "dev" : v
    }

    static func mePath(version: String, language: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        let v = version.addingPercentEncoding(withAllowedCharacters: allowed) ?? "dev"
        let lang = language.addingPercentEncoding(withAllowedCharacters: allowed) ?? "en"
        return "/api/center/me?platform=" + platform + "&version=" + v + "&lang=" + lang
    }

    /// The person's next marketing message or survey (nil: none).
    public func message(token: String) async throws -> InAppMessage? {
        let json = try await send("GET", "/api/messages?platform=" + Self.platform, token: token, body: nil)
        guard let m = (json as? [String: Any])?["message"], !(m is NSNull) else { return nil }
        return try decode(InAppMessage.self, m)
    }

    /// action: shown, answered (with a score), dismissed or clicked.
    public func respond(token: String, id: String, action: String, score: Int? = nil, comment: String? = nil) async throws {
        var body: [String: Any] = ["id": id, "platform": Self.platform, "action": action]
        if let score { body["score"] = score }
        if let comment { body["comment"] = comment }
        _ = try await send("POST", "/api/messages/respond", token: token, body: body)
    }

    /// Where and how a request ended, once it left the pending list.
    public func outcome(token: String, id: String) async throws -> ApprovalOutcome {
        guard let uuid = UUID(uuidString: id) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let json = try await send("GET", "/api/approval-requests/\(uuid.uuidString.lowercased())", token: token, body: nil)
        guard let item = (json as? [String: Any])?["item"] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return try decode(ApprovalOutcome.self, item)
    }

    public func pending(token: String) async throws -> [ApprovalRequest] {
        try await items("/api/approval-requests?status=pending&limit=100", token: token)
    }

    public func devices(token: String) async throws -> [Device] {
        let all: [Device] = try await items("/api/devices", token: token)
        return all.filter { $0.revokedAt == nil }
    }

    public func autonomy(token: String) async throws -> [AutonomyItem] {
        try await items("/api/trust/autonomy", token: token)
    }

    public func decide(token: String, id: String, approve: Bool) async throws {
        guard let uuid = UUID(uuidString: id) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let path = "/api/approval-requests/\(uuid.uuidString.lowercased())/\(approve ? "approve" : "deny")"
        _ = try await send("POST", path, token: token, body: [:])
    }

    public func setAutonomy(token: String, enable: Bool, minutes: Int?, deviceIds: [String]?, password: String?) async throws {
        var body: [String: Any] = ["enable": enable]
        if enable {
            body["minutes"] = minutes.map { $0 as Any } ?? NSNull()
            body["currentPassword"] = password ?? ""
        }
        if let deviceIds { body["deviceIds"] = deviceIds }
        _ = try await send("POST", "/api/trust/autonomy", token: token, body: body)
    }

    /// Agent permissions of one device (docs/AI_PERMISSIONS.md). Widening needs the account password.
    public func setTrust(token: String, deviceId: String, level: String, minutes: Int?, password: String?) async throws {
        var body: [String: Any] = ["level": level]
        if let minutes { body["minutes"] = minutes }
        if let password, !password.isEmpty { body["currentPassword"] = password }
        _ = try await send("PUT", "/api/devices/\(try deviceUUID(deviceId))/trust", token: token, body: body)
    }

    public func setRunAs(token: String, deviceId: String, root: Bool, password: String?) async throws {
        var body: [String: Any] = ["runAs": root ? "root" : "user"]
        if let password, !password.isEmpty { body["currentPassword"] = password }
        _ = try await send("PUT", "/api/devices/\(try deviceUUID(deviceId))/run-as", token: token, body: body)
    }

    public func setSafetyNet(token: String, deviceId: String, enabled: Bool, password: String?) async throws {
        var body: [String: Any] = ["enabled": enabled]
        if let password, !password.isEmpty { body["currentPassword"] = password }
        _ = try await send("PUT", "/api/devices/\(try deviceUUID(deviceId))/safety-net", token: token, body: body)
    }

    private func deviceUUID(_ id: String) throws -> String {
        guard let uuid = UUID(uuidString: id) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        return uuid.uuidString.lowercased()
    }

    /// One-time pairing code (5 minutes) for the agent installer on this Mac.
    public func pairingCode(token: String) async throws -> String {
        let json = try await send("POST", "/api/center/pairing-code", token: token, body: [:]) as? [String: Any]
        guard let code = json?["pairingCode"] as? String, code.count >= 20 else {
            throw GatewayError(.http, 0, "", L.t("Eşleştirme kodu alınamadı."))
        }
        return code
    }

    public func disconnect(token: String) async throws {
        _ = try await send("POST", "/api/center/disconnect", token: token, body: [:])
    }
}

/// A20: the encrypted host library on the server and its revision (0 = nothing synced yet).
public struct LibraryState: Equatable {
    public let revision: Int64
    public let envelope: String?
    public init(revision: Int64, envelope: String?) {
        self.revision = revision
        self.envelope = envelope
    }
}

extension GatewayClient {
    public func library(token: String) async throws -> LibraryState {
        let json = try await sendJSON("GET", "/api/center/library", token: token, body: nil) as? [String: Any]
        return LibraryState(revision: (json?["revision"] as? NSNumber)?.int64Value ?? 0,
                            envelope: json?["envelope"] as? String)
    }

    /// Uploads the library written on top of `baseRevision`. When another
    /// computer wrote first (409), returns false with the server's newer
    /// library to merge and try again.
    public func putLibrary(token: String, baseRevision: Int64, envelope: String) async throws -> (accepted: Bool, state: LibraryState) {
        do {
            let json = try await sendJSON("PUT", "/api/center/library", token: token,
                                          body: ["baseRevision": baseRevision, "envelope": envelope]) as? [String: Any]
            return (true, LibraryState(revision: (json?["revision"] as? NSNumber)?.int64Value ?? baseRevision + 1, envelope: envelope))
        } catch let error as GatewayError where error.status == 409 {
            return (false, try await library(token: token))
        }
    }
}


/// A22: one app of a team member and whether it has the team key.
public struct TeamMember: Decodable, Equatable, Hashable {
    public let centerId: String
    public let email: String
    public let role: String
    public let centerName: String
    public let publicKey: String
    public let hasKey: Bool
}

/// A22: the team as this app sees it.
public struct TeamState: Decodable, Equatable {
    public let organizationName: String?
    public let role: String
    public let myWrappedKey: String?
    public let members: [TeamMember]
    public let revision: Int64
    public let envelope: String?
    public var canEdit: Bool { ["operator", "admin", "owner"].contains(role) }
}

extension GatewayClient {
    public func team(token: String) async throws -> TeamState {
        let json = try await sendJSON("GET", "/api/center/team", token: token, body: nil)
        guard let json, let data = try? JSONSerialization.data(withJSONObject: json),
              let state = try? JSONDecoder().decode(TeamState.self, from: data) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return state
    }

    public func putTeamKey(token: String, publicKey: String) async throws {
        _ = try await sendJSON("PUT", "/api/center/team/key", token: token, body: ["publicKey": publicKey])
    }

    public func putWrappedKey(token: String, centerId: String, wrappedKey: String) async throws {
        _ = try await sendJSON("PUT", "/api/center/team/wrapped-key", token: token, body: ["centerId": centerId, "wrappedKey": wrappedKey])
    }

    public func putTeamLibrary(token: String, baseRevision: Int64, envelope: String) async throws -> (accepted: Bool, state: LibraryState) {
        do {
            let json = try await sendJSON("PUT", "/api/center/team/library", token: token,
                                          body: ["baseRevision": baseRevision, "envelope": envelope]) as? [String: Any]
            return (true, LibraryState(revision: (json?["revision"] as? NSNumber)?.int64Value ?? baseRevision + 1, envelope: envelope))
        } catch let error as GatewayError where error.status == 409 {
            let now = try await team(token: token)
            return (false, LibraryState(revision: now.revision, envelope: now.envelope))
        }
    }
}


/// A27: a shared terminal of the workspace.
public struct ShareInfo: Decodable, Identifiable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let hostEmail: String
    public let guests: Int
}

extension GatewayClient {
    public func shares(token: String) async throws -> [ShareInfo] {
        let json = try await sendJSON("GET", "/api/center/shares", token: token, body: nil) as? [String: Any]
        guard let items = json?["items"], let data = try? JSONSerialization.data(withJSONObject: items),
              let list = try? JSONDecoder().decode([ShareInfo].self, from: data) else { return [] }
        return list
    }

    public func createShare(token: String, title: String) async throws -> String {
        let json = try await sendJSON("POST", "/api/center/shares", token: token, body: ["title": title]) as? [String: Any]
        guard let id = json?["id"] as? String else { throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt.")) }
        return id
    }

    public func endShare(token: String, id: String) async {
        _ = try? await sendJSON("DELETE", "/api/center/shares/" + id, token: token, body: nil)
    }

    /// The relay socket of a shared terminal.
    public func shareSocketURL(id: String, role: String) -> URL? {
        let ws = base.hasPrefix("https://") ? "wss://" + base.dropFirst(8) : "ws://" + base.replacingOccurrences(of: "http://", with: "")
        return URL(string: "\(ws)/center/share?id=\(id)&role=\(role)")
    }

    /// S3: an error this app hit goes to the server (super admin: Console → Growth → Feedback),
    /// without the user's folder name. Same contract as the Windows app.
    public func reportError(token: String, build: String, message: String, detail: String) async throws {
        _ = try await sendJSON("POST", "/api/center/errors", token: token, body: [
            "platform": Self.platform,
            "build": String(build.prefix(40)),
            "message": ErrorText.scrub(message, max: 2000),
            "detail": ErrorText.scrub(detail, max: 20000),
        ])
    }
}
