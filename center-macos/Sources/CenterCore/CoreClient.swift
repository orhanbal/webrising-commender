import Foundation

// Starts local processes: macOS only (the iPhone app shares the rest of CenterCore).
#if os(macOS)

/// Talks to `wecommander-core`, the shared Rust app core (saved hosts,
/// keyring, SSH terminals, SFTP, tunnels), over its JSON-lines protocol
/// (docs/CORE_PROTOCOL.md). One process per app; requests run concurrently
/// and are matched by id; events arrive through `onEvent`.
public final class CoreClient: @unchecked Sendable {
    public enum Failure: LocalizedError, Equatable {
        case stopped
        case core(String)
        case badReply

        public var errorDescription: String? {
            switch self {
            case .stopped: return L.t("Uygulama çekirdeği çalışmıyor.")
            case .core(let text): return CoreText.turkish(text)
            case .badReply: return L.t("Uygulama çekirdeğinden beklenmeyen yanıt.")
            }
        }
    }

    /// Event name and its `data` (a JSON object, decoded with `JSONSerialization`).
    public var onEvent: (@Sendable (String, Any?) -> Void)?
    public private(set) var info: [String: Any] = [:]

    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let lock = NSLock()
    private var nextID = 0
    private var waiting: [Int: CheckedContinuation<Any?, Error>] = [:]
    private var buffer = Data()
    private var running = true

    /// Starts the core. `executable` is normally `Contents/MacOS/wecommander-core`.
    public init(executable: URL, dataDirectory: URL, keyringService: String = "app.wecommander") throws {
        try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
        process.executableURL = executable
        process.arguments = ["--data-dir", dataDirectory.path, "--keyring-service", keyringService]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            self?.receive(handle.availableData)
        }
        process.terminationHandler = { [weak self] _ in self?.stopAll() }
        try process.run()
    }

    deinit { stop() }

    public func stop() {
        lock.lock()
        let wasRunning = running
        running = false
        lock.unlock()
        guard wasRunning else { return }
        try? input.fileHandleForWriting.close()
        if process.isRunning { process.terminate() }
        stopAll()
    }

    /// Calls `method`; returns the JSON `result` (nil for `null`).
    @discardableResult
    public func call(_ method: String, _ params: [String: Any] = [:]) async throws -> Any? {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Any?, Error>) in
            lock.lock()
            guard running else {
                lock.unlock()
                continuation.resume(throwing: Failure.stopped)
                return
            }
            nextID += 1
            let id = nextID
            waiting[id] = continuation
            lock.unlock()
            let message: [String: Any] = ["id": id, "method": method, "params": params]
            guard var line = try? JSONSerialization.data(withJSONObject: message) else {
                finish(id, .failure(Failure.badReply))
                return
            }
            line.append(0x0A)
            do {
                try input.fileHandleForWriting.write(contentsOf: line)
            } catch {
                finish(id, .failure(Failure.stopped))
            }
        }
    }

    /// Calls `method` and decodes its result.
    public func call<T: Decodable>(_ method: String, _ params: [String: Any] = [:], as type: T.Type) async throws -> T {
        let result = try await call(method, params)
        let data = try JSONSerialization.data(withJSONObject: result ?? NSNull(), options: [.fragmentsAllowed])
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw Failure.badReply
        }
    }

    // MARK: - reading

    private func receive(_ data: Data) {
        if data.isEmpty { return }
        var lines: [Data] = []
        lock.lock()
        buffer.append(data)
        while let newline = buffer.firstIndex(of: 0x0A) {
            lines.append(buffer.subdata(in: buffer.startIndex..<newline))
            buffer.removeSubrange(buffer.startIndex...newline)
        }
        lock.unlock()
        lines.forEach(handle)
    }

    func handle(_ line: Data) {
        guard let object = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        if let event = object["event"] as? String {
            let data = object["data"]
            if event == "ready", let info = data as? [String: Any] {
                lock.lock(); self.info = info; lock.unlock()
            }
            onEvent?(event, data is NSNull ? nil : data)
            return
        }
        guard let id = (object["id"] as? NSNumber)?.intValue else { return }
        if let error = object["error"] as? String {
            finish(id, .failure(Failure.core(error)))
        } else {
            let result = object["result"]
            finish(id, .success(result is NSNull ? nil : result))
        }
    }

    private func finish(_ id: Int, _ result: Result<Any?, Error>) {
        lock.lock()
        let continuation = waiting.removeValue(forKey: id)
        lock.unlock()
        continuation?.resume(with: result)
    }

    private func stopAll() {
        lock.lock()
        running = false
        let all = waiting
        waiting.removeAll()
        lock.unlock()
        all.values.forEach { $0.resume(throwing: Failure.stopped) }
    }
}

