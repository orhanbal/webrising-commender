//! İzleme (live monitoring) and remote agent updates.
//!
//! The window shows one card per device from GET /api/fleet/health. This
//! module keeps what the cards need between polls: network rates from the
//! byte counters, about ten minutes of CPU and memory for the sparklines,
//! and the CSV history rows written into the local log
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
/// History recording while the window is closed.
pub const HISTORY_EVERY_SECS: u64 = 60;
/// Sparkline length.
pub const HISTORY_WINDOW_SECS: f64 = 600.0;
/// A rate over a longer gap than this is left blank.
pub const MAX_RATE_GAP_SECS: f64 = 600.0;
/// The problem level of the cards (the server's default CPU, memory and disk alert rules).
pub const ALERT_AT: f64 = 90.0;
/// İzleme order: a device at or above this (CPU, memory, disk or swap) comes
/// before the healthy ones; at or above `ALERT_AT` (CPU, memory or disk)
/// with the unresponsive ones on top.
pub const WARN_AT: f64 = 80.0;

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
    /// Null on Windows.
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    pub cpu_count: Option<f64>,
    /// Null when the device has no swap.
    pub swap_percent: Option<f64>,
    pub swap_total_bytes: Option<f64>,
    /// Receive + transmit errors since the interfaces came up.
    pub network_errors: Option<f64>,
    /// Up to four IP addresses; empty when unknown.
    #[serde(deserialize_with = "null_as_empty")]
    pub addresses: Vec<String>,
    pub hostname: Option<String>,
    /// "Linux 24.04 Ubuntu", "Windows 11 Pro", "Ubuntu 24.04 LTS"; missing
    /// from older gateways.
    pub os_version: Option<String>,
    pub uptime_seconds: Option<f64>,
    pub process_count: Option<f64>,
    pub observed_at: Option<String>,
    /// The graphics cards (at most 16); empty when unknown or from an older agent.
    #[serde(deserialize_with = "lenient_gpus")]
    pub gpus: Vec<Gpu>,
    /// `{"cpuC": …}`; None from older agents.
    #[serde(deserialize_with = "lenient_temperatures")]
    pub temperatures: Option<Temperatures>,
}

/// The most graphics cards a health snapshot carries.
pub const MAX_GPUS: usize = 16;
/// The GPU lines a card shows; the rest are summed up as "+N GPU".
pub const SHOWN_GPUS: usize = 2;
/// GPU temperature: orange from 85 °C, red from 95 °C.
pub const GPU_WARN_C: f64 = 85.0;
pub const GPU_DANGER_C: f64 = 95.0;
/// CPU temperature: orange from 90 °C.
pub const CPU_WARN_C: f64 = 90.0;

/// One graphics card; None where the agent could not read it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Gpu {
    #[serde(deserialize_with = "lenient_index")]
    pub index: u32,
    #[serde(deserialize_with = "lenient_text")]
    pub name: String,
    /// nvidia, amd, intel, apple or other.
    #[serde(deserialize_with = "lenient_text")]
    pub vendor: String,
    /// 0..100.
    #[serde(deserialize_with = "lenient_number")]
    pub utilization: Option<f64>,
    #[serde(deserialize_with = "lenient_number")]
    pub memory_used_mb: Option<f64>,
    #[serde(deserialize_with = "lenient_number")]
    pub memory_total_mb: Option<f64>,
    #[serde(deserialize_with = "lenient_number")]
    pub temperature_c: Option<f64>,
    #[serde(deserialize_with = "lenient_number")]
    pub power_w: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Temperatures {
    /// The hottest CPU sensor, °C.
    #[serde(rename = "cpuC", deserialize_with = "lenient_number")]
    pub cpu_c: Option<f64>,
}

/// A finite number, or None for anything else (null, text, a missing field).
fn lenient_number<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<f64>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_f64()
        .filter(|v| v.is_finite()))
}

fn lenient_text<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_str()
        .map(|s| s.trim().to_owned())
        .unwrap_or_default())
}

fn lenient_index<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    Ok(serde_json::Value::deserialize(d)?
        .as_f64()
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 1000.0) as u32)
        .unwrap_or(0))
}

/// The cards that parse (an odd entry is skipped), at most `MAX_GPUS`; empty
/// for a missing, null or odd list.
fn lenient_gpus<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Gpu>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value
        .as_array()
        .map(|list| {
            list.iter()
                .filter(|v| v.is_object())
                .filter_map(|v| serde_json::from_value::<Gpu>(v.clone()).ok())
                .take(MAX_GPUS)
                .collect()
        })
        .unwrap_or_default())
}

fn lenient_temperatures<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Temperatures>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value
        .is_object()
        .then(|| serde_json::from_value(value).ok())
        .flatten())
}

/// A list that may be missing or null (older gateways).
fn null_as_empty<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    Ok(Option::<Vec<String>>::deserialize(d)?.unwrap_or_default())
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FleetItem {
    pub id: String,
    pub name: String,
    /// "agent" or "ssh" (a saved SSH server reached through one of the
    /// person's computers); missing from older gateways (see `is_ssh`).
    pub kind: Option<String>,
    /// SSH only: the computer whose WECOMMANDER app reaches the server.
    pub via: Option<String>,
    /// The agent refuses a reused PID when ending a process. False on
    /// older agents and gateways and on every SSH item.
    pub can_end_processes: bool,
    /// Yeniden başlat / Kapat may be offered: an agent that can do it, or an
    /// SSH server not shared read-only. False on older gateways.
    pub can_power: bool,
    /// The restart or shutdown the gateway follows for this card.
    pub power_operation: Option<crate::power::PowerOperation>,
    pub platform: Option<String>,
    pub agent_version: Option<String>,
    pub online: bool,
    /// "online", "unresponsive" or "offline"; missing from older gateways
    /// (see `status`).
    pub status: Option<String>,
    /// The last WebSocket ping round trip to the gateway.
    pub rtt_ms: Option<f64>,
    /// When the device was last connected (RFC 3339).
    pub last_seen_at: Option<String>,
    pub health: Option<Health>,
    /// "timeout", "offline" or a short text.
    pub error: Option<String>,
    /// A remote update running or just finished.
    pub update: Option<UpdateProgress>,
    /// The agent's operation journal (P6b): "ok" or "corrupt"; None for an
    /// older agent or an SSH server.
    pub operation_journal: Option<String>,
    /// An old record of a machine that enrolled again: the newer record's id
    /// (docs/DEVICE_IDENTITY.md); None otherwise and from older gateways.
    pub superseded_by: Option<String>,
    /// An update request waits for this device, offline for more than 10
    /// minutes; false from older gateways (see `shown_update_view`).
    pub update_offline: bool,
    /// The gateway's "online", "booted" (on, no one signed in; see
    /// docs/DEVICE_PRESENCE.md) or "offline"; None from older gateways.
    /// Sent to the window as `deviceState`, since the card's own `state`
    /// keeps its meaning.
    #[serde(rename(deserialize = "state", serialize = "deviceState"))]
    pub device_state: Option<String>,
    /// The helper's last presence report; only while `device_state` is "booted".
    pub presence: Option<Presence>,
}

