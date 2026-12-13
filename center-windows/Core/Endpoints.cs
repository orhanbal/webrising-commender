using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Wecommander.Center.Core;

/// <summary>Where a check runs: the gateway (public targets only) or one agent device (its internal network).</summary>
public sealed class EndpointVia
{
    /// <summary>gateway or device.</summary>
    [JsonPropertyName("kind")] public string Kind { get; set; } = "gateway";
    [JsonPropertyName("id")] public string? Id { get; set; }

    [JsonIgnore] public bool IsDevice => Kind == "device";
}

/// <summary>"2xx", "2xx-3xx" or a number ("200"): the server sends a string or a number.</summary>
public sealed class ExpectStatusConverter : JsonConverter<string>
{
    public override string Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) => reader.TokenType switch
    {
        JsonTokenType.Number => reader.TryGetInt32(out var n) ? n.ToString(CultureInfo.InvariantCulture) : reader.GetDouble().ToString(CultureInfo.InvariantCulture),
        JsonTokenType.String => reader.GetString() ?? Endpoints.DefaultExpect,
        _ => Endpoints.DefaultExpect,
    };

    public override void Write(Utf8JsonWriter writer, string value, JsonSerializerOptions options)
    {
        if (int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n)) writer.WriteNumberValue(n);
        else writer.WriteStringValue(value);
    }
}

public sealed class EndpointHttp
{
    /// <summary>GET or HEAD.</summary>
    [JsonPropertyName("method")] public string Method { get; set; } = "GET";
    [JsonPropertyName("expectStatus"), JsonConverter(typeof(ExpectStatusConverter))] public string ExpectStatus { get; set; } = Endpoints.DefaultExpect;
    [JsonPropertyName("contains")] public string? Contains { get; set; }
    [JsonPropertyName("followRedirects")] public bool FollowRedirects { get; set; } = true;
}

/// <summary>One run of a check (stored, "Şimdi dene", or the editor's unsaved "Dene").</summary>
public sealed class EndpointResult
{
    [JsonPropertyName("checkId")] public string? CheckId { get; set; }
    [JsonPropertyName("at")] public DateTimeOffset? At { get; set; }
    [JsonPropertyName("ok")] public bool Ok { get; set; }
    [JsonPropertyName("latencyMs")] public double? LatencyMs { get; set; }
    [JsonPropertyName("status")] public int? Status { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
    [JsonPropertyName("tlsExpiresAt")] public DateTimeOffset? TlsExpiresAt { get; set; }
    [JsonPropertyName("tlsIssuer")] public string? TlsIssuer { get; set; }
    [JsonPropertyName("tlsSubject")] public string? TlsSubject { get; set; }
}

public sealed class EndpointOpenAlert
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("rule")] public string Rule { get; set; } = "";
    [JsonPropertyName("severity")] public string Severity { get; set; } = "warning";
}

/// <summary>One endpoint check as GET /api/endpoint-checks lists it.</summary>
public sealed class EndpointCheck
{
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("name")] public string Name { get; set; } = "";
    /// <summary>http, tcp or tls.</summary>
    [JsonPropertyName("kind")] public string Kind { get; set; } = "http";
    [JsonPropertyName("target")] public string Target { get; set; } = "";
    [JsonPropertyName("via")] public EndpointVia Via { get; set; } = new();
    [JsonPropertyName("intervalSeconds")] public int IntervalSeconds { get; set; } = Endpoints.DefaultInterval;
    [JsonPropertyName("timeoutMs")] public int TimeoutMs { get; set; } = Endpoints.DefaultTimeoutMs;
    [JsonPropertyName("enabled")] public bool Enabled { get; set; } = true;
    [JsonPropertyName("http")] public EndpointHttp? Http { get; set; }
    [JsonPropertyName("tlsWarnDays")] public int TlsWarnDays { get; set; } = Endpoints.DefaultTlsWarnDays;
    [JsonPropertyName("createdAt")] public DateTimeOffset? CreatedAt { get; set; }
    [JsonPropertyName("updatedAt")] public DateTimeOffset? UpdatedAt { get; set; }
    [JsonPropertyName("last")] public EndpointResult? Last { get; set; }
    /// <summary>up, down, unknown or paused.</summary>
    [JsonPropertyName("state")] public string State { get; set; } = Endpoints.Unknown;
    [JsonPropertyName("uptime24h")] public double? Uptime24h { get; set; }
    [JsonPropertyName("openAlert")] public EndpointOpenAlert? OpenAlert { get; set; }
    /// <summary>Muted until: the check runs and its alerts open, but no push or e-mail goes out.</summary>
    [JsonPropertyName("mutedUntil")] public DateTimeOffset? MutedUntil { get; set; }
    /// <summary>That mute's id ("Sessizliği kaldır": DELETE /api/alert-settings/mutes/:id).</summary>
    [JsonPropertyName("muteId")] public string? MuteId { get; set; }

    [JsonIgnore] public bool IsDown => State == Endpoints.Down;

    public bool IsMuted(DateTimeOffset now) => MutedUntil is { } u && u > now;
}

