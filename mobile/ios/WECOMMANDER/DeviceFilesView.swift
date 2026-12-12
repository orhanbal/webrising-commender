import SwiftUI
import CenterCore

// "<device> · Dosyalar": the allowed folders of an agent device, opened from
// its İzleme card (and the device's swipe action in Cihazlar). Folders open
// one below the other on the navigation (Back goes up and stops at the
// allowed folders); a text file opens in an editor and is saved with Kaydet
// (the agent refuses a file changed since it was opened); swipe a row to
// rename or delete it; the toolbar makes a new folder or file. Any file can
// be shared (saved to Files, AirDrop…). Same calls and wording as the Mac app
// (DeviceFiles in CenterCore); viewers browse, operators change, admins delete.
// A shared SSH server's İzleme card opens the same screens (its home folder and
// "/"); a read-only share browses and opens only.

/// What the whole Dosyalar screen of one device shares: the allowed folders and who may change them.
@MainActor
final class DeviceFilesStore: ObservableObject {
    /// An agent device or a shared SSH server (its read-only flag is read once from /api/ssh-targets).
    @Published private(set) var subject: ServerSubject
    var deviceName: String { subject.name }

    @Published private(set) var roots: DeviceFileRoots?
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?

    private var credentials: () -> (GatewayClient, String)? = { nil }
    private var role: () -> String? = { nil }
    /// An SSH server's preset was read (once per screen).
    private var presetChecked = false

    init(subject: ServerSubject) {
        self.subject = subject
    }

    func attach(_ app: AppModel) {
        credentials = { [weak app] in
            guard let app, let token = app.token else { return nil }
            return (app.gateway, token)
        }
        role = { [weak app] in app?.me?.role }
    }

    var writesOn: Bool { DeviceFiles.writesOn(roots, subject: subject) }
    var writesOffText: String { DeviceFiles.writesOffText(subject) }
    var canEdit: Bool { writesOn && DeviceFiles.canEdit(role: role()) }
    var canDelete: Bool { writesOn && DeviceFiles.canDelete(role: role()) }

    /// The gateway and the token; nil (with the reason in `failure`) when signed out.
    func client(failure: (String) -> Void) -> (GatewayClient, String)? {
        guard let c = credentials() else {
            failure(L.t("Önce oturum aç."))
            return nil
        }
        return c
    }

    func loadRoots() async {
        guard let creds = client(failure: { loadError = $0 }) else { return }
        let (gateway, token) = creds
        loading = true
        defer { loading = false }
        if subject.isSsh && !presetChecked, let targets = try? await gateway.sshTargets(token: token) {
            presetChecked = true
            subject = subject.updated(from: targets)
        }
        do {
            roots = try await gateway.deviceFileRoots(token: token, subject: subject)
            loadError = nil
        } catch {
            loadError = DeviceWorkspace.error(error, subject: subject)
        }
    }
}

/// The allowed folders.
struct DeviceFilesView: View {
    @EnvironmentObject var app: AppModel
    @StateObject private var store: DeviceFilesStore

    init(subject: ServerSubject) {
        _store = StateObject(wrappedValue: DeviceFilesStore(subject: subject))
    }

    var body: some View {
        List {
            if let error = store.loadError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            }
            if let roots = store.roots {
                if !store.writesOn {
                    Label(store.writesOffText, systemImage: "lock").font(.footnote).foregroundStyle(.secondary)
                        .listRowBackground(Color.clear)
                }
                Section(L.t("İzin verilen klasörler")) {
                    if roots.roots.isEmpty {
                        Text(L.t("Bu cihazda izin verilen klasör yok.")).foregroundStyle(.secondary)
                    }
                    ForEach(roots.roots, id: \.self) { root in
                        NavigationLink {
                            DeviceFolderView(store: store, path: root, root: root)
                        } label: {
                            Label(root, systemImage: "folder").font(.body.monospaced()).lineLimit(1).truncationMode(.middle)
                        }
                        .brandRow()
                    }
                }
            } else if store.loadError == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("Klasörler okunuyor…")).foregroundStyle(.secondary)
                }
            }
        }
        .brandScreen()
        .navigationTitle(DeviceFiles.title(device: store.deviceName))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.loadRoots() }
        .onAppear {
            store.attach(app)
            if store.roots == nil { Task { await store.loadRoots() } }
        }
    }
}

