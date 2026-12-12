using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Ağ ve güvenlik screen (read-only): a device's or a shared SSH server's
// listening ports and firewall (GET /api/devices/{id}/network or
// /api/ssh-targets/{target_id}/network → {ports, firewall}, each part either
// its reply or {error}) and its security summary (GET …/security → {checks,
// generatedAt}). The window is App/DeviceNetworkWindow.cs; reading, the
// exposed filter, the check titles, the colours and the error texts are here
// and tested (as Core/DeviceServices.cs).

/// <summary>One listening socket. <paramref name="Exposed"/>: bound to a non-loopback address.</summary>
public sealed record ListeningPort(string Proto, string Address, int Port, bool Exposed, int? Pid, string? Process, string? User);

/// <summary>The ports part. <paramref name="Partial"/>: some owning processes could not be read (the note says why).</summary>
public sealed record PortList(IReadOnlyList<ListeningPort> Ports, bool Partial, string? Note)
{
    public int ExposedCount => Ports.Count(p => p.Exposed);
}

/// <summary>A Windows firewall profile (Domain / Private / Public).</summary>
/// <param name="DefaultInbound">"allow", "block", or null when not said.</param>
public sealed record FirewallProfile(string Name, bool Enabled, string? DefaultInbound);

/// <summary>The firewall part. <paramref name="Active"/> null: not known (the error says why).</summary>
public sealed record FirewallStatus(bool? Active, string? Product, string Summary, IReadOnlyList<FirewallProfile> Profiles, int? Rules, string? Error);

/// <summary>The network reply: each part, or why it could not be read (the other part still shows).</summary>
public sealed record NetworkReport(PortList? Ports, string? PortsError, FirewallStatus? Firewall, string? FirewallError);

public enum SecurityStatus { Ok, Warn, Critical, Unknown }

/// <summary>One security check: <paramref name="Title"/> is the machine's (English) title, shown when the id is not known.</summary>
public sealed record SecurityCheck(string Id, SecurityStatus Status, string Title, string Detail);

public sealed record SecuritySummary(IReadOnlyList<SecurityCheck> Checks, DateTimeOffset? GeneratedAt);

public static class DeviceNetwork
{
    // ---- reading ----

    /// <summary>Reads {ports, firewall}; a part that is missing or {error} becomes its error. Null when the reply is not an object.</summary>
    public static NetworkReport? ParseNetwork(JsonNode? node)
    {
        if (node is not JsonObject root) return null;
        if (root["data"] is JsonObject data && root["ports"] is null && root["firewall"] is null) root = data;
        PortList? ports = null;
        string? portsError = null;
        if (ParsePorts(root["ports"]) is { } p) ports = p;
        else portsError = PartError(root["ports"]);
        FirewallStatus? firewall = null;
        string? firewallError = null;
        if (ParseFirewall(root["firewall"]) is { } f) firewall = f;
        else firewallError = PartError(root["firewall"]);
        return new NetworkReport(ports, portsError, firewall, firewallError);
    }

    /// <summary>The listening_ports reply; null when it has no <c>ports</c> list (a failed part).</summary>
    public static PortList? ParsePorts(JsonNode? node)
    {
        if (node is not JsonObject o || o["ports"] is not JsonArray items) return null;
        var list = new List<ListeningPort>(items.Count);
        foreach (var entry in items)
        {
            if (entry is not JsonObject e) continue;
            var port = Number(e["port"]) is { } n && n >= 0 && n <= 65535 ? (int)n : -1;
            if (port < 0) continue;
            var proto = (Text(e["proto"]) ?? "").Trim().ToLowerInvariant();
            var address = (Text(e["address"]) ?? "").Trim();
            var exposed = Bool(e["exposed"]) ?? !IsLoopback(address);
            var pid = Number(e["pid"]) is { } pd && pd > 0 ? (int)Math.Min(pd, int.MaxValue) : (int?)null;
            list.Add(new ListeningPort(proto, address, port, exposed, pid, Blank(Text(e["process"])), Blank(Text(e["user"]))));
        }
        return new PortList(Sort(list), Bool(o["partial"]) == true, Blank(Text(o["note"])));
    }

