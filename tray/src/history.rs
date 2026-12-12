//! İzleme → "Geçmiş" (P5e, INF-15): the server's metric history of one device
//! or shared SSH server, GET /api/devices/{id}/metrics?range=… and
//! /api/ssh-targets/{id}/metrics?range=… (the same JSON as the MCP tool
//! metric_history). Read-only. The server picks the resolution from the range
//! (1 min raw up to 6 hours, 5 min for a day, hourly for a week, 6 hours for
//! 30 days, daily beyond) and leaves out buckets without samples. This module
//! turns the answer into charts the window only has to draw (ui/app.js, plain
//! SVG): line pieces that break where two points are more than 1.5 steps
//! apart, the offline stretches (online < 0.5) to shade, the value axis
//! (0–100 for percents), the time axis in local time and the text under the
//! pointer. The logic has unit tests; the Tauri command is at the end.

use crate::containers::{ssh_error, text_of, Target};
use chrono::{DateTime, TimeZone, Utc};
use serde::Serialize;
use serde_json::Value;

/// The range picker: the API's `range`, its label and the step the server answers with.
pub const RANGES: [(&str, &str, u32); 7] = [
    ("1h", "1 sa", 60),
    ("6h", "6 sa", 60),
    ("24h", "24 sa", 300),
    ("7d", "7 gün", 3600),
    ("30d", "30 gün", 21600),
    ("90d", "90 gün", 86400),
    ("1y", "1 yıl", 86400),
];

/// What the window opens with.
pub const DEFAULT_RANGE: &str = "24h";

/// The step of a range (None: not a range the server knows).
pub fn range_step(range: &str) -> Option<u32> {
    RANGES.iter().find(|r| r.0 == range).map(|r| r.2)
}

/// How far back a range reaches, in seconds.
pub fn range_seconds(range: &str) -> Option<i64> {
    Some(match range {
        "1h" => 3600,
        "6h" => 6 * 3600,
        "24h" => 86400,
        "7d" => 7 * 86400,
        "30d" => 30 * 86400,
        "90d" => 90 * 86400,
        "1y" => 365 * 86400,
        _ => return None,
    })
}

/// Longer than a day: the time axis shows dates.
fn shows_days(range: &str) -> bool {
    range_seconds(range).is_some_and(|s| s > 86400)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unit {
    Percent,
    Celsius,
    Load,
}

/// One chart: the JSON key, its title, its unit and the key of its bucket maximum.
pub struct Series {
    pub key: &'static str,
    pub title: &'static str,
    pub unit: Unit,
    pub max_key: Option<&'static str>,
}

/// Every chart, in the order they are stacked.
pub const SERIES: [Series; 9] = [
    Series {
        key: "cpu",
        title: "İşlemci %",
        unit: Unit::Percent,
        max_key: Some("cpuMax"),
    },
    Series {
        key: "mem",
        title: "Bellek %",
        unit: Unit::Percent,
        max_key: Some("memMax"),
    },
    Series {
        key: "disk",
        title: "Disk %",
        unit: Unit::Percent,
        max_key: None,
    },
    Series {
        key: "load1",
        title: "Yük (1 dk)",
        unit: Unit::Load,
        max_key: None,
    },
    Series {
        key: "swap",
        title: "Swap %",
        unit: Unit::Percent,
        max_key: None,
    },
    Series {
        key: "gpuTemp",
        title: "GPU sıcaklığı °C",
        unit: Unit::Celsius,
        max_key: None,
    },
    Series {
        key: "gpuUtil",
        title: "GPU kullanımı %",
        unit: Unit::Percent,
        max_key: None,
    },
    Series {
        key: "gpuMem",
        title: "GPU belleği %",
        unit: Unit::Percent,
        max_key: None,
    },
    Series {
        key: "cpuTemp",
        title: "İşlemci sıcaklığı °C",
        unit: Unit::Celsius,
        max_key: None,
    },
];

/// One bucket (or one raw minute), oldest first.
#[derive(Clone, Debug, PartialEq)]
pub struct Point {
    /// Milliseconds since 1970 (UTC).
    pub at: i64,
    /// The fraction of samples online, 0..1.
    pub online: Option<f64>,
    /// In the order of `SERIES`.
    pub values: [Option<f64>; 9],
    /// In the order of `SERIES` (only CPU and memory have one).
    pub maxima: [Option<f64>; 9],
}

impl Point {
    /// Mostly offline in this bucket (shaded).
    pub fn offline(&self) -> bool {
        self.online.is_some_and(|o| o < 0.5)
    }
}

/// The answer, read.
#[derive(Clone, Debug, PartialEq)]
pub struct History {
    pub range: String,
    pub step_seconds: u32,
    /// Milliseconds since 1970 (UTC); None when the server sent none.
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub points: Vec<Point>,
    /// Indexes into `SERIES`: listed by the server and with at least one value, in the fixed order.
    pub series: Vec<usize>,
}

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|v| v.is_finite())
}

