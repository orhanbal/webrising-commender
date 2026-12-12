import Foundation

// Terminal and Files of an agent device, inside the apps (İzleme → a device
// card → Terminal / Dosyalar), on the Mac and the iPhone. The gateway routes
// (gateway/src/device-workspace.ts):
//   GET    /api/devices/{id}/files                     → { path:null, roots, fileWrites }
//   GET    /api/devices/{id}/files?path=               → { path, items:[{name,path,type,size}] }
//   GET    /api/devices/{id}/files/content?path=       → { encoding, content, size, sha256 }
//   PUT    /api/devices/{id}/files/content             { path, contentBase64, expectedSha256? }
//   POST   /api/devices/{id}/files/mkdir|move|delete
//   POST   /api/devices/{id}/terminal                  { cols, rows } → { sessionId }
//   GET    /api/devices/{id}/terminal/{sid}            → { text, dataBase64, remainingBytes, promptDetected }
//   POST   /api/devices/{id}/terminal/{sid}/input      { dataBase64 }
//   POST   /api/devices/{id}/terminal/{sid}/resize     { cols, rows }
//   DELETE /api/devices/{id}/terminal/{sid}
// Browsing and opening is every role's; saving, a new folder and a rename the
// operator's; deleting and the terminal the admin's (and the owner's).
// The person's shared SSH servers have the same routes and answers under
// /api/ssh-targets/{target_id} (gateway/src/ssh-app-routes.ts): the screens take a
// ServerSubject and build their paths from its base path. An SSH server's roots
// are its home folder and "/"; files over 1 MiB are refused (413 file_too_large);
// a read-only share browses and opens only (changes and the terminal: 403
// readonly_preset); its computer off: 409 connector_offline.

// MARK: - files

public enum DeviceFileKind: String, Sendable {
    case directory, file, other
}

/// One entry of a device folder.
public struct DeviceFileEntry: Equatable, Identifiable, Sendable {
    public let name: String
    public let path: String
    public let kind: DeviceFileKind
    /// Bytes; nil when the agent did not say.
    public let size: UInt64?

    public var id: String { path }
    public var isDirectory: Bool { kind == .directory }

    public init(name: String, path: String, kind: DeviceFileKind, size: UInt64? = nil) {
        self.name = name; self.path = path; self.kind = kind; self.size = size
    }
}

/// The device's allowed folders: the Files screen's start.
public struct DeviceFileRoots: Equatable, Sendable {
    public let roots: [String]
    /// False: the device's agent refuses every change (save, new folder, rename, delete).
    public let fileWrites: Bool

    public init(roots: [String], fileWrites: Bool) {
        self.roots = roots; self.fileWrites = fileWrites
    }
}

/// One folder's listing.
public struct DeviceFileListing: Equatable, Sendable {
    public let path: String
    public let items: [DeviceFileEntry]

    public init(path: String, items: [DeviceFileEntry]) {
        self.path = path; self.items = items
    }
}

/// An opened file. `sha256` goes back with a save so a file changed since it was opened is not overwritten.
public struct DeviceFileContent: Equatable, Sendable {
    /// "utf8" or "base64".
    public let encoding: String
    public let content: String
    public let size: UInt64?
    public let sha256: String?

    public init(encoding: String, content: String, size: UInt64? = nil, sha256: String? = nil) {
        self.encoding = encoding; self.content = content; self.size = size; self.sha256 = sha256
    }

    /// Text the editor can show; a binary file ("base64") is not.
    public var isText: Bool { encoding != "base64" }

    /// The file's bytes (to save it on this computer).
    public var data: Data {
        isText ? Data(content.utf8) : (Data(base64Encoded: content, options: .ignoreUnknownCharacters) ?? Data())
    }
}

/// A 200 answer with `ok:false`, or one without what the screen needs.
public struct DeviceWorkspaceError: Error, Equatable, LocalizedError {
    public let message: String
    public init(message: String) { self.message = message }
    public var errorDescription: String? { message }
}

public enum DeviceFiles {
    // MARK: parsing (tolerant)

    static func text(_ value: Any?) -> String? {
        guard let s = value as? String, !s.isEmpty else { return nil }
        return s
    }

    static func size(_ value: Any?) -> UInt64? {
        guard let n = DeviceProcesses.number(value), n >= 0, n < 1.8e19 else { return nil }
        return UInt64(n)
    }

    /// GET …/files (no path): the allowed folders, as strings or `{ path }` objects.
    public static func parseRoots(_ json: Any?) -> DeviceFileRoots {
        let o = json as? [String: Any] ?? [:]
        let roots = (o["roots"] as? [Any] ?? []).compactMap { r -> String? in
            if let s = r as? String { return s.isEmpty ? nil : s }
            return text((r as? [String: Any])?["path"])
        }
        return DeviceFileRoots(roots: roots, fileWrites: (o["fileWrites"] as? Bool) ?? false)
    }

    /// GET …/files?path=: the folder's entries, sorted (folders first, then by name). Entries without a name or path are skipped.
    public static func parseListing(_ json: Any?, path: String) -> DeviceFileListing {
        let o = json as? [String: Any] ?? [:]
        let folder = text(o["path"]) ?? path
        let items = (o["items"] as? [Any] ?? []).compactMap { raw -> DeviceFileEntry? in
            guard let e = raw as? [String: Any] else { return nil }
            guard let entryPath = text(e["path"]) ?? text(e["name"]).map({ join(folder, $0) }) else { return nil }
            let name = text(e["name"]) ?? lastComponent(entryPath)
            guard !name.isEmpty else { return nil }
            let kind = DeviceFileKind(rawValue: (e["type"] as? String) ?? "") ?? .other
            return DeviceFileEntry(name: name, path: entryPath, kind: kind, size: size(e["size"]))
        }
        return DeviceFileListing(path: folder, items: sorted(items))
    }