/// What the name prompt of a folder is for.
enum FolderNameAction: Equatable {
    case newFolder, newFile
    case rename(DeviceFileEntry)

    var title: String {
        switch self {
        case .newFolder: return L.t("Yeni klasör")
        case .newFile: return L.t("Yeni dosya")
        case .rename: return L.t("Yeniden adlandır")
        }
    }
}

@MainActor
final class DeviceFolderModel: ObservableObject {
    let path: String
    let root: String

    @Published private(set) var items: [DeviceFileEntry]?
    @Published private(set) var loading = false
    @Published private(set) var busy = false
    @Published private(set) var loadError: String?
    @Published var message: (text: String, failed: Bool)?
    @Published var naming: FolderNameAction?
    @Published var name = ""
    @Published var confirmingDelete: DeviceFileEntry?

    init(path: String, root: String) {
        self.path = path
        self.root = root
    }

    func load(_ store: DeviceFilesStore) async {
        guard let creds = store.client(failure: { loadError = $0 }) else { return }
        let (gateway, token) = creds
        loading = true
        defer { loading = false }
        do {
            items = try await gateway.deviceFiles(token: token, subject: store.subject, path: path).items
            loadError = nil
        } catch {
            loadError = DeviceWorkspace.error(error, subject: store.subject)
        }
    }

    func askName(_ action: FolderNameAction) {
        if case .rename(let entry) = action { name = entry.name } else { name = "" }
        naming = action
    }

    func confirmName(_ action: FolderNameAction, _ store: DeviceFilesStore) {
        guard let clean = DeviceFiles.validName(name) else {
            message = (L.t("Ad geçersiz."), true)
            return
        }
        guard let creds = store.client(failure: { message = ($0, true) }) else { return }
        let (gateway, token) = creds
        let subject = store.subject
        let folder = path
        busy = true
        Task {
            do {
                switch action {
                case .newFolder:
                    try await gateway.makeDeviceFolder(token: token, subject: subject, path: DeviceFiles.join(folder, clean))
                case .newFile:
                    try await gateway.saveDeviceFile(token: token, subject: subject, path: DeviceFiles.join(folder, clean),
                                                     data: Data(), expectedSha256: nil)
                case .rename(let entry):
                    try await gateway.moveDeviceFile(token: token, subject: subject, source: entry.path,
                                                     destination: DeviceFiles.join(folder, clean))
                }
                message = nil
            } catch {
                message = (DeviceWorkspace.error(error, subject: store.subject), true)
            }
            busy = false
            await load(store)
        }
    }

    func delete(_ entry: DeviceFileEntry, _ store: DeviceFilesStore) {
        guard let creds = store.client(failure: { message = ($0, true) }) else { return }
        let (gateway, token) = creds
        let subject = store.subject
        busy = true
        Task {
            do {
                try await gateway.deleteDeviceFile(token: token, subject: subject, path: entry.path, recursive: entry.isDirectory)
                message = (L.f("{0} silindi.", entry.name), false)
            } catch {
                message = (DeviceWorkspace.error(error, subject: store.subject), true)
            }
            busy = false
            await load(store)
        }
    }
}

/// One folder: its folders first, then its files.
struct DeviceFolderView: View {
    @ObservedObject var store: DeviceFilesStore
    @StateObject private var model: DeviceFolderModel

    init(store: DeviceFilesStore, path: String, root: String) {
        self.store = store
        _model = StateObject(wrappedValue: DeviceFolderModel(path: path, root: root))
    }