// MARK: - Models (docs/CORE_PROTOCOL.md)

public struct CoreHost: Decodable, Identifiable, Equatable, Hashable {
    public let id: String
    public let label: String
    public let target: String
    public let authKind: String
    public let savedSecret: Bool
    public let keyPath: String?
    public let jumpId: String?
    public let trustedKey: String?
    public let group: String?
    public let user: String?
    public let host: String?
    public let port: Int?
    public let keyId: String?
    public let startupCommand: String?
    public let env: [String: String]?
    public let agentForwarding: Bool?
    public let identityId: String?
    public let team: Bool?
    /// "ssh", "telnet", "serial" or "mosh".
    public let `protocol`: String?
    public let serial: SerialSettings?
    /// Terminals of this host are written to the logs folder.
    public let sessionLog: Bool?
    /// Which AI may use this host (Hybrid Access); nil from an older core = all off.
    public let aiAccess: AiAccess?

    /// Logs in with SSH (SSH and Mosh hosts); Telnet and serial hosts open straight away.
    public var isSsh: Bool { ["ssh", "mosh"].contains(`protocol` ?? "ssh") }

    /// Hosts without a group are listed under this name.
    public static var noGroup: String { L.t("Gruplanmamış") }
    public var groupName: String {
        let g = (group ?? "").trimmingCharacters(in: .whitespaces)
        return g.isEmpty ? CoreHost.noGroup : g
    }
}

/// A serial port and its line settings.
public struct SerialSettings: Codable, Equatable, Hashable {
    public var device: String
    public var baud: Int
    public var dataBits: Int
    public var parity: String
    public var stopBits: Int
    public var flow: String
    public init(device: String, baud: Int, dataBits: Int = 8, parity: String = "none", stopBits: Int = 1, flow: String = "none") {
        self.device = device; self.baud = baud; self.dataBits = dataBits
        self.parity = parity; self.stopBits = stopBits; self.flow = flow
    }
}

public struct KnownHost: Decodable, Identifiable, Equatable, Hashable {
    public let target: String
    public let fingerprint: String
    public let labels: [String]
    public var id: String { target }
}

/// A key made or imported in the app; the private half is in the Keychain.
public struct KeyMeta: Decodable, Identifiable, Equatable, Hashable {
    public let id: String
    public let label: String
    public let algorithm: String
    public let fingerprint: String
    public let publicKey: String
    public let created: Int64
}

public struct Snippet: Decodable, Identifiable, Equatable, Hashable {
    public let id: String
    public let label: String
    public let command: String
    public let team: Bool?
}

public struct HistoryEntry: Decodable, Identifiable, Equatable, Hashable {
    public let hostId: String
    public let label: String
    public let target: String
    public let at: Int64
    public var id: String { "\(hostId)@\(at)" }
    public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
}

public struct ConnectResult: Decodable, Equatable {
    public let status: String
    public let sessionId: String?
    public let fingerprint: String?
    public let algorithm: String?
    public let trusted: String?
    public let output: String?

    public var needsHostKeyApproval: Bool { status == "hostKeyUnknown" || status == "hostKeyChanged" }
}

public struct RemoteEntry: Decodable, Identifiable, Equatable, Hashable {
    public let name: String
    public let path: String
    public let kind: String
    public let size: UInt64
    public let modified: UInt64?
    public let permissions: String
    public var id: String { path }
    public var isFolder: Bool { kind == "dir" }
}