    /// <summary>The firewall_status reply; null when it is a bare {error} (a failed part) or not an object.</summary>
    public static FirewallStatus? ParseFirewall(JsonNode? node)
    {
        if (node is not JsonObject o) return null;
        var hasStatus = o.ContainsKey("active") || o.ContainsKey("summary") || o.ContainsKey("product") || o.ContainsKey("profiles");
        if (!hasStatus) return null;
        var profiles = new List<FirewallProfile>();
        if (o["profiles"] is JsonArray ps)
            foreach (var entry in ps)
                if (entry is JsonObject p && Blank(Text(p["name"])) is { } name)
                {
                    var inbound = (Text(p["defaultInbound"]) ?? "").Trim().ToLowerInvariant();
                    profiles.Add(new FirewallProfile(name, Bool(p["enabled"]) == true, inbound is "allow" or "block" ? inbound : null));
                }
        var rules = Number(o["rules"]) is { } r && r >= 0 ? (int)Math.Min(r, int.MaxValue) : (int?)null;
        return new FirewallStatus(Bool(o["active"]), Blank(Text(o["product"]))?.ToLowerInvariant(), (Text(o["summary"]) ?? "").Trim(), profiles, rules, Blank(Text(o["error"])));
    }

    /// <summary>Reads {checks, generatedAt}; a check without an id is left out. Null when it has no <c>checks</c> list.</summary>
    public static SecuritySummary? ParseSecurity(JsonNode? node)
    {
        if (node is not JsonObject root) return null;
        if (root["data"] is JsonObject data && root["checks"] is null) root = data;
        if (root["checks"] is not JsonArray items) return null;
        var list = new List<SecurityCheck>(items.Count);
        foreach (var entry in items)
        {
            if (entry is not JsonObject c || Blank(Text(c["id"])) is not { } id) continue;
            list.Add(new SecurityCheck(id, ParseStatus(Text(c["status"])), (Text(c["title"]) ?? "").Trim(), (Text(c["detail"]) ?? "").Trim()));
        }
        return new SecuritySummary(list, Time(root["generatedAt"]));
    }

    /// <summary>"ok" / "warn" / "critical"; anything else (and "warning", "error" as their synonyms) as said.</summary>
    public static SecurityStatus ParseStatus(string? status) => (status ?? "").Trim().ToLowerInvariant() switch
    {
        "ok" or "pass" or "passed" => SecurityStatus.Ok,
        "warn" or "warning" => SecurityStatus.Warn,
        "critical" or "crit" or "error" or "fail" or "failed" => SecurityStatus.Critical,
        _ => SecurityStatus.Unknown,
    };

    /// <summary>A part that came back as {error}: its message, else its code (said in words when known).</summary>
    private static string PartError(JsonNode? node)
    {
        if (node is JsonObject o)
        {
            if (Blank(Text(o["message"])) is { } message) return message;
            if (Blank(Text(o["error"])) is { } code) return CodeText(code);
        }
        if (Blank(Text(node)) is { } bare) return CodeText(bare);
        return L.T("Okunamadı.");
    }

    /// <summary>Loopback: 127.x, ::1, localhost (the machine itself only).</summary>
    public static bool IsLoopback(string address)
    {
        var a = address.Trim().Trim('[', ']');
        return a.StartsWith("127.", StringComparison.Ordinal) || a == "::1" || a.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || a.StartsWith("::ffff:127.", StringComparison.OrdinalIgnoreCase);
    }

    // ---- filter and order ----

    /// <summary>By port, then tcp before udp, then address.</summary>
    public static List<ListeningPort> Sort(IEnumerable<ListeningPort> ports) =>
        ports.OrderBy(p => p.Port).ThenBy(p => p.Proto, StringComparer.Ordinal).ThenBy(p => p.Address, StringComparer.Ordinal).ToList();

    /// <summary>The shown rows: all, or only those reachable from outside ("yalnız dışa açık").</summary>
    public static List<ListeningPort> Visible(IEnumerable<ListeningPort> ports, bool exposedOnly) =>
        Sort(exposedOnly ? ports.Where(p => p.Exposed) : ports);

    /// <summary>Critical first, then warnings, unknown, ok; the machine's order within each.</summary>
    public static List<SecurityCheck> Ordered(IEnumerable<SecurityCheck> checks) =>
        checks.Select((c, i) => (c, i)).OrderBy(x => x.c.Status switch
        {
            SecurityStatus.Critical => 0,
            SecurityStatus.Warn => 1,
            SecurityStatus.Unknown => 2,
            _ => 3,
        }).ThenBy(x => x.i).Select(x => x.c).ToList();

    // ---- texts ----

    /// <summary>"Ağ ve güvenlik — web-01".</summary>
    public static string Title(string name) => L.F("Ağ ve güvenlik — {0}", name);

    public static string MenuText => L.T("Ağ ve güvenlik");