    /// GET …/files/content.
    public static func parseContent(_ json: Any?) -> DeviceFileContent? {
        guard let o = json as? [String: Any], let content = o["content"] as? String else { return nil }
        let encoding = (o["encoding"] as? String) == "base64" ? "base64" : "utf8"
        return DeviceFileContent(encoding: encoding, content: content, size: size(o["size"]), sha256: text(o["sha256"]))
    }

    // MARK: sort and paths

    /// Folders first, then by name (case-insensitive), then by path.
    public static func sorted(_ items: [DeviceFileEntry]) -> [DeviceFileEntry] {
        items.sorted { a, b in
            if a.isDirectory != b.isDirectory { return a.isDirectory }
            let r = a.name.compare(b.name, options: [.caseInsensitive, .numeric])
            if r != .orderedSame { return r == .orderedAscending }
            return a.path < b.path
        }
    }

    /// The folder's separator: "\" for a Windows path (a "\" and no "/"), else "/".
    public static func separator(_ path: String) -> String {
        path.contains("\\") && !path.contains("/") ? "\\" : "/"
    }

    /// `name` inside `folder`, with the folder's separator.
    public static func join(_ folder: String, _ name: String) -> String {
        let sep = separator(folder)
        if folder.isEmpty { return name }
        return folder.hasSuffix(sep) ? folder + name : folder + sep + name
    }

    /// The path without trailing separators ("/" and "C:\" stay as they are).
    public static func trimmed(_ path: String) -> String {
        var p = path
        let sep = Character(separator(path))
        while p.count > 1, p.last == sep {
            let without = String(p.dropLast())
            // "C:\" is a drive's root: keep its separator.
            if sep == "\\", without.count == 2, without.last == ":" { break }
            p = without
        }
        return p
    }

    /// The last part of a path ("C:\Users" → "Users"; a root stays whole).
    public static func lastComponent(_ path: String) -> String {
        let p = trimmed(path)
        let sep = Character(separator(p))
        guard let i = p.lastIndex(of: sep) else { return p }
        let tail = String(p[p.index(after: i)...])
        return tail.isEmpty ? p : tail
    }

    /// Whether `path` is `root` or inside it.
    public static func isWithin(_ path: String, root: String) -> Bool {
        let p = trimmed(path), r = trimmed(root)
        if p == r { return true }
        let sep = separator(r)
        return p.hasPrefix(r.hasSuffix(sep) ? r : r + sep)
    }

    /// The folder above `path`; nil at `root` (the allowed folder it was opened from) or outside it.
    public static func parent(_ path: String, root: String) -> String? {
        let p = trimmed(path)
        guard isWithin(p, root: root), p != trimmed(root) else { return nil }
        let sep = Character(separator(p))
        guard let i = p.lastIndex(of: sep) else { return nil }
        var up = String(p[..<i])
        if up.isEmpty { up = String(sep) }                                     // "/a" → "/"
        if sep == "\\", up.count == 2, up.last == ":" { up += "\\" }            // "C:\a" → "C:\"
        return isWithin(up, root: root) ? up : nil
    }

    /// The path line: the root as it is, then every folder below it, each with the path it opens.
    public static func crumbs(_ path: String, root: String) -> [(name: String, path: String)] {
        let r = trimmed(root)
        var out: [(name: String, path: String)] = [(r, r)]
        let p = trimmed(path)
        guard isWithin(p, root: r), p != r else { return out }
        let sep = separator(r)
        let rest = p.dropFirst(r.hasSuffix(sep) ? r.count : r.count + sep.count)
        var current = r
        for part in rest.split(separator: Character(sep)) where !part.isEmpty {
            current = join(current, String(part))
            out.append((String(part), current))
        }
        return out
    }

    /// The allowed folder `path` lies in (the longest one), if any.
    public static func root(of path: String, roots: [String]) -> String? {
        roots.filter { isWithin(path, root: $0) }.max { trimmed($0).count < trimmed($1).count }
    }

    /// A name typed for a new folder, a new file or a rename: no separators, not "." or "..".
    public static func validName(_ raw: String) -> String? {
        let name = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\\"),
              !name.contains("\0"), name.count <= 255 else { return nil }
        return name
    }

    // MARK: roles

    static func rank(_ role: String?) -> Int? {
        switch (role ?? "").lowercased() {
        case "viewer": return 0
        case "operator": return 1
        case "admin": return 2
        case "owner": return 3
        default: return nil
        }
    }

    /// Whether the role reaches `least`; an unknown role is let through (the server answers 403).
    static func allows(_ role: String?, least: Int) -> Bool {
        guard let r = rank(role) else { return true }
        return r >= least
    }

    /// Save, new folder, rename: operator and above.
    public static func canEdit(role: String?) -> Bool { allows(role, least: 1) }

    /// Delete: admin and owner.
    public static func canDelete(role: String?) -> Bool { allows(role, least: 2) }

    // MARK: texts

    /// "<device> · Dosyalar".
    public static func title(device: String) -> String { device + " · " + L.t("Dosyalar") }

    public static var writesOffText: String { L.t("Bu cihazda dosya yazma kapalı.") }

    /// Why changes are off: a read-only SSH share says so, a device's agent has file writes off.
    public static func writesOffText(_ subject: ServerSubject) -> String {
        subject.isSsh ? ServerSubject.readonlyText : writesOffText
    }

