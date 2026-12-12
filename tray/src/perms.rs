//! Yapay zekâ yetkileri: one agent device's or shared SSH server's AI
//! permissions (docs/AI_PERMISSIONS.md), in the app instead of the web panel.
//!
//! The same screen as the web dialog (gateway/ui/src/pages/AiPermissions.tsx):
//! trust level with an optional time limit, run as user/root, the safety net
//! and the command allowlist. Routes, all admin and audited:
//! PUT {base}/trust {level, minutes?}, PUT {base}/run-as {runAs},
//! PUT {base}/safety-net {enabled, allowPower},
//! GET/POST {base}/command-allowlist, DELETE {base}/command-allowlist/{id},
//! with {base} = /api/devices/{id} or /api/ssh-targets/{target_id}.
//!
//! The app signs in as a Center, so every widening asks for the current
//! password: any trust raise (re-choosing a full duration included), run as
//! root, the safety net off, shutdown/reboot allowed, and adding an allowed
//! command. Narrowing needs none. The rules, the requests and the error texts
//! are here (tested); the window only shows the result.
use crate::api::{Api, ApiError};
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

/// What the person on a Linux machine runs once so root can be turned on.
pub const ROOT_INSTALL_COMMAND: &str =
    "curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root";

/// "Yapay zekâ yetkileri kaydedildi."
pub const SAVED: &str = "Yapay zekâ yetkileri kaydedildi.";

/// The full-trust time limits: label and minutes (None: no limit).
pub const DURATIONS: [(&str, Option<u32>); 5] = [
    ("1 saat", Some(60)),
    ("4 saat", Some(240)),
    ("24 saat", Some(1440)),
    ("7 gün", Some(10080)),
    ("Süre sınırı yok", None),
];

/// The longest allowed command pattern (the server's limit).
pub const PATTERN_MAX: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Device,
    Ssh,
}

