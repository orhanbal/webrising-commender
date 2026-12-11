import SwiftUI
import CenterCore

// "Zamanlanmış görevler": WECOMMANDER's own scheduled tasks, stored on the
// server, on the iPhone. The same calls, checks and wording as the Mac app's
// ScheduledTasksPage.swift (ScheduledTasks.swift in CenterCore): list, on/off,
// run now, runs, delete, create and edit with the next run times. The phone
// runs nothing itself: devices run their tasks through the agent, saved SSH
// hosts through the computer that saved them. Owner and admin change tasks;
// a viewer only reads (the API answers 403).

@MainActor
final class ScheduledTasksModel: ObservableObject {
    /// The editor sheet: a new task (existing nil) or an existing one.
    struct EditorRequest: Identifiable {
        let id = UUID()
        let existing: ScheduledTask?
        let draft: ScheduledTaskDraft
    }

    /// A choice in the editor's target menu.
    struct TargetChoice: Identifiable, Equatable {
        let id: String
        let label: String
        let target: TaskTarget
    }

    enum Preview: Equatable {
        case times([Date])
        case problem(String)
    }

    @Published private(set) var tasks: [ScheduledTask] = []
    @Published private(set) var loading = false
    @Published private(set) var loaded = false
    @Published private(set) var loadError: String?
    @Published var message: (text: String, failed: Bool)?
    @Published var editor: EditorRequest?
    @Published var history: ScheduledTask?
    @Published var deleting: ScheduledTask?
    /// Tasks with a request on the way (their buttons wait).
    @Published private(set) var busy = Set<String>()

    private weak var app: AppModel?

    func attach(_ app: AppModel) { self.app = app }

    var canEdit: Bool { ScheduleText.canEdit(role: app?.me?.role) }

    private func credentials() -> (GatewayClient, String)? {
        guard let app, let token = app.token else {
            message = (L.t("Önce oturum aç."), true)
            return nil
        }
        return (app.gateway, token)
    }

    // MARK: the list

    func reload() async {
        guard let app, let token = app.token else {
            tasks = []
            loaded = true
            return
        }
        if loading { return }
        loading = true
        defer {
            loading = false
            loaded = true
        }
        do {
            let list = try await app.gateway.scheduledTasks(token: token)
            tasks = list.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            loadError = nil
        } catch {
            loadError = ScheduleText.error(error)
        }
    }

    func targetLabel(_ target: TaskTarget) -> String {
        if target.isSsh {
            let name = target.hostLabel ?? target.hostId ?? "?"
            // The phone saves no SSH hosts: such a task always runs from a computer.
            return L.f("Sunucu (SSH): {0}", name) + L.t(" (başka bir bilgisayardan çalışır)")
        }
        let device = app?.devices.first { $0.id == target.deviceId }
        return L.f("Cihaz: {0}", device?.name ?? L.t("bilinmeyen cihaz"))
    }

    private func perform(_ task: ScheduledTask, _ action: @escaping @MainActor (GatewayClient, String) async throws -> Void) {
        guard let creds = credentials(), busy.insert(task.id).inserted else { return }
        let (gateway, token) = creds
        Task {
            do {
                try await action(gateway, token)
            } catch {
                message = (ScheduleText.error(error), true)
            }
            busy.remove(task.id)
        }
    }

    func setEnabled(_ task: ScheduledTask, _ on: Bool) {
        perform(task) { gateway, token in
            let saved = try await gateway.updateScheduledTask(token: token, id: task.id, changes: ["enabled": on])
            if let i = self.tasks.firstIndex(where: { $0.id == task.id }) { self.tasks[i] = saved }
            self.message = (on ? L.f("{0} açıldı.", task.name) : L.f("{0} kapatıldı; zamanında çalışmayacak.", task.name), false)
        }
    }

    func runNow(_ task: ScheduledTask) {
        perform(task) { gateway, token in
            _ = try await gateway.runScheduledTask(token: token, id: task.id)
            self.message = (task.target.isSsh
                ? L.f("{0} sıraya alındı; sunucuyu kaydeden bilgisayardaki uygulama çalıştırır.", task.name)
                : L.f("{0} sıraya alındı; cihazdaki ajan birazdan çalıştırır.", task.name), false)
        }
    }

