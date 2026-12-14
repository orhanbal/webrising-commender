import Foundation

/// One disk in a pre-sign-in presence report.
public struct PresenceDisk: Decodable, Equatable, Sendable {
    public let mount: String
    public let usedBytes: Double
    public let totalBytes: Double

    public init(mount: String, usedBytes: Double, totalBytes: Double) {
        self.mount = mount; self.usedBytes = usedBytes; self.totalBytes = totalBytes
    }

    enum CodingKeys: String, CodingKey { case mount, usedBytes, totalBytes }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mount = (try? c.decodeIfPresent(String.self, forKey: .mount)) ?? ""
        usedBytes = (try? c.decodeIfPresent(Double.self, forKey: .usedBytes)) ?? 0
        totalBytes = (try? c.decodeIfPresent(Double.self, forKey: .totalBytes)) ?? 0
    }
}

/// The basic health the Windows helper reports before anyone signs in.
public struct PresenceMetrics: Decodable, Equatable, Sendable {
    public let cpuPercent: Double?
    public let memUsedBytes: Double?
    public let memTotalBytes: Double?
    public let disks: [PresenceDisk]

    public init(cpuPercent: Double? = nil, memUsedBytes: Double? = nil, memTotalBytes: Double? = nil, disks: [PresenceDisk] = []) {
        self.cpuPercent = cpuPercent; self.memUsedBytes = memUsedBytes; self.memTotalBytes = memTotalBytes; self.disks = disks
    }

    enum CodingKeys: String, CodingKey { case cpuPercent, memUsedBytes, memTotalBytes, disks }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cpuPercent = try? c.decodeIfPresent(Double.self, forKey: .cpuPercent)
        memUsedBytes = try? c.decodeIfPresent(Double.self, forKey: .memUsedBytes)
        memTotalBytes = try? c.decodeIfPresent(Double.self, forKey: .memTotalBytes)
        disks = (try? c.decodeIfPresent([PresenceDisk].self, forKey: .disks)) ?? []
    }

    /// Memory in use, 0-100 (nil: not known).
    public var memoryPercent: Double? {
        guard let used = memUsedBytes, let total = memTotalBytes, total > 0 else { return nil }
        return min(max(used / total * 100, 0), 100)
    }

    /// The fullest disk and how full it is (nil: none known).
    public var fullestDisk: (mount: String, percent: Double)? {
        var best: (mount: String, percent: Double)?
        for disk in disks where disk.totalBytes > 0 {
            let percent = min(max(disk.usedBytes / disk.totalBytes * 100, 0), 100)
            if best == nil || percent > best!.percent { best = (disk.mount, percent) }
        }
        return best
    }
}

/// A device's presence while it is "booted" (nil otherwise).
public struct PresenceInfo: Decodable, Equatable, Sendable {
    /// The last report (ISO 8601, as sent).
    public let at: String?
    /// When the machine booted (ISO 8601; nil: not known).
    public let bootedAt: String?
    public let metrics: PresenceMetrics?

    public init(at: String? = nil, bootedAt: String? = nil, metrics: PresenceMetrics? = nil) {
        self.at = at; self.bootedAt = bootedAt; self.metrics = metrics
    }

    enum CodingKeys: String, CodingKey { case at, bootedAt, metrics }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = try? c.decodeIfPresent(String.self, forKey: .at)
        bootedAt = try? c.decodeIfPresent(String.self, forKey: .bootedAt)
        metrics = try? c.decodeIfPresent(PresenceMetrics.self, forKey: .metrics)
    }
}

/// Pre-sign-in presence (docs/DEVICE_PRESENCE.md): a Windows PC that is on
/// while no one has signed in is "booted" — shown as "Açık, oturum açılmadı"
/// in amber, with its boot time, CPU, memory and disk, never as offline.
/// Nothing else can be done on it until someone signs in. Older gateways send
/// no `state`: then `online` decides as before.
public enum DevicePresence {
    public static let online = "online"
    public static let booted = "booted"
    public static let offline = "offline"

    /// "online" (connected), "booted" or "offline"; connected always wins.
    public static func state(online isOnline: Bool, raw: String?) -> String {
        if isOnline { return online }
        return raw == booted ? booted : offline
    }

    public static var label: String { L.t("Açık, oturum açılmadı") }
    /// The device detail's banner while booted.
    public static var banner: String {
        L.t("Bu bilgisayar açık ama oturum açılmadı. Dosya, komut ve hizmet işlemleri oturum açılınca kullanılabilir.")
    }

    /// "Açılış: 43 dk önce · CPU %8 · Bellek %25 · Disk %90 (D:\)", each part when known.
    public static func summary(_ presence: PresenceInfo?, now: Date) -> String {
        guard let presence else { return "" }
        var parts: [String] = []
        if let boot = presence.bootedAt.flatMap({ GatewayDates.parse($0) }) {
            parts.append(L.f("Açılış: {0}", FleetText.ago(boot, now: now)))
        }
        let m = presence.metrics
        if let cpu = m?.cpuPercent, cpu.isFinite { parts.append("CPU " + Percent.text(min(max(cpu, 0), 100))) }
        if let memory = m?.memoryPercent { parts.append(L.f("Bellek {0}", Percent.text(memory))) }
        if let disk = m?.fullestDisk {
            parts.append(L.f("Disk {0}", Percent.text(disk.percent)) + (disk.mount.isEmpty ? "" : " (\(disk.mount))"))
        }
        return parts.joined(separator: " · ")
    }

    /// The status line of a booted device: the label and its summary.
    public static func statusLine(_ presence: PresenceInfo?, now: Date) -> String {
        [label, summary(presence, now: now)].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
