//! İzleme (live monitoring) and remote agent updates.
//!
//! The window shows one card per device from GET /api/fleet/health. This
//! module keeps what the cards need between polls: network rates from the
//! byte counters, about ten minutes of CPU and memory for the sparklines,
//! the alert debounce, and the CSV history rows written into the local log
//! folder (`<folder>/<device>/<YYYY-MM-DD> izleme.csv`). It also decides when
//! a remote update request is meant for this computer's own agent, and what
//! to say after a "Güncelle" click. Everything here is plain logic with unit
//! tests; the polling and the window glue live in main.rs.
use crate::api::{ApiError, Device, UpdateProgress};
use chrono::{DateTime, FixedOffset, NaiveDate, SecondsFormat};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

/// While the İzleme tab is on screen.
pub const VISIBLE_EVERY_SECS: u64 = 5;
/// While a device's update runs, on the visible screen.
pub const UPDATE_EVERY_SECS: u64 = 3;
/// History recording (and alerts) while the window is closed.
pub const HISTORY_EVERY_SECS: u64 = 60;
/// Sparkline length.
pub const HISTORY_WINDOW_SECS: f64 = 600.0;
/// A rate over a longer gap than this is left blank.
pub const MAX_RATE_GAP_SECS: f64 = 600.0;
/// Alert when a value stays at or above this for `ALERT_POLLS` polls…
pub const ALERT_AT: f64 = 90.0;
pub const ALERT_POLLS: u32 = 3;
/// …and not again until it drops below this.
pub const CLEAR_BELOW: f64 = 85.0;

pub const CSV_HEADER: &str = "time,cpu_percent,memory_percent,disk_percent,disk_mount,net_rx_bytes_per_s,net_tx_bytes_per_s,load1,uptime_seconds\n";

pub const REMOTE_UPDATE_NOTICE: &str = "Uzaktan güncelleme isteği: WECOMMANDER güncelleniyor";

// ---- gateway shapes ----

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Health {
    pub cpu_percent: Option<f64>,
    pub memory_percent: Option<f64>,
    pub memory_total_bytes: Option<f64>,
    pub disk_percent: Option<f64>,
    pub disk_mount: Option<String>,
    pub disk_total_bytes: Option<f64>,
    pub disk_available_bytes: Option<f64>,
    /// Totals since boot.
    pub network_received_bytes: Option<f64>,
    pub network_transmitted_bytes: Option<f64>,
    pub load1: Option<f64>,
    pub uptime_seconds: Option<f64>,
    pub process_count: Option<f64>,
    pub observed_at: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetItem {
    pub id: String,
    pub name: String,
    pub platform: Option<String>,
    pub agent_version: Option<String>,
    pub online: bool,
    pub health: Option<Health>,
    /// "timeout", "offline" or a short text.
    pub error: Option<String>,
    /// A remote update running or just finished.
    pub update: Option<UpdateProgress>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetResponse {
    pub observed_at: Option<String>,
    pub items: Vec<FleetItem>,
}

// ---- what the window gets ----

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    #[serde(flatten)]
    pub item: FleetItem,
    /// Bytes per second; None on the first poll.
    pub rx_rate: Option<f64>,
    pub tx_rate: Option<f64>,
    /// The last ~10 minutes, oldest first.
    pub cpu_history: Vec<Option<f64>>,
    pub memory_history: Vec<Option<f64>>,
    /// The progress bar under the card.
    pub update_view: Option<UpdateView>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    pub cards: Vec<Card>,
    /// RFC 3339 (UTC) of the last answer.
    pub observed_at: Option<String>,
    /// Why the last poll failed (the cards keep the previous answer).
    pub error: Option<String>,
    /// Nothing polled yet.
    pub loading: bool,
}

// ---- rates ----

/// Bytes per second between two counter readings; None for a gap that is
/// not positive or too long, and for a counter that went back (reboot).
pub fn rate(prev: Option<f64>, prev_at: f64, cur: Option<f64>, at: f64) -> Option<f64> {
    let (prev, cur) = (prev?, cur?);
    let seconds = at - prev_at;
    if !(seconds > 0.0 && seconds <= MAX_RATE_GAP_SECS) || cur < prev {
        return None;
    }
    let value = (cur - prev) / seconds;
    value.is_finite().then_some(value)
}

/// Seconds since the epoch of an RFC 3339 time.
pub fn epoch_seconds(time: &str) -> Option<f64> {
    DateTime::parse_from_rfc3339(time)
        .ok()
        .map(|t| t.timestamp_millis() as f64 / 1000.0)
}

#[derive(Clone, Debug)]
struct Sample {
    at: f64,
    rx: Option<f64>,
    tx: Option<f64>,
    rates: (Option<f64>, Option<f64>),
}

/// The previous network reading per device.
#[derive(Debug, Default)]
pub struct RateTracker {
    samples: HashMap<String, Sample>,
}

impl RateTracker {
    /// Rates for this reading. `at` is the device's own observation time
    /// when known: the same reading again (the gateway's short cache)
    /// keeps the last rates instead of a zero-length gap.
    pub fn update(
        &mut self,
        id: &str,
        rx: Option<f64>,
        tx: Option<f64>,
        at: f64,
    ) -> (Option<f64>, Option<f64>) {
        if let Some(prev) = self.samples.get(id) {
            if at <= prev.at {
                return prev.rates;
            }
        }
        let rates = match self.samples.get(id) {
            Some(prev) => (
                rate(prev.rx, prev.at, rx, at),
                rate(prev.tx, prev.at, tx, at),
            ),
            None => (None, None),
        };
        self.samples
            .insert(id.to_owned(), Sample { at, rx, tx, rates });
        rates
    }

    /// Offline or no answer: the next reading starts over.
    pub fn forget(&mut self, id: &str) {
        self.samples.remove(id);
    }
}

/// The time a reading was taken: the device's own, else the poll's.
fn reading_at(health: &Health, polled_at: f64) -> f64 {
    health
        .observed_at
        .as_deref()
        .and_then(epoch_seconds)
        .unwrap_or(polled_at)
}

// ---- alerts ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Metric {
    Cpu,
    Memory,
    Disk,
}

