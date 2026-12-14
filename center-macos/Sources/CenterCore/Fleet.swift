import Foundation

/// İzleme: the live health of every device in the account (GET /api/fleet/health),
/// remote agent updates (POST /api/devices/{id}/update), the monitoring
/// alerts and the local monitoring history (a CSV file per device and day next
/// to the AI operation log). Same contract as the Windows app. Foundation only:
/// this file is also compiled into the iPhone app.

/// One graphics card of a device (`gpus` in the health): nil where the agent could not read it.
public struct FleetGpu: Decodable, Equatable, Sendable {
    public var index: Int
    public var name: String
    /// nvidia, amd, intel, apple or other.
    public var vendor: String
    /// 0…100.
    public var utilization: Double?
    public var memoryUsedMb: Double?
    public var memoryTotalMb: Double?
    public var temperatureC: Double?
    public var powerW: Double?

    public init(index: Int = 0, name: String = "", vendor: String = "other", utilization: Double? = nil,
                memoryUsedMb: Double? = nil, memoryTotalMb: Double? = nil, temperatureC: Double? = nil, powerW: Double? = nil) {
        self.index = index; self.name = name; self.vendor = vendor; self.utilization = utilization
        self.memoryUsedMb = memoryUsedMb; self.memoryTotalMb = memoryTotalMb; self.temperatureC = temperatureC; self.powerW = powerW
    }

    enum CodingKeys: String, CodingKey {
        case index, name, vendor, utilization, memoryUsedMb, memoryTotalMb, temperatureC, powerW
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func number(_ key: CodingKeys) -> Double? {
            guard let value = try? c.decodeIfPresent(Double.self, forKey: key), value.isFinite else { return nil }
            return value
        }
        index = number(.index).map { Int(max(min($0, 1_000), 0)) } ?? 0
        let rawName: String? = try? c.decodeIfPresent(String.self, forKey: .name)
        name = rawName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let vendorText: String? = try? c.decodeIfPresent(String.self, forKey: .vendor)
        let rawVendor = vendorText?.lowercased() ?? ""
        vendor = ["nvidia", "amd", "intel", "apple"].contains(rawVendor) ? rawVendor : "other"
        utilization = number(.utilization).map { min(max($0, 0), 100) }
        memoryUsedMb = number(.memoryUsedMb).flatMap { $0 >= 0 ? $0 : nil }
        memoryTotalMb = number(.memoryTotalMb).flatMap { $0 > 0 ? $0 : nil }
        temperatureC = number(.temperatureC)
        powerW = number(.powerW).flatMap { $0 >= 0 ? $0 : nil }
    }
}

