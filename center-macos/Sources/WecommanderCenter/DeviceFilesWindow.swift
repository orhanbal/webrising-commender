import AppKit
import CenterCore
import SwiftUI

// "<device> · Dosyalar": the allowed folders of an agent device, opened from
// its İzleme card (and the agent device's menu in Servers). Browse, open a text
// file in the editor and save it (the agent refuses a file changed since it was
// opened), new folder, new file, rename, delete, and save any file on this Mac.
// Over the WECOMMANDER server (DeviceFiles in CenterCore); viewers browse and
// open, operators change, admins delete.

@MainActor
enum DeviceFilesWindows {
    private static var windows: [String: NSWindow] = [:]
    private static var models: [String: DeviceFilesModel] = [:]
    private static var delegates: [String: ServerWindowDelegate] = [:]

    @discardableResult
    static func show(app: AppModel, deviceId: String, name: String) -> NSWindow {
        if let window = windows[deviceId] {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return window
        }
        let m = DeviceFilesModel(app: app, deviceId: deviceId, deviceName: name)
        let hosting = NSHostingController(rootView: DeviceFilesView(model: m))
        let w = NSWindow(contentViewController: hosting)
        w.title = DeviceFiles.title(device: name)
        w.setContentSize(NSSize(width: 980, height: 640))
        w.contentMinSize = NSSize(width: 700, height: 420)
        WindowChrome.apply(w, hosting: hosting, id: "device-files")
        w.isReleasedWhenClosed = false
        w.setFrameAutosaveName("WecommanderDeviceFiles")
        let d = ServerWindowDelegate {
            DeviceFilesWindows.windows[deviceId] = nil
            DeviceFilesWindows.models[deviceId] = nil
            DeviceFilesWindows.delegates[deviceId] = nil
        }
        w.delegate = d
        windows[deviceId] = w
        models[deviceId] = m
        delegates[deviceId] = d
        w.center()
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        m.refresh()
        return w
    }
}

/// What the name prompt is for.
enum DeviceFileNameAction: Equatable {
    case newFolder
    case newFile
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
final class DeviceFilesModel: ObservableObject {
    let deviceId: String
    let deviceName: String

    @Published private(set) var roots: DeviceFileRoots?
    /// The allowed folder being browsed; nil on the list of allowed folders.
    @Published private(set) var root: String?
    /// The folder on screen; nil on the list of allowed folders.
    @Published private(set) var folder: String?
    @Published private(set) var items: [DeviceFileEntry] = []
    @Published private(set) var loading = false
    @Published private(set) var loadError: String?
    @Published var selection: String?

    /// The file in the editor.
    @Published private(set) var opened: DeviceFileEntry?
    @Published private(set) var content: DeviceFileContent?
    @Published var text = ""
    @Published private(set) var opening = false
    @Published private(set) var openError: String?
    @Published private(set) var busy = false
    @Published var message: ScheduledTasksModel.Message?

    @Published var naming: DeviceFileNameAction?
    @Published var name = ""
    @Published var confirmingDelete: DeviceFileEntry?
    /// A file to open once the unsaved changes may be dropped.
    @Published var confirmingOpen: DeviceFileEntry?

    private weak var app: AppModel?
    private var savedText = ""

    init(app: AppModel, deviceId: String, deviceName: String) {
        self.app = app
        self.deviceId = deviceId
        self.deviceName = deviceName
    }

    private var role: String? { app?.me?.role }
    var writesOn: Bool { roots?.fileWrites ?? false }
    var canEdit: Bool { writesOn && DeviceFiles.canEdit(role: role) }
    var canDelete: Bool { writesOn && DeviceFiles.canDelete(role: role) }
    var dirty: Bool { content?.isText == true && text != savedText }

    /// The rows: the allowed folders, or the folder's entries.
    var rows: [DeviceFileEntry] {
        if folder != nil { return items }
        return (roots?.roots ?? []).map { DeviceFileEntry(name: $0, path: $0, kind: .directory) }
    }

    var crumbs: [(name: String, path: String)] {
        guard let folder, let root else { return [] }
        return DeviceFiles.crumbs(folder, root: root)
    }

    private func credentials() -> (GatewayClient, String)? {
        guard let app, let token = app.token else {
            loadError = L.t("Önce oturum aç.")
            return nil
        }
        return (app.gateway, token)
    }

    func refresh() { Task { await load() } }

    func load() async {
        guard let creds = credentials() else { return }
        let (gateway, token) = creds
        loading = true
        defer { loading = false }
        do {
            if roots == nil || folder == nil {
                roots = try await gateway.deviceFileRoots(token: token, deviceId: deviceId)
            }
            if let folder {
                let listing = try await gateway.deviceFiles(token: token, deviceId: deviceId, path: folder)
                items = listing.items
            }
            loadError = nil
        } catch {
            loadError = DeviceWorkspace.error(error)
        }
    }