public sealed class EndpointCheckList
{
    [JsonPropertyName("checks")] public List<EndpointCheck> Checks { get; set; } = [];
}

public sealed class EndpointResultList
{
    [JsonPropertyName("results")] public List<EndpointResult> Results { get; set; } = [];
}

/// <summary>What the editor holds; <see cref="ToJson"/> is the body of POST, PATCH and POST …/test.</summary>
public sealed class EndpointDraft
{
    public string Name { get; set; } = "";
    public string Kind { get; set; } = "http";
    public string Target { get; set; } = "";
    /// <summary>null: the gateway; else the agent device that runs the check.</summary>
    public string? ViaDeviceId { get; set; }
    public int IntervalSeconds { get; set; } = Endpoints.DefaultInterval;
    public int TimeoutMs { get; set; } = Endpoints.DefaultTimeoutMs;
    public bool Enabled { get; set; } = true;
    public string Method { get; set; } = "GET";
    public string ExpectStatus { get; set; } = Endpoints.DefaultExpect;
    public string Contains { get; set; } = "";
    public bool FollowRedirects { get; set; } = true;
    public int TlsWarnDays { get; set; } = Endpoints.DefaultTlsWarnDays;

    public static EndpointDraft From(EndpointCheck c) => new()
    {
        Name = c.Name,
        Kind = c.Kind,
        Target = c.Target,
        ViaDeviceId = c.Via.IsDevice ? c.Via.Id : null,
        IntervalSeconds = c.IntervalSeconds,
        TimeoutMs = c.TimeoutMs,
        Enabled = c.Enabled,
        Method = c.Http?.Method ?? "GET",
        ExpectStatus = c.Http?.ExpectStatus ?? Endpoints.DefaultExpect,
        Contains = c.Http?.Contains ?? "",
        FollowRedirects = c.Http?.FollowRedirects ?? true,
        TlsWarnDays = c.TlsWarnDays,
    };

    /// <summary>The first problem in the person's words, or null when the server can take it.</summary>
    public string? Validate()
    {
        if (Name.Trim().Length == 0) return L.T("Bir ad yaz.");
        if (Name.Trim().Length > Endpoints.MaxName) return L.F("Ad en çok {0} karakter olabilir.", Endpoints.MaxName);
        if (!Endpoints.Kinds.Contains(Kind)) return L.T("Tür seç: HTTP, TCP ya da TLS.");
        var target = Target.Trim();
        if (target.Length == 0) return L.T("Hedefi yaz.");
        if (!Endpoints.TargetValid(Kind, target))
            return Kind == "http" ? L.T("Hedef http:// ya da https:// ile başlayan bir adres olmalı.")
                : Kind == "tcp" ? L.T("Hedef sunucu:port biçiminde olmalı (ör. db.example.com:5432).")
                : L.T("Hedef sunucu ya da sunucu:port biçiminde olmalı (port verilmezse 443).");
        if (ViaDeviceId is { Length: 0 }) return L.T("Kontrolü çalıştıracak cihazı seç.");
        if (!Endpoints.Intervals.Contains(IntervalSeconds)) return L.T("Sıklık seç.");
        if (TimeoutMs is < Endpoints.MinTimeoutMs or > Endpoints.MaxTimeoutMs) return L.T("Zaman aşımı 1 ile 30 saniye arasında olmalı.");
        if (TlsWarnDays is < 1 or > 90) return L.T("TLS uyarısı 1 ile 90 gün arasında olmalı.");
        if (Kind == "http")
        {
            if (Method is not ("GET" or "HEAD")) return L.T("Yöntem GET ya da HEAD olmalı.");
            if (!Endpoints.ExpectValid(ExpectStatus)) return L.T("Beklenen durum 2xx, 2xx-3xx ya da 100–599 arası bir kod olmalı.");
            if (Contains.Length > Endpoints.MaxContains) return L.F("Aranan metin en çok {0} karakter olabilir.", Endpoints.MaxContains);
        }
        return null;
    }

