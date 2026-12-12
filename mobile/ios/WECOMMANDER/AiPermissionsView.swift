import SwiftUI
import UIKit
import CenterCore

// "Yapay zekâ yetkileri — <name>": trust level and its time limit, run as
// user/root, the safety net and the allowed commands of one agent device or
// one shared SSH server (docs/AI_PERMISSIONS.md). Pushed from a device row in
// Cihazlar and from an İzleme card's menu; the web panel is never needed.
// Rules, requests and texts: AiPermissions in CenterCore (same as the Mac app).

/// The device or SSH server whose permissions are shown (pushed onto Cihazlar's or İzleme's navigation).
struct AiPermissionsTarget: Hashable, Identifiable {
    let kind: AiPermissionKind
    /// The device id, or the SSH server's target_id.
    let id: String
    let name: String
}

@MainActor
final class AiPermissionsModel: ObservableObject {
    let target: AiPermissionsTarget

    @Published private(set) var subject: AiPermissionSubject?
    @Published var draft: AiPermissionDraft?
    @Published private(set) var loadError: String?
    @Published private(set) var allow: [AllowedCommand] = []
    @Published var pattern = ""
    @Published var password = ""
    @Published private(set) var busy = false
    @Published var error: String?
    @Published var saved: String?

    private var credentials: () -> (GatewayClient, String)? = { nil }
    private var changedOnServer: () -> Void = {}

    init(target: AiPermissionsTarget) {
        self.target = target
    }

    func attach(_ model: AppModel) {
        credentials = { [weak model] in
            guard let model, let token = model.token else { return nil }
            return (model.gateway, token)
        }
        changedOnServer = { [weak model] in model?.requestSync() }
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
        guard let creds = credentials() else { loadError = L.t("Önce oturum aç."); return }
        let (gateway, token) = creds
        do {
            let found = try await gateway.aiPermissionSubject(token: token, kind: target.kind, id: target.id)
            subject = found
            loadError = found == nil ? AiPermissions.notFound(ssh: target.kind == .ssh) : nil
            if let found, !keepDraft || draft == nil { draft = AiPermissionDraft(found) }
            if found != nil { await loadAllow() }
        } catch {
            loadError = AiPermissions.errorText(error)
        }
    }

    private func loadAllow() async {
        guard let creds = credentials(), let subject else { return }
        let (gateway, token) = creds
        allow = (try? await gateway.commandAllowlist(token: token, subject: subject)) ?? []
    }

    func update(_ change: (inout AiPermissionDraft) -> Void) {
        guard var d = draft else { return }
        change(&d)
        draft = d
        saved = nil
    }

    func save() {
        guard let creds = credentials(), let subject, let draft, canSave else { return }
        let (gateway, token) = creds
        busy = true
        error = nil
        saved = nil
        let pw = password
        Task {
            do {
                try await gateway.saveAiPermissions(token: token, subject: subject, draft: draft, password: pw)
                password = ""
                saved = AiPermissions.saved
                await load()
            } catch {
                self.error = AiPermissions.errorText(error)
                await load(keepDraft: true)
            }
            changedOnServer()
            busy = false
        }
    }

