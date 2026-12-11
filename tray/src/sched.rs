//! Zamanlanmış görevler: WECOMMANDER's own scheduled tasks, stored on the
//! server (docs/SCHEDULED_TASKS.md). The server runs them when due: on a
//! device through its agent, on a saved SSH host through the app that saved
//! the host. Owner and admin change them; a viewer only reads (403).
//!
//! The same behaviour and wording as the Windows and macOS apps
//! (center-windows/Core/ScheduledTasks.cs, center-macos ScheduledTasks.swift):
//! schedules in words, run statuses, the editor's checks and the request
//! bodies live here with unit tests; the window only renders. This app
//! creates tasks for agent devices; tasks of saved SSH hosts (made in the
//! Windows or macOS app) are listed, toggled, run, edited and deleted here but
//! run by the app that saved the host.
use crate::api::ApiError;
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;

pub const DEFAULT_TIMEOUT: i64 = 600;
pub const NOTIFY_VALUES: [&str; 3] = ["failure", "always", "never"];
/// Days in the week picker order (Monday first; 0 = Sunday, as in cron).
pub const WEEK_ORDER: [u32; 7] = [1, 2, 3, 4, 5, 6, 0];

// ---- gateway shapes ----

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Target {
    pub kind: String,
    pub device_id: Option<String>,
    pub center_id: Option<String>,
    pub host_id: Option<String>,
    pub host_label: Option<String>,
}

impl Target {
    pub fn is_ssh(&self) -> bool {
        self.kind == "ssh"
    }

    pub fn device(id: &str) -> Target {
        Target {
            kind: "device".into(),
            device_id: Some(id.to_owned()),
            ..Target::default()
        }
    }

    /// The choice key the editor's menu uses.
    pub fn key(&self) -> String {
        if self.is_ssh() {
            format!(
                "ssh:{}:{}",
                self.center_id.as_deref().unwrap_or(""),
                self.host_id.as_deref().unwrap_or("")
            )
        } else {
            format!("device:{}", self.device_id.as_deref().unwrap_or(""))
        }
    }

