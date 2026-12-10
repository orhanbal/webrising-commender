import Foundation

/// Local AI operation log: the app copies the workspace's audit trail
/// (GET /api/audit/feed) into a folder the person chose on this computer, one
/// JSON line per operation, one file per device and local day. Nothing is
/// stored on the server for this; it only keeps its audit trail for its own
/// retention period. Same contract as the Windows app. Foundation only: this
/// file is also compiled into the iPhone app (folder picking lives in the Mac app).

/// One row of the audit feed, oldest first.
public struct AuditFeedItem: Decodable, Equatable, Sendable {
    public let id: String
    public let actor: String
    public let deviceId: String?
    public let deviceName: String?
    public let tool: String
    public let risk: String
    public let outcome: String
    public let detail: String
    public let via: String?
    /// ISO 8601 as the server sent it; written to the log unchanged.
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, actor, tool, risk, outcome, detail, via
        case deviceId = "device_id"
        case deviceName = "device_name"
        case createdAt = "created_at"
    }

    public init(id: String, actor: String, deviceId: String?, deviceName: String?, tool: String, risk: String,
                outcome: String, detail: String, via: String?, createdAt: String) {
        self.id = id; self.actor = actor; self.deviceId = deviceId; self.deviceName = deviceName
        self.tool = tool; self.risk = risk; self.outcome = outcome; self.detail = detail; self.via = via
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // The id is a bigint the server sends as text; accept a number too.
        if let text = try? c.decode(String.self, forKey: .id) {
            id = text
        } else {
            id = String(try c.decode(Int64.self, forKey: .id))
        }
        actor = try c.decodeIfPresent(String.self, forKey: .actor) ?? ""
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
        deviceName = try c.decodeIfPresent(String.self, forKey: .deviceName)
        tool = try c.decodeIfPresent(String.self, forKey: .tool) ?? ""
        risk = try c.decodeIfPresent(String.self, forKey: .risk) ?? ""
        outcome = try c.decodeIfPresent(String.self, forKey: .outcome) ?? ""
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
        via = try c.decodeIfPresent(String.self, forKey: .via)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }

    /// The numeric id (the cursor); 0 when it is not a number.
    public var number: Int64 { Int64(id) ?? 0 }
}

/// One page of the audit feed.
public struct AuditFeedPage: Equatable, Sendable {
    public let items: [AuditFeedItem]
    /// More rows wait after the last one: ask again right away.
    public let more: Bool
    /// How long the server keeps its audit trail (AUDIT_RETENTION_DAYS).
    public let retentionDays: Int?
    /// The workspace the rows belong to; nil from a server that does not send it yet.
    public let organizationId: String?

    public init(items: [AuditFeedItem], more: Bool, retentionDays: Int?, organizationId: String? = nil) {
        self.items = items; self.more = more; self.retentionDays = retentionDays; self.organizationId = organizationId
    }
}

extension GatewayClient {
    /// The audit rows after `after` (the last id already written), oldest first.
    /// Needs the admin or owner role: 403 `forbidden` otherwise.
    public func auditFeed(token: String, after: Int64, limit: Int = 1000) async throws -> AuditFeedPage {
        let json = try await sendJSON("GET", "/api/audit/feed?after=\(max(0, after))&limit=\(limit)", token: token, body: nil) as? [String: Any]
        guard let json else { throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt.")) }
        let items: [AuditFeedItem] = try decode([AuditFeedItem].self, json["items"] ?? [Any]())
        return AuditFeedPage(items: items,
                             more: (json["more"] as? Bool) ?? false,
                             retentionDays: (json["retentionDays"] as? NSNumber)?.intValue,
                             organizationId: (json["organizationId"] as? String).flatMap { $0.isEmpty ? nil : $0 })
    }
}

public enum AiOperationLog {
    /// What every log file's name ends with, after its "YYYY-MM-DD".
    public static let fileSuffix = " ai-operations.jsonl"
    /// Retention choices in days; 0 keeps the files forever ("Süresiz").
    public static let retentionChoices = [0, 30, 90, 365]
    public static let defaultRetentionDays = 90
    /// How often the feed is read while recording is on.
    public static let interval: TimeInterval = 60
    /// Page size asked from the server (its maximum).
    public static let pageSize = 1000