fn millis(value: Option<&Value>) -> Option<i64> {
    value
        .and_then(Value::as_str)
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.timestamp_millis())
}

/// Reads the answer. Odd or missing fields never fail: an unknown range keeps
/// `requested`, a point without a readable time is left out.
pub fn parse(body: &Value, requested: &str) -> History {
    let range = body
        .get("range")
        .and_then(Value::as_str)
        .filter(|r| range_step(r).is_some())
        .unwrap_or(requested)
        .to_owned();
    let step_seconds = number(body.get("stepSeconds"))
        .filter(|s| *s >= 1.0 && *s <= 366.0 * 86400.0)
        .map(|s| s as u32)
        .or_else(|| range_step(&range))
        .unwrap_or(300);
    let mut points: Vec<Point> = body
        .get("points")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|p| {
                    let at = millis(p.get("t"))?;
                    let mut values = [None; 9];
                    let mut maxima = [None; 9];
                    for (i, s) in SERIES.iter().enumerate() {
                        values[i] = number(p.get(s.key));
                        maxima[i] = s.max_key.and_then(|k| number(p.get(k)));
                    }
                    Some(Point {
                        at,
                        online: number(p.get("online")).map(|o| o.clamp(0.0, 1.0)),
                        values,
                        maxima,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    points.sort_by_key(|p| p.at);
    // One point per time (the last one wins).
    let mut unique: Vec<Point> = Vec::with_capacity(points.len());
    for p in points {
        match unique.last_mut() {
            Some(last) if last.at == p.at => *last = p,
            _ => unique.push(p),
        }
    }
    let listed: Option<Vec<&str>> = body
        .get("series")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect());
    let series = (0..SERIES.len())
        .filter(|&i| {
            listed.as_ref().is_none_or(|l| l.contains(&SERIES[i].key))
                && unique.iter().any(|p| p.values[i].is_some())
        })
        .collect();
    History {
        range,
        step_seconds,
        from: millis(body.get("from")),
        to: millis(body.get("to")),
        points: unique,
        series,
    }
}

impl History {
    /// Two points further apart than this (ms) are not joined.
    pub fn gap_ms(&self) -> i64 {
        i64::from(self.step_seconds) * 1500
    }

    fn step_ms(&self) -> i64 {
        i64::from(self.step_seconds) * 1000
    }

    /// The time axis (ms): the server's from/to, else the points, else the range up to `now`.
    pub fn domain(&self, now: i64) -> (i64, i64) {
        if let (Some(from), Some(to)) = (self.from, self.to) {
            if from < to {
                return (from, to);
            }
        }
        if let (Some(first), Some(last)) = (self.points.first(), self.points.last()) {
            if first.at < last.at {
                return (first.at, last.at + self.step_ms());
            }
        }
        let end = self
            .to
            .or_else(|| self.points.last().map(|p| p.at + self.step_ms()))
            .unwrap_or(now);
        (
            end - range_seconds(&self.range).unwrap_or(86400) * 1000,
            end,
        )
    }

    /// The pieces of one line, [ms, value]: a missing value or a gap over 1.5 steps ends a piece.
    /// `max`: the bucket maxima instead of the averages.
    pub fn segments(&self, series: usize, max: bool) -> Vec<Vec<[f64; 2]>> {
        let mut out: Vec<Vec<[f64; 2]>> = Vec::new();
        let mut current: Vec<[f64; 2]> = Vec::new();
        let mut last_at: Option<i64> = None;
        for p in &self.points {
            let value = if max {
                p.maxima[series]
            } else {
                p.values[series]
            };
            let Some(v) = value else {
                if !current.is_empty() {
                    out.push(std::mem::take(&mut current));
                }
                last_at = None;
                continue;
            };
            if last_at.is_some_and(|l| p.at - l > self.gap_ms()) && !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            current.push([p.at as f64, v]);
            last_at = Some(p.at);
        }
        if !current.is_empty() {
            out.push(current);
        }
        out
    }

    /// The offline stretches [from, to] (ms), each bucket one step long, neighbours merged.
    pub fn offline_spans(&self) -> Vec<[i64; 2]> {
        let mut out: Vec<[i64; 2]> = Vec::new();
        for p in self.points.iter().filter(|p| p.offline()) {
            let span = [p.at, p.at + self.step_ms()];
            match out.last_mut() {
                Some(last) if span[0] <= last[1] => last[1] = last[1].max(span[1]),
                _ => out.push(span),
            }
        }
        out
    }

    /// The value axis: 0–100 for percents; temperatures to the next 10 °C around the values; load from 0.
    pub fn value_domain(&self, series: usize) -> (f64, f64) {
        let unit = SERIES[series].unit;
        if unit == Unit::Percent {
            return (0.0, 100.0);
        }
        let values: Vec<f64> = self
            .points
            .iter()
            .flat_map(|p| [p.values[series], p.maxima[series]])
            .flatten()
            .collect();
        let (Some(lo), Some(hi)) = (
            values.iter().copied().reduce(f64::min),
            values.iter().copied().reduce(f64::max),
        ) else {
            return if unit == Unit::Load {
                (0.0, 1.0)
            } else {
                (0.0, 100.0)
            };
        };
        match unit {
            Unit::Load => (0.0, ((hi * 1.15 * 2.0).ceil() / 2.0).max(1.0)),
            _ => {
                let bottom = (((lo - 5.0) / 10.0).floor() * 10.0).max(0.0);
                let mut top = ((hi + 5.0) / 10.0).ceil() * 10.0;
                if top <= bottom {
                    top = bottom + 10.0;
                }
                (bottom, top)
            }
        }
    }
}

// ---- texts ----

fn local<Tz: TimeZone>(ms: i64, zone: &Tz, format: &str) -> String
where
    Tz::Offset: std::fmt::Display,
{
    Utc.timestamp_millis_opt(ms)
        .single()
        .map(|t| t.with_timezone(zone).format(format).to_string())
        .unwrap_or_default()
}

/// The time axis in local time: "14:05" up to a day, "12.12" beyond.
pub fn axis_text<Tz: TimeZone>(ms: i64, range: &str, zone: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    local(ms, zone, if shows_days(range) { "%d.%m" } else { "%H:%M" })
}

/// The time under the pointer: "12.12 14:05", or "12.12.2026" for daily buckets.
pub fn point_time_text<Tz: TimeZone>(ms: i64, step_seconds: u32, zone: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    local(
        ms,
        zone,
        if step_seconds >= 86400 {
            "%d.%m.%Y"
        } else {
            "%d.%m %H:%M"
        },
    )
}

/// "%42", "72 °C", "1,25"; "–" when missing.
pub fn value_text(unit: Unit, value: Option<f64>) -> String {
    let Some(v) = value.filter(|v| v.is_finite()) else {
        return "–".into();
    };
    match unit {
        Unit::Percent => format!("%{}", v.round() as i64),
        Unit::Celsius => format!("{} °C", v.round() as i64),
        Unit::Load => crate::fleet::tr_number(v),
    }
}

/// The value axis labels: "%50", "70 °C", "1,5".
fn axis_value_text(unit: Unit, value: f64) -> String {
    match unit {
        Unit::Load => {
            let text = format!("{value:.1}");
            text.trim_end_matches('0')
                .trim_end_matches('.')
                .replace('.', ",")
        }
        _ => value_text(unit, Some(value)),
    }
}

/// The line under the pointer: "12.12 14:05 · %42 (en çok %71) · çevrimdışı".
pub fn point_text<Tz: TimeZone>(p: &Point, series: usize, step_seconds: u32, zone: &Tz) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let unit = SERIES[series].unit;
    let mut value = value_text(unit, p.values[series]);
    if let (Some(_), Some(m)) = (p.values[series], p.maxima[series]) {
        value.push_str(&format!(" (en çok {})", value_text(unit, Some(m))));
    }
    let mut parts = vec![point_time_text(p.at, step_seconds, zone), value];
    if p.offline() {
        parts.push("çevrimdışı".into());
    }
    parts.join(" · ")
}

// ---- the view ----

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tick {
    pub at: i64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AxisLabel {
    pub value: f64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverPoint {
    pub at: i64,
    /// The value, for the dot (None: no value in this bucket).
    pub value: Option<f64>,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chart {
    pub key: &'static str,
    pub title: &'static str,
    pub percent: bool,
    /// The value axis.
    pub lo: f64,
    pub hi: f64,
    /// [ms, value] pieces of the average line; a piece of one point is a dot.
    pub lines: Vec<Vec<[f64; 2]>>,
    /// The faint maximum line of CPU and memory.
    pub max_lines: Vec<Vec<[f64; 2]>>,
    /// Bottom, middle and top.
    pub axis: Vec<AxisLabel>,
    /// Every point, oldest first, with its text.
    pub hover: Vec<HoverPoint>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    /// "Geçmiş — web-1".
    pub title: String,
    pub range: String,
    pub step_seconds: u32,
    /// The time axis (ms).
    pub from: i64,
    pub to: i64,
    pub charts: Vec<Chart>,
    /// The offline stretches [from, to] (ms) to shade.
    pub offline: Vec<[i64; 2]>,
    pub ticks: Vec<Tick>,
    /// How far from a point (ms) the pointer still shows it.
    pub tolerance_ms: i64,
    /// "Bu aralıkta ölçüm yok."
    pub empty: bool,
}

/// "Geçmiş — web-1".
pub fn title(name: &str) -> String {
    format!("Geçmiş — {name}")
}

/// The window's view of one answer; `now` (ms) only matters when the answer has no times at all.
pub fn build_view<Tz: TimeZone>(
    body: &Value,
    requested: &str,
    name: &str,
    zone: &Tz,
    now: i64,
) -> HistoryView
where
    Tz::Offset: std::fmt::Display,
{
    let h = parse(body, requested);
    let (from, to) = h.domain(now);
    let ticks = (0..=4)
        .map(|i| {
            let at = from + (to - from) * i / 4;
            Tick {
                at,
                text: axis_text(at, &h.range, zone),
            }
        })
        .collect();
    let charts = h
        .series
        .iter()
        .map(|&i| {
            let s = &SERIES[i];
            let (lo, hi) = h.value_domain(i);
            Chart {
                key: s.key,
                title: s.title,
                percent: s.unit == Unit::Percent,
                lo,
                hi,
                lines: h.segments(i, false),
                max_lines: if s.max_key.is_some() {
                    h.segments(i, true)
                } else {
                    Vec::new()
                },
                axis: [lo, (lo + hi) / 2.0, hi]
                    .into_iter()
                    .map(|value| AxisLabel {
                        value,
                        text: axis_value_text(s.unit, value),
                    })
                    .collect(),
                hover: h
                    .points
                    .iter()
                    .map(|p| HoverPoint {
                        at: p.at,
                        value: p.values[i],
                        text: point_text(p, i, h.step_seconds, zone),
                    })
                    .collect(),
            }
        })
        .collect::<Vec<_>>();
    HistoryView {
        title: title(name),
        range: h.range.clone(),
        step_seconds: h.step_seconds,
        from,
        to,
        empty: charts.is_empty(),
        charts,
        offline: h.offline_spans(),
        ticks,
        tolerance_ms: i64::from(h.step_seconds) * 1250,
    }
}

pub const NOT_SUPPORTED: &str = "Bu sunucu ölçüm geçmişini henüz desteklemiyor.";

/// A refused request in words.
pub fn error_text(target: &Target, status: u16, body: &Value) -> String {
    let code = body.get("error").and_then(Value::as_str).unwrap_or("");
    match (status, code) {
        (400, "invalid_range") => return "Bu aralık desteklenmiyor.".into(),
        (400, _) => return crate::containers::BAD_REQUEST.into(),
        (404, "") | (404, "not_found") => return NOT_SUPPORTED.into(),
        _ => {}
    }
    if target.is_ssh() {
        if let Some(t) = ssh_error(status, body) {
            return t;
        }
    }
    match status {
        404 => "Cihaz bulunamadı.".into(),
        _ => text_of(body, &["message"]).unwrap_or_else(|| {
            crate::api::ApiError::Http {
                status,
                code: code.to_owned(),
            }
            .message()
        }),
    }
}

// ---- command ----

/// "Geçmiş" of a device or (`kind` "ssh") a shared SSH server named `name`, over `range`.
#[tauri::command]
pub async fn metric_history(
    app: tauri::AppHandle,
    id: String,
    kind: Option<String>,
    name: Option<String>,
    range: Option<String>,
) -> Result<HistoryView, String> {
    let target = Target::parse(kind.as_deref(), &id)
        .ok_or_else(|| crate::containers::not_found(kind.as_deref()))?;
    let range = range
        .filter(|r| range_step(r).is_some())
        .unwrap_or_else(|| DEFAULT_RANGE.to_owned());
    let device = target.name(&app, name.as_deref());
    let (api, token) = crate::session(&app)?;
    let path = target.path(&format!("/metrics?range={range}"));
    let body = match api.raw(&token, reqwest::Method::GET, &path, None).await {
        Ok((200, body)) if body.is_object() => body,
        Ok((200, _)) => return Err("Sunucudan beklenmeyen yanıt.".into()),
        Ok((status, body)) => return Err(error_text(&target, status, &body)),
        Err(e) => return Err(e.message()),
    };
    Ok(build_view(
        &body,
        &range,
        &device,
        &chrono::Local,
        Utc::now().timestamp_millis(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::perms::Kind;
    use chrono::FixedOffset;
    use serde_json::json;

    fn ms(text: &str) -> i64 {
        DateTime::parse_from_rfc3339(text)
            .unwrap()
            .timestamp_millis()
    }

    fn idx(key: &str) -> usize {
        SERIES.iter().position(|s| s.key == key).unwrap()
    }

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

    /// 24h at 5 minutes: 10:00, 10:05, 10:10, then nothing until 10:30 (a gap), 10:35 offline.
    fn day() -> Value {
        json!({
            "target": {"kind": "device", "id": "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", "name": "web-1"},
            "range": "24h", "stepSeconds": 300,
            "from": "2026-12-11T10:40:00.000Z", "to": "2026-12-12T10:40:00.000Z",
            "points": [
                {"t": "2026-12-12T10:05:00.000Z", "online": 1, "cpu": 20.5, "cpuMax": 40, "mem": 50, "memMax": 55, "disk": 70, "load1": 0.5, "swap": 0, "gpuTemp": null, "cpuTemp": 61.2},
                {"t": "2026-12-12T10:00:00.000Z", "online": 1, "cpu": 10, "cpuMax": 30, "mem": 49, "memMax": 50, "disk": 70, "load1": 0.25, "swap": 0, "gpuTemp": null, "cpuTemp": 60},
                {"t": "2026-12-12T10:10:00.000Z", "online": 0.8, "cpu": null, "cpuMax": null, "mem": 51, "memMax": 52, "disk": 70.1, "load1": 1.5, "swap": 2, "cpuTemp": 62},
                {"t": "2026-12-12T10:30:00.000Z", "online": 1, "cpu": 30, "cpuMax": 35, "mem": 52, "memMax": 53, "disk": 70.2, "load1": 0.75, "swap": 1, "cpuTemp": 63},
                {"t": "2026-12-12T10:35:00.000Z", "online": 0, "cpu": null, "mem": null},
                {"t": "not a date", "cpu": 99},
                {"cpu": 99}
            ],
            "series": ["cpu", "mem", "disk", "load1", "swap", "cpuTemp", "gpuTemp", "somethingNew"]
        })
    }

    #[test]
    fn ranges() {
        let keys: Vec<&str> = RANGES.iter().map(|r| r.0).collect();
        assert_eq!(keys, ["1h", "6h", "24h", "7d", "30d", "90d", "1y"]);
        let steps: Vec<u32> = RANGES.iter().map(|r| r.2).collect();
        assert_eq!(steps, [60, 60, 300, 3600, 21600, 86400, 86400]);
        assert_eq!(range_step("24h"), Some(300));
        assert_eq!(range_step("2h"), None);
        assert_eq!(range_seconds("7d"), Some(7 * 86400));
        assert_eq!(RANGES[6].1, "1 yıl");
        assert!(!shows_days("24h"));
        assert!(shows_days("7d"));
        assert_eq!(range_step(DEFAULT_RANGE), Some(300));
        assert_eq!(
            device().path("/metrics?range=7d"),
            "/api/devices/6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f/metrics?range=7d"
        );
        assert_eq!(
            ssh().path("/metrics?range=1y"),
            "/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=1y"
        );
    }

    #[test]
    fn parses_points_oldest_first_and_the_series() {
        let h = parse(&day(), "1h");
        assert_eq!(h.range, "24h");
        assert_eq!(h.step_seconds, 300);
        assert_eq!(h.from, Some(ms("2026-12-11T10:40:00Z")));
        assert_eq!(h.points.len(), 5);
        assert!(h.points.windows(2).all(|w| w[0].at < w[1].at));
        let first = &h.points[0];
        assert_eq!(first.values[idx("cpu")], Some(10.0));
        assert_eq!(first.maxima[idx("cpu")], Some(30.0));
        assert_eq!(first.maxima[idx("mem")], Some(50.0));
        assert_eq!(first.maxima[idx("disk")], None);
        assert_eq!(first.values[idx("gpuTemp")], None);
        assert!(!h.points[2].offline());
        assert!(h.points[4].offline());
        // gpuTemp is listed without a value, somethingNew is unknown; the order is the app's.
        let keys: Vec<&str> = h.series.iter().map(|&i| SERIES[i].key).collect();
        assert_eq!(keys, ["cpu", "mem", "disk", "load1", "swap", "cpuTemp"]);
    }

    #[test]
    fn odd_answers() {
        // No series list: every series with a value; no step: the range's.
        let h = parse(
            &json!({"range": "1h", "points": [{"t": "2026-12-12T10:00:00Z", "gpuUtil": 40, "gpuMem": 12.5, "gpuTemp": 71}]}),
            "24h",
        );
        let keys: Vec<&str> = h.series.iter().map(|&i| SERIES[i].key).collect();
        assert_eq!(keys, ["gpuTemp", "gpuUtil", "gpuMem"]);
        assert_eq!(h.step_seconds, 60);
        // An unknown range keeps the one asked for; strings and booleans are not numbers.
        let h = parse(
            &json!({"range": "bogus", "stepSeconds": "300", "series": "cpu",
                    "points": [{"t": "2026-12-12T10:00:00Z", "online": 7, "cpu": "12", "mem": true, "disk": 5}]}),
            "7d",
        );
        assert_eq!(h.range, "7d");
        assert_eq!(h.step_seconds, 3600);
        assert_eq!(h.points[0].values[idx("cpu")], None);
        assert_eq!(h.points[0].values[idx("mem")], None);
        assert_eq!(h.points[0].online, Some(1.0));
        assert_eq!(h.series, vec![idx("disk")]);
        // Same time twice: one point.
        let h = parse(
            &json!({"points": [{"t": "2026-12-12T10:00:00Z", "cpu": 1}, {"t": "2026-12-12T10:00:00.000Z", "cpu": 2}]}),
            "1h",
        );
        assert_eq!(h.points.len(), 1);
        assert_eq!(h.points[0].values[0], Some(2.0));
        // Nothing at all.
        assert!(parse(&json!({}), "24h").points.is_empty());
        assert!(parse(&json!([1, 2]), "24h").series.is_empty());
    }

    #[test]
    fn gaps_over_one_and_a_half_steps_break_the_line() {
        let h = parse(&day(), "24h");
        assert_eq!(h.gap_ms(), 450_000);
        let mem = h.segments(idx("mem"), false);
        assert_eq!(mem.iter().map(Vec::len).collect::<Vec<_>>(), [3, 1]);
        assert_eq!(mem[1][0], [ms("2026-12-12T10:30:00Z") as f64, 52.0]);
        let cpu = h.segments(idx("cpu"), false);
        assert_eq!(cpu.iter().map(Vec::len).collect::<Vec<_>>(), [2, 1]);
        let cpu_max: Vec<Vec<f64>> = h
            .segments(idx("cpu"), true)
            .iter()
            .map(|s| s.iter().map(|p| p[1]).collect())
            .collect();
        assert_eq!(cpu_max, vec![vec![30.0, 40.0], vec![35.0]]);
        assert!(h.segments(idx("disk"), true).is_empty());
        // Exactly 1.5 steps still joins; a second more does not.
        let h = parse(
            &json!({"stepSeconds": 60, "points": [
                {"t": "2026-12-12T10:00:00Z", "cpu": 1}, {"t": "2026-12-12T10:01:30Z", "cpu": 2},
                {"t": "2026-12-12T10:03:01Z", "cpu": 3}]}),
            "1h",
        );
        assert_eq!(
            h.segments(0, false)
                .iter()
                .map(Vec::len)
                .collect::<Vec<_>>(),
            [2, 1]
        );
    }

    #[test]
    fn offline_spans_merge_neighbours() {
        let h = parse(
            &json!({"stepSeconds": 300, "points": [
                {"t": "2026-12-12T10:00:00Z", "online": 0.2, "cpu": 1}, {"t": "2026-12-12T10:05:00Z", "online": 0},
                {"t": "2026-12-12T10:10:00Z", "online": 1, "cpu": 3}, {"t": "2026-12-12T11:00:00Z", "online": 0.49},
                {"t": "2026-12-12T11:05:00Z", "online": 0.5, "cpu": 4}, {"t": "2026-12-12T11:10:00Z"}]}),
            "24h",
        );
        assert_eq!(
            h.offline_spans(),
            vec![
                [ms("2026-12-12T10:00:00Z"), ms("2026-12-12T10:10:00Z")],
                [ms("2026-12-12T11:00:00Z"), ms("2026-12-12T11:05:00Z")]
            ]
        );
        assert!(!h.points[5].offline());
    }

    #[test]
    fn value_and_time_domains() {
        let h = parse(&day(), "24h");
        assert_eq!(h.value_domain(idx("cpu")), (0.0, 100.0));
        assert_eq!(h.value_domain(idx("load1")), (0.0, 2.0));
        assert_eq!(h.value_domain(idx("cpuTemp")), (50.0, 70.0));
        assert_eq!(h.value_domain(idx("gpuTemp")), (0.0, 100.0));
        let low = parse(
            &json!({"points": [{"t": "2026-12-12T10:00:00Z", "load1": 0.1}]}),
            "1h",
        );
        assert_eq!(low.value_domain(idx("load1")), (0.0, 1.0));
        assert_eq!(
            h.domain(0),
            (ms("2026-12-11T10:40:00Z"), ms("2026-12-12T10:40:00Z"))
        );
        let p = parse(
            &json!({"stepSeconds": 60, "points": [{"t": "2026-12-12T10:00:00Z", "cpu": 1}, {"t": "2026-12-12T10:10:00Z", "cpu": 2}]}),
            "1h",
        );
        assert_eq!(
            p.domain(0),
            (ms("2026-12-12T10:00:00Z"), ms("2026-12-12T10:11:00Z"))
        );
        let now = ms("2026-12-12T12:00:00Z");
        assert_eq!(
            parse(&json!({"range": "6h"}), "24h").domain(now),
            (ms("2026-12-12T06:00:00Z"), now)
        );
    }

    #[test]
    fn texts_in_local_time() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let istanbul = FixedOffset::east_opt(3 * 3600).unwrap();
        let t = ms("2026-12-12T09:05:00Z");
        assert_eq!(axis_text(t, "24h", &utc), "09:05");
        assert_eq!(axis_text(t, "24h", &istanbul), "12:05");
        assert_eq!(axis_text(t, "1h", &utc), "09:05");
        assert_eq!(axis_text(t, "7d", &utc), "12.12");
        assert_eq!(
            axis_text(ms("2026-12-12T22:00:00Z"), "30d", &istanbul),
            "13.12"
        );
        assert_eq!(point_time_text(t, 300, &utc), "12.12 09:05");
        assert_eq!(point_time_text(t, 86400, &utc), "12.12.2026");
        assert_eq!(value_text(Unit::Percent, Some(41.6)), "%42");
        assert_eq!(value_text(Unit::Percent, None), "–");
        assert_eq!(value_text(Unit::Percent, Some(f64::NAN)), "–");
        assert_eq!(value_text(Unit::Celsius, Some(71.6)), "72 °C");
        assert_eq!(value_text(Unit::Load, Some(1.25)), "1,25");
        assert_eq!(axis_value_text(Unit::Load, 1.5), "1,5");
        assert_eq!(axis_value_text(Unit::Load, 2.0), "2");
        assert_eq!(axis_value_text(Unit::Celsius, 70.0), "70 °C");
        let p = Point {
            at: t,
            online: Some(0.2),
            values: [Some(20.0), None, None, None, None, None, None, None, None],
            maxima: [Some(71.0), None, None, None, None, None, None, None, None],
        };
        assert_eq!(
            point_text(&p, 0, 300, &utc),
            "12.12 09:05 · %20 (en çok %71) · çevrimdışı"
        );
        assert_eq!(
            point_text(&p, idx("disk"), 300, &utc),
            "12.12 09:05 · – · çevrimdışı"
        );
        assert_eq!(title("web-1"), "Geçmiş — web-1");
    }

    #[test]
    fn the_view() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let v = build_view(&day(), "24h", "web-1", &utc, 0);
        assert_eq!(v.title, "Geçmiş — web-1");
        assert_eq!(v.range, "24h");
        assert!(!v.empty);
        assert_eq!(v.from, ms("2026-12-11T10:40:00Z"));
        assert_eq!(v.to, ms("2026-12-12T10:40:00Z"));
        assert_eq!(v.ticks.len(), 5);
        assert_eq!(v.ticks[0].text, "10:40");
        assert_eq!(v.ticks[4].at, v.to);
        assert_eq!(v.tolerance_ms, 375_000);
        let keys: Vec<&str> = v.charts.iter().map(|c| c.key).collect();
        assert_eq!(keys, ["cpu", "mem", "disk", "load1", "swap", "cpuTemp"]);
        let cpu = &v.charts[0];
        assert_eq!(cpu.title, "İşlemci %");
        assert!(cpu.percent);
        assert_eq!((cpu.lo, cpu.hi), (0.0, 100.0));
        assert_eq!(cpu.lines.len(), 2);
        assert_eq!(cpu.max_lines.len(), 2);
        let axis: Vec<&str> = cpu.axis.iter().map(|a| a.text.as_str()).collect();
        assert_eq!(axis, ["%0", "%50", "%100"]);
        assert_eq!(cpu.hover.len(), 5);
        assert_eq!(cpu.hover[0].text, "12.12 10:00 · %10 (en çok %30)");
        assert_eq!(cpu.hover[4].value, None);
        assert_eq!(cpu.hover[4].text, "12.12 10:35 · – · çevrimdışı");
        let disk = &v.charts[2];
        assert!(disk.max_lines.is_empty());
        let load = &v.charts[3];
        assert!(!load.percent);
        let axis: Vec<&str> = load.axis.iter().map(|a| a.text.as_str()).collect();
        assert_eq!(axis, ["0", "1", "2"]);
        assert_eq!(
            v.offline,
            vec![[ms("2026-12-12T10:35:00Z"), ms("2026-12-12T10:40:00Z")]]
        );
        // The view goes to the window as camelCase JSON.
        let json = serde_json::to_value(&v).unwrap();
        assert!(json.get("stepSeconds").is_some());
        assert!(json.get("toleranceMs").is_some());
        assert!(json["charts"][0].get("maxLines").is_some());
        // Nothing to draw.
        let e = build_view(
            &json!({"range": "7d", "points": []}),
            "7d",
            "x",
            &utc,
            ms("2026-12-12T12:00:00Z"),
        );
        assert!(e.empty);
        assert_eq!(e.ticks[0].text, "05.12");
    }

    #[test]
    fn errors() {
        let body = |code: &str| json!({ "error": code });
        assert_eq!(
            error_text(&device(), 400, &body("invalid_range")),
            "Bu aralık desteklenmiyor."
        );
        assert_eq!(
            error_text(&device(), 404, &body("not_found")),
            NOT_SUPPORTED
        );
        assert_eq!(error_text(&ssh(), 404, &json!("<html>")), NOT_SUPPORTED);
        assert_eq!(
            error_text(&device(), 404, &body("device_not_found")),
            "Cihaz bulunamadı."
        );
        assert_eq!(
            error_text(&ssh(), 404, &body("target_not_found")),
            crate::containers::SSH_NOT_FOUND
        );
        assert_eq!(
            error_text(&device(), 403, &body("forbidden")),
            "Bu işlem için yönetici ya da sahip rolü gerekiyor."
        );
    }
}