    /// Into a folder (a root: from the list of allowed folders).
    func enter(_ path: String) {
        if folder == nil { root = path }
        guard let root, DeviceFiles.isWithin(path, root: root) else { return }
        folder = path
        items = []
        selection = nil
        refresh()
    }

    /// One folder up; from an allowed folder, back to the list of them.
    func up() {
        guard let folder, let root else { return }
        if let parent = DeviceFiles.parent(folder, root: root) {
            enter(parent)
        } else {
            self.folder = nil
            self.root = nil
            items = []
            selection = nil
            refresh()
        }
    }

    func activate(_ entry: DeviceFileEntry) {
        if entry.isDirectory {
            enter(entry.path)
        } else if entry.kind == .file {
            if dirty && opened?.path != entry.path {
                confirmingOpen = entry
            } else {
                open(entry)
            }
        }
    }

    func open(_ entry: DeviceFileEntry) {
        guard let creds = credentials() else { return }
        let (gateway, token) = creds
        opened = entry
        content = nil
        text = ""
        savedText = ""
        openError = nil
        opening = true
        let deviceId = self.deviceId
        Task {
            do {
                let c = try await gateway.deviceFileContent(token: token, deviceId: deviceId, path: entry.path)
                guard opened?.path == entry.path else { return }
                content = c
                if c.isText {
                    text = c.content
                    savedText = c.content
                }
            } catch {
                guard opened?.path == entry.path else { return }
                openError = DeviceWorkspace.error(error)
            }
            opening = false
        }
    }

    func closeFile() {
        opened = nil
        content = nil
        text = ""
        savedText = ""
        openError = nil
    }

    func save() {
        guard canEdit, let entry = opened, let c = content, c.isText, !busy, let creds = credentials() else { return }
        let (gateway, token) = creds
        let sent = text
        busy = true
        let deviceId = self.deviceId
        Task {
            defer { busy = false }
            do {
                try await gateway.saveDeviceFile(token: token, deviceId: deviceId, path: entry.path,
                                                 data: Data(sent.utf8), expectedSha256: c.sha256)
                // The saved file's new hash, for the next save.
                let fresh = try? await gateway.deviceFileContent(token: token, deviceId: deviceId, path: entry.path)
                if opened?.path == entry.path {
                    content = fresh ?? DeviceFileContent(encoding: "utf8", content: sent, size: UInt64(sent.utf8.count), sha256: nil)
                    savedText = sent
                }
                message = .init(text: L.f("{0} kaydedildi.", entry.name), kind: .success)
                await load()
            } catch {
                message = .init(text: DeviceWorkspace.error(error), kind: .error)
            }
        }
    }

    func askName(_ action: DeviceFileNameAction) {
        guard canEdit, folder != nil else { return }
        if case .rename(let entry) = action { name = entry.name } else { name = "" }
        naming = action
    }

    func confirmName() {
        guard let action = naming, let folder, let creds = credentials() else { return }
        let (gateway, token) = creds
        naming = nil
        guard let clean = DeviceFiles.validName(name) else {
            message = .init(text: L.t("Ad geçersiz."), kind: .error)
            return
        }
        let deviceId = self.deviceId
        busy = true
        Task {
            defer { busy = false }
            do {
                switch action {
                case .newFolder:
                    try await gateway.makeDeviceFolder(token: token, deviceId: deviceId, path: DeviceFiles.join(folder, clean))
                case .newFile:
                    let path = DeviceFiles.join(folder, clean)
                    try await gateway.saveDeviceFile(token: token, deviceId: deviceId, path: path, data: Data(), expectedSha256: nil)
                    await load()
                    open(DeviceFileEntry(name: clean, path: path, kind: .file, size: 0))
                    return
                case .rename(let entry):
                    let destination = DeviceFiles.join(folder, clean)
                    try await gateway.moveDeviceFile(token: token, deviceId: deviceId, source: entry.path, destination: destination)
                    if opened?.path == entry.path { closeFile() }
                }
            } catch {
                message = .init(text: DeviceWorkspace.error(error), kind: .error)
            }
            await load()
        }
    }

    func askDelete(_ entry: DeviceFileEntry) {
        guard canDelete, folder != nil else { return }
        confirmingDelete = entry
    }