impl FleetItem {
    /// A saved SSH server rather than a device with the agent; anything but
    /// "ssh" (or nothing, older gateways) is an agent device.
    pub fn is_ssh(&self) -> bool {
        self.kind.as_deref() == Some("ssh")
    }

    /// On, but no one signed in: the WECOMMANDER helper reports the machine
    /// while the agent is not connected. Never an SSH server.
    pub fn is_booted(&self) -> bool {
        is_booted(
            self.kind.as_deref(),
            self.online,
            self.device_state.as_deref(),
        )
    }
}

/// "booted" from the gateway, for an agent device that is not connected.
pub fn is_booted(kind: Option<&str>, online: bool, state: Option<&str>) -> bool {
    kind != Some("ssh") && !online && state == Some("booted")
}

/// A pre-sign-in presence report from the WECOMMANDER helper (Windows).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Presence {
    /// When the gateway received the report (RFC 3339).
    pub at: Option<String>,
    /// When the computer started (RFC 3339).
    pub booted_at: Option<String>,
    pub metrics: Option<PresenceMetrics>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresenceMetrics {
    pub cpu_percent: Option<f64>,
    pub mem_used_bytes: Option<f64>,
    pub mem_total_bytes: Option<f64>,
    pub disks: Vec<PresenceDisk>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PresenceDisk {
    pub mount: String,
    pub used_bytes: f64,
    pub total_bytes: f64,
}

/// The status while booted (the window adds its banner, ui/app.js).
pub const BOOTED_TEXT: &str = "Açık, oturum açılmadı";

fn presence_percent(p: f64) -> String {
    format!("%{}", p.clamp(0.0, 100.0).round())
}

/// "Açılış: 5 dk önce · CPU %12 · Bellek %40 · Disk %71 (C:)"; missing
/// values are left out.
pub fn presence_summary(presence: &Presence, now: f64) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(at) = presence.booted_at.as_deref().and_then(epoch_seconds) {
        parts.push(format!("Açılış: {}", ago_text(now - at)));
    }
    if let Some(m) = &presence.metrics {
        if let Some(cpu) = m.cpu_percent.filter(|c| c.is_finite()) {
            parts.push(format!("CPU {}", presence_percent(cpu)));
        }
        if let (Some(used), Some(total)) = (m.mem_used_bytes, m.mem_total_bytes) {
            if total > 0.0 && used.is_finite() {
                parts.push(format!("Bellek {}", presence_percent(used / total * 100.0)));
            }
        }
        let fullest = m
            .disks
            .iter()
            .filter(|d| d.total_bytes > 0.0 && d.used_bytes.is_finite())
            .map(|d| (d.used_bytes / d.total_bytes * 100.0, d.mount.trim()))
            .max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((pct, mount)) = fullest {
            parts.push(if mount.is_empty() {
                format!("Disk {}", presence_percent(pct))
            } else {
                format!("Disk {} ({mount})", presence_percent(pct))
            });
        }
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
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
    /// "online", "unresponsive" or "offline", derived for older gateways.
    pub state: &'static str,
    /// 1 unresponsive or at an alert level, 2 at a warning level, 3 healthy,
    /// 4 offline. The cards come in this order, then by name.
    pub importance: u8,
    /// Importance 1 or 2: the "Sorunlu" filter.
    pub problem: bool,
    /// The line next to the name: "Yanıt vermiyor · zaman aşımı",
    /// "Son görülme: 5 dk önce", "Çevrimdışı"; None when online.
    pub status_text: Option<String>,
    /// Secondary facts, each already in Turkish: swap, load, latency,
    /// network errors. Missing values are left out, never shown as 0.
    pub details: Vec<String>,
    /// The first IP address (click to copy).
    pub address: Option<String>,
    /// Lowercase name, hostname, addresses and OS version, one per line, for
    /// the search box.
    pub search_text: String,
    /// A saved SSH server: an "SSH" badge, no Süreçler, Güncelle, agent
    /// version, latency or network speed.
    pub ssh: bool,
    /// SSH only: "Orhan's MacBook üzerinden".
    pub via_text: Option<String>,
    /// "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde
    /// dönmedi", "Kapatıldı"; None when there is nothing to say.
    pub power_text: Option<String>,
    /// "warn", "ok" or "bad" (red: did not come back).
    pub power_tone: &'static str,
    /// The card may offer Yeniden başlat / Kapat (the window also checks
    /// the role): canPower, online and nothing under way.
    pub power_menu: bool,
    /// "CPU 72 °C" next to the CPU meter; None when unknown.
    pub cpu_temp: Option<String>,
    /// "warn" from 90 °C, else "".
    pub cpu_temp_tone: &'static str,
    /// One line per graphics card, at most two.
    pub gpu_lines: Vec<GpuLine>,
    /// "+2 GPU" when more cards than the lines; None otherwise.
    pub gpu_more: Option<String>,
    /// On, no one signed in (amber, with the window's banner); `state` stays
    /// "offline" and nothing can be run.
    pub booted: bool,
    /// SSH only: the card may offer Terminal (the window also checks the
    /// role): online and not shared read-only (the gateway's canPower is
    /// false for a read-only share). Dosyalar is always offered on an SSH
    /// card; a read-only share browses and reads only.
    pub ssh_terminal: bool,
}

/// A graphics card's line on a card: "RTX 4090 · %45 · 10,2 / 24,0 GB" and,
/// on its own (coloured), "72 °C".
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuLine {
    pub text: String,
    pub temp: Option<String>,
    /// "", "warn" (85 °C) or "bad" (95 °C).
    pub tone: &'static str,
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
    pub view: View,
    polled: bool,
}

impl Monitor {
    /// The cards for the window, after a poll at `now` (epoch seconds).
    pub fn ingest(&mut self, response: &FleetResponse, now: f64) {
        let mut cards = Vec::with_capacity(response.items.len());
        for item in &response.items {
            let (rx_rate, tx_rate) = match (&item.health, item.online) {
                (Some(h), true) if !item.is_ssh() => self.view_rates.update(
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
                rx_rate,
                tx_rate,
                cpu_history: points.iter().map(|p| p.1).collect(),
                memory_history: points.iter().map(|p| p.2).collect(),
                update_view: shown_update_view(
                    item.update.as_ref(),
                    item.update_offline,
                    item.superseded_by.is_some(),
                    item.online,
                    item.last_seen_at.as_deref(),
                    now,
                ),
                ..card_for(item, now)
            });
        }
        sort_cards(&mut cards);
        let ids: HashSet<&str> = response.items.iter().map(|i| i.id.as_str()).collect();
        self.history.retain(|id, _| ids.contains(id.as_str()));
        self.view = View {
            cards,
            observed_at: response.observed_at.clone(),
            error: None,
            loading: false,
        };
        self.polled = true;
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
            // SSH servers have no network counters: no rate to keep.
            let (rx, tx) = if item.is_ssh() {
                (None, None)
            } else {
                self.csv_rates.update(
                    &item.id,
                    health.network_received_bytes,
                    health.network_transmitted_bytes,
                    reading_at(health, now),
                )
            };
            rows.push((
                csv_path(root, &item.name, day),
                csv_line(time, health, rx, tx),
            ));
        }
        rows
    }
}