impl Metric {
    fn value(self, health: &Health) -> Option<f64> {
        match self {
            Metric::Cpu => health.cpu_percent,
            Metric::Memory => health.memory_percent,
            Metric::Disk => health.disk_percent,
        }
    }

    fn text(self, device: &str, value: f64) -> String {
        let value = value.round();
        match self {
            Metric::Cpu => format!("{device}: işlemci %{value} kullanımda"),
            Metric::Memory => format!("{device}: bellek %{value} dolu"),
            Metric::Disk => format!("{device}: disk %{value} dolu"),
        }
    }
}

#[derive(Debug, Default)]
struct MetricState {
    /// Consecutive polls at or above ALERT_AT.
    high: u32,
    /// Announced; quiet until the value drops below CLEAR_BELOW.
    fired: bool,
}

/// One notification per device and problem, debounced.
#[derive(Debug, Default)]
pub struct Alerts {
    metrics: HashMap<(String, Metric), MetricState>,
    online: HashMap<String, bool>,
    offline_fired: HashSet<String>,
}

impl Alerts {
    /// Feeds one poll; returns the notifications to show now.
    pub fn observe(&mut self, items: &[FleetItem]) -> Vec<String> {
        let mut out = Vec::new();
        for item in items {
            let was_online = self.online.insert(item.id.clone(), item.online);
            if !item.online {
                if was_online == Some(true) && self.offline_fired.insert(item.id.clone()) {
                    out.push(format!("{}: çevrimdışı oldu", item.name));
                }
                for metric in [Metric::Cpu, Metric::Memory, Metric::Disk] {
                    if let Some(state) = self.metrics.get_mut(&(item.id.clone(), metric)) {
                        state.high = 0;
                    }
                }
                continue;
            }
            self.offline_fired.remove(&item.id);
            for metric in [Metric::Cpu, Metric::Memory, Metric::Disk] {
                let value = item.health.as_ref().and_then(|h| metric.value(h));
                let state = self.metrics.entry((item.id.clone(), metric)).or_default();
                match value {
                    Some(v) if v >= ALERT_AT => {
                        state.high = state.high.saturating_add(1);
                        if state.high >= ALERT_POLLS && !state.fired {
                            state.fired = true;
                            out.push(metric.text(&item.name, v));
                        }
                    }
                    Some(v) if v < CLEAR_BELOW => {
                        state.high = 0;
                        state.fired = false;
                    }
                    // Between the two, or no reading: the streak ends.
                    _ => state.high = 0,
                }
            }
        }
        out
    }
}

// ---- CSV history ----

/// A number with '.' as the decimal point whatever the locale, at most two
/// decimals, no exponent; empty for null.
pub fn csv_number(value: Option<f64>) -> String {
    match value.filter(|v| v.is_finite()) {
        Some(v) => {
            let rounded = (v * 100.0).round() / 100.0;
            // No "-0".
            let rounded = if rounded == 0.0 { 0.0 } else { rounded };
            format!("{rounded}")
        }
        None => String::new(),
    }
}

/// Text quoted as RFC 4180 asks when it holds a comma, quote or line break.
pub fn csv_text(value: Option<&str>) -> String {
    let Some(text) = value else {
        return String::new();
    };
    if text.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_owned()
    }
}

/// One row, ending in "\n". `time` is local time with its offset.
pub fn csv_line(
    time: &DateTime<FixedOffset>,
    health: &Health,
    rx_rate: Option<f64>,
    tx_rate: Option<f64>,
) -> String {
    format!(
        "{},{},{},{},{},{},{},{},{}\n",
        time.to_rfc3339_opts(SecondsFormat::Secs, false),
        csv_number(health.cpu_percent),
        csv_number(health.memory_percent),
        csv_number(health.disk_percent),
        csv_text(health.disk_mount.as_deref()),
        csv_number(rx_rate),
        csv_number(tx_rate),
        csv_number(health.load1),
        csv_number(health.uptime_seconds),
    )
}

/// `<YYYY-MM-DD> izleme.csv`
pub fn csv_file_name(day: NaiveDate) -> String {
    format!("{}{}", day.format("%Y-%m-%d"), crate::oplog::MONITOR_SUFFIX)
}

/// `<root>/<device>/<YYYY-MM-DD> izleme.csv`, the device folder named like
/// the AI operation log's.
pub fn csv_path(root: &Path, device_name: &str, day: NaiveDate) -> PathBuf {
    root.join(crate::oplog::sanitize(device_name))
        .join(csv_file_name(day))
}

/// Appends rows, each file getting the header when it is new. Never creates
/// the chosen folder itself (see oplog::append_file). Returns how many rows
/// were written and the first error.
pub fn write_rows(rows: &[(PathBuf, String)]) -> (usize, Option<String>) {
    let mut written = 0;
    for (path, line) in rows {
        let new = std::fs::metadata(path)
            .map(|m| m.len() == 0)
            .unwrap_or(true);
        let text = if new {
            format!("{CSV_HEADER}{line}")
        } else {
            line.clone()
        };
        if let Err(e) = crate::oplog::append_file(path, &text) {
            return (written, Some(crate::oplog::io_reason(&e)));
        }
        written += 1;
    }
    (written, None)
}

