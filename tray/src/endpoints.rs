//! Uç noktalar (P5b, INF-16): HTTP / TCP / TLS checks the server runs on a
//! schedule, from the gateway or through one online agent.
//!
//! The list shows each check's state, last latency, TLS days left and 24 h
//! uptime (down first, then by name); a row opens its recent results and
//! certificate ("Şimdi dene" for admins). Admins and owners add, change,
//! pause / resume and delete checks; the editor's "Dene" tries an unsaved
//! check once (POST /api/endpoint-checks/test, nothing stored). Failures
//! raise the alarms endpoint_down / endpoint_slow / tls_expiry (alerts.rs),
//! whose rows open the check here. The pure logic has unit tests; the Tauri
//! commands are at the end.
use crate::api::ApiError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub const INTERVALS: [u32; 4] = [60, 300, 900, 3600];
pub const TIMEOUT_MIN: u32 = 1000;
pub const TIMEOUT_MAX: u32 = 30_000;
pub const TLS_WARN_MIN: u32 = 1;
pub const TLS_WARN_MAX: u32 = 90;
pub const MAX_CONTAINS: usize = 200;
pub const MAX_CHECKS: usize = 50;
/// The hours of results the details show (the server keeps 7 days).
pub const RESULT_HOURS: u32 = 24;
pub const RULES: [&str; 3] = ["endpoint_down", "endpoint_slow", "tls_expiry"];

pub fn is_endpoint_rule(rule: &str) -> bool {
    RULES.contains(&rule)
}