    func delete(_ task: ScheduledTask) {
        perform(task) { gateway, token in
            try await gateway.deleteScheduledTask(token: token, id: task.id)
            self.tasks.removeAll { $0.id == task.id }
            self.message = (L.f("{0} silindi.", task.name), false)
            await self.reload()
        }
    }

    // MARK: create / edit

    func edit(_ existing: ScheduledTask?) {
        guard credentials() != nil else { return }
        editor = EditorRequest(existing: existing, draft: existing.map { ScheduledTaskDraft($0) } ?? ScheduledTaskDraft())
    }

    /// Saves; nil when saved, otherwise why not (the editor shows it and keeps what was typed).
    func save(_ existing: ScheduledTask?, _ draft: ScheduledTaskDraft) async -> String? {
        guard let creds = credentials() else { return L.t("Önce oturum aç.") }
        let (gateway, token) = creds
        do {
            if let existing {
                _ = try await gateway.updateScheduledTask(token: token, id: existing.id, changes: draft.json())
            } else {
                _ = try await gateway.createScheduledTask(token: token, draft: draft)
            }
            let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
            message = (existing == nil ? L.f("{0} oluşturuldu.", name) : L.f("{0} kaydedildi.", name), false)
            editor = nil
            await reload()
            return nil
        } catch {
            return ScheduleText.error(error)
        }
    }

    /// Targets: the workspace's agent devices (the phone saves no SSH hosts); the current one is kept.
    func targets(keeping current: TaskTarget?) async -> [TargetChoice] {
        guard let app else { return [] }
        var devices = app.devices
        if devices.isEmpty, let token = app.token, let list = try? await app.gateway.devices(token: token) { devices = list }
        var out: [TargetChoice] = devices
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
            .map { TargetChoice(id: "device:" + $0.id, label: L.f("Cihaz: {0}", $0.name), target: .device($0.id)) }
        if let current, !out.contains(where: { $0.target.sameAs(current) }) {
            let key = current.isSsh ? "ssh:" + (current.centerId ?? "") + ":" + (current.hostId ?? "") : "device:" + (current.deviceId ?? "")
            out.insert(TargetChoice(id: key, label: targetLabel(current), target: current), at: 0)
        }
        return out
    }

    func preview(_ schedule: TaskSchedule, timezone: String) async -> Preview {
        guard let app, let token = app.token else { return .problem(L.t("Önce oturum aç.")) }
        do {
            return .times(try await app.gateway.previewSchedule(token: token, schedule: schedule, timezone: timezone))
        } catch let e as GatewayError where e.status == 400 {
            return .problem(L.t("Zamanlama geçersiz: ") + (e.serverMessage ?? e.message))
        } catch {
            return .problem(ScheduleText.error(error))
        }
    }

    func runs(_ task: ScheduledTask) async -> Result<[TaskRun], Error> {
        guard let app, let token = app.token else { return .success([]) }
        do {
            return .success(try await app.gateway.scheduledTaskRuns(token: token, id: task.id))
        } catch {
            return .failure(error)
        }
    }
}

// MARK: - the list

struct ScheduledTasksView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var model = ScheduledTasksModel()

    var body: some View {
        List {
            Text(L.t("WECOMMANDER bu görevleri zamanı gelince kendisi çalıştırır: cihazlarda ajan, kayıtlı SSH sunucularında o sunucuyu kaydeden bilgisayardaki uygulama."))
                .font(.footnote).foregroundStyle(.secondary)
                .listRowBackground(Color.clear)
            if let m = model.message {
                Label(m.text, systemImage: m.failed ? "exclamationmark.triangle" : "checkmark.circle")
                    .font(.footnote)
                    .foregroundStyle(m.failed ? Brand.danger : Brand.success)
                    .onTapGesture { model.message = nil }
            }
            if !model.loaded {
                ProgressView()
            } else if let error = model.loadError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            } else {
                if !model.canEdit {
                    Text(ScheduleText.readOnly).font(.footnote).foregroundStyle(.secondary)
                }
                if model.tasks.isEmpty {
                    Text(L.t("Henüz zamanlanmış görev yok. Yedek, temizlik ya da rapor gibi düzenli işleri burada tanımla; zamanı gelince sunucu çalıştırır."))
                        .foregroundStyle(.secondary)
                }
                ForEach(model.tasks) { task in
                    ScheduledTaskRow(model: model, task: task)
                        .listRowBackground(
                            RoundedRectangle(cornerRadius: 18).fill(Brand.surfaceHigh)
                                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Brand.stroke, lineWidth: 1))
                                .padding(.vertical, 6)
                        )
                        .listRowSeparator(.hidden)
                        .listRowInsets(EdgeInsets(top: 14, leading: 18, bottom: 14, trailing: 18))
                }
            }
        }
        .brandScreen()
        .navigationTitle(L.t("Zamanlanmış görevler"))
        .refreshable { await model.reload() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { model.edit(nil) } label: { Label(L.t("Yeni görev"), systemImage: "plus") }
                    .disabled(!model.canEdit)
            }
        }
        .task {
            model.attach(app)
            await model.reload()
        }
        .sheet(item: $model.editor) { request in
            ScheduledTaskEditor(model: model, request: request)
        }
        .sheet(item: $model.history) { task in
            ScheduledRunsView(model: model, task: task)
        }
        .confirmationDialog(L.f("{0} silinsin mi?", model.deleting?.name ?? ""),
                            isPresented: Binding(get: { model.deleting != nil }, set: { if !$0 { model.deleting = nil } }),
                            titleVisibility: .visible,
                            presenting: model.deleting) { task in
            Button(L.t("Sil"), role: .destructive) { model.delete(task) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        } message: { _ in
            Text(L.t("Görev ve çalışma geçmişi silinir; bu geri alınamaz."))
        }
    }
}

