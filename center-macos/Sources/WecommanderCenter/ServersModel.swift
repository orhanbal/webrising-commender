import AppKit
import CenterCore
import Foundation

/// One open terminal tab.
@MainActor
final class TerminalSession: ObservableObject, Identifiable {
    let id: String
    let host: CoreHost
    @Published var closed = false
    @Published var exitCode: Int?
    /// Set by the terminal view; output that arrives earlier is buffered.
    var feed: (([UInt8]) -> Void)? {
        didSet { if let feed, !pending.isEmpty { feed(pending); pending.removeAll() } }
    }
    private var pending: [UInt8] = []

    init(id: String, host: CoreHost) {
        self.id = id
        self.host = host
    }

    func receive(_ bytes: [UInt8]) {
        if let feed { feed(bytes) } else { pending.append(contentsOf: bytes) }
    }
}

/// After RootSetup's command was typed into a new terminal.
struct RootSetupDone: Identifiable {
    let id = UUID()
    let allow: Bool
    /// The agent device on that server, whose "Yapay zekâ yetkileri" turns root on (nil: not found, or after "remove").
    let device: Device?
}

/// What the connect sheet is asking for.
struct ConnectRequest: Identifiable {
    let id = UUID()
    let host: CoreHost
    var message: String?
    /// Set when the server's host key needs approval.
    var hostKey: ConnectResult?
    var auth: [String: Any]?
}

/// The Servers window state: saved hosts, terminals, file transfers and
/// tunnels, all through wecommander-core.
@MainActor
final class ServersModel: ObservableObject {
    @Published private(set) var hosts: [CoreHost] = []
    @Published private(set) var sessions: [TerminalSession] = []
    @Published var selection: String?
    /// Cancelling a login also drops a root command waiting for that terminal.
    @Published var connect: ConnectRequest? { didSet { if connect == nil { pendingCommands.removeAll() } } }
    @Published var notice: String?
    /// After the root command was typed into a new terminal: what to tell and where the second key is.
    @Published var rootSetupDone: RootSetupDone?
    /// Host id → (command, allow) its next new terminal types; only while that connect runs.
    private var pendingCommands: [String: (command: String, allow: Bool)] = [:]
    /// The gateway address and this account's devices (set by the app delegate).
    var account: (() -> (server: String, devices: [Device]))?
    @Published private(set) var savedTunnels: [SavedTunnel] = []
    @Published private(set) var transfers: [String: (label: String, done: UInt64, total: UInt64)] = [:]
    @Published private(set) var vaultLabel = ""
    @Published private(set) var coreError: String?
    /// Split view: a terminal and the ones shown next to it.
    @Published var splits: [String: [String]] = [:]
    /// Split groups laid out one above the other (else side by side).
    @Published var splitVertical: Set<String> = []
    /// Split groups where typing goes to every terminal.
    @Published var broadcast: Set<String> = []
    /// The file manager next to the selected terminal.
    @Published var showFiles = false
    /// WECOMMANDER's scheduled tasks (the "Zamanlanmış görevler" page); set by the app delegate.
    var scheduled: ScheduledTasksModel?
    /// This Mac as the remote AI connector (the AI access page); set by the app delegate.
    var connector: RemoteConnectorModel?
    /// Set while connecting a host for a split: it joins this terminal.
    private var splitTarget: (primary: String, vertical: Bool)?

    var onChange: (() -> Void)?
    private var core: CoreClient?

    var selectedSession: TerminalSession? { sessions.first { $0.id == selection } }

    // MARK: getting-started tutorial

    /// The tutorial's saved step and "off" switch (Tutorial); the app delegate
    /// loads them from the settings and saves them through `onTutorialChange`.
    @Published private(set) var tutorialStep = Tutorial.notStarted
    @Published private(set) var tutorialOff = false
    /// hosts.list answered once: until then the host count is not known.
    @Published private(set) var hostsLoaded = false
    var onTutorialChange: ((_ step: Int, _ off: Bool) -> Void)?

    /// The tutorial step to show now (Tutorial.done: nothing to show).
    var tutorial: Int {
        guard hostsLoaded, coreError == nil, !Snapshots.requested else { return Tutorial.done }
        return Tutorial.current(tutorialStep, off: tutorialOff, hostCount: hosts.count)
    }

    func loadTutorial(step: Int, off: Bool) {
        tutorialStep = step
        tutorialOff = off
    }

    private func saveTutorial(step: Int, off: Bool) {
        guard step != tutorialStep || off != tutorialOff else { return }
        tutorialStep = step
        tutorialOff = off
        onTutorialChange?(step, off)
    }

    /// Moves the shown step on (the person did what it shows, or pressed its button).
    private func advanceTutorial(_ move: (Int) -> Int) {
        let now = tutorial
        guard now != Tutorial.done else { return }
        let next = move(now)
        if next != now { saveTutorial(step: next, off: tutorialOff) }
    }

    /// The card's own button or "Atla".
    func tutorialNext() { advanceTutorial(Tutorial.next) }

