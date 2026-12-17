import Foundation

/// The account's agent devices in the Servers list ("Agent ile bağlı"): the
/// machines connected through the WECOMMANDER agent, next to the saved SSH
/// hosts. Their terminal and files open in the app (DeviceWorkspace.swift); a
/// device can also be saved as an SSH host with its name and address filled in.
/// Same rules as center-windows/Core/AgentDevices.cs.
public enum AgentDevices {
    /// Not revoked, matching the search (name, host name, platform); online first, then by name.
    public static func visible(_ devices: [Device], query: String) -> [Device] {
        let q = query.trimmingCharacters(in: .whitespaces)
        return devices
            .filter { $0.revokedAt == nil }
            .filter { d in
                q.isEmpty
                    || d.name.localizedCaseInsensitiveContains(q)
                    || (d.hostname ?? "").localizedCaseInsensitiveContains(q)
                    || platformName(d.platform).localizedCaseInsensitiveContains(q)
            }
            .sorted { a, b in
                if a.online != b.online { return a.online }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
    }

    /// The logo of a device's operating system (Windows, Apple, Linux's Tux); nil when unknown.
    public static func platformIcon(_ platform: String?) -> WCIconName? {
        switch platformName(platform) {
        case "Windows": return .osWindows
        case "macOS": return .osApple
        case "Linux": return .osLinux
        default: return nil
        }
    }

    public static func platformName(_ platform: String?) -> String {
        let p = (platform ?? "").lowercased()
        // "darwin" contains "win": macOS is checked first.
        if p.contains("mac") || p.contains("darwin") { return "macOS" }
        if p.contains("win") { return "Windows" }
        if p.contains("linux") { return "Linux" }
        return platform ?? ""
    }

    /// The address to prefill when saving the device as an SSH host: its host name, else its name.
    public static func address(_ device: Device) -> String {
        let h = (device.hostname ?? "").trimmingCharacters(in: .whitespaces)
        return h.isEmpty ? device.name.trimmingCharacters(in: .whitespaces) : h
    }

    /// A saved SSH/Mosh host already points at this device (address, short name or label equals its name or host name).
    public static func hasSavedHost(_ device: Device, hosts: [CoreHost]) -> Bool {
        var names = Set<String>()
        for raw in [device.name, device.hostname ?? ""] {
            let n = raw.trimmingCharacters(in: .whitespaces)
            guard !n.isEmpty else { continue }
            names.insert(n.lowercased())
            names.insert(short(n).lowercased())
        }
        return hosts.filter(\.isSsh).contains { h in
            [h.host ?? "", h.label].contains { raw in
                let v = raw.trimmingCharacters(in: .whitespaces)
                return !v.isEmpty && (names.contains(v.lowercased()) || names.contains(short(v).lowercased()))
            }
        }
    }

    private static func short(_ name: String) -> String {
        guard let dot = name.firstIndex(of: "."), dot != name.startIndex, !(name.first?.isNumber ?? false) else { return name }
        return String(name[..<dot])
    }
}