    /// Whether changes are offered: the server takes them and the subject is not shared read-only.
    public static func writesOn(_ roots: DeviceFileRoots?, subject: ServerSubject) -> Bool {
        subject.canChange && (roots?.fileWrites ?? false)
    }

    /// The largest file an SSH server opens or saves (the agent's limit is the gateway's, 2 MiB).
    public static let sshMaxFileBytes: UInt64 = 1024 * 1024
    public static let deviceMaxFileBytes: UInt64 = 2 * 1024 * 1024

    /// "Dosya çok büyük (en fazla 1 MB)."
    public static func tooLargeText(ssh: Bool) -> String {
        L.f("Dosya çok büyük (en fazla {0}).", Sizes.bytes(ssh ? sshMaxFileBytes : deviceMaxFileBytes))
    }

    public static var binaryText: String { L.t("Bu dosya metin değil.") }
    public static var changedText: String { L.t("Dosya siz açtıktan sonra değişti. Yeniden açıp tekrar deneyin.") }

    /// The delete confirmation: a folder goes with everything in it.
    public static func deleteQuestion(_ entry: DeviceFileEntry) -> String {
        entry.isDirectory
            ? L.f("{0} klasörü ve içindekiler silinsin mi?", entry.name)
            : L.f("{0} silinsin mi?", entry.name)
    }

    /// "12 KB"; "" for a folder or an unknown size.
    public static func sizeText(_ entry: DeviceFileEntry) -> String {
        guard !entry.isDirectory, let size = entry.size else { return "" }
        return Sizes.bytes(size)
    }
}

// MARK: - errors

public enum DeviceWorkspace {
    public static var offlineText: String { L.t("Cihaz çevrimdışı.") }
    public static var forbiddenText: String { L.t("Bu işlem için yönetici yetkisi gerekir.") }

    /// A refused or failed Terminal / Files request in words: the server's `message`, else its `error`.
    public static func error(_ e: Error) -> String {
        if let w = e as? DeviceWorkspaceError { return w.message }
        guard let g = e as? GatewayError else { return e.localizedDescription }
        if g.kind != .http { return g.message }
        switch g.status {
        case 409: return offlineText
        case 403: return forbiddenText
        case 404 where g.code.isEmpty: return L.t("Bu sunucu bu ekranı henüz desteklemiyor.")
        case 422:
            let message = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let detail = g.code.trimmingCharacters(in: .whitespacesAndNewlines)
            if (message + " " + detail).contains("file_changed_since_read") { return DeviceFiles.changedText }
            if !message.isEmpty { return message }
            return detail.isEmpty ? g.message : detail
        default:
            let message = (g.serverMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return message.isEmpty ? g.message : message
        }
    }

    /// A Terminal / Files failure in words for `subject`. A shared SSH server adds its own
    /// answers: 404 not this person's or not shared, 409 its computer is off, a
    /// read-only share's refusal; a file over the limit is said for both kinds.
    public static func error(_ e: Error, subject: ServerSubject) -> String { error(e, ssh: subject.isSsh) }

    public static func error(_ e: Error, ssh: Bool) -> String {
        if isTooLarge(e) { return DeviceFiles.tooLargeText(ssh: ssh) }
        guard ssh, let g = e as? GatewayError, g.kind == .http else { return error(e) }
        if isReadonlyRefusal(g) { return ServerSubject.readonlyText }
        if g.status == 409 || said(g, "connector_offline") { return L.t("Bu sunucuya bağlanan bilgisayar çevrimdışı.") }
        if g.status == 404 && !isSessionGone(g) { return L.t("Bu sunucu bulunamadı ya da paylaşılmıyor.") }
        return error(e)
    }

    /// Whether the server's `error` or `code` is `code`.
    static func said(_ g: GatewayError, _ code: String) -> Bool {
        g.code == code || g.serverCode == code
    }

    /// A change or the terminal refused because the SSH server is shared read-only.
    public static func isReadonlyRefusal(_ e: Error) -> Bool {
        guard let g = e as? GatewayError, g.kind == .http else { return false }
        return said(g, "readonly_preset")
    }

    /// The file is over the limit (413 file_too_large, or the words in a refusal).
    public static func isTooLarge(_ e: Error) -> Bool {
        if let w = e as? DeviceWorkspaceError { return w.message.contains("file_too_large") }
        guard let g = e as? GatewayError, g.kind == .http else { return false }
        return g.status == 413 || said(g, "file_too_large") || (g.serverMessage ?? "").contains("file_too_large")
    }

    /// The agent no longer has the shell (it exited, or the session ended): stop polling.
    /// A shared SSH server's computer says the same words, as a 422 (or a 404 naming the session).
    public static func isSessionGone(_ e: Error) -> Bool {
        guard let g = e as? GatewayError, g.kind == .http, g.status == 422 || g.status == 404 else { return false }
        let text = (g.code + " " + (g.serverMessage ?? "")).lowercased()
        if g.status == 404 { return text.contains("session") && (text.contains("not found") || text.contains("exited")) }
        return text.contains("not found") || text.contains("exited") || text.contains("has exited")
            || text.contains("closed")
    }

    /// The request can never succeed again without the person (offline, refused, removed): stop polling.
    public static func isFinal(_ e: Error) -> Bool {
        guard let g = e as? GatewayError else { return false }
        if g.kind == .unauthorized { return true }
        return g.kind == .http && [400, 403, 404, 409].contains(g.status)
    }
}

// MARK: - terminal

/// One output poll.
public struct DeviceTerminalChunk: Equatable, Sendable {
    public let bytes: [UInt8]
    public let remainingBytes: Int
    public let promptDetected: Bool

