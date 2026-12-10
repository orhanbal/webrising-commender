import Foundation

/// İzleme: the live health of every device in the account (GET /api/fleet/health),
/// remote agent updates (POST /api/devices/{id}/update), the monitoring
/// alerts and the local monitoring history (a CSV file per device and day next
/// to the AI operation log). Same contract as the Windows app. Foundation only:
/// this file is also compiled into the iPhone app.

/// The dashboard numbers of one device; nil where the agent did not report it.
public struct FleetHealth: Decodable, Equatable, Sendable {
    public var cpuPercent: Double?
    public var memoryPercent: Double?
    public var memoryTotalBytes: Double?
    public var diskPercent: Double?
    public var diskMount: String?
    public var diskTotalBytes: Double?
    public var diskAvailableBytes: Double?
    /// Totals since boot; the rate is the change between two polls.
    public var networkReceivedBytes: Double?
    public var networkTransmittedBytes: Double?
    public var load1: Double?
    public var uptimeSeconds: Double?
    public var processCount: Double?
    /// When the agent measured it (ISO 8601), as the server sent it.
    public var observedAt: String?

    public init(cpuPercent: Double? = nil, memoryPercent: Double? = nil, memoryTotalBytes: Double? = nil,
                diskPercent: Double? = nil, diskMount: String? = nil, diskTotalBytes: Double? = nil,
                diskAvailableBytes: Double? = nil, networkReceivedBytes: Double? = nil,
                networkTransmittedBytes: Double? = nil, load1: Double? = nil, uptimeSeconds: Double? = nil,
                processCount: Double? = nil, observedAt: String? = nil) {
        self.cpuPercent = cpuPercent; self.memoryPercent = memoryPercent; self.memoryTotalBytes = memoryTotalBytes
        self.diskPercent = diskPercent; self.diskMount = diskMount; self.diskTotalBytes = diskTotalBytes
        self.diskAvailableBytes = diskAvailableBytes; self.networkReceivedBytes = networkReceivedBytes
        self.networkTransmittedBytes = networkTransmittedBytes; self.load1 = load1; self.uptimeSeconds = uptimeSeconds
        self.processCount = processCount; self.observedAt = observedAt
    }
}

/// One device on the İzleme page.
public struct FleetItem: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let platform: String?
    public let agentVersion: String?
    public let online: Bool
    public let health: FleetHealth?
    /// "timeout", "offline" or a short reason the device did not answer; nil when it did.
    public let error: String?
    /// The progress of a remote update (UpdateProgress.swift); nil when there is nothing to show.
    public let update: DeviceUpdateProgress?

    enum CodingKeys: String, CodingKey { case id, name, platform, agentVersion, online, health, error, update }

    public init(id: String, name: String, platform: String? = nil, agentVersion: String? = nil, online: Bool,
                health: FleetHealth? = nil, error: String? = nil, update: DeviceUpdateProgress? = nil) {
        self.id = id; self.name = name; self.platform = platform; self.agentVersion = agentVersion
        self.online = online; self.health = health; self.error = error; self.update = update
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        platform = try c.decodeIfPresent(String.self, forKey: .platform)
        agentVersion = try c.decodeIfPresent(String.self, forKey: .agentVersion)
        online = try c.decodeIfPresent(Bool.self, forKey: .online) ?? false
        health = try? c.decodeIfPresent(FleetHealth.self, forKey: .health)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        update = try? c.decodeIfPresent(DeviceUpdateProgress.self, forKey: .update)
    }

    /// What the card says instead of the numbers when the device did not answer.
    public var errorText: String? {
        guard let error, !error.isEmpty else { return nil }
        switch error {
        case "timeout": return L.t("Yanıt vermedi")
        case "offline": return L.t("Çevrimdışı")
        default: return error
        }
    }
}

/// What the server answered to "Güncelle".
public struct FleetUpdateResult: Equatable, Sendable {
    /// "requested" (the desktop app on that computer updates itself) or "started" (the Linux installer runs).
    public let status: String
    public let via: String?
    public init(status: String, via: String?) { self.status = status; self.via = via }
}