    /// <summary>A check's title in the app's language; the machine's own title for an id not known here, else the id.</summary>
    public static string CheckTitle(SecurityCheck c) => CheckTitle(c.Id, c.Title);

    public static string CheckTitle(string id, string? serverTitle) => id switch
    {
        "reboot_required" => L.T("Bekleyen yeniden başlatma"),
        "updates_pending" => L.T("Bekleyen güncellemeler"),
        "failed_logins_24h" => L.T("Başarısız girişler (24 saat)"),
        "ssh_root_login" => L.T("SSH ile root girişi"),
        "ssh_password_auth" => L.T("SSH parola ile giriş"),
        "local_admins" => L.T("Yerel yöneticiler"),
        "firewall" => L.T("Güvenlik duvarı"),
        "exposed_ports" => L.T("Dışa açık portlar"),
        "tls_certificates" => L.T("TLS sertifikaları"),
        _ => !string.IsNullOrWhiteSpace(serverTitle) ? serverTitle.Trim() : id,
    };

    public static string StatusText(SecurityStatus s) => s switch
    {
        SecurityStatus.Ok => L.T("Sorun yok"),
        SecurityStatus.Warn => L.T("Uyarı"),
        SecurityStatus.Critical => L.T("Kritik"),
        _ => L.T("Bilinmiyor"),
    };

    /// <summary>ok green, warn orange, critical red, unknown grey.</summary>
    public static ContainerTone StatusTone(SecurityStatus s) => s switch
    {
        SecurityStatus.Ok => ContainerTone.Success,
        SecurityStatus.Warn => ContainerTone.Warning,
        SecurityStatus.Critical => ContainerTone.Danger,
        _ => ContainerTone.Neutral,
    };

    /// <summary>"1 kritik · 2 uyarı" (only the counts that are not zero); "Sorun yok" when none.</summary>
    public static string SecurityCounts(IEnumerable<SecurityCheck> checks)
    {
        var all = checks.ToList();
        var critical = all.Count(c => c.Status == SecurityStatus.Critical);
        var warn = all.Count(c => c.Status == SecurityStatus.Warn);
        var parts = new List<string>();
        if (critical > 0) parts.Add(L.F("{0} kritik", critical));
        if (warn > 0) parts.Add(L.F("{0} uyarı", warn));
        return parts.Count == 0 ? L.T("Sorun yok") : string.Join(" · ", parts);
    }

    public static ContainerTone FirewallTone(FirewallStatus f) => f.Active switch
    {
        true => ContainerTone.Success,
        false => ContainerTone.Warning,
        _ => ContainerTone.Neutral,
    };

    public static string FirewallStateText(FirewallStatus f) => f.Active switch
    {
        true => L.T("Etkin"),
        false => L.T("Devre dışı"),
        _ => L.T("Bilinmiyor"),
    };

    /// <summary>The product's name as people know it; null when not said.</summary>
    public static string? ProductName(string? product) => product switch
    {
        null or "" => null,
        "windows" => L.T("Windows Güvenlik Duvarı"),
        "macos-alf" => L.T("macOS uygulama güvenlik duvarı"),
        "ufw" => "ufw",
        "firewalld" => "firewalld",
        "nftables" => "nftables",
        "iptables" => "iptables",
        "pf" => "pf",
        _ => product,
    };

    /// <summary>"Public: etkin · gelen bağlantılar engellenir".</summary>
    public static string ProfileText(FirewallProfile p)
    {
        var text = p.Name + ": " + (p.Enabled ? L.T("etkin") : L.T("kapalı"));
        return p.DefaultInbound switch
        {
            "block" => text + " · " + L.T("gelen bağlantılar engellenir"),
            "allow" => text + " · " + L.T("gelen bağlantılara izin verilir"),
            _ => text,
        };
    }

    /// <summary>"12 kural" when counted.</summary>
    public static string? RulesText(FirewallStatus f) => f.Rules is { } n ? L.F("{0} kural", n) : null;

    /// <summary>"0.0.0.0:22", "[::]:443".</summary>
    public static string Endpoint(ListeningPort p)
    {
        var port = p.Port.ToString(CultureInfo.InvariantCulture);
        if (p.Address.Length == 0) return port;
        return p.Address.Contains(':') && !p.Address.StartsWith('[') ? "[" + p.Address + "]:" + port : p.Address + ":" + port;
    }

