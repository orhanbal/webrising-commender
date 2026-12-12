//! A systemd service's journal, read-only: `journalctl -u <unit> -o json`
//! over the [`Shell`], newest first, in the same shape as the agent's
//! `log_query` (crates/agent/src/log_ops.rs) so the apps and AI clients read
//! one format on agent devices and SSH servers alike:
//!
//! `{ observedAt, source: "journal", order: "newest_first", scanned, matched,
//! returned, truncated, entries: [{time, level, unit, message}],
//! repeated: [{count, sample}], limitations }`.
//!
//! The journal is read as root when there is one (root or sudo without a
//! password), else as the login user, who sees a system service's entries
//! only in the `systemd-journal` or `adm` group; `limitations` says so.
//! Secrets are masked by the caller (wc-app-core's redaction, then the
//! gateway again): this crate has no secret patterns.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::timers::valid_unit;
use crate::{first, quote, run, sections, Shell};

pub const JOURNAL_DEFAULT_MINUTES: u64 = 60;
pub const JOURNAL_MAX_MINUTES: u64 = 7 * 24 * 60;
pub const JOURNAL_DEFAULT_LIMIT: usize = 100;
pub const JOURNAL_MAX_LIMIT: usize = 1000;
/// Newest entries read at most (the rest of the window is not searched).
pub const JOURNAL_SCAN_ENTRIES: usize = 5000;
/// Bytes of `journalctl` output read at most (the oldest are cut).
const JOURNAL_MAX_BYTES: usize = 3 * 1024 * 1024;
const MAX_MESSAGE_CHARS: usize = 2000;
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
/// Fields asked for when `journalctl` knows `--output-fields` (systemd 236+);
/// json always adds the cursor and the timestamps.
const FIELDS: &str = "MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_COMM";

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Level {
    Error = 0,
    Warning = 1,
    Info = 2,
    Debug = 3,
}

impl Level {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        Ok(
            match raw
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .unwrap_or("info")
            {
                "error" => Self::Error,
                "warning" => Self::Warning,
                "info" => Self::Info,
                "debug" => Self::Debug,
                other => {
                    return Err(format!(
                        "Geçersiz düzey: {} (error, warning, info ya da debug).",
                        other.chars().take(20).collect::<String>()
                    ))
                }
            },
        )
    }
    fn name(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warning => "warning",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
    /// syslog priority 0-7 -> level (error <= 3, warning 4, info 5-6, debug 7).
    fn from_priority(p: u8) -> Self {
        match p {
            0..=3 => Self::Error,
            4 => Self::Warning,
            5 | 6 => Self::Info,
            _ => Self::Debug,
        }
    }
    /// The highest syslog priority this level shows.
    fn max_priority(self) -> u8 {
        match self {
            Self::Error => 3,
            Self::Warning => 4,
            Self::Info => 6,
            Self::Debug => 7,
        }
    }
}

struct Entry {
    time: Option<String>,
    level: Level,
    unit: Option<String>,
    message: String,
}

fn truncate_chars(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", &text[..cut]),
        None => text.to_owned(),
    }
}

/// RFC 3339 UTC time of Unix seconds.
pub(crate) fn rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// A message's shape for grouping repeats: numbers, hex ids (0x…, 8+ hex
/// characters) and quoted values become `#` (as log_ops does with a regex).
fn shape(message: &str) -> String {
    let chars: Vec<char> = message.chars().collect();
    let word = |c: char| c.is_alphanumeric() || c == '_';
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' || c == '\'' {
            if let Some(end) = chars[i + 1..].iter().position(|d| *d == c) {
                out.push('#');
                i += end + 2;
                continue;
            }
            out.push(c);
            i += 1;
            continue;
        }
        if !word(c) {
            out.push(c);
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && word(chars[i]) {
            i += 1;
        }
        let w: String = chars[start..i].iter().collect();
        let hex = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_hexdigit());
        if (w.len() > 2 && (w.starts_with("0x") || w.starts_with("0X")) && hex(&w[2..]))
            || (w.len() >= 8 && hex(&w))
        {
            out.push('#');
            continue;
        }
        let mut digits = false;
        for d in w.chars() {
            if d.is_ascii_digit() {
                if !digits {
                    out.push('#');
                }
                digits = true;
            } else {
                out.push(d);
                digits = false;
            }
        }
    }
    truncate_chars(&out, 200)
}