// ---- everything the monitor keeps between polls ----

/// One sparkline point: poll time, CPU %, memory %.
type Point = (f64, Option<f64>, Option<f64>);

#[derive(Debug, Default)]
pub struct Monitor {
    view_rates: RateTracker,
    csv_rates: RateTracker,
    history: HashMap<String, VecDeque<Point>>,
    pub alerts: Alerts,
    pub view: View,
    polled: bool,
}

impl Monitor {
    /// The cards for the window, after a poll at `now` (epoch seconds).
    /// Returns the alert notifications this poll raises.
    pub fn ingest(&mut self, response: &FleetResponse, now: f64) -> Vec<String> {
        let mut cards = Vec::with_capacity(response.items.len());
        for item in &response.items {
            let (rx_rate, tx_rate) = match (&item.health, item.online) {
                (Some(h), true) => self.view_rates.update(
                    &item.id,
                    h.network_received_bytes,
                    h.network_transmitted_bytes,
                    reading_at(h, now),
                ),
                _ => {
                    self.view_rates.forget(&item.id);
                    (None, None)
                }
            };
            let points = self.history.entry(item.id.clone()).or_default();
            let (cpu, memory) = match (&item.health, item.online) {
                (Some(h), true) => (h.cpu_percent, h.memory_percent),
                _ => (None, None),
            };
            points.push_back((now, cpu, memory));
            while points
                .front()
                .is_some_and(|(at, _, _)| now - at > HISTORY_WINDOW_SECS)
            {
                points.pop_front();
            }
            cards.push(Card {
                item: item.clone(),
                rx_rate,
                tx_rate,
                cpu_history: points.iter().map(|p| p.1).collect(),
                memory_history: points.iter().map(|p| p.2).collect(),
                update_view: item.update.as_ref().map(|u| update_view(u, now)),
            });
        }
        let ids: HashSet<&str> = response.items.iter().map(|i| i.id.as_str()).collect();
        self.history.retain(|id, _| ids.contains(id.as_str()));
        self.view = View {
            cards,
            observed_at: response.observed_at.clone(),
            error: None,
            loading: false,
        };
        self.polled = true;
        self.alerts.observe(&response.items)
    }

    pub fn failed(&mut self, message: String) {
        self.view.error = Some(message);
        self.view.loading = false;
    }

    /// A device on the cards is being updated (poll faster).
    pub fn updating(&self) -> bool {
        self.view
            .cards
            .iter()
            .any(|c| c.item.update.as_ref().is_some_and(update_running))
    }

    /// The view to show now.
    pub fn snapshot(&self) -> View {
        View {
            loading: !self.polled && self.view.error.is_none(),
            ..self.view.clone()
        }
    }

    /// The history rows for this poll: one per online device with health.
    /// Rates are from that device's previous recorded row.
    pub fn csv_rows(
        &mut self,
        response: &FleetResponse,
        root: &Path,
        time: &DateTime<FixedOffset>,
        now: f64,
    ) -> Vec<(PathBuf, String)> {
        let day = time.date_naive();
        let mut rows = Vec::new();
        for item in &response.items {
            let Some(health) = item.health.as_ref().filter(|_| item.online) else {
                self.csv_rates.forget(&item.id);
                continue;
            };
            let (rx, tx) = self.csv_rates.update(
                &item.id,
                health.network_received_bytes,
                health.network_transmitted_bytes,
                reading_at(health, now),
            );
            rows.push((
                csv_path(root, &item.name, day),
                csv_line(time, health, rx, tx),
            ));
        }
        rows
    }
}

// ---- remote updates ----

/// This computer's agent id from its config (agent.json). Reads only the
/// `deviceId` field; the rest of the file (its keys) is never kept.
pub fn read_device_id(config: &Path) -> Option<String> {
    #[derive(Deserialize)]
    struct OnlyId {
        #[serde(rename = "deviceId")]
        device_id: String,
    }
    let bytes = std::fs::read(config).ok()?;
    let id = serde_json::from_slice::<OnlyId>(&bytes).ok()?.device_id;
    let valid = id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    valid.then(|| id.to_ascii_lowercase())
}

/// The update request this app should act on now: one for its own device,
/// with a newer agent published, that it has not acted on before.
pub fn pending_self_update(own_id: &str, devices: &[Device], handled: &str) -> Option<String> {
    let device = devices.iter().find(|d| d.id.eq_ignore_ascii_case(own_id))?;
    let requested = device
        .update_requested_at
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty())?;
    (device.update_available == Some(true) && requested != handled).then(|| requested.to_owned())
}

/// What the window says after a "Güncelle" click.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOutcome {
    pub ok: bool,
    pub message: String,
    /// The one-line installer to copy (needs_root).
    pub command: Option<String>,
}

pub fn root_install_command(server: &str) -> String {
    format!(
        "curl -fsSL {}/install.sh | sudo bash",
        server.trim_end_matches('/')
    )
}