    /// <summary>"sshd (812)", "sshd", "PID 812" or "—".</summary>
    public static string ProcessText(ListeningPort p) => (p.Process, p.Pid) switch
    {
        ({ } name, { } pid) => name + " (" + pid.ToString(CultureInfo.InvariantCulture) + ")",
        ({ } name, null) => name,
        (null, { } pid) => "PID " + pid.ToString(CultureInfo.InvariantCulture),
        _ => "—",
    };

    public static string ProtoText(ListeningPort p) => p.Proto.Length == 0 ? "?" : p.Proto.ToUpperInvariant();

    /// <summary>"24 port · 6 dışa açık".</summary>
    public static string PortCounts(PortList list) => L.F("{0} port", list.Ports.Count) + " · " + L.F("{0} dışa açık", list.ExposedCount);

    public static string ExposedBadge => L.T("dışa açık");
    public static string ExposedOnlyText => L.T("Yalnız dışa açık");
    public static string SecurityHeader => L.T("Güvenlik özeti");
    public static string FirewallHeader => L.T("Güvenlik duvarı");
    public static string PortsHeader => L.T("Dinleyen portlar");
    public static string NoPorts => L.T("Dinleyen port yok.");
    public static string NoExposedPorts => L.T("Dışa açık port yok.");
    public static string NoChecks => L.T("Güvenlik kontrolü yok.");
    public static string PartialNote => L.T("Bazı süreçler görülemedi; tam liste için ajan root olarak çalışmalı.");
    public static string ReadOnlyLine => L.T("Yalnızca görüntüleme; buradan bir şey değiştirilmez.");

    /// <summary>"Son okuma: 14:03:12".</summary>
    public static string ReadAt(DateTimeOffset at) => DeviceContainers.ReadAt(at);

    // ---- errors ----

    /// <summary>A code from the machine or the gateway, in words when known.</summary>
    public static string CodeText(string code) => code.Trim() switch
    {
        "agent_update_required" => L.T("Cihazdaki ajan bunu desteklemiyor; ajanı güncelle."),
        "device_offline" => L.T("Cihaz çevrimdışı."),
        "connector_offline" => L.T("Bu sunucuya bağlanan bilgisayar çevrimdışı."),
        "needs root" or "needs_root" => L.T("Bunun için root yetkisi gerekir."),
        "timeout" => L.T("Cihaz zamanında yanıt vermedi."),
        var other => other,
    };

    /// <summary>Why a request failed, never empty.</summary>
    public static string Error(Exception e, bool ssh = false) => e switch
    {
        _ when DeviceSubject.SshErrorText(e, ssh) is { } sshText => sshText,
        GatewayException { Code: "agent_update_required" } => CodeText("agent_update_required"),
        GatewayException { Code: "device_offline" } => L.T("Cihaz çevrimdışı."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException { Status: 403 } => L.T("Bunu görme yetkin yok."),
        GatewayException { Status: 422 } g when !string.IsNullOrWhiteSpace(g.ServerMessage) => g.ServerMessage!,
        GatewayException g when !string.IsNullOrWhiteSpace(g.Message) => L.T("Okunamadı: ") + g.Message,
        GatewayException g => L.T("Okunamadı: ") + (g.Status > 0 ? "HTTP " + g.Status.ToString(CultureInfo.InvariantCulture) : g.Code),
        _ when !string.IsNullOrWhiteSpace(e.Message) => L.T("Okunamadı: ") + e.Message,
        _ => L.T("Okunamadı."),
    };

    // ---- JSON helpers ----

    private static DateTimeOffset? Time(JsonNode? node)
    {
        if (Text(node) is { } at)
            return DateTimeOffset.TryParse(at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var parsed) ? parsed : null;
        if (Number(node) is { } n && n > 0)
        {
            var ms = n > 1e11 ? n : n * 1000;
            return ms < 253402300799000 ? DateTimeOffset.FromUnixTimeMilliseconds((long)ms) : null;
        }
        return null;
    }

    private static double? Number(JsonNode? node)
    {
        if (node is not JsonValue v) return null;
        switch (v.GetValueKind())
        {
            case JsonValueKind.Number:
                return v.TryGetValue<double>(out var d) && !double.IsNaN(d) && !double.IsInfinity(d) ? d : null;
            case JsonValueKind.String:
                return double.TryParse(v.GetValue<string>(), NumberStyles.Float, CultureInfo.InvariantCulture, out var p) && !double.IsNaN(p) && !double.IsInfinity(p) ? p : null;
            default:
                return null;
        }
    }

    private static bool? Bool(JsonNode? node) => node?.GetValueKind() switch
    {
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        _ => null,
    };

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    private static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();
}