public struct RemoteListing: Decodable, Equatable {
    public let path: String
    public let parent: String
    public let entries: [RemoteEntry]
}

public struct ForwardInfo: Decodable, Equatable, Hashable {
    public let local: String
    public let remote: String
    /// What `forward.stop` takes (older cores: the local address).
    public let id: String?
    /// local (ssh -L), remote (ssh -R) or dynamic (ssh -D, SOCKS5).
    public let kind: String?
    public var stopId: String { id ?? local }
}

/// A user name with a key or password, shared by many hosts.
public struct Identity: Decodable, Identifiable, Equatable, Hashable {
    public let id: String
    public let label: String
    public let user: String
    public let authKind: String
    public let keyId: String?
}

/// Counts from a backup import.
public struct ImportSummary: Decodable, Equatable {
    public let hosts: Int
    public let snippets: Int
    public let knownHosts: Int
    public let skipped: Int
}

public struct SavedTunnel: Decodable, Identifiable, Equatable, Hashable {
    public let hostId: String
    public let hostLabel: String
    public let index: Int
    public let local: String
    public let remote: String
    public let running: Bool
    public let kind: String?
    public var id: String { "\(hostId)#\(index)" }
}

public struct ImportResult: Decodable, Equatable {
    public let added: Int
    public let skipped: Int
    public let hosts: [CoreHost]
}