    pub fn json(&self) -> Value {
        if self.is_ssh() {
            json!({
                "kind": "ssh",
                "centerId": self.center_id.as_deref().unwrap_or(""),
                "hostId": self.host_id.as_deref().unwrap_or(""),
                "hostLabel": self.host_label.as_deref().unwrap_or(""),
            })
        } else {
            json!({ "kind": "device", "deviceId": self.device_id.as_deref().unwrap_or("") })
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Schedule {
    pub kind: String,
    pub expr: Option<String>,
    pub minutes: Option<i64>,
    /// RFC 3339.
    pub at: Option<String>,
}

impl Schedule {
    pub fn cron(expr: &str) -> Schedule {
        Schedule {
            kind: "cron".into(),
            expr: Some(expr.trim().to_owned()),
            ..Schedule::default()
        }
    }

    pub fn json(&self) -> Value {
        match self.kind.as_str() {
            "interval" => json!({ "kind": "interval", "minutes": self.minutes.unwrap_or(0) }),
            "once" => json!({ "kind": "once", "at": self.at.as_deref().unwrap_or("") }),
            _ => json!({ "kind": "cron", "expr": self.expr.as_deref().unwrap_or("") }),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
    pub id: String,
    pub task_id: String,
    pub scheduled_for: Option<String>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub status: String,
    pub exit_code: Option<i64>,
    pub output: Option<String>,
    pub runner: Option<String>,
    pub trigger: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub target: Target,
    /// The device's name (device targets, newer gateways).
    pub target_label: Option<String>,
    pub command: String,
    pub schedule: Schedule,
    pub timezone: Option<String>,
    pub enabled: bool,
    pub timeout_sec: Option<i64>,
    pub notify: Option<String>,
    pub next_run_at: Option<String>,
    pub last_run: Option<Run>,
}

/// `{items: [...]}`, skipping entries that do not parse.
fn items<T: for<'de> Deserialize<'de>>(body: &Value) -> Vec<T> {
    body.get("items")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|v| serde_json::from_value(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

pub fn parse_tasks(body: &Value) -> Vec<Task> {
    let mut tasks: Vec<Task> = items(body);
    tasks.retain(|t| !t.id.is_empty());
    tasks.sort_by_cached_key(|t| t.name.to_lowercase());
    tasks
}

pub fn parse_runs(body: &Value) -> Vec<Run> {
    items(body)
}

// ---- times ----

pub fn parse_time(text: Option<&str>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text?.trim())
        .ok()
        .map(|t| t.with_timezone(&Utc))
}

/// "20.11.2026 03:00" in `tz`; "—" when none.
pub fn local_time<Tz: TimeZone>(time: Option<DateTime<Utc>>, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    match time {
        Some(t) => t.with_timezone(tz).format("%d.%m.%Y %H:%M").to_string(),
        None => "—".into(),
    }
}

/// "2026-11-20T06:00:00Z": a time as the server takes it.
pub fn utc_text(time: DateTime<Utc>) -> String {
    time.format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

/// The IANA zone from the /etc/localtime link ("/usr/share/zoneinfo/Europe/Istanbul").
pub fn zone_from_link(link: &str) -> Option<String> {
    let (_, zone) = link.split_once("zoneinfo/")?;
    let zone = zone
        .trim_start_matches("posix/")
        .trim_start_matches("right/");
    (zone.contains('/') || zone == "UTC").then(|| zone.to_owned())
}

/// This computer's IANA time zone; Europe/Istanbul when it has none.
pub fn default_time_zone() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim_start_matches(':');
        if tz.contains('/') && !tz.starts_with('/') {
            return tz.to_owned();
        }
    }
    if let Some(zone) = std::fs::read_link("/etc/localtime")
        .ok()
        .and_then(|p| zone_from_link(&p.to_string_lossy()))
    {
        return zone;
    }
    if let Ok(text) = std::fs::read_to_string("/etc/timezone") {
        let zone = text.trim();
        if zone.contains('/') || zone == "UTC" {
            return zone.to_owned();
        }
    }
    "Europe/Istanbul".into()
}

// ---- schedules, statuses and labels in words ----

/// One or two ASCII digits as a number.
fn small(text: &str) -> Option<u32> {
    if text.is_empty() || text.len() > 2 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// The day name used in "Her {0} saat {1}" (0 = Sunday, as in cron).
pub fn day(weekday: u32) -> &'static str {
    match weekday % 7 {
        1 => "pazartesi",
        2 => "salı",
        3 => "çarşamba",
        4 => "perşembe",
        5 => "cuma",
        6 => "cumartesi",
        _ => "pazar",
    }
}

/// "Her gün saat 03:00", "Her 15 dakikada bir", "Bir kez: 20.11.2026 09:00";
/// anything else as the cron text.
pub fn describe<Tz: TimeZone>(s: &Schedule, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    match s.kind.as_str() {
        "interval" => {
            let m = s.minutes.unwrap_or(0);
            if m >= 60 && m % 1440 == 0 {
                return format!("Her {} günde bir", m / 1440);
            }
            if m >= 60 && m % 60 == 0 {
                return format!("Her {} saatte bir", m / 60);
            }
            return format!("Her {m} dakikada bir");
        }
        "once" => {
            return match parse_time(s.at.as_deref()) {
                Some(at) => format!("Bir kez: {}", local_time(Some(at), tz)),
                None => "Bir kez".into(),
            }
        }
        _ => {}
    }
    let expr = s.expr.as_deref().unwrap_or("").trim();
    let f: Vec<&str> = expr.split_whitespace().collect();
    if f.len() != 5 {
        return format!("Gelişmiş (cron): {expr}");
    }
    if let (Some(minute), Some(hour)) = (small(f[0]), small(f[1])) {
        if minute < 60 && hour < 24 && f[3] == "*" {
            let time = format!("{hour:02}:{minute:02}");
            if f[2] == "*" && f[4] == "*" {
                return format!("Her gün saat {time}");
            }
            if f[2] == "*" && f[4] == "1-5" {
                return format!("Hafta içi her gün saat {time}");
            }
            if f[2] == "*" && (f[4] == "0,6" || f[4] == "6,0") {
                return format!("Hafta sonu her gün saat {time}");
            }
            if f[2] == "*" {
                if let Some(d) = small(f[4]).filter(|d| *d <= 7) {
                    return format!("Her {} saat {time}", day(d));
                }
            }
            if f[4] == "*" {
                if let Some(dom) = small(f[2]).filter(|d| (1..=31).contains(d)) {
                    return format!("Her ayın {dom}. günü saat {time}");
                }
            }
        }
    }
    if f[1] == "*" && f[2] == "*" && f[3] == "*" && f[4] == "*" {
        if let Some(every) = f[0]
            .strip_prefix("*/")
            .and_then(|n| n.parse::<u32>().ok())
            .filter(|n| *n > 0)
        {
            return format!("Her {every} dakikada bir");
        }
        if let Some(minute) = small(f[0]).filter(|m| *m < 60) {
            return format!("Her saat, {minute}. dakikada");
        }
    }
    format!("Gelişmiş (cron): {expr}")
}

/// The badge text for a run status.
pub fn status_text(status: Option<&str>) -> String {
    match status.unwrap_or("") {
        "succeeded" => "Başarılı".into(),
        "failed" => "Başarısız".into(),
        "missed" => "Kaçırıldı".into(),
        "running" => "Çalışıyor".into(),
        "queued" => "Sırada".into(),
        "skipped" => "Atlandı".into(),
        "cancelled" => "İptal edildi".into(),
        "" => "Henüz çalışmadı".into(),
        other => other.into(),
    }
}

/// Badge colour family: good, bad, warn, busy or none.
pub fn tone(status: Option<&str>) -> &'static str {
    match status.unwrap_or("") {
        "succeeded" => "good",
        "failed" => "bad",
        "missed" | "skipped" | "cancelled" => "warn",
        "running" | "queued" => "busy",
        _ => "none",
    }
}

pub fn notify_label(notify: &str) -> &'static str {
    match notify {
        "always" => "Her çalışmada bildir",
        "never" => "Bildirme",
        _ => "Yalnız başarısız olunca bildir",
    }
}

/// Who may change scheduled tasks: owner and admin (an unknown role is left
/// to the server, which answers 403).
pub fn can_edit(role: Option<&str>) -> bool {
    match role {
        None | Some("") => true,
        Some(role) => role == "owner" || role == "admin",
    }
}

pub const READ_ONLY: &str =
    "Zamanlanmış görevleri yalnız sahip ve yöneticiler değiştirebilir; sen yalnız görüntüleyebilirsin.";

pub const SUBTITLE: &str = "WECOMMANDER bu görevleri zamanı gelince kendisi çalıştırır: cihazlarda ajan, kayıtlı SSH sunucularında o sunucuyu kaydeden Windows ya da macOS uygulaması.";

pub const EMPTY: &str = "Henüz zamanlanmış görev yok. Yedek, temizlik ya da rapor gibi düzenli işleri burada tanımla; zamanı gelince sunucu çalıştırır.";

/// "Cihaz: Web", "Sunucu (SSH): db (başka bir bilgisayardan çalışır)".
pub fn target_text(
    target: &Target,
    label: Option<&str>,
    device_names: &[(String, String)],
    own_center: Option<&str>,
) -> String {
    if target.is_ssh() {
        let name = target
            .host_label
            .as_deref()
            .or(target.host_id.as_deref())
            .unwrap_or("?");
        let text = format!("Sunucu (SSH): {name}");
        let mine = own_center.unwrap_or("");
        if !mine.is_empty() && target.center_id.as_deref() == Some(mine) {
            return text;
        }
        return text + " (başka bir bilgisayardan çalışır)";
    }
    let known = device_names
        .iter()
        .find(|(id, _)| Some(id.as_str()) == target.device_id.as_deref())
        .map(|(_, name)| name.as_str());
    format!(
        "Cihaz: {}",
        known
            .or(label.filter(|l| !l.is_empty()))
            .unwrap_or("bilinmeyen cihaz")
    )
}

/// Under the target menu: who runs the task.
pub fn target_hint(target: Option<&Target>) -> &'static str {
    match target {
        None => "",
        Some(t) if t.is_ssh() => "Kayıtlı SSH sunucusundaki görevi o sunucuyu kaydeden bilgisayardaki uygulama çalıştırır: o sırada uygulama açık ve oturumu açık olmalı, sunucuya parola sorulmadan bağlanabilmeli. 15 dakika içinde çalıştırılamazsa Kaçırıldı sayılır.",
        Some(_) => "Görevi cihazdaki ajan çalıştırır (bilgisayarın kapalı olsa da). Ajanın kendi kuralları (kısıtlı mod, izin listesi) yine geçerlidir; cihaz o sırada çevrimdışıysa Kaçırıldı sayılır.",
    }
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// "Cihaz: Web · Her gün saat 03:00".
    pub where_when: String,
    pub enabled: bool,
    /// "Sonraki çalışma: …", "Kapalı: zamanında çalışmaz.", "Sonraki çalışma yok."
    pub next_text: String,
    /// The last run's badge.
    pub status_text: String,
    pub tone: &'static str,
    /// "Son çalışma: 20.11.2026 03:00"; empty when it never ran.
    pub last_text: String,
    pub command: String,
    pub is_ssh: bool,
}

pub fn row_for<Tz: TimeZone>(
    task: &Task,
    device_names: &[(String, String)],
    own_center: Option<&str>,
    tz: &Tz,
) -> TaskRow
where
    Tz::Offset: std::fmt::Display,
{
    let next_text = if !task.enabled {
        "Kapalı: zamanında çalışmaz.".to_owned()
    } else {
        match parse_time(task.next_run_at.as_deref()) {
            Some(next) => format!("Sonraki çalışma: {}", local_time(Some(next), tz)),
            None => "Sonraki çalışma yok.".into(),
        }
    };
    let last = task.last_run.as_ref();
    TaskRow {
        id: task.id.clone(),
        name: task.name.clone(),
        description: task.description.clone().filter(|d| !d.trim().is_empty()),
        where_when: format!(
            "{} · {}",
            target_text(
                &task.target,
                task.target_label.as_deref(),
                device_names,
                own_center
            ),
            describe(&task.schedule, tz)
        ),
        enabled: task.enabled,
        next_text,
        status_text: status_text(last.map(|r| r.status.as_str())),
        tone: tone(last.map(|r| r.status.as_str())),
        last_text: last
            .map(|r| format!("Son çalışma: {}", local_time(run_shown_at(r), tz)))
            .unwrap_or_default(),
        command: task.command.clone(),
        is_ssh: task.target.is_ssh(),
    }
}

/// The time shown for a run: when it finished, started or was due.
fn run_shown_at(r: &Run) -> Option<DateTime<Utc>> {
    parse_time(r.finished_at.as_deref())
        .or_else(|| parse_time(r.started_at.as_deref()))
        .or_else(|| parse_time(r.scheduled_for.as_deref()))
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRow {
    pub id: String,
    pub status_text: String,
    pub tone: &'static str,
    /// "20.11.2026 03:00 · Zamanında · çıkış kodu 0 · 2 sn".
    pub line: String,
    /// The error (if any) and the output.
    pub details: String,
}

pub fn run_row<Tz: TimeZone>(r: &Run, tz: &Tz) -> RunRow
where
    Tz::Offset: std::fmt::Display,
{
    let started = parse_time(r.started_at.as_deref());
    let mut parts = vec![local_time(
        started.or_else(|| parse_time(r.scheduled_for.as_deref())),
        tz,
    )];
    parts.push(if r.trigger.as_deref() == Some("manual") {
        "Elle başlatıldı".into()
    } else {
        "Zamanında".into()
    });
    if let Some(code) = r.exit_code {
        parts.push(format!("çıkış kodu {code}"));
    }
    if let (Some(s), Some(f)) = (started, parse_time(r.finished_at.as_deref())) {
        let secs = ((f - s).num_milliseconds() as f64 / 1000.0)
            .round()
            .max(0.0) as i64;
        parts.push(format!("{secs} sn"));
    }
    let mut details = Vec::new();
    if let Some(e) = r.error.as_deref().filter(|e| !e.trim().is_empty()) {
        details.push(format!("Hata: {e}"));
    }
    let output = r.output.as_deref().unwrap_or("");
    details.push(if output.is_empty() {
        "(çıktı yok)".into()
    } else {
        output.to_owned()
    });
    RunRow {
        id: r.id.clone(),
        status_text: status_text(Some(r.status.as_str())),
        tone: tone(Some(r.status.as_str())),
        line: parts.join(" · "),
        details: details.join("\n\n"),
    }
}

// ---- the editor ----

/// The editor's fields, as the window sends them back.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Form {
    pub name: String,
    pub description: String,
    /// A choice key ("device:<id>", "ssh:<center>:<host>").
    pub target: String,
    pub command: String,
    /// 0 daily, 1 weekly, 2 interval, 3 once, 4 cron.
    pub mode: u8,
    pub hour: u32,
    pub minute: u32,
    /// 0 = Sunday, as in cron.
    pub weekday: u32,
    pub minutes: i64,
    /// "2026-12-12T09:00" in this computer's time.
    pub once_at: String,
    pub expr: String,
    pub timezone: String,
    pub timeout_sec: i64,
    pub notify: String,
    pub enabled: bool,
}

impl Default for Form {
    fn default() -> Self {
        Form {
            name: String::new(),
            description: String::new(),
            target: String::new(),
            command: String::new(),
            mode: 0,
            hour: 3,
            minute: 0,
            weekday: 1,
            minutes: 60,
            once_at: String::new(),
            expr: String::new(),
            timezone: String::new(),
            timeout_sec: DEFAULT_TIMEOUT,
            notify: "failure".into(),
            enabled: true,
        }
    }
}

fn local_input<Tz: TimeZone>(time: DateTime<Utc>, tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    time.with_timezone(tz).format("%Y-%m-%dT%H:%M").to_string()
}

/// A new task's fields: every day at 03:00 in this computer's zone.
pub fn new_form<Tz: TimeZone>(zone: &str, now: DateTime<Utc>, tz: &Tz) -> Form
where
    Tz::Offset: std::fmt::Display,
{
    Form {
        timezone: zone.to_owned(),
        once_at: local_input(now + chrono::Duration::hours(1), tz),
        ..Form::default()
    }
}

/// The editor's fields for an existing task.
pub fn form_for<Tz: TimeZone>(task: &Task, zone: &str, now: DateTime<Utc>, tz: &Tz) -> Form
where
    Tz::Offset: std::fmt::Display,
{
    let mut form = new_form(zone, now, tz);
    form.name = task.name.clone();
    form.description = task.description.clone().unwrap_or_default();
    form.target = task.target.key();
    form.command = task.command.clone();
    if let Some(z) = task
        .timezone
        .as_deref()
        .map(str::trim)
        .filter(|z| !z.is_empty())
    {
        form.timezone = z.to_owned();
    }
    form.enabled = task.enabled;
    form.timeout_sec = task.timeout_sec.unwrap_or(DEFAULT_TIMEOUT);
    form.notify = task.notify.clone().unwrap_or_else(|| "failure".into());
    let s = &task.schedule;
    match s.kind.as_str() {
        "interval" => {
            form.mode = 2;
            form.minutes = s.minutes.unwrap_or(60);
        }
        "once" => {
            form.mode = 3;
            if let Some(at) = parse_time(s.at.as_deref()) {
                form.once_at = local_input(at, tz);
            }
        }
        _ => {
            let expr = s.expr.as_deref().unwrap_or("").trim().to_owned();
            form.mode = 4;
            let f: Vec<&str> = expr.split_whitespace().collect();
            if f.len() == 5 && f[2] == "*" && f[3] == "*" {
                if let (Some(minute), Some(hour)) = (small(f[0]), small(f[1])) {
                    if minute < 60 && hour < 24 {
                        if f[4] == "*" {
                            (form.mode, form.hour, form.minute) = (0, hour, minute);
                        } else if let Some(d) = small(f[4]).filter(|d| *d <= 7) {
                            (form.mode, form.hour, form.minute, form.weekday) =
                                (1, hour, minute, d % 7);
                        }
                    }
                }
            }
            form.expr = expr;
        }
    }
    form
}

/// The schedule the form describes.
pub fn schedule_for<Tz: TimeZone>(form: &Form, tz: &Tz) -> Result<Schedule, String> {
    let (hour, minute) = (form.hour.min(23), form.minute.min(59));
    Ok(match form.mode {
        0 => Schedule::cron(&format!("{minute} {hour} * * *")),
        1 => Schedule::cron(&format!("{minute} {hour} * * {}", form.weekday % 7)),
        2 => Schedule {
            kind: "interval".into(),
            minutes: Some(form.minutes),
            ..Schedule::default()
        },
        3 => {
            let local = NaiveDateTime::parse_from_str(form.once_at.trim(), "%Y-%m-%dT%H:%M")
                .map_err(|_| "Tek seferlik çalışma için tarih ve saat seç.".to_owned())?;
            let at = tz.from_local_datetime(&local).earliest().ok_or_else(|| {
                "Bu saat bu bilgisayarın saatinde yok (yaz saati geçişi).".to_owned()
            })?;
            Schedule {
                kind: "once".into(),
                at: Some(utc_text(at.with_timezone(&Utc))),
                ..Schedule::default()
            }
        }
        _ => Schedule::cron(&form.expr),
    })
}

/// A quick shape check (five fields); the server validates fully and the
/// preview shows its message.
pub fn cron_looks_valid(expr: Option<&str>) -> bool {
    let Some(expr) = expr else { return false };
    let parts: Vec<&str> = expr.split_whitespace().collect();
    parts.len() == 5
        && parts.iter().all(|p| {
            p.chars()
                .all(|c| c.is_ascii_alphanumeric() || "*/,-?".contains(c))
        })
}

pub const CRON_SHAPE: &str =
    "Cron ifadesi beş alandan oluşmalı (dakika saat gün ay haftanın günü).";

/// Why the form cannot be saved (None: it can).
pub fn validate(
    form: &Form,
    target: Option<&Target>,
    schedule: &Schedule,
    now: DateTime<Utc>,
) -> Option<String> {
    let name = form.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Some("Ad 1 ile 80 karakter arasında olmalı.".into());
    }
    if form.description.trim().chars().count() > 500 {
        return Some("Açıklama en fazla 500 karakter olabilir.".into());
    }
    if target.is_none() {
        return Some("Görevin çalışacağı hedefi seç.".into());
    }
    if form.command.trim().is_empty() {
        return Some("Çalıştırılacak komutu yaz.".into());
    }
    if form.command.chars().count() > 4000 {
        return Some("Komut en fazla 4000 karakter olabilir.".into());
    }
    if !(10..=3600).contains(&form.timeout_sec) {
        return Some("Zaman aşımı 10 ile 3600 saniye arasında olmalı.".into());
    }
    if !NOTIFY_VALUES.contains(&form.notify.as_str()) {
        return Some("Bildirim seçimi geçersiz.".into());
    }
    match schedule.kind.as_str() {
        "interval" => {
            if !(5..=10080).contains(&schedule.minutes.unwrap_or(0)) {
                return Some("Aralık 5 ile 10080 dakika arasında olmalı.".into());
            }
        }
        "once" => {
            if !parse_time(schedule.at.as_deref()).is_some_and(|at| at > now) {
                return Some("Tek seferlik çalışma zamanı gelecekte olmalı.".into());
            }
        }
        _ => {
            if !cron_looks_valid(schedule.expr.as_deref()) {
                return Some(CRON_SHAPE.into());
            }
        }
    }
    None
}

/// The POST /api/scheduled-tasks body (PATCH takes the same fields).
pub fn draft_json(form: &Form, target: &Target, schedule: &Schedule) -> Value {
    let about = form.description.trim();
    let zone = form.timezone.trim();
    json!({
        "name": form.name.trim(),
        // A string even when empty: the server takes no null here.
        "description": about,
        "target": target.json(),
        "command": form.command,
        "schedule": schedule.json(),
        "timezone": if zone.is_empty() { default_time_zone() } else { zone.to_owned() },
        "enabled": form.enabled,
        "timeoutSec": form.timeout_sec,
        "notify": form.notify,
    })
}

/// A choice in the editor's target menu.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub label: String,
    pub hint: &'static str,
    #[serde(skip)]
    pub target: Target,
}

