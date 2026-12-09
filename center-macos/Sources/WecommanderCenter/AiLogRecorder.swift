import AppKit
import CenterCore
import Foundation
import SwiftUI

/// Local AI operation log (Settings → Kayıtlar): while the app runs, signed in and
/// switched on, reads the workspace's audit feed right away and then every
/// minute, and appends each operation to "<folder>/<device>/<day> ai-operations.jsonl"
/// (AiOperationLog in CenterCore). The cursor (last written id) moves only after
/// the lines were appended, so an unplugged disk or offline share just resumes later.
@MainActor
final class AiLogRecorder: ObservableObject {
    /// The last successful pass and how many new operations it wrote.
    @Published private(set) var lastWrite: Date?
    @Published private(set) var lastCount = 0
    /// Why the last pass failed (folder, role, network); nil when it worked.
    @Published private(set) var errorText: String?
    @Published private(set) var running = false

    /// 403: the person is not admin or owner. Stops until switched on again or the next start.
    private var forbidden = false
    private var lastRun = Date.distantPast
    private var lastPurge = Date.distantPast
    private let cursors = AiLogCursorStore(directory: SettingsStore.defaultDirectory)

    /// Called every second from AppModel's tick.
    func tick(settings: CenterSettings, token: String?, centerId: String?) {
        guard settings.aiLogEnabled, !forbidden, !running,
              let token, let centerId, let path = settings.aiLogFolder, !path.isEmpty,
              Date().timeIntervalSince(lastRun) >= AiOperationLog.interval else { return }
        lastRun = Date()
        running = true
        let server = settings.server
        let days = settings.aiLogRetentionDays
        let folder = URL(fileURLWithPath: path, isDirectory: true)
        Task {
            await run(server: server, token: token, centerId: centerId, folder: folder, days: days)
            running = false
        }
    }

    /// Switched on, or the folder or retention changed: run on the next tick and forget a 403.
    func restart() {
        forbidden = false
        lastRun = .distantPast
        lastPurge = .distantPast
        errorText = nil
    }

    /// Switched off: nothing to show any more.
    func stop() {
        errorText = nil
    }

    private func run(server: String, token: String, centerId: String, folder: URL, days: Int) async {
        let gateway = GatewayClient(baseURL: server)
        // The cursor belongs to the workspace, not to this sign-in: a new center id keeps it.
        var organization = cursors.organization(server: server)
        var key = AiOperationLog.cursorKey(server: server, organizationId: organization, centerId: centerId)
        var cursor = cursors.load(key)
        var switches = 0
        var total = 0
        do {
            // Bounded: a backfill is at most the server's retention period, 1000 rows a page.
            for _ in 0..<500 {
                let page = try await gateway.auditFeed(token: token, after: cursor, limit: AiOperationLog.pageSize)
                if let other = AiOperationLog.organizationSwitch(used: organization, page: page) {
                    // Rows of another workspace than the cursor's: write nothing, take that workspace's cursor, ask again.
                    switches += 1
                    if switches > 2 { break }
                    organization = other
                    do {
                        try cursors.saveOrganization(other, server: server)
                    } catch {
                        ErrorReporter.record(error, "AiLogRecorder.saveOrganization")
                    }
                    key = AiOperationLog.cursorKey(server: server, organizationId: other, centerId: centerId)
                    cursor = cursors.load(key)
                    continue
                }
                if page.items.isEmpty { break }
                let items = page.items
                let result = await Task.detached { AiOperationLog.write(items, to: folder) }.value
                var advanced = false
                if let next = result.cursor, next > cursor {
                    cursor = next
                    advanced = true
                    do {
                        try cursors.save(next, for: key)
                    } catch {
                        ErrorReporter.record(error, "AiLogRecorder.saveCursor")
                    }
                }
                total += result.written
                if let failure = result.error {
                    lastCount = total
                    errorText = L.f("Klasöre yazılamadı: {0}. Bağlantı gelince kaldığı yerden devam eder.",
                                    failure.localizedDescription)
                    return
                }
                if !page.more || !advanced { break }
            }
            lastWrite = Date()
            lastCount = total
            errorText = nil
        } catch let e as GatewayError where e.status == 403 {
            forbidden = true
            errorText = L.t("Kayıt için yönetici ya da sahip rolü gerekir.")
            return
        } catch {
            // Offline or the server is busy: the next tick tries again from the same cursor.
            if total > 0 { lastWrite = Date(); lastCount = total }
            errorText = error.localizedDescription
            return
        }
        if Date().timeIntervalSince(lastPurge) >= 24 * 3600 {
            lastPurge = Date()
            if days > 0 {
                _ = await Task.detached { AiOperationLog.purge(folder: folder, days: days) }.value
            }
        }
    }