/// Reads a JSON array element by element so one odd entry is skipped instead of failing the list.
private struct FleetLenient<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// The dashboard numbers of one device; nil where the agent did not report it.
/// Every field is optional: an older gateway leaves the newer ones out and a
/// value of the wrong type is read as unknown, never as 0.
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
    /// Load averages over 5 and 15 minutes (nil on Windows).
    public var load5: Double?
    public var load15: Double?
    public var cpuCount: Double?
    /// nil when the computer has no swap.
    public var swapPercent: Double?
    public var swapTotalBytes: Double?
    /// Receive + transmit errors since the interfaces came up; nil when unknown.
    public var networkErrors: Double?
    /// Up to 4 addresses of the real interfaces; empty when unknown.
    public var addresses: [String]
    public var hostname: String?
    /// The operating system and its version, e.g. "Ubuntu 24.04 LTS" or "Windows 11 Pro"; nil when unknown.
    public var osVersion: String?
    /// The graphics cards (at most 16); empty when unknown or the agent is older.
    public var gpus: [FleetGpu]
    /// The hottest CPU sensor (`temperatures.cpuC`), °C; nil when unknown.
    public var cpuTemperatureC: Double?

    public init(cpuPercent: Double? = nil, memoryPercent: Double? = nil, memoryTotalBytes: Double? = nil,
                diskPercent: Double? = nil, diskMount: String? = nil, diskTotalBytes: Double? = nil,
                diskAvailableBytes: Double? = nil, networkReceivedBytes: Double? = nil,
                networkTransmittedBytes: Double? = nil, load1: Double? = nil, uptimeSeconds: Double? = nil,
                processCount: Double? = nil, observedAt: String? = nil, load5: Double? = nil, load15: Double? = nil,
                cpuCount: Double? = nil, swapPercent: Double? = nil, swapTotalBytes: Double? = nil,
                networkErrors: Double? = nil, addresses: [String] = [], hostname: String? = nil,
                osVersion: String? = nil, gpus: [FleetGpu] = [], cpuTemperatureC: Double? = nil) {
        self.cpuPercent = cpuPercent; self.memoryPercent = memoryPercent; self.memoryTotalBytes = memoryTotalBytes
        self.diskPercent = diskPercent; self.diskMount = diskMount; self.diskTotalBytes = diskTotalBytes
        self.diskAvailableBytes = diskAvailableBytes; self.networkReceivedBytes = networkReceivedBytes
        self.networkTransmittedBytes = networkTransmittedBytes; self.load1 = load1; self.uptimeSeconds = uptimeSeconds
        self.processCount = processCount; self.observedAt = observedAt
        self.load5 = load5; self.load15 = load15; self.cpuCount = cpuCount
        self.swapPercent = swapPercent; self.swapTotalBytes = swapTotalBytes; self.networkErrors = networkErrors
        self.addresses = addresses; self.hostname = hostname; self.osVersion = osVersion
        self.gpus = Array(gpus.prefix(FleetTemperature.maxGpus)); self.cpuTemperatureC = cpuTemperatureC
    }

    enum CodingKeys: String, CodingKey {
        case cpuPercent, memoryPercent, memoryTotalBytes, diskPercent, diskMount, diskTotalBytes, diskAvailableBytes
        case networkReceivedBytes, networkTransmittedBytes, load1, uptimeSeconds, processCount, observedAt
        case load5, load15, cpuCount, swapPercent, swapTotalBytes, networkErrors, addresses, hostname, osVersion
        case gpus, temperatures
    }

    enum TemperatureKeys: String, CodingKey { case cpuC }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func number(_ key: CodingKeys) -> Double? {
            guard let value = try? c.decodeIfPresent(Double.self, forKey: key), value.isFinite else { return nil }
            return value
        }
        func text(_ key: CodingKeys) -> String? {
            guard let value = try? c.decodeIfPresent(String.self, forKey: key) else { return nil }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        cpuPercent = number(.cpuPercent)
        memoryPercent = number(.memoryPercent)
        memoryTotalBytes = number(.memoryTotalBytes)
        diskPercent = number(.diskPercent)
        diskMount = try? c.decodeIfPresent(String.self, forKey: .diskMount)
        diskTotalBytes = number(.diskTotalBytes)
        diskAvailableBytes = number(.diskAvailableBytes)
        networkReceivedBytes = number(.networkReceivedBytes)
        networkTransmittedBytes = number(.networkTransmittedBytes)
        load1 = number(.load1)
        uptimeSeconds = number(.uptimeSeconds)
        processCount = number(.processCount)
        observedAt = try? c.decodeIfPresent(String.self, forKey: .observedAt)
        load5 = number(.load5)
        load15 = number(.load15)
        cpuCount = number(.cpuCount)
        swapPercent = number(.swapPercent)
        swapTotalBytes = number(.swapTotalBytes)
        networkErrors = number(.networkErrors)
        if let raw = try? c.decodeIfPresent([String?].self, forKey: .addresses) {
            addresses = raw.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        } else {
            addresses = []
        }
        hostname = text(.hostname)
        osVersion = text(.osVersion)
        let cards: [FleetLenient<FleetGpu>]? = try? c.decodeIfPresent([FleetLenient<FleetGpu>].self, forKey: .gpus)
        gpus = Array((cards ?? []).compactMap(\.value).prefix(FleetTemperature.maxGpus))
        if let t = try? c.nestedContainer(keyedBy: TemperatureKeys.self, forKey: .temperatures),
           let cpu = try? t.decodeIfPresent(Double.self, forKey: .cpuC), cpu.isFinite {
            cpuTemperatureC = cpu
        } else {
            cpuTemperatureC = nil
        }
    }
}