/// The workspace's devices by name; the task's own target first when it is
/// not one of them (an SSH host, a removed device).
pub fn choices(
    devices: &[(String, String)],
    current: Option<(&Target, Option<&str>)>,
    own_center: Option<&str>,
) -> Vec<Choice> {
    let mut sorted: Vec<&(String, String)> = devices.iter().collect();
    sorted.sort_by_cached_key(|(_, name)| name.to_lowercase());
    let mut out: Vec<Choice> = sorted
        .into_iter()
        .map(|(id, name)| {
            let target = Target::device(id);
            Choice {
                key: target.key(),
                label: format!("Cihaz: {name}"),
                hint: target_hint(Some(&target)),
                target,
            }
        })
        .collect();
    if let Some((target, label)) = current {
        if !out.iter().any(|c| c.key == target.key()) {
            out.insert(
                0,
                Choice {
                    key: target.key(),
                    label: target_text(target, label, devices, own_center),
                    hint: target_hint(Some(target)),
                    target: target.clone(),
                },
            );
        }
    }
    out
}

/// "Komutu onayla": the exact command and target before anything is saved.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirm {
    pub target_text: String,
    pub schedule_text: String,
    pub command: String,
    pub footer: String,
    pub disabled_note: Option<String>,
    pub save_label: String,
}

