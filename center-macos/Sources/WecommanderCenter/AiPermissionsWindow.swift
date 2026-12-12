import AppKit
import CenterCore
import SwiftUI

// "Yapay zekâ yetkileri — <name>": trust level and its time limit, run as
// user/root, the safety net and the allowed commands of one agent device or
// one shared SSH server, in their own window (docs/AI_PERMISSIONS.md). Opened
// from the device lists, İzleme cards and saved SSH hosts; the web panel is
// never needed. Rules, requests and texts: AiPermissions in CenterCore.

@MainActor
enum AiPermissionsWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]
    /// The Servers window's model and opener (set by the app delegate): a
    /// device without root links to "Yapay zekâya root izni ver" of its saved host.
    static weak var servers: ServersModel?
    static var showServers: (() -> Void)?

    static func show(app: AppModel, kind: AiPermissionKind, id: String, name: String) {
        let key = kind.rawValue + ":" + id
        if let window = windows[key] {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let m = AiPermissionsModel(app: app, kind: kind, id: id, name: name)
        let hosting = NSHostingController(rootView: AiPermissionsView(model: m, app: app))
        let w = NSWindow(contentViewController: hosting)
        w.title = AiPermissions.title(name)
        w.styleMask = [.titled, .closable, .miniaturizable, .resizable]
        w.setContentSize(NSSize(width: 620, height: 720))
        w.contentMinSize = NSSize(width: 480, height: 360)
        w.isReleasedWhenClosed = false
        let d = ServerWindowDelegate {
            AiPermissionsWindows.windows[key] = nil
            AiPermissionsWindows.delegates[key] = nil
        }
        w.delegate = d
        windows[key] = w
        delegates[key] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        Task { await m.load() }
    }

    /// A saved SSH host shared with remote AI: its target id comes from the
    /// computer that serves it; one not found says so in the window.
    static func show(app: AppModel, host: CoreHost) {
        Task {
            let centerId = await app.myCenterId()
            let id = AiPermissions.sshTargetId(host: host, myCenterId: centerId) ?? ""
            show(app: app, kind: .ssh, id: id, name: host.label)
        }
    }
}

extension AppModel {
    /// This computer's center id (asked from the server when not known yet): a saved
    /// host's SSH target id is made from it (AI permissions, Konteynerler, Servisler).
    func myCenterId() async -> String {
        var centerId = me?.centerId ?? ""
        if centerId.isEmpty, let token, let me = try? await gateway.me(token: token) { centerId = me.centerId }
        return centerId
    }
}

@MainActor
final class AiPermissionsModel: ObservableObject {
    let kind: AiPermissionKind
    let id: String
    let name: String

    @Published private(set) var subject: AiPermissionSubject?
    @Published var draft: AiPermissionDraft?
    @Published private(set) var loaded = false
    @Published private(set) var loadError: String?
    @Published private(set) var allow: [AllowedCommand] = []
    @Published var pattern = ""
    @Published var password = ""
    @Published private(set) var busy = false
    @Published var error: String?
    @Published var saved: String?

    private weak var app: AppModel?

    init(app: AppModel, kind: AiPermissionKind, id: String, name: String) {
        self.app = app
        self.kind = kind
        self.id = id
        self.name = name
    }

    /// The password field shows for a widening change and while a command is being added.
    var needsPassword: Bool {
        guard let subject, let draft else { return false }
        return draft.needsPassword(subject) || AiPermissions.cleanPattern(pattern) != nil
    }

    var canSave: Bool {
        guard let subject, let draft else { return false }
        return draft.canSave(subject, password: password, busy: busy)
    }

    var canAdd: Bool { AiPermissions.canAdd(pattern: pattern, password: password, busy: busy) }

    /// Reads the subject again; `keepDraft` keeps what the person chose (after a failed save).
    func load(keepDraft: Bool = false) async {
        guard let app, let token = app.token else { loadError = L.t("Önce oturum aç."); loaded = true; return }
        do {
            let found = try await app.gateway.aiPermissionSubject(token: token, kind: kind, id: id)
            subject = found
            if found == nil { loadError = AiPermissions.notFound(ssh: kind == .ssh) } else { loadError = nil }
            if let found, !keepDraft || draft == nil { draft = AiPermissionDraft(found) }
            loaded = true
            if found != nil { await loadAllow() }
        } catch {
            loadError = AiPermissions.errorText(error)
            loaded = true
        }
    }