extension GatewayClient {
    /// The live health of every (not revoked) device; the server caches it for a few seconds.
    public func fleetHealth(token: String) async throws -> [FleetItem] {
        let json = try await sendJSON("GET", "/api/fleet/health", token: token, body: nil) as? [String: Any]
        guard let json else { throw GatewayError(.network, 0, "bad_response", L.t("Sunucudan beklenmeyen yanıt.")) }
        return try decode([FleetItem].self, json["items"] ?? [Any]())
    }

    /// Asks the server to update one device's agent (admin or owner). Throws the
    /// server's refusal as a GatewayError: 409 needs_root / device_offline, 403, 422.
    public func requestAgentUpdate(token: String, deviceId: String) async throws -> FleetUpdateResult {
        guard let uuid = UUID(uuidString: deviceId) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        let path = "/api/devices/\(uuid.uuidString.lowercased())/update"
        let json = try await sendJSON("POST", path, token: token, body: [:]) as? [String: Any]
        return FleetUpdateResult(status: (json?["status"] as? String) ?? "requested", via: json?["via"] as? String)
    }
}

/// How full a value is: the colour of its bar.
public enum FleetLevel: Equatable, Sendable {
    case normal, warning, danger
}

public enum FleetMath {
    /// ≥ 90 % danger, ≥ 75 % warning, else normal (also when unknown).
    public static func level(_ percent: Double?) -> FleetLevel {
        guard let p = percent, p.isFinite else { return .normal }
        return p >= 90 ? .danger : p >= 75 ? .warning : .normal
    }

    /// Bytes per second between two counter readings `seconds` apart; nil
    /// without both readings, without time between them or when the counter
    /// went back (the computer restarted).
    public static func rate(previous: Double?, current: Double?, seconds: TimeInterval) -> Double? {
        guard let previous, let current, previous.isFinite, current.isFinite, seconds > 0, current >= previous else { return nil }
        return (current - previous) / seconds
    }

    /// "C:\ · 120 GB boş"; the mount alone when the free space is unknown.
    public static func diskText(_ health: FleetHealth) -> String? {
        let mount = (health.diskMount ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var free: String?
        if let bytes = health.diskAvailableBytes, bytes.isFinite, bytes >= 0 {
            free = Sizes.bytes(UInt64(min(bytes, 1.8e19)))
        }
        if let free {
            return mount.isEmpty ? L.f("{0} boş", free) : L.f("{0} · {1} boş", mount, free)
        }
        return mount.isEmpty ? nil : mount
    }

    /// "3 gün 4 sa" from seconds; nil when unknown.
    public static func uptimeText(_ seconds: Double?) -> String? {
        guard let seconds, seconds.isFinite, seconds >= 0 else { return nil }
        return Sizes.duration(UInt64(min(seconds, 1e15)))
    }

    /// "↓ 1,2 MB/sn  ↑ 80 KB/sn"; nil until a second poll gives rates.
    public static func networkText(rx: Double?, tx: Double?) -> String? {
        guard rx != nil || tx != nil else { return nil }
        return L.f("↓ {0}  ↑ {1}", rx.map { Sizes.rate($0) } ?? "–", tx.map { Sizes.rate($0) } ?? "–")
    }
}

/// Network rates per device from the totals of successive polls. A reply the
/// server served from its short cache again (same observedAt) keeps the last rates.
public struct FleetRateTracker: Sendable {
    struct Sample: Sendable {
        var rx: Double?
        var tx: Double?
        var at: Date
        var stamp: String?
        var rxRate: Double?
        var txRate: Double?
    }

    private var samples: [String: Sample] = [:]

    public init() {}