/// One `journalctl -o json` line -> entry.
fn journal_entry(line: &str) -> Option<Entry> {
    let value: Value = serde_json::from_str(line).ok()?;
    let message = match value.get("MESSAGE")? {
        Value::String(text) => text.clone(),
        // Binary messages come as byte arrays.
        Value::Array(bytes) => {
            let raw: Vec<u8> = bytes
                .iter()
                .filter_map(|b| b.as_u64().map(|b| b as u8))
                .collect();
            String::from_utf8_lossy(&raw).into_owned()
        }
        _ => return None,
    };
    let priority = value
        .get("PRIORITY")
        .and_then(Value::as_str)
        .and_then(|p| p.parse::<u8>().ok())
        .unwrap_or(6);
    let time = value
        .get("__REALTIME_TIMESTAMP")
        .and_then(Value::as_str)
        .and_then(|us| us.parse::<u64>().ok())
        .map(|us| rfc3339(us / 1_000_000));
    let unit = ["_SYSTEMD_UNIT", "SYSLOG_IDENTIFIER", "_COMM"]
        .iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str).map(str::to_owned));
    Some(Entry {
        time,
        level: Level::from_priority(priority),
        unit,
        message,
    })
}

/// The log_query result of matched entries (newest first).
fn finish(
    entries: Vec<Entry>,
    scanned: usize,
    scan_truncated: bool,
    limit: usize,
    mut limitations: Vec<String>,
) -> Value {
    let matched = entries.len();
    let mut groups: HashMap<String, (usize, usize, String)> = HashMap::new();
    for (i, entry) in entries.iter().enumerate() {
        let slot = groups
            .entry(shape(&entry.message))
            .or_insert((0, i, entry.message.clone()));
        slot.0 += 1;
    }
    let mut groups: Vec<_> = groups.into_values().filter(|g| g.0 > 1).collect();
    // Most repeated first; ties by the newest sample.
    groups.sort_by_key(|g| (std::cmp::Reverse(g.0), g.1));
    groups.truncate(10);

    let mut items = Vec::new();
    let mut bytes = 0;
    let mut budget_hit = false;
    for entry in entries.into_iter().take(limit) {
        let item = json!({
            "time": entry.time,
            "level": entry.level.name(),
            "unit": entry.unit,
            "message": truncate_chars(&entry.message, MAX_MESSAGE_CHARS),
        });
        bytes += item.to_string().len();
        if bytes > MAX_OUTPUT_BYTES {
            budget_hit = true;
            break;
        }
        items.push(item);
    }
    if scan_truncated {
        limitations.push("scan stopped at its bound; older entries were not searched".into());
    }
    if budget_hit {
        limitations.push(format!("output stopped at {} KiB", MAX_OUTPUT_BYTES / 1024));
    }
    let observed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    json!({
        "observedAt": rfc3339(observed),
        "source": "journal",
        "order": "newest_first",
        "scanned": scanned,
        "matched": matched,
        "returned": items.len(),
        "truncated": matched > items.len() || scan_truncated,
        "entries": items,
        "repeated": groups
            .into_iter()
            .map(|(count, _, sample)| json!({ "count": count, "sample": truncate_chars(&sample, 300) }))
            .collect::<Vec<_>>(),
        "limitations": limitations,
    })
}

/// A line `journalctl` prints when the user may not read every journal.
fn denied(line: &str) -> bool {
    line.contains("insufficient permissions")
        || line.contains("not seeing messages from other users")
        || line.contains("Users in groups")
        || line.starts_with("Hint:")
        || line.contains("Permission denied")
}

/// A service whose journal may be read: a unit name as systemd lists it
/// (`\x2d` escapes and `:` allowed), ending in `.service`, never a template
/// or an option.
pub fn is_journal_unit(unit: &str) -> bool {
    valid_unit(unit, ".service")
}

