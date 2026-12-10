import Foundation

/// The progress of a remote agent update, as GET /api/devices and
/// GET /api/fleet/health send it under `update` (null when there is nothing
/// to show), and what the progress bar under each machine says. Same
/// contract as the Windows app (gateway/src/device-update.ts). Foundation
/// only: this file is also compiled into the iPhone app.
public struct DeviceUpdateProgress: Decodable, Equatable, Sendable {
    /// waiting_app, starting, downloading, installing, restarting, done or failed.
    public let stage: String
    /// 0–100 for the whole update; nil: not known (the bar moves without a value).
    public let percent: Double?
    /// Why it failed ("app_not_responding", "timeout" or a short error); nil otherwise.
    public let message: String?
    /// ISO 8601, as the server sent them.
    public let startedAt: String?
    public let updatedAt: String?
    public let fromVersion: String?
    public let toVersion: String?

    enum CodingKeys: String, CodingKey { case stage, percent, message, startedAt, updatedAt, fromVersion, toVersion }

    public init(stage: String, percent: Double? = nil, message: String? = nil, startedAt: String? = nil,
                updatedAt: String? = nil, fromVersion: String? = nil, toVersion: String? = nil) {
        self.stage = stage; self.percent = percent; self.message = message; self.startedAt = startedAt
        self.updatedAt = updatedAt; self.fromVersion = fromVersion; self.toVersion = toVersion
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        stage = try c.decode(String.self, forKey: .stage)
        percent = try? c.decodeIfPresent(Double.self, forKey: .percent)
        message = try? c.decodeIfPresent(String.self, forKey: .message)
        startedAt = try? c.decodeIfPresent(String.self, forKey: .startedAt)
        updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        fromVersion = try? c.decodeIfPresent(String.self, forKey: .fromVersion)
        toVersion = try? c.decodeIfPresent(String.self, forKey: .toVersion)
    }

    public var isDone: Bool { stage == "done" }
    public var isFailed: Bool { stage == "failed" }
    /// Still going: the "Güncelle" button is hidden and the list is read every 3 seconds.
    public var isRunning: Bool { !isDone && !isFailed }
}

/// The texts, colours and timing of the progress bar under each machine.
public enum UpdateProgressText {
    /// How often the visible screen reads the devices while an update runs.
    public static let refreshEvery: TimeInterval = 3

    public enum Tone: Equatable, Sendable { case running, done, failed }

    public static func tone(_ progress: DeviceUpdateProgress) -> Tone {
        progress.isDone ? .done : progress.isFailed ? .failed : .running
    }

    /// The bar is shown only while the update runs; a finished or failed one is a short green or red line.
    public static func showsBar(_ progress: DeviceUpdateProgress) -> Bool {
        progress.isRunning
    }

    /// 0–1 for a determinate bar; nil while running without a percent (the bar moves on its own).
    /// A failed update without a percent shows a full red bar.
    public static func fraction(_ progress: DeviceUpdateProgress) -> Double? {
        if progress.isDone { return 1 }
        if let p = progress.percent, p.isFinite { return min(max(p, 0), 100) / 100 }
        return progress.isFailed ? 1 : nil
    }

    /// The status line under the bar.
    public static func status(_ progress: DeviceUpdateProgress) -> String {
        let percent: Int? = progress.percent.flatMap { p -> Int? in
            p.isFinite ? Int(min(max(p, 0), 100).rounded()) : nil
        }
        switch progress.stage {
        case "waiting_app":
            return L.t("Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…")
        case "starting":
            return L.t("Güncelleme başlatılıyor…")
        case "downloading":
            return percent.map { L.f("Yeni sürüm indiriliyor… %{0}", $0) } ?? L.t("Yeni sürüm indiriliyor…")
        case "installing":
            return percent.map { L.f("Kuruluyor… %{0}", $0) } ?? L.t("Kuruluyor…")
        case "restarting":
            return L.t("Yeniden başlatılıyor…")
        case "done":
            return doneText(from: progress.fromVersion, to: progress.toVersion)
        case "failed":
            return failedText(progress.message)
        default:
            return progress.stage
        }
    }

    static func doneText(from: String?, to: String?) -> String {
        let old = (from ?? "").trimmingCharacters(in: .whitespaces)
        let new = (to ?? "").trimmingCharacters(in: .whitespaces)
        if !old.isEmpty && !new.isEmpty { return L.f("Güncellendi: {0} → {1}", old, new) }
        if !new.isEmpty { return L.f("Güncellendi: {0}", new) }
        return L.t("Güncellendi")
    }