// ---- gateway shapes (odd or missing fields never fail a parse) ----

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CheckResult {
    pub check_id: String,
    pub at: Option<String>,
    pub ok: bool,
    pub latency_ms: Option<f64>,
    pub status: Option<f64>,
    pub error: Option<String>,
    pub tls_expires_at: Option<String>,
    pub tls_issuer: Option<String>,
    pub tls_subject: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HttpOptions {
    pub method: String,
    /// "2xx", "2xx-3xx" or a status code (a number in JSON).
    pub expect_status: Value,
    pub contains: Option<String>,
    pub follow_redirects: bool,
}

impl Default for HttpOptions {
    fn default() -> Self {
        Self {
            method: "GET".into(),
            expect_status: json!("2xx"),
            contains: None,
            follow_redirects: true,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Via {
    pub kind: String,
    pub id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenAlert {
    pub id: String,
    pub rule: String,
    pub severity: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Check {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub target: String,
    pub via: Via,
    pub interval_seconds: f64,
    pub timeout_ms: f64,
    pub enabled: bool,
    pub http: Option<HttpOptions>,
    pub tls_warn_days: f64,
    pub last: Option<CheckResult>,
    pub state: String,
    pub uptime24h: Option<f64>,
    pub open_alert: Option<OpenAlert>,
    /// Muted until: the check runs and its alerts open, but no push or e-mail goes out.
    pub muted_until: Option<String>,
    /// That mute's id ("Sessizliği kaldır").
    pub mute_id: Option<String>,
}

impl Default for Check {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            kind: "http".into(),
            target: String::new(),
            via: Via::default(),
            interval_seconds: 300.0,
            timeout_ms: 10_000.0,
            enabled: true,
            http: None,
            tls_warn_days: 14.0,
            last: None,
            state: "unknown".into(),
            uptime24h: None,
            open_alert: None,
            muted_until: None,
            mute_id: None,
        }
    }
}

impl Check {
    /// up, down, unknown or paused (a disabled check is paused whatever the server says).
    pub fn state(&self) -> &str {
        if !self.enabled {
            return "paused";
        }
        match self.state.as_str() {
            s @ ("up" | "down" | "paused") => s,
            _ => "unknown",
        }
    }

    pub fn is_down(&self) -> bool {
        self.state() == "down"
    }

    /// Muted now ("Sessizde").
    pub fn is_muted(&self, now: f64) -> bool {
        self.muted_until
            .as_deref()
            .and_then(crate::fleet::epoch_seconds)
            .is_some_and(|t| t > now)
    }

    pub fn shown_name(&self) -> &str {
        if self.name.is_empty() {
            &self.target
        } else {
            &self.name
        }
    }

    pub fn via_device(&self) -> Option<&str> {
        if self.via.kind == "device" {
            self.via.id.as_deref().filter(|id| !id.is_empty())
        } else {
            None
        }
    }
}

/// One check per entry; an entry that is not a check (no id) is left out.
pub fn parse_list(body: &Value) -> Vec<Check> {
    let list = body
        .get("checks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let checks = list
        .into_iter()
        .filter_map(|v| serde_json::from_value::<Check>(v).ok())
        .filter(|c| !c.id.is_empty())
        .map(|mut c| {
            c.kind = c.kind.to_ascii_lowercase();
            c
        })
        .collect::<Vec<_>>();
    order(checks)
}

/// Newest first.
pub fn parse_results(body: &Value) -> Vec<CheckResult> {
    let mut results = body
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(Value::is_object)
        .filter_map(|v| serde_json::from_value::<CheckResult>(v).ok())
        .collect::<Vec<_>>();
    results.sort_by(|a, b| at_secs(b).total_cmp(&at_secs(a)));
    results
}

pub fn parse_result(body: &Value) -> Option<CheckResult> {
    body.get("result")
        .filter(|v| v.is_object())
        .and_then(|v| serde_json::from_value(v.clone()).ok())
}

fn at_secs(r: &CheckResult) -> f64 {
    r.at.as_deref()
        .and_then(crate::fleet::epoch_seconds)
        .unwrap_or(0.0)
}

/// Down first, then by name (case-insensitive), then by id.
pub fn order(mut checks: Vec<Check>) -> Vec<Check> {
    checks.sort_by(|a, b| {
        b.is_down()
            .cmp(&a.is_down())
            .then_with(|| {
                a.shown_name()
                    .to_lowercase()
                    .cmp(&b.shown_name().to_lowercase())
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    checks
}

// ---- texts ----

pub fn state_text(state: &str) -> &'static str {
    match state {
        "up" => "Çalışıyor",
        "down" => "Erişilemiyor",
        "paused" => "Duraklatıldı",
        _ => "Bilinmiyor",
    }
}

/// The dot's class in the window: on (green), bad (red), warn (yellow), off (grey).
pub fn state_tone(state: &str) -> &'static str {
    match state {
        "up" => "on",
        "down" => "bad",
        "paused" => "warn",
        _ => "off",
    }
}

/// "1 dk", "5 dk", "15 dk", "1 saat".
pub fn interval_text(seconds: u32) -> String {
    if seconds >= 3600 && seconds.is_multiple_of(3600) {
        format!("{} saat", seconds / 3600)
    } else {
        format!("{} dk", (seconds / 60).max(1))
    }
}

pub fn latency_text(ms: Option<f64>) -> String {
    match ms.filter(|v| v.is_finite()) {
        Some(v) => format!("{} ms", v.round() as i64),
        None => "–".into(),
    }
}

/// "%99,5" (one decimal under 100 %); "–" with no result in the last day.
pub fn uptime_text(value: Option<f64>) -> String {
    match value.filter(|v| v.is_finite()) {
        None => "–".into(),
        Some(v) => {
            let percent = v.clamp(0.0, 1.0) * 100.0;
            if percent >= 99.95 {
                "%100".into()
            } else {
                let text = format!("{:.1}", (percent * 10.0).round() / 10.0);
                format!("%{}", text.trim_end_matches(".0").replace('.', ","))
            }
        }
    }
}

/// Days until the certificate expires, rounded up as the server's alarm
/// counts them (0 or less: expired).
pub fn tls_days_left(expires_at: Option<&str>, now: f64) -> Option<i64> {
    let at = crate::fleet::epoch_seconds(expires_at?)?;
    Some(((at - now) / 86_400.0).ceil() as i64)
}

/// "TLS: 42 gün kaldı" / "TLS süresi doldu".
pub fn tls_text(expires_at: Option<&str>, now: f64) -> Option<String> {
    let days = tls_days_left(expires_at, now)?;
    Some(if days <= 0 {
        "TLS süresi doldu".into()
    } else {
        format!("TLS: {days} gün kaldı")
    })
}

pub fn result_error_text(error: &str) -> String {
    match error {
        "timeout" => "Zaman aşımı".into(),
        "dns" | "dns_failed" => "Ad çözülemedi (DNS)".into(),
        "refused" | "connection_refused" => "Bağlantı reddedildi".into(),
        "connection_reset" => "Bağlantı koptu".into(),
        "unreachable" => "Ağa ulaşılamıyor".into(),
        "tls_untrusted" => "Sertifika güvenilir değil".into(),
        "tls_expired" => "Sertifikanın süresi dolmuş".into(),
        "tls_name_mismatch" => "Sertifika bu ada ait değil".into(),
        "too_many_redirects" | "redirect_not_allowed" => "Yönlendirme izlenemedi".into(),
        "invalid_target" => "Hedef geçersiz".into(),
        "device_not_found" => "Cihaz bulunamadı.".into(),
        "tls_failed" | "tls_error" => "TLS el sıkışması başarısız".into(),
        "status" | "unexpected_status" => "Beklenmeyen HTTP durumu".into(),
        "contains" | "content_mismatch" => "Beklenen metin sayfada yok".into(),
        "target_not_public" => "Hedef herkese açık değil; ağ geçidinden denenemez.".into(),
        "agent_update_required" => {
            "Cihazın ajanı uç nokta denetimini desteklemiyor; önce güncelle.".into()
        }
        "agent_offline" | "device_offline" => "Cihaz çevrimdışı".into(),
        other => other.to_owned(),
    }
}

/// "200 · 120 ms" / "Zaman aşımı".
pub fn result_text(r: &CheckResult) -> String {
    let mut parts = Vec::new();
    if let Some(status) = r.status.filter(|s| s.is_finite()) {
        parts.push(format!("{}", status as i64));
    }
    if r.latency_ms.is_some() {
        parts.push(latency_text(r.latency_ms));
    }
    if let Some(error) = r.error.as_deref().filter(|e| !e.is_empty()) {
        parts.push(result_error_text(error));
    }
    if parts.is_empty() {
        parts.push(
            if r.ok {
                "Çalışıyor"
            } else {
                "Erişilemiyor"
            }
            .into(),
        );
    }
    parts.join(" · ")
}

pub fn field_text(field: &str) -> &str {
    match field {
        "name" => "Ad",
        "kind" => "Tür",
        "target" => "Hedef",
        "via" => "Nereden",
        "intervalSeconds" => "Sıklık",
        "timeoutMs" => "Zaman aşımı (ms)",
        "expectStatus" | "http.expectStatus" => "Beklenen durum",
        "contains" | "http.contains" => "İçermesi gereken metin",
        "tlsWarnDays" => "TLS uyarısı (gün önce)",
        other => other,
    }
}

/// A refused list, create, change, run or test in words.
pub fn error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (_, "invalid_check") => format!(
            "Geçersiz alan: {}",
            field_text(body.get("field").and_then(Value::as_str).unwrap_or(""))
        ),
        (_, "limit_reached") => format!("En çok {MAX_CHECKS} uç nokta eklenebilir."),
        (_, "target_not_public" | "agent_update_required") => result_error_text(code),
        (_, "check_not_found") | (404, "not_found") => {
            "Uç nokta bulunamadı (silinmiş olabilir).".into()
        }
        (404, "") => "Bu sunucu uç nokta denetimini henüz desteklemiyor.".into(),
        (403, "forbidden") => {
            "Uç noktaları yalnız yöneticiler değiştirebilir; burada yalnız görüntülenir.".into()
        }
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

/// "Uç nokta erişilemiyor: api", "Uç nokta yavaş: api (3400 ms)",
/// "TLS sertifikası 5 gün içinde bitiyor: api"; None for another rule.
/// `value`: the latency (ms) or the days left.
pub fn alert_text(rule: &str, name: &str, value: Option<f64>) -> Option<String> {
    let value = value.filter(|v| v.is_finite());
    match rule {
        "endpoint_down" => Some(format!("Uç nokta erişilemiyor: {name}")),
        "endpoint_slow" => Some(format!(
            "Uç nokta yavaş: {name} ({} ms)",
            value.map_or("?".into(), |v| (v.round() as i64).to_string())
        )),
        "tls_expiry" => Some(match value {
            Some(days) if days <= 0.0 => format!("TLS sertifikasının süresi doldu: {name}"),
            Some(days) => format!(
                "TLS sertifikası {} gün içinde bitiyor: {name}",
                days.floor() as i64
            ),
            None => format!("TLS sertifikası ? gün içinde bitiyor: {name}"),
        }),
        _ => None,
    }
}

pub fn rule_name(rule: &str) -> Option<&'static str> {
    match rule {
        "endpoint_down" => Some("Erişilemeyen uç nokta"),
        "endpoint_slow" => Some("Yavaş uç nokta"),
        "tls_expiry" => Some("TLS sertifikasının bitişi"),
        _ => None,
    }
}

// ---- the editor ----

/// The editor's fields, as the window sends and receives them.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Draft {
    pub name: String,
    pub kind: String,
    pub target: String,
    /// None: from the gateway.
    pub via_device_id: Option<String>,
    pub interval_seconds: u32,
    pub timeout_ms: u32,
    pub enabled: bool,
    pub method: String,
    /// "2xx", "2xx-3xx" or a status code.
    pub expect_status: String,
    pub contains: String,
    pub follow_redirects: bool,
    pub tls_warn_days: u32,
}

impl Default for Draft {
    fn default() -> Self {
        Self {
            name: String::new(),
            kind: "http".into(),
            target: String::new(),
            via_device_id: None,
            interval_seconds: 300,
            timeout_ms: 10_000,
            enabled: true,
            method: "GET".into(),
            expect_status: "2xx".into(),
            contains: String::new(),
            follow_redirects: true,
            tls_warn_days: 14,
        }
    }
}

fn whole(value: f64, fallback: u32) -> u32 {
    if (0.0..1e9).contains(&value) {
        value.round() as u32
    } else {
        fallback
    }
}

impl Draft {
    pub fn from_check(check: &Check) -> Self {
        let http = check.http.clone().unwrap_or_default();
        let expect = match &http.expect_status {
            Value::Number(n) => n.as_f64().map(|v| (v as i64).to_string()),
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            _ => None,
        };
        Self {
            name: check.name.clone(),
            kind: check.kind.clone(),
            target: check.target.clone(),
            via_device_id: check.via_device().map(str::to_owned),
            interval_seconds: whole(check.interval_seconds, 300),
            timeout_ms: whole(check.timeout_ms, 10_000),
            enabled: check.enabled,
            method: if http.method.eq_ignore_ascii_case("HEAD") {
                "HEAD".into()
            } else {
                "GET".into()
            },
            expect_status: expect.unwrap_or_else(|| "2xx".into()),
            contains: http.contains.unwrap_or_default(),
            follow_redirects: http.follow_redirects,
            tls_warn_days: whole(check.tls_warn_days, 14),
        }
    }

    /// The first field the server would refuse; None: fine.
    pub fn invalid_field(&self) -> Option<&'static str> {
        let name = self.name.trim();
        if name.is_empty() || name.chars().count() > 100 {
            return Some("name");
        }
        if !["http", "tcp", "tls"].contains(&self.kind.as_str()) {
            return Some("kind");
        }
        if !valid_target(&self.kind, &self.target) {
            return Some("target");
        }
        if !INTERVALS.contains(&self.interval_seconds) {
            return Some("intervalSeconds");
        }
        if !(TIMEOUT_MIN..=TIMEOUT_MAX).contains(&self.timeout_ms) {
            return Some("timeoutMs");
        }
        if self.kind == "http" {
            if expect_status_value(&self.expect_status).is_none() {
                return Some("expectStatus");
            }
            if self.contains.chars().count() > MAX_CONTAINS {
                return Some("contains");
            }
            // The server reads the body only for GET.
            if self.method == "HEAD" && !self.contains.is_empty() {
                return Some("contains");
            }
        }
        if !(TLS_WARN_MIN..=TLS_WARN_MAX).contains(&self.tls_warn_days) {
            return Some("tlsWarnDays");
        }
        None
    }

    /// The check without id and timestamps: POST, PATCH and POST …/test take it.
    pub fn body(&self) -> Value {
        let mut body = Map::new();
        body.insert("name".into(), json!(self.name.trim()));
        body.insert("kind".into(), json!(self.kind));
        body.insert("target".into(), json!(self.target.trim()));
        body.insert("via".into(), via_body(self.via_device_id.as_deref()));
        body.insert("intervalSeconds".into(), json!(self.interval_seconds));
        body.insert(
            "timeoutMs".into(),
            json!(self.timeout_ms.clamp(TIMEOUT_MIN, TIMEOUT_MAX)),
        );
        body.insert("enabled".into(), json!(self.enabled));
        body.insert(
            "tlsWarnDays".into(),
            json!(self.tls_warn_days.clamp(TLS_WARN_MIN, TLS_WARN_MAX)),
        );
        if self.kind == "http" {
            let mut http = Map::new();
            http.insert(
                "method".into(),
                json!(if self.method == "HEAD" { "HEAD" } else { "GET" }),
            );
            http.insert(
                "expectStatus".into(),
                expect_status_value(&self.expect_status).unwrap_or_else(|| json!("2xx")),
            );
            http.insert("followRedirects".into(), json!(self.follow_redirects));
            let contains: String = self.contains.chars().take(MAX_CONTAINS).collect();
            if !contains.is_empty() {
                http.insert("contains".into(), json!(contains));
            }
            body.insert("http".into(), Value::Object(http));
        }
        Value::Object(body)
    }
}

pub fn via_body(device_id: Option<&str>) -> Value {
    match device_id.filter(|id| !id.is_empty()) {
        Some(id) => json!({ "kind": "device", "id": id }),
        None => json!({ "kind": "gateway" }),
    }
}

/// "2xx", "2xx-3xx" or a status code 100…599 (as a number).
pub fn expect_status_value(text: &str) -> Option<Value> {
    let t = text.trim().to_ascii_lowercase();
    if t == "2xx" || t == "2xx-3xx" {
        return Some(json!(t));
    }
    t.parse::<u16>()
        .ok()
        .filter(|n| (100..=599).contains(n))
        .map(|n| json!(n))
}

/// http: an http(s) URL with a host; tcp: host:port; tls: host or host:port.
pub fn valid_target(kind: &str, target: &str) -> bool {
    let t = target.trim();
    if t.is_empty() || t.len() > 2048 || t.chars().any(char::is_whitespace) {
        return false;
    }
    match kind {
        "http" => url::Url::parse(t).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty())
        }),
        "tcp" => host_port(t, true),
        "tls" => host_port(t, false),
        _ => false,
    }
}

fn host_port(text: &str, port_required: bool) -> bool {
    if text.contains('/') || text.contains('@') {
        return false;
    }
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let Some((host, after)) = rest.split_once(']') else {
            return false;
        };
        if after.is_empty() {
            (host, None)
        } else if let Some(port) = after.strip_prefix(':') {
            (host, Some(port))
        } else {
            return false;
        }
    } else if let Some((host, port)) = text.rsplit_once(':') {
        if host.contains(':') {
            return false;
        }
        (host, Some(port))
    } else {
        (text, None)
    };
    if host.is_empty() {
        return false;
    }
    match port {
        None => !port_required,
        Some(p) => p.parse::<u16>().is_ok_and(|n| n >= 1),
    }
}