    public init(bytes: [UInt8], remainingBytes: Int = 0, promptDetected: Bool = false) {
        self.bytes = bytes; self.remainingBytes = remainingBytes; self.promptDetected = promptDetected
    }

    /// `dataBase64` when present (exact bytes), else `text`.
    public static func parse(_ json: Any?) -> DeviceTerminalChunk {
        let o = json as? [String: Any] ?? [:]
        var bytes: [UInt8] = []
        if let b64 = o["dataBase64"] as? String, !b64.isEmpty,
           let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) {
            bytes = Array(data)
        } else if let text = o["text"] as? String {
            bytes = Array(text.utf8)
        }
        let remaining = DeviceProcesses.number(o["remainingBytes"]).map { max(0, Int(min($0, 1e12))) } ?? 0
        return DeviceTerminalChunk(bytes: bytes, remainingBytes: remaining, promptDetected: (o["promptDetected"] as? Bool) ?? false)
    }
}

public enum DeviceTerminal {
    /// "Terminal — <device>".
    public static func title(device: String) -> String { L.f("Terminal — {0}", device) }

    public static var closedText: String { L.t("Oturum kapandı.") }

    /// Starting a shell, typing into it and stopping it: admin and owner.
    public static func canUse(role: String?) -> Bool { DeviceFiles.allows(role, least: 2) }

    /// The card's Terminal button: admin or owner, the machine online, not a read-only SSH share.
    public static func canOpen(role: String?, subject: ServerSubject, online: Bool) -> Bool {
        online && subject.canChange && canUse(role: role)
    }

    /// An İzleme card's Terminal button. An agent device's card always has it (the
    /// window says when the role is not enough); a shared SSH server's only for admins
    /// and owners, while it is online and not shared read-only (the gateway's canPower
    /// on an SSH item says the server is shared and not read-only).
    public static func shows(_ item: FleetItem, role: String?) -> Bool {
        guard item.isSSH else { return true }
        return canOpen(role: role, subject: ServerSubject(fleetItem: item).withReadonly(!item.canPower),
                       online: item.status == .online)
    }

    /// Most raw bytes in one input request (its base64 stays within the server's 64 KiB).
    public static let maxInputBytes = 48 * 1024

    /// Keystrokes typed within this long go in one request.
    public static let coalesce: TimeInterval = 0.03

    /// A size change is sent once the view has stopped changing for this long.
    public static let resizeDebounce: TimeInterval = 0.25

    /// Size sent to the server: within its limits (10–500 columns, 5–300 rows).
    public static func clamp(cols: Int, rows: Int) -> (cols: Int, rows: Int) {
        (min(500, max(10, cols)), min(300, max(5, rows)))
    }

    /// The keys of the phone key row.
    public static let tab: [UInt8] = [0x09]
    public static let ctrlC: [UInt8] = [0x03]
    public static let ctrlD: [UInt8] = [0x04]
    public static let escape: [UInt8] = [0x1b]
    public static let arrowUp: [UInt8] = [0x1b, 0x5b, 0x41]
    public static let arrowDown: [UInt8] = [0x1b, 0x5b, 0x42]
}

/// When to read the shell's output next: every 0.4 s, at once while the agent
/// has more, 1.5 s after 10 seconds without output (or typing).
public struct DeviceTerminalPollClock: Equatable, Sendable {
    public static let fast: TimeInterval = 0.4
    public static let slow: TimeInterval = 1.5
    public static let idleAfter: TimeInterval = 10

    public private(set) var lastActivity: Date

    public init(now: Date = Date()) { lastActivity = now }

    /// Output arrived or a key was typed.
    public mutating func activity(_ now: Date) { lastActivity = now }

    /// The wait before the next read, after a read that returned `gotOutput` and said `remainingBytes` are left.
    public mutating func delay(gotOutput: Bool, remainingBytes: Int, now: Date) -> TimeInterval {
        if gotOutput { lastActivity = now }
        if remainingBytes > 0 { return 0 }
        return now.timeIntervalSince(lastActivity) >= Self.idleAfter ? Self.slow : Self.fast
    }
}

/// Typed bytes waiting to be sent, in order; taken in chunks a request can carry.
public struct DeviceTerminalInputQueue: Equatable, Sendable {
    public private(set) var pending: [UInt8] = []

    public init() {}

    public var isEmpty: Bool { pending.isEmpty }

    public mutating func append(_ bytes: [UInt8]) { pending.append(contentsOf: bytes) }

    /// Up to `max` bytes, oldest first; nil when nothing waits.
    public mutating func take(max: Int = DeviceTerminal.maxInputBytes) -> [UInt8]? {
        guard !pending.isEmpty else { return nil }
        let n = Swift.min(Swift.max(1, max), pending.count)
        let chunk = Array(pending[..<n])
        pending.removeFirst(n)
        return chunk
    }

    public mutating func clear() { pending.removeAll() }
}

/// The phone terminal's screen: the shell's output as plain lines. Escape
/// sequences are dropped (CSI `ESC [ … final`, OSC `ESC ] … BEL|ESC \`, other
/// two-byte ESC sequences); "\r\n" ends a line, a lone "\r" goes back to the
/// line's start (what follows overwrites it), "\b" steps back, `ESC [ K` clears
/// to the line's end. The last `maxLines` lines are kept.
public struct DeviceTerminalText: Equatable, Sendable {
    public static let defaultMaxLines = 2000

    private enum Mode: Equatable, Sendable { case normal, escape, escapeIntermediate, csi, osc, oscEscape }

    public let maxLines: Int
    public private(set) var lines: [String] = []
    private var current: [Character] = []
    private var cursor = 0
    private var mode = Mode.normal
    private var csiParams: [UInt8] = []
    /// Printable bytes not yet decoded (a UTF-8 character can arrive split between two reads).
    private var utf8: [UInt8] = []