pub fn confirm_for<Tz: TimeZone>(
    form: &Form,
    target_label: &str,
    schedule: &Schedule,
    editing: bool,
    tz: &Tz,
) -> Confirm
where
    Tz::Offset: std::fmt::Display,
{
    let zone = form.timezone.trim();
    Confirm {
        target_text: format!("Hedef: {target_label}"),
        schedule_text: format!(
            "Zamanlama: {} ({})",
            describe(schedule, tz),
            if zone.is_empty() {
                "Europe/Istanbul"
            } else {
                zone
            }
        ),
        command: form.command.clone(),
        footer: format!(
            "Zaman aşımı: {} sn · {}",
            form.timeout_sec,
            notify_label(&form.notify)
        ),
        disabled_note: (!form.enabled)
            .then(|| "Görev kapalı kaydedilecek; açana kadar zamanında çalışmaz.".to_owned()),
        save_label: if editing { "Kaydet" } else { "Oluştur" }.into(),
    }
}

/// The preview under the schedule: the words, then the next five times (or why not).
pub fn preview_text<Tz: TimeZone>(schedule: &Schedule, next: &[String], tz: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let words = describe(schedule, tz);
    let times: Vec<String> = next
        .iter()
        .filter_map(|t| parse_time(Some(t)))
        .map(|t| local_time(Some(t), tz))
        .collect();
    if times.is_empty() {
        format!("{words}\nBu zamanlamayla bir daha çalışmaz.")
    } else {
        format!("{words}\n{}", times.join("\n"))
    }
}