    public static func failedText(_ message: String?) -> String {
        let m = (message ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        switch m {
        case "app_not_responding":
            return L.t("Bu bilgisayardaki uygulama yanıt vermedi. Uygulama kapalı ya da eski bir sürüm; o bilgisayarda WECOMMANDER'ı bir kez açıp güncelleyin.")
        case "timeout":
            return L.t("Güncelleme 15 dakikada bitmedi.")
        case UpdateProgressReport.alreadyUpToDate:
            return L.t("Bu bilgisayardaki uygulama zaten güncel.")
        case "":
            return L.t("Güncelleme başarısız")
        default:
            return L.f("Güncelleme başarısız: {0}", m)
        }
    }

    /// Seconds since the update started; a finished one stops at its last report.
    public static func elapsed(_ progress: DeviceUpdateProgress, now: Date) -> TimeInterval? {
        guard let start = progress.startedAt.flatMap({ GatewayDates.parse($0) }) else { return nil }
        let end = progress.isRunning ? now : (progress.updatedAt.flatMap { GatewayDates.parse($0) } ?? now)
        return max(0, end.timeIntervalSince(start))
    }

    /// "45 sn", "1 dk 20 sn", "1 sa 5 dk".
    public static func elapsedText(_ seconds: TimeInterval) -> String {
        let s = seconds.isFinite ? UInt64(max(0, min(seconds, 1e9))) : 0
        let h = s / 3600, m = s % 3600 / 60, sec = s % 60
        if h > 0 { return L.f("{0} sa {1} dk", h, m) }
        if m > 0 { return L.f("{0} dk {1} sn", m, sec) }
        return L.f("{0} sn", sec)
    }

    /// The status line with the elapsed time: "Kuruluyor… %70 · 1 dk 20 sn". A finished
    /// or failed update is its text alone ("Güncellendi: 1.0.2146 → 1.0.2153").
    public static func line(_ progress: DeviceUpdateProgress, now: Date) -> String {
        let text = status(progress)
        guard progress.isRunning else { return text }
        guard let seconds = elapsed(progress, now: now) else { return text }
        return text + " · " + elapsedText(seconds)
    }

    /// The fresher of two reports of the same device (the device list and İzleme are read separately).
    public static func newest(_ a: DeviceUpdateProgress?, _ b: DeviceUpdateProgress?) -> DeviceUpdateProgress? {
        guard let a else { return b }
        guard let b else { return a }
        let ta = a.updatedAt.flatMap { GatewayDates.parse($0) } ?? .distantPast
        let tb = b.updatedAt.flatMap { GatewayDates.parse($0) } ?? .distantPast
        return tb > ta ? b : a
    }

    /// How many devices are updating right now.
    public static func runningCount(_ devices: [Device]) -> Int {
        devices.filter { $0.update?.isRunning == true }.count
    }

    public static func runningCount(_ items: [FleetItem]) -> Int {
        items.filter { $0.update?.isRunning == true }.count
    }

    /// "2 cihaz güncelleniyor" for the İzleme header; nil when none is.
    public static func summary(running: Int) -> String? {
        running > 0 ? L.f("{0} cihaz güncelleniyor", running) : nil
    }

    /// After a failed update the button says "Tekrar dene".
    public static func retryShown(_ progress: DeviceUpdateProgress?, device: Device) -> Bool {
        guard let progress, progress.isFailed else { return false }
        return device.updateAvailable != false
    }
}

/// What a desktop app reports about its own update (POST /api/devices/{id}/update-progress).
public enum UpdateProgressReport {
    /// The failure message when a remote request found nothing newer to install.
    public static let alreadyUpToDate = "already_up_to_date"
    /// At most one "downloading" report every 2 seconds (always on 0 and 100).
    public static let minInterval: TimeInterval = 2
}

/// Throttles the "downloading" reports: 0 and 100 always go (once each), the
/// others at most every 2 seconds and only when the percent changed.
public struct UpdateProgressThrottle: Sendable {
    private var lastSent: Date?
    private var lastPercent: Int?

    public init() {}

    public mutating func shouldSend(percent: Int, at now: Date) -> Bool {
        let p = min(max(percent, 0), 100)
        if p == lastPercent { return false }
        let edge = p == 0 || p == 100
        if !edge, let lastSent, now.timeIntervalSince(lastSent) < UpdateProgressReport.minInterval { return false }
        lastSent = now
        lastPercent = p
        return true
    }
}

extension GatewayClient {
    /// The desktop app on this computer reports its own update; the caller ignores failures.
    public func reportUpdateProgress(token: String, deviceId: String, stage: String, percent: Int? = nil,
                                     message: String? = nil) async throws {
        guard let uuid = UUID(uuidString: deviceId) else {
            throw GatewayError(.http, 400, "invalid_request", Texts.forErrorCode("invalid_request", status: 400))
        }
        var body: [String: Any] = ["stage": stage]
        if let percent { body["percent"] = min(max(percent, 0), 100) }
        if let message, !message.isEmpty { body["message"] = String(message.prefix(200)) }
        _ = try await sendJSON("POST", "/api/devices/\(uuid.uuidString.lowercased())/update-progress", token: token, body: body)
    }
}