/// The last run's status as a coloured badge.
struct RunBadge: View {
    let status: String?

    private var color: Color {
        switch ScheduleText.tone(status) {
        case "good": return Brand.success
        case "bad": return Brand.danger
        case "warn": return Brand.warning
        case "busy": return Brand.accent
        default: return Color.secondary
        }
    }

    var body: some View {
        Text(ScheduleText.status(status))
            .font(.caption.weight(.semibold))
            .foregroundStyle(Color.black)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(Capsule().fill(color))
    }
}

struct ScheduledTaskRow: View {
    @ObservedObject var model: ScheduledTasksModel
    let task: ScheduledTask

    private var nextText: String {
        if !task.enabled { return L.t("Kapalı: zamanında çalışmaz.") }
        guard let next = task.nextRunAt else { return L.t("Sonraki çalışma yok.") }
        return L.f("Sonraki çalışma: {0}", ScheduleText.localTime(next))
    }

    var body: some View {
        let canEdit = model.canEdit
        let busy = model.busy.contains(task.id)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(task.name).font(.headline).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 4)
                Toggle(L.t("Etkin"), isOn: Binding(get: { task.enabled }, set: { model.setEnabled(task, $0) }))
                    .labelsHidden()
                    .disabled(!canEdit || busy)
                    .accessibilityLabel(task.enabled ? L.t("Açık") : L.t("Kapalı"))
            }
            Text(model.targetLabel(task.target) + " · " + ScheduleText.describe(task.schedule))
                .font(.subheadline).foregroundStyle(.secondary)
            Text(nextText).font(.caption).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                RunBadge(status: task.lastRun?.status)
                if let last = task.lastRun {
                    Text(L.f("Son çalışma: {0}", ScheduleText.localTime(last.shownAt)))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Text(task.command).font(.system(.caption, design: .monospaced)).foregroundStyle(Brand.code)
                .lineLimit(2).truncationMode(.tail)
            HStack(spacing: 8) {
                Button { model.runNow(task) } label: { Label(L.t("Şimdi çalıştır"), systemImage: "play.fill") }
                    .disabled(!canEdit || busy)
                Button { model.history = task } label: { Label(L.t("Çalışma geçmişi"), systemImage: "clock.arrow.circlepath") }
                Spacer(minLength: 0)
                Menu {
                    Button { model.edit(task) } label: { Label(L.t("Düzenle"), systemImage: "pencil") }
                        .disabled(!canEdit)
                    Button(role: .destructive) { model.deleting = task } label: { Label(L.t("Sil"), systemImage: "trash") }
                        .disabled(!canEdit)
                } label: {
                    Image(systemName: "ellipsis.circle").imageScale(.large)
                }
                .accessibilityLabel(L.t("Düzenle"))
                .disabled(busy)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .labelStyle(.iconOnly)
        }
        .padding(.vertical, 2)
    }
}

// MARK: - editor