    public init(maxLines: Int = DeviceTerminalText.defaultMaxLines) {
        self.maxLines = Swift.max(1, maxLines)
    }

    /// The line being written (no newline yet).
    public var currentLine: String { String(current) }

    /// Everything kept, the line being written last.
    public var text: String {
        lines.isEmpty ? currentLine : lines.joined(separator: "\n") + "\n" + currentLine
    }

    public mutating func clear() {
        lines.removeAll(); current.removeAll(); cursor = 0
    }

    private var cursorQueries = 0

    /// Replies owed to the shell since the last call: Windows ConPTY asks for
    /// the cursor position (`ESC [ 6 n`) and cmd waits for the answer before
    /// its first prompt. Send each to the device.
    public mutating func takeReplies() -> [String] {
        defer { cursorQueries = 0 }
        return Array(repeating: "\u{1b}[1;1R", count: cursorQueries)
    }

    public mutating func feed(_ bytes: [UInt8]) {
        for b in bytes { step(b) }
        flush(final: false)
    }

    public mutating func feed(_ text: String) { feed(Array(text.utf8)) }

    private mutating func step(_ b: UInt8) {
        switch mode {
        case .normal:
            if b == 0x1b {
                flush(final: true)
                mode = .escape
            } else if b < 0x20 || b == 0x7f {
                flush(final: true)
                control(b)
            } else {
                utf8.append(b)
            }
        case .escape:
            switch b {
            case 0x5b: mode = .csi; csiParams.removeAll()                // ESC [
            case 0x5d, 0x50, 0x58, 0x5e, 0x5f: mode = .osc                // ESC ] / P / X / ^ / _ : until BEL or ESC \
            case 0x20...0x2f: mode = .escapeIntermediate                 // ESC ( B and the like
            case 0x1b: mode = .escape
            default: mode = .normal                                      // two-byte sequence
            }
        case .escapeIntermediate:
            if b < 0x20 || b > 0x2f { mode = .normal }
        case .csi:
            if b >= 0x40 && b <= 0x7e {
                csi(final: b)
                mode = .normal
            } else if b == 0x1b {
                mode = .escape
            } else if b == 0x18 || b == 0x1a {
                mode = .normal                                           // CAN / SUB cancel it
            } else {
                if csiParams.count < 64 { csiParams.append(b) }
            }
        case .osc:
            if b == 0x07 { mode = .normal } else if b == 0x1b { mode = .oscEscape }
        case .oscEscape:
            // ESC \ ends it; anything else after ESC starts over as a new escape.
            if b == 0x5c { mode = .normal } else if b == 0x5b { mode = .csi; csiParams.removeAll() } else { mode = .osc }
        }
    }

    private mutating func control(_ b: UInt8) {
        switch b {
        case 0x0a: newLine()
        case 0x0d: cursor = 0
        case 0x08: cursor = Swift.max(0, cursor - 1)
        case 0x09:
            let next = (cursor / 8 + 1) * 8
            while cursor < next { put(" ") }
        default: break                                                  // BEL and other controls show nothing
        }
    }

    private mutating func csi(final: UInt8) {
        let params = String(decoding: csiParams, as: UTF8.self)
        guard !params.hasPrefix("?"), !params.hasPrefix(">"), !params.hasPrefix("=") else { return }
        let first = Int(params.split(separator: ";").first ?? "") ?? 0
        switch final {
        case 0x4b: // K: erase in line
            switch first {
            case 1:
                for i in 0..<Swift.min(cursor + 1, current.count) { current[i] = " " }
            case 2:
                current.removeAll()
            default:
                if cursor < current.count { current.removeSubrange(cursor...) }
            }
        case 0x4a: // J: 2 or 3 clears the screen (as `clear` does)
            if first == 2 || first == 3 {
                lines.removeAll(); current.removeAll(); cursor = 0
            } else if first == 0, cursor < current.count {
                current.removeSubrange(cursor...)
            }
        case 0x44: cursor = Swift.max(0, cursor - Swift.max(1, first))   // D: back
        case 0x43:                                                       // C: forward
            for _ in 0..<Swift.min(Swift.max(1, first), 500) { moveRight() }
        case 0x47:                                                       // G: to column
            cursor = Swift.min(Swift.max(0, Swift.max(1, first) - 1), 500)
            while current.count < cursor { current.append(" ") }
        case 0x6e:                                                       // n: device status
            if first == 6 { cursorQueries += 1 }
        case 0x50:                                                       // P: delete characters
            let n = Swift.min(Swift.max(1, first), Swift.max(0, current.count - cursor))
            if n > 0 { current.removeSubrange(cursor..<(cursor + n)) }
        default: break
        }
    }

    private mutating func moveRight() {
        if cursor >= current.count { current.append(" ") }
        cursor += 1
    }

    private mutating func put(_ c: Character) {
        if cursor < current.count { current[cursor] = c } else {
            while current.count < cursor { current.append(" ") }
            current.append(c)
        }
        cursor += 1
    }

    private mutating func newLine() {
        lines.append(String(current))
        current.removeAll()
        cursor = 0
        if lines.count > maxLines - 1 { lines.removeFirst(lines.count - (maxLines - 1)) }
    }

    /// Decodes the waiting bytes; unless `final`, a character cut at the end waits for the next read.
    private mutating func flush(final: Bool) {
        guard !utf8.isEmpty else { return }
        var keep = 0
        if !final { keep = Self.incompleteTail(utf8) }
        let ready = Array(utf8[..<(utf8.count - keep)])
        utf8 = Array(utf8[(utf8.count - keep)...])
        for c in String(decoding: ready, as: UTF8.self) { put(c) }
    }