    /// A device name made safe as a folder name on macOS, Windows and Linux:
    /// / \ : * ? " < > | and control characters become "-", spaces and dots
    /// are trimmed from both ends, at most 80 characters, "Cihaz" when nothing is left.
    public static func sanitize(_ name: String) -> String {
        let forbidden: Set<Character> = ["/", "\\", ":", "*", "?", "\"", "<", ">", "|"]
        var out = ""
        for ch in name {
            let control = ch.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F || (0x80...0x9F).contains($0.value) }
            out.append(forbidden.contains(ch) || control ? "-" : ch)
        }
        let trim = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))
        out = out.trimmingCharacters(in: trim)
        if out.count > 80 {
            out = String(out.prefix(80)).trimmingCharacters(in: trim)
        }
        return out.isEmpty ? "Cihaz" : out
    }

    /// The device subfolder of an item: the device's name; "Hesap" for
    /// account-level operations (no device); "Silinmiş cihaz <8 chars>" for a
    /// device that no longer exists. Not translated, so the folders stay the
    /// same whatever the interface language.
    public static func deviceFolder(_ item: AuditFeedItem) -> String {
        guard let deviceId = item.deviceId, !deviceId.isEmpty else { return "Hesap" }
        guard let name = item.deviceName, !name.isEmpty else {
            return sanitize(deletedDevicePrefix + String(deviceId.prefix(8)))
        }
        return sanitize(name)
    }

    /// "Silinmiş cihaz " (escaped: a folder name, not interface text).
    public static let deletedDevicePrefix = "Silinmi\u{015F} cihaz "

    /// "YYYY-MM-DD" of `date` in `timeZone`, Gregorian whatever the locale.
    public static func dayString(_ date: Date, timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", c.year ?? 0, c.month ?? 0, c.day ?? 0)
    }

    /// The local day of an item; the server's own date (UTC) when created_at
    /// can not be read, else `now`'s day.
    public static func day(of item: AuditFeedItem, timeZone: TimeZone = .current, now: Date = Date()) -> String {
        if let date = GatewayDates.parse(item.createdAt) { return dayString(date, timeZone: timeZone) }
        let prefix = String(item.createdAt.prefix(10))
        if isDay(prefix) { return prefix }
        return dayString(now, timeZone: timeZone)
    }

    /// Where an item goes, relative to the chosen folder:
    /// "<device folder>/<YYYY-MM-DD> ai-operations.jsonl".
    public static func relativePath(_ item: AuditFeedItem, timeZone: TimeZone = .current, now: Date = Date()) -> String {
        deviceFolder(item) + "/" + fileName(day: day(of: item, timeZone: timeZone, now: now))
    }

    public static func fileName(day: String) -> String { day + fileSuffix }

    /// One log line (with its "\n"), keys in a fixed order:
    /// time, id, device, deviceId, tool, risk, outcome, actor, via, detail.
    /// `detail` is written as the server returned it.
    public static func line(_ item: AuditFeedItem) -> String {
        let fields: [(String, String?)] = [
            ("time", item.createdAt),
            ("id", item.id),
            ("device", item.deviceName),
            ("deviceId", item.deviceId),
            ("tool", item.tool),
            ("risk", item.risk),
            ("outcome", item.outcome),
            ("actor", item.actor),
            ("via", item.via),
            ("detail", item.detail),
        ]
        var parts: [String] = []
        for (key, value) in fields {
            let encoded: String = value.map { Self.quote($0) } ?? "null"
            parts.append(Self.quote(key) + ":" + encoded)
        }
        return "{" + parts.joined(separator: ",") + "}\n"
    }

    /// A JSON string literal.
    public static func quote(_ text: String) -> String {
        var out = "\""
        for scalar in text.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 || scalar.value == 0x2028 || scalar.value == 0x2029 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        return out + "\""
    }

    /// "YYYY-MM-DD" with a plausible month and day.
    static func isDay(_ text: String) -> Bool {
        let parts = text.split(separator: "-", omittingEmptySubsequences: false)
        guard text.count == 10, parts.count == 3, parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              parts.allSatisfy({ $0.allSatisfy { $0.isASCII && $0.isNumber } }),
              let month = Int(parts[1]), let day = Int(parts[2]) else { return false }
        return (1...12).contains(month) && (1...31).contains(day)
    }

    /// The day of a log file named exactly "YYYY-MM-DD ai-operations.jsonl"; nil for any other file.
    public static func logDay(fileName: String) -> String? {
        guard fileName.hasSuffix(fileSuffix) else { return nil }
        let day = String(fileName.dropLast(fileSuffix.count))
        return isDay(day) ? day : nil
    }

    /// Which of `fileNames` (in one device folder) retention deletes: log files
    /// ("YYYY-MM-DD ai-operations.jsonl") and monitoring history files
    /// ("YYYY-MM-DD izleme.csv", FleetHistory) whose day is more than `days`
    /// days before `now`'s local day. 0 days ("Süresiz") deletes nothing; any
    /// other file is never touched.
    public static func expired(_ fileNames: [String], days: Int, now: Date, timeZone: TimeZone = .current) -> [String] {
        guard days > 0 else { return [] }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        guard let cutoffDate = calendar.date(byAdding: .day, value: -days, to: now) else { return [] }
        let cutoff = dayString(cutoffDate, timeZone: timeZone)
        // "YYYY-MM-DD" sorts as text.
        return fileNames.filter { name in
            (logDay(fileName: name) ?? FleetHistory.day(fileName: name)).map { $0 < cutoff } ?? false
        }
    }

    /// Deletes the expired log files in the device subfolders of `folder`
    /// (one level down; nothing else). Returns how many were deleted.
    @discardableResult
    public static func purge(folder: URL, days: Int, now: Date = Date(), timeZone: TimeZone = .current,
                             fileManager: FileManager = .default) -> Int {
        guard days > 0,
              let subfolders = try? fileManager.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isDirectoryKey],
                                                                    options: [.skipsHiddenFiles]) else { return 0 }
        var deleted = 0
        for sub in subfolders where (try? sub.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true {
            guard let names = try? fileManager.contentsOfDirectory(atPath: sub.path) else { continue }
            for name in expired(names, days: days, now: now, timeZone: timeZone) {
                let file = sub.appendingPathComponent(name, isDirectory: false)
                var isDir: ObjCBool = false
                guard fileManager.fileExists(atPath: file.path, isDirectory: &isDir), !isDir.boolValue else { continue }
                if (try? fileManager.removeItem(at: file)) != nil { deleted += 1 }
            }
        }
        return deleted
    }

    /// Why a batch could not be written.
    public enum WriteError: Error, Equatable, LocalizedError, Sendable {
        /// The chosen folder is not there (unplugged disk, offline network share).
        case folderMissing(String)
        case failed(String)

        public var errorDescription: String? {
            switch self {
            case .folderMissing(let path): return L.f("klasör bulunamadı ({0})", path)
            case .failed(let reason): return reason
            }
        }
    }

    /// The outcome of writing one batch: the cursor to save (the id of the last
    /// item whose line was appended, in order; nil when none), how many lines
    /// were written, and the error that stopped it, if any. Items after a
    /// failure are not written, so the next try starts right after the cursor.
    public struct WriteResult: Equatable, Sendable {
        public let cursor: Int64?
        public let written: Int
        public let error: WriteError?
        public init(cursor: Int64?, written: Int, error: WriteError?) {
            self.cursor = cursor; self.written = written; self.error = error
        }
    }

    /// Groups consecutive items that go into the same file, keeping the feed's order.
    public static func runs(_ items: [AuditFeedItem], timeZone: TimeZone = .current, now: Date = Date()) -> [(path: String, items: [AuditFeedItem])] {
        var out: [(path: String, items: [AuditFeedItem])] = []
        for item in items {
            let path = relativePath(item, timeZone: timeZone, now: now)
            if let last = out.last, last.path == path {
                out[out.count - 1].items.append(item)
            } else {
                out.append((path, [item]))
            }
        }
        return out
    }

    /// The cursor after a batch: the last id of the runs that were appended
    /// (`appendedRuns` of them, from the start), else nil (keep the old cursor).
    public static func cursor(after runs: [(path: String, items: [AuditFeedItem])], appendedRuns: Int) -> Int64? {
        guard appendedRuns > 0 else { return nil }
        return runs.prefix(appendedRuns).last?.items.last?.number
    }

    /// Appends the items' lines under `folder` (which must already exist; the
    /// device subfolders are made when needed). Stops at the first failure.
    public static func write(_ items: [AuditFeedItem], to folder: URL, timeZone: TimeZone = .current, now: Date = Date(),
                             fileManager: FileManager = .default) -> WriteResult {
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: folder.path, isDirectory: &isDir), isDir.boolValue else {
            return WriteResult(cursor: nil, written: 0, error: .folderMissing(folder.path))
        }
        let batches = runs(items, timeZone: timeZone, now: now)
        var appended = 0
        var written = 0
        for run in batches {
            let parts = run.path.split(separator: "/", maxSplits: 1).map(String.init)
            let sub = folder.appendingPathComponent(parts[0], isDirectory: true)
            let file = sub.appendingPathComponent(parts[1], isDirectory: false)
            do {
                try fileManager.createDirectory(at: sub, withIntermediateDirectories: true)
                try append(Data(run.items.map { Self.line($0) }.joined().utf8), to: file, fileManager: fileManager)
            } catch {
                return WriteResult(cursor: cursor(after: batches, appendedRuns: appended), written: written,
                                   error: .failed(error.localizedDescription))
            }
            appended += 1
            written += run.items.count
        }
        return WriteResult(cursor: cursor(after: batches, appendedRuns: appended), written: written, error: nil)
    }

    static func append(_ data: Data, to file: URL, fileManager: FileManager) throws {
        if !fileManager.fileExists(atPath: file.path) {
            guard fileManager.createFile(atPath: file.path, contents: nil) else {
                throw CocoaError(.fileWriteNoPermission, userInfo: [NSFilePathErrorKey: file.path])
            }
        }
        let handle = try FileHandle(forWritingTo: file)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: data)
    }

    /// The local cursor's key: one per server and workspace, so signing in again
    /// (a new center id) does not copy the backlog a second time. Before the
    /// server has named the workspace (or an older server that never does), the center id stands in.
    public static func cursorKey(server: String, organizationId: String?, centerId: String) -> String {
        let scope = organizationId.map { "org:" + $0 } ?? "center:" + centerId
        return normalizedServer(server) + "|" + scope
    }

    public static func normalizedServer(_ server: String) -> String {
        var s = server
        while s.hasSuffix("/") { s.removeLast() }
        return s.lowercased()
    }

    /// The workspace to switch to when a page belongs to another one than the
    /// cursor that was used (`used`); nil: keep going. Such a page is not
    /// written: the caller switches key, reloads that cursor and asks again.
    public static func organizationSwitch(used: String?, page: AuditFeedPage) -> String? {
        guard let org = page.organizationId, org != used else { return nil }
        return org
    }
}

/// The last written id per server and workspace, and the last workspace seen
/// per server, in a small JSON file next to settings.json.
public struct AiLogCursorStore {
    public let directory: URL
    public init(directory: URL) { self.directory = directory }

    private var file: URL { directory.appendingPathComponent("ai-log-cursors.json") }

    struct State: Codable {
        var cursors: [String: Int64] = [:]
        var organizations: [String: String] = [:]
    }

    public func load(_ key: String) -> Int64 {
        state().cursors[key] ?? 0
    }

    public func save(_ value: Int64, for key: String) throws {
        var s = state()
        s.cursors[key] = value
        try write(s)
    }

    /// The workspace last seen on `server` (nil: none yet).
    public func organization(server: String) -> String? {
        state().organizations[AiOperationLog.normalizedServer(server)]
    }

    public func saveOrganization(_ id: String, server: String) throws {
        var s = state()
        s.organizations[AiOperationLog.normalizedServer(server)] = id
        try write(s)
    }

    private func write(_ s: State) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(s).write(to: file, options: .atomic)
    }

    func state() -> State {
        guard let data = try? Data(contentsOf: file),
              let s = try? JSONDecoder().decode(State.self, from: data) else { return State() }
        return s
    }
}