    /// The rates of one device against its previous sample: (nil, nil) on the
    /// first one and after a gap (no health: offline or no answer).
    public mutating func update(id: String, health: FleetHealth?, at polled: Date) -> (rx: Double?, tx: Double?) {
        guard let health else {
            samples[id] = nil
            return (nil, nil)
        }
        let stamp = health.observedAt.flatMap { $0.isEmpty ? nil : $0 }
        let time = stamp.flatMap { GatewayDates.parse($0) } ?? polled
        if let previous = samples[id] {
            if let stamp, stamp == previous.stamp { return (previous.rxRate, previous.txRate) }
            let seconds = time.timeIntervalSince(previous.at)
            let rx = FleetMath.rate(previous: previous.rx, current: health.networkReceivedBytes, seconds: seconds)
            let tx = FleetMath.rate(previous: previous.tx, current: health.networkTransmittedBytes, seconds: seconds)
            samples[id] = Sample(rx: health.networkReceivedBytes, tx: health.networkTransmittedBytes, at: time, stamp: stamp,
                                 rxRate: rx, txRate: tx)
            return (rx, tx)
        }
        samples[id] = Sample(rx: health.networkReceivedBytes, tx: health.networkTransmittedBytes, at: time, stamp: stamp,
                             rxRate: nil, txRate: nil)
        return (nil, nil)
    }

    /// Forgets the devices that are no longer listed.
    public mutating func keep(only ids: Set<String>) {
        samples = samples.filter { ids.contains($0.key) }
    }
}

/// One monitoring alert (desktop apps): a value stayed high or a device went offline.
public struct FleetAlert: Equatable, Sendable {
    public enum Kind: String, CaseIterable, Sendable { case cpu, memory, disk, offline }

    public let deviceId: String
    public let deviceName: String
    public let kind: Kind
    public let value: Double?

    public init(deviceId: String, deviceName: String, kind: Kind, value: Double?) {
        self.deviceId = deviceId; self.deviceName = deviceName; self.kind = kind; self.value = value
    }

    /// "venture: disk %93 dolu".
    public var text: String {
        let percent = value.map { Percent.text($0) } ?? ""
        switch kind {
        case .cpu: return L.f("{0}: işlemci {1}", deviceName, percent)
        case .memory: return L.f("{0}: bellek {1} dolu", deviceName, percent)
        case .disk: return L.f("{0}: disk {1} dolu", deviceName, percent)
        case .offline: return L.f("{0}: çevrimdışı oldu", deviceName)
        }
    }
}

/// The alert rules: CPU, memory or disk at or above 90 % for 3 polls in a row
/// alerts once; it can alert again only after the value dropped below 85 %.
/// A device that was online and goes offline alerts once, until it is back.
public struct FleetAlertTracker: Sendable {
    public static let threshold = 90.0
    public static let clearBelow = 85.0
    public static let polls = 3

    struct DeviceState: Sendable {
        var streak: [FleetAlert.Kind: Int] = [:]
        var fired: Set<FleetAlert.Kind> = []
        var online = false
    }

    private var devices: [String: DeviceState] = [:]

    public init() {}

    /// The alerts this poll raises (at most one per device and kind until it clears).
    public mutating func evaluate(_ items: [FleetItem]) -> [FleetAlert] {
        var alerts: [FleetAlert] = []
        var next: [String: DeviceState] = [:]
        for item in items {
            let known = devices[item.id]
            var state = known ?? DeviceState()
            if item.online {
                state.fired.remove(.offline)
            } else if known?.online == true, state.fired.insert(.offline).inserted {
                alerts.append(FleetAlert(deviceId: item.id, deviceName: item.name, kind: .offline, value: nil))
            }
            state.online = item.online
            let values: [(FleetAlert.Kind, Double?)] = [
                (.cpu, item.health?.cpuPercent), (.memory, item.health?.memoryPercent), (.disk, item.health?.diskPercent),
            ]
            for (kind, value) in values {
                // No reading (offline, no answer) breaks the streak but does not clear a raised alert.
                guard item.online, let value, value.isFinite else { state.streak[kind] = 0; continue }
                if value >= Self.threshold {
                    let count = (state.streak[kind] ?? 0) + 1
                    state.streak[kind] = count
                    if count >= Self.polls, state.fired.insert(kind).inserted {
                        alerts.append(FleetAlert(deviceId: item.id, deviceName: item.name, kind: kind, value: value))
                    }
                } else {
                    state.streak[kind] = 0
                    if value < Self.clearBelow { state.fired.remove(kind) }
                }
            }
            next[item.id] = state
        }
        devices = next
        return alerts
    }
}

/// "Güncelle": the badge, the button, the texts and the devices "Tümünü güncelle" covers.
public enum FleetUpdate {
    /// The one-time command for a Linux agent installed without root (shown with a copy button).
    public static let rootCommand = "curl -fsSL https://wecommander.app/install.sh | sudo bash"