    // MARK: folder

    /// <Documents>/WECOMMANDER Kayıtları
    static var suggestedFolder: URL {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("WECOMMANDER Kay\u{0131}tlar\u{0131}", isDirectory: true)
    }

    /// The native folder picker; the chosen path, or nil when cancelled.
    static func pickFolder(current: String?) -> String? {
        let fm = FileManager.default
        var start = current.map { URL(fileURLWithPath: $0, isDirectory: true) }
        var made: URL?
        if start == nil || !fm.fileExists(atPath: start!.path) {
            // Offer the suggested folder, ready to choose with one click.
            let suggested = suggestedFolder
            if !fm.fileExists(atPath: suggested.path), (try? fm.createDirectory(at: suggested, withIntermediateDirectories: true)) != nil {
                made = suggested
            }
            start = suggested
        }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = L.t("Seç")
        panel.message = L.t("Yapay zekâ işlem kayıtlarının yazılacağı klasörü seç.")
        panel.directoryURL = start
        NSApp.activate(ignoringOtherApps: true)
        let chosen = panel.runModal() == .OK ? panel.url : nil
        // Cancelled: leave no empty folder behind.
        if let made, chosen?.standardizedFileURL != made.standardizedFileURL,
           (try? fm.contentsOfDirectory(atPath: made.path))?.isEmpty == true {
            try? fm.removeItem(at: made)
        }
        return chosen?.path
    }

    static func openFolder(_ path: String) {
        NSWorkspace.shared.open(URL(fileURLWithPath: path, isDirectory: true))
    }

    static func retentionLabel(_ days: Int) -> String {
        switch days {
        case 0: return L.t("Süresiz")
        case 30: return L.t("30 gün")
        case 90: return L.t("90 gün")
        case 365: return L.t("1 yıl")
        default: return L.f("{0} gün", days)
        }
    }
}

extension AppModel {
    /// The "Kayıtlar" switch; with no folder yet the picker opens first.
    func setAiLogEnabled(_ on: Bool) {
        if on && (settings.aiLogFolder ?? "").isEmpty {
            guard let path = AiLogRecorder.pickFolder(current: nil) else { return }
            update { $0.aiLogFolder = path }
        }
        update { $0.aiLogEnabled = on }
        if on { aiLog.restart() } else { aiLog.stop() }
    }

    func chooseAiLogFolder() {
        guard let path = AiLogRecorder.pickFolder(current: settings.aiLogFolder) else { return }
        update { $0.aiLogFolder = path }
        aiLog.restart()
    }

    func setAiLogRetention(_ days: Int) {
        update { $0.aiLogRetentionDays = days }
        aiLog.restart()
    }
}

/// Settings → Kayıtlar.
struct AiLogSection: View {
    @ObservedObject var app: AppModel
    @ObservedObject var recorder: AiLogRecorder

    var body: some View {
        Toggle(L.t("Yapay zekâ işlemlerini bu bilgisayara kaydet"), isOn: Binding(
            get: { app.settings.aiLogEnabled }, set: { app.setAiLogEnabled($0) }))
        Text(L.t("Yapay zekânın cihazlarında yaptığı her işlem, kim onayladı ve sonucu, seçtiğin klasöre cihaz başına ayrı dosyalara yazılır. Kayıtlar WECOMMANDER sunucusuna gönderilmez."))
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if let path = app.settings.aiLogFolder, !path.isEmpty {
            Text(path).font(.callout).textSelection(.enabled).lineLimit(2).truncationMode(.middle)
        } else {
            Text(L.t("Klasör seçilmedi")).font(.callout).foregroundStyle(.secondary)
        }
        HStack {
            Button(L.t("Klasör seç…")) { app.chooseAiLogFolder() }
            Button(L.t("Klasörü aç")) {
                if let path = app.settings.aiLogFolder { AiLogRecorder.openFolder(path) }
            }
            .disabled((app.settings.aiLogFolder ?? "").isEmpty)
        }
        Picker(L.t("Sakla"), selection: Binding(
            get: { app.settings.aiLogRetentionDays }, set: { app.setAiLogRetention($0) })) {
            ForEach(AiOperationLog.retentionChoices, id: \.self) { Text(AiLogRecorder.retentionLabel($0)).tag($0) }
        }
        if app.settings.aiLogEnabled {
            if let error = recorder.errorText {
                Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            } else if let last = recorder.lastWrite {
                Text(L.f("Son yazma: {0} · {1} yeni işlem", last.formatted(date: .abbreviated, time: .shortened), recorder.lastCount))
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                Text(L.t("İlk kayıtlar alınıyor…")).font(.callout).foregroundStyle(.secondary)
            }
        }
    }
}