/// Turkish texts for the core's English error prefixes.
public enum CoreText {
    public static func turkish(_ text: String) -> String {
        if let ai = AiAccessText.error(text) { return ai }
        if text.contains("no saved credential") { return L.t("Bu sunucu için kayıtlı giriş bilgisi yok; bir kez gir.") }
        if text.contains("authentication failed") {
            guard let r = text.range(of: "server accepts:") else { return L.t("Giriş reddedildi. Anahtarı veya parolayı kontrol et.") }
            let methods = text[r.upperBound...].trimmingCharacters(in: CharacterSet(charactersIn: " )")).split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            if methods.contains("publickey"), !methods.contains("password"), !methods.contains("keyboard-interactive") {
                return L.t("Giriş reddedildi. Bu sunucu parolayla girişi kabul etmiyor, yalnız SSH anahtarı kabul ediyor. Anahtarlar'dan bir anahtar oluştur, genel anahtarını sunucudaki ~/.ssh/authorized_keys dosyasına ekle, sonra sunucuyu düzenleyip o anahtarı seç. (root için Ubuntu varsayılan olarak parolayla girişi kapatır.)")
            }
            return L.t("Giriş reddedildi; kullanıcı adı, parola ya da anahtar yanlış. Sunucunun kabul ettiği yöntemler: ") + methods.joined(separator: ", ") + "."
        }
        if text.contains("private key could not be used") { return L.t("Özel anahtar okunamadı (biçim veya anahtar parolası yanlış).") }
        if text.contains("work only on SSH terminals") { return L.t("Dosyalar ve tüneller yalnız SSH bağlantılarında kullanılabilir.") }
        if text.hasPrefix("telnet: could not connect") { return L.t("Telnet bağlantısı kurulamadı; adresi ve portu kontrol et.") }
        if text.contains("not available in this version") { return L.t("Bu bağlantı türü bu sürümde henüz yok.") }
        if text.contains("mosh-server is not installed") { return L.t("Sunucuda mosh-server kurulu değil. Ubuntu/Debian'da: sudo apt install mosh") }
        if text.contains("mosh does not work through a jump host") { return L.t("Mosh atlama sunucusu üzerinden çalışmaz; bu sunucu için SSH kullan.") }
        if text.hasPrefix("mosh-server did not start") { return L.t("Sunucuda mosh-server başlatılamadı: ") + text.dropFirst("mosh-server did not start:".count).trimmingCharacters(in: .whitespaces) }
        if text.hasPrefix("mosh: ") { return L.t("Mosh için sunucuya UDP ile ulaşılamadı. Güvenlik duvarında UDP 60000-61000 açık olmalı.") }
        if text.hasPrefix("serial: could not open") { return L.t("Seri port açılamadı. Kablonun takılı olduğunu ve portu başka bir programın kullanmadığını kontrol et.") }
        if text.contains("invalid serial line settings") { return L.t("Seri port ayarları geçersiz (hız, veri bitleri, eşlik ya da durdurma bitleri).") }
        if text.contains("invalid serial port") || text.contains("serial port settings are missing") { return L.t("Seri portu seç ya da yaz (ör. /dev/cu.usbserial).") }
        if text.contains("timed out") { return L.t("Sunucuya ulaşılamadı (zaman aşımı). Sunucu kapalı olabilir ya da kısa sürede çok sayıda başarısız giriş yüzünden bu bilgisayarı geçici olarak engellemiş olabilir (ör. fail2ban); birkaç dakika sonra tekrar dene.") }
        if text.contains("did not start SFTP") { return L.t("Bu sunucu SFTP'yi açmadı (sshd_config içinde 'Subsystem sftp' olmalı).") }
        if text.hasPrefix("key file ") { return L.t("Anahtar dosyası okunamadı: ") + text.dropFirst("key file ".count) }
        if text.hasPrefix("jump host ") { return L.t("Atlama sunucusu: ") + text.dropFirst("jump host ".count) }
        if text.hasPrefix("cannot listen on") { return L.t("Port dinlenemiyor: ") + text.dropFirst("cannot listen on".count) }
        if text.hasPrefix("connection failed: ") { return L.t("Bağlanılamadı: ") + text.dropFirst("connection failed: ".count) }
        if text.hasPrefix("ssh error: server refused the remote forward") { return L.t("Sunucu uzak tüneli reddetti (sshd_config içinde AllowTcpForwarding açık olmalı; port kullanımda olabilir).") }
        if text.contains("a saved tunnel needs a fixed local port") { return L.t("Kaydedilen tünel için sabit bir yerel port gir.") }
        if text.contains("a saved tunnel needs a fixed server port") { return L.t("Kaydedilen uzak tünel için sabit bir sunucu portu gir.") }
        if text.contains("the port on this computer is required") { return L.t("Bu Mac'teki servis portunu gir.") }
        if text.contains("remote host and port are required") { return L.t("Uzak adres ve port gerekli.") }
        if text.contains("is already used by a saved tunnel") { return L.t("Bu yerel port başka bir kayıtlı tünelde kullanılıyor.") }
        if text.hasPrefix("invalid variable name: ") { return L.t("Geçersiz ortam değişkeni adı: ") + text.dropFirst("invalid variable name: ".count) }
        if text.contains("not a WECOMMANDER backup file") { return L.t("Bu dosya bir WECOMMANDER yedeği değil.") }
        if text.contains("made by a newer version") { return L.t("Bu yedek daha yeni bir sürümle alınmış; önce uygulamayı güncelle.") }
        if text.contains("identity needs a valid user name") { return L.t("Kimlik için geçerli bir kullanıcı adı gir.") }
        if text.contains("choose a key for this identity") { return L.t("Bu kimlik için bir anahtar seç (Anahtarlar sayfasından oluşturabilirsin).") }
        if text == "terminal closed" { return L.t("Terminal kapalı.") }
        if text.contains("does not have the team key yet") { return L.t("Bu uygulamada ekip anahtarı henüz yok; ekipten biri uygulamasını açınca gelir.") }
        if text == "wrong sync passphrase" { return L.t("Eşitleme parolası yanlış (diğer bilgisayarda belirlediğin parolayı gir).") }
        if text.contains("sync passphrase needs at least 8") { return L.t("Eşitleme parolası en az 8 karakter olmalı.") }
        if text.contains("sync passphrase was changed on another computer") { return L.t("Eşitleme parolası başka bir bilgisayarda değiştirildi; yeni parolayı gir.") }
        if text.contains("synced by a newer version") { return L.t("Kütüphane daha yeni bir sürümle eşitlenmiş; önce uygulamayı güncelle.") }
        return text
    }
}

#endif