pub fn update_outcome(
    device: &str,
    result: &Result<String, ApiError>,
    server: &str,
) -> UpdateOutcome {
    let fail = |message: String| UpdateOutcome {
        ok: false,
        message,
        command: None,
    };
    match result {
        Ok(status) if status == "started" => UpdateOutcome {
            ok: true,
            message: format!(
                "{device}: güncelleme başladı. Ajan yaklaşık bir dakika içinde yeni sürümle yeniden bağlanır."
            ),
            command: None,
        },
        Ok(_) => UpdateOutcome {
            ok: true,
            message: format!(
                "{device}: güncelleme istendi. O bilgisayardaki WECOMMANDER uygulaması açıksa kendini güncelleyecek."
            ),
            command: None,
        },
        Err(ApiError::Http { code, .. }) if code == "needs_root" => UpdateOutcome {
            ok: false,
            message: "Bu sunucuda güncelleme için bir kez sudo izni gerekiyor. Sunucuda bu komutu bir kez çalıştır:".into(),
            command: Some(root_install_command(server)),
        },
        Err(ApiError::Http { code, .. }) if code == "device_offline" => fail(format!(
            "{device} çevrimdışı. Güncellemek için cihazın çevrimiçi olması gerekir."
        )),
        Err(ApiError::Http { code, .. }) if code == "update_running" => {
            fail(format!("{device}: güncelleme zaten sürüyor."))
        }
        Err(ApiError::Http { status: 403, .. }) => {
            fail("Bunun için yönetici veya sahip rolü gerekir.".into())
        }
        Err(ApiError::Http { code, .. }) if code == "device_not_found" => {
            fail(format!("{device} bulunamadı."))
        }
        Err(ApiError::Http { status: 422, code }) if !code.is_empty() => {
            fail(format!("{device}: güncelleme başlatılamadı ({code})."))
        }
        // Any other refusal: its text with the status and code, never silent.
        Err(e @ ApiError::Http { status, code }) if !code.is_empty() => fail(format!(
            "{device}: güncelleme isteği başarısız: {} (HTTP {status}, {code}).",
            e.message()
        )),
        Err(e) => fail(format!("{device}: güncelleme isteği başarısız: {}", e.message())),
    }
}

// ---- update progress (the bar under each machine) ----

/// What the window shows under a machine while its update runs or after it
/// ended.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    pub stage: String,
    /// 0–100; None for an animated (indeterminate) bar.
    pub percent: Option<f64>,
    pub running: bool,
    /// "accent" while running, "ok" when done, "danger" when failed.
    pub tone: &'static str,
    pub text: String,
    /// "1 dk 20 sn": since the start, to now or to the end.
    pub elapsed: String,
    pub updated_at: Option<String>,
}

/// Not done or failed yet.
pub fn update_running(update: &UpdateProgress) -> bool {
    !matches!(update.stage.as_str(), "done" | "failed")
}

/// "45 sn", "1 dk 20 sn", "2 dk", "1 sa 5 dk".
pub fn elapsed_text(seconds: f64) -> String {
    let total = if seconds.is_finite() && seconds > 0.0 {
        seconds.floor() as u64
    } else {
        0
    };
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    if h > 0 {
        format!("{h} sa {m} dk")
    } else if m > 0 && s > 0 {
        format!("{m} dk {s} sn")
    } else if m > 0 {
        format!("{m} dk")
    } else {
        format!("{s} sn")
    }
}

fn percent_suffix(percent: Option<f64>) -> String {
    match percent.filter(|p| p.is_finite()) {
        Some(p) => format!(" %{}", p.clamp(0.0, 100.0).round()),
        None => String::new(),
    }
}

/// The status line under the bar, in Turkish.
pub fn update_text(update: &UpdateProgress) -> String {
    match update.stage.as_str() {
        "waiting_app" => {
            "Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…".into()
        }
        "starting" => "Güncelleme başlatılıyor…".into(),
        "downloading" => format!(
            "Yeni sürüm indiriliyor…{}",
            percent_suffix(update.percent)
        ),
        "installing" => format!("Kuruluyor…{}", percent_suffix(update.percent)),
        "restarting" => "Yeniden başlatılıyor…".into(),
        "done" => match (update.from_version.as_deref(), update.to_version.as_deref()) {
            (Some(from), Some(to)) => format!("Güncellendi: {from} → {to}"),
            (None, Some(to)) => format!("Güncellendi: {to}"),
            _ => "Güncellendi".into(),
        },
        "failed" => match update.message.as_deref().map(str::trim) {
            Some("app_not_responding") => "Bu bilgisayardaki uygulama yanıt vermedi. Uygulama kapalı ya da eski bir sürüm; o bilgisayarda WECOMMANDER'ı bir kez açıp güncelleyin.".into(),
            Some("timeout") => "Güncelleme 15 dakikada bitmedi.".into(),
            Some(message) if !message.is_empty() => format!("Güncelleme başarısız: {message}"),
            _ => "Güncelleme başarısız.".into(),
        },
        other => other.replace('_', " "),
    }
}

/// The bar and its line at `now` (epoch seconds).
pub fn update_view(update: &UpdateProgress, now: f64) -> UpdateView {
    let running = update_running(update);
    let started = update.started_at.as_deref().and_then(epoch_seconds);
    let end = if running {
        Some(now)
    } else {
        update.updated_at.as_deref().and_then(epoch_seconds)
    };
    let elapsed = match (started, end) {
        (Some(start), Some(end)) => elapsed_text(end - start),
        _ => String::new(),
    };
    let percent = match update.stage.as_str() {
        "done" | "failed" => Some(100.0),
        _ => update
            .percent
            .filter(|p| p.is_finite())
            .map(|p| p.clamp(0.0, 100.0)),
    };
    UpdateView {
        stage: update.stage.clone(),
        percent,
        running,
        tone: match update.stage.as_str() {
            "done" => "ok",
            "failed" => "danger",
            _ => "accent",
        },
        text: update_text(update),
        elapsed,
        updated_at: update.updated_at.clone(),
    }
}