// ---- errors in words ----

fn message(body: &Value) -> Option<String> {
    body.get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(|m| m.chars().take(300).collect())
}

/// A refusal on the scheduled tasks screen in words.
pub fn error_text(status: u16, body: &Value) -> String {
    let code = body
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    match (status, code.as_str()) {
        (403, "center_scope") => "Bu sunucu zamanlanmış görevleri henüz desteklemiyor.".into(),
        (403, _) => READ_ONLY.into(),
        (404, "not_found") if message(body).is_some() => {
            "Görev bulunamadı (silinmiş olabilir). Listeyi yenile.".into()
        }
        (404, _) => "Bu sunucu zamanlanmış görevleri henüz desteklemiyor.".into(),
        (400, _) => match message(body) {
            Some(m) => format!("İstek geçersiz. {m}"),
            None => "İstek geçersiz.".into(),
        },
        (402, _) => "Zamanlanmış görevler için ücretli bir plan gerekiyor.".into(),
        (409, "scheduled_task_limit") => match body.get("limit").and_then(Value::as_i64) {
            Some(limit) => format!("Planın en fazla {limit} zamanlanmış göreve izin veriyor."),
            None => "Planının zamanlanmış görev sınırına ulaştın.".into(),
        },
        _ => ApiError::Http { status, code }.message(),
    }
}