    /// The card's "Öğreticiyi kapat", Esc, or the Settings switch.
    func setTutorialOff(_ off: Bool) { saveTutorial(step: tutorialStep, off: off) }

    /// Settings → "Baştan başlat": from the first step, on the Servers page.
    func restartTutorial() {
        saveTutorial(step: Tutorial.restart(hostCount: hosts.count), off: false)
        selection = ServersView.hostsPage
    }

    func start() {
        guard core == nil else { return }
        guard let exe = Bundle.main.url(forAuxiliaryExecutable: "wecommander-core") else {
            coreError = L.t("Uygulama çekirdeği (wecommander-core) paketin içinde bulunamadı.")
            return
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("app.wecommander", isDirectory: true)
        do {
            let client = try CoreClient(executable: exe, dataDirectory: support)
            client.onEvent = { [weak self] name, data in
                Task { @MainActor in self?.event(name, data) }
            }
            core = client
            Task { await reload() }
        } catch {
            coreError = L.f("Uygulama çekirdeği başlatılamadı: {0}", error.localizedDescription)
            ErrorReporter.record(error, "ServersModel.start (wecommander-core)")
        }
    }

    func stop() { core?.stop() }

    private var syncTimer: Timer?
    private var soonSync: Task<Void, Never>?

    /// A change here goes to the other computers a few seconds later.
    func scheduleLibrarySync() {
        soonSync?.cancel()
        soonSync = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if !Task.isCancelled { await self?.syncAll() }
        }
    }