    /// How many bytes at the end start a UTF-8 character that is not complete yet.
    static func incompleteTail(_ bytes: [UInt8]) -> Int {
        var i = bytes.count - 1
        var back = 0
        while i >= 0, back < 4 {
            let b = bytes[i]
            back += 1
            if b & 0xc0 != 0x80 {
                let need: Int
                if b & 0xe0 == 0xc0 { need = 2 } else if b & 0xf0 == 0xe0 { need = 3 } else if b & 0xf8 == 0xf0 { need = 4 } else { need = 1 }
                return need > back ? back : 0
            }
            i -= 1
        }
        return 0
    }
}

// MARK: - gateway calls

extension GatewayClient {
    static func query(_ value: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    /// A 200 whose body says `ok:false` is a failure too.
    static func checkOk(_ json: Any?, fallback: String) throws {
        let o = json as? [String: Any]
        if let ok = o?["ok"] as? Bool, !ok {
            let why = DeviceProcesses.text(o?["message"]) ?? DeviceProcesses.text(o?["error"]) ?? fallback
            throw DeviceWorkspaceError(message: why)
        }
    }

    // MARK: by subject (an agent device or a shared SSH server)

    /// The allowed folders (an SSH server: its home and "/") and whether it takes changes.
    public func deviceFileRoots(token: String, subject: ServerSubject) async throws -> DeviceFileRoots {
        let json = try await sendJSON("GET", try Self.subjectBase(subject) + "/files", token: token, body: nil)
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceFiles.parseRoots(json)
    }

    public func deviceFiles(token: String, subject: ServerSubject, path: String) async throws -> DeviceFileListing {
        let json = try await sendJSON("GET", try Self.subjectBase(subject) + "/files?path=" + Self.query(path), token: token, body: nil)
        try Self.checkOk(json, fallback: L.t("Klasör okunamadı."))
        guard json is [String: Any] else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return DeviceFiles.parseListing(json, path: path)
    }

    public func deviceFileContent(token: String, subject: ServerSubject, path: String) async throws -> DeviceFileContent {
        let json = try await sendJSON("GET", try Self.subjectBase(subject) + "/files/content?path=" + Self.query(path), token: token, body: nil)
        try Self.checkOk(json, fallback: L.t("Dosya açılamadı."))
        guard let content = DeviceFiles.parseContent(json) else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return content
    }

    /// Saves `data`. With `expectedSha256` (an opened file) the agent refuses a file changed since it was read.
    public func saveDeviceFile(token: String, subject: ServerSubject, path: String, data: Data, expectedSha256: String?) async throws {
        var body: [String: Any] = ["path": path, "contentBase64": data.base64EncodedString()]
        if let expectedSha256, !expectedSha256.isEmpty { body["expectedSha256"] = expectedSha256 }
        let json = try await sendJSON("PUT", try Self.subjectBase(subject) + "/files/content", token: token, body: body)
        try Self.checkOk(json, fallback: L.t("Dosya kaydedilemedi."))
    }

    public func makeDeviceFolder(token: String, subject: ServerSubject, path: String) async throws {
        let json = try await sendJSON("POST", try Self.subjectBase(subject) + "/files/mkdir", token: token, body: ["path": path])
        try Self.checkOk(json, fallback: L.t("Klasör oluşturulamadı."))
    }

    public func moveDeviceFile(token: String, subject: ServerSubject, source: String, destination: String) async throws {
        let json = try await sendJSON("POST", try Self.subjectBase(subject) + "/files/move", token: token,
                                      body: ["source": source, "destination": destination])
        try Self.checkOk(json, fallback: L.t("Yeniden adlandırılamadı."))
    }

    public func deleteDeviceFile(token: String, subject: ServerSubject, path: String, recursive: Bool) async throws {
        let json = try await sendJSON("POST", try Self.subjectBase(subject) + "/files/delete", token: token,
                                      body: ["path": path, "recursive": recursive])
        try Self.checkOk(json, fallback: L.t("Silinemedi."))
    }

    /// Starts a shell; its session id.
    public func startDeviceTerminal(token: String, subject: ServerSubject, cols: Int, rows: Int) async throws -> String {
        let size = DeviceTerminal.clamp(cols: cols, rows: rows)
        let json = try await sendJSON("POST", try Self.subjectBase(subject) + "/terminal", token: token,
                                      body: ["cols": size.cols, "rows": size.rows]) as? [String: Any]
        let raw = json?["sessionId"] ?? json?["id"]
        let id = (raw as? String) ?? (raw as? NSNumber)?.stringValue
        guard let id, !id.isEmpty else {
            throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt."))
        }
        return id
    }

    private func terminalPath(_ subject: ServerSubject, _ sessionId: String) throws -> String {
        try Self.subjectBase(subject) + "/terminal/" + (try Self.uuid(sessionId))
    }

    public func readDeviceTerminal(token: String, subject: ServerSubject, sessionId: String) async throws -> DeviceTerminalChunk {
        let json = try await sendJSON("GET", try terminalPath(subject, sessionId), token: token, body: nil)
        try Self.checkOk(json, fallback: DeviceTerminal.closedText)
        return DeviceTerminalChunk.parse(json)
    }

    public func sendDeviceTerminalInput(token: String, subject: ServerSubject, sessionId: String, bytes: [UInt8]) async throws {
        let json = try await sendJSON("POST", try terminalPath(subject, sessionId) + "/input", token: token,
                                      body: ["dataBase64": Data(bytes).base64EncodedString()])
        try Self.checkOk(json, fallback: DeviceTerminal.closedText)
    }

    public func resizeDeviceTerminal(token: String, subject: ServerSubject, sessionId: String, cols: Int, rows: Int) async throws {
        let size = DeviceTerminal.clamp(cols: cols, rows: rows)
        _ = try await sendJSON("POST", try terminalPath(subject, sessionId) + "/resize", token: token,
                               body: ["cols": size.cols, "rows": size.rows])
    }

    public func stopDeviceTerminal(token: String, subject: ServerSubject, sessionId: String) async throws {
        _ = try await sendJSON("DELETE", try terminalPath(subject, sessionId), token: token, body: nil)
    }

    // MARK: by agent device id

    public func deviceFileRoots(token: String, deviceId: String) async throws -> DeviceFileRoots {
        try await deviceFileRoots(token: token, subject: .device(id: deviceId, name: ""))
    }

    public func deviceFiles(token: String, deviceId: String, path: String) async throws -> DeviceFileListing {
        try await deviceFiles(token: token, subject: .device(id: deviceId, name: ""), path: path)
    }

    public func deviceFileContent(token: String, deviceId: String, path: String) async throws -> DeviceFileContent {
        try await deviceFileContent(token: token, subject: .device(id: deviceId, name: ""), path: path)
    }

    public func saveDeviceFile(token: String, deviceId: String, path: String, data: Data, expectedSha256: String?) async throws {
        try await saveDeviceFile(token: token, subject: .device(id: deviceId, name: ""), path: path, data: data,
                                 expectedSha256: expectedSha256)
    }

    public func makeDeviceFolder(token: String, deviceId: String, path: String) async throws {
        try await makeDeviceFolder(token: token, subject: .device(id: deviceId, name: ""), path: path)
    }

    public func moveDeviceFile(token: String, deviceId: String, source: String, destination: String) async throws {
        try await moveDeviceFile(token: token, subject: .device(id: deviceId, name: ""), source: source, destination: destination)
    }

    public func deleteDeviceFile(token: String, deviceId: String, path: String, recursive: Bool) async throws {
        try await deleteDeviceFile(token: token, subject: .device(id: deviceId, name: ""), path: path, recursive: recursive)
    }

    public func startDeviceTerminal(token: String, deviceId: String, cols: Int, rows: Int) async throws -> String {
        try await startDeviceTerminal(token: token, subject: .device(id: deviceId, name: ""), cols: cols, rows: rows)
    }

    public func readDeviceTerminal(token: String, deviceId: String, sessionId: String) async throws -> DeviceTerminalChunk {
        try await readDeviceTerminal(token: token, subject: .device(id: deviceId, name: ""), sessionId: sessionId)
    }

    public func sendDeviceTerminalInput(token: String, deviceId: String, sessionId: String, bytes: [UInt8]) async throws {
        try await sendDeviceTerminalInput(token: token, subject: .device(id: deviceId, name: ""), sessionId: sessionId, bytes: bytes)
    }

    public func resizeDeviceTerminal(token: String, deviceId: String, sessionId: String, cols: Int, rows: Int) async throws {
        try await resizeDeviceTerminal(token: token, subject: .device(id: deviceId, name: ""), sessionId: sessionId,
                                       cols: cols, rows: rows)
    }

    public func stopDeviceTerminal(token: String, deviceId: String, sessionId: String) async throws {
        try await stopDeviceTerminal(token: token, subject: .device(id: deviceId, name: ""), sessionId: sessionId)
    }
}

// MARK: - the terminal session (shared by the Mac window and the iPhone screen)

/// One shell on an agent device or a shared SSH server: starts it, reads its output by polling,
/// sends typed bytes in order (coalesced, one request at a time), passes size
/// changes on (debounced) and stops it. The screen gives the output to its
/// renderer (SwiftTerm on the Mac, DeviceTerminalText on the iPhone).
@MainActor
public final class DeviceTerminalDriver {
    public enum State: Equatable, Sendable {
        case idle
        case starting
        case running
        /// Ended or refused, with the text to show; "Yeniden başlat" starts a new shell.
        case ended(String)
    }