    private func loadAllow() async {
        guard let app, let token = app.token, let subject else { return }
        allow = (try? await app.gateway.commandAllowlist(token: token, subject: subject)) ?? []
    }

    func save() {
        guard let app, let token = app.token, let subject, let draft, canSave else { return }
        busy = true
        error = nil
        saved = nil
        let pw = password
        Task {
            do {
                try await app.gateway.saveAiPermissions(token: token, subject: subject, draft: draft, password: pw)
                password = ""
                saved = AiPermissions.saved
                await load()
            } catch {
                self.error = AiPermissions.errorText(error)
                await load(keepDraft: true)
            }
            app.requestSync()
            busy = false
        }
    }

    func add() {
        guard let app, let token = app.token, let subject, canAdd else { return }
        busy = true
        error = nil
        saved = nil
        let p = pattern
        let pw = password
        Task {
            do {
                try await app.gateway.addAllowedCommand(token: token, subject: subject, pattern: p, password: pw)
                pattern = ""
                if !(draft?.needsPassword(subject) ?? false) { password = "" }
            } catch {
                self.error = AiPermissions.errorText(error)
            }
            await loadAllow()
            busy = false
        }
    }

    func remove(_ entry: AllowedCommand) {
        guard let app, let token = app.token, let subject, !busy else { return }
        busy = true
        error = nil
        saved = nil
        Task {
            do {
                try await app.gateway.removeAllowedCommand(token: token, subject: subject, id: entry.id)
            } catch {
                self.error = AiPermissions.errorText(error)
            }
            await loadAllow()
            busy = false
        }
    }
}