    /// Every 5 minutes, plus right away.
    func startLibrarySync() {
        guard syncTimer == nil else { return }
        syncTimer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.syncAll() }
        }
        Task { await syncAll() }
    }

    private func event(_ name: String, _ data: Any?) {
        let object = data as? [String: Any] ?? [:]
        switch name {
        case "ready":
            vaultLabel = object["vaultBackend"] as? String ?? ""
        case "terminal-output":
            guard let sid = object["sessionId"] as? String,
                  let b64 = object["data"] as? String,
                  let bytes = Data(base64Encoded: b64) else { return }
            sessions.first { $0.id == sid }?.receive([UInt8](bytes))
            hosting[sid]?.sendOutput(b64)
        case "terminal-exit":
            guard let sid = object["sessionId"] as? String, let s = sessions.first(where: { $0.id == sid }) else { return }
            s.closed = true
            s.exitCode = (object["code"] as? NSNumber)?.intValue
            let text = s.exitCode.map { "\r\n\u{1b}[90m[" + L.f("Bağlantı kapandı, çıkış kodu {0}.", $0) + "]\u{1b}[0m\r\n" }
                ?? "\r\n\u{1b}[90m[" + L.t("Bağlantı kapandı.") + "]\u{1b}[0m\r\n"
            s.receive(Array(text.utf8))
        case "transfer-progress":
            if let id = object["transferId"] as? String, let report = progress[id] {
                report((object["done"] as? NSNumber)?.uint64Value ?? 0, (object["total"] as? NSNumber)?.uint64Value ?? 0)
                return
            }
            guard let id = object["transferId"] as? String, var t = transfers[id] else { return }
            t.done = (object["done"] as? NSNumber)?.uint64Value ?? t.done
            t.total = (object["total"] as? NSNumber)?.uint64Value ?? t.total
            transfers[id] = t
        case "changed", "tunnels-changed":
            Task { await reload() }
            scheduleLibrarySync()
        default:
            break
        }
    }

    func reload() async {
        guard let core else { return }
        do {
            hosts = try await core.call("hosts.list", as: [CoreHost].self)
            hostsLoaded = true
            savedTunnels = try await core.call("tunnels.saved", as: [SavedTunnel].self)
            onChange?()
        } catch {
            notice = error.localizedDescription
            ErrorReporter.record(error, "ServersModel.reload")
        }
    }

    // MARK: hosts

    func addHost(label: String, host: String, port: Int, user: String, authKind: String, jumpId: String?) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["label": label, "host": host, "port": port, "user": user, "authKind": authKind]
        if let jumpId { params["jumpId"] = jumpId }
        hosts = try await core.call("hosts.add", params, as: [CoreHost].self)
        advanceTutorial(Tutorial.hostAdded)
        onChange?()
    }

    func deleteHost(_ host: CoreHost) async {
        guard let core else { return }
        do { hosts = try await core.call("hosts.delete", ["id": host.id], as: [CoreHost].self); onChange?() }
        catch { notice = error.localizedDescription }
    }

    func forgetSecret(_ host: CoreHost) async {
        guard let core else { return }
        do { hosts = try await core.call("secret.forget", ["id": host.id], as: [CoreHost].self) }
        catch { notice = error.localizedDescription }
    }

    func importSSHConfig() async {
        guard let core else { return }
        do {
            let result = try await core.call("hosts.import", as: ImportResult.self)
            hosts = result.hosts
            notice = result.added > 0
                ? L.f("{0} sunucu içe aktarıldı", result.added) + (result.skipped > 0 ? L.f(", {0} zaten vardı.", result.skipped) : ".")
                : L.t("Yeni sunucu bulunamadı.")
            onChange?()
        } catch {
            notice = L.f("~/.ssh/config okunamadı: {0}", error.localizedDescription)
        }
    }

    // MARK: connect

    /// Uses the saved credential or key file when there is one, else asks.
    func open(_ host: CoreHost) {
        // Telnet, serial and Mosh hosts have no SSH login to ask for.
        if !host.isSsh {
            Task { await run(host, auth: ["kind": "password", "secret": "", "remember": false], accept: nil) }
            return
        }
        if host.savedSecret || (host.authKind == "key" && host.keyPath != nil) {
            Task { await run(host, auth: ["kind": host.authKind, "secret": "", "remember": false], accept: nil) }
        } else {
            // Nothing saved: this Mac's own keys (~/.ssh, the SSH agent) are
            // tried first, like the ssh command; the login is asked only when
            // none of them opens the server.
            Task { await run(host, auth: ["kind": "key", "secret": "", "remember": false], accept: nil) }
        }
    }

    func run(_ host: CoreHost, auth: [String: Any], accept: String?) async {
        guard let core else { return }
        var params: [String: Any] = ["id": host.id, "auth": auth, "mode": "terminal", "cols": 100, "rows": 30]
        if let accept { params["acceptFingerprint"] = accept }
        do {
            let result = try await core.call("connect", params, as: ConnectResult.self)
            if result.needsHostKeyApproval {
                connect = ConnectRequest(host: host, message: nil, hostKey: result, auth: auth)
                return
            }
            let pending = pendingCommands.removeValue(forKey: host.id)
            connect = nil
            if let sid = result.sessionId {
                let session = TerminalSession(id: sid, host: host)
                sessions.append(session)
                if let pending { typePending(pending.command, allow: pending.allow, into: sid, host: host) }
                advanceTutorial(Tutorial.terminalOpened)
                if let target = splitTarget, sessions.contains(where: { $0.id == target.primary }) {
                    splits[target.primary, default: []].append(sid)
                    if target.vertical { splitVertical.insert(target.primary) } else { splitVertical.remove(target.primary) }
                    selection = target.primary
                } else {
                    selection = sid
                }
                splitTarget = nil
            }
            await reload()
        } catch {
            let text = error.localizedDescription
            // Decided on the core's own (English) error, not on the translated message.
            var raw = ""
            if case .core(let r)? = error as? CoreClient.Failure { raw = r }
            let needsCredential = raw.contains("no saved credential") || raw.contains("authentication failed") || raw.contains("private key")
            let keyOnly = raw.contains("authentication failed") && raw.contains("publickey") && !raw.contains("password") && !raw.contains("keyboard-interactive")
            if connect != nil || needsCredential {
                // After the silent try of this Mac's keys only a key-only
                // server's message is worth showing; else the form opens clean.
                let silentTry = auth["kind"] as? String == "key" && !(host.authKind == "key" && host.keyPath != nil)
                let shown = raw.contains("no saved credential") || (silentTry && !keyOnly) ? nil : text
                connect = ConnectRequest(host: host, message: shown)
            } else {
                pendingCommands.removeValue(forKey: host.id)
                notice = "\(host.label): \(text)"
            }
        }
    }

    // MARK: root on the server (the machine-side key)

    /// Opens a new terminal to the host and types RootSetup's fixed command
    /// there; the person types their sudo password themselves.
    func runRootSetup(_ host: CoreHost, allow: Bool) {
        pendingCommands[host.id] = (RootSetup.command(allow: allow), allow)
        open(host)
    }

    private func typePending(_ command: String, allow: Bool, into sessionId: String, host: CoreHost) {
        guard let core else { return }
        Task { try? await core.call("terminal.write", ["sessionId": sessionId, "data": command + "\r"]) }
        var device: Device?
        if allow, let account = account?(), let id = RootSetup.matchDevice(host, in: account.devices) {
            device = account.devices.first { $0.id == id }
        }
        rootSetupDone = RootSetupDone(allow: allow, device: device)
    }

    // MARK: terminal

    func write(_ session: TerminalSession, _ bytes: ArraySlice<UInt8>) {
        if let guest = watching[session.id] {
            guest.sendInput(String(decoding: bytes, as: UTF8.self))
            return
        }
        let primary = primaryId(of: session.id)
        let targets = broadcast.contains(primary) ? group(primary) : [session]
        let text = String(decoding: bytes, as: UTF8.self)
        for t in targets where !t.closed {
            guard let core else { return }
            Task { try? await core.call("terminal.write", ["sessionId": t.id, "data": text]) }
        }
    }

    // MARK: split view

    /// The terminal a split pane belongs to (itself when it is not a pane).
    func primaryId(of id: String) -> String {
        splits.first { $0.value.contains(id) }?.key ?? id
    }

    /// A terminal with the panes shown next to it, in order.
    func group(_ primary: String) -> [TerminalSession] {
        let ids = [primary] + (splits[primary] ?? [])
        return ids.compactMap { id in sessions.first { $0.id == id } }
    }

    /// Opens `host` in a new terminal next to `primary`.
    func split(_ primary: String, vertical: Bool, host: CoreHost) {
        guard group(primary).count < 4 else { return }
        splitTarget = (primary, vertical)
        open(host)
    }

    func resize(_ session: TerminalSession, cols: Int, rows: Int) {
        guard !session.closed, watching[session.id] == nil, let core else { return }
        Task { try? await core.call("terminal.resize", ["sessionId": session.id, "cols": cols, "rows": rows]) }
    }

    func close(_ session: TerminalSession) {
        if let guest = watching.removeValue(forKey: session.id) {
            guest.close()
            session.closed = true
        }
        if hosting[session.id] != nil { stopSharing(session) }
        ServerWindows.close(session.id)
        if !session.closed, let core {
            Task { try? await core.call("terminal.close", ["sessionId": session.id]) }
        }
        sessions.removeAll { $0.id == session.id }
        // A pane leaves its group; a group whose main terminal closes keeps
        // its next pane as the main one.
        for (key, panes) in splits { splits[key] = panes.filter { $0 != session.id } }
        if let panes = splits.removeValue(forKey: session.id), let next = panes.first {
            splits[next] = Array(panes.dropFirst())
            if splitVertical.remove(session.id) != nil { splitVertical.insert(next) }
            if broadcast.remove(session.id) != nil { broadcast.insert(next) }
            if selection == session.id { selection = next }
        }
        splits = splits.filter { !$0.value.isEmpty }
        if selection == session.id { selection = sessions.last?.id }
    }

    // MARK: core calls (server management, monitor)

    /// Progress of a long call (server.disk) by its transferId: done, total.
    var progress: [String: @MainActor (UInt64, UInt64) -> Void] = [:]

    /// A core call decoded as `type`; server.* calls go through here.
    func coreCall<T: Decodable>(_ method: String, _ params: [String: Any] = [:], as type: T.Type) async throws -> T {
        guard let core else { throw CoreClient.Failure.stopped }
        return try await core.call(method, params, as: type)
    }

    /// A core call whose result is not needed.
    func coreCall(_ method: String, _ params: [String: Any] = [:]) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        try await core.call(method, params)
    }

    /// A core call with its raw JSON result (the remote connector, RemoteConnectorModel).
    func coreCallRaw(_ method: String, _ params: [String: Any]) async throws -> Any? {
        guard let core else { throw CoreClient.Failure.stopped }
        return try await core.call(method, params)
    }

    // MARK: AI access (Hybrid Access)

    /// The core can serve remote AI access (`mcp.status.remoteSupported`); nil until asked.
    @Published private(set) var remoteAiSupported: Bool?

    func refreshRemoteAiSupport() async {
        guard let core else { return }
        if AiAccessRules.remoteSupported(info: core.info) { remoteAiSupported = true; return }
        let status = try? await core.call("mcp.status") as? [String: Any]
        remoteAiSupported = AiAccessRules.remoteSupported(info: core.info, status: status)
    }

    /// Saves a host's AI access (`hosts.setAiAccess`); checks what it can first, the core decides.
    func setAiAccess(_ host: CoreHost, _ access: AiAccess) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        let access = AiAccessRules.normalize(access)
        if access.remote, remoteAiSupported == false { throw CoreClient.Failure.core(AiAccessRules.remoteNotSupported) }
        if let invalid = AiAccessRules.validate(access, now: Date()) { throw CoreClient.Failure.core(invalid) }
        if access.any, let first = AiAccessRules.blockers(host).first { throw CoreClient.Failure.core(AiAccessRules.code(first)) }
        hosts = try await core.call("hosts.setAiAccess", ["id": host.id, "aiAccess": access.json], as: [CoreHost].self)
        onChange?()
        scheduleLibrarySync()
    }

    // MARK: scheduled tasks

    /// Runs one command on a saved SSH host over its own connection (`hosts.exec`), for scheduled tasks.
    func hostExec(hostId: String, command: String, timeoutSec: Int) async -> RemoteExecResult {
        guard let core else {
            return RemoteExecResult(exitCode: nil, output: "", error: L.t("Komut çalıştırılamadı: ") + L.t("Uygulama çekirdeği çalışmıyor."))
        }
        let params: [String: Any] = ["hostId": hostId, "command": command, "timeoutSec": timeoutSec]
        do {
            let r = try await core.call("hosts.exec", params, as: HostExecReply.self)
            return HostExecText.result(exitCode: r.exitCode, output: r.output, timedOut: r.timedOut, timeoutSec: timeoutSec)
        } catch CoreClient.Failure.core(let raw) {
            return RemoteExecResult(exitCode: nil, output: "", error: HostExecText.error(raw))
        } catch {
            return RemoteExecResult(exitCode: nil, output: "", error: L.t("Komut çalıştırılamadı: ") + error.localizedDescription)
        }
    }

    /// The first open SSH terminal (server screens and the file manager use its connection).
    var liveSshSession: TerminalSession? {
        sessions.last { !$0.closed && $0.host.isSsh && watching[$0.id] == nil }
    }

    // MARK: files

    func list(_ session: TerminalSession, path: String?) async throws -> RemoteListing {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["sessionId": session.id]
        if let path { params["path"] = path }
        return try await core.call("files.list", params, as: RemoteListing.self)
    }

    func filesAction(_ method: String, _ session: TerminalSession, _ params: [String: Any]) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var all = params
        all["sessionId"] = session.id
        try await core.call(method, all)
    }

    func transfer(_ method: String, _ session: TerminalSession, label: String, _ params: [String: Any]) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        let id = UUID().uuidString
        transfers[id] = (label, 0, 0)
        defer { transfers.removeValue(forKey: id) }
        var all = params
        all["sessionId"] = session.id
        all["transferId"] = id
        try await core.call(method, all)
    }

    // MARK: tunnels

    func forwards(_ session: TerminalSession) async -> [ForwardInfo] {
        guard let core else { return [] }
        return (try? await core.call("forward.list", ["sessionId": session.id], as: [ForwardInfo].self)) ?? []
    }

    /// `kind`: local (ssh -L), remote (ssh -R) or dynamic (ssh -D, SOCKS5).
    func startForward(_ session: TerminalSession, kind: String = "local", localPort: Int, localHost: String? = nil,
                      remoteHost: String, remotePort: Int, save: Bool) async throws -> [ForwardInfo] {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = [
            "sessionId": session.id, "kind": kind, "localPort": localPort, "remoteHost": remoteHost, "remotePort": remotePort,
        ]
        if let localHost { params["localHost"] = localHost }
        let list = try await core.call("forward.start", params, as: [ForwardInfo].self)
        if save, let opened = list.last {
            var local = localPort
            var remote = remotePort
            // A port the system picked is saved as that port.
            if kind != "remote", local == 0, let p = Int(opened.local.split(separator: ":").last ?? "") { local = p }
            if kind == "remote", remote == 0,
               let p = Int(opened.local.split(separator: " ").first?.split(separator: ":").last ?? "") { remote = p }
            var saveParams: [String: Any] = [
                "hostId": session.host.id, "kind": kind, "localPort": local, "remoteHost": remoteHost, "remotePort": remote,
            ]
            if let localHost { saveParams["localHost"] = localHost }
            savedTunnels = try await core.call("tunnels.save", saveParams, as: [SavedTunnel].self)
        }
        return list
    }

    func stopForward(_ session: TerminalSession, local: String) async -> [ForwardInfo] {
        guard let core else { return [] }
        return (try? await core.call("forward.stop", ["sessionId": session.id, "local": local], as: [ForwardInfo].self)) ?? []
    }

    func toggleTunnel(_ tunnel: SavedTunnel) async {
        guard let core else { return }
        do {
            savedTunnels = try await core.call("tunnels.toggle", ["hostId": tunnel.hostId, "index": tunnel.index], as: [SavedTunnel].self)
            onChange?()
        } catch {
            notice = L.f("Tünel açılamadı: {0}", error.localizedDescription)
        }
    }

    func deleteTunnel(_ tunnel: SavedTunnel) async {
        guard let core else { return }
        savedTunnels = (try? await core.call("tunnels.delete", ["hostId": tunnel.hostId, "index": tunnel.index], as: [SavedTunnel].self)) ?? savedTunnels
        onChange?()
    }

    // MARK: host library (edit, groups, trusted keys, snippets, history)

    func updateHost(_ host: CoreHost, label: String, address: String, port: Int, user: String,
                    authKind: String, jumpId: String?, group: String?) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["id": host.id, "label": label, "host": address, "port": port,
                                     "user": user, "authKind": authKind]
        if let jumpId { params["jumpId"] = jumpId }
        if let group { params["group"] = group }
        hosts = try await core.call("hosts.update", params, as: [CoreHost].self)
        onChange?()
    }

    func knownHosts() async -> [KnownHost] {
        guard let core else { return [] }
        return (try? await core.call("known.list", as: [KnownHost].self)) ?? []
    }

    func forgetKnownHost(_ known: KnownHost) async -> [KnownHost] {
        guard let core else { return [] }
        let list = (try? await core.call("known.forget", ["target": known.target], as: [KnownHost].self)) ?? []
        await reload()
        return list
    }

    func snippets() async -> [Snippet] {
        guard let core else { return [] }
        return (try? await core.call("snippets.list", as: [Snippet].self)) ?? []
    }

    func saveSnippet(id: String?, label: String, command: String) async throws -> [Snippet] {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["label": label, "command": command]
        if let id { params["id"] = id }
        return try await core.call("snippets.save", params, as: [Snippet].self)
    }

    func deleteSnippet(_ snippet: Snippet) async -> [Snippet] {
        guard let core else { return [] }
        return (try? await core.call("snippets.delete", ["id": snippet.id], as: [Snippet].self)) ?? []
    }

    /// Sends a saved command to the open terminal and runs it.
    func send(_ snippet: Snippet, to session: TerminalSession) {
        let text = snippet.command.replacingOccurrences(of: "\r\n", with: "\r").replacingOccurrences(of: "\n", with: "\r") + "\r"
        write(session, ArraySlice(Array(text.utf8)))
    }

    func history() async -> [HistoryEntry] {
        guard let core else { return [] }
        return (try? await core.call("history.list", as: [HistoryEntry].self)) ?? []
    }

    func clearHistory() async {
        guard let core else { return }
        _ = try? await core.call("history.clear")
    }

    // MARK: keys

    func keys() async -> [KeyMeta] {
        guard let core else { return [] }
        return (try? await core.call("keys.list", as: [KeyMeta].self)) ?? []
    }

    func generateKey(label: String) async throws -> [KeyMeta] {
        guard let core else { throw CoreClient.Failure.stopped }
        return try await core.call("keys.generate", ["label": label], as: [KeyMeta].self)
    }

    func importKey(label: String, privateKey: String, passphrase: String?) async throws -> [KeyMeta] {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["label": label, "private": privateKey]
        if let passphrase, !passphrase.isEmpty { params["passphrase"] = passphrase }
        return try await core.call("keys.import", params, as: [KeyMeta].self)
    }

    func deleteKey(_ key: KeyMeta) async -> [KeyMeta] {
        guard let core else { return [] }
        let list = (try? await core.call("keys.delete", ["id": key.id], as: [KeyMeta].self)) ?? []
        await reload()
        return list
    }

    func setKey(_ host: CoreHost, keyId: String?) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["id": host.id]
        if let keyId { params["keyId"] = keyId }
        hosts = try await core.call("hosts.setKey", params, as: [CoreHost].self)
        onChange?()
    }

    // MARK: identities, terminal options, backup

    func identities() async -> [Identity] {
        guard let core else { return [] }
        return (try? await core.call("identities.list", as: [Identity].self)) ?? []
    }

    func saveIdentity(id: String?, label: String, user: String, authKind: String, keyId: String?, password: String?) async throws -> [Identity] {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["label": label, "user": user, "authKind": authKind]
        if let id { params["id"] = id }
        if let keyId { params["keyId"] = keyId }
        if let password, !password.isEmpty { params["password"] = password }
        let list = try await core.call("identities.save", params, as: [Identity].self)
        await reload()
        return list
    }

    func deleteIdentity(_ identity: Identity) async -> [Identity] {
        guard let core else { return [] }
        let list = (try? await core.call("identities.delete", ["id": identity.id], as: [Identity].self)) ?? []
        await reload()
        return list
    }

    func setIdentity(_ host: CoreHost, identityId: String?) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["id": host.id]
        if let identityId { params["identityId"] = identityId }
        hosts = try await core.call("hosts.setIdentity", params, as: [CoreHost].self)
        onChange?()
    }

    /// Commands typed in this host's terminals (autocomplete), newest last.
    func commands(hostId: String) async -> [String] {
        guard let core else { return [] }
        return (try? await core.call("commands.list", ["hostId": hostId], as: [String].self)) ?? []
    }

    /// Keeps a typed command; the core skips answers to password prompts.
    func addCommand(hostId: String, command: String, prompt: String) {
        guard let core else { return }
        Task { _ = try? await core.call("commands.add", ["hostId": hostId, "command": command, "prompt": prompt], as: EmptyReply.self) }
    }

    /// The folder session logs are written to.
    func logsFolder() async -> URL? {
        guard let core, let path = try? await core.call("logs.dir", [:], as: String.self) else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    /// This Mac's serial ports (/dev/cu.usbserial-1410 ...).
    func serialPorts() async -> [String] {
        guard let core else { return [] }
        return (try? await core.call("serial.ports", [:], as: [String].self)) ?? []
    }

    /// "ssh", "telnet", "serial" (with its settings) or "mosh".
    func setConnection(_ host: CoreHost, protocol kind: String, serial: SerialSettings? = nil) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["id": host.id, "protocol": kind]
        if let serial {
            params["serial"] = ["device": serial.device, "baud": serial.baud, "dataBits": serial.dataBits,
                                "parity": serial.parity, "stopBits": serial.stopBits, "flow": serial.flow]
        }
        hosts = try await core.call("hosts.setConnection", params, as: [CoreHost].self)
        onChange?()
    }

    func setOptions(_ host: CoreHost, startupCommand: String?, env: [String: String], agentForwarding: Bool, sessionLog: Bool) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        var params: [String: Any] = ["id": host.id, "env": env, "agentForwarding": agentForwarding, "sessionLog": sessionLog]
        if let startupCommand, !startupCommand.isEmpty { params["startupCommand"] = startupCommand }
        hosts = try await core.call("hosts.setOptions", params, as: [CoreHost].self)
        onChange?()
    }

    /// The library as JSON (hosts, groups, tunnels, snippets, identities, trusted keys; no secrets).
    func exportLibrary() async throws -> String {
        guard let core else { throw CoreClient.Failure.stopped }
        let reply = try await core.call("library.export") as? [String: Any]
        return reply?["json"] as? String ?? "{}"
    }

    func importLibrary(_ json: String) async throws -> ImportSummary {
        guard let core else { throw CoreClient.Failure.stopped }
        let summary = try await core.call("library.import", ["json": json], as: ImportSummary.self)
        await reload()
        return summary
    }

    // MARK: A20 sync between the user's computers

    /// The gateway and the signed-in token, set by the app delegate.
    var credentials: (() -> (GatewayClient, String)?)?
    @Published private(set) var syncConfigured = false
    @Published private(set) var syncPersistent = true
    @Published private(set) var lastLibrarySync: Date?
    @Published var librarySyncError: String?
    private var syncing = false

    func refreshSyncStatus() async {
        guard let core, let reply = try? await core.call("sync.status") as? [String: Any] else { return }
        syncConfigured = reply["configured"] as? Bool ?? false
        syncPersistent = reply["persistent"] as? Bool ?? true
    }

    /// Turns sync on with the passphrase (checked against the server's library when there is one).
    func setupSync(passphrase: String) async throws {
        guard let core else { throw CoreClient.Failure.stopped }
        guard let creds = credentials?() else { throw CoreClient.Failure.core(L.t("Önce oturum aç.")) }
        let (gateway, token) = creds
        let remote = try await gateway.library(token: token)
        var params: [String: Any] = ["passphrase": passphrase]
        if let envelope = remote.envelope { params["remote"] = envelope }
        _ = try await core.call("sync.setup", params)
        await refreshSyncStatus()
        await syncLibrary()
        if let error = librarySyncError { throw CoreClient.Failure.core(error) }
    }

    func forgetSync() async {
        guard let core else { return }
        _ = try? await core.call("sync.forget")
        await refreshSyncStatus()
    }

    /// One sync round: merge the server's library here, upload the result;
    /// when another computer uploaded in between, merge again.
    func syncLibrary() async {
        guard !syncing, let core, let creds = credentials?() else { return }
        let (gateway, token) = creds
        await refreshSyncStatus()
        guard syncConfigured else { return }
        syncing = true
        defer { syncing = false }
        do {
            var state = try await gateway.library(token: token)
            var changed = false
            for _ in 0..<4 {
                var params: [String: Any] = [:]
                if let envelope = state.envelope { params["remote"] = envelope }
                let merge = try await core.call("sync.merge", params) as? [String: Any] ?? [:]
                changed = changed || (merge["changedHere"] as? Bool ?? false)
                guard let upload = merge["envelope"] as? String else { break }
                let put = try await gateway.putLibrary(token: token, baseRevision: state.revision, envelope: upload)
                if put.accepted {
                    _ = try await core.call("sync.committed")
                    break
                }
                state = put.state
            }
            lastLibrarySync = Date()
            librarySyncError = nil
            if changed { await reload() }
        } catch {
            librarySyncError = error.localizedDescription
        }
    }

    /// Personal library (when set up) and the team library.
    func syncAll() async {
        await syncLibrary()
        await syncTeam()
    }

    // MARK: A22 team

    @Published private(set) var teamName: String?
    @Published private(set) var teamRole: String?
    @Published private(set) var teamMembers: [TeamMember] = []
    @Published private(set) var teamWaiting = false
    @Published var teamError: String?
    private var teamSyncing = false

    func setTeam(kind: String, id: String, team: Bool) async {
        guard let core else { return }
        do {
            hosts = try await core.call("library.setTeam", ["kind": kind, "id": id, "team": team], as: [CoreHost].self)
            onChange?()
            scheduleLibrarySync()
        } catch {
            notice = error.localizedDescription
        }
    }

    /// One team round: publish this app's public key, get (or make) the team
    /// key, give it to team apps without it, merge the shared library.
    func syncTeam() async {
        guard !teamSyncing, let core, let creds = credentials?() else { return }
        let (gateway, token) = creds
        teamSyncing = true
        defer { teamSyncing = false }
        do {
            var me = try await core.call("team.status") as? [String: Any] ?? [:]
            let myPub = me["publicKey"] as? String ?? ""
            var hasKey = me["hasKey"] as? Bool ?? false
            var team = try await gateway.team(token: token)
            if !team.members.contains(where: { $0.publicKey == myPub }) {
                try await gateway.putTeamKey(token: token, publicKey: myPub)
                team = try await gateway.team(token: token)
            }
            teamName = team.organizationName
            teamRole = team.role
            teamMembers = team.members
            let mine = team.members.first { $0.publicKey == myPub }
            if let sealed = team.myWrappedKey {
                me = try await core.call("team.accept", ["sealed": sealed]) as? [String: Any] ?? [:]
                hasKey = me["hasKey"] as? Bool ?? true
            } else if hasKey, let mine, team.canEdit, team.members.contains(where: { $0.hasKey }) {
                let again = try await core.call("team.share", ["publicKey": myPub]) as? [String: Any]
                if let s = again?["sealed"] as? String { try await gateway.putWrappedKey(token: token, centerId: mine.centerId, wrappedKey: s) }
            } else if !team.members.contains(where: { $0.hasKey }), team.canEdit, let mine {
                let created = try await core.call("team.create") as? [String: Any]
                if let s = created?["sealed"] as? String { try await gateway.putWrappedKey(token: token, centerId: mine.centerId, wrappedKey: s) }
                hasKey = true
            } else if !hasKey {
                teamWaiting = true
                return
            }
            teamWaiting = false
            if team.canEdit {
                for m in team.members where !m.hasKey && m.publicKey != myPub {
                    let shared = try await core.call("team.share", ["publicKey": m.publicKey]) as? [String: Any]
                    if let s = shared?["sealed"] as? String { try await gateway.putWrappedKey(token: token, centerId: m.centerId, wrappedKey: s) }
                }
            }
            var state = LibraryState(revision: team.revision, envelope: team.envelope)
            var changed = false
            for _ in 0..<4 {
                var params: [String: Any] = [:]
                if let envelope = state.envelope { params["remote"] = envelope }
                let merge = try await core.call("team.merge", params) as? [String: Any] ?? [:]
                changed = changed || (merge["changedHere"] as? Bool ?? false)
                guard let upload = merge["envelope"] as? String, team.canEdit else { break }
                let put = try await gateway.putTeamLibrary(token: token, baseRevision: state.revision, envelope: upload)
                if put.accepted {
                    _ = try await core.call("team.committed")
                    break
                }
                state = put.state
            }
            teamError = nil
            if changed { await reload() }
        } catch let error as GatewayError where error.code == "not_a_member" {
            _ = try? await core.call("team.leave")
            teamName = nil; teamRole = nil; teamMembers = []
            await reload()
        } catch {
            teamError = error.localizedDescription
        }
    }

    // MARK: A27 shared terminals

    /// Terminals of this app shared with the team, by session id.
    @Published private(set) var hosting: [String: ShareConnection] = [:]
    /// Teammates' terminals watched here, by (local) session id.
    @Published private(set) var watching: [String: ShareConnection] = [:]

    func startSharing(_ session: TerminalSession, allowInput: Bool) async {
        guard let core, let creds = credentials?() else { notice = L.t("Önce oturum aç."); return }
        let (gateway, token) = creds
        do {
            let status = try await core.call("team.status") as? [String: Any]
            guard status?["hasKey"] as? Bool == true else {
                notice = L.t("Paylaşmak için ekip anahtarı gerekli: Ayarlar → Ekip'te eşitlemenin tamamlanmasını bekle.")
                return
            }
            let id = try await gateway.createShare(token: token, title: session.host.label)
            guard let url = gateway.shareSocketURL(id: id, role: "host") else { return }
            let share = ShareConnection(core: core, url: url, token: token, id: id, host: true)
            share.allowInput = allowInput
            share.onInput = { [weak self, weak session] keys in
                guard let self, let session, !session.closed, let core = self.core else { return }
                Task { try? await core.call("terminal.write", ["sessionId": session.id, "data": keys]) }
            }
            hosting[session.id] = share
            notice = L.t("Terminal ekiple paylaşılıyor. Ekiptekiler Sunucular → \"Ortak terminaller\"den katılabilir.")
        } catch {
            notice = L.f("Paylaşılamadı: {0}", error.localizedDescription)
        }
    }

    func stopSharing(_ session: TerminalSession) {
        guard let share = hosting.removeValue(forKey: session.id) else { return }
        share.close()
        if let creds = credentials?() { Task { await creds.0.endShare(token: creds.1, id: share.id) } }
    }

    func shares() async -> [ShareInfo] {
        guard let creds = credentials?() else { return [] }
        return (try? await creds.0.shares(token: creds.1)) ?? []
    }

    func join(_ info: ShareInfo) {
        guard let core, let creds = credentials?(), let url = creds.0.shareSocketURL(id: info.id, role: "guest") else { return }
        let json: [String: Any] = ["id": "share:" + info.id, "label": "\(info.title) · \(info.hostEmail)", "target": info.hostEmail,
                                   "authKind": "key", "savedSecret": false]
        guard let data = try? JSONSerialization.data(withJSONObject: json),
              let host = try? JSONDecoder().decode(CoreHost.self, from: data) else { return }
        let sid = "share:" + info.id + ":" + UUID().uuidString
        let session = TerminalSession(id: sid, host: host)
        let share = ShareConnection(core: core, url: url, token: creds.1, id: info.id, host: false)
        share.onOutput = { [weak session] b64 in
            if let bytes = Data(base64Encoded: b64) { session?.receive([UInt8](bytes)) }
        }
        share.onEnded = { [weak session] reason in
            session?.closed = true
            session?.receive(Array("\r\n\u{1b}[90m[\(reason)]\u{1b}[0m\r\n".utf8))
        }
        watching[sid] = share
        sessions.append(session)
        selection = sid
    }
}


/// A core reply with no content worth reading.
struct EmptyReply: Decodable {
    init(from decoder: Decoder) throws {}
}