    public private(set) var state = State.idle { didSet { if state != oldValue { onState?(state) } } }
    /// Output bytes, in order.
    public var onOutput: (@MainActor ([UInt8]) -> Void)?
    public var onState: (@MainActor (State) -> Void)?
    /// A passing problem (a network blip, a keystroke refused); nil when it cleared.
    public var onNotice: (@MainActor (String?) -> Void)?

    private let gateway: GatewayClient
    private let token: String
    private let subject: ServerSubject
    private var sessionId: String?
    private var generation = 0
    private var pollTask: Task<Void, Never>?
    private var flushTask: Task<Void, Never>?
    private var resizeTask: Task<Void, Never>?
    private var sending = false
    private var input = DeviceTerminalInputQueue()
    private var clock = DeviceTerminalPollClock()
    private var nextPoll = Date.distantPast
    private var wanted = (cols: 100, rows: 30)
    private var sentSize = (cols: 0, rows: 0)

    public init(gateway: GatewayClient, token: String, subject: ServerSubject) {
        self.gateway = gateway
        self.token = token
        self.subject = subject
    }

    public convenience init(gateway: GatewayClient, token: String, deviceId: String) {
        self.init(gateway: gateway, token: token, subject: .device(id: deviceId, name: ""))
    }

    /// Starts a shell (a running one is stopped first).
    public func start() {
        stopSession()
        generation += 1
        let gen = generation
        state = .starting
        let size = wanted
        Task { [weak self] in
            guard let self else { return }
            do {
                let id = try await self.gateway.startDeviceTerminal(token: self.token, subject: self.subject,
                                                                     cols: size.cols, rows: size.rows)
                guard gen == self.generation else {
                    // Closed or restarted meanwhile: that shell is not wanted.
                    let gateway = self.gateway, token = self.token, subject = self.subject
                    Task.detached { try? await gateway.stopDeviceTerminal(token: token, subject: subject, sessionId: id) }
                    return
                }
                self.sessionId = id
                self.sentSize = DeviceTerminal.clamp(cols: size.cols, rows: size.rows)
                self.clock = DeviceTerminalPollClock(now: Date())
                self.nextPoll = .distantPast
                self.state = .running
                self.onNotice?(nil)
                self.poll(gen)
                if self.wanted.cols != size.cols || self.wanted.rows != size.rows { self.resize(cols: self.wanted.cols, rows: self.wanted.rows) }
                self.drain()
            } catch {
                guard gen == self.generation else { return }
                self.state = .ended(DeviceWorkspace.error(error, subject: self.subject))
            }
        }
    }