struct AiPermissionsView: View {
    @ObservedObject var model: AiPermissionsModel
    @ObservedObject var app: AppModel
    @State private var copied = false
    /// "Yapay zekâya root izni ver": the Servers window's confirmation, then its terminal.
    @State private var rootSetup: RootSetupRequest?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text(AiPermissions.title(model.subject?.name ?? model.name)).font(.title3.weight(.semibold))
                if let subject = model.subject, model.draft != nil {
                    content(subject)
                } else if let loadError = model.loadError {
                    Text(loadError).foregroundStyle(.secondary).padding(.top, 12)
                } else {
                    ProgressView().padding(.top, 20)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(24)
        }
        .sheet(item: $rootSetup) { request in
            if let servers = AiPermissionsWindows.servers {
                RootSetupSheet(model: servers, request: request) { AiPermissionsWindows.showServers?() }
            }
        }
    }

    private func binding<T>(_ path: WritableKeyPath<AiPermissionDraft, T>, _ fallback: T) -> Binding<T> {
        Binding(get: { model.draft?[keyPath: path] ?? fallback },
                set: { value in model.draft?[keyPath: path] = value; model.saved = nil })
    }

    private func update(_ change: (inout AiPermissionDraft) -> Void) {
        guard var d = model.draft else { return }
        change(&d)
        model.draft = d
        model.saved = nil
    }

    @ViewBuilder
    private func content(_ s: AiPermissionSubject) -> some View {
        let draft = model.draft ?? AiPermissionDraft(s)
        Text(AiPermissions.intro(s)).font(.callout).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true).padding(.top, 4)
        if s.isSSH && s.preset == "readonly" {
            AiPermissionsNote(title: AiPermissions.readOnlyTitle, text: AiPermissions.readOnlyText, warn: false).padding(.top, 14)
        }
        // Badges and the full trust end.
        HStack(spacing: 6) {
            ForEach(Array(AiPermissions.badges(s).enumerated()), id: \.offset) { _, badge in
                Text(badge.text).font(.caption.weight(.semibold))
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .foregroundStyle(badge.warn ? Color.orange : Color.primary)
                    .background(Capsule().fill(badge.warn ? Color.orange.opacity(0.12) : Color.primary.opacity(0.06)))
                    .overlay(Capsule().stroke(badge.warn ? Color.orange : Color.primary.opacity(0.15)))
            }
        }
        .padding(.top, 14)
        if let line = AiPermissions.fullTrustLine(s) {
            Text(line).font(.caption).foregroundStyle(.secondary).padding(.top, 6)
        }

        section(L.t("Güven seviyesi")) {
            ForEach(AiPermissions.levels, id: \.self) { level in
                AiPermissionsChoice(title: AiPermissions.trustTitle(level) + (s.trust == level ? " · " + L.t("şu an") : ""),
                                    text: AiPermissions.trustText(level, ssh: s.isSSH),
                                    selected: draft.trust == level, warn: false, enabled: true) {
                    update { $0.trust = level }
                }
            }
            if draft.trust == "full" {
                Text(L.t("Süre")).font(.caption.weight(.semibold)).padding(.top, 4)
                HStack(spacing: 6) {
                    ForEach(AiPermissions.durations.indices, id: \.self) { i in
                        if draft.durationIndex(s) == i {
                            Button(AiPermissions.durationLabel(i)) { update { $0.duration = i } }
                                .buttonStyle(.borderedProminent).controlSize(.small)
                        } else {
                            Button(AiPermissions.durationLabel(i)) { update { $0.duration = i } }
                                .buttonStyle(.bordered).controlSize(.small)
                        }
                    }
                }
                if let i = draft.durationIndex(s), AiPermissions.durations[i] == nil {
                    Text(AiPermissions.noLimitWarning).font(.caption).foregroundStyle(.orange)
                }
            }
        }

        section(L.t("Çalıştıran kullanıcı")) {
            AiPermissionsChoice(title: L.t("Kullanıcı olarak"), text: AiPermissions.userText(ssh: s.isSSH),
                                selected: draft.runAs == "user", warn: false, enabled: true) {
                update { $0.runAs = "user" }
            }
            AiPermissionsChoice(title: L.t("Root olarak"), text: AiPermissions.rootText(ssh: s.isSSH),
                                selected: draft.runAs == "root", warn: true, enabled: s.rootCapable) {
                update { $0.runAs = "root" }
            }
            if !s.rootCapable {
                let off = AiPermissions.rootOff(ssh: s.isSSH)
                AiPermissionsNote(title: off.title, text: off.text, warn: false) {
                    if !s.isSSH { rootHelp(s) }
                }
            }
            if draft.runAs == "root" && draft.runAsChanged(s) {
                AiPermissionsNote(title: AiPermissions.rootWarningTitle, text: AiPermissions.rootWarningText, warn: true)
            }
        }

        section(L.t("Güvenlik ağı")) {
            Toggle(isOn: binding(\.safetyNet, s.safetyNet)) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L.t("Güvenlik ağı açık")).font(.callout.weight(.semibold))
                    Text(AiPermissions.safetyText).font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .toggleStyle(.checkbox)
            if draft.safetyNet {
                Toggle(L.t("Kapatma ve yeniden başlatma komutlarına izin ver"), isOn: binding(\.allowPower, s.allowPower))
                    .toggleStyle(.checkbox).padding(.leading, 22)
            }
            if !draft.safetyNet && s.safetyNet {
                AiPermissionsNote(title: AiPermissions.safetyOffTitle, text: AiPermissions.safetyOffText, warn: true)
            }
        }

        section(L.t("İzinli komutlar")) {
            Text(AiPermissions.allowlistText).font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if model.allow.isEmpty {
                Text(AiPermissions.allowlistEmpty(ssh: s.isSSH)).font(.caption).foregroundStyle(.secondary)
            } else {
                ForEach(model.allow) { entry in
                    HStack(spacing: 8) {
                        Text(entry.pattern).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
                        Button(L.t("Kaldır")) { model.remove(entry) }.disabled(model.busy)
                    }
                }
            }
            HStack(spacing: 8) {
                TextField("df -h", text: Binding(get: { model.pattern },
                                                  set: { model.pattern = String($0.prefix(AiPermissions.maxPattern)) }))
                    .textFieldStyle(.roundedBorder)
                    .font(.system(.body, design: .monospaced))
                    .accessibilityLabel(L.t("Komut kalıbı"))
                    .onSubmit { model.add() }
                Button(L.t("Ekle")) { model.add() }.disabled(!model.canAdd)
            }
        }

        if model.needsPassword {
            VStack(alignment: .leading, spacing: 4) {
                Text(L.t("Mevcut şifren")).font(.callout.weight(.semibold))
                SecureField("", text: $model.password).textFieldStyle(.roundedBorder).frame(maxWidth: 320)
            }
            .padding(.top, 20)
        }
        if let error = model.error {
            Text(error).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true).padding(.top, 14)
        }
        HStack(spacing: 12) {
            Button(model.busy ? L.t("Kaydediliyor…") : L.t("Kaydet")) { model.save() }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(!model.canSave)
            if model.busy { ProgressView().controlSize(.small) }
            if let saved = model.saved {
                Text(saved).font(.callout).foregroundStyle(.green)
            }
        }
        .padding(.top, 20)
    }

    /// A device without root: the one-time command to copy and, when a saved
    /// SSH host is that machine, the app's own "Yapay zekâya root izni ver".
    @ViewBuilder
    private func rootHelp(_ s: AiPermissionSubject) -> some View {
        HStack(spacing: 8) {
            Text(AiPermissions.rootInstallCommand).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 6))
            Button(L.t("Komutu kopyala")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(AiPermissions.rootInstallCommand, forType: .string)
                copied = true
            }
        }
        if let host = savedHost(s) {
            Button(L.t("Yapay zekâya root izni ver (bu sunucuda)")) { rootSetup = RootSetupRequest(host: host, allow: true) }
                .buttonStyle(.link)
        } else {
            Text(L.t("Ya da WECOMMANDER uygulamasında sunucuya sağ tıkla → Yapay zekâya root izni ver"))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
        if copied { Text(L.t("Kopyalandı")).font(.caption).foregroundStyle(.green) }
    }

    /// The saved SSH host that is this Linux device, when exactly one matches.
    private func savedHost(_ s: AiPermissionSubject) -> CoreHost? {
        guard let device = app.devices.first(where: { $0.id == s.id }), let servers = AiPermissionsWindows.servers else { return nil }
        let hosts = servers.hosts.filter { RootSetup.applies($0) && RootSetup.matchDevice($0, in: [device]) == device.id }
        return hosts.count == 1 ? hosts[0] : nil
    }

    private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.headline)
            content()
        }
        .padding(.top, 22)
    }
}