    public JsonObject ToJson()
    {
        var body = new JsonObject
        {
            ["name"] = Name.Trim(),
            ["kind"] = Kind,
            ["target"] = Target.Trim(),
            ["via"] = ViaDeviceId is { Length: > 0 } d ? new JsonObject { ["kind"] = "device", ["id"] = d } : new JsonObject { ["kind"] = "gateway" },
            ["intervalSeconds"] = IntervalSeconds,
            ["timeoutMs"] = TimeoutMs,
            ["enabled"] = Enabled,
            ["tlsWarnDays"] = TlsWarnDays,
        };
        if (Kind == "http")
        {
            var http = new JsonObject
            {
                ["method"] = Method,
                ["expectStatus"] = int.TryParse(ExpectStatus.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var code) ? JsonValue.Create(code) : JsonValue.Create(ExpectStatus.Trim()),
                ["followRedirects"] = FollowRedirects,
            };
            if (Contains.Length > 0) http["contains"] = Contains;
            body["http"] = http;
        }
        return body;
    }
}

/// <summary>
/// "Uç noktalar" (INF-16): HTTP, TCP and TLS checks the gateway (or an agent)
/// runs on a schedule. The texts, the list order, the target checks and the
/// request paths; the screens only show and send.
/// </summary>
public static class Endpoints
{
    public const string Up = "up", Down = "down", Unknown = "unknown", Paused = "paused";
    public static readonly string[] Kinds = ["http", "tcp", "tls"];
    public static readonly int[] Intervals = [60, 300, 900, 3600];
    public const int DefaultInterval = 300, DefaultTimeoutMs = 10_000, DefaultTlsWarnDays = 14;
    public const int MinTimeoutMs = 1_000, MaxTimeoutMs = 30_000;
    public const string DefaultExpect = "2xx";
    public static readonly string[] ExpectChoices = ["2xx", "2xx-3xx"];
    public const int MaxChecks = 50, MaxContains = 200, MaxName = 100, MaxResultHours = 168;

    /// <summary>The list: down first, then by name (then id, so the order never jumps).</summary>
    public static List<EndpointCheck> Order(IEnumerable<EndpointCheck> checks) =>
        checks.OrderByDescending(c => c.IsDown)
            .ThenBy(c => c.Name, StringComparer.CurrentCultureIgnoreCase)
            .ThenBy(c => c.Id, StringComparer.Ordinal)
            .ToList();

    public static string KindText(string kind) => kind switch
    {
        "tcp" => "TCP",
        "tls" => "TLS",
        _ => "HTTP",
    };

    public static string StateText(string state) => state switch
    {
        Up => L.T("Erişilebilir"),
        Down => L.T("Erişilemiyor"),
        Paused => L.T("Duraklatıldı"),
        _ => L.T("Henüz bilinmiyor"),
    };

    /// <summary>"Her dakika", "5 dakikada bir", "15 dakikada bir", "Saatte bir".</summary>
    public static string IntervalText(int seconds) => seconds switch
    {
        60 => L.T("Her dakika"),
        3600 => L.T("Saatte bir"),
        _ => L.F("{0} dakikada bir", seconds / 60),
    };