    func delete(_ entry: DeviceFileEntry) {
        guard let creds = credentials() else { return }
        let (gateway, token) = creds
        let deviceId = self.deviceId
        busy = true
        Task {
            defer { busy = false }
            do {
                try await gateway.deleteDeviceFile(token: token, deviceId: deviceId, path: entry.path, recursive: entry.isDirectory)
                if let opened, DeviceFiles.isWithin(opened.path, root: entry.path) { closeFile() }
                message = .init(text: L.f("{0} silindi.", entry.name), kind: .success)
            } catch {
                message = .init(text: DeviceWorkspace.error(error), kind: .error)
            }
            await load()
        }
    }

    /// Saves the file on this Mac (the opened one as it was read, else read now).
    func download(_ entry: DeviceFileEntry) {
        guard entry.kind == .file, let creds = credentials() else { return }
        let (gateway, token) = creds
        let deviceId = self.deviceId
        let known = opened?.path == entry.path ? content : nil
        Task {
            let data: Data
            if let known {
                data = known.data
            } else {
                busy = true
                defer { busy = false }
                do {
                    data = try await gateway.deviceFileContent(token: token, deviceId: deviceId, path: entry.path).data
                } catch {
                    message = .init(text: DeviceWorkspace.error(error), kind: .error)
                    return
                }
            }
            let panel = NSSavePanel()
            panel.nameFieldStringValue = entry.name
            panel.canCreateDirectories = true
            guard panel.runModal() == .OK, let url = panel.url else { return }
            do {
                try data.write(to: url, options: .atomic)
                message = .init(text: L.f("{0} kaydedildi.", url.lastPathComponent), kind: .success)
            } catch {
                message = .init(text: error.localizedDescription, kind: .error)
            }
        }
    }
}

// MARK: - view

struct DeviceFilesView: View {
    @ObservedObject var model: DeviceFilesModel