/// How a device answered İzleme's last read.
public enum FleetStatus: String, Equatable, Sendable {
    /// Connected and answered just now.
    case online
    /// Connected, but the health snapshot failed or timed out (`error` says why).
    case unresponsive
    /// Not connected.
    case offline
}

/// What an İzleme card stands for.
public enum FleetItemKind: String, Equatable, Sendable {
    /// A device with the WECOMMANDER agent.
    case agent
    /// A saved SSH server the person shared through their own computer (`via`).
    case ssh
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
    /// The server's status; derived from `online` and `health` when an older gateway leaves it out.
    public let status: FleetStatus
    /// The last WebSocket ping round trip to the gateway, in milliseconds.
    public let rttMs: Double?
    /// When the device was last connected (ISO 8601), as the server sent it.
    public let lastSeenAt: String?
    /// An agent device or an SSH server; an older gateway leaves it out (an agent).
    public let kind: FleetItemKind
    /// SSH servers: the name of the computer whose WECOMMANDER app reaches it.
    public let via: String?
    /// The agent refuses a reused PID when ending a process. False when not said
    /// (older gateway or agent) and for SSH servers: "Sonlandır" stays off.
    public let canEndProcesses: Bool
    /// Yeniden başlat / Kapat may be offered: an agent that can do it, or an SSH
    /// server not shared read-only. False when not said (older gateway).
    public let canPower: Bool
    /// The restart or shutdown the gateway follows for this card (MachinePower.swift); nil: none to show.
    public let powerOperation: PowerOperation?
    /// The agent's operation journal (P6b): "ok" or "corrupt"; nil for an older agent or an SSH server.
    public let operationJournal: String?
    /// An old record of a machine that enrolled again: the newer record's id (DeviceIdentity.swift).
    public let supersededBy: String?
    /// An update request waits for this device, offline for more than 10 minutes.
    public let updateOffline: Bool
    /// Agents: "online", "booted" (on, no one signed in: DevicePresence.swift) or "offline"; `status` stays offline while booted.
    public let state: String
    /// The Windows helper's report while "booted" (nil otherwise).
    public let presence: PresenceInfo?

    enum CodingKeys: String, CodingKey {
        case id, name, platform, agentVersion, online, health, error, update, status, rttMs, lastSeenAt
        case kind, via, canEndProcesses, canPower, powerOperation, operationJournal, supersededBy, updateOffline
        case state, presence
    }