/// The progress views of the devices that have one, by device id.
pub fn update_views(devices: &[Device], now: f64) -> HashMap<String, UpdateView> {
    devices
        .iter()
        .filter_map(|d| Some((d.id.clone(), update_view(d.update.as_ref()?, now))))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(
        id: &str,
        online: bool,
        cpu: Option<f64>,
        mem: Option<f64>,
        disk: Option<f64>,
    ) -> FleetItem {
        FleetItem {
            id: id.into(),
            name: format!("cihaz-{id}"),
            online,
            health: online.then(|| Health {
                cpu_percent: cpu,
                memory_percent: mem,
                disk_percent: disk,
                ..Health::default()
            }),
            ..FleetItem::default()
        }
    }

    #[test]
    fn parses_fleet_health() {
        let response: FleetResponse = serde_json::from_value(json!({
            "observedAt": "2026-12-10T10:00:00.000Z",
            "items": [
                {"id":"a","name":"venture","platform":"linux","agentVersion":"1.0.2146","online":true,
                 "health":{"cpuPercent":12.5,"memoryPercent":75,"memoryTotalBytes":8e9,"diskPercent":60,
                           "diskMount":"/","diskTotalBytes":5e11,"diskAvailableBytes":1.2e11,
                           "networkReceivedBytes":1000,"networkTransmittedBytes":null,"load1":0.5,
                           "uptimeSeconds":273600,"processCount":200,"observedAt":"2026-12-10T10:00:00Z"},
                 "error":null},
                {"id":"b","name":"ofis","platform":null,"agentVersion":null,"online":true,"health":null,"error":"timeout"},
                {"id":"c","name":"ev","online":false,"health":null,"error":null}
            ]
        }))
        .unwrap();
        assert_eq!(response.items.len(), 3);
        let h = response.items[0].health.as_ref().unwrap();
        assert_eq!(h.cpu_percent, Some(12.5));
        assert_eq!(h.network_transmitted_bytes, None);
        assert_eq!(h.disk_mount.as_deref(), Some("/"));
        assert_eq!(response.items[1].error.as_deref(), Some("timeout"));
        assert!(!response.items[2].online);
        // The window gets camelCase with the item flattened into the card.
        let card = serde_json::to_value(Card {
            item: response.items[0].clone(),
            ..Card::default()
        })
        .unwrap();
        assert_eq!(card["agentVersion"], "1.0.2146");
        assert_eq!(card["health"]["diskPercent"], 60.0);
        assert!(card["rxRate"].is_null());
    }

    #[test]
    fn rates_from_counter_deltas() {
        assert_eq!(rate(Some(1000.0), 0.0, Some(6000.0), 5.0), Some(1000.0));
        assert_eq!(rate(None, 0.0, Some(6000.0), 5.0), None);
        assert_eq!(rate(Some(1000.0), 0.0, None, 5.0), None);
        // Same instant, time going back, too long a gap, counter reset.
        assert_eq!(rate(Some(1000.0), 5.0, Some(2000.0), 5.0), None);
        assert_eq!(rate(Some(1000.0), 6.0, Some(2000.0), 5.0), None);
        assert_eq!(
            rate(Some(1.0), 0.0, Some(2.0), MAX_RATE_GAP_SECS + 1.0),
            None
        );
        assert_eq!(rate(Some(5000.0), 0.0, Some(10.0), 5.0), None);

        let mut tracker = RateTracker::default();
        // First reading: blank.
        assert_eq!(
            tracker.update("a", Some(0.0), Some(0.0), 100.0),
            (None, None)
        );
        assert_eq!(
            tracker.update("a", Some(5000.0), Some(500.0), 105.0),
            (Some(1000.0), Some(100.0))
        );
        // The gateway's cached answer again: the same rates, not a zero gap.
        assert_eq!(
            tracker.update("a", Some(5000.0), Some(500.0), 105.0),
            (Some(1000.0), Some(100.0))
        );
        assert_eq!(
            tracker.update("a", Some(5000.0), None, 110.0),
            (Some(0.0), None)
        );
        tracker.forget("a");
        assert_eq!(tracker.update("a", Some(9000.0), None, 115.0), (None, None));
        assert_eq!(epoch_seconds("1970-01-01T00:00:01.500Z"), Some(1.5));
        assert_eq!(epoch_seconds("dün"), None);
    }

    #[test]
    fn alerts_fire_once_after_three_polls_and_rearm_below_85() {
        let mut alerts = Alerts::default();
        let poll = |alerts: &mut Alerts, disk: f64| {
            alerts.observe(&[item("v", true, Some(10.0), Some(10.0), Some(disk))])
        };
        assert!(poll(&mut alerts, 93.0).is_empty());
        assert!(poll(&mut alerts, 93.0).is_empty());
        assert_eq!(poll(&mut alerts, 93.4), ["cihaz-v: disk %93 dolu"]);
        // Still high, or dipping only to 85–90: no repeat.
        assert!(poll(&mut alerts, 95.0).is_empty());
        assert!(poll(&mut alerts, 87.0).is_empty());
        for _ in 0..5 {
            assert!(poll(&mut alerts, 96.0).is_empty());
        }
        // Below 85 re-arms; three more high polls announce again.
        assert!(poll(&mut alerts, 80.0).is_empty());
        assert!(poll(&mut alerts, 91.0).is_empty());
        assert!(poll(&mut alerts, 91.0).is_empty());
        assert_eq!(poll(&mut alerts, 91.0), ["cihaz-v: disk %91 dolu"]);

        // A streak broken by a value between 85 and 90 starts over.
        let mut alerts = Alerts::default();
        let cpu =
            |alerts: &mut Alerts, v: f64| alerts.observe(&[item("c", true, Some(v), None, None)]);
        assert!(cpu(&mut alerts, 99.0).is_empty());
        assert!(cpu(&mut alerts, 99.0).is_empty());
        assert!(cpu(&mut alerts, 88.0).is_empty());
        assert!(cpu(&mut alerts, 99.0).is_empty());
        assert!(cpu(&mut alerts, 99.0).is_empty());
        assert_eq!(cpu(&mut alerts, 99.0), ["cihaz-c: işlemci %99 kullanımda"]);

        // Memory and disk on the same device are separate.
        let mut alerts = Alerts::default();
        let both = [item("m", true, None, Some(92.0), Some(92.0))];
        alerts.observe(&both);
        alerts.observe(&both);
        assert_eq!(
            alerts.observe(&both),
            ["cihaz-m: bellek %92 dolu", "cihaz-m: disk %92 dolu"]
        );
    }

    #[test]
    fn offline_alert_once_until_back_online() {
        let mut alerts = Alerts::default();
        // Offline when first seen: nothing to say.
        assert!(alerts
            .observe(&[item("x", false, None, None, None)])
            .is_empty());
        assert!(alerts
            .observe(&[item("x", true, None, None, None)])
            .is_empty());
        assert_eq!(
            alerts.observe(&[item("x", false, None, None, None)]),
            ["cihaz-x: çevrimdışı oldu"]
        );
        assert!(alerts
            .observe(&[item("x", false, None, None, None)])
            .is_empty());
        assert!(alerts
            .observe(&[item("x", true, None, None, None)])
            .is_empty());
        assert_eq!(
            alerts.observe(&[item("x", false, None, None, None)]),
            ["cihaz-x: çevrimdışı oldu"]
        );
        // An online device that does not answer (timeout) is not offline.
        let mut timeout = item("x", true, None, None, None);
        timeout.health = None;
        timeout.error = Some("timeout".into());
        assert!(alerts.observe(&[timeout.clone()]).is_empty());
        assert!(alerts.observe(&[timeout]).is_empty());
    }

    #[test]
    fn csv_lines_use_dot_decimals_and_empty_nulls() {
        let istanbul = FixedOffset::east_opt(3 * 3600).unwrap();
        let time = DateTime::parse_from_rfc3339("2026-12-10T14:03:00.250+03:00")
            .unwrap()
            .with_timezone(&istanbul);
        let health = Health {
            cpu_percent: Some(12.5),
            memory_percent: Some(75.0),
            disk_percent: Some(60.123),
            disk_mount: Some("C:\\".into()),
            load1: None,
            uptime_seconds: Some(273600.0),
            ..Health::default()
        };
        assert_eq!(
            csv_line(&time, &health, Some(1234.5678), None),
            "2026-12-10T14:03:00+03:00,12.5,75,60.12,C:\\,1234.57,,,273600\n"
        );
        assert_eq!(
            csv_line(&time, &Health::default(), None, None),
            "2026-12-10T14:03:00+03:00,,,,,,,,\n"
        );
        assert_eq!(CSV_HEADER.trim_end().split(',').count(), 9);
        assert_eq!(csv_number(Some(-0.001)), "0");
        assert_eq!(csv_number(Some(f64::NAN)), "");
        assert_eq!(csv_number(Some(1e15)), "1000000000000000");
        assert_eq!(csv_text(Some("/mnt/a,b")), "\"/mnt/a,b\"");
        assert_eq!(csv_text(Some("x\"y")), "\"x\"\"y\"");
        assert_eq!(csv_text(None), "");
    }

    #[test]
    fn csv_files_are_named_per_device_and_local_day() {
        let day = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        assert_eq!(csv_file_name(day), "2026-12-10 izleme.csv");
        assert_eq!(
            csv_path(Path::new("/logs"), "Web: 1", day),
            Path::new("/logs/Web- 1/2026-12-10 izleme.csv")
        );
        // The same retention rule deletes them, and nothing else.
        assert_eq!(
            crate::oplog::log_file_day("2026-12-10 izleme.csv"),
            Some(day)
        );
        assert_eq!(
            crate::oplog::log_file_day("2026-12-10 izleme.csv.tmp"),
            None
        );

        // Late evening UTC is the next local day in Istanbul.
        let mut monitor = Monitor::default();
        let response = FleetResponse {
            observed_at: None,
            items: vec![
                item("a", true, Some(1.0), Some(2.0), Some(3.0)),
                item("b", false, None, None, None),
            ],
        };
        let time = DateTime::parse_from_rfc3339("2026-12-10T01:30:00+03:00").unwrap();
        let rows = monitor.csv_rows(&response, Path::new("/logs"), &time, 1000.0);
        assert_eq!(rows.len(), 1, "offline devices get no row");
        assert_eq!(rows[0].0, Path::new("/logs/cihaz-a/2026-12-10 izleme.csv"));
    }

    #[test]
    fn csv_rows_rate_from_previous_recorded_sample() {
        let mut monitor = Monitor::default();
        let with_net = |rx: f64| FleetResponse {
            observed_at: None,
            items: vec![FleetItem {
                id: "a".into(),
                name: "A".into(),
                online: true,
                health: Some(Health {
                    network_received_bytes: Some(rx),
                    network_transmitted_bytes: Some(rx / 2.0),
                    ..Health::default()
                }),
                ..FleetItem::default()
            }],
        };
        let time = DateTime::parse_from_rfc3339("2026-12-10T10:00:00+00:00").unwrap();
        let first = monitor.csv_rows(&with_net(0.0), Path::new("/l"), &time, 0.0);
        assert!(first[0].1.ends_with(",,,,,,,,\n"));
        let second = monitor.csv_rows(&with_net(6000.0), Path::new("/l"), &time, 60.0);
        assert_eq!(second[0].1, "2026-12-10T10:00:00+00:00,,,,,100,50,,\n");
    }

    #[test]
    fn writes_header_once_and_never_recreates_the_folder() {
        let root = std::env::temp_dir().join(format!("wmc-fleet-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let day = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
        let path = csv_path(&root, "Ev", day);
        assert_eq!(write_rows(&[(path.clone(), "a\n".into())]), (1, None));
        assert_eq!(write_rows(&[(path.clone(), "b\n".into())]), (1, None));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            format!("{CSV_HEADER}a\nb\n")
        );
        let gone = root.join("unplugged");
        let (written, error) = write_rows(&[(csv_path(&gone, "Ev", day), "a\n".into())]);
        assert_eq!((written, error.as_deref()), (0, Some("klasör bulunamadı")));
        assert!(!gone.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn view_keeps_ten_minutes_of_history() {
        let mut monitor = Monitor::default();
        assert!(monitor.snapshot().loading);
        for step in 0..200 {
            let response = FleetResponse {
                observed_at: None,
                items: vec![item("a", true, Some(step as f64), Some(50.0), None)],
            };
            monitor.ingest(&response, step as f64 * 5.0);
        }
        let view = monitor.snapshot();
        assert!(!view.loading);
        let card = &view.cards[0];
        // 600 s at 5 s per poll, both ends included.
        assert_eq!(card.cpu_history.len(), 121);
        assert_eq!(card.cpu_history.last(), Some(&Some(199.0)));
        monitor.failed("Sunucuya ulaşılamıyor".into());
        assert_eq!(monitor.snapshot().cards.len(), 1);
        assert!(monitor.snapshot().error.is_some());
        // A device that left the account drops its history.
        monitor.ingest(&FleetResponse::default(), 2000.0);
        assert!(monitor.history.is_empty());
    }

    fn progress(stage: &str, percent: Option<f64>, message: Option<&str>) -> UpdateProgress {
        UpdateProgress {
            stage: stage.into(),
            percent,
            message: message.map(str::to_owned),
            started_at: Some("2026-12-10T10:00:00.000Z".into()),
            updated_at: Some("2026-12-10T10:01:20.000Z".into()),
            from_version: Some("1.0.2146".into()),
            to_version: (stage == "done").then(|| "1.0.2150".into()),
        }
    }

    #[test]
    fn update_status_text_per_stage() {
        let text = |stage: &str, percent: Option<f64>, message: Option<&str>| {
            update_text(&progress(stage, percent, message))
        };
        assert!(text("waiting_app", Some(5.0), None).ends_with("alması bekleniyor…"));
        assert_eq!(text("starting", None, None), "Güncelleme başlatılıyor…");
        assert_eq!(
            text("downloading", Some(34.6), None),
            "Yeni sürüm indiriliyor… %35"
        );
        assert_eq!(text("downloading", None, None), "Yeni sürüm indiriliyor…");
        assert_eq!(text("installing", Some(70.0), None), "Kuruluyor… %70");
        assert_eq!(
            text("restarting", Some(85.0), None),
            "Yeniden başlatılıyor…"
        );
        assert_eq!(
            text("done", Some(100.0), None),
            "Güncellendi: 1.0.2146 → 1.0.2150"
        );
        assert!(text("failed", None, Some("app_not_responding"))
            .starts_with("Bu bilgisayardaki uygulama yanıt vermedi."));
        assert_eq!(
            text("failed", None, Some("timeout")),
            "Güncelleme 15 dakikada bitmedi."
        );
        assert_eq!(
            text("failed", None, Some("disk dolu")),
            "Güncelleme başarısız: disk dolu"
        );
        assert_eq!(text("failed", None, None), "Güncelleme başarısız.");
    }

    #[test]
    fn elapsed_time_reads_in_minutes_and_seconds() {
        assert_eq!(elapsed_text(0.0), "0 sn");
        assert_eq!(elapsed_text(45.9), "45 sn");
        assert_eq!(elapsed_text(80.0), "1 dk 20 sn");
        assert_eq!(elapsed_text(120.0), "2 dk");
        assert_eq!(elapsed_text(3900.0), "1 sa 5 dk");
        assert_eq!(elapsed_text(-5.0), "0 sn");
        assert_eq!(elapsed_text(f64::NAN), "0 sn");
    }

    #[test]
    fn update_view_bar_and_elapsed() {
        let start = epoch_seconds("2026-12-10T10:00:00.000Z").unwrap();
        // Running: elapsed to now, the gateway's percent, accent.
        let view = update_view(&progress("downloading", Some(35.0), None), start + 50.0);
        assert!(view.running);
        assert_eq!((view.percent, view.tone), (Some(35.0), "accent"));
        assert_eq!(view.elapsed, "50 sn");
        // No percent while running: an animated bar.
        assert_eq!(
            update_view(&progress("starting", None, None), start).percent,
            None
        );
        // Finished: elapsed to the last report, a full bar.
        let done = update_view(&progress("done", Some(100.0), None), start + 9999.0);
        assert!(!done.running);
        assert_eq!((done.percent, done.tone), (Some(100.0), "ok"));
        assert_eq!(done.elapsed, "1 dk 20 sn");
        let failed = update_view(&progress("failed", None, Some("timeout")), start);
        assert_eq!((failed.tone, failed.running), ("danger", false));
        let devices = [
            Device {
                id: "a".into(),
                update: Some(progress("installing", Some(70.0), None)),
                ..Device::default()
            },
            Device {
                id: "b".into(),
                ..Device::default()
            },
        ];
        let views = update_views(&devices, start + 10.0);
        assert_eq!(views.len(), 1);
        assert_eq!(views["a"].text, "Kuruluyor… %70");
        // The fleet cards carry the same view; a running one polls faster.
        let mut monitor = Monitor::default();
        let mut running = item("a", true, None, None, None);
        running.update = Some(progress("restarting", Some(85.0), None));
        monitor.ingest(
            &FleetResponse {
                observed_at: None,
                items: vec![running],
            },
            start,
        );
        assert!(monitor.updating());
        assert_eq!(
            monitor.view.cards[0].update_view.as_ref().unwrap().text,
            "Yeniden başlatılıyor…"
        );
    }

    fn device(id: &str, available: Option<bool>, requested: Option<&str>) -> Device {
        Device {
            id: id.into(),
            name: "bu".into(),
            update_available: available,
            update_requested_at: requested.map(str::to_owned),
            ..Device::default()
        }
    }

    #[test]
    fn self_update_is_picked_up_once_per_request() {
        let own = "99413e59-492a-4b60-b53a-9c36d5433112";
        let at = "2026-12-10T10:00:00.000Z";
        let list = [
            device("other", Some(true), Some(at)),
            device(&own.to_uppercase(), Some(true), Some(at)),
        ];
        assert_eq!(pending_self_update(own, &list, "").as_deref(), Some(at));
        // Already acted on (remembered in the settings): never again.
        assert_eq!(pending_self_update(own, &list, at), None);
        // A new request later is a new one.
        let later = [device(own, Some(true), Some("2026-12-10T11:00:00.000Z"))];
        assert!(pending_self_update(own, &later, at).is_some());
        // No newer version, unknown, no request, or not this device.
        assert_eq!(
            pending_self_update(own, &[device(own, Some(false), Some(at))], ""),
            None
        );
        assert_eq!(
            pending_self_update(own, &[device(own, None, Some(at))], ""),
            None
        );
        assert_eq!(
            pending_self_update(own, &[device(own, Some(true), None)], ""),
            None
        );
        assert_eq!(
            pending_self_update(own, &[device(own, Some(true), Some(" "))], ""),
            None
        );
        assert_eq!(pending_self_update("x", &list, ""), None);
    }

    #[test]
    fn reads_only_the_device_id() {
        let dir = std::env::temp_dir().join(format!("wmc-fleet-id-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("agent.json");
        std::fs::write(
            &path,
            r#"{"deviceId":"99413E59-492A-4B60-B53A-9C36D5433112","deviceToken":"t","approvalKey":"k","name":"x"}"#,
        )
        .unwrap();
        assert_eq!(
            read_device_id(&path).as_deref(),
            Some("99413e59-492a-4b60-b53a-9c36d5433112")
        );
        std::fs::write(&path, r#"{"deviceId":"../../x"}"#).unwrap();
        assert_eq!(read_device_id(&path), None);
        assert_eq!(read_device_id(&dir.join("missing.json")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_outcomes_read_as_turkish() {
        let server = "https://wecommander.app/";
        let http = |status: u16, code: &str| -> Result<String, ApiError> {
            Err(ApiError::Http {
                status,
                code: code.into(),
            })
        };
        let started = update_outcome("venture", &Ok("started".into()), server);
        assert!(started.ok && started.message.contains("bir dakika"));
        let requested = update_outcome("venture", &Ok("requested".into()), server);
        assert!(requested.ok && requested.message.contains("kendini güncelleyecek"));
        let root = update_outcome("venture", &http(409, "needs_root"), server);
        assert!(
            !root.ok
                && root
                    .message
                    .starts_with("Bu sunucuda güncelleme için bir kez sudo izni gerekiyor")
        );
        assert_eq!(
            root.command.as_deref(),
            Some("curl -fsSL https://wecommander.app/install.sh | sudo bash")
        );
        assert!(
            update_outcome("venture", &http(409, "device_offline"), server)
                .message
                .contains("çevrimdışı")
        );
        assert_eq!(
            update_outcome("venture", &http(403, "forbidden"), server).message,
            "Bunun için yönetici veya sahip rolü gerekir."
        );
        assert_eq!(
            update_outcome("venture", &http(422, "agent said no"), server).message,
            "venture: güncelleme başlatılamadı (agent said no)."
        );
        assert_eq!(
            update_outcome("venture", &http(409, "update_running"), server).message,
            "venture: güncelleme zaten sürüyor."
        );
        assert!(!update_outcome("v", &Err(ApiError::Network("x".into())), server).ok);
        // Every other failure says what went wrong.
        assert_eq!(
            update_outcome("v", &http(429, "rate_limited"), server).message,
            "v: güncelleme isteği başarısız: Çok fazla deneme. Biraz sonra yeniden dene. (HTTP 429, rate_limited)."
        );
        assert_eq!(
            update_outcome("v", &http(500, ""), server).message,
            "v: güncelleme isteği başarısız: Sunucu hatası (HTTP 500)."
        );
        assert_eq!(
            update_outcome("v", &Err(ApiError::Network("timeout".into())), server).message,
            "v: güncelleme isteği başarısız: Sunucuya ulaşılamıyor (timeout)."
        );
        assert!(update_outcome("v", &Err(ApiError::Unauthorized), server)
            .message
            .contains("Yeniden bağlan"));
    }
}