    var body: some View {
        HSplitView {
            VStack(alignment: .leading, spacing: 8) {
                header
                if let m = model.message {
                    ServerNotice(title: nil, text: m.text, kind: m.kind, onClose: { model.message = nil })
                }
                if let error = model.loadError {
                    ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yenile"), action: { model.refresh() })
                }
                if model.roots != nil && !model.writesOn {
                    ServerNotice(title: nil, text: DeviceFiles.writesOffText, kind: .info)
                }
                DeviceFileList(model: model)
            }
            .padding(12)
            .frame(minWidth: 360, idealWidth: 420, maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            DeviceFileEditor(model: model)
                .frame(minWidth: 320, maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .frame(minWidth: 700, minHeight: 420)
        .navigationTitle(DeviceFiles.title(device: model.deviceName))
        .alert(model.naming?.title ?? "",
               isPresented: Binding(get: { model.naming != nil }, set: { if !$0 { model.naming = nil } })) {
            TextField(L.t("Ad"), text: $model.name)
            Button(L.t("Tamam")) { model.confirmName() }
            Button(L.t("Vazgeç"), role: .cancel) {}
        }
        .confirmationDialog(model.confirmingDelete.map { DeviceFiles.deleteQuestion($0) } ?? "",
                            isPresented: Binding(get: { model.confirmingDelete != nil }, set: { if !$0 { model.confirmingDelete = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirmingDelete) { entry in
            Button(L.t("Sil"), role: .destructive) { model.delete(entry) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        }
        .confirmationDialog(L.t("Kaydedilmemiş değişiklikler kaybolsun mu?"),
                            isPresented: Binding(get: { model.confirmingOpen != nil }, set: { if !$0 { model.confirmingOpen = nil } }),
                            titleVisibility: .visible,
                            presenting: model.confirmingOpen) { entry in
            Button(L.t("Değişiklikleri at"), role: .destructive) { model.open(entry) }
            Button(L.t("Vazgeç"), role: .cancel) {}
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(L.t("Dosyalar")).font(.title.weight(.semibold)).lineLimit(1)
                Text(model.deviceName).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 8)
                if model.loading || model.busy { ProgressView().controlSize(.small) }
            }
            HStack(spacing: 6) {
                Button { model.up() } label: { Label(L.t("Üst klasör"), icon: .arrowUp) }
                    .labelStyle(.iconOnly)
                    .help(L.t("Üst klasör"))
                    .disabled(model.folder == nil)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 2) {
                        if model.folder == nil {
                            Text(L.t("İzin verilen klasörler")).foregroundStyle(.secondary)
                        }
                        ForEach(Array(model.crumbs.enumerated()), id: \.offset) { index, crumb in
                            if index > 0 { Text("›").foregroundStyle(.secondary) }
                            Button(crumb.name) { model.enter(crumb.path) }
                                .buttonStyle(.plain)
                                .fontWeight(index == model.crumbs.count - 1 ? Font.Weight.semibold : Font.Weight.regular)
                                .lineLimit(1)
                        }
                    }
                    .font(.callout.monospaced())
                }
            }
            HStack(spacing: 8) {
                if model.canEdit && model.folder != nil {
                    Button { model.askName(.newFolder) } label: { Label(L.t("Yeni klasör"), icon: .folderAdd) }
                    Button { model.askName(.newFile) } label: { Label(L.t("Yeni dosya"), icon: .add) }
                }
                Spacer(minLength: 0)
                Button { model.refresh() } label: { Label(L.t("Yenile"), icon: .refresh) }
                    .disabled(model.loading)
            }
            .disabled(model.busy)
        }
    }
}

private struct DeviceFileList: View {
    @ObservedObject var model: DeviceFilesModel

    var body: some View {
        let rows = model.rows
        if model.roots == nil && model.loadError == nil {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(L.t("Klasörler okunuyor…")).foregroundStyle(.secondary)
            }
            .padding()
            Spacer()
        } else if rows.isEmpty && !model.loading {
            Text(model.folder == nil ? L.t("Bu cihazda izin verilen klasör yok.") : L.t("Bu klasör boş."))
                .foregroundStyle(.secondary).padding()
            Spacer()
        } else {
            List(selection: $model.selection) {
                ForEach(rows) { entry in
                    DeviceFileRow(entry: entry, isRoot: model.folder == nil).tag(entry.path)
                }
            }
            .listStyle(.inset)
            .contextMenu(forSelectionType: String.self) { paths in
                if let path = paths.first, let entry = rows.first(where: { $0.path == path }) {
                    menu(entry)
                }
            } primaryAction: { paths in
                if let path = paths.first, let entry = rows.first(where: { $0.path == path }) {
                    model.activate(entry)
                }
            }
        }
    }

    @ViewBuilder
    private func menu(_ entry: DeviceFileEntry) -> some View {
        Button(L.t("Aç")) { model.activate(entry) }
        if entry.kind == .file {
            Button(L.t("Bu Mac'e kaydet…")) { model.download(entry) }
        }
        if model.folder != nil {
            if model.canEdit {
                Divider()
                Button(L.t("Yeniden adlandır…")) { model.askName(.rename(entry)) }
            }
            if model.canDelete {
                Button(L.t("Sil…"), role: .destructive) { model.askDelete(entry) }
            }
        }
    }
}

private struct DeviceFileRow: View {
    let entry: DeviceFileEntry
    let isRoot: Bool

    var body: some View {
        HStack(spacing: 8) {
            WCIcon(entry.isDirectory ? .folder : .file)
                .foregroundStyle(entry.isDirectory ? Color.accentColor : Color.secondary)
            Text(entry.name)
                .font(isRoot ? Font.body.monospaced() : Font.body)
                .lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 8)
            Text(DeviceFiles.sizeText(entry)).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
        }
        .padding(.vertical, 1)
        .help(entry.path)
    }
}

private struct DeviceFileEditor: View {
    @ObservedObject var model: DeviceFilesModel

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let entry = model.opened {
                HStack(spacing: 8) {
                    Text(entry.name).font(.headline).lineLimit(1).truncationMode(.middle).help(entry.path)
                    if model.dirty { Text("●").foregroundStyle(.orange).help(L.t("Kaydedilmemiş değişiklikler var.")) }
                    Spacer(minLength: 8)
                    if model.opening { ProgressView().controlSize(.small) }
                    if model.content != nil {
                        Button(L.t("Bu Mac'e kaydet…")) { model.download(entry) }
                    }
                    if model.content?.isText == true && model.canEdit {
                        Button(L.t("Kaydet")) { model.save() }
                            .keyboardShortcut("s", modifiers: .command)
                            .disabled(!model.dirty || model.busy)
                    }
                    Button { model.closeFile() } label: { Label(L.t("Kapat"), icon: .close) }
                        .labelStyle(.iconOnly)
                        .help(L.t("Kapat"))
                }
                if let error = model.openError {
                    ServerNotice(title: nil, text: error, kind: .error, actionTitle: L.t("Yeniden dene"), action: { model.open(entry) })
                }
                if let content = model.content {
                    if content.isText {
                        TextEditor(text: $model.text)
                            .font(.system(.body, design: .monospaced))
                            .disabled(!model.canEdit)
                            .border(Color.primary.opacity(0.12))
                        if !model.canEdit {
                            Text(model.writesOn ? L.t("Dosya kaydetmek için operatör ya da üstü bir rol gerekir.") : DeviceFiles.writesOffText)
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    } else {
                        Text(DeviceFiles.binaryText).foregroundStyle(.secondary)
                        Spacer()
                    }
                } else {
                    Spacer()
                }
            } else {
                Text(L.t("Açmak için bir dosya seç.")).foregroundStyle(.secondary)
                Spacer()
            }
        }
        .padding(12)
    }
}