/// A check id as the paths take it (letters, digits, - and _).
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn results_path(id: &str, hours: u32) -> String {
    format!(
        "/api/endpoint-checks/{id}/results?hours={}",
        hours.clamp(1, 168)
    )
}

// ---- what the window shows ----

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRow {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub kind_text: String,
    pub target: String,
    pub state: String,
    pub state_text: &'static str,
    pub tone: &'static str,
    pub enabled: bool,
    pub down: bool,
    /// "120 ms · TLS: 42 gün kaldı · 24 sa: %99,5".
    pub summary: String,
    /// "her 5 dk · Ağ geçidinden".
    pub schedule: String,
    pub via_device_id: Option<String>,
    /// "Kritik · Erişilemeyen uç nokta" while an alarm is open.
    pub alert_text: Option<String>,
    pub alert_critical: bool,
    /// Muted now: "sessiz · bitiş: …" (no push or e-mail until then).
    pub muted_text: Option<String>,
    /// The mute to remove ("Sessizliği kaldır").
    pub mute_id: Option<String>,
    /// The editor's fields ("Düzenle").
    pub draft: Draft,
}

/// The device's name for "… üzerinden" (its id when not known).
pub fn via_text(device_id: Option<&str>, device_name: Option<&str>) -> String {
    match device_id {
        None => "Ağ geçidinden".into(),
        Some(id) => format!(
            "{} üzerinden",
            device_name.filter(|n| !n.is_empty()).unwrap_or(id)
        ),
    }
}