/// A radio row with its description, as in the web dialog.
private struct AiPermissionsChoice: View {
    let title: String
    let text: String
    let selected: Bool
    let warn: Bool
    let enabled: Bool
    let action: () -> Void

    var body: some View {
        let tint: Color = warn ? .orange : .accentColor
        Button(action: action) {
            HStack(alignment: .top, spacing: 10) {
                ZStack {
                    Circle().stroke(selected ? tint : Color.secondary, lineWidth: 1.5)
                    if selected { Circle().fill(tint).padding(3.5) }
                }
                .frame(width: 15, height: 15)
                .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.callout.weight(.semibold))
                    Text(text).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(10)
            .contentShape(Rectangle())
            .background(RoundedRectangle(cornerRadius: 10).fill(selected ? tint.opacity(0.1) : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(selected ? tint : Color.primary.opacity(0.15)))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.6)
    }
}

/// An info or warning box with a title.
private struct AiPermissionsNote<Extra: View>: View {
    let title: String
    let text: String
    let warn: Bool
    let extra: Extra

    init(title: String, text: String, warn: Bool, @ViewBuilder extra: () -> Extra) {
        self.title = title
        self.text = text
        self.warn = warn
        self.extra = extra()
    }

    var body: some View {
        let tint: Color = warn ? .orange : .accentColor
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.callout.weight(.semibold)).foregroundStyle(warn ? Color.orange : Color.primary)
            Text(text).font(.caption).fixedSize(horizontal: false, vertical: true)
            extra
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 10).fill(tint.opacity(0.08)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(tint.opacity(0.4)))
    }
}

extension AiPermissionsNote where Extra == EmptyView {
    init(title: String, text: String, warn: Bool) {
        self.init(title: title, text: text, warn: warn) { EmptyView() }
    }
}