impl Kind {
    pub fn parse(text: &str) -> Option<Kind> {
        match text {
            "device" => Some(Kind::Device),
            "ssh" => Some(Kind::Ssh),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust {
    Strict,
    Standard,
    Full,
}

impl Trust {
    pub fn parse(text: &str) -> Option<Trust> {
        match text {
            "strict" => Some(Trust::Strict),
            "standard" => Some(Trust::Standard),
            "full" => Some(Trust::Full),
            _ => None,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Trust::Strict => "strict",
            Trust::Standard => "standard",
            Trust::Full => "full",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Trust::Strict => "Sıkı",
            Trust::Standard => "Standart",
            Trust::Full => "Tam",
        }
    }

    fn text(self, kind: Kind) -> &'static str {
        match (self, kind) {
            (Trust::Strict, _) => {
                "Her yüksek riskli işlem onay ister; izinli komut listesi kullanılmaz."
            }
            (Trust::Standard, _) => {
                "İzinli komutlar onaysız çalışır, diğer yüksek riskli işlemler onay ister."
            }
            (Trust::Full, Kind::Device) => "Yapay zekâ komutları, Docker işlemlerini ve zamanlanmış görev değişikliklerini onay beklemeden yapar.",
            (Trust::Full, Kind::Ssh) => "Yapay zekâ bu sunucuda komutları, dosya, Docker ve sunucu değişikliklerini onay beklemeden yapar.",
        }
    }
}

/// Valid ids only ever reach a URL.
pub fn valid_id(kind: Kind, id: &str) -> bool {
    match kind {
        Kind::Device => crate::procs::valid_id(id),
        Kind::Ssh => {
            id.len() == 28
                && id.starts_with("ssh-")
                && id[4..]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }
    }
}

pub(crate) fn base_path(kind: Kind, id: &str) -> String {
    match kind {
        Kind::Device => format!("/api/devices/{id}"),
        Kind::Ssh => format!("/api/ssh-targets/{id}"),
    }
}

// ---- the subject, as the server reports it ----

/// A device (GET /api/devices item) or an SSH target (GET /api/ssh-targets
/// item) with what this screen needs; missing fields take the server's defaults.
#[derive(Clone, Debug, PartialEq)]
pub struct Subject {
    pub kind: Kind,
    pub id: String,
    pub name: String,
    /// The effective level: a full trust whose time ran out is standard.
    pub trust: Trust,
    pub full_until: Option<String>,
    pub root: bool,
    /// Shown as root (run as root, or the whole agent runs as root).
    pub shows_root: bool,
    pub root_capable: bool,
    pub safety: bool,
    pub power: bool,
    /// SSH: "readonly" or "approval".
    pub preset: Option<String>,
    /// SSH: the computer the server is reached through.
    pub center_name: Option<String>,
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

impl Subject {
    pub fn parse(kind: Kind, v: &Value, now: DateTime<Utc>) -> Option<Subject> {
        let id = match kind {
            Kind::Device => text(v, "id")?,
            Kind::Ssh => text(v, "target_id").or_else(|| text(v, "id"))?,
        };
        let full_until = text(v, "trust_full_until");
        let mut trust = text(v, "trust_level")
            .and_then(|t| Trust::parse(&t))
            .unwrap_or(Trust::Standard);
        let expired = full_until
            .as_deref()
            .and_then(|u| DateTime::parse_from_rfc3339(u).ok())
            .is_some_and(|u| u.with_timezone(&Utc) <= now);
        if trust == Trust::Full && expired {
            trust = Trust::Standard;
        }
        let root = text(v, "run_as").as_deref() == Some("root");
        let flag = |key: &str| v.get(key).and_then(Value::as_bool);
        Some(Subject {
            kind,
            name: text(v, "name").unwrap_or_else(|| id.clone()),
            id,
            trust,
            full_until: if trust == Trust::Full {
                full_until
            } else {
                None
            },
            root,
            shows_root: root || flag("agent_root") == Some(true),
            root_capable: flag("root_capable") == Some(true),
            safety: flag("safety_net") != Some(false),
            power: flag("safety_net_allow_power") == Some(true),
            preset: text(v, "preset"),
            center_name: text(v, "center_name"),
        })
    }
}

/// The subject among a list reply's items.
pub fn find_subject(kind: Kind, id: &str, body: &Value, now: DateTime<Utc>) -> Option<Subject> {
    body.get("items")?
        .as_array()?
        .iter()
        .filter_map(|v| Subject::parse(kind, v, now))
        .find(|s| s.id == id)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AllowEntry {
    pub id: String,
    pub pattern: String,
}

pub fn parse_allowlist(body: &Value) -> Option<Vec<AllowEntry>> {
    let items = body.get("items")?.as_array()?;
    Some(
        items
            .iter()
            .filter_map(|v| {
                Some(AllowEntry {
                    id: text(v, "id")?,
                    pattern: v.get("pattern")?.as_str()?.to_owned(),
                })
            })
            .collect(),
    )
}

// ---- the form and what saving it does ----

/// What the window's controls say.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Form {
    pub trust: String,
    /// The chosen full-trust duration (index into DURATIONS); None: not
    /// chosen (keeps a running full trust's limit).
    pub duration: Option<usize>,
    pub run_as: String,
    pub safety: bool,
    pub power: bool,
}

impl Form {
    /// The controls as they start: the subject's current values.
    pub fn of(subject: &Subject) -> Form {
        Form {
            trust: subject.trust.key().into(),
            duration: None,
            run_as: if subject.root { "root" } else { "user" }.into(),
            safety: subject.safety,
            power: subject.power,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub send_trust: bool,
    /// Minutes sent with full trust (None: no limit).
    pub minutes: Option<u32>,
    pub run_as_changed: bool,
    pub safety_changed: bool,
    /// The change widens: "Mevcut şifren" is needed.
    pub needs_password: bool,
    pub changed: bool,
    /// The duration button shown as chosen.
    pub duration_index: Option<usize>,
    /// "Süre sınırı olmadan tam güven…" under the durations.
    pub no_limit_warning: bool,
    /// "Root tam yönetici yetkisidir".
    pub root_warning: bool,
    /// "Güvenlik ağını kapatmak…".
    pub safety_warning: bool,
}

pub fn plan(subject: &Subject, form: &Form) -> Plan {
    let trust = Trust::parse(&form.trust).unwrap_or(subject.trust);
    let duration = form.duration.filter(|i| *i < DURATIONS.len());
    let duration_index = if trust != Trust::Full {
        None
    } else {
        duration.or(if subject.trust == Trust::Full {
            None
        } else {
            Some(0)
        })
    };
    let send_trust = trust != subject.trust || (trust == Trust::Full && duration.is_some());
    let minutes = duration_index.and_then(|i| DURATIONS[i].1);
    let root = match form.run_as.as_str() {
        "root" => subject.root_capable || subject.root,
        "user" => false,
        _ => subject.root,
    };
    let run_as_changed = root != subject.root;
    // The power switch only counts while the safety net stays on (it is hidden otherwise).
    let power = if form.safety {
        form.power
    } else {
        subject.power
    };
    let safety_changed = form.safety != subject.safety || power != subject.power;
    let trust_raise = send_trust && (trust > subject.trust || trust == Trust::Full);
    let needs_password = trust_raise
        || (root && run_as_changed)
        || (!form.safety && subject.safety)
        || (power && !subject.power);
    Plan {
        send_trust,
        minutes: if trust == Trust::Full { minutes } else { None },
        run_as_changed,
        safety_changed,
        needs_password,
        changed: send_trust || run_as_changed || safety_changed,
        duration_index,
        no_limit_warning: duration_index.is_some_and(|i| DURATIONS[i].1.is_none()),
        root_warning: root && run_as_changed,
        safety_warning: !form.safety && subject.safety,
    }
}

/// The PUT requests of one save, in order: (path, body). The password goes
/// with every request of the save when one was typed.
pub fn requests(subject: &Subject, form: &Form, password: &str) -> Vec<(String, Value)> {
    let p = plan(subject, form);
    let base = base_path(subject.kind, &subject.id);
    let with_password = |mut body: Value| {
        if !password.is_empty() {
            body["currentPassword"] = Value::from(password);
        }
        body
    };
    let mut out = Vec::new();
    if p.send_trust {
        let trust = Trust::parse(&form.trust).unwrap_or(subject.trust);
        let mut body = json!({ "level": trust.key() });
        if let Some(minutes) = p.minutes {
            body["minutes"] = Value::from(minutes);
        }
        out.push((format!("{base}/trust"), with_password(body)));
    }
    if p.run_as_changed {
        let run_as = if subject.root { "user" } else { "root" };
        out.push((
            format!("{base}/run-as"),
            with_password(json!({ "runAs": run_as })),
        ));
    }
    if p.safety_changed {
        let power = if form.safety {
            form.power
        } else {
            subject.power
        };
        out.push((
            format!("{base}/safety-net"),
            with_password(json!({ "enabled": form.safety, "allowPower": power })),
        ));
    }
    out
}

/// POST {base}/command-allowlist's body; None when the pattern is empty or too long.
pub fn allow_body(pattern: &str, password: &str) -> Option<Value> {
    let pattern = pattern.trim();
    if pattern.is_empty() || pattern.chars().count() > PATTERN_MAX {
        return None;
    }
    let mut body = json!({ "pattern": pattern });
    if !password.is_empty() {
        body["currentPassword"] = Value::from(password);
    }
    Some(body)
}

// ---- errors in words ----

/// Why a change was refused: the known codes in Turkish, else the server's
/// `message`, else its `error`.
pub fn error_text(status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (_, "reauthentication_failed") => "Şifre yanlış ya da gerekli.".into(),
        (403, "forbidden") => "Bu işlem için yönetici yetkisi gerekir.".into(),
        (_, "pattern_not_allowed") => "Bu komut eklenemez.".into(),
        (_, "pattern_exists") => "Bu komut zaten listede.".into(),
        (_, "allowlist_full") => "Liste dolu.".into(),
        (403, "center_scope") => {
            "Bu sunucu yapay zekâ yetkilerinin uygulamadan değiştirilmesini henüz desteklemiyor."
                .into()
        }
        _ => text(body, "message")
            .or_else(|| text(body, "error"))
            .map(|t| t.chars().take(300).collect())
            .unwrap_or_else(|| {
                ApiError::Http {
                    status,
                    code: String::new(),
                }
                .message()
            }),
    }
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Badge {
    pub text: String,
    pub warn: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustOption {
    pub key: &'static str,
    pub title: &'static str,
    pub text: &'static str,
    pub current: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub ok: bool,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermView {
    pub kind: String,
    pub id: String,
    pub name: String,
    /// "Yapay zekâ yetkileri — <name>".
    pub title: String,
    pub description: String,
    /// SSH shared read-only: the info box.
    pub readonly: bool,
    pub badges: Vec<Badge>,
    /// "Tam güven bitişi: …" or "Tam güven süresiz açık."
    pub until_text: Option<String>,
    pub trust_options: Vec<TrustOption>,
    pub durations: Vec<&'static str>,
    pub user_text: &'static str,
    pub root_text: &'static str,
    pub root_capable: bool,
    /// Shown when root cannot be chosen.
    pub root_off_title: Option<&'static str>,
    pub root_off_text: Option<&'static str>,
    /// Device: the command the person on the machine runs once.
    pub root_command: Option<&'static str>,
    pub allow_empty_text: &'static str,
    /// The controls' starting values (the subject's current ones).
    pub form: Form,
    pub allow: Vec<AllowEntry>,
    /// The allowlist could not be read.
    pub allow_error: Option<String>,
    /// The subject could not be read (shown instead of the form).
    pub error: Option<String>,
    pub loading: bool,
    pub notice: Option<Notice>,
}

/// "20.11.2026 09:14" in this computer's time.
fn local_time(iso: &str) -> Option<String> {
    let at = DateTime::parse_from_rfc3339(iso).ok()?;
    Some(
        at.with_timezone(&Local)
            .format("%d.%m.%Y %H:%M")
            .to_string(),
    )
}

pub fn title(name: &str) -> String {
    format!("Yapay zekâ yetkileri — {name}")
}

pub fn badges(subject: &Subject) -> Vec<Badge> {
    let mut out = vec![
        Badge {
            text: format!("Güven: {}", subject.trust.title()),
            warn: subject.trust == Trust::Full,
        },
        Badge {
            text: if subject.shows_root {
                "Root olarak"
            } else {
                "Kullanıcı olarak"
            }
            .into(),
            warn: subject.shows_root,
        },
    ];
    if !subject.safety {
        out.push(Badge {
            text: "Güvenlik ağı kapalı".into(),
            warn: true,
        });
    }
    out
}

pub fn until_text(subject: &Subject) -> Option<String> {
    if subject.trust != Trust::Full {
        return None;
    }
    Some(match subject.full_until.as_deref().and_then(local_time) {
        Some(at) => format!("Tam güven bitişi: {at}"),
        None => "Tam güven süresiz açık.".into(),
    })
}

pub fn build_view(
    subject: &Subject,
    allow: Vec<AllowEntry>,
    allow_error: Option<String>,
    notice: Option<Notice>,
) -> PermView {
    let ssh = subject.kind == Kind::Ssh;
    let description = if ssh {
        format!(
            "Yapay zekânın bu SSH sunucusunda ne yapabileceğini seç. Sunucuya bu bilgisayar üzerinden erişilir: {}. Bu ayarları yapay zekâ istemcileri değiştiremez.",
            subject.center_name.as_deref().unwrap_or("—")
        )
    } else {
        "Yapay zekânın bu cihazda ne yapabileceğini seç. Bu ayarları yalnızca yöneticiler değiştirebilir; yapay zekâ istemcileri değiştiremez.".into()
    };
    let (root_off_title, root_off_text) = match (subject.root_capable || subject.root, ssh) {
        (true, _) => (None, None),
        (false, true) => (
            Some("Bu sunucuda sudo kapalı"),
            Some("Root için önce o bilgisayarda izin verilmeli; buradan tek başına açılamaz. O bilgisayarda: WECOMMANDER → sunucu → Yapay zekâ erişimi → sudo: izinli (sudoers)."),
        ),
        (false, false) => (
            Some("Bu cihazda root kapalı"),
            Some("Root yetkisi önce makinenin kendisinde açılmalı; buradan tek başına açılamaz. Makinedeki kişi şu komutu bir kez çalıştırsın, sonra burada açabilirsin:"),
        ),
    };
    PermView {
        kind: if ssh { "ssh" } else { "device" }.into(),
        id: subject.id.clone(),
        name: subject.name.clone(),
        title: title(&subject.name),
        description,
        readonly: ssh && subject.preset.as_deref() == Some("readonly"),
        badges: badges(subject),
        until_text: until_text(subject),
        trust_options: [Trust::Strict, Trust::Standard, Trust::Full]
            .into_iter()
            .map(|t| TrustOption {
                key: t.key(),
                title: t.title(),
                text: t.text(subject.kind),
                current: t == subject.trust,
            })
            .collect(),
        durations: DURATIONS.iter().map(|d| d.0).collect(),
        user_text: if ssh {
            "Komutlar ve dosya yazmaları SSH kullanıcısıyla çalışır (önerilen)."
        } else {
            "Komutlar, görevler, terminaller ve dosya yazmaları agent servis kullanıcısıyla çalışır (önerilen)."
        },
        root_text: if ssh {
            "Komutlar ve dosya yazmaları sunucuda sudo -n ile root olarak çalışır."
        } else {
            "Komutlar, görevler, terminaller ve dosya yazmaları sudo ile root olarak çalışır. Dosya araçları yine izinli klasörlerle sınırlıdır."
        },
        root_capable: subject.root_capable || subject.root,
        root_off_title,
        root_off_text,
        root_command: (!ssh && root_off_title.is_some()).then_some(ROOT_INSTALL_COMMAND),
        allow_empty_text: if ssh {
            "Bu sunucuda izinli komut yok."
        } else {
            "Bu cihazda izinli komut yok."
        },
        form: Form::of(subject),
        allow,
        allow_error,
        error: None,
        loading: false,
        notice,
    }
}

/// While the subject cannot be read: the title and the reason only.
pub fn error_view(kind: Kind, id: &str, name: &str, error: String) -> PermView {
    PermView {
        kind: if kind == Kind::Ssh { "ssh" } else { "device" }.into(),
        id: id.to_owned(),
        name: name.to_owned(),
        title: title(name),
        error: Some(error),
        ..PermView::default()
    }
}

// ---- the open screen's subject, kept for the checks ----

#[derive(Clone, Debug)]
struct Open {
    subject: Subject,
    allow: Vec<AllowEntry>,
    allow_error: Option<String>,
}

static OPEN: Mutex<Option<Open>> = Mutex::new(None);

async fn read_subject(api: &Api, token: &str, kind: Kind, id: &str) -> Result<Subject, String> {
    let path = match kind {
        Kind::Device => "/api/devices",
        Kind::Ssh => "/api/ssh-targets",
    };
    match api.raw(token, reqwest::Method::GET, path, None).await {
        Ok((200, body)) => find_subject(kind, id, &body, Utc::now()).ok_or_else(|| {
            match kind {
                Kind::Device => "Cihaz bulunamadı (kaldırılmış olabilir).",
                Kind::Ssh => "Sunucu bulunamadı (artık paylaşılmıyor olabilir).",
            }
            .into()
        }),
        Ok((status, body)) => Err(error_text(status, &body)),
        Err(e) => Err(e.message()),
    }
}

async fn read_allow(
    api: &Api,
    token: &str,
    kind: Kind,
    id: &str,
) -> (Vec<AllowEntry>, Option<String>) {
    let path = format!("{}/command-allowlist", base_path(kind, id));
    match api.raw(token, reqwest::Method::GET, &path, None).await {
        Ok((200, body)) => match parse_allowlist(&body) {
            Some(items) => (items, None),
            None => (Vec::new(), Some("İzinli komutlar okunamadı.".into())),
        },
        Ok((status, body)) => (Vec::new(), Some(error_text(status, &body))),
        Err(e) => (Vec::new(), Some(e.message())),
    }
}

/// Reads the subject and its allowlist again and keeps them for the checks.
async fn reload(
    api: &Api,
    token: &str,
    kind: Kind,
    id: &str,
    name: &str,
    notice: Option<Notice>,
) -> PermView {
    match read_subject(api, token, kind, id).await {
        Ok(subject) => {
            let (allow, allow_error) = read_allow(api, token, kind, id).await;
            let view = build_view(&subject, allow.clone(), allow_error.clone(), notice);
            *OPEN.lock().unwrap() = Some(Open {
                subject,
                allow,
                allow_error,
            });
            view
        }
        Err(error) => {
            // A failed re-read after a change keeps the last known values.
            let kept = OPEN
                .lock()
                .unwrap()
                .clone()
                .filter(|o| o.subject.id == id && o.subject.kind == kind);
            match (kept, notice) {
                (Some(open), Some(notice)) => {
                    build_view(&open.subject, open.allow, open.allow_error, Some(notice))
                }
                _ => {
                    *OPEN.lock().unwrap() = None;
                    error_view(kind, id, name, error)
                }
            }
        }
    }
}

fn current() -> Result<Open, String> {
    OPEN.lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "Yapay zekâ yetkileri açık değil.".into())
}

// ---- commands ----

/// Opens the screen: reads the device or SSH server and its allowed commands.
#[tauri::command]
pub async fn permissions_open(
    app: tauri::AppHandle,
    kind: String,
    id: String,
    name: String,
) -> Result<PermView, String> {
    let kind = Kind::parse(&kind).ok_or("Bilinmeyen tür.")?;
    if !valid_id(kind, &id) {
        return Err("Bulunamadı.".into());
    }
    *OPEN.lock().unwrap() = None;
    let (api, token) = crate::session(&app)?;
    Ok(reload(&api, &token, kind, &id, &name, None).await)
}

/// What the controls would change: password needed, anything to save, warnings.
#[tauri::command]
pub fn permissions_check(form: Form) -> Result<Plan, String> {
    Ok(plan(&current()?.subject, &form))
}

/// "Kaydet": the changed parts, in order; stops at the first refusal. The
/// view comes back re-read with the result as its notice.
#[tauri::command]
pub async fn permissions_save(
    app: tauri::AppHandle,
    form: Form,
    password: String,
) -> Result<PermView, String> {
    let open = current()?;
    let subject = open.subject;
    let p = plan(&subject, &form);
    if !p.changed {
        return Err("Değişiklik yok.".into());
    }
    if p.needs_password && password.is_empty() {
        return Err("Mevcut şifreni yaz.".into());
    }
    let (api, token) = crate::session(&app)?;
    let mut failure = None;
    for (path, body) in requests(&subject, &form, &password) {
        match api
            .raw(&token, reqwest::Method::PUT, &path, Some(body))
            .await
        {
            Ok((status, _)) if (200..300).contains(&status) => {}
            Ok((status, body)) => {
                failure = Some(error_text(status, &body));
                break;
            }
            Err(e) => {
                failure = Some(e.message());
                break;
            }
        }
    }
    let notice = match failure {
        Some(text) => Notice { ok: false, text },
        None => Notice {
            ok: true,
            text: SAVED.into(),
        },
    };
    // The device list and İzleme show the new values too.
    crate::wake(&app);
    Ok(reload(
        &api,
        &token,
        subject.kind,
        &subject.id,
        &subject.name,
        Some(notice),
    )
    .await)
}

/// "Ekle": adds one allowed command at once (always needs the password).
#[tauri::command]
pub async fn permissions_allow_add(
    app: tauri::AppHandle,
    pattern: String,
    password: String,
) -> Result<PermView, String> {
    let subject = current()?.subject;
    if password.is_empty() {
        return Err("Mevcut şifreni yaz.".into());
    }
    let body = allow_body(&pattern, &password).ok_or("Bu komut eklenemez.")?;
    let (api, token) = crate::session(&app)?;
    let path = format!("{}/command-allowlist", base_path(subject.kind, &subject.id));
    let notice = match api
        .raw(&token, reqwest::Method::POST, &path, Some(body))
        .await
    {
        Ok((status, _)) if (200..300).contains(&status) => None,
        Ok((status, body)) => Some(error_text(status, &body)),
        Err(e) => Some(e.message()),
    }
    .map(|text| Notice { ok: false, text });
    let failed = notice.is_some();
    let view = reload(
        &api,
        &token,
        subject.kind,
        &subject.id,
        &subject.name,
        notice,
    )
    .await;
    if failed {
        // The window keeps the pattern and the password for another try.
        return Err(view
            .notice
            .map(|n| n.text)
            .unwrap_or_else(|| "Eklenemedi.".into()));
    }
    Ok(view)
}

/// "Kaldır": removes one allowed command at once.
#[tauri::command]
pub async fn permissions_allow_remove(
    app: tauri::AppHandle,
    entry: String,
) -> Result<PermView, String> {
    let subject = current()?.subject;
    if !crate::procs::valid_id(&entry) {
        return Err("Bulunamadı.".into());
    }
    let (api, token) = crate::session(&app)?;
    let path = format!(
        "{}/command-allowlist/{entry}",
        base_path(subject.kind, &subject.id)
    );
    let notice = match api.raw(&token, reqwest::Method::DELETE, &path, None).await {
        Ok((status, _)) if (200..300).contains(&status) => None,
        Ok((status, body)) => Some(error_text(status, &body)),
        Err(e) => Some(e.message()),
    }
    .map(|text| Notice { ok: false, text });
    Ok(reload(
        &api,
        &token,
        subject.kind,
        &subject.id,
        &subject.name,
        notice,
    )
    .await)
}

/// The screen closed.
#[tauri::command]
pub fn permissions_close() {
    *OPEN.lock().unwrap() = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEV: &str = "99413e59-492a-4b60-b53a-9c36d5433112";
    const SSH: &str = "ssh-0123456789abcdef01234567";

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-12T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn device(v: Value) -> Subject {
        Subject::parse(Kind::Device, &v, now()).unwrap()
    }

    fn base() -> Subject {
        device(json!({"id": DEV, "name": "Web", "root_capable": true}))
    }

    fn form(trust: &str, duration: Option<usize>, run_as: &str, safety: bool, power: bool) -> Form {
        Form {
            trust: trust.into(),
            duration,
            run_as: run_as.into(),
            safety,
            power,
        }
    }

    #[test]
    fn parses_defaults_and_expired_full_trust() {
        let s = device(json!({"id": DEV, "name": "Web"}));
        assert_eq!(s.trust, Trust::Standard);
        assert!(s.safety && !s.power && !s.root && !s.root_capable);
        let s = device(json!({"id": DEV, "name": "Web", "trust_level": "full",
            "trust_full_until": "2026-12-12T09:00:00Z"}));
        assert_eq!(s.trust, Trust::Standard);
        assert_eq!(s.full_until, None);
        let s = device(json!({"id": DEV, "name": "Web", "trust_level": "full",
            "trust_full_until": "2026-12-12T11:00:00.000Z", "run_as": "user", "agent_root": true,
            "safety_net": false, "safety_net_allow_power": true}));
        assert_eq!(s.trust, Trust::Full);
        assert!(s.shows_root && !s.root && !s.safety && s.power);
        let body = json!({"items": [
            {"target_id": SSH, "name": "db", "center_id": "c", "center_name": "Ofis", "online": true,
             "preset": "readonly", "sudo": "never", "trust_level": "strict", "trust_full_until": null,
             "run_as": "user", "root_capable": false, "safety_net": true, "safety_net_allow_power": false}
        ]});
        let t = find_subject(Kind::Ssh, SSH, &body, now()).unwrap();
        assert_eq!(
            (t.trust, t.preset.as_deref(), t.center_name.as_deref()),
            (Trust::Strict, Some("readonly"), Some("Ofis"))
        );
        assert!(find_subject(Kind::Ssh, "ssh-x", &body, now()).is_none());
        assert!(valid_id(Kind::Ssh, SSH) && valid_id(Kind::Device, DEV));
        assert!(!valid_id(Kind::Ssh, "ssh-0123456789ABCDEF01234567"));
        assert!(!valid_id(Kind::Ssh, "../x"));
    }

    #[test]
    fn narrowing_needs_no_password_widening_does() {
        let s = base();
        let same = plan(&s, &Form::of(&s));
        assert!(!same.changed && !same.needs_password);
        // Strict: narrowing.
        let p = plan(&s, &form("strict", None, "user", true, false));
        assert!(p.changed && p.send_trust && !p.needs_password);
        // Strict → standard: a raise.
        let strict = device(json!({"id": DEV, "name": "Web", "trust_level": "strict"}));
        assert!(plan(&strict, &form("standard", None, "user", true, false)).needs_password);
        // Full: 1 saat by default, password needed.
        let p = plan(&s, &form("full", None, "user", true, false));
        assert_eq!(
            (p.duration_index, p.minutes, p.needs_password),
            (Some(0), Some(60), true)
        );
        // No limit: warning, no minutes.
        let p = plan(&s, &form("full", Some(4), "user", true, false));
        assert!(p.no_limit_warning && p.minutes.is_none());
        // Already full: unchanged unless a duration is chosen again.
        let full = device(json!({"id": DEV, "name": "Web", "trust_level": "full"}));
        let p = plan(&full, &form("full", None, "user", true, false));
        assert!(!p.changed && p.duration_index.is_none());
        let p = plan(&full, &form("full", Some(1), "user", true, false));
        assert!(p.send_trust && p.needs_password && p.minutes == Some(240));
        // Full → standard: narrowing.
        assert!(!plan(&full, &form("standard", None, "user", true, false)).needs_password);
        // Root: widening, only when capable.
        let p = plan(&s, &form("standard", None, "root", true, false));
        assert!(p.run_as_changed && p.needs_password && p.root_warning);
        let no_root = device(json!({"id": DEV, "name": "Web"}));
        assert!(!plan(&no_root, &form("standard", None, "root", true, false)).changed);
        let root = device(json!({"id": DEV, "name": "Web", "run_as": "root"}));
        let p = plan(&root, &form("standard", None, "user", true, false));
        assert!(p.run_as_changed && !p.needs_password);
        // Safety net off / power on widen; the reverse does not.
        let p = plan(&s, &form("standard", None, "user", false, false));
        assert!(p.safety_changed && p.needs_password && p.safety_warning);
        assert!(plan(&s, &form("standard", None, "user", true, true)).needs_password);
        let open = device(
            json!({"id": DEV, "name": "Web", "safety_net": false, "safety_net_allow_power": true}),
        );
        let p = plan(&open, &form("standard", None, "user", true, true));
        assert!(p.safety_changed && !p.needs_password);
        // The hidden power switch does not count while the net is off.
        assert!(!plan(&open, &form("standard", None, "user", false, false)).changed);
    }

    #[test]
    fn builds_requests_in_order_with_the_password() {
        let s = base();
        let reqs = requests(&s, &form("full", Some(2), "root", false, false), "pw");
        let paths: Vec<_> = reqs.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(
            paths,
            [
                format!("/api/devices/{DEV}/trust"),
                format!("/api/devices/{DEV}/run-as"),
                format!("/api/devices/{DEV}/safety-net"),
            ]
        );
        assert_eq!(
            reqs[0].1,
            json!({"level": "full", "minutes": 1440, "currentPassword": "pw"})
        );
        assert_eq!(reqs[1].1, json!({"runAs": "root", "currentPassword": "pw"}));
        assert_eq!(
            reqs[2].1,
            json!({"enabled": false, "allowPower": false, "currentPassword": "pw"})
        );
        // No limit: no minutes. Narrowing without a password: none sent.
        let reqs = requests(&s, &form("full", Some(4), "user", true, false), "pw");
        assert_eq!(reqs[0].1, json!({"level": "full", "currentPassword": "pw"}));
        let reqs = requests(&s, &form("strict", None, "user", true, false), "");
        assert_eq!(
            reqs,
            vec![(
                format!("/api/devices/{DEV}/trust"),
                json!({"level": "strict"})
            )]
        );
        let ssh =
            Subject::parse(Kind::Ssh, &json!({"target_id": SSH, "name": "db"}), now()).unwrap();
        let reqs = requests(&ssh, &form("standard", None, "user", true, true), "pw");
        assert_eq!(reqs[0].0, format!("/api/ssh-targets/{SSH}/safety-net"));
        assert!(requests(&s, &Form::of(&s), "pw").is_empty());
        assert_eq!(
            allow_body("  df -h ", "pw"),
            Some(json!({"pattern": "df -h", "currentPassword": "pw"}))
        );
        assert_eq!(allow_body(" ", "pw"), None);
        assert_eq!(allow_body(&"x".repeat(513), "pw"), None);
        assert_eq!(
            parse_allowlist(
                &json!({"items": [{"id": "a", "pattern": "df -h", "created_at": "x"}, {"x": 1}]})
            ),
            Some(vec![AllowEntry {
                id: "a".into(),
                pattern: "df -h".into()
            }])
        );
    }

    #[test]
    fn errors_in_words() {
        let e = |status, body| error_text(status, &body);
        assert_eq!(
            e(403, json!({"error": "reauthentication_failed"})),
            "Şifre yanlış ya da gerekli."
        );
        assert_eq!(
            e(403, json!({"error": "forbidden"})),
            "Bu işlem için yönetici yetkisi gerekir."
        );
        assert_eq!(
            e(400, json!({"error": "pattern_not_allowed"})),
            "Bu komut eklenemez."
        );
        assert_eq!(
            e(409, json!({"error": "pattern_exists"})),
            "Bu komut zaten listede."
        );
        assert_eq!(e(409, json!({"error": "allowlist_full"})), "Liste dolu.");
        assert_eq!(
            e(
                409,
                json!({"error": "device_not_root_capable", "message": "Run the installer."})
            ),
            "Run the installer."
        );
        assert_eq!(
            e(404, json!({"error": "target_not_found"})),
            "target_not_found"
        );
        assert!(e(500, Value::Null).contains("500"));
    }

    #[test]
    fn view_texts() {
        let full = device(
            json!({"id": DEV, "name": "Web", "trust_level": "full", "run_as": "root",
            "root_capable": true, "safety_net": false}),
        );
        let v = build_view(&full, vec![], None, None);
        assert_eq!(v.title, "Yapay zekâ yetkileri — Web");
        let texts: Vec<_> = v.badges.iter().map(|b| (b.text.as_str(), b.warn)).collect();
        assert_eq!(
            texts,
            [
                ("Güven: Tam", true),
                ("Root olarak", true),
                ("Güvenlik ağı kapalı", true)
            ]
        );
        assert_eq!(v.until_text.as_deref(), Some("Tam güven süresiz açık."));
        assert!(v.trust_options[2].current && v.root_command.is_none());
        assert_eq!(v.form.run_as, "root");
        let timed = device(json!({"id": DEV, "name": "Web", "trust_level": "full",
            "trust_full_until": "2026-12-13T10:00:00Z"}));
        assert!(until_text(&timed)
            .unwrap()
            .starts_with("Tam güven bitişi: "));
        let plain = device(json!({"id": DEV, "name": "Web"}));
        let v = build_view(&plain, vec![], None, None);
        assert_eq!(v.badges.len(), 2);
        assert_eq!(v.badges[1].text, "Kullanıcı olarak");
        assert_eq!(v.until_text, None);
        assert_eq!(v.root_command, Some(ROOT_INSTALL_COMMAND));
        assert_eq!(v.root_off_title, Some("Bu cihazda root kapalı"));
        assert!(v.trust_options[2].text.contains("Docker işlemlerini"));
        let ssh = Subject::parse(
            Kind::Ssh,
            &json!({"target_id": SSH, "name": "db", "center_name": "Ofis", "preset": "readonly"}),
            now(),
        )
        .unwrap();
        let v = build_view(&ssh, vec![], None, None);
        assert!(v.readonly && v.root_command.is_none());
        assert!(v.description.contains("Ofis"));
        assert_eq!(v.root_off_title, Some("Bu sunucuda sudo kapalı"));
        assert!(v.trust_options[2].text.contains("bu sunucuda"));
        assert_eq!(v.allow_empty_text, "Bu sunucuda izinli komut yok.");
        let v = error_view(Kind::Ssh, SSH, "db", "x".into());
        assert_eq!((v.kind.as_str(), v.error.as_deref()), ("ssh", Some("x")));
    }
}