pub fn row(check: &Check, now: f64, device_name: Option<&str>) -> CheckRow {
    let mut parts = Vec::new();
    if let Some(last) = &check.last {
        parts.push(if last.ok {
            latency_text(last.latency_ms)
        } else {
            result_text(last)
        });
    }
    let tls = check
        .last
        .as_ref()
        .and_then(|l| l.tls_expires_at.as_deref());
    if let Some(text) = tls_text(tls, now) {
        parts.push(text);
    }
    parts.push(format!("24 sa: {}", uptime_text(check.uptime24h)));
    let interval = whole(check.interval_seconds, 300);
    let state = check.state().to_owned();
    CheckRow {
        id: check.id.clone(),
        name: check.shown_name().to_owned(),
        kind: check.kind.clone(),
        kind_text: check.kind.to_ascii_uppercase(),
        target: check.target.clone(),
        state_text: state_text(&state),
        tone: state_tone(&state),
        down: check.is_down(),
        state,
        enabled: check.enabled,
        summary: parts.join(" · "),
        schedule: format!(
            "her {} · {}",
            interval_text(interval),
            via_text(check.via_device(), device_name)
        ),
        via_device_id: check.via_device().map(str::to_owned),
        alert_text: check.open_alert.as_ref().map(|a| {
            format!(
                "{} · {}",
                crate::alerts::severity_text(&a.severity),
                crate::alerts::rule_name(&a.rule)
            )
        }),
        alert_critical: check
            .open_alert
            .as_ref()
            .is_some_and(|a| a.severity == "critical"),
        muted_text: check
            .is_muted(now)
            .then(|| crate::alerts::muted_until_text(check.muted_until.as_deref())),
        mute_id: check
            .is_muted(now)
            .then(|| check.mute_id.clone())
            .flatten()
            .filter(|id| valid_id(id)),
        draft: Draft::from_check(check),
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListView {
    pub items: Vec<CheckRow>,
    pub status: String,
    pub count: usize,
    pub max: usize,
}

pub fn list_view(checks: &[Check], now: f64, names: &dyn Fn(&str) -> Option<String>) -> ListView {
    let down = checks.iter().filter(|c| c.is_down()).count();
    let status = if checks.is_empty() {
        "Henüz uç nokta yok.".into()
    } else if down > 0 {
        format!("{down} uç nokta erişilemiyor")
    } else {
        format!("{} uç nokta", checks.len())
    };
    ListView {
        items: checks
            .iter()
            .map(|c| row(c, now, c.via_device().and_then(names).as_deref()))
            .collect(),
        status,
        count: checks.len(),
        max: MAX_CHECKS,
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultRow {
    pub time: String,
    pub ok: bool,
    pub latency: String,
    pub status: String,
    pub error: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsView {
    pub text: String,
    pub expires: String,
    pub subject: Option<String>,
    pub issuer: Option<String>,
}

fn local_time<Tz: chrono::TimeZone>(at: Option<&str>, zone: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    at.and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.with_timezone(zone).format("%d.%m %H:%M").to_string())
        .unwrap_or_else(|| "–".into())
}

pub fn result_row<Tz: chrono::TimeZone>(r: &CheckResult, zone: &Tz) -> ResultRow
where
    Tz::Offset: std::fmt::Display,
{
    ResultRow {
        time: local_time(r.at.as_deref(), zone),
        ok: r.ok,
        latency: latency_text(r.latency_ms),
        status: r
            .status
            .filter(|s| s.is_finite())
            .map_or("–".into(), |s| format!("{}", s as i64)),
        error: r
            .error
            .as_deref()
            .map(result_error_text)
            .unwrap_or_default(),
        text: result_text(r),
    }
}

/// The certificate of the newest result that has one.
pub fn tls_view<Tz: chrono::TimeZone>(
    results: &[&CheckResult],
    now: f64,
    zone: &Tz,
) -> Option<TlsView>
where
    Tz::Offset: std::fmt::Display,
{
    let r = results.iter().find(|r| r.tls_expires_at.is_some())?;
    let at = r.tls_expires_at.as_deref();
    Some(TlsView {
        text: tls_text(at, now).unwrap_or_default(),
        expires: local_time(at, zone),
        subject: r.tls_subject.clone().filter(|s| !s.is_empty()),
        issuer: r.tls_issuer.clone().filter(|s| !s.is_empty()),
    })
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailView {
    pub results: Vec<ResultRow>,
    pub tls: Option<TlsView>,
}

pub fn detail_view<Tz: chrono::TimeZone>(
    results: &[CheckResult],
    last: Option<&CheckResult>,
    now: f64,
    zone: &Tz,
) -> DetailView
where
    Tz::Offset: std::fmt::Display,
{
    let mut all: Vec<&CheckResult> = results.iter().collect();
    if let Some(last) = last {
        all.push(last);
    }
    DetailView {
        results: results.iter().map(|r| result_row(r, zone)).collect(),
        tls: tls_view(&all, now, zone),
    }
}

/// "Şimdi dene" / "Dene": one result as the window shows it.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub ok: bool,
    pub text: String,
}

pub fn run_view(r: &CheckResult, now: f64) -> RunView {
    let mut text = result_text(r);
    if let Some(tls) = tls_text(r.tls_expires_at.as_deref(), now) {
        text.push_str(" · ");
        text.push_str(&tls);
    }
    RunView { ok: r.ok, text }
}

// ---- Tauri commands ----

fn now() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64 / 1000.0
}

async fn send(
    app: &tauri::AppHandle,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let (api, token) = crate::session(app)?;
    match api.raw(&token, method, path, body).await {
        Ok((status, body)) if (200..300).contains(&status) => Ok(body),
        Ok((status, body)) => Err(error_text(status, &body)),
        Err(e) => Err(e.message()),
    }
}

fn device_names(app: &tauri::AppHandle) -> Vec<(String, String)> {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    inner
        .devices
        .iter()
        .map(|d| (d.id.to_ascii_lowercase(), d.name.clone()))
        .collect()
}

fn checked_id(id: &str) -> Result<(), String> {
    if valid_id(id) {
        Ok(())
    } else {
        Err("Uç nokta bulunamadı (silinmiş olabilir).".into())
    }
}

/// Uç noktalar: every check with its last result, down first.
#[tauri::command]
pub async fn endpoints_list(app: tauri::AppHandle) -> Result<ListView, String> {
    let body = send(&app, reqwest::Method::GET, "/api/endpoint-checks", None).await?;
    if !body.is_object() {
        return Err("Sunucudan beklenmeyen yanıt.".into());
    }
    let names = device_names(&app);
    let lookup = |id: &str| {
        names
            .iter()
            .find(|(d, _)| d == &id.to_ascii_lowercase())
            .map(|(_, n)| n.clone())
    };
    Ok(list_view(&parse_list(&body), now(), &lookup))
}

/// A check's results of the last day and its certificate.
#[tauri::command]
pub async fn endpoint_detail(app: tauri::AppHandle, id: String) -> Result<DetailView, String> {
    checked_id(&id)?;
    let body = send(
        &app,
        reqwest::Method::GET,
        &results_path(&id, RESULT_HOURS),
        None,
    )
    .await?;
    Ok(detail_view(
        &parse_results(&body),
        None,
        now(),
        &chrono::Local,
    ))
}

/// "Kaydet": a new check (no id) or a change.
#[tauri::command]
pub async fn endpoint_save(
    app: tauri::AppHandle,
    id: Option<String>,
    draft: Draft,
) -> Result<String, String> {
    if let Some(field) = draft.invalid_field() {
        return Err(format!("Geçersiz alan: {}", field_text(field)));
    }
    match id.filter(|i| !i.is_empty()) {
        Some(id) => {
            checked_id(&id)?;
            send(
                &app,
                reqwest::Method::PATCH,
                &format!("/api/endpoint-checks/{id}"),
                Some(draft.body()),
            )
            .await?;
        }
        None => {
            send(
                &app,
                reqwest::Method::POST,
                "/api/endpoint-checks",
                Some(draft.body()),
            )
            .await?;
        }
    }
    Ok(format!("{} kaydedildi.", draft.name.trim()))
}

/// "Duraklat" / "Sürdür".
#[tauri::command]
pub async fn endpoint_set_enabled(
    app: tauri::AppHandle,
    id: String,
    name: String,
    enabled: bool,
) -> Result<String, String> {
    checked_id(&id)?;
    send(
        &app,
        reqwest::Method::PATCH,
        &format!("/api/endpoint-checks/{id}"),
        Some(json!({ "enabled": enabled })),
    )
    .await?;
    Ok(if enabled {
        format!("{name} sürdürüldü.")
    } else {
        format!("{name} duraklatıldı.")
    })
}

/// POST /api/alert-settings/mutes for one check: it keeps running and its
/// alerts still open; only push and e-mail stay quiet until then.
pub fn mute_body(id: &str, minutes: u32) -> Value {
    json!({
        "endpointCheckId": id.to_ascii_lowercase(),
        "minutes": minutes.clamp(1, crate::alerts::MAX_MUTE_MINUTES),
    })
}

/// "Sessize al": 1 / 8 / 24 saat or a custom number of minutes.
#[tauri::command]
pub async fn endpoint_mute(
    app: tauri::AppHandle,
    id: String,
    name: String,
    minutes: u32,
) -> Result<String, String> {
    checked_id(&id)?;
    send(
        &app,
        reqwest::Method::POST,
        "/api/alert-settings/mutes",
        Some(mute_body(&id, minutes)),
    )
    .await?;
    Ok(format!("{name} sessize alındı."))
}

/// "Sessizliği kaldır".
#[tauri::command]
pub async fn endpoint_unmute(
    app: tauri::AppHandle,
    mute_id: String,
    name: String,
) -> Result<String, String> {
    if !valid_id(&mute_id) {
        return Err("Sessize alma bulunamadı (kaldırılmış olabilir).".into());
    }
    send(
        &app,
        reqwest::Method::DELETE,
        &format!("/api/alert-settings/mutes/{mute_id}"),
        None,
    )
    .await?;
    Ok(format!("{name} için sessizlik kaldırıldı."))
}

/// "Sil" (the window asked first).
#[tauri::command]
pub async fn endpoint_delete(
    app: tauri::AppHandle,
    id: String,
    name: String,
) -> Result<String, String> {
    checked_id(&id)?;
    send(
        &app,
        reqwest::Method::DELETE,
        &format!("/api/endpoint-checks/{id}"),
        None,
    )
    .await?;
    Ok(format!("{name} silindi."))
}

/// "Şimdi dene": runs now and stores the result.
#[tauri::command]
pub async fn endpoint_run(app: tauri::AppHandle, id: String) -> Result<RunView, String> {
    checked_id(&id)?;
    let body = send(
        &app,
        reqwest::Method::POST,
        &format!("/api/endpoint-checks/{id}/run"),
        Some(json!({})),
    )
    .await?;
    parse_result(&body)
        .map(|r| run_view(&r, now()))
        .ok_or_else(|| "Sunucudan beklenmeyen yanıt.".into())
}

/// "Dene" in the editor: the unsaved check once; nothing is stored.
#[tauri::command]
pub async fn endpoint_test(app: tauri::AppHandle, draft: Draft) -> Result<RunView, String> {
    if let Some(field) = draft.invalid_field() {
        return Err(format!("Geçersiz alan: {}", field_text(field)));
    }
    let body = send(
        &app,
        reqwest::Method::POST,
        "/api/endpoint-checks/test",
        Some(draft.body()),
    )
    .await?;
    parse_result(&body)
        .map(|r| run_view(&r, now()))
        .ok_or_else(|| "Sunucudan beklenmeyen yanıt.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        json!({"checks": [
            {"id": "c-2", "name": "web", "kind": "http", "target": "https://example.com/health",
             "via": {"kind": "gateway"}, "intervalSeconds": 300, "timeoutMs": 10000, "enabled": true,
             "http": {"method": "HEAD", "expectStatus": 200, "contains": "ok", "followRedirects": false},
             "tlsWarnDays": 21,
             "last": {"checkId": "c-2", "at": "2026-12-12T10:06:00.000Z", "ok": true, "latencyMs": 120.4,
                      "status": 200, "tlsExpiresAt": "2027-01-23T00:00:00.000Z", "tlsIssuer": "R11",
                      "tlsSubject": "CN=example.com"},
             "state": "up", "uptime24h": 0.995, "openAlert": null,
             "mutedUntil": "2099-01-01T00:00:00.000Z", "muteId": "9999aaaa-0000-4000-8000-000000000009"},
            {"id": "c-1", "name": "db", "kind": "tcp", "target": "10.0.0.5:5432",
             "via": {"kind": "device", "id": "dev-1"}, "intervalSeconds": 60, "timeoutMs": 5000,
             "enabled": true, "tlsWarnDays": 14,
             "last": {"checkId": "c-1", "at": "2026-12-12T10:06:00.000Z", "ok": false, "latencyMs": null,
                      "error": "timeout"},
             "state": "down", "uptime24h": 0.5,
             "openAlert": {"id": "a-1", "rule": "endpoint_down", "severity": "critical"}},
            {"id": "c-3", "name": "api", "kind": "TLS", "target": "api.example.com",
             "via": {"kind": "gateway"}, "enabled": false, "state": "up", "uptime24h": null, "last": null},
            {"name": "no id"},
            "junk"
        ]})
    }

    #[test]
    fn muted_checks_show_a_badge_and_the_mute_to_remove() {
        let checks = parse_list(&sample());
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-12T12:00:00Z")
            .unwrap()
            .timestamp() as f64;
        let web = checks.iter().find(|c| c.id == "c-2").unwrap();
        assert!(web.is_muted(now));
        let row = row(web, now, None);
        assert!(row
            .muted_text
            .as_deref()
            .is_some_and(|t| t.starts_with("sessiz · bitiş: ")));
        assert_eq!(
            row.mute_id.as_deref(),
            Some("9999aaaa-0000-4000-8000-000000000009")
        );
        let db = checks.iter().find(|c| c.id == "c-1").unwrap();
        assert!(!db.is_muted(now));
        let db_row = super::row(db, now, None);
        assert_eq!((db_row.muted_text, db_row.mute_id), (None, None));
        // An ended mute is no longer shown.
        let later = chrono::DateTime::parse_from_rfc3339("2099-01-01T00:00:01Z")
            .unwrap()
            .timestamp() as f64;
        assert!(!web.is_muted(later));
        assert_eq!(
            mute_body("9999AAAA-0000-4000-8000-000000000001", 999_999),
            json!({"endpointCheckId": "9999aaaa-0000-4000-8000-000000000001", "minutes": 43_200})
        );
        assert_eq!(
            mute_body("c", 0),
            json!({"endpointCheckId": "c", "minutes": 1})
        );
    }

    #[test]
    fn parses_and_orders_the_list() {
        let checks = parse_list(&sample());
        let ids: Vec<&str> = checks.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, ["c-1", "c-3", "c-2"]);
        assert!(checks[0].is_down());
        assert_eq!(checks[0].via_device(), Some("dev-1"));
        assert_eq!(checks[1].state(), "paused");
        assert_eq!(checks[1].kind, "tls");
        assert_eq!(checks[1].interval_seconds, 300.0);
        let web = &checks[2];
        assert_eq!(web.via_device(), None);
        assert_eq!(
            web.last.as_ref().and_then(|l| l.tls_issuer.as_deref()),
            Some("R11")
        );
        assert!(parse_list(&json!({})).is_empty());
        assert!(parse_list(&json!({"checks": "x"})).is_empty());
    }

    #[test]
    fn rows_and_texts() {
        let now = crate::fleet::epoch_seconds("2026-12-12T12:00:00Z").unwrap();
        let checks = parse_list(&sample());
        let names = |id: &str| (id == "dev-1").then(|| "venture".to_owned());
        let view = list_view(&checks, now, &names);
        assert_eq!(view.status, "1 uç nokta erişilemiyor");
        assert_eq!(view.count, 3);
        let db = &view.items[0];
        assert_eq!(db.tone, "bad");
        assert_eq!(db.state_text, "Erişilemiyor");
        assert_eq!(db.summary, "Zaman aşımı · 24 sa: %50");
        assert_eq!(db.schedule, "her 1 dk · venture üzerinden");
        assert_eq!(
            db.alert_text.as_deref(),
            Some("Kritik · Erişilemeyen uç nokta")
        );
        assert!(db.alert_critical);
        let web = &view.items[2];
        assert_eq!(web.kind_text, "HTTP");
        assert_eq!(web.summary, "120 ms · TLS: 42 gün kaldı · 24 sa: %99,5");
        assert_eq!(web.schedule, "her 5 dk · Ağ geçidinden");
        assert_eq!(web.draft.method, "HEAD");
        assert_eq!(web.draft.expect_status, "200");
        assert_eq!(web.draft.contains, "ok");
        assert!(!web.draft.follow_redirects);
        assert_eq!(web.draft.tls_warn_days, 21);
        assert_eq!(view.items[1].tone, "warn");
        assert_eq!(view.items[1].summary, "24 sa: –");

        assert_eq!(interval_text(900), "15 dk");
        assert_eq!(interval_text(3600), "1 saat");
        assert_eq!(uptime_text(Some(1.0)), "%100");
        assert_eq!(uptime_text(Some(0.9)), "%90");
        assert_eq!(latency_text(None), "–");
        assert_eq!(
            tls_text(Some("2026-12-11T00:00:00Z"), now).as_deref(),
            Some("TLS süresi doldu")
        );
        assert_eq!(result_error_text("brand_new"), "brand_new");
        assert_eq!(
            run_view(
                &CheckResult {
                    ok: true,
                    latency_ms: Some(80.0),
                    status: Some(204.0),
                    ..Default::default()
                },
                now
            )
            .text,
            "204 · 80 ms"
        );
    }

    #[test]
    fn alarm_texts() {
        assert_eq!(
            alert_text("endpoint_down", "api", None).as_deref(),
            Some("Uç nokta erişilemiyor: api")
        );
        assert_eq!(
            alert_text("endpoint_slow", "api", Some(3412.4)).as_deref(),
            Some("Uç nokta yavaş: api (3412 ms)")
        );
        assert_eq!(
            alert_text("tls_expiry", "api", Some(5.0)).as_deref(),
            Some("TLS sertifikası 5 gün içinde bitiyor: api")
        );
        assert_eq!(
            alert_text("tls_expiry", "api", Some(0.0)).as_deref(),
            Some("TLS sertifikasının süresi doldu: api")
        );
        assert_eq!(alert_text("disk_full", "api", Some(1.0)), None);
        assert_eq!(rule_name("endpoint_slow"), Some("Yavaş uç nokta"));
    }

    #[test]
    fn results_and_details() {
        let body = json!({"results": [
            {"checkId": "c", "at": "2026-12-12T10:00:00.000Z", "ok": true, "latencyMs": 80},
            {"checkId": "c", "at": "2026-12-12T10:05:00.000Z", "ok": false, "error": "refused",
             "tlsExpiresAt": "2027-01-01T00:00:00Z", "tlsSubject": "CN=a", "tlsIssuer": "R11"},
            "junk"
        ]});
        let results = parse_results(&body);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].error.as_deref(), Some("refused"));
        let now = crate::fleet::epoch_seconds("2026-12-12T12:00:00Z").unwrap();
        let view = detail_view(&results, None, now, &chrono::Utc);
        assert_eq!(view.results[0].time, "12.12 10:05");
        assert_eq!(view.results[0].error, "Bağlantı reddedildi");
        assert_eq!(view.results[1].latency, "80 ms");
        let tls = view.tls.unwrap();
        assert_eq!(tls.issuer.as_deref(), Some("R11"));
        assert_eq!(tls.text, "TLS: 20 gün kaldı");
        assert!(parse_result(&json!({"result": {"ok": true}})).is_some());
        assert!(parse_result(&json!({})).is_none());
    }

    #[test]
    fn validation() {
        let mut d = Draft {
            name: "web".into(),
            target: "https://example.com/health".into(),
            ..Default::default()
        };
        assert_eq!(d.invalid_field(), None);
        d.name = "  ".into();
        assert_eq!(d.invalid_field(), Some("name"));
        d.name = "web".into();
        d.target = "example.com".into();
        assert_eq!(d.invalid_field(), Some("target"));
        d.target = "ftp://example.com".into();
        assert_eq!(d.invalid_field(), Some("target"));
        d.target = "http://10.0.0.5:8080/".into();
        assert_eq!(d.invalid_field(), None);
        d.expect_status = "abc".into();
        assert_eq!(d.invalid_field(), Some("expectStatus"));
        d.expect_status = "404".into();
        d.contains = "x".repeat(201);
        assert_eq!(d.invalid_field(), Some("contains"));
        d.contains = "ok".into();
        d.method = "HEAD".into();
        assert_eq!(d.invalid_field(), Some("contains"));
        d.method = "GET".into();
        d.contains.clear();
        d.interval_seconds = 120;
        assert_eq!(d.invalid_field(), Some("intervalSeconds"));
        d.interval_seconds = 900;
        d.timeout_ms = 500;
        assert_eq!(d.invalid_field(), Some("timeoutMs"));

        assert!(valid_target("tcp", "db.example.com:5432"));
        assert!(valid_target("tcp", "[::1]:22"));
        assert!(!valid_target("tcp", "db.example.com"));
        assert!(!valid_target("tcp", "db.example.com:70000"));
        assert!(valid_target("tls", "example.com"));
        assert!(valid_target("tls", "example.com:8443"));
        assert!(!valid_target("tls", "https://example.com"));
        assert!(!valid_target("tls", ":443"));
        assert!(valid_id("c-1_a"));
        assert!(!valid_id("../x"));
        assert!(!valid_id(""));
        assert_eq!(
            results_path("c", 1000),
            "/api/endpoint-checks/c/results?hours=168"
        );
    }

    #[test]
    fn bodies() {
        let http = Draft {
            name: " web ".into(),
            target: " https://example.com ".into(),
            interval_seconds: 60,
            timeout_ms: 5000,
            method: "HEAD".into(),
            expect_status: "2xx-3xx".into(),
            follow_redirects: false,
            tls_warn_days: 7,
            ..Default::default()
        }
        .body();
        assert_eq!(
            http,
            json!({"name": "web", "kind": "http", "target": "https://example.com",
                   "via": {"kind": "gateway"}, "intervalSeconds": 60, "timeoutMs": 5000, "enabled": true,
                   "tlsWarnDays": 7,
                   "http": {"method": "HEAD", "expectStatus": "2xx-3xx", "followRedirects": false}})
        );
        let coded = Draft {
            name: "x".into(),
            target: "https://a.b".into(),
            expect_status: "204".into(),
            contains: "y".repeat(300),
            ..Default::default()
        }
        .body();
        assert_eq!(coded["http"]["expectStatus"], json!(204));
        assert_eq!(coded["http"]["contains"].as_str().unwrap().len(), 200);
        let tcp = Draft {
            name: "db".into(),
            kind: "tcp".into(),
            target: "10.0.0.5:5432".into(),
            via_device_id: Some("dev-1".into()),
            timeout_ms: 99_999,
            ..Default::default()
        }
        .body();
        assert_eq!(tcp["via"], json!({"kind": "device", "id": "dev-1"}));
        assert_eq!(tcp["timeoutMs"], json!(30_000));
        assert!(tcp.get("http").is_none());
    }

    #[test]
    fn error_texts() {
        assert_eq!(
            error_text(400, &json!({"error": "invalid_check", "field": "target"})),
            "Geçersiz alan: Hedef"
        );
        assert_eq!(
            error_text(409, &json!({"error": "limit_reached"})),
            "En çok 50 uç nokta eklenebilir."
        );
        assert_eq!(
            error_text(400, &json!({"error": "target_not_public"})),
            "Hedef herkese açık değil; ağ geçidinden denenemez."
        );
        assert_eq!(
            error_text(404, &Value::Null),
            "Bu sunucu uç nokta denetimini henüz desteklemiyor."
        );
    }
}