    public init(id: String, name: String, platform: String? = nil, agentVersion: String? = nil, online: Bool,
                health: FleetHealth? = nil, error: String? = nil, update: DeviceUpdateProgress? = nil,
                status: FleetStatus? = nil, rttMs: Double? = nil, lastSeenAt: String? = nil,
                kind: FleetItemKind = .agent, via: String? = nil, canEndProcesses: Bool = false,
                canPower: Bool = false, powerOperation: PowerOperation? = nil, operationJournal: String? = nil,
                supersededBy: String? = nil, updateOffline: Bool = false,
                state: String? = nil, presence: PresenceInfo? = nil) {
        self.id = id; self.name = name; self.platform = platform; self.agentVersion = agentVersion
        self.online = online; self.health = health; self.error = error; self.update = update
        self.status = status ?? Self.derivedStatus(online: online, health: health)
        self.rttMs = rttMs; self.lastSeenAt = lastSeenAt
        self.kind = kind; self.via = via
        self.canEndProcesses = kind == .ssh ? false : canEndProcesses
        self.canPower = canPower; self.powerOperation = powerOperation
        self.operationJournal = operationJournal
        self.supersededBy = supersededBy; self.updateOffline = updateOffline
        self.state = DevicePresence.state(online: online, raw: state)
        self.presence = presence
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        platform = try c.decodeIfPresent(String.self, forKey: .platform)
        agentVersion = try c.decodeIfPresent(String.self, forKey: .agentVersion)
        let isOnline = try c.decodeIfPresent(Bool.self, forKey: .online) ?? false
        let snapshot = try? c.decodeIfPresent(FleetHealth.self, forKey: .health)
        online = isOnline
        health = snapshot
        error = try c.decodeIfPresent(String.self, forKey: .error)
        update = try? c.decodeIfPresent(DeviceUpdateProgress.self, forKey: .update)
        let raw = try? c.decodeIfPresent(String.self, forKey: .status)
        status = raw.flatMap { FleetStatus(rawValue: $0) } ?? Self.derivedStatus(online: isOnline, health: snapshot)
        if let rtt = try? c.decodeIfPresent(Double.self, forKey: .rttMs), rtt.isFinite, rtt >= 0 {
            rttMs = rtt
        } else {
            rttMs = nil
        }
        let seen = try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)
        lastSeenAt = seen.flatMap { $0.isEmpty ? nil : $0 }
        let rawKind = try? c.decodeIfPresent(String.self, forKey: .kind)
        let itemKind = rawKind.flatMap { FleetItemKind(rawValue: $0) } ?? .agent
        kind = itemKind
        let rawVia = try? c.decodeIfPresent(String.self, forKey: .via)
        let trimmedVia = rawVia?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        via = trimmedVia.isEmpty ? nil : trimmedVia
        let canEnd = try? c.decodeIfPresent(Bool.self, forKey: .canEndProcesses)
        canEndProcesses = itemKind == .ssh ? false : (canEnd ?? false)
        canPower = (try? c.decodeIfPresent(Bool.self, forKey: .canPower)) ?? false
        powerOperation = try? c.decodeIfPresent(PowerOperation.self, forKey: .powerOperation)
        operationJournal = try? c.decodeIfPresent(String.self, forKey: .operationJournal)
        supersededBy = (try? c.decodeIfPresent(String.self, forKey: .supersededBy)).flatMap { $0.isEmpty ? nil : $0 }
        updateOffline = (try? c.decodeIfPresent(Bool.self, forKey: .updateOffline)) ?? false
        state = DevicePresence.state(online: isOnline, raw: try? c.decodeIfPresent(String.self, forKey: .state))
        presence = try? c.decodeIfPresent(PresenceInfo.self, forKey: .presence)
    }

    /// On, no one signed in (DevicePresence.swift); never an SSH server.
    public var isBooted: Bool { !isSSH && state == DevicePresence.booted }

    /// A saved SSH server (no agent: no Süreçler, no Güncelle, no version, ping or network speed).
    public var isSSH: Bool { kind == .ssh }

    /// "Orhan's MacBook üzerinden" for an SSH server; nil otherwise or when the computer is not named.
    public var viaText: String? {
        guard isSSH, let via else { return nil }
        return L.f("{0} üzerinden", via)
    }

    /// The health the network-speed tracker reads: none for SSH servers (no counters) or offline devices.
    public var rateHealth: FleetHealth? {
        guard online, !isSSH else { return nil }
        return health
    }

    /// What an older gateway without `status` means.
    public static func derivedStatus(online: Bool, health: FleetHealth?) -> FleetStatus {
        online ? (health != nil ? .online : .unresponsive) : .offline
    }

    /// What the card says instead of the numbers when the device did not answer.
    public var errorText: String? {
        guard let error, !error.isEmpty else { return nil }
        // An SSH server's codes ("ssh_failed"…) are not for people: the card says "Yanıt vermiyor".
        if isSSH { return error == "connector_offline" ? L.t("Bilgisayar çevrimdışı") : nil }
        switch error {
        case "timeout": return L.t("Yanıt vermedi")
        case "offline": return L.t("Çevrimdışı")
        default: return error
        }
    }

    /// The text next to the status dot: "Çevrimiçi", "Yanıt vermiyor",
    /// "Son görülme: 5 dk önce" or "Çevrimdışı" when it was never seen;
    /// "Açık, oturum açılmadı · …" while booted (DevicePresence.swift).
    public func statusText(now: Date) -> String {
        switch status {
        case .online: return L.t("Çevrimiçi")
        case .unresponsive: return L.t("Yanıt vermiyor")
        case .offline:
            if isSSH { return L.t("Bilgisayar çevrimdışı") }
            if isBooted { return DevicePresence.statusLine(presence, now: now) }
            guard let seen = lastSeenAt.flatMap({ GatewayDates.parse($0) }) else { return L.t("Çevrimdışı") }
            return L.f("Son görülme: {0}", FleetText.ago(seen, now: now))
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

    /// "Eski kaydı kaldır": revokes an old record of a re-enrolled machine (the server's normal
    /// revoke; admin). 409 device_online (it connected again) and 403 come as a GatewayError.
    public func revokeDevice(token: String, deviceId: String) async throws {
        guard let uuid = UUID(uuidString: deviceId) else {
            throw GatewayError(.http, 404, "device_not_found", L.t("Cihaz bulunamadı."))
        }
        _ = try await sendJSON("POST", "/api/devices/\(uuid.uuidString.lowercased())/revoke", token: token, body: [:])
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

/// The secondary texts of a device card. Each is nil when there is nothing
/// true to show (unknown, no swap, Windows load), never a made-up 0.
public enum FleetText {
    /// "az önce", "5 dk önce", "2 sa önce", "3 gün önce".
    public static func ago(_ date: Date, now: Date) -> String {
        let seconds = now.timeIntervalSince(date)
        guard seconds.isFinite, seconds >= 60 else { return L.t("az önce") }
        let minutes = Int(seconds / 60)
        if minutes < 60 { return L.f("{0} dk önce", minutes) }
        let hours = minutes / 60
        if hours < 24 { return L.f("{0} sa önce", hours) }
        return L.f("{0} gün önce", hours / 24)
    }

    /// A Windows agent: no load averages.
    public static func isWindows(_ platform: String?) -> Bool {
        (platform ?? "").lowercased().hasPrefix("win")
    }

    /// A Mac by its platform ("macos", "darwin").
    public static func isMacos(_ platform: String?) -> Bool {
        let p = (platform ?? "").lowercased()
        return p.hasPrefix("mac") || p == "darwin" || p == "osx"
    }

    /// "Takas %12"; only when the computer has swap.
    public static func swap(_ health: FleetHealth) -> String? {
        guard let total = health.swapTotalBytes, total > 0, let percent = health.swapPercent else { return nil }
        return L.f("Takas {0}", Percent.text(percent))
    }

    /// "Yük 0,52 / 0,40 / 0,33" (1, 5 and 15 minutes); "Yük 0,52" when an older
    /// agent sends only the first; nil on Windows or when unknown.
    public static func load(_ health: FleetHealth, platform: String?) -> String? {
        guard !isWindows(platform), let one = health.load1 else { return nil }
        let first = Sizes.number(one, digits: 2)
        guard let five = health.load5, let fifteen = health.load15 else { return L.f("Yük {0}", first) }
        return L.f("Yük {0}", [first, Sizes.number(five, digits: 2), Sizes.number(fifteen, digits: 2)].joined(separator: " / "))
    }

    /// "Gecikme 42 ms".
    public static func latency(_ rttMs: Double?) -> String? {
        guard let rttMs, rttMs.isFinite, rttMs >= 0 else { return nil }
        return L.f("Gecikme {0} ms", Int(rttMs.rounded()))
    }

    /// "Ağ hatası: 12"; only when there were errors.
    public static func networkErrors(_ count: Double?) -> String? {
        guard let count, count.isFinite, count > 0 else { return nil }
        return L.f("Ağ hatası: {0}", Int(min(count, 9e15)))
    }

    /// The first address of the device (shown with a copy button).
    public static func primaryAddress(_ health: FleetHealth?) -> String? {
        health?.addresses.first
    }
}

/// İzleme's GPU lines and temperatures (the same rules as the Windows app and the tray).
public enum FleetTemperature {
    /// The most graphics cards a health snapshot carries.
    public static let maxGpus = 16
    /// The GPU lines a card shows; more are summed up as "+N".
    public static let shownGpus = 2
    /// GPU: orange from 85 °C, red from 95 °C.
    public static let gpuWarning = 85.0, gpuDanger = 95.0
    /// CPU: orange from 90 °C.
    public static let cpuWarning = 90.0

    public static func gpuLevel(_ celsius: Double?) -> FleetLevel {
        guard let c = celsius, c.isFinite else { return .normal }
        return c >= gpuDanger ? .danger : c >= gpuWarning ? .warning : .normal
    }

    public static func cpuLevel(_ celsius: Double?) -> FleetLevel {
        guard let c = celsius, c.isFinite else { return .normal }
        return c >= cpuWarning ? .warning : .normal
    }

    /// "72 °C"; nil when unknown.
    public static func celsius(_ value: Double?) -> String? {
        guard let value, value.isFinite else { return nil }
        return "\(Int(value.rounded())) °C"
    }

    /// "CPU 72 °C" next to the CPU meter; nil when unknown.
    public static func cpuText(_ health: FleetHealth) -> String? {
        guard let c = health.cpuTemperatureC, c.isFinite else { return nil }
        return L.f("CPU {0} °C", Int(c.rounded()))
    }

    /// The card's name of a GPU: "NVIDIA GeForce RTX 4090" → "RTX 4090", at most 24 characters;
    /// "GPU 0" when the agent sent no name.
    public static func shortName(_ gpu: FleetGpu) -> String {
        var name = gpu.name
        for mark in ["(R)", "(r)", "(TM)", "(tm)", "®", "™"] { name = name.replacingOccurrences(of: mark, with: "") }
        let noise: Set<String> = ["nvidia", "amd", "intel", "geforce", "corporation", "corp.", "ati", "advanced", "micro", "devices,", "inc.", "[amd/ati]"]
        let words = name.split(whereSeparator: \.isWhitespace).map(String.init)
        var kept = words.filter { !noise.contains($0.lowercased()) }
        if kept.isEmpty { kept = words }
        var short = kept.joined(separator: " ")
        if short.isEmpty { return L.f("GPU {0}", gpu.index) }
        if short.count > 24 { short = String(short.prefix(23)) + "…" }
        return short
    }

    /// "10,2 / 24,0 GB" (one decimal, in the app's language); nil without both numbers.
    public static func vramText(_ gpu: FleetGpu) -> String? {
        guard let used = gpu.memoryUsedMb, let total = gpu.memoryTotalMb else { return nil }
        return L.f("{0} / {1} GB", gigabytes(used), gigabytes(total))
    }

    private static func gigabytes(_ mb: Double) -> String {
        let f = NumberFormatter()
        f.locale = L.locale
        f.numberStyle = .decimal
        f.usesGroupingSeparator = false
        f.minimumFractionDigits = 1
        f.maximumFractionDigits = 1
        f.roundingMode = .halfUp
        let gb = mb / 1024
        return f.string(from: NSNumber(value: gb)) ?? String(format: "%.1f", gb)
    }

    /// One GPU line: "RTX 4090 · %45 · 10,2 / 24,0 GB · 72 °C" (unknown parts left out);
    /// without the temperature when the card shows it on its own, coloured.
    public static func gpuText(_ gpu: FleetGpu, temperature: Bool = true) -> String {
        var parts = [shortName(gpu)]
        if let u = gpu.utilization { parts.append(Percent.text(u.rounded())) }
        if let vram = vramText(gpu) { parts.append(vram) }
        if temperature, let temp = celsius(gpu.temperatureC) { parts.append(temp) }
        return parts.joined(separator: " · ")
    }

    /// The GPUs a card shows (at most two) and how many more there are ("+N").
    public static func shown(_ health: FleetHealth) -> (gpus: [FleetGpu], more: Int) {
        let list = Array(health.gpus.prefix(shownGpus))
        return (list, max(health.gpus.count - list.count, 0))
    }

    /// "+2 GPU"; nil when every card is shown.
    public static func moreText(_ count: Int) -> String? {
        count > 0 ? L.f("+{0} GPU", count) : nil
    }
}

/// İzleme's order: the devices that need attention first, then by name.
public enum FleetGroup: Int, Comparable, Sendable {
    /// Not answering, or CPU, memory or disk at or above 90 %.
    case critical = 0
    /// CPU, memory, disk or swap at or above 80 %.
    case warning = 1
    case healthy = 2
    case offline = 3

    public static func < (a: FleetGroup, b: FleetGroup) -> Bool { a.rawValue < b.rawValue }
}

/// The chips above the cards. The choice is kept in the app's settings by its raw value.
public enum FleetFilter: String, CaseIterable, Sendable {
    case all, problems, online, offline

    public var title: String {
        switch self {
        case .all: return L.t("Tümü")
        case .problems: return L.t("Sorunlu")
        case .online: return L.t("Çevrimiçi")
        case .offline: return L.t("Çevrimdışı")
        }
    }

    /// A saved value; "Tümü" for nil or an unknown one.
    public init(saved: String?) {
        self = saved.flatMap { FleetFilter(rawValue: $0) } ?? .all
    }
}

/// Sorting, filtering and searching the İzleme cards: pure functions so both apps agree.
public enum FleetSort {
    /// An alert: the same 90 % as the monitoring notifications.
    public static let alertPercent = 90.0
    /// A warning.
    public static let warningPercent = 80.0

    public static func group(_ item: FleetItem) -> FleetGroup {
        switch item.status {
        case .offline: return .offline
        case .unresponsive: return .critical
        case .online:
            guard let h = item.health else { return .healthy }
            let main = [h.cpuPercent, h.memoryPercent, h.diskPercent].compactMap { $0 }.filter { $0.isFinite }
            if main.contains(where: { $0 >= alertPercent }) { return .critical }
            let all = main + [h.swapPercent].compactMap { $0 }.filter { $0.isFinite }
            if all.contains(where: { $0 >= warningPercent }) { return .warning }
            return .healthy
        }
    }

    /// By group, then by name ignoring case, then by id (a stable order).
    public static func sorted(_ items: [FleetItem]) -> [FleetItem] {
        items.map { (group: group($0), item: $0) }.sorted { a, b in
            if a.group != b.group { return a.group < b.group }
            let byName = a.item.name.compare(b.item.name, options: [.caseInsensitive])
            if byName != .orderedSame { return byName == .orderedAscending }
            return a.item.id < b.item.id
        }.map { $0.item }
    }

    public static func matches(_ item: FleetItem, filter: FleetFilter) -> Bool {
        switch filter {
        case .all: return true
        case .problems: return group(item) <= .warning
        // Connected devices, unresponsive ones included (as on Windows and the tray).
        case .online: return item.status != .offline
        case .offline: return item.status == .offline
        }
    }

    /// The name, the host name, the OS version or any address contains `query`, ignoring case; an empty query matches all.
    public static func matches(_ item: FleetItem, query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return true }
        let fields = [item.name, item.health?.hostname ?? "", item.health?.osVersion ?? ""] + (item.health?.addresses ?? [])
        return fields.contains { $0.range(of: q, options: [.caseInsensitive]) != nil }
    }

    /// The cards to show, in order.
    public static func visible(_ items: [FleetItem], filter: FleetFilter, query: String) -> [FleetItem] {
        sorted(items).filter { matches($0, filter: filter) && matches($0, query: query) }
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

    /// The muted button of an up-to-date device: "Store'da güncel" for a store copy (the store updates it), else "Güncel".
    public static func upToDateText(_ device: Device) -> String {
        device.appStore ? L.t("Store'da güncel") : L.t("Güncel")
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
            // SSH servers have no network counters: no rate, never a made-up 0.
            let r = rates.update(id: item.id, health: item.rateHealth, at: date)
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