struct ScheduledTaskEditor: View {
    @ObservedObject var model: ScheduledTasksModel
    let request: ScheduledTasksModel.EditorRequest
    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var about: String
    @State private var targetId = ""
    @State private var choices: [ScheduledTasksModel.TargetChoice] = []
    @State private var command: String
    @State private var mode: Int
    @State private var clock: Date
    @State private var weekday: Int
    @State private var minutes: Int
    @State private var onceAt: Date
    @State private var expr: String
    @State private var timezone: String
    @State private var timeout: Int
    @State private var notify: String
    @State private var enabled: Bool
    @State private var error: String?
    @State private var preview = ""
    /// The confirmation with the exact command and target ("Devam").
    @State private var confirming: ScheduledTaskDraft?

    init(model: ScheduledTasksModel, request: ScheduledTasksModel.EditorRequest) {
        self.model = model
        self.request = request
        let d = request.draft
        let form = ScheduleText.form(d.schedule)
        let clockDate: Date = Calendar.current.date(bySettingHour: form.hour, minute: form.minute, second: 0, of: Date()) ?? Date()
        _name = State(initialValue: d.name)
        _about = State(initialValue: d.description ?? "")
        _command = State(initialValue: d.command)
        _mode = State(initialValue: form.mode)
        _clock = State(initialValue: clockDate)
        _weekday = State(initialValue: form.weekday)
        _minutes = State(initialValue: form.minutes)
        _onceAt = State(initialValue: form.at ?? Date().addingTimeInterval(3600))
        _expr = State(initialValue: form.expr)
        _timezone = State(initialValue: d.timezone)
        _timeout = State(initialValue: d.timeoutSec)
        _notify = State(initialValue: d.notify)
        _enabled = State(initialValue: d.enabled)
    }

    private var chosen: TaskTarget? { choices.first { $0.id == targetId }?.target }