    /// Typed bytes; sent ~30 ms later together with whatever else was typed meanwhile.
    public func send(_ bytes: [UInt8]) {
        guard !bytes.isEmpty, state == .running || state == .starting else { return }
        input.append(bytes)
        clock.activity(Date())
        // Read again soon: the echo and the answer.
        nextPoll = min(nextPoll, Date().addingTimeInterval(0.15))
        guard !sending, flushTask == nil else { return }
        flushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(DeviceTerminal.coalesce * 1_000_000_000))
            guard let self else { return }
            self.flushTask = nil
            self.drain()
        }
    }

    public func send(_ text: String) { send(Array(text.utf8)) }

    /// The view's size in characters; sent once it stops changing.
    public func resize(cols: Int, rows: Int) {
        guard cols > 0, rows > 0 else { return }
        wanted = (cols, rows)
        let size = DeviceTerminal.clamp(cols: cols, rows: rows)
        resizeTask?.cancel()
        guard state == .running, let sid = sessionId, size.cols != sentSize.cols || size.rows != sentSize.rows else { return }
        let gateway = self.gateway, token = self.token, subject = self.subject
        resizeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(DeviceTerminal.resizeDebounce * 1_000_000_000))
            if Task.isCancelled { return }
            do {
                try await gateway.resizeDeviceTerminal(token: token, subject: subject, sessionId: sid,
                                                       cols: size.cols, rows: size.rows)
                self?.sentSize = size
            } catch {}
        }
    }

    /// Stops polling and the shell (best-effort, in the background); for a closing screen.
    public func stop() {
        generation += 1
        stopSession()
        state = .idle
    }

    private func stopSession() {
        pollTask?.cancel(); pollTask = nil
        flushTask?.cancel(); flushTask = nil
        resizeTask?.cancel(); resizeTask = nil
        input.clear()
        sending = false
        if let sid = sessionId {
            sessionId = nil
            let gateway = self.gateway, token = self.token, subject = self.subject
            Task.detached { try? await gateway.stopDeviceTerminal(token: token, subject: subject, sessionId: sid) }
        }
    }

    private func end(_ text: String) {
        pollTask?.cancel(); pollTask = nil
        flushTask?.cancel(); flushTask = nil
        input.clear()
        sessionId = nil
        state = .ended(text)
    }

    private func poll(_ gen: Int) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, gen == self.generation, let sid = self.sessionId else { return }
                // Waits in short steps so a keystroke can bring the next read forward.
                if Date() < self.nextPoll {
                    try? await Task.sleep(nanoseconds: 50_000_000)
                    continue
                }
                do {
                    let chunk = try await self.gateway.readDeviceTerminal(token: self.token, subject: self.subject, sessionId: sid)
                    guard gen == self.generation, !Task.isCancelled else { return }
                    if !chunk.bytes.isEmpty { self.onOutput?(chunk.bytes) }
                    self.onNotice?(nil)
                    let wait = self.clock.delay(gotOutput: !chunk.bytes.isEmpty, remainingBytes: chunk.remainingBytes, now: Date())
                    self.nextPoll = Date().addingTimeInterval(wait)
                } catch {
                    guard gen == self.generation, !Task.isCancelled else { return }
                    if DeviceWorkspace.isSessionGone(error) {
                        self.end(DeviceTerminal.closedText)
                        return
                    }
                    if DeviceWorkspace.isFinal(error) {
                        self.end(DeviceWorkspace.error(error, subject: self.subject))
                        return
                    }
                    self.onNotice?(DeviceWorkspace.error(error, subject: self.subject))
                    self.nextPoll = Date().addingTimeInterval(DeviceTerminalPollClock.slow)
                }
            }
        }
    }

    /// Sends what is waiting, one request at a time, in order.
    private func drain() {
        guard !sending, sessionId != nil, !input.isEmpty else { return }
        sending = true
        let gen = generation
        Task { [weak self] in
            while let self, gen == self.generation, let sid = self.sessionId, let chunk = self.input.take() {
                do {
                    try await self.gateway.sendDeviceTerminalInput(token: self.token, subject: self.subject,
                                                                    sessionId: sid, bytes: chunk)
                } catch {
                    guard gen == self.generation else { return }
                    if DeviceWorkspace.isSessionGone(error) {
                        self.sending = false
                        self.end(DeviceTerminal.closedText)
                        return
                    }
                    if DeviceWorkspace.isFinal(error) {
                        self.sending = false
                        self.end(DeviceWorkspace.error(error, subject: self.subject))
                        return
                    }
                    self.onNotice?(DeviceWorkspace.error(error, subject: self.subject))
                }
            }
            if let self, gen == self.generation { self.sending = false }
        }
    }
}
