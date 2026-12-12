//! Ağ ve güvenlik: a read-only look at an agent device or a shared SSH server
//! (İzleme card → "Ağ ve güvenlik", next to Konteynerler and Servisler).
//!
//! GET {base}/network  → { ports: <listening_ports> | {error}, firewall: <firewall_status> | {error} }
//! GET {base}/security → { checks: [{ id, status, title, detail }], generatedAt }
//! where {base} is /api/devices/{id} or /api/ssh-targets/{target_id} (see
//! `containers::Target`). listening_ports is { ports: [{ proto, address,
//! port, exposed, pid, process, user }], partial, note? }; firewall_status is
//! { active, product, summary, profiles?: [{ name, enabled, defaultInbound? }],
//! rules?, error? }. A part that could not be read arrives as { error } in
//! its place; the other part still shows. Nothing here changes the machine.
//! The window gets ready rows with their texts in Turkish.
use crate::api::ApiError;
use crate::containers::{ssh_error, text_of, Target};
use chrono::Local;
use serde::Serialize;
use serde_json::Value;

/// At most this many ports are shown (the agent sends up to 2000).
pub const MAX_PORTS: usize = 2000;

pub const OLD_AGENT: &str = "Cihazın ajanı bu bilgiyi okuyamıyor; önce ajanı güncelle.";
pub const OFFLINE: &str = "Cihaz çevrimdışı.";
pub const NOT_SUPPORTED: &str = "Bu sunucu ağ ve güvenlik bilgisini henüz desteklemiyor.";
pub const MISSING: &str = "Sunucu bu bölümü göndermedi.";
pub const READ_ONLY_NOTE: &str = "Bu ekran yalnız okur; buradan hiçbir şey değiştirilmez.";
pub const PARTIAL: &str =
    "Bazı süreçler okunamadı; hepsini görmek için ajanı root olarak çalıştır.";

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortRow {
    /// "tcp" or "udp".
    pub proto: String,
    pub address: String,
    pub port: u16,
    /// "0.0.0.0:22", "[::]:443".
    pub endpoint: String,
    /// "sshd (812) · root"; "—" when not known.
    pub process: String,
    /// Reachable from other machines (not loopback).
    pub exposed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRow {
    pub id: String,
    /// The title in Turkish; the server's own for an id this app does not know.
    pub title: String,
    /// "ok", "warn", "critical", "unknown".
    pub status: String,
    /// "İyi", "Uyarı", "Kritik", "Bilinmiyor".
    pub status_text: String,
    /// The pill's color: "ok", "warn", "danger", "muted".
    pub status_class: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRow {
    pub name: String,
    /// "Etkin · gelen bağlantılar: engelle".
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirewallView {
    /// "Etkin", "Kapalı", "Bilinmiyor".
    pub state_text: String,
    /// "ok", "warn", "muted".
    pub state_class: String,
    /// "Ürün: ufw · 12 kural".
    pub detail: String,
    /// The machine's own short summary (English).
    pub summary: String,
    pub profiles: Vec<ProfileRow>,
    /// Why it could not be read fully ("needs root").
    pub note: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetView {
    /// "Ağ ve güvenlik — <name>".
    pub title: String,
    pub ssh: bool,
    pub readonly_note: String,
    pub checks: Vec<CheckRow>,
    /// "1 kritik · 2 uyarı" (warning color); None when nothing needs a look.
    pub checks_warn: Option<String>,
    pub security_error: Option<String>,
    /// "Son okuma: 14:02:10".
    pub observed_text: Option<String>,
    pub firewall: Option<FirewallView>,
    /// The firewall part could not be read (or the whole network answer).
    pub firewall_error: Option<String>,
    pub ports: Vec<PortRow>,
    /// "24 port · 5 dışa açık".
    pub ports_text: Option<String>,
    /// The agent's note, or why some processes are missing.
    pub ports_note: Option<String>,
    pub ports_error: Option<String>,
}

// ---- parsing (tolerant: a field missing or of another type is empty) ----

fn text(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(300).collect())
}

/// A part's error code (or the machine's own words) in Turkish.
pub fn part_error_text(code: &str) -> String {
    match code {
        "agent_update_required" => OLD_AGENT.into(),
        "device_offline" | "agent_offline" => OFFLINE.into(),
        "connector_offline" => crate::containers::CONNECTOR_OFFLINE.into(),
        "timeout" => "Cihaz zamanında yanıt vermedi.".into(),
        other => other.chars().take(300).collect(),
    }
}

/// The error of a part that could not be read (`{ error }` or a bare text in
/// its place); None when the part is an answer.
fn part_error(value: Option<&Value>, answer_keys: &[&str]) -> Option<String> {
    match value {
        None | Some(Value::Null) => Some(MISSING.into()),
        Some(Value::String(s)) => Some(part_error_text(s.trim())),
        Some(Value::Object(o)) => {
            if answer_keys.iter().any(|k| o.contains_key(*k)) {
                return None;
            }
            text(o.get("error"))
                .or_else(|| text(o.get("message")))
                .map(|e| part_error_text(&e))
        }
        Some(_) => None,
    }
}

/// 127.0.0.0/8, ::1 and their IPv4-mapped form.
pub fn is_loopback(address: &str) -> bool {
    let a = address.to_ascii_lowercase();
    a.starts_with("127.") || a == "::1" || a == "localhost" || a.starts_with("::ffff:127.")
}

/// "0.0.0.0:22", "[::]:443", "*:53".
pub fn endpoint(address: &str, port: u16) -> String {
    let a = if address.is_empty() { "*" } else { address };
    if a.contains(':') {
        format!("[{a}]:{port}")
    } else {
        format!("{a}:{port}")
    }
}

fn process_text(process: Option<String>, pid: Option<u64>, user: Option<String>) -> String {
    let mut head = process.unwrap_or_default();
    if let Some(pid) = pid {
        head = if head.is_empty() {
            format!("PID {pid}")
        } else {
            format!("{head} ({pid})")
        };
    }
    if head.is_empty() {
        head = "—".into();
    }
    if let Some(user) = user {
        head.push_str(" · ");
        head.push_str(&user);
    }
    head
}

pub fn port_row(v: &Value) -> Option<PortRow> {
    let port = v.get("port")?.as_f64()?;
    if !(0.0..=65535.0).contains(&port) || port.fract() != 0.0 {
        return None;
    }
    let port = port as u16;
    let proto = text(v.get("proto"))
        .unwrap_or_else(|| "tcp".into())
        .to_lowercase();
    let address = text(v.get("address")).unwrap_or_default();
    let exposed = v
        .get("exposed")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| !is_loopback(&address));
    let pid = v
        .get("pid")
        .and_then(Value::as_f64)
        .filter(|p| *p >= 0.0 && *p < 4_294_967_296.0)
        .map(|p| p as u64);
    Some(PortRow {
        endpoint: endpoint(&address, port),
        process: process_text(text(v.get("process")), pid, text(v.get("user"))),
        proto,
        address,
        port,
        exposed,
    })
}

/// The rows by port, then tcp before udp, then the address.
pub fn port_rows(ports: &Value) -> Vec<PortRow> {
    let mut rows: Vec<PortRow> = ports
        .get("ports")
        .and_then(Value::as_array)
        .map(|a| a.iter().take(MAX_PORTS).filter_map(port_row).collect())
        .unwrap_or_default();
    rows.sort_by(|a, b| {
        a.port
            .cmp(&b.port)
            .then_with(|| a.proto.cmp(&b.proto))
            .then_with(|| a.address.cmp(&b.address))
    });
    rows
}

/// "24 port · 5 dışa açık".
pub fn ports_text(rows: &[PortRow]) -> String {
    let exposed = rows.iter().filter(|r| r.exposed).count();
    format!("{} port · {exposed} dışa açık", rows.len())
}

pub fn ports_note(ports: &Value) -> Option<String> {
    text(ports.get("note")).or_else(|| {
        (ports.get("partial").and_then(Value::as_bool) == Some(true)).then(|| PARTIAL.into())
    })
}

pub fn product_text(product: &str) -> String {
    match product {
        "windows" => "Windows Güvenlik Duvarı".into(),
        "macos-alf" => "macOS uygulama güvenlik duvarı".into(),
        other => other.to_owned(),
    }
}

pub fn firewall_view(fw: &Value) -> FirewallView {
    let (state_text, state_class) = match fw.get("active").and_then(Value::as_bool) {
        Some(true) => ("Etkin", "ok"),
        Some(false) => ("Kapalı", "warn"),
        None => ("Bilinmiyor", "muted"),
    };
    let mut detail = Vec::new();
    if let Some(p) = text(fw.get("product")) {
        detail.push(format!("Ürün: {}", product_text(&p.to_lowercase())));
    }
    if let Some(n) = fw
        .get("rules")
        .and_then(Value::as_f64)
        .filter(|n| *n >= 0.0)
    {
        detail.push(format!("{} kural", n as u64));
    }
    let profiles = fw
        .get("profiles")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|p| {
                    let name = text(p.get("name"))?;
                    let enabled = p.get("enabled").and_then(Value::as_bool) == Some(true);
                    let mut parts = vec![if enabled { "Etkin" } else { "Kapalı" }.to_owned()];
                    match p
                        .get("defaultInbound")
                        .and_then(Value::as_str)
                        .map(str::to_lowercase)
                        .as_deref()
                    {
                        Some("block") => parts.push("gelen bağlantılar: engelle".into()),
                        Some("allow") => parts.push("gelen bağlantılar: izin ver".into()),
                        _ => {}
                    }
                    Some(ProfileRow {
                        name,
                        text: parts.join(" · "),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    FirewallView {
        state_text: state_text.into(),
        state_class: state_class.into(),
        detail: detail.join(" · "),
        summary: text(fw.get("summary")).unwrap_or_default(),
        profiles,
        note: text(fw.get("error")),
    }
}

/// The check's title in Turkish; the server's own (or the id) otherwise.
pub fn check_title(id: &str, server: Option<String>) -> String {
    match id {
        "reboot_required" => "Bekleyen yeniden başlatma".into(),
        "updates_pending" => "Bekleyen güncellemeler".into(),
        "failed_logins_24h" => "Başarısız girişler (24 saat)".into(),
        "ssh_root_login" => "SSH ile root girişi".into(),
        "ssh_password_auth" => "SSH parola ile giriş".into(),
        "local_admins" => "Yerel yöneticiler".into(),
        "firewall" => "Güvenlik duvarı".into(),
        "exposed_ports" => "Dışa açık portlar".into(),
        "tls_certificates" => "TLS sertifikaları".into(),
        other => server.unwrap_or_else(|| other.to_owned()),
    }
}

fn rank(status: &str) -> u8 {
    match status {
        "critical" => 0,
        "warn" => 1,
        "unknown" => 2,
        _ => 3,
    }
}

/// The checks, the most serious first (the server's order inside each).
pub fn check_rows(security: &Value) -> Vec<CheckRow> {
    let mut rows: Vec<CheckRow> = security
        .get("checks")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    let id = text(c.get("id"))?;
                    let status = match text(c.get("status")).map(|s| s.to_lowercase()).as_deref() {
                        Some(s @ ("ok" | "warn" | "critical")) => s.to_owned(),
                        _ => "unknown".to_owned(),
                    };
                    let (status_text, status_class) = match status.as_str() {
                        "ok" => ("İyi", "ok"),
                        "warn" => ("Uyarı", "warn"),
                        "critical" => ("Kritik", "danger"),
                        _ => ("Bilinmiyor", "muted"),
                    };
                    Some(CheckRow {
                        title: check_title(&id, text(c.get("title"))),
                        id,
                        status,
                        status_text: status_text.into(),
                        status_class: status_class.into(),
                        detail: text(c.get("detail")).unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    // A stable sort keeps the server's order inside each status.
    rows.sort_by_key(|r| rank(&r.status));
    rows
}

/// "1 kritik · 2 uyarı"; None when nothing needs a look.
pub fn checks_warn(rows: &[CheckRow]) -> Option<String> {
    let critical = rows.iter().filter(|r| r.status == "critical").count();
    let warn = rows.iter().filter(|r| r.status == "warn").count();
    let mut parts = Vec::new();
    if critical > 0 {
        parts.push(format!("{critical} kritik"));
    }
    if warn > 0 {
        parts.push(format!("{warn} uyarı"));
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn observed_text(at: Option<&str>) -> Option<String> {
    let at = chrono::DateTime::parse_from_rfc3339(at?).ok()?;
    Some(format!(
        "Son okuma: {}",
        at.with_timezone(&Local).format("%H:%M:%S")
    ))
}

/// A `data` wrapper is looked through.
fn body_of<'a>(v: &'a Value, keys: &[&str]) -> &'a Value {
    if keys.iter().all(|k| v.get(*k).is_none()) {
        if let Some(data) = v.get("data").filter(|d| d.is_object()) {
            return data;
        }
    }
    v
}

// ---- errors in words ----

/// Why a whole read failed. An SSH server's own answers first (not shared,
/// its computer offline), then the device wording.
pub fn error_text(target: &Target, status: u16, body: &Value) -> String {
    let field = |key: &str| body.get(key).and_then(Value::as_str).unwrap_or("");
    let code = field("error");
    if code == "agent_update_required" || field("code") == "agent_update_required" {
        return OLD_AGENT.into();
    }
    if target.is_ssh() {
        if let Some(t) = ssh_error(status, body) {
            return t;
        }
    }
    match (status, code) {
        (409, _) | (_, "device_offline") => OFFLINE.into(),
        (403, "center_scope") | (404, "") | (404, "not_found") => NOT_SUPPORTED.into(),
        (404, "device_not_found") => "Cihaz bulunamadı (kaldırılmış olabilir).".into(),
        (400, _) => crate::containers::BAD_REQUEST.into(),
        (422 | 502 | 504, _) => text_of(body, &["message", "error"])
            .map(|t| part_error_text(&t))
            .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into()),
        _ => ApiError::Http {
            status,
            code: code.to_owned(),
        }
        .message(),
    }
}

// ---- the view ----

/// What each read gave: the answer's body, or why it failed (in words).
pub type Read = Result<Value, String>;

pub fn build_view(target: &Target, name: &str, network: &Read, security: &Read) -> NetView {
    let mut view = NetView {
        title: format!("Ağ ve güvenlik — {name}"),
        ssh: target.is_ssh(),
        readonly_note: READ_ONLY_NOTE.into(),
        ..NetView::default()
    };
    match security {
        Ok(body) => {
            let body = body_of(body, &["checks"]);
            if body.get("ok").and_then(Value::as_bool) == Some(false)
                || (body.get("checks").is_none() && body.get("error").is_some())
            {
                view.security_error = Some(
                    text(body.get("message"))
                        .or_else(|| text(body.get("error")))
                        .map(|e| part_error_text(&e))
                        .unwrap_or_else(|| "Cihaz bu isteği yerine getiremedi.".into()),
                );
            } else {
                view.checks = check_rows(body);
                view.checks_warn = checks_warn(&view.checks);
                view.observed_text = observed_text(body.get("generatedAt").and_then(Value::as_str));
            }
        }
        Err(e) => view.security_error = Some(e.clone()),
    }
    match network {
        Ok(body) => {
            let body = body_of(body, &["ports", "firewall"]);
            match part_error(
                body.get("firewall"),
                &["active", "summary", "product", "profiles"],
            ) {
                Some(e) => view.firewall_error = Some(e),
                None => view.firewall = Some(firewall_view(&body["firewall"])),
            }
            match part_error(body.get("ports"), &["ports", "partial"]) {
                Some(e) => view.ports_error = Some(e),
                None => {
                    let ports = &body["ports"];
                    view.ports = port_rows(ports);
                    view.ports_text = Some(ports_text(&view.ports));
                    view.ports_note = ports_note(ports);
                }
            }
        }
        Err(e) => {
            // One failure for both parts: said once, above the firewall.
            view.firewall_error = Some(e.clone());
        }
    }
    view
}

async fn read(api: &crate::api::Api, token: &str, target: &Target, rest: &str) -> Read {
    match api
        .raw(token, reqwest::Method::GET, &target.path(rest), None)
        .await
    {
        Ok((200, body)) if body.is_object() => Ok(body),
        Ok((200, _)) => Err("Sunucudan beklenmeyen yanıt.".into()),
        Ok((status, body)) => Err(error_text(target, status, &body)),
        Err(e) => Err(e.message()),
    }
}

// ---- commands ----

/// Reads the network and the security summary of a device or (`kind`
/// "ssh") a shared SSH server named `name`, both at once.
#[tauri::command]
pub async fn netsec_load(
    app: tauri::AppHandle,
    id: String,
    kind: Option<String>,
    name: Option<String>,
) -> Result<NetView, String> {
    let target = Target::parse(kind.as_deref(), &id)
        .ok_or_else(|| crate::containers::not_found(kind.as_deref()))?;
    let device = target.name(&app, name.as_deref());
    let (api, token) = crate::session(&app)?;
    let (network, security) = tokio::join!(
        read(&api, &token, &target, "/network"),
        read(&api, &token, &target, "/security")
    );
    Ok(build_view(&target, &device, &network, &security))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::perms::Kind;
    use serde_json::json;

    fn device() -> Target {
        Target {
            kind: Kind::Device,
            id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f".into(),
        }
    }

    fn ssh() -> Target {
        Target {
            kind: Kind::Ssh,
            id: "ssh-0123456789abcdef01234567".into(),
        }
    }

    fn network() -> Value {
        json!({
            "ports": {"ports": [
                {"proto": "tcp", "address": "0.0.0.0", "port": 22, "exposed": true, "pid": 812, "process": "sshd", "user": "root"},
                {"proto": "udp", "address": "::", "port": 53, "exposed": true, "pid": null, "process": null, "user": null},
                {"proto": "tcp", "address": "127.0.0.1", "port": 5432, "exposed": false, "pid": 900, "process": "postgres"},
                {"proto": "tcp", "address": "::", "port": 22, "exposed": true, "pid": 812, "process": "sshd"},
                {"proto": "tcp", "address": "0.0.0.0", "port": 99999},
                "junk"
            ], "partial": true},
            "firewall": {"active": true, "product": "windows", "summary": "3 profiles, all on",
                "profiles": [{"name": "Domain", "enabled": true, "defaultInbound": "block"},
                             {"name": "Public", "enabled": false, "defaultInbound": "weird"}],
                "rules": 42}
        })
    }

    fn security() -> Value {
        json!({"checks": [
            {"id": "local_admins", "status": "ok", "title": "Local administrators", "detail": "root, orhan"},
            {"id": "failed_logins_24h", "status": "critical", "title": "Failed logins", "detail": "312"},
            {"id": "mystery", "status": "warn", "title": "Something new", "detail": "x"},
            {"id": "updates_pending", "status": "bogus"},
            {"status": "ok"}
        ], "generatedAt": "2026-12-11T10:00:00.000Z"})
    }

    #[test]
    fn builds_every_section() {
        let v = build_view(&device(), "web", &Ok(network()), &Ok(security()));
        assert_eq!(v.title, "Ağ ve güvenlik — web");
        assert!(!v.ssh);
        let ports: Vec<(u16, &str)> = v
            .ports
            .iter()
            .map(|p| (p.port, p.address.as_str()))
            .collect();
        assert_eq!(
            ports,
            vec![(22, "0.0.0.0"), (22, "::"), (53, "::"), (5432, "127.0.0.1")]
        );
        assert_eq!(v.ports[0].endpoint, "0.0.0.0:22");
        assert_eq!(v.ports[1].endpoint, "[::]:22");
        assert_eq!(v.ports[0].process, "sshd (812) · root");
        assert_eq!(v.ports[2].process, "—");
        assert!(!v.ports[3].exposed);
        assert_eq!(v.ports_text.as_deref(), Some("4 port · 3 dışa açık"));
        assert_eq!(v.ports_note.as_deref(), Some(PARTIAL));
        let fw = v.firewall.unwrap();
        assert_eq!(fw.state_text, "Etkin");
        assert_eq!(fw.state_class, "ok");
        assert_eq!(fw.detail, "Ürün: Windows Güvenlik Duvarı · 42 kural");
        assert_eq!(fw.profiles[0].text, "Etkin · gelen bağlantılar: engelle");
        assert_eq!(fw.profiles[1].text, "Kapalı");
        let ids: Vec<&str> = v.checks.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "failed_logins_24h",
                "mystery",
                "updates_pending",
                "local_admins"
            ]
        );
        assert_eq!(v.checks[0].title, "Başarısız girişler (24 saat)");
        assert_eq!(v.checks[0].status_class, "danger");
        assert_eq!(v.checks[1].title, "Something new");
        assert_eq!(v.checks[2].status, "unknown");
        assert_eq!(v.checks[2].status_text, "Bilinmiyor");
        assert_eq!(v.checks[3].status_text, "İyi");
        assert_eq!(v.checks_warn.as_deref(), Some("1 kritik · 1 uyarı"));
        assert!(v.observed_text.unwrap().starts_with("Son okuma: "));
        assert!(
            v.security_error.is_none() && v.ports_error.is_none() && v.firewall_error.is_none()
        );
    }

    #[test]
    fn a_failed_part_stands_alone() {
        let body = json!({
            "ports": {"error": "agent_update_required"},
            "firewall": {"active": null, "product": null, "summary": "no firewall found", "error": "needs root"}
        });
        let v = build_view(&device(), "web", &Ok(body), &Err(OFFLINE.into()));
        assert_eq!(v.ports_error.as_deref(), Some(OLD_AGENT));
        assert!(v.ports.is_empty() && v.ports_text.is_none());
        let fw = v.firewall.unwrap();
        assert_eq!(fw.state_text, "Bilinmiyor");
        assert_eq!(fw.note.as_deref(), Some("needs root"));
        assert_eq!(v.security_error.as_deref(), Some(OFFLINE));
        let v = build_view(
            &device(),
            "web",
            &Ok(json!({"data": {"ports": {"ports": [{"port": 80, "address": "0.0.0.0"}]}}})),
            &Ok(json!({"ok": false, "error": "agent_update_required"})),
        );
        assert_eq!(v.ports[0].proto, "tcp");
        assert!(v.ports[0].exposed, "no flag: not loopback is exposed");
        assert_eq!(v.firewall_error.as_deref(), Some(MISSING));
        assert_eq!(v.security_error.as_deref(), Some(OLD_AGENT));
        let v = build_view(
            &device(),
            "web",
            &Err("x".into()),
            &Ok(json!({"checks": []})),
        );
        assert_eq!(v.firewall_error.as_deref(), Some("x"));
        assert!(v.checks.is_empty() && v.checks_warn.is_none());
    }

    #[test]
    fn errors_in_words() {
        assert_eq!(
            error_text(&device(), 409, &json!({"error": "device_offline"})),
            OFFLINE
        );
        assert_eq!(
            error_text(
                &device(),
                422,
                &json!({"ok": false, "error": "agent_update_required"})
            ),
            OLD_AGENT
        );
        assert_eq!(error_text(&device(), 404, &json!({})), NOT_SUPPORTED);
        assert_eq!(
            error_text(
                &device(),
                422,
                &json!({"error": "x", "message": "Could not read sockets."})
            ),
            "Could not read sockets."
        );
        assert_eq!(
            error_text(
                &ssh(),
                409,
                &json!({"ok": false, "error": "The computer is offline.", "code": "connector_offline"})
            ),
            crate::containers::CONNECTOR_OFFLINE
        );
        assert_eq!(
            error_text(
                &ssh(),
                404,
                &json!({"ok": false, "code": "target_not_found"})
            ),
            crate::containers::SSH_NOT_FOUND
        );
        assert_eq!(
            part_error_text("connector_offline"),
            crate::containers::CONNECTOR_OFFLINE
        );
        assert_eq!(
            part_error_text("The device timed out."),
            "The device timed out."
        );
    }

    #[test]
    fn small_helpers() {
        assert!(is_loopback("::1") && is_loopback("127.0.0.53") && !is_loopback("0.0.0.0"));
        assert_eq!(endpoint("", 53), "*:53");
        assert_eq!(product_text("macos-alf"), "macOS uygulama güvenlik duvarı");
        assert_eq!(
            check_title("firewall", Some("Firewall".into())),
            "Güvenlik duvarı"
        );
        assert_eq!(check_title("new_one", None), "new_one");
        assert_eq!(
            ports_note(&json!({"note": "run as root to see all processes", "partial": true}))
                .as_deref(),
            Some("run as root to see all processes")
        );
        assert!(ports_note(&json!({"partial": false})).is_none());
        let long = "x".repeat(500);
        let rows = check_rows(&json!({"checks": [{"id": "a", "status": "ok", "detail": long}]}));
        assert_eq!(rows[0].detail.chars().count(), 300);
    }
}