    public enum State: Equatable, Sendable {
        /// Up to date or unknown: no badge.
        case upToDate
        /// "Güncelleme var" with the "Güncelle" button.
        case available
        /// "Güncelleme bekleniyor…": a request less than an hour old.
        case pending
    }

    public static func state(_ device: Device) -> State {
        if device.update?.isRunning == true { return .pending }
        if let requested = device.updateRequestedAt, !requested.isEmpty { return .pending }
        return device.updateAvailable == true ? .available : .upToDate
    }

    /// The one update button on a device card or row.
    public enum Action: Equatable, Sendable {
        /// Nothing: the update is running (its bar is shown) or the server does not know.
        case hidden
        /// "Güncelleme var": clicking it asks to update (what "Güncelle" did).
        case update
        /// "Güncel": muted, not clickable.
        case upToDate
        /// "Güncelleme bekleniyor…": requested, no progress reported yet.
        case waiting
    }

    /// Which button a device shows. `progress` is the freshest report of its
    /// update (İzleme and the device list are read separately). Always the
    /// server's `update_available`: the app never compares builds itself.
    public static func action(_ device: Device, progress: DeviceUpdateProgress?) -> Action {
        if progress?.isRunning == true || device.update?.isRunning == true { return .hidden }
        if progress == nil && device.update == nil, let requested = device.updateRequestedAt, !requested.isEmpty {
            return .waiting
        }
        switch device.updateAvailable {
        case true?: return .update
        case false?: return .upToDate
        case nil: return .hidden
        }
    }

    /// The button is shown to admins and owners; while the role is not known yet
    /// it is shown too (the server answers 403 otherwise).
    public static func canUpdate(role: String?) -> Bool {
        guard let role else { return true }
        return role == "admin" || role == "owner"
    }

    /// "Tümünü güncelle" appears when two or more devices have an update.
    public static func showsUpdateAll(_ devices: [Device]) -> Bool {
        devices.filter { state($0) == .available }.count >= 2
    }

    /// What "Tümünü güncelle" posts for: online devices with an update, no
    /// request pending and none of this app's own requests still running.
    public static func updateAllTargets(_ devices: [Device], inFlight: Set<String>) -> [Device] {
        var seen = Set<String>()
        return devices.filter { d in
            d.online && state(d) == .available && !inFlight.contains(d.id) && seen.insert(d.id).inserted
        }
    }

    public static func confirmText(_ name: String) -> String {
        L.f("{0} güncellensin mi? Cihazdaki WECOMMANDER kısa bir süre yeniden başlayacak.", name)
    }

    public static func resultText(_ result: FleetUpdateResult, name: String) -> String {
        switch result.status {
        case "started": return L.f("{0}: güncelleme başladı. Ajan yaklaşık bir dakika içinde yeni sürümle yeniden bağlanır.", name)
        default: return L.f("{0}: güncelleme istendi. O bilgisayardaki WECOMMANDER açıksa kendini güncelleyecek.", name)
        }
    }

    /// The Linux agent has no root permission: the machine owner runs `rootCommand` once.
    public static func needsRoot(_ error: Error) -> Bool {
        (error as? GatewayError).map { $0.status == 409 && $0.code == "needs_root" } ?? false
    }