    /// <summary>"%99,5" (24 h uptime); "—" when not known.</summary>
    public static string UptimeText(double? uptime)
    {
        if (uptime is not { } u || double.IsNaN(u)) return "—";
        // Rounded down to one decimal: 99.96 % is not shown as 100 %.
        var tenths = Math.Floor(Math.Clamp(u, 0, 1) * 1000 + 1e-6) / 10;
        var text = tenths == Math.Floor(tenths) ? tenths.ToString("0", L.Culture) : tenths.ToString("0.0", L.Culture);
        return L.F("%{0}", text);
    }

    /// <summary>"182 ms"; "—" without a latency.</summary>
    public static string LatencyText(double? ms) =>
        ms is { } v && !double.IsNaN(v) ? L.F("{0} ms", Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture)) : "—";

    /// <summary>Whole days until the certificate expires (negative: expired); null when not known.</summary>
    public static int? TlsDaysLeft(EndpointResult? result, DateTimeOffset now) =>
        result?.TlsExpiresAt is { } at ? (int)Math.Floor((at - now).TotalDays) : null;

    /// <summary>"TLS: 42 gün kaldı", "TLS: süresi doldu"; null when not known.</summary>
    public static string? TlsText(EndpointResult? result, DateTimeOffset now) => TlsDaysLeft(result, now) switch
    {
        null => null,
        < 0 => L.T("TLS: süresi doldu"),
        var d => L.F("TLS: {0} gün kaldı", d),
    };

    /// <summary>The result's error in the person's words; unknown codes as the server wrote them.</summary>
    public static string ResultErrorText(string? error) => error switch
    {
        null or "" => "",
        "timeout" => L.T("Zaman aşımı"),
        "dns" or "dns_failed" or "not_found" => L.T("Ad çözülemedi (DNS)"),
        "refused" or "connection_refused" => L.T("Bağlantı reddedildi"),
        "tls_untrusted" => L.T("Sertifika güvenilir değil"),
        "tls_failed" or "tls_error" => L.T("TLS el sıkışması başarısız"),
        "unexpected_status" or "status" => L.T("Beklenmeyen HTTP durumu"),
        "content_missing" or "content_mismatch" or "contains" => L.T("Aranan metin yanıtta yok"),
        "too_many_redirects" => L.T("Çok fazla yönlendirme"),
        "invalid_target" => L.T("Hedef geçersiz"),
        "agent_error" => L.T("Ajan kontrolü çalıştıramadı"),
        "target_not_public" => L.T("Hedef herkese açık değil; ağ geçidi yalnız internetteki adreslere bağlanır."),
        "agent_update_required" => L.T("Cihazdaki ajan bu kontrolü desteklemiyor; ajanı güncelle."),
        "agent_offline" or "device_offline" or "device_not_found" => L.T("Cihaz çevrimdışı"),
        _ => error,
    };

    /// <summary>One result as a line: "Başarılı · 182 ms · HTTP 200" or "Başarısız · Zaman aşımı".</summary>
    public static string ResultSummary(EndpointResult r)
    {
        var parts = new List<string> { r.Ok ? L.T("Başarılı") : L.T("Başarısız") };
        if (r.LatencyMs is not null) parts.Add(LatencyText(r.LatencyMs));
        if (r.Status is { } s) parts.Add("HTTP " + s.ToString(CultureInfo.InvariantCulture));
        if (!string.IsNullOrEmpty(r.Error)) parts.Add(ResultErrorText(r.Error));
        return string.Join(" · ", parts);
    }

    /// <summary>A save or test refused by the server, in the person's words.</summary>
    public static string SaveErrorText(string code, string? field) => code switch
    {
        "limit_reached" => L.F("En çok {0} uç nokta eklenebilir.", MaxChecks),
        "target_not_public" => L.T("Hedef herkese açık değil; ağ geçidi yalnız internetteki adreslere bağlanır. İç ağdaki bir hedef için kontrolü bir cihazdan çalıştır."),
        "invalid_check" => field is { Length: > 0 } f ? L.F("Geçersiz alan: {0}", FieldText(f)) : L.T("Kontrol geçersiz."),
        "agent_update_required" => L.T("Cihazdaki ajan bu kontrolü desteklemiyor; ajanı güncelle."),
        _ => Texts.ForErrorCode(code, 400),
    };

    private static string FieldText(string field) => field switch
    {
        "name" => L.T("Ad"),
        "kind" => L.T("Tür"),
        "target" => L.T("Hedef"),
        "via" => L.T("Nereden"),
        "intervalSeconds" => L.T("Sıklık"),
        "timeoutMs" => L.T("Zaman aşımı"),
        "tlsWarnDays" => L.T("TLS uyarısı (gün)"),
        _ when field.StartsWith("http", StringComparison.Ordinal) => L.T("HTTP seçenekleri"),
        _ => field,
    };

    public static bool ExpectValid(string expect)
    {
        var e = expect.Trim();
        if (ExpectChoices.Contains(e)) return true;
        return int.TryParse(e, NumberStyles.None, CultureInfo.InvariantCulture, out var n) && n is >= 100 and <= 599;
    }

    /// <summary>http: an absolute http(s) URL; tcp: host:port; tls: host or host:port.</summary>
    public static bool TargetValid(string kind, string target)
    {
        target = target.Trim();
        if (target.Length == 0 || target.Any(char.IsWhiteSpace)) return false;
        if (kind == "http")
            return Uri.TryCreate(target, UriKind.Absolute, out var uri) && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) && uri.Host.Length > 0;
        if (target.Contains("://", StringComparison.Ordinal) || target.Contains('/')) return false;
        var (host, port) = SplitHostPort(target);
        if (host.Length == 0) return false;
        if (port is null) return kind == "tls";
        return port is >= 1 and <= 65535;
    }

    /// <summary>"db:5432" → ("db", 5432), "[::1]:443" → ("::1", 443), "example.com" → ("example.com", null); a bad port is 0.</summary>
    public static (string Host, int? Port) SplitHostPort(string target)
    {
        if (target.StartsWith('['))
        {
            var close = target.IndexOf(']');
            if (close < 0) return ("", null);
            var host = target[1..close];
            var rest = target[(close + 1)..];
            if (rest.Length == 0) return (host, null);
            return rest.StartsWith(':') ? (host, ParsePort(rest[1..])) : ("", null);
        }
        var colon = target.LastIndexOf(':');
        // A bare IPv6 address has several colons and no port.
        if (colon < 0 || target.IndexOf(':') != colon) return (target, null);
        return (target[..colon], ParsePort(target[(colon + 1)..]));
    }

    private static int ParsePort(string text) =>
        int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var p) ? p : 0;

    /// <summary>Pause or resume: PATCH {"enabled": …}.</summary>
    public static JsonObject EnabledBody(bool enabled) => new() { ["enabled"] = enabled };

    // ---- paths ----

    public const string ListPath = "/api/endpoint-checks";
    public const string TestPath = "/api/endpoint-checks/test";

    public static string CheckPath(string id) => ListPath + "/" + SafeId(id);

    public static string RunPath(string id) => CheckPath(id) + "/run";

    /// <summary>GET …/results?hours= (1–168).</summary>
    public static string ResultsPath(string id, int hours = 24) =>
        CheckPath(id) + "/results?hours=" + Math.Clamp(hours, 1, MaxResultHours).ToString(CultureInfo.InvariantCulture);

    /// <summary>Ids are uuids or short tokens; anything else never reaches the URL.</summary>
    public static string SafeId(string id) =>
        id.Length is > 0 and <= 64 && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_')
            ? id
            : throw new GatewayException(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));

    /// <summary>Agent devices that can run a check now (online, not revoked), by name.</summary>
    public static List<Device> ViaDevices(IEnumerable<Device> devices) =>
        devices.Where(d => d.Online && d.RevokedAt is null)
            .OrderBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
}

/// <summary>Reads the endpoint JSON the same way the gateway client does (used by the tests too).</summary>
public static class EndpointJson
{
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);
    public static EndpointCheckList? List(string json) => JsonSerializer.Deserialize<EndpointCheckList>(json, Web);
    public static EndpointResultList? Results(string json) => JsonSerializer.Deserialize<EndpointResultList>(json, Web);
    public static EndpointCheck? Check(JsonNode? node) => node?.Deserialize<EndpointCheck>(Web);
    public static EndpointResult? Result(JsonNode? node) => node?.Deserialize<EndpointResult>(Web);
}