    private func currentSchedule() -> TaskSchedule {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: clock)
        let hour = parts.hour ?? 3
        let minute = parts.minute ?? 0
        switch mode {
        case 0: return .daily(hour: hour, minute: minute)
        case 1: return .weekly(weekday: weekday, hour: hour, minute: minute)
        case 2: return .interval(minutes)
        case 3:
            let whole = floor(onceAt.timeIntervalSince1970 / 60) * 60
            return .once(Date(timeIntervalSince1970: whole))
        default: return .cron(expr)
        }
    }

    private var previewKey: String {
        let s = currentSchedule()
        let at: String = s.at.map { ScheduleText.utc($0) } ?? ""
        return [s.kind, s.expr ?? "", String(s.minutes ?? 0), at, timezone].joined(separator: "|")
    }

    private var targetHint: String {
        guard let t = chosen else { return "" }
        if t.isSsh {
            return L.t("Bu görevi sunucuyu kaydeden bilgisayardaki WECOMMANDER uygulaması çalıştırır; o sırada uygulama açık ve oturumu açık olmalı.")
        }
        return L.t("Görevi cihazdaki ajan çalıştırır (bilgisayarın kapalı olsa da). Ajanın kendi kuralları (kısıtlı mod, izin listesi) yine geçerlidir; cihaz o sırada çevrimdışıysa Kaçırıldı sayılır.")
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                }
                Section {
                    TextField(L.t("Ad"), text: $name, prompt: Text(L.t("Gece yedeği")))
                    TextField(L.t("Açıklama (isteğe bağlı)"), text: $about)
                    Picker(L.t("Hedef"), selection: $targetId) {
                        if choices.isEmpty {
                            Text(L.t("Hedef yok: önce bir cihaz bağla ya da sunucu ekle")).tag("")
                        }
                        ForEach(choices) { c in Text(c.label).tag(c.id) }
                    }
                } footer: {
                    if !targetHint.isEmpty { Text(targetHint) }
                }
                Section(L.t("Komut")) {
                    TextEditor(text: $command)
                        .font(.system(.body, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: 90)
                }
                Section {
                    scheduleFields
                    TextField(L.t("Saat dilimi (IANA, ör. Europe/Istanbul)"), text: $timezone)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(L.t("Sonraki 5 çalışma (bu bilgisayarın saatiyle)")).fontWeight(.semibold)
                        Text(preview).font(.system(.caption, design: .monospaced))
                    }
                }
                Section {
                    Stepper(value: $timeout, in: 10...3600, step: 10) {
                        Text(L.t("Zaman aşımı (saniye, 10–3600)") + ": " + String(timeout))
                    }
                    Picker(L.t("Bildirim (e-posta ve uygulama içi)"), selection: $notify) {
                        ForEach(ScheduleText.notifyValues, id: \.self) { v in Text(ScheduleText.notifyLabel(v)).tag(v) }
                    }
                    Toggle(L.t("Etkin (zamanı gelince çalışsın)"), isOn: $enabled)
                }
            }
            .brandScreen()
            .navigationTitle(request.existing == nil ? L.t("Yeni zamanlanmış görev") : L.t("Zamanlanmış görevi düzenle"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L.t("Vazgeç")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button(L.t("Devam")) { proceed() } }
            }
            .navigationDestination(isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } })) {
                if let draft = confirming {
                    ScheduledTaskConfirm(model: model, existing: request.existing, draft: draft) { why in
                        // Refused by the server: back to the form with the same fields and why.
                        error = why
                        confirming = nil
                    }
                }
            }
            .task {
                choices = await model.targets(keeping: request.draft.target)
                if let current = request.draft.target, let match = choices.first(where: { $0.target.sameAs(current) }) {
                    targetId = match.id
                } else if targetId.isEmpty, let first = choices.first {
                    targetId = first.id
                }
            }
            .task(id: previewKey) { await refreshPreview() }
        }
    }

    @ViewBuilder
    private var scheduleFields: some View {
        Picker(L.t("Zamanlama"), selection: $mode) {
            Text(L.t("Her gün saat …")).tag(0)
            Text(L.t("Her hafta …")).tag(1)
            Text(L.t("Her N dakikada bir")).tag(2)
            Text(L.t("Bir kez …")).tag(3)
            Text(L.t("Gelişmiş: cron")).tag(4)
        }
        if mode == 1 {
            Picker(L.t("Gün"), selection: $weekday) {
                ForEach(ScheduleText.weekOrder, id: \.self) { d in Text(ScheduleText.day(d)).tag(d) }
            }
        }
        if mode == 0 || mode == 1 {
            DatePicker(L.t("Saat"), selection: $clock, displayedComponents: .hourAndMinute)
        }
        if mode == 2 {
            Stepper(value: $minutes, in: 5...10080, step: 5) {
                Text(L.t("Kaç dakikada bir (5–10080)") + ": " + String(minutes))
            }
        }
        if mode == 3 {
            DatePicker(L.t("Tarih"), selection: $onceAt, displayedComponents: [.date, .hourAndMinute])
        }
        if mode == 4 {
            TextField(L.t("Cron ifadesi (dakika saat gün ay haftanın günü)"), text: $expr, prompt: Text("0 3 * * *"))
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        }
    }

    private func refreshPreview() async {
        try? await Task.sleep(nanoseconds: 500_000_000)
        if Task.isCancelled { return }
        let schedule = currentSchedule()
        let words = ScheduleText.describe(schedule)
        if schedule.kind == "cron" && !CronShape.looksValid(schedule.expr) {
            preview = L.t("Cron ifadesi beş alandan oluşmalı (dakika saat gün ay haftanın günü).")
            return
        }
        preview = words + "\n" + L.t("Hesaplanıyor…")
        let answer = await model.preview(schedule, timezone: timezone.trimmingCharacters(in: .whitespaces))
        if Task.isCancelled { return }
        switch answer {
        case .times(let next):
            preview = next.isEmpty
                ? words + "\n" + L.t("Bu zamanlamayla bir daha çalışmaz.")
                : words + "\n" + next.map { ScheduleText.localTime($0) }.joined(separator: "\n")
        case .problem(let text):
            preview = text
        }
    }

    private func proceed() {
        var next = ScheduledTaskDraft()
        next.name = name
        next.description = about
        next.target = chosen
        next.command = command
        next.schedule = currentSchedule()
        let zone = timezone.trimmingCharacters(in: .whitespaces)
        next.timezone = zone.isEmpty ? ScheduleText.defaultTimeZone() : zone
        next.enabled = enabled
        next.timeoutSec = timeout
        next.notify = notify
        if let problem = next.validate(now: Date()) {
            error = problem
            return
        }
        error = nil
        confirming = next
    }
}

// MARK: - confirmation

/// Shows the exact command and target before anything is saved.
struct ScheduledTaskConfirm: View {
    @ObservedObject var model: ScheduledTasksModel
    let existing: ScheduledTask?
    let draft: ScheduledTaskDraft
    /// The server refused: back to the form with why.
    let refused: (String) -> Void
    @State private var saving = false