// ---- status, order, details ----

/// online, unresponsive or offline: the gateway's word, else derived from
/// `online` and whether a health reading came back (older gateways).
pub fn status(item: &FleetItem) -> &'static str {
    match item.status.as_deref() {
        Some("online") => "online",
        Some("unresponsive") => "unresponsive",
        Some("offline") => "offline",
        _ if !item.online => "offline",
        _ if item.health.is_some() => "online",
        _ => "unresponsive",
    }
}

/// 1 unresponsive, or online with CPU, memory or disk at `ALERT_AT` or more;
/// 2 online with any of CPU, memory, disk or swap at `WARN_AT` or more;
/// 3 online and healthy; 4 offline.
pub fn importance(item: &FleetItem) -> u8 {
    match status(item) {
        "unresponsive" => 1,
        "offline" => 4,
        _ => {
            let Some(h) = item.health.as_ref() else {
                return 3;
            };
            let main = [h.cpu_percent, h.memory_percent, h.disk_percent];
            let at = |values: &[Option<f64>], limit: f64| {
                values
                    .iter()
                    .flatten()
                    .any(|v| v.is_finite() && *v >= limit)
            };
            if at(&main, ALERT_AT) {
                1
            } else if at(&main, WARN_AT) || at(&[h.swap_percent], WARN_AT) {
                2
            } else {
                3
            }
        }
    }
}

/// By importance, then by name ignoring case (stable for equal names).
pub fn sort_cards(cards: &mut [Card]) {
    cards.sort_by_cached_key(|c| (c.importance, c.item.name.to_lowercase()));
}

/// "az önce", "5 dk önce", "2 sa önce", "3 gün önce".
pub fn ago_text(seconds: f64) -> String {
    if !seconds.is_finite() || seconds < 60.0 {
        return "az önce".into();
    }
    let minutes = (seconds / 60.0).floor() as u64;
    if minutes < 60 {
        format!("{minutes} dk önce")
    } else if minutes < 24 * 60 {
        format!("{} sa önce", minutes / 60)
    } else {
        format!("{} gün önce", minutes / (24 * 60))
    }
}

/// A number the Turkish way: at most two decimals, ',' as the point.
pub(crate) fn tr_number(value: f64) -> String {
    let text = format!("{:.2}", value);
    let text = text.trim_end_matches('0').trim_end_matches('.');
    let text = if text == "-0" { "0" } else { text };
    text.replace('.', ",")
}

/// What the gateway said about an unresponsive device, short.
fn error_text(error: &str) -> String {
    match error.trim() {
        "timeout" => "zaman aşımı".into(),
        other => {
            let mut short: String = other.chars().take(60).collect();
            if other.chars().count() > 60 {
                short.push('…');
            }
            short
        }
    }
}

/// The line next to the name.
pub fn status_text(item: &FleetItem, now: f64) -> Option<String> {
    match status(item) {
        "unresponsive" => Some(
            match item
                .error
                .as_deref()
                .map(error_text)
                .filter(|e| !e.is_empty())
            {
                Some(error) => format!("Yanıt vermiyor · {error}"),
                None => "Yanıt vermiyor".into(),
            },
        ),
        // The computer that reaches the server is not connected.
        "offline" if item.is_ssh() => Some("Bilgisayar çevrimdışı".into()),
        "offline" if item.is_booted() => Some(
            match item
                .presence
                .as_ref()
                .and_then(|p| presence_summary(p, now))
            {
                Some(summary) => format!("{BOOTED_TEXT} · {summary}"),
                None => BOOTED_TEXT.into(),
            },
        ),
        "offline" => Some(match item.last_seen_at.as_deref().and_then(epoch_seconds) {
            Some(at) => format!("Son görülme: {}", ago_text(now - at)),
            None => "Çevrimdışı".into(),
        }),
        _ => None,
    }
}

/// The OS version, trimmed; None when unknown or empty.
pub fn os_version(item: &FleetItem) -> Option<&str> {
    item.health
        .as_ref()
        .and_then(|h| h.os_version.as_deref())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

/// OS version, swap, load, latency and network errors; each left out when
/// unknown.
pub fn details(item: &FleetItem) -> Vec<String> {
    let mut out = Vec::new();
    let finite = |v: Option<f64>| v.filter(|v| v.is_finite());
    if let Some(os) = os_version(item) {
        out.push(os.to_owned());
    }
    if let Some(h) = item.health.as_ref().filter(|_| status(item) == "online") {
        if let (Some(swap), Some(total)) = (finite(h.swap_percent), finite(h.swap_total_bytes)) {
            if total > 0.0 {
                out.push(format!("Takas %{}", swap.clamp(0.0, 100.0).round()));
            }
        }
        match (finite(h.load1), finite(h.load5), finite(h.load15)) {
            (Some(a), Some(b), Some(c)) => out.push(format!(
                "Yük {} / {} / {}",
                tr_number(a),
                tr_number(b),
                tr_number(c)
            )),
            (Some(a), _, _) => out.push(format!("Yük {}", tr_number(a))),
            _ => {}
        }
    }
    if status(item) != "offline" && !item.is_ssh() {
        if let Some(rtt) = finite(item.rtt_ms).filter(|r| *r >= 0.0) {
            out.push(format!("Gecikme {} ms", rtt.round()));
        }
    }
    if let Some(errors) = item
        .health
        .as_ref()
        .and_then(|h| finite(h.network_errors))
        .filter(|e| *e > 0.0)
    {
        out.push(format!("Ağ hatası {}", errors.round()));
    }
    out
}

/// "72 °C"; None when unknown.
pub fn celsius_text(value: Option<f64>) -> Option<String> {
    value
        .filter(|v| v.is_finite())
        .map(|v| format!("{} °C", v.round() as i64))
}

/// "", "warn" from 85 °C, "bad" from 95 °C.
pub fn gpu_temp_tone(value: Option<f64>) -> &'static str {
    match value.filter(|v| v.is_finite()) {
        Some(v) if v >= GPU_DANGER_C => "bad",
        Some(v) if v >= GPU_WARN_C => "warn",
        _ => "",
    }
}

/// "", or "warn" from 90 °C.
pub fn cpu_temp_tone(value: Option<f64>) -> &'static str {
    match value.filter(|v| v.is_finite()) {
        Some(v) if v >= CPU_WARN_C => "warn",
        _ => "",
    }
}

/// "CPU 72 °C"; None when unknown.
pub fn cpu_temp_text(health: &Health) -> Option<String> {
    let c = health.temperatures.as_ref().and_then(|t| t.cpu_c)?;
    celsius_text(Some(c)).map(|t| format!("CPU {t}"))
}