/// Task ids are uuids; anything else never reaches the URL.
pub fn valid_id(id: &str) -> bool {
    id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

// ---- commands ----

/// The last list, for the editor and the confirmation texts.
static TASKS: Mutex<Vec<Task>> = Mutex::new(Vec::new());

struct Context {
    api: crate::api::Api,
    token: String,
    devices: Vec<(String, String)>,
    own_center: Option<String>,
    role: Option<String>,
}

fn context(app: &tauri::AppHandle) -> Result<Context, String> {
    use tauri::Manager;
    let (api, token) = crate::session(app)?;
    let state = app.state::<crate::AppState>();
    let inner = state.inner.lock().unwrap();
    Ok(Context {
        api,
        token,
        devices: inner
            .devices
            .iter()
            .map(|d| (d.id.clone(), d.name.clone()))
            .collect(),
        own_center: inner.me.as_ref().map(|m| m.center_id.clone()),
        role: inner.me.as_ref().map(|m| m.role.clone()),
    })
}

async fn call(
    ctx: &Context,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    match ctx.api.raw(&ctx.token, method, path, body).await {
        Ok((status, body)) if (200..300).contains(&status) => Ok(body),
        Ok((status, body)) => Err(error_text(status, &body)),
        Err(e) => Err(e.message()),
    }
}

fn task(id: &str) -> Option<Task> {
    TASKS.lock().unwrap().iter().find(|t| t.id == id).cloned()
}

fn checked(id: &str) -> Result<(), String> {
    if valid_id(id) {
        Ok(())
    } else {
        Err("Görev bulunamadı.".into())
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListView {
    pub items: Vec<TaskRow>,
    pub can_edit: bool,
    pub read_only: Option<&'static str>,
    pub subtitle: &'static str,
    pub empty: &'static str,
}

#[tauri::command]
pub async fn sched_list(app: tauri::AppHandle) -> Result<ListView, String> {
    let ctx = context(&app)?;
    let body = call(&ctx, reqwest::Method::GET, "/api/scheduled-tasks", None).await?;
    let tasks = parse_tasks(&body);
    let items = tasks
        .iter()
        .map(|t| row_for(t, &ctx.devices, ctx.own_center.as_deref(), &Local))
        .collect();
    *TASKS.lock().unwrap() = tasks;
    let can_edit = can_edit(ctx.role.as_deref());
    Ok(ListView {
        items,
        can_edit,
        read_only: (!can_edit).then_some(READ_ONLY),
        subtitle: SUBTITLE,
        empty: EMPTY,
    })
}

#[tauri::command]
pub async fn sched_set_enabled(
    app: tauri::AppHandle,
    id: String,
    enabled: bool,
) -> Result<String, String> {
    checked(&id)?;
    let ctx = context(&app)?;
    let name = task(&id).map(|t| t.name).unwrap_or_default();
    let path = format!("/api/scheduled-tasks/{id}");
    call(
        &ctx,
        reqwest::Method::PATCH,
        &path,
        Some(json!({ "enabled": enabled })),
    )
    .await?;
    Ok(if enabled {
        format!("{name} açıldı.")
    } else {
        format!("{name} kapatıldı; zamanında çalışmayacak.")
    })
}

#[tauri::command]
pub async fn sched_run(app: tauri::AppHandle, id: String) -> Result<String, String> {
    checked(&id)?;
    let ctx = context(&app)?;
    let found = task(&id);
    let path = format!("/api/scheduled-tasks/{id}/run");
    call(&ctx, reqwest::Method::POST, &path, Some(json!({}))).await?;
    let name = found.as_ref().map(|t| t.name.as_str()).unwrap_or("");
    Ok(if found.as_ref().is_some_and(|t| t.target.is_ssh()) {
        format!(
            "{name} sıraya alındı; sunucuyu kaydeden bilgisayardaki uygulama birazdan çalıştırır."
        )
    } else {
        format!("{name} sıraya alındı; cihazdaki ajan birazdan çalıştırır.")
    })
}

#[tauri::command]
pub async fn sched_delete(app: tauri::AppHandle, id: String) -> Result<String, String> {
    checked(&id)?;
    let ctx = context(&app)?;
    let name = task(&id).map(|t| t.name).unwrap_or_default();
    let path = format!("/api/scheduled-tasks/{id}");
    call(&ctx, reqwest::Method::DELETE, &path, None).await?;
    Ok(format!("{name} silindi."))
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunsView {
    pub title: String,
    pub runs: Vec<RunRow>,
}

#[tauri::command]
pub async fn sched_runs(app: tauri::AppHandle, id: String) -> Result<RunsView, String> {
    checked(&id)?;
    let ctx = context(&app)?;
    let path = format!("/api/scheduled-tasks/{id}/runs?limit=50");
    let body = call(&ctx, reqwest::Method::GET, &path, None).await?;
    let name = task(&id).map(|t| t.name).unwrap_or_default();
    Ok(RunsView {
        title: format!("{name}: çalışma geçmişi"),
        runs: parse_runs(&body)
            .iter()
            .map(|r| run_row(r, &Local))
            .collect(),
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Editor {
    pub title: &'static str,
    pub form: Form,
    pub choices: Vec<Choice>,
    pub week: Vec<(u32, &'static str)>,
    pub notify: Vec<(&'static str, &'static str)>,
}

/// The editor for a new task (no id) or an existing one.
#[tauri::command]
pub fn sched_editor(app: tauri::AppHandle, id: Option<String>) -> Result<Editor, String> {
    let ctx = context(&app)?;
    if !can_edit(ctx.role.as_deref()) {
        return Err(READ_ONLY.into());
    }
    let zone = default_time_zone();
    let now = Utc::now();
    let existing = match id.as_deref() {
        Some(id) => Some(task(id).ok_or("Görev bulunamadı. Listeyi yenile.")?),
        None => None,
    };
    let choices = choices(
        &ctx.devices,
        existing
            .as_ref()
            .map(|t| (&t.target, t.target_label.as_deref())),
        ctx.own_center.as_deref(),
    );
    let form = match &existing {
        Some(t) => form_for(t, &zone, now, &Local),
        None => Form {
            target: choices.first().map(|c| c.key.clone()).unwrap_or_default(),
            ..new_form(&zone, now, &Local)
        },
    };
    Ok(Editor {
        title: if existing.is_some() {
            "Zamanlanmış görevi düzenle"
        } else {
            "Yeni zamanlanmış görev"
        },
        form,
        choices,
        week: WEEK_ORDER.iter().map(|d| (*d, day(*d))).collect(),
        notify: NOTIFY_VALUES
            .iter()
            .map(|v| (*v, notify_label(v)))
            .collect(),
    })
}

/// The form's target, schedule and body; Err with why it cannot be saved.
fn resolve(
    ctx: &Context,
    id: Option<&str>,
    form: &Form,
) -> Result<(Target, Schedule, String), String> {
    let existing = id.and_then(task);
    let choices = choices(
        &ctx.devices,
        existing
            .as_ref()
            .map(|t| (&t.target, t.target_label.as_deref())),
        ctx.own_center.as_deref(),
    );
    let choice = choices.iter().find(|c| c.key == form.target);
    let schedule = schedule_for(form, &Local)?;
    if let Some(problem) = validate(form, choice.map(|c| &c.target), &schedule, Utc::now()) {
        return Err(problem);
    }
    let choice = choice.ok_or("Görevin çalışacağı hedefi seç.")?;
    Ok((choice.target.clone(), schedule, choice.label.clone()))
}

/// "Devam": the checks, then the confirmation texts.
#[tauri::command]
pub fn sched_check(
    app: tauri::AppHandle,
    id: Option<String>,
    form: Form,
) -> Result<Confirm, String> {
    let ctx = context(&app)?;
    let (_, schedule, label) = resolve(&ctx, id.as_deref(), &form)?;
    Ok(confirm_for(&form, &label, &schedule, id.is_some(), &Local))
}

/// "Oluştur" / "Kaydet".
#[tauri::command]
pub async fn sched_save(
    app: tauri::AppHandle,
    id: Option<String>,
    form: Form,
) -> Result<String, String> {
    let ctx = context(&app)?;
    let (target, schedule, _) = resolve(&ctx, id.as_deref(), &form)?;
    let body = draft_json(&form, &target, &schedule);
    let name = form.name.trim().to_owned();
    match id {
        Some(id) => {
            checked(&id)?;
            let path = format!("/api/scheduled-tasks/{id}");
            call(&ctx, reqwest::Method::PATCH, &path, Some(body)).await?;
            Ok(format!("{name} kaydedildi."))
        }
        None => {
            call(
                &ctx,
                reqwest::Method::POST,
                "/api/scheduled-tasks",
                Some(body),
            )
            .await?;
            Ok(format!("{name} oluşturuldu."))
        }
    }
}

/// The schedule in words and its next five run times (or why it is invalid).
#[tauri::command]
pub async fn sched_preview(app: tauri::AppHandle, form: Form) -> Result<String, String> {
    let schedule = match schedule_for(&form, &Local) {
        Ok(s) => s,
        Err(problem) => return Ok(problem),
    };
    if schedule.kind == "cron" && !cron_looks_valid(schedule.expr.as_deref()) {
        return Ok(CRON_SHAPE.into());
    }
    let ctx = context(&app)?;
    let zone = form.timezone.trim();
    let body = json!({
        "schedule": schedule.json(),
        "timezone": if zone.is_empty() { default_time_zone() } else { zone.to_owned() },
    });
    match ctx
        .api
        .raw(
            &ctx.token,
            reqwest::Method::POST,
            "/api/scheduled-tasks/preview",
            Some(body),
        )
        .await
    {
        Ok((200, body)) => {
            let next: Vec<String> = body
                .get("next")
                .and_then(Value::as_array)
                .map(|l| {
                    l.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            Ok(preview_text(&schedule, &next, &Local))
        }
        Ok((400, body)) => Ok(format!(
            "Zamanlama geçersiz: {}",
            message(&body).unwrap_or_else(|| "İstek geçersiz.".into())
        )),
        Ok((status, body)) => Ok(error_text(status, &body)),
        Err(e) => Ok(e.message()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;

    fn ist() -> FixedOffset {
        FixedOffset::east_opt(3 * 3600).unwrap()
    }

    fn at(text: &str) -> DateTime<Utc> {
        parse_time(Some(text)).unwrap()
    }

    #[test]
    fn schedules_in_words() {
        let tz = ist();
        let cron = |e: &str| describe(&Schedule::cron(e), &tz);
        assert_eq!(cron("0 3 * * *"), "Her gün saat 03:00");
        assert_eq!(cron("30 8 * * 1-5"), "Hafta içi her gün saat 08:30");
        assert_eq!(cron("0 10 * * 6,0"), "Hafta sonu her gün saat 10:00");
        assert_eq!(cron("15 4 * * 1"), "Her pazartesi saat 04:15");
        assert_eq!(cron("0 2 1 * *"), "Her ayın 1. günü saat 02:00");
        assert_eq!(cron("*/15 * * * *"), "Her 15 dakikada bir");
        assert_eq!(cron("5 * * * *"), "Her saat, 5. dakikada");
        assert_eq!(cron("0 3 * 1 *"), "Gelişmiş (cron): 0 3 * 1 *");
        assert_eq!(cron("bad"), "Gelişmiş (cron): bad");
        let interval = |m| {
            describe(
                &Schedule {
                    kind: "interval".into(),
                    minutes: Some(m),
                    ..Schedule::default()
                },
                &tz,
            )
        };
        assert_eq!(interval(15), "Her 15 dakikada bir");
        assert_eq!(interval(120), "Her 2 saatte bir");
        assert_eq!(interval(2880), "Her 2 günde bir");
        let once = Schedule {
            kind: "once".into(),
            at: Some("2026-11-20T06:00:00Z".into()),
            ..Schedule::default()
        };
        assert_eq!(describe(&once, &tz), "Bir kez: 20.11.2026 09:00");
    }

    #[test]
    fn statuses_and_labels() {
        assert_eq!(status_text(Some("succeeded")), "Başarılı");
        assert_eq!(status_text(None), "Henüz çalışmadı");
        assert_eq!(status_text(Some("new_state")), "new_state");
        assert_eq!(tone(Some("failed")), "bad");
        assert_eq!(tone(Some("queued")), "busy");
        assert_eq!(tone(Some("missed")), "warn");
        assert_eq!(notify_label("never"), "Bildirme");
        assert!(can_edit(Some("admin")) && can_edit(None) && !can_edit(Some("viewer")));
        let devices = vec![("d1".to_owned(), "Web".to_owned())];
        assert_eq!(
            target_text(&Target::device("d1"), None, &devices, None),
            "Cihaz: Web"
        );
        assert_eq!(
            target_text(&Target::device("d2"), Some("Eski"), &devices, None),
            "Cihaz: Eski"
        );
        assert_eq!(
            target_text(&Target::device("d3"), None, &devices, None),
            "Cihaz: bilinmeyen cihaz"
        );
        let ssh = Target {
            kind: "ssh".into(),
            center_id: Some("c1".into()),
            host_id: Some("h".into()),
            host_label: Some("db".into()),
            ..Target::default()
        };
        assert_eq!(
            target_text(&ssh, None, &devices, Some("c2")),
            "Sunucu (SSH): db (başka bir bilgisayardan çalışır)"
        );
        assert_eq!(
            target_text(&ssh, None, &devices, Some("c1")),
            "Sunucu (SSH): db"
        );
        assert_eq!(
            zone_from_link("/usr/share/zoneinfo/Europe/Istanbul").as_deref(),
            Some("Europe/Istanbul")
        );
        assert_eq!(
            zone_from_link("../usr/share/zoneinfo/UTC").as_deref(),
            Some("UTC")
        );
        assert_eq!(zone_from_link("/etc/foo"), None);
    }

    #[test]
    fn parses_tasks_and_rows() {
        let body = json!({"items": [
            {"id": "b", "name": "Yedek", "target": {"kind": "device", "deviceId": "d1"},
             "targetLabel": "Web", "command": "backup.sh", "schedule": {"kind": "cron", "expr": "0 3 * * *"},
             "timezone": "Europe/Istanbul", "enabled": true, "timeoutSec": 600, "notify": "failure",
             "nextRunAt": "2026-12-12T00:00:00.000Z",
             "lastRun": {"id": "r", "taskId": "b", "scheduledFor": "2026-12-11T00:00:00.000Z",
                         "finishedAt": "2026-12-11T00:00:05.000Z", "status": "failed", "runner": "agent", "trigger": "schedule"}},
            {"id": "a", "name": "apt temizliği", "target": {"kind": "device", "deviceId": "d1"},
             "command": "apt-get clean", "schedule": {"kind": "interval", "minutes": 60}, "enabled": false},
            {"name": "no id"},
            7
        ]});
        let tasks = parse_tasks(&body);
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].name, "apt temizliği");
        let rows: Vec<TaskRow> = tasks
            .iter()
            .map(|t| row_for(t, &[], None, &ist()))
            .collect();
        assert_eq!(rows[0].next_text, "Kapalı: zamanında çalışmaz.");
        assert_eq!(rows[0].status_text, "Henüz çalışmadı");
        assert_eq!(rows[0].last_text, "");
        assert_eq!(rows[1].where_when, "Cihaz: Web · Her gün saat 03:00");
        assert_eq!(rows[1].next_text, "Sonraki çalışma: 12.12.2026 03:00");
        assert_eq!(
            (rows[1].status_text.as_str(), rows[1].tone),
            ("Başarısız", "bad")
        );
        assert_eq!(rows[1].last_text, "Son çalışma: 11.12.2026 03:00");
    }

    #[test]
    fn run_rows() {
        let runs = parse_runs(&json!({"items": [
            {"id": "r1", "taskId": "t", "scheduledFor": "2026-12-11T00:00:00.000Z",
             "startedAt": "2026-12-11T00:00:01.000Z", "finishedAt": "2026-12-11T00:00:03.400Z",
             "status": "succeeded", "exitCode": 0, "output": "ok\n", "trigger": "manual"},
            {"id": "r2", "taskId": "t", "scheduledFor": "2026-12-10T00:00:00.000Z", "status": "missed",
             "error": "device offline"}
        ]}));
        let a = run_row(&runs[0], &ist());
        assert_eq!(
            a.line,
            "11.12.2026 03:00 · Elle başlatıldı · çıkış kodu 0 · 2 sn"
        );
        assert_eq!(a.details, "ok\n");
        let b = run_row(&runs[1], &ist());
        assert_eq!(b.line, "10.12.2026 03:00 · Zamanında");
        assert_eq!(b.details, "Hata: device offline\n\n(çıktı yok)");
        assert_eq!((b.status_text.as_str(), b.tone), ("Kaçırıldı", "warn"));
    }

    #[test]
    fn form_round_trip() {
        let tz = ist();
        let now = at("2026-12-11T10:00:00Z");
        let mut task = Task {
            id: "t".into(),
            name: "Yedek".into(),
            target: Target::device("d1"),
            command: "backup.sh".into(),
            schedule: Schedule::cron("15 4 * * 1"),
            timezone: Some("Europe/Berlin".into()),
            enabled: true,
            ..Task::default()
        };
        let form = form_for(&task, "Europe/Istanbul", now, &tz);
        assert_eq!(
            (form.mode, form.hour, form.minute, form.weekday),
            (1, 4, 15, 1)
        );
        assert_eq!(form.timezone, "Europe/Berlin");
        assert_eq!(form.target, "device:d1");
        assert_eq!(form.timeout_sec, DEFAULT_TIMEOUT);
        assert_eq!(
            schedule_for(&form, &tz).unwrap(),
            Schedule::cron("15 4 * * 1")
        );
        task.schedule = Schedule::cron("0 3 * * *");
        let daily = form_for(&task, "", now, &tz);
        assert_eq!((daily.mode, daily.hour), (0, 3));
        task.schedule = Schedule::cron("0 3 * 1 *");
        let cron = form_for(&task, "", now, &tz);
        assert_eq!((cron.mode, cron.expr.as_str()), (4, "0 3 * 1 *"));
        task.schedule = Schedule {
            kind: "once".into(),
            at: Some("2026-12-20T06:00:00.000Z".into()),
            ..Schedule::default()
        };
        let once = form_for(&task, "", now, &tz);
        assert_eq!((once.mode, once.once_at.as_str()), (3, "2026-12-20T09:00"));
        assert_eq!(
            schedule_for(&once, &tz).unwrap().at.as_deref(),
            Some("2026-12-20T06:00:00Z")
        );
        let fresh = new_form("Europe/Istanbul", now, &tz);
        assert_eq!(fresh.once_at, "2026-12-11T14:00");
        assert_eq!(
            schedule_for(&fresh, &tz).unwrap(),
            Schedule::cron("0 3 * * *")
        );
    }

    #[test]
    fn validation_and_bodies() {
        let tz = ist();
        let now = at("2026-12-11T10:00:00Z");
        let target = Target::device("d1");
        let mut form = Form {
            name: "Yedek".into(),
            command: "backup.sh".into(),
            timezone: "Europe/Istanbul".into(),
            target: "device:d1".into(),
            ..Form::default()
        };
        let s = schedule_for(&form, &tz).unwrap();
        assert_eq!(validate(&form, Some(&target), &s, now), None);
        assert_eq!(
            validate(&form, None, &s, now).as_deref(),
            Some("Görevin çalışacağı hedefi seç.")
        );
        form.name = " ".into();
        assert!(validate(&form, Some(&target), &s, now)
            .unwrap()
            .starts_with("Ad 1"));
        form.name = "Yedek".into();
        form.timeout_sec = 5;
        assert!(validate(&form, Some(&target), &s, now)
            .unwrap()
            .contains("10 ile 3600"));
        form.timeout_sec = 600;
        form.mode = 2;
        form.minutes = 3;
        let s = schedule_for(&form, &tz).unwrap();
        assert!(validate(&form, Some(&target), &s, now)
            .unwrap()
            .contains("5 ile 10080"));
        form.mode = 3;
        form.once_at = "2026-12-11T12:00".into(); // 09:00 UTC: past
        let s = schedule_for(&form, &tz).unwrap();
        assert!(validate(&form, Some(&target), &s, now)
            .unwrap()
            .contains("gelecekte"));
        form.once_at = "".into();
        assert!(schedule_for(&form, &tz).is_err());
        form.mode = 4;
        form.expr = "0 3 * *".into();
        let s = schedule_for(&form, &tz).unwrap();
        assert_eq!(
            validate(&form, Some(&target), &s, now).as_deref(),
            Some(CRON_SHAPE)
        );
        form.expr = "0 3 * * MON".into();
        let s = schedule_for(&form, &tz).unwrap();
        assert_eq!(validate(&form, Some(&target), &s, now), None);
        let body = draft_json(&form, &target, &s);
        assert_eq!(
            body,
            json!({"name": "Yedek", "description": "", "target": {"kind": "device", "deviceId": "d1"},
                   "command": "backup.sh", "schedule": {"kind": "cron", "expr": "0 3 * * MON"},
                   "timezone": "Europe/Istanbul", "enabled": true, "timeoutSec": 600, "notify": "failure"})
        );
        let confirm = confirm_for(&form, "Cihaz: Web", &s, false, &tz);
        assert_eq!(confirm.save_label, "Oluştur");
        assert_eq!(
            confirm.footer,
            "Zaman aşımı: 600 sn · Yalnız başarısız olunca bildir"
        );
        assert_eq!(confirm.disabled_note, None);
    }

    #[test]
    fn choices_keep_the_current_target() {
        let devices = vec![
            ("d2".to_owned(), "zeta".to_owned()),
            ("d1".to_owned(), "Alfa".to_owned()),
        ];
        let list = choices(&devices, None, None);
        assert_eq!(
            list.iter().map(|c| c.label.as_str()).collect::<Vec<_>>(),
            ["Cihaz: Alfa", "Cihaz: zeta"]
        );
        let ssh = Target {
            kind: "ssh".into(),
            center_id: Some("c".into()),
            host_id: Some("h".into()),
            host_label: Some("db".into()),
            ..Target::default()
        };
        let list = choices(&devices, Some((&ssh, None)), Some("c"));
        assert_eq!(list[0].key, "ssh:c:h");
        assert_eq!(list[0].label, "Sunucu (SSH): db");
        assert_eq!(list.len(), 3);
        assert_eq!(
            choices(&devices, Some((&Target::device("d1"), None)), None).len(),
            2
        );
    }

    #[test]
    fn errors_and_preview() {
        assert_eq!(
            error_text(403, &json!({"error": "forbidden", "requiredRole": "admin"})),
            READ_ONLY
        );
        assert_eq!(
            error_text(
                400,
                &json!({"error": "invalid_schedule", "message": "bad cron"})
            ),
            "İstek geçersiz. bad cron"
        );
        assert!(error_text(
            404,
            &json!({"error": "not_found", "message": "scheduled task not found"})
        )
        .contains("Görev bulunamadı"));
        assert!(error_text(404, &Value::Null).contains("desteklemiyor"));
        assert_eq!(
            error_text(409, &json!({"error": "scheduled_task_limit", "limit": 5})),
            "Planın en fazla 5 zamanlanmış göreve izin veriyor."
        );
        assert!(error_text(402, &json!({"error": "billing_required"})).contains("plan"));
        let s = Schedule::cron("0 3 * * *");
        assert_eq!(
            preview_text(&s, &["2026-12-12T00:00:00.000Z".into()], &ist()),
            "Her gün saat 03:00\n12.12.2026 03:00"
        );
        assert_eq!(
            preview_text(&s, &[], &ist()),
            "Her gün saat 03:00\nBu zamanlamayla bir daha çalışmaz."
        );
        assert!(valid_id("99413e59-492a-4b60-b53a-9c36d5433112"));
        assert!(!valid_id("x/../y"));
    }
}