    var body: some View {
        List {
            Text(model.path)
                .font(.caption.monospaced()).foregroundStyle(.secondary)
                .lineLimit(2).truncationMode(.head)
                .textSelection(.enabled)
                .listRowBackground(Color.clear)
            if let m = model.message {
                Label(m.text, systemImage: m.failed ? "exclamationmark.triangle" : "checkmark.circle")
                    .font(.footnote)
                    .foregroundStyle(m.failed ? Brand.danger : Brand.success)
                    .onTapGesture { model.message = nil }
            }
            if let error = model.loadError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
            }
            if let items = model.items {
                if items.isEmpty {
                    Text(L.t("Bu klasör boş.")).foregroundStyle(.secondary)
                }
                ForEach(items) { entry in
                    row(entry)
                        .brandRow()
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if store.canDelete {
                                // Not role .destructive: that would animate the row away before the confirmation.
                                Button(L.t("Sil")) { model.confirmingDelete = entry }
                                    .tint(Brand.danger)
                            }
                            if store.canEdit {
                                Button(L.t("Yeniden adlandır")) { model.askName(.rename(entry)) }
                                    .tint(Brand.accent)
                            }
                        }
                }
            } else if model.loadError == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(L.t("Klasör okunuyor…")).foregroundStyle(.secondary)
                }
            }
        }
        .brandScreen()
        .navigationTitle(DeviceFiles.lastComponent(model.path))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.load(store) }
        .task { await model.load(store) }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                if model.loading || model.busy {
                    ProgressView()
                } else if store.canEdit {
                    Menu {
                        Button { model.askName(.newFolder) } label: { Label(L.t("Yeni klasör"), systemImage: "folder.badge.plus") }
                        Button { model.askName(.newFile) } label: { Label(L.t("Yeni dosya"), systemImage: "doc.badge.plus") }
                    } label: {
                        Label(L.t("Yeni"), systemImage: "plus")
                    }
                }
            }
        }
        .alert(model.naming?.title ?? "",
               isPresented: Binding(get: { model.naming != nil }, set: { if !$0 { model.naming = nil } }),
               presenting: model.naming) { action in
            TextField(L.t("Ad"), text: $model.name)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button(L.t("Tamam")) { model.confirmName(action, store) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        }
        .alert(model.confirmingDelete.map { DeviceFiles.deleteQuestion($0) } ?? "",
               isPresented: Binding(get: { model.confirmingDelete != nil }, set: { if !$0 { model.confirmingDelete = nil } }),
               presenting: model.confirmingDelete) { entry in
            Button(L.t("Sil"), role: .destructive) { model.delete(entry, store) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        }
    }

    @ViewBuilder
    private func row(_ entry: DeviceFileEntry) -> some View {
        if entry.isDirectory {
            NavigationLink {
                DeviceFolderView(store: store, path: entry.path, root: model.root)
            } label: {
                Label(entry.name, systemImage: "folder").lineLimit(1).truncationMode(.middle)
            }
        } else if entry.kind == .file {
            NavigationLink {
                DeviceFileEditorView(store: store, entry: entry)
            } label: {
                HStack {
                    Label(entry.name, systemImage: "doc").lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 8)
                    Text(DeviceFiles.sizeText(entry)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
        } else {
            Label(entry.name, systemImage: "questionmark.square.dashed").foregroundStyle(.secondary).lineLimit(1)
        }
    }
}

@MainActor
final class DeviceFileEditorModel: ObservableObject {
    let entry: DeviceFileEntry

    @Published private(set) var content: DeviceFileContent?
    @Published var text = ""
    @Published private(set) var saved = ""
    @Published private(set) var loading = false
    @Published private(set) var saving = false
    @Published private(set) var loadError: String?
    @Published var message: (text: String, failed: Bool)?
    /// A copy of the file for the share sheet (Files, AirDrop…).
    @Published private(set) var shareURL: URL?

    init(entry: DeviceFileEntry) { self.entry = entry }

    var dirty: Bool { content?.isText == true && text != saved }

    func load(_ store: DeviceFilesStore) async {
        guard let creds = store.client(failure: { loadError = $0 }) else { return }
        let (gateway, token) = creds
        loading = true
        defer { loading = false }
        do {
            let c = try await gateway.deviceFileContent(token: token, subject: store.subject, path: entry.path)
            content = c
            if c.isText {
                text = c.content
                saved = c.content
            }
            shareURL = copy(c.data)
            loadError = nil
        } catch {
            loadError = DeviceWorkspace.error(error, subject: store.subject)
        }
    }

    func save(_ store: DeviceFilesStore) {
        guard let c = content, c.isText, !saving,
              let creds = store.client(failure: { message = ($0, true) }) else { return }
        let (gateway, token) = creds
        let sent = text
        let subject = store.subject
        let path = entry.path
        saving = true
        Task {
            do {
                try await gateway.saveDeviceFile(token: token, subject: subject, path: path, data: Data(sent.utf8),
                                                 expectedSha256: c.sha256)
                // The saved file's new hash, for the next save.
                let fresh = try? await gateway.deviceFileContent(token: token, subject: subject, path: path)
                content = fresh ?? DeviceFileContent(encoding: "utf8", content: sent, size: UInt64(sent.utf8.count), sha256: nil)
                saved = sent
                shareURL = copy(Data(sent.utf8))
                message = (L.f("{0} kaydedildi.", entry.name), false)
            } catch {
                message = (DeviceWorkspace.error(error, subject: store.subject), true)
            }
            saving = false
        }
    }

    /// The file in a temporary folder of its own, under its own name.
    private func copy(_ data: Data) -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("device-files", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appendingPathComponent(entry.name)
            try data.write(to: url, options: .atomic)
            return url
        } catch {
            return nil
        }
    }
}

struct DeviceFileEditorView: View {
    @ObservedObject var store: DeviceFilesStore
    @StateObject private var model: DeviceFileEditorModel

    init(store: DeviceFilesStore, entry: DeviceFileEntry) {
        self.store = store
        _model = StateObject(wrappedValue: DeviceFileEditorModel(entry: entry))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let m = model.message {
                Label(m.text, systemImage: m.failed ? "exclamationmark.triangle" : "checkmark.circle")
                    .font(.footnote)
                    .foregroundStyle(m.failed ? Brand.danger : Brand.success)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .onTapGesture { model.message = nil }
            }
            if let error = model.loadError {
                Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Brand.danger)
                    .padding(12)
            }
            if let content = model.content {
                if content.isText {
                    TextEditor(text: $model.text)
                        .font(.system(.footnote, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .scrollContentBackground(.hidden)
                        .background(Brand.surface)
                        .disabled(!store.canEdit)
                    if !store.canEdit {
                        Text(store.writesOn ? L.t("Dosya kaydetmek için operatör ya da üstü bir rol gerekir.") : store.writesOffText)
                            .font(.caption).foregroundStyle(.secondary)
                            .padding(12)
                    }
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "doc.zipper").font(.largeTitle).foregroundStyle(.secondary)
                        Text(DeviceFiles.binaryText).foregroundStyle(.secondary)
                        if let url = model.shareURL {
                            ShareLink(item: url) { Label(L.t("Paylaş / kaydet"), systemImage: "square.and.arrow.up") }
                                .buttonStyle(.bordered)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else if model.loadError == nil {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
            }
        }
        .background(Brand.background)
        .navigationTitle(model.entry.name)
        .navigationBarTitleDisplayMode(.inline)
        .task { if model.content == nil { await model.load(store) } }
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if let url = model.shareURL, model.content?.isText == true {
                    ShareLink(item: url) { Label(L.t("Paylaş / kaydet"), systemImage: "square.and.arrow.up") }
                }
                if model.saving {
                    ProgressView()
                } else if model.content?.isText == true && store.canEdit {
                    Button(L.t("Kaydet")) { model.save(store) }
                        .disabled(!model.dirty)
                }
            }
        }
    }
}