    /// Never empty: the message, else the code, else the HTTP status.
    static func detail(_ e: GatewayError) -> String {
        let message = e.message.trimmingCharacters(in: .whitespacesAndNewlines)
        if !message.isEmpty { return message }
        if !e.code.isEmpty { return e.status > 0 ? "\(e.code) (HTTP \(e.status))" : e.code }
        return e.status > 0 ? "HTTP \(e.status)" : L.t("Güncelleme başarısız")
    }

    public static func errorText(_ error: Error, name: String) -> String {
        guard let e = error as? GatewayError else { return name + ": " + error.localizedDescription }
        switch (e.status, e.code) {
        case (409, "needs_root"): return L.t("Bu sunucuda güncelleme için bir kez sudo izni gerekiyor")
        case (409, "device_offline"): return L.f("{0} çevrimdışı; güncelleme başlatılamadı.", name)
        case (409, "update_running"): return name + ": " + L.t("Güncelleme zaten sürüyor")
        case (403, _): return L.t("Bunun için yönetici veya sahip rolü gerekir")
        case (422, let code) where !code.isEmpty: return L.f("{0}: güncelleme başlatılamadı ({1}).", name, code)
        default: return name + ": " + detail(e)
        }
    }
}

/// A remote "Güncelle" for the computer this desktop app runs on: the app finds
/// its own device (the embedded agent's deviceId) in /api/devices and, once per
/// request, installs its own update without asking.
public enum RemoteUpdate {
    /// The deviceId of an agent.json; nothing else of the file is read or kept.
    public static func deviceId(agentConfig data: Data) -> String? {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = object["deviceId"] as? String else { return nil }
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    /// The pending request (its update_requested_at) for this computer's own device, if any.
    public static func pendingRequest(ownDeviceId: String?, devices: [Device]) -> String? {
        guard let own = ownDeviceId?.lowercased(), !own.isEmpty,
              let device = devices.first(where: { $0.id.lowercased() == own }),
              let requested = device.updateRequestedAt, !requested.isEmpty else { return nil }
        return requested
    }

    /// The app reports its own update's progress (POST …/update-progress) only
    /// while a remote request for this computer exists: a pending request, or a
    /// running update the server shows for its device.
    public static func reportsProgress(ownDeviceId: String?, devices: [Device]) -> Bool {
        guard let own = ownDeviceId?.lowercased(), !own.isEmpty,
              let device = devices.first(where: { $0.id.lowercased() == own }) else { return false }
        if let requested = device.updateRequestedAt, !requested.isEmpty { return true }
        return device.update?.isRunning == true
    }

    /// Start the update for `request` now: a request not handled before, and a newer version to install.
    public static func shouldStart(request: String?, handled: String?, newerAvailable: Bool) -> Bool {
        guard let request, !request.isEmpty, request != handled else { return false }
        return newerAvailable
    }
}

/// The monitoring history (Settings → Kayıtlar): one CSV line a minute per
/// online device, in "<folder>/<device>/<YYYY-MM-DD> izleme.csv" (local day),
/// the same folder, device subfolders and retention as the AI operation log.
public enum FleetHistory {
    /// What every history file's name ends with, after its "YYYY-MM-DD".
    public static let fileSuffix = " izleme.csv"
    /// How often a line is written while recording is on.
    public static let interval: TimeInterval = 60
    public static let header = "time,cpu_percent,memory_percent,disk_percent,disk_mount,net_rx_bytes_per_s,net_tx_bytes_per_s,load1,uptime_seconds\n"

    public static func fileName(day: String) -> String { day + fileSuffix }

    /// The day of a history file named exactly "YYYY-MM-DD izleme.csv"; nil for any other file.
    public static func day(fileName: String) -> String? {
        guard fileName.hasSuffix(fileSuffix) else { return nil }
        let day = String(fileName.dropLast(fileSuffix.count))
        return AiOperationLog.isDay(day) ? day : nil
    }

    /// "<device folder>/<YYYY-MM-DD> izleme.csv" for a line written at `date`.
    public static func relativePath(deviceName: String, at date: Date, timeZone: TimeZone = .current) -> String {
        AiOperationLog.sanitize(deviceName) + "/" + fileName(day: AiOperationLog.dayString(date, timeZone: timeZone))
    }