/// The script: root (or sudo) when there is one, else the login user.
fn journal_script(unit: &str, since: u64, max_priority: u8) -> String {
    format!(
        "command -v journalctl >/dev/null 2>&1 || {{ echo @@nojournal; exit 0; }}
echo @@priv; echo \"$R\"
F=; journalctl --help 2>/dev/null | grep -q -- --output-fields && F=--output-fields={FIELDS}
echo @@log
{{ if [ \"$R\" ]; then r timeout 60 journalctl -u {} --since=-{since}min --priority=0..{max_priority} -n {JOURNAL_SCAN_ENTRIES} -r -o json $F --no-pager 2>&1; else timeout 60 journalctl -u {} --since=-{since}min --priority=0..{max_priority} -n {JOURNAL_SCAN_ENTRIES} -r -o json $F --no-pager 2>&1; fi; }} | head -c {JOURNAL_MAX_BYTES}
",
        quote(unit),
        quote(unit)
    )
}

/// The last entries of one service's journal, newest first, as `log_query`
/// returns them. `since_minutes` 1-10080 (default 60), `limit` 1-1000
/// (default 100), `level` error, warning, info (default) or debug.
pub async fn service_journal<S: Shell>(
    sh: &S,
    unit: &str,
    since_minutes: Option<u64>,
    limit: Option<usize>,
    level: Option<&str>,
) -> Result<Value, String> {
    let unit = unit.trim();
    if !is_journal_unit(unit) {
        return Err(format!(
            "Geçersiz servis adı: {} (harf, rakam, @ . _ : - \\ ve sonunda .service).",
            unit.chars().take(80).collect::<String>()
        ));
    }
    let level = Level::parse(level)?;
    let since = since_minutes
        .unwrap_or(JOURNAL_DEFAULT_MINUTES)
        .clamp(1, JOURNAL_MAX_MINUTES);
    let limit = limit
        .unwrap_or(JOURNAL_DEFAULT_LIMIT)
        .clamp(1, JOURNAL_MAX_LIMIT);
    let s = sections(&run(sh, &journal_script(unit, since, level.max_priority()), 90).await?);
    if s.contains_key("nojournal") {
        return Err("Sunucuda journalctl yok.".into());
    }
    let mut limitations = vec![format!("time window: last {since} minutes")];
    if first(&s, "priv").is_empty() {
        limitations
            .push("read as the SSH user (no root or passwordless sudo on the server)".into());
    }
    let lines = s.get("log").cloned().unwrap_or_default();
    let read_bytes: usize = lines.iter().map(|l| l.len() + 1).sum();
    let mut scanned = 0;
    let mut entries = Vec::new();
    let mut was_denied = false;
    let mut errors = Vec::new();
    for line in &lines {
        let line = line.trim();
        if line.is_empty() || line == "-- No entries --" {
            continue;
        }
        if !line.starts_with('{') {
            if denied(line) {
                was_denied = true;
            } else {
                errors.push(line.to_owned());
            }
            continue;
        }
        scanned += 1;
        let Some(entry) = journal_entry(line) else {
            continue;
        };
        if entry.level > level {
            continue;
        }
        entries.push(entry);
    }
    if scanned == 0 && !was_denied {
        if let Some(error) = errors.first() {
            return Err(format!(
                "journalctl başarısız oldu: {}",
                truncate_chars(error, 300)
            ));
        }
    }
    if was_denied {
        limitations.push("this user cannot read the whole journal; root, sudo or the systemd-journal / adm group is needed to see every entry of a system service".into());
    }
    let scan_truncated = scanned >= JOURNAL_SCAN_ENTRIES || read_bytes + 1024 >= JOURNAL_MAX_BYTES;
    Ok(finish(entries, scanned, scan_truncated, limit, limitations))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct Canned {
        answers: Mutex<Vec<String>>,
        scripts: Mutex<Vec<String>>,
    }

    impl Canned {
        fn new(answers: &[&str]) -> Self {
            Canned {
                answers: Mutex::new(answers.iter().rev().map(|s| s.to_string()).collect()),
                scripts: Mutex::new(Vec::new()),
            }
        }
        fn scripts(&self) -> Vec<String> {
            self.scripts.lock().unwrap().clone()
        }
    }

    impl Shell for Canned {
        async fn run_script(&self, script: &str, _secs: u64) -> Result<String, String> {
            self.scripts.lock().unwrap().push(script.to_owned());
            Ok(self.answers.lock().unwrap().pop().unwrap_or_default())
        }
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        let mut f = std::pin::pin!(f);
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        loop {
            if let std::task::Poll::Ready(v) = f.as_mut().poll(&mut cx) {
                return v;
            }
        }
    }

    // `journalctl -u nginx.service -r -o json --output-fields=…` (systemd 255).
    const JOURNAL: &str = r#"{"__CURSOR":"s=1;i=5","__REALTIME_TIMESTAMP":"1793916005000000","__MONOTONIC_TIMESTAMP":"5","_BOOT_ID":"b","PRIORITY":"3","_SYSTEMD_UNIT":"nginx.service","MESSAGE":"connect() failed (111: Connection refused) while connecting to upstream 10.0.0.7:8080"}
{"__CURSOR":"s=1;i=4","__REALTIME_TIMESTAMP":"1793916004000000","PRIORITY":"6","_SYSTEMD_UNIT":"nginx.service","MESSAGE":"reload with DB_PASSWORD=hunter2xyz"}
{"__CURSOR":"s=1;i=3","__REALTIME_TIMESTAMP":"1793916003000000","PRIORITY":"3","_SYSTEMD_UNIT":"nginx.service","MESSAGE":"connect() failed (111: Connection refused) while connecting to upstream 10.0.0.9:8081"}
{"__CURSOR":"s=1;i=2","__REALTIME_TIMESTAMP":"1793916002000000","PRIORITY":"4","SYSLOG_IDENTIFIER":"nginx","MESSAGE":"low disk"}
{"__CURSOR":"s=1;i=1","__REALTIME_TIMESTAMP":"1793916001000000","PRIORITY":"7","_COMM":"nginx","MESSAGE":[104,105]}
"#;

    fn answer(priv_: &str, log: &str) -> String {
        format!("@@priv\n{priv_}\n@@log\n{log}")
    }

    #[test]
    fn the_journal_is_read_newest_first_in_the_log_query_shape() {
        let sh = Canned::new(&[&answer("sudo", JOURNAL)]);
        let out = block_on(service_journal(&sh, "nginx.service", None, None, None)).unwrap();
        assert_eq!(out["source"], "journal");
        assert_eq!(out["order"], "newest_first");
        assert_eq!(out["scanned"], 5);
        // info (default) leaves out the debug entry.
        assert_eq!(out["matched"], 4);
        assert_eq!(out["returned"], 4);
        assert_eq!(out["truncated"], false);
        let first = &out["entries"][0];
        assert_eq!(first["time"], "2026-11-05T22:00:05Z");
        assert_eq!(first["level"], "error");
        assert_eq!(first["unit"], "nginx.service");
        assert!(first["message"]
            .as_str()
            .unwrap()
            .starts_with("connect() failed"));
        assert_eq!(out["entries"][3]["unit"], "nginx");
        assert_eq!(out["entries"][3]["level"], "warning");
        assert_eq!(out["repeated"][0]["count"], 2);
        assert!(out["repeated"][0]["sample"]
            .as_str()
            .unwrap()
            .contains("10.0.0.7"));
        assert_eq!(out["limitations"], json!(["time window: last 60 minutes"]));
        assert!(out["observedAt"].as_str().unwrap().ends_with('Z'));
        let keys: Vec<&str> = out
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        for key in [
            "observedAt",
            "source",
            "order",
            "scanned",
            "matched",
            "returned",
            "truncated",
            "entries",
            "repeated",
            "limitations",
        ] {
            assert!(keys.contains(&key), "{key}");
        }
        let script = &sh.scripts()[0];
        assert!(script.contains(
            "r timeout 60 journalctl -u 'nginx.service' --since=-60min --priority=0..6 -n 5000 -r -o json $F --no-pager"
        ), "{script}");
        assert!(script
            .contains("--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER,_COMM"));
        assert!(script.contains("head -c 3145728"));
    }

    #[test]
    fn level_window_and_limit_are_applied() {
        let sh = Canned::new(&[&answer("root", JOURNAL)]);
        let out = block_on(service_journal(
            &sh,
            "nginx.service",
            Some(30),
            Some(1),
            Some("error"),
        ))
        .unwrap();
        assert_eq!(out["matched"], 2);
        assert_eq!(out["returned"], 1);
        assert_eq!(out["truncated"], true);
        assert_eq!(out["limitations"][0], "time window: last 30 minutes");
        assert!(sh.scripts()[0].contains("--since=-30min --priority=0..3 -n 5000"));

        let sh = Canned::new(&[&answer("root", JOURNAL)]);
        let out = block_on(service_journal(
            &sh,
            "nginx.service",
            Some(99999),
            Some(0),
            Some("debug"),
        ))
        .unwrap();
        assert_eq!(out["matched"], 5);
        assert_eq!(out["returned"], 1, "limit is at least 1");
        assert_eq!(out["entries"][0]["level"], "error");
        assert!(sh.scripts()[0].contains("--since=-10080min --priority=0..7"));
        // Binary messages are decoded.
        let sh = Canned::new(&[&answer("root", JOURNAL)]);
        let out = block_on(service_journal(
            &sh,
            "nginx.service",
            None,
            None,
            Some("debug"),
        ))
        .unwrap();
        assert_eq!(out["entries"][4]["message"], "hi");
        assert_eq!(out["entries"][4]["level"], "debug");
    }

    #[test]
    fn without_root_the_user_reads_what_it_may_and_says_so() {
        let sh = Canned::new(&[&answer(
            "",
            "Hint: You are currently not seeing messages from other users and the system.\n      Users in groups 'adm', 'systemd-journal' can see all messages.\n-- No entries --\n",
        )]);
        let out = block_on(service_journal(&sh, "nginx.service", None, None, None)).unwrap();
        assert_eq!(out["matched"], 0);
        assert_eq!(out["entries"], json!([]));
        let limitations: Vec<&str> = out["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l.as_str().unwrap())
            .collect();
        assert!(
            limitations.iter().any(|l| l.contains("SSH user")),
            "{limitations:?}"
        );
        assert!(
            limitations.iter().any(|l| l.contains("systemd-journal")),
            "{limitations:?}"
        );
        let script = &sh.scripts()[0];
        assert!(script.contains("else timeout 60 journalctl -u 'nginx.service'"));
    }

    #[test]
    fn names_levels_and_failures_are_checked() {
        let sh = Canned::new(&[]);
        for bad in [
            "",
            "nginx",
            "nginx.timer",
            "getty@.service",
            "-x.service",
            "a b.service",
            "a;reboot.service",
            "$(id).service",
        ] {
            let e = block_on(service_journal(&sh, bad, None, None, None)).unwrap_err();
            assert!(e.contains("Geçersiz servis adı"), "{bad}: {e}");
        }
        assert!(block_on(service_journal(
            &sh,
            "nginx.service",
            None,
            None,
            Some("loud")
        ))
        .unwrap_err()
        .contains("Geçersiz düzey"));
        assert!(sh.scripts().is_empty(), "nothing ran");
        // systemd's escapes are listed by service_list and readable here.
        let sh = Canned::new(&[&answer("root", "")]);
        let out = block_on(service_journal(
            &sh,
            "systemd-fsck@dev-disk-by\\x2duuid-1.service",
            None,
            None,
            None,
        ))
        .unwrap();
        assert_eq!(out["matched"], 0);
        assert!(sh.scripts()[0].contains("-u 'systemd-fsck@dev-disk-by\\x2duuid-1.service'"));

        let sh = Canned::new(&["@@nojournal\n"]);
        assert_eq!(
            block_on(service_journal(&sh, "nginx.service", None, None, None)).unwrap_err(),
            "Sunucuda journalctl yok."
        );
        let sh = Canned::new(&[&answer("root", "Failed to parse timestamp: -60min\n")]);
        assert!(
            block_on(service_journal(&sh, "nginx.service", None, None, None))
                .unwrap_err()
                .contains("Failed to parse timestamp")
        );
    }

    #[test]
    fn long_messages_and_large_scans_are_bounded() {
        let long = "x".repeat(3000);
        let line = format!(
            "{{\"__REALTIME_TIMESTAMP\":\"1793916000000000\",\"PRIORITY\":\"6\",\"MESSAGE\":\"{long}\"}}\n"
        );
        let sh = Canned::new(&[&answer("root", &line.repeat(200))]);
        let out = block_on(service_journal(&sh, "app.service", None, Some(1000), None)).unwrap();
        assert_eq!(out["matched"], 200);
        let message = out["entries"][0]["message"].as_str().unwrap();
        assert_eq!(message.chars().count(), MAX_MESSAGE_CHARS + 1);
        assert!(message.ends_with('…'));
        // 256 KiB of entries at most.
        assert!((out["returned"].as_u64().unwrap() as usize) < 200);
        assert!(out["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l.as_str().unwrap().starts_with("output stopped at 256 KiB")));
        assert_eq!(out["truncated"], true);
        assert_eq!(out["repeated"][0]["count"], 200);
        assert_eq!(
            out["repeated"][0]["sample"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            301
        );
    }

    #[test]
    fn repeated_messages_group_by_shape() {
        assert_eq!(
            shape("user 42 from 10.0.0.7 port 51234"),
            shape("user 7 from 10.0.0.9 port 2")
        );
        assert_eq!(
            shape("id 0x1f and deadbeef01 'a' \"b c\""),
            "id # and # # #"
        );
        assert_ne!(shape("disk full"), shape("disk ok"));
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(1793916000), "2026-11-05T22:00:00Z");
    }

    /// The script runs on a real shell (Linux CI) and its output parses,
    /// with or without journalctl and systemd.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_script_runs_on_a_real_shell() {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!(
                "{}{}",
                crate::PRELUDE,
                journal_script("nginx.service", 5, 6)
            ))
            .output()
            .unwrap();
        let s = sections(&String::from_utf8_lossy(&out.stdout));
        assert!(
            s.contains_key("nojournal") || s.contains_key("log"),
            "{s:?}"
        );
    }
}