    func add() {
        guard let creds = credentials(), let subject, canAdd else { return }
        let (gateway, token) = creds
        busy = true
        error = nil
        saved = nil
        let p = pattern
        let pw = password
        Task {
            do {
                try await gateway.addAllowedCommand(token: token, subject: subject, pattern: p, password: pw)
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
        guard let creds = credentials(), let subject, !busy else { return }
        let (gateway, token) = creds
        busy = true
        error = nil
        saved = nil
        Task {
            do {
                try await gateway.removeAllowedCommand(token: token, subject: subject, id: entry.id)
            } catch {
                self.error = AiPermissions.errorText(error)
            }
            await loadAllow()
            busy = false
        }
    }
}

struct AiPermissionsView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model: AiPermissionsModel
    @State private var copied = false

    init(target: AiPermissionsTarget) {
        _model = StateObject(wrappedValue: AiPermissionsModel(target: target))
    }

    var body: some View {
        Form {
            if let s = model.subject, let draft = model.draft {
                content(s, draft)
            } else if let loadError = model.loadError {
                Text(loadError).foregroundStyle(.secondary)
            } else {
                HStack { Spacer(); ProgressView(); Spacer() }
            }
        }
        .navigationTitle(AiPermissions.title(model.subject?.name ?? model.target.name))
        .navigationBarTitleDisplayMode(.inline)
        .brandScreen()
        .refreshable { await model.load(keepDraft: true) }
        .task {
            model.attach(app)
            if model.subject == nil { await model.load() }
        }
    }

    @ViewBuilder
    private func content(_ s: AiPermissionSubject, _ draft: AiPermissionDraft) -> some View {
        Section {
            Text(AiPermissions.intro(s)).font(.footnote).foregroundStyle(.secondary)
            badges(s)
            if let line = AiPermissions.fullTrustLine(s) {
                Text(line).font(.caption).foregroundStyle(.secondary)
            }
            if s.isSSH && s.preset == "readonly" {
                note(AiPermissions.readOnlyTitle, AiPermissions.readOnlyText, warn: false)
            }
        }

        Section(L.t("Güven seviyesi")) {
            ForEach(AiPermissions.levels, id: \.self) { level in
                choice(AiPermissions.trustTitle(level) + (s.trust == level ? " · " + L.t("şu an") : ""),
                       AiPermissions.trustText(level, ssh: s.isSSH), selected: draft.trust == level, warn: false, enabled: true) {
                    model.update { $0.trust = level }
                }
            }
            if draft.trust == "full" {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L.t("Süre")).font(.caption.weight(.semibold))
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 8)], alignment: .leading, spacing: 8) {
                        ForEach(AiPermissions.durations.indices, id: \.self) { i in
                            durationButton(i, chosen: draft.durationIndex(s) == i)
                        }
                    }
                    if let i = draft.durationIndex(s), AiPermissions.durations[i] == nil {
                        Text(AiPermissions.noLimitWarning).font(.caption).foregroundStyle(Brand.warning)
                    }
                }
            }
        }

        Section(L.t("Çalıştıran kullanıcı")) {
            choice(L.t("Kullanıcı olarak"), AiPermissions.userText(ssh: s.isSSH), selected: draft.runAs == "user", warn: false, enabled: true) {
                model.update { $0.runAs = "user" }
            }
            choice(L.t("Root olarak"), AiPermissions.rootText(ssh: s.isSSH), selected: draft.runAs == "root", warn: true, enabled: s.rootCapable) {
                model.update { $0.runAs = "root" }
            }
            if !s.rootCapable {
                let off = AiPermissions.rootOff(ssh: s.isSSH)
                note(off.title, off.text, warn: false)
                if !s.isSSH {
                    Text(AiPermissions.rootInstallCommand).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    Button(copied ? L.t("Kopyalandı") : L.t("Komutu kopyala")) {
                        UIPasteboard.general.string = AiPermissions.rootInstallCommand
                        copied = true
                    }
                    Text(L.t("Ya da WECOMMANDER uygulamasında sunucuya sağ tıkla → Yapay zekâya root izni ver"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if draft.runAs == "root" && draft.runAsChanged(s) {
                note(AiPermissions.rootWarningTitle, AiPermissions.rootWarningText, warn: true)
            }
        }

        Section(L.t("Güvenlik ağı")) {
            Toggle(isOn: Binding(get: { model.draft?.safetyNet ?? s.safetyNet }, set: { v in model.update { $0.safetyNet = v } })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L.t("Güvenlik ağı açık"))
                    Text(AiPermissions.safetyText).font(.caption).foregroundStyle(.secondary)
                }
            }
            if draft.safetyNet {
                Toggle(L.t("Kapatma ve yeniden başlatma komutlarına izin ver"),
                       isOn: Binding(get: { model.draft?.allowPower ?? s.allowPower }, set: { v in model.update { $0.allowPower = v } }))
            }
            if !draft.safetyNet && s.safetyNet {
                note(AiPermissions.safetyOffTitle, AiPermissions.safetyOffText, warn: true)
            }
        }

        Section {
            if model.allow.isEmpty {
                Text(AiPermissions.allowlistEmpty(ssh: s.isSSH)).font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(model.allow) { entry in
                HStack {
                    Text(entry.pattern).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                    Spacer()
                    Button(L.t("Kaldır"), role: .destructive) { model.remove(entry) }
                        .buttonStyle(.borderless)
                        .disabled(model.busy)
                }
            }
            HStack {
                TextField("df -h", text: Binding(get: { model.pattern },
                                                  set: { model.pattern = String($0.prefix(AiPermissions.maxPattern)) }))
                    .font(.system(.body, design: .monospaced))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityLabel(L.t("Komut kalıbı"))
                    .onSubmit { model.add() }
                Button(L.t("Ekle")) { model.add() }
                    .buttonStyle(.borderless)
                    .disabled(!model.canAdd)
            }
        } header: {
            Text(L.t("İzinli komutlar"))
        } footer: {
            Text(AiPermissions.allowlistText)
        }

        if model.needsPassword {
            Section(L.t("Mevcut şifren")) {
                SecureField(L.t("Mevcut şifren"), text: $model.password)
                    .textContentType(.password)
            }
        }

        Section {
            if let error = model.error {
                Text(error).foregroundStyle(Brand.danger)
            }
            Button {
                model.save()
            } label: {
                HStack {
                    Text(model.busy ? L.t("Kaydediliyor…") : L.t("Kaydet")).frame(maxWidth: .infinity)
                    if model.busy { ProgressView() }
                }
            }
            .disabled(!model.canSave)
            if let saved = model.saved {
                Text(saved).foregroundStyle(Brand.success)
            }
        }
    }

    private func badges(_ s: AiPermissionSubject) -> some View {
        HStack(spacing: 6) {
            ForEach(Array(AiPermissions.badges(s).enumerated()), id: \.offset) { _, badge in
                Text(badge.text).font(.caption.weight(.semibold))
                    .lineLimit(1)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .foregroundStyle(badge.warn ? Brand.warning : Color.primary)
                    .background(Capsule().fill(badge.warn ? Brand.warning.opacity(0.15) : Brand.surface))
                    .overlay(Capsule().stroke(badge.warn ? Brand.warning : Brand.stroke))
            }
        }
    }

    private func durationButton(_ i: Int, chosen: Bool) -> some View {
        Button { model.update { $0.duration = i } } label: {
            Text(AiPermissions.durationLabel(i)).font(.caption.weight(.semibold))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .foregroundStyle(chosen ? Brand.background : Color.primary)
                .background(RoundedRectangle(cornerRadius: 8).fill(chosen ? Brand.accent : Color.clear))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(chosen ? Brand.accent : Brand.stroke))
        }
        .buttonStyle(.borderless)
        .accessibilityAddTraits(chosen ? .isSelected : [])
    }

    /// A radio row with its description, as in the web dialog.
    private func choice(_ title: String, _ text: String, selected: Bool, warn: Bool, enabled: Bool,
                        action: @escaping () -> Void) -> some View {
        let tint = warn ? Brand.warning : Brand.accent
        return Button(action: action) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(selected ? tint : Color.secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.callout.weight(.semibold)).foregroundStyle(Color.primary)
                    Text(text).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.5)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func note(_ title: String, _ text: String, warn: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(warn ? Brand.warning : Brand.accent)
            Text(text).font(.caption)
        }
    }
}