/// "NVIDIA GeForce RTX 4090" → "RTX 4090", at most 24 characters; "GPU 0"
/// without a name.
pub fn gpu_short_name(gpu: &Gpu) -> String {
    let mut name = gpu.name.clone();
    for mark in ["(R)", "(r)", "(TM)", "(tm)", "®", "™"] {
        name = name.replace(mark, "");
    }
    const NOISE: [&str; 12] = [
        "nvidia",
        "amd",
        "intel",
        "geforce",
        "corporation",
        "corp.",
        "ati",
        "advanced",
        "micro",
        "devices,",
        "inc.",
        "[amd/ati]",
    ];
    let words: Vec<&str> = name.split_whitespace().collect();
    let mut kept: Vec<&str> = words
        .iter()
        .copied()
        .filter(|w| !NOISE.contains(&w.to_lowercase().as_str()))
        .collect();
    if kept.is_empty() {
        kept = words;
    }
    let short = kept.join(" ");
    if short.is_empty() {
        return format!("GPU {}", gpu.index);
    }
    if short.chars().count() > 24 {
        let mut cut: String = short.chars().take(23).collect();
        cut.push('…');
        return cut;
    }
    short
}

/// Megabytes as gigabytes with one decimal, the Turkish way: "10,2".
fn gigabytes(mb: f64) -> String {
    format!("{:.1}", mb / 1024.0).replace('.', ",")
}

/// "RTX 4090 · %45 · 10,2 / 24,0 GB" (unknown parts left out); the
/// temperature goes next to it on its own.
pub fn gpu_line(gpu: &Gpu) -> GpuLine {
    let mut parts = vec![gpu_short_name(gpu)];
    if let Some(u) = gpu.utilization.filter(|v| v.is_finite()) {
        parts.push(format!("%{}", u.clamp(0.0, 100.0).round() as i64));
    }
    if let (Some(used), Some(total)) = (
        gpu.memory_used_mb.filter(|v| v.is_finite() && *v >= 0.0),
        gpu.memory_total_mb.filter(|v| v.is_finite() && *v > 0.0),
    ) {
        parts.push(format!("{} / {} GB", gigabytes(used), gigabytes(total)));
    }
    GpuLine {
        text: parts.join(" · "),
        temp: celsius_text(gpu.temperature_c),
        tone: gpu_temp_tone(gpu.temperature_c),
    }
}

/// The card's GPU lines (at most two) and "+N GPU" for the rest.
pub fn gpu_lines(health: &Health) -> (Vec<GpuLine>, Option<String>) {
    let lines = health.gpus.iter().take(SHOWN_GPUS).map(gpu_line).collect();
    let more = health.gpus.len().saturating_sub(SHOWN_GPUS);
    (lines, (more > 0).then(|| format!("+{more} GPU")))
}

/// Name, hostname, addresses and OS version, lowercase, for the search box.
pub fn search_text(item: &FleetItem) -> String {
    let mut parts = vec![item.name.to_lowercase()];
    if let Some(h) = &item.health {
        if let Some(host) = h.hostname.as_deref().filter(|h| !h.is_empty()) {
            parts.push(host.to_lowercase());
        }
        parts.extend(h.addresses.iter().map(|a| a.to_lowercase()));
    }
    if let Some(os) = os_version(item) {
        parts.push(os.to_lowercase());
    }
    parts.join("\n")
}

/// SSH only: "Orhan's MacBook üzerinden"; None for agent devices or an
/// unknown computer.
pub fn via_text(item: &FleetItem) -> Option<String> {
    let via = item
        .via
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())?;
    item.is_ssh().then(|| format!("{via} üzerinden"))
}