    var body: some View {
        Form {
            Section {
                Text(L.t("Bu komut aşağıdaki hedefte, zamanı geldikçe her seferinde onay sorulmadan çalışacak. Kaydetmeden önce kontrol et."))
                Text(L.f("Hedef: {0}", draft.target.map { model.targetLabel($0) } ?? "?")).fontWeight(.semibold)
                Text(L.f("Zamanlama: {0} ({1})", ScheduleText.describe(draft.schedule), draft.timezone))
            }
            Section(L.t("Komut:")) {
                Text(draft.command)
                    .font(.system(.callout, design: .monospaced))
                    .foregroundStyle(Brand.code)
                    .textSelection(.enabled)
            }
            Section {
                Text(L.f("Zaman aşımı: {0} sn · {1}", draft.timeoutSec, ScheduleText.notifyLabel(draft.notify)))
                    .font(.footnote).foregroundStyle(.secondary)
                if !draft.enabled {
                    Text(L.t("Görev kapalı kaydedilecek; açana kadar zamanında çalışmaz."))
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            Section {
                Button {
                    saving = true
                    Task {
                        if let why = await model.save(existing, draft) { refused(why) }
                        saving = false
                    }
                } label: {
                    HStack {
                        Spacer()
                        if saving { ProgressView() } else { Text(existing == nil ? L.t("Oluştur") : L.t("Kaydet")).fontWeight(.semibold) }
                        Spacer()
                    }
                }
                .disabled(saving)
            }
        }
        .brandScreen()
        .navigationTitle(L.t("Komutu onayla"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - runs

struct ScheduledRunsView: View {
    @ObservedObject var model: ScheduledTasksModel
    let task: ScheduledTask
    @Environment(\.dismiss) private var dismiss
    @State private var runs: [TaskRun] = []
    @State private var loaded = false
    @State private var failure: String?

    private func line(_ r: TaskRun) -> String {
        var parts: [String] = [ScheduleText.localTime(r.startedAt ?? r.scheduledFor)]
        parts.append(r.trigger == "manual" ? L.t("Elle başlatıldı") : L.t("Zamanında"))
        if let code = r.exitCode { parts.append(L.f("çıkış kodu {0}", code)) }
        if let s = r.startedAt, let f = r.finishedAt {
            parts.append(L.f("{0} sn", max(0, Int(f.timeIntervalSince(s).rounded()))))
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        NavigationStack {
            List {
                if let failure {
                    Label(failure, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                } else if !loaded {
                    ProgressView()
                } else if runs.isEmpty {
                    Text(L.t("Bu görev henüz hiç çalışmadı.")).foregroundStyle(.secondary)
                }
                ForEach(runs) { r in
                    NavigationLink {
                        ScheduledRunOutput(run: r, title: line(r))
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            RunBadge(status: r.status)
                            Text(line(r)).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .brandRow()
                }
            }
            .brandScreen()
            .navigationTitle(L.f("{0}: çalışma geçmişi", task.name))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L.t("Kapat")) { dismiss() } }
            }
            .task { await load() }
            .refreshable { await load() }
        }
    }

    private func load() async {
        switch await model.runs(task) {
        case .success(let list):
            runs = list
            failure = nil
        case .failure(let e):
            failure = ScheduleText.error(e)
        }
        loaded = true
    }
}

/// One run's error and output (stdout and stderr, the last 64 KiB).
private struct ScheduledRunOutput: View {
    let run: TaskRun
    let title: String

    private var text: String {
        var parts: [String] = []
        if let e = run.error, !e.trimmingCharacters(in: .whitespaces).isEmpty { parts.append(L.t("Hata: ") + e) }
        let output = run.output ?? ""
        parts.append(output.isEmpty ? L.t("(çıktı yok)") : output)
        return parts.joined(separator: "\n\n")
    }

    var body: some View {
        ScrollView([.vertical, .horizontal]) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    RunBadge(status: run.status)
                    Text(title).font(.caption).foregroundStyle(.secondary)
                }
                Text(L.t("Çıktı (stdout ve stderr, en fazla 64 KiB, sonu tutulur)")).font(.caption).foregroundStyle(.secondary)
                Text(text)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(Brand.code)
                    .textSelection(.enabled)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Brand.background)
        .navigationTitle(ScheduleText.status(run.status))
        .navigationBarTitleDisplayMode(.inline)
    }
}