    /// ISO 8601 in local time with its offset: "2026-12-10T14:05:00+03:00".
    public static func timestamp(_ date: Date, timeZone: TimeZone = .current) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        f.timeZone = timeZone
        return f.string(from: date)
    }

    /// A number with "." as the decimal separator whatever the language, at
    /// most two decimals, no trailing zeros; empty for nil.
    public static func number(_ value: Double?) -> String {
        guard let value, value.isFinite else { return "" }
        let rounded = (value * 100).rounded() / 100
        if rounded == rounded.rounded(), abs(rounded) < 1e15 { return String(Int64(rounded)) }
        var text = String(format: "%.2f", rounded)
        while text.hasSuffix("0") { text.removeLast() }
        if text.hasSuffix(".") { text.removeLast() }
        return text
    }

    /// A text cell, quoted when it holds a comma, a quote or a line break.
    public static func field(_ text: String?) -> String {
        guard let text, !text.isEmpty else { return "" }
        guard text.contains(where: { $0 == "," || $0 == "\"" || $0.isNewline }) else { return text }
        return "\"" + text.replacingOccurrences(of: "\"", with: "\"\"") + "\""
    }

    /// One line (with its "\n") in the header's column order.
    public static func line(at date: Date, health: FleetHealth, rxRate: Double?, txRate: Double?,
                            timeZone: TimeZone = .current) -> String {
        [
            timestamp(date, timeZone: timeZone),
            number(health.cpuPercent),
            number(health.memoryPercent),
            number(health.diskPercent),
            field(health.diskMount),
            number(rxRate),
            number(txRate),
            number(health.load1),
            number(health.uptimeSeconds),
        ].joined(separator: ",") + "\n"
    }

    /// One line to append and where.
    public struct Row: Equatable, Sendable {
        public let path: String
        public let line: String
        public init(path: String, line: String) { self.path = path; self.line = line }
    }

    /// The lines of one poll: online devices with health only (an offline device
    /// leaves a gap). Rates come from that device's previous recorded sample.
    public static func rows(_ items: [FleetItem], at date: Date, rates: inout FleetRateTracker,
                            timeZone: TimeZone = .current) -> [Row] {
        var rows: [Row] = []
        for item in items {
            guard item.online, let health = item.health else {
                _ = rates.update(id: item.id, health: nil, at: date)
                continue
            }
            let r = rates.update(id: item.id, health: health, at: date)
            rows.append(Row(path: relativePath(deviceName: item.name, at: date, timeZone: timeZone),
                            line: line(at: date, health: health, rxRate: r.rx, txRate: r.tx, timeZone: timeZone)))
        }
        rates.keep(only: Set(items.map(\.id)))
        return rows
    }

    /// Appends the rows under `folder`, which must already exist (it is never
    /// made again: an unplugged disk just pauses recording); device subfolders
    /// are made when needed and a new file starts with the header. Nil when all were written.
    public static func write(_ rows: [Row], to folder: URL, fileManager: FileManager = .default) -> AiOperationLog.WriteError? {
        var isDir: ObjCBool = false
        guard fileManager.fileExists(atPath: folder.path, isDirectory: &isDir), isDir.boolValue else {
            return .folderMissing(folder.path)
        }
        for row in rows {
            let parts = row.path.split(separator: "/", maxSplits: 1).map(String.init)
            guard parts.count == 2 else { continue }
            let sub = folder.appendingPathComponent(parts[0], isDirectory: true)
            let file = sub.appendingPathComponent(parts[1], isDirectory: false)
            do {
                try fileManager.createDirectory(at: sub, withIntermediateDirectories: true)
                let fresh = !fileManager.fileExists(atPath: file.path)
                try AiOperationLog.append(Data(((fresh ? header : "") + row.line).utf8), to: file, fileManager: fileManager)
            } catch {
                return .failed(error.localizedDescription)
            }
        }
        return nil
    }
}