/// A card's derived fields (the rates, sparklines and update bar are added
/// by the monitor).
pub fn card_for(item: &FleetItem, now: f64) -> Card {
    let importance = importance(item);
    let online_health = item.health.as_ref().filter(|_| status(item) == "online");
    let (gpu_lines, gpu_more) = online_health.map(gpu_lines).unwrap_or_default();
    Card {
        cpu_temp: online_health.and_then(cpu_temp_text),
        cpu_temp_tone: cpu_temp_tone(
            online_health
                .and_then(|h| h.temperatures.as_ref())
                .and_then(|t| t.cpu_c),
        ),
        gpu_lines,
        gpu_more,
        item: item.clone(),
        state: status(item),
        importance,
        problem: importance <= 2,
        status_text: status_text(item, now),
        details: details(item),
        address: item
            .health
            .as_ref()
            .and_then(|h| h.addresses.iter().find(|a| !a.is_empty()).cloned()),
        search_text: search_text(item),
        ssh: item.is_ssh(),
        via_text: via_text(item),
        power_text: crate::power::state_text(item.power_operation.as_ref(), &chrono::Local),
        power_tone: crate::power::tone(item.power_operation.as_ref()),
        power_menu: item.can_power
            && status(item) == "online"
            && !crate::power::pending(item.power_operation.as_ref()),
        ssh_terminal: item.is_ssh() && item.can_power && status(item) == "online",
        booted: status(item) == "offline" && item.is_booted(),
        ..Card::default()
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
    /// "accent" while running, "ok" when done, "danger" when failed,
    /// "muted" for the offline line.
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

/// What the window says after "Eski kaydı kaldır" (docs/DEVICE_IDENTITY.md).
pub fn revoke_text(device: &str, result: &Result<(), ApiError>) -> Result<String, String> {
    match result {
        Ok(()) => Ok(format!("{device}: eski kayıt kaldırıldı.")),
        Err(ApiError::Http { code, .. }) if code == "device_online" => Err(format!(
            "{device} yeniden bağlandı; bağlı bir cihaz buradan kaldırılmaz."
        )),
        Err(ApiError::Http { status: 403, .. }) => {
            Err("Bunun için yönetici veya sahip rolü gerekir.".into())
        }
        Err(ApiError::Http { code, .. }) if code == "device_not_found" => {
            Err(format!("{device} bulunamadı."))
        }
        Err(e) => Err(format!(
            "{device}: eski kayıt kaldırılamadı: {}",
            e.message()
        )),
    }
}

/// No update progress is shown for a device offline longer than this.
pub const OFFLINE_UPDATE_SECS: f64 = 600.0;
/// Said instead of a progress bar on such a device (docs/DEVICE_IDENTITY.md).
pub const OFFLINE_UPDATE_TEXT: &str = "Çevrimdışı — güncelleme bağlanınca yapılacak";

/// Not connected, and last seen (or never seen) more than
/// `OFFLINE_UPDATE_SECS` ago.
pub fn offline_too_long(online: bool, last_seen_at: Option<&str>, now: f64) -> bool {
    if online {
        return false;
    }
    match last_seen_at.and_then(epoch_seconds) {
        Some(seen) => now - seen > OFFLINE_UPDATE_SECS,
        None => true,
    }
}

/// The update line of a device: never a "waiting for the update" bar for an
/// old record (None: the window shows the old-record note) or for a device
/// offline for more than 10 minutes (one muted line, stage "offline", that it
/// will be done when it connects). Older gateways still send the running
/// stage of such a device; newer ones send `updateOffline` instead.
pub fn shown_update_view(
    update: Option<&UpdateProgress>,
    update_offline: bool,
    superseded: bool,
    online: bool,
    last_seen_at: Option<&str>,
    now: f64,
) -> Option<UpdateView> {
    if superseded {
        return None;
    }
    let long_offline = offline_too_long(online, last_seen_at, now);
    if update_offline || (long_offline && update.is_some_and(update_running)) {
        return Some(UpdateView {
            stage: "offline".into(),
            percent: None,
            running: false,
            tone: "muted",
            text: OFFLINE_UPDATE_TEXT.into(),
            elapsed: String::new(),
            updated_at: None,
        });
    }
    update.map(|u| update_view(u, now))
}

/// The update lines of the devices that have one, by device id.
pub fn update_views(devices: &[Device], now: f64) -> HashMap<String, UpdateView> {
    devices
        .iter()
        .filter_map(|d| {
            let view = shown_update_view(
                d.update.as_ref(),
                d.update_offline,
                d.superseded_by.is_some(),
                d.online,
                d.last_seen_at.as_deref(),
                now,
            )?;
            Some((d.id.clone(), view))
        })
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
    fn booted_device_parses_presence_and_reads_on_no_one_signed_in() {
        let now = epoch_seconds("2026-12-14T10:30:00Z").unwrap();
        let item: FleetItem = serde_json::from_value(json!({
            "id": "a", "name": "ofis", "kind": "agent", "online": false, "status": "offline",
            "state": "booted",
            "presence": {
                "at": "2026-12-14T10:29:30Z", "bootedAt": "2026-12-14T10:25:00Z",
                "metrics": {"cpuPercent": 12.4, "memUsedBytes": 4.0e9, "memTotalBytes": 1.6e10,
                    "disks": [{"mount": "C:\\", "usedBytes": 50, "totalBytes": 100},
                              {"mount": "D:\\", "usedBytes": 71, "totalBytes": 100},
                              {"mount": "E:\\", "usedBytes": 1, "totalBytes": 0}]}
            }
        }))
        .unwrap();
        assert!(item.is_booted());
        assert_eq!(status(&item), "offline");
        assert_eq!(importance(&item), 4);
        let card = card_for(&item, now);
        assert!(card.booted);
        assert_eq!(card.state, "offline");
        assert!(!card.power_menu);
        assert_eq!(
            card.status_text.as_deref(),
            Some("Açık, oturum açılmadı · Açılış: 5 dk önce · CPU %12 · Bellek %25 · Disk %71 (D:\\)")
        );
        // The window gets the gateway's state as deviceState, never a second "state".
        let v = serde_json::to_value(&card).unwrap();
        assert_eq!(v["state"], "offline");
        assert_eq!(v["deviceState"], "booted");
        assert_eq!(v["booted"], true);
        assert_eq!(v["presence"]["metrics"]["disks"][1]["mount"], "D:\\");
    }

    #[test]
    fn booted_without_metrics_older_gateways_and_ssh() {
        let bare: FleetItem = serde_json::from_value(json!({
            "id": "a", "name": "x", "online": false, "state": "booted", "presence": null
        }))
        .unwrap();
        assert_eq!(status_text(&bare, 0.0).as_deref(), Some(BOOTED_TEXT));
        // An older gateway: no state, no presence.
        let old: FleetItem =
            serde_json::from_value(json!({"id": "a", "name": "x", "online": false})).unwrap();
        assert!(!old.is_booted());
        assert!(!card_for(&old, 0.0).booted);
        assert_eq!(status_text(&old, 0.0).as_deref(), Some("Çevrimdışı"));
        // Connected wins; an SSH server is never booted.
        assert!(!is_booted(None, true, Some("booted")));
        assert!(!is_booted(Some("ssh"), false, Some("booted")));
        // Malformed presence fields are ignored, not fatal.
        let odd: Presence = serde_json::from_value(json!({
            "bootedAt": "not a time", "metrics": {"cpuPercent": null, "disks": []}
        }))
        .unwrap();
        assert_eq!(presence_summary(&odd, 0.0), None);
    }

    #[test]
    fn parses_gpus_and_temperatures_leniently() {
        let h: Health = serde_json::from_value(json!({
            "cpuPercent": 10,
            "gpus": [
                {"index":0,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":45.4,
                 "memoryUsedMb":10444.8,"memoryTotalMb":24576,"temperatureC":72.4,"powerW":210.5},
                {"index":1,"name":"Radeon RX 7900","vendor":"amd","utilization":null,"temperatureC":"hot"},
                "broken",
                {"index":"x","name":null}
            ],
            "temperatures": {"cpuC": 91.6}
        }))
        .unwrap();
        assert_eq!(h.gpus.len(), 3);
        assert_eq!(h.gpus[0].temperature_c, Some(72.4));
        assert_eq!(h.gpus[1].temperature_c, None);
        assert_eq!(h.gpus[2].index, 0);
        assert_eq!(h.gpus[2].name, "");
        assert_eq!(h.temperatures.as_ref().unwrap().cpu_c, Some(91.6));

        // Older agents and odd values: no GPUs, no temperature, never an error.
        let old: Health =
            serde_json::from_value(json!({"cpuPercent": 1, "gpus": "x", "temperatures": [1]}))
                .unwrap();
        assert!(old.gpus.is_empty());
        assert!(old.temperatures.is_none());
        let none: Health = serde_json::from_value(json!({"gpus": null})).unwrap();
        assert!(none.gpus.is_empty() && none.temperatures.is_none());
        let many: Health = serde_json::from_value(json!({
            "gpus": (0..20).map(|i| json!({"index": i, "name": "GPU"})).collect::<Vec<_>>()
        }))
        .unwrap();
        assert_eq!(many.gpus.len(), MAX_GPUS);
        // The window gets them back in camelCase.
        let back = serde_json::to_value(&h).unwrap();
        assert_eq!(back["gpus"][0]["memoryTotalMb"], 24576.0);
        assert_eq!(back["temperatures"]["cpuC"], 91.6);
    }

    #[test]
    fn gpu_lines_and_temperature_tones() {
        let gpu = Gpu {
            index: 0,
            name: "NVIDIA GeForce RTX 4090".into(),
            vendor: "nvidia".into(),
            utilization: Some(45.4),
            memory_used_mb: Some(10444.8),
            memory_total_mb: Some(24576.0),
            temperature_c: Some(86.0),
            power_w: None,
        };
        assert_eq!(
            gpu_line(&gpu),
            GpuLine {
                text: "RTX 4090 · %45 · 10,2 / 24,0 GB".into(),
                temp: Some("86 °C".into()),
                tone: "warn",
            }
        );
        let named = |name: &str, index: u32| Gpu {
            index,
            name: name.into(),
            ..Gpu::default()
        };
        assert_eq!(
            gpu_short_name(&named("Intel(R) UHD Graphics 630", 0)),
            "UHD Graphics 630"
        );
        assert_eq!(gpu_short_name(&named("", 3)), "GPU 3");
        assert_eq!(gpu_short_name(&named("NVIDIA", 0)), "NVIDIA");
        assert_eq!(
            gpu_short_name(&named(&"x".repeat(40), 0)).chars().count(),
            24
        );
        assert_eq!(gpu_line(&named("Apple M2", 0)).text, "Apple M2");
        assert_eq!(gpu_line(&named("Apple M2", 0)).temp, None);
        assert_eq!(gpu_temp_tone(Some(84.9)), "");
        assert_eq!(gpu_temp_tone(Some(85.0)), "warn");
        assert_eq!(gpu_temp_tone(Some(95.0)), "bad");
        assert_eq!(gpu_temp_tone(None), "");
        assert_eq!(cpu_temp_tone(Some(89.9)), "");
        assert_eq!(cpu_temp_tone(Some(90.0)), "warn");

        let mut device = item("a", true, Some(10.0), Some(20.0), Some(30.0));
        if let Some(h) = device.health.as_mut() {
            h.gpus = vec![gpu.clone(), gpu.clone(), gpu];
            h.temperatures = Some(Temperatures { cpu_c: Some(91.4) });
        }
        let card = card_for(&device, 0.0);
        assert_eq!(card.gpu_lines.len(), 2);
        assert_eq!(card.gpu_more.as_deref(), Some("+1 GPU"));
        assert_eq!(card.cpu_temp.as_deref(), Some("CPU 91 °C"));
        assert_eq!(card.cpu_temp_tone, "warn");
        let json = serde_json::to_value(&card).unwrap();
        assert_eq!(json["gpuLines"][0]["tone"], "warn");
        assert_eq!(json["cpuTemp"], "CPU 91 °C");

        // No GPUs, no CPU sensor: nothing on the card.
        let plain = card_for(&item("b", true, Some(1.0), None, None), 0.0);
        assert!(plain.gpu_lines.is_empty() && plain.gpu_more.is_none() && plain.cpu_temp.is_none());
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
                online: true,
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

    #[test]
    fn long_offline_and_old_records_never_show_a_waiting_bar() {
        let now = epoch_seconds("2026-12-13T12:00:00Z").unwrap();
        let waiting = progress("waiting_app", Some(5.0), None);
        let ten_min_ago = Some("2026-12-13T11:49:00Z");
        assert!(!offline_too_long(true, None, now));
        assert!(!offline_too_long(false, Some("2026-12-13T11:55:00Z"), now));
        assert!(offline_too_long(false, ten_min_ago, now));
        assert!(offline_too_long(false, None, now));
        // An older gateway still sends the running stage of a long-offline device.
        let view =
            shown_update_view(Some(&waiting), false, false, false, ten_min_ago, now).unwrap();
        assert_eq!(
            (view.stage.as_str(), view.running, view.tone),
            ("offline", false, "muted")
        );
        assert_eq!(view.text, OFFLINE_UPDATE_TEXT);
        // A newer gateway sends updateOffline and no progress.
        assert_eq!(
            shown_update_view(None, true, false, false, ten_min_ago, now)
                .unwrap()
                .stage,
            "offline"
        );
        // Online or briefly offline: as before. Nothing at all for an old record.
        assert_eq!(
            shown_update_view(Some(&waiting), false, false, true, None, now)
                .unwrap()
                .stage,
            "waiting_app"
        );
        assert!(shown_update_view(Some(&waiting), true, true, false, ten_min_ago, now).is_none());
        // A failed update is still shown.
        let failed = progress("failed", None, Some("timeout"));
        assert_eq!(
            shown_update_view(Some(&failed), false, false, false, ten_min_ago, now)
                .unwrap()
                .tone,
            "danger"
        );
        // The device list and the cards both apply it.
        let old = Device {
            id: "old".into(),
            update: Some(waiting.clone()),
            superseded_by: Some("new".into()),
            ..Device::default()
        };
        let offline = Device {
            id: "off".into(),
            update: Some(waiting.clone()),
            last_seen_at: ten_min_ago.map(str::to_owned),
            ..Device::default()
        };
        let views = update_views(&[old, offline], now);
        assert!(!views.contains_key("old"));
        assert_eq!(views["off"].stage, "offline");
        let parsed: FleetItem = serde_json::from_value(json!({
            "id": "old", "name": "PC", "supersededBy": "new", "updateOffline": true
        }))
        .unwrap();
        assert_eq!(parsed.superseded_by.as_deref(), Some("new"));
        assert!(parsed.update_offline);
        let device: Device = serde_json::from_value(json!({
            "id": "old", "name": "PC", "supersededBy": "new", "updateOffline": true,
            "last_seen_at": "2026-12-10T10:00:00Z"
        }))
        .unwrap();
        assert_eq!(device.superseded_by.as_deref(), Some("new"));
        assert!(device.update_offline);
        assert_eq!(device.last_seen_at.as_deref(), Some("2026-12-10T10:00:00Z"));
    }

    #[test]
    fn revoke_texts() {
        assert_eq!(
            revoke_text("PC", &Ok(())).unwrap(),
            "PC: eski kayıt kaldırıldı."
        );
        let online = revoke_text(
            "PC",
            &Err(ApiError::Http {
                status: 409,
                code: "device_online".into(),
            }),
        );
        assert!(online.unwrap_err().contains("yeniden bağlandı"));
        let forbidden = revoke_text(
            "PC",
            &Err(ApiError::Http {
                status: 403,
                code: "admin_role_required".into(),
            }),
        );
        assert!(forbidden.unwrap_err().contains("yönetici"));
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

    fn named(name: &str, status: Option<&str>, online: bool, health: Option<Health>) -> FleetItem {
        FleetItem {
            id: name.into(),
            name: name.into(),
            online,
            status: status.map(str::to_owned),
            health,
            ..FleetItem::default()
        }
    }

    fn usage(cpu: f64, mem: f64, disk: f64, swap: Option<f64>) -> Option<Health> {
        Some(Health {
            cpu_percent: Some(cpu),
            memory_percent: Some(mem),
            disk_percent: Some(disk),
            swap_percent: swap,
            ..Health::default()
        })
    }

    #[test]
    fn parses_new_fields_and_tolerates_old_gateways() {
        let response: FleetResponse = serde_json::from_value(json!({
            "items": [
                {"id":"a","name":"venture","online":true,"status":"online","rttMs":42.4,
                 "lastSeenAt":"2026-12-10T10:00:00.000Z",
                 "health":{"cpuPercent":10,"load1":0.5,"load5":0.25,"load15":1,"cpuCount":8,
                           "swapPercent":12.4,"swapTotalBytes":2e9,"networkErrors":3,
                           "addresses":["10.0.0.5","fe80::1"],"hostname":"venture.local"}},
                {"id":"b","name":"ofis","online":true,"status":"unresponsive","rttMs":null,
                 "lastSeenAt":null,"health":null,"error":"timeout"},
                // Older gateway: no status, rtt, last seen or new health fields.
                {"id":"c","name":"eski","online":true,"health":{"cpuPercent":5}},
                {"id":"d","name":"ev","online":true,"health":{"addresses":null}}
            ]
        }))
        .unwrap();
        let a = &response.items[0];
        assert_eq!(a.status.as_deref(), Some("online"));
        assert_eq!(a.rtt_ms, Some(42.4));
        let h = a.health.as_ref().unwrap();
        assert_eq!(
            (h.load5, h.load15, h.cpu_count),
            (Some(0.25), Some(1.0), Some(8.0))
        );
        assert_eq!(
            (h.swap_percent, h.swap_total_bytes),
            (Some(12.4), Some(2e9))
        );
        assert_eq!(h.network_errors, Some(3.0));
        assert_eq!(h.addresses, ["10.0.0.5", "fe80::1"]);
        assert_eq!(h.hostname.as_deref(), Some("venture.local"));
        let old = response.items[2].health.as_ref().unwrap();
        assert_eq!(
            (old.load5, old.swap_percent, old.network_errors),
            (None, None, None)
        );
        assert!(old.addresses.is_empty() && old.hostname.is_none());
        assert!(response.items[3]
            .health
            .as_ref()
            .unwrap()
            .addresses
            .is_empty());
        assert_eq!(response.items[2].status, None);
        // The window gets the derived fields next to the item's own.
        let card = serde_json::to_value(card_for(a, 0.0)).unwrap();
        assert_eq!(card["state"], "online");
        assert_eq!(card["rttMs"], 42.4);
        assert_eq!(card["address"], "10.0.0.5");
        assert_eq!(card["importance"], 3);
        assert_eq!(
            card["searchText"],
            "venture\nventure.local\n10.0.0.5\nfe80::1"
        );
    }

    #[test]
    fn status_is_derived_for_older_gateways() {
        assert_eq!(
            status(&named("x", None, true, usage(1.0, 1.0, 1.0, None))),
            "online"
        );
        assert_eq!(status(&named("x", None, true, None)), "unresponsive");
        assert_eq!(status(&named("x", None, false, None)), "offline");
        // The gateway's word wins; an unknown one is derived.
        assert_eq!(
            status(&named("x", Some("unresponsive"), true, None)),
            "unresponsive"
        );
        assert_eq!(status(&named("x", Some("offline"), false, None)), "offline");
        assert_eq!(status(&named("x", Some("weird"), false, None)), "offline");
    }

    #[test]
    fn importance_groups() {
        let imp = |status: Option<&str>, online: bool, health: Option<Health>| {
            importance(&named("x", status, online, health))
        };
        assert_eq!(imp(Some("unresponsive"), true, None), 1);
        assert_eq!(imp(None, true, None), 1);
        assert_eq!(imp(None, true, usage(ALERT_AT, 1.0, 1.0, None)), 1);
        assert_eq!(imp(None, true, usage(1.0, 95.0, 1.0, None)), 1);
        assert_eq!(imp(None, true, usage(1.0, 1.0, 99.0, None)), 1);
        // Swap alone never reaches the alert group.
        assert_eq!(imp(None, true, usage(1.0, 1.0, 1.0, Some(99.0))), 2);
        assert_eq!(imp(None, true, usage(WARN_AT, 1.0, 1.0, None)), 2);
        assert_eq!(imp(None, true, usage(1.0, 89.9, 1.0, None)), 2);
        assert_eq!(imp(None, true, usage(79.9, 79.9, 79.9, Some(79.9))), 3);
        assert_eq!(imp(None, true, Some(Health::default())), 3);
        assert_eq!(imp(Some("online"), true, None), 3);
        assert_eq!(imp(None, false, None), 4);
        assert_eq!(
            imp(Some("offline"), false, usage(99.0, 99.0, 99.0, None)),
            4
        );
    }

    #[test]
    fn cards_sort_by_importance_then_name() {
        let items = [
            named("zeta", None, false, None),
            named("beta", None, true, usage(10.0, 10.0, 10.0, None)),
            named("Alpha", None, true, usage(10.0, 10.0, 10.0, None)),
            named("gamma", None, true, usage(10.0, 85.0, 10.0, None)),
            named("delta", Some("unresponsive"), true, None),
            named("Charlie", None, true, usage(10.0, 10.0, 95.0, None)),
            named("acme", None, false, None),
        ];
        let mut monitor = Monitor::default();
        monitor.ingest(
            &FleetResponse {
                observed_at: None,
                items: items.to_vec(),
            },
            0.0,
        );
        let order: Vec<(&str, u8, bool)> = monitor
            .view
            .cards
            .iter()
            .map(|c| (c.item.name.as_str(), c.importance, c.problem))
            .collect();
        assert_eq!(
            order,
            [
                ("Charlie", 1, true),
                ("delta", 1, true),
                ("gamma", 2, true),
                ("Alpha", 3, false),
                ("beta", 3, false),
                ("acme", 4, false),
                ("zeta", 4, false),
            ]
        );
    }

    #[test]
    fn status_lines_and_last_seen() {
        let now = epoch_seconds("2026-12-10T12:00:00Z").unwrap();
        let mut offline = named("x", Some("offline"), false, None);
        assert_eq!(status_text(&offline, now).as_deref(), Some("Çevrimdışı"));
        for (seen, text) in [
            ("2026-12-10T11:59:30Z", "Son görülme: az önce"),
            ("2026-12-10T11:55:00Z", "Son görülme: 5 dk önce"),
            ("2026-12-10T10:00:00Z", "Son görülme: 2 sa önce"),
            ("2026-12-07T11:00:00Z", "Son görülme: 3 gün önce"),
        ] {
            offline.last_seen_at = Some(seen.into());
            assert_eq!(status_text(&offline, now).as_deref(), Some(text));
        }
        offline.last_seen_at = Some("dün".into());
        assert_eq!(status_text(&offline, now).as_deref(), Some("Çevrimdışı"));
        let mut stuck = named("x", Some("unresponsive"), true, None);
        assert_eq!(status_text(&stuck, now).as_deref(), Some("Yanıt vermiyor"));
        stuck.error = Some("timeout".into());
        assert_eq!(
            status_text(&stuck, now).as_deref(),
            Some("Yanıt vermiyor · zaman aşımı")
        );
        stuck.error = Some("x".repeat(80));
        assert!(status_text(&stuck, now).unwrap().ends_with("xx…"));
        let fine = named("x", None, true, usage(1.0, 1.0, 1.0, None));
        assert_eq!(status_text(&fine, now), None);
        assert_eq!(ago_text(-30.0), "az önce");
        assert_eq!(ago_text(f64::NAN), "az önce");
        assert_eq!(ago_text(3599.0), "59 dk önce");
        assert_eq!(ago_text(86_399.0), "23 sa önce");
        assert_eq!(ago_text(86_400.0), "1 gün önce");
    }

    #[test]
    fn details_skip_what_is_unknown() {
        let mut item = named(
            "x",
            Some("online"),
            true,
            Some(Health {
                load1: Some(0.5),
                load5: Some(0.25),
                load15: Some(1.0),
                swap_percent: Some(12.4),
                swap_total_bytes: Some(2e9),
                network_errors: Some(3.0),
                ..Health::default()
            }),
        );
        item.rtt_ms = Some(41.6);
        assert_eq!(
            details(&item),
            [
                "Takas %12",
                "Yük 0,5 / 0,25 / 1",
                "Gecikme 42 ms",
                "Ağ hatası 3"
            ]
        );
        // Windows (no load5/15), no swap, no errors, unknown latency.
        let windows = named(
            "w",
            None,
            true,
            Some(Health {
                load1: Some(1.234),
                swap_percent: Some(0.0),
                swap_total_bytes: Some(0.0),
                network_errors: Some(0.0),
                ..Health::default()
            }),
        );
        assert_eq!(details(&windows), ["Yük 1,23"]);
        // Nothing known: nothing shown, never a false 0.
        assert!(details(&named("n", None, true, Some(Health::default()))).is_empty());
        let mut away = named("o", None, false, None);
        away.rtt_ms = Some(30.0);
        assert!(details(&away).is_empty());
        let mut stuck = named("u", Some("unresponsive"), true, None);
        stuck.rtt_ms = Some(900.0);
        assert_eq!(details(&stuck), ["Gecikme 900 ms"]);
    }

    #[test]
    fn search_text_holds_name_hostname_and_addresses() {
        let item = named(
            "Web Sunucu",
            None,
            true,
            Some(Health {
                hostname: Some("WEB-01.local".into()),
                addresses: vec!["192.168.1.20".into(), "FE80::1".into()],
                ..Health::default()
            }),
        );
        let card = card_for(&item, 0.0);
        assert_eq!(
            card.search_text,
            "web sunucu\nweb-01.local\n192.168.1.20\nfe80::1"
        );
        assert_eq!(card.address.as_deref(), Some("192.168.1.20"));
        assert_eq!(
            card_for(&named("x", None, false, None), 0.0).search_text,
            "x"
        );
    }

    #[test]
    fn parses_kind_via_and_os_version_tolerantly() {
        let response: FleetResponse = serde_json::from_value(json!({
            "items": [
                {"id":"a","name":"venture","kind":"agent","canEndProcesses":true,"online":true,
                 "health":{"cpuPercent":10,"osVersion":"Linux 24.04 Ubuntu"}},
                {"id":"s","name":"db","kind":"ssh","via":"Orhan's MacBook","platform":"linux",
                 "agentVersion":null,"rttMs":null,"lastSeenAt":null,"update":null,
                 "canEndProcesses":false,"online":true,"status":"online",
                 "health":{"cpuPercent":5,"osVersion":"Ubuntu 24.04 LTS",
                           "networkReceivedBytes":null,"addresses":[]}},
                {"id":"o","name":"eski","online":true,"health":{"cpuPercent":1}}
            ]
        }))
        .unwrap();
        let [agent, ssh, old] = &response.items[..] else {
            panic!("three items")
        };
        assert!(!agent.is_ssh() && agent.can_end_processes);
        assert_eq!(
            agent.health.as_ref().unwrap().os_version.as_deref(),
            Some("Linux 24.04 Ubuntu")
        );
        assert!(ssh.is_ssh() && !ssh.can_end_processes);
        assert_eq!(ssh.via.as_deref(), Some("Orhan's MacBook"));
        // Older gateway: an agent device that cannot end processes safely.
        assert!(!old.is_ssh() && !old.can_end_processes && old.kind.is_none());
        assert_eq!(old.health.as_ref().unwrap().os_version, None);
        // The window gets the new fields in camelCase.
        let card = serde_json::to_value(card_for(ssh, 0.0)).unwrap();
        assert_eq!(card["kind"], "ssh");
        assert_eq!(card["canEndProcesses"], false);
        assert_eq!(card["ssh"], true);
        assert_eq!(card["viaText"], "Orhan's MacBook üzerinden");
        assert_eq!(card["health"]["osVersion"], "Ubuntu 24.04 LTS");
    }

    #[test]
    fn ssh_card_offers_terminal_only_when_online_and_not_read_only() {
        let item = |status: &str, can_power: bool, kind: &str| -> FleetItem {
            serde_json::from_value(json!({
                "id": "ssh-0123456789abcdef01234567", "name": "db", "kind": kind,
                "online": status != "offline", "status": status, "canPower": can_power,
                "health": {"cpuPercent": 5}
            }))
            .unwrap()
        };
        assert!(card_for(&item("online", true, "ssh"), 0.0).ssh_terminal);
        // A read-only share (canPower false), an offline computer, an agent device.
        assert!(!card_for(&item("online", false, "ssh"), 0.0).ssh_terminal);
        assert!(!card_for(&item("offline", true, "ssh"), 0.0).ssh_terminal);
        assert!(!card_for(&item("unresponsive", true, "ssh"), 0.0).ssh_terminal);
        assert!(!card_for(&item("online", true, "agent"), 0.0).ssh_terminal);
        let card = serde_json::to_value(card_for(&item("online", true, "ssh"), 0.0)).unwrap();
        assert_eq!(card["sshTerminal"], true);
    }

    #[test]
    fn os_version_in_details_and_search() {
        let mut item = named(
            "Web",
            Some("online"),
            true,
            Some(Health {
                os_version: Some(" Windows 11 Pro ".into()),
                load1: Some(0.5),
                ..Health::default()
            }),
        );
        item.rtt_ms = Some(12.0);
        let card = card_for(&item, 0.0);
        assert_eq!(card.details, ["Windows 11 Pro", "Yük 0,5", "Gecikme 12 ms"]);
        assert_eq!(card.search_text, "web\nwindows 11 pro");
        assert!(!card.ssh && card.via_text.is_none());
        // Empty: left out.
        item.health.as_mut().unwrap().os_version = Some("  ".into());
        assert_eq!(card_for(&item, 0.0).details, ["Yük 0,5", "Gecikme 12 ms"]);
    }

    #[test]
    fn ssh_cards() {
        let mut ssh = named(
            "db",
            Some("online"),
            true,
            Some(Health {
                cpu_percent: Some(95.0),
                os_version: Some("Ubuntu 24.04 LTS".into()),
                ..Health::default()
            }),
        );
        ssh.kind = Some("ssh".into());
        ssh.via = Some("Orhan's MacBook".into());
        ssh.rtt_ms = Some(30.0); // never shown for SSH
        let card = card_for(&ssh, 0.0);
        assert!(card.ssh && card.problem && card.importance == 1);
        assert_eq!(card.via_text.as_deref(), Some("Orhan's MacBook üzerinden"));
        assert_eq!(card.details, ["Ubuntu 24.04 LTS"]);
        assert!(card.search_text.contains("ubuntu 24.04 lts"));

        let mut off = named("db2", Some("offline"), false, None);
        off.kind = Some("ssh".into());
        off.error = Some("connector_offline".into());
        off.last_seen_at = Some("2026-12-10T10:00:00Z".into());
        let card = card_for(&off, 0.0);
        assert_eq!(card.status_text.as_deref(), Some("Bilgisayar çevrimdışı"));
        assert_eq!(card.importance, 4);

        let mut stuck = named("db3", Some("unresponsive"), true, None);
        stuck.kind = Some("ssh".into());
        stuck.error = Some("ssh_failed".into());
        assert_eq!(
            card_for(&stuck, 0.0).status_text.as_deref(),
            Some("Yanıt vermiyor · ssh_failed")
        );

        // No network speed kept for SSH, even with counters.
        let health = |rx: f64| Health {
            network_received_bytes: Some(rx),
            network_transmitted_bytes: Some(rx),
            ..Health::default()
        };
        let mut monitor = Monitor::default();
        let mut poll = |rx: f64, at: f64| {
            let mut s = named("s", Some("online"), true, Some(health(rx)));
            s.kind = Some("ssh".into());
            let response = FleetResponse {
                observed_at: None,
                items: vec![s],
            };
            monitor.ingest(&response, at);
            let card = monitor.view.cards[0].clone();
            (card.rx_rate, card.tx_rate)
        };
        assert_eq!(poll(0.0, 100.0), (None, None));
        assert_eq!(poll(5000.0, 105.0), (None, None));
    }
}
