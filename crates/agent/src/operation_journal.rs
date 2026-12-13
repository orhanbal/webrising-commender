//! B03: the agent's operation journal (docs/OPERATION_STATE_MACHINE.md).
//!
//! Before an approved operation runs, its operation id, approval nonce and
//! kind are appended here and flushed to disk (fsync); then `accepted` is sent
//! to the gateway, then `running`, then the result, and the final state is
//! appended with a bounded result. The gateway can ask for an operation's state
//! after a lost connection or a restart (`operation_status`):
//!
//! * a known operation answers with its recorded state (and result);
//! * an operation never seen gets a permanent tombstone first, so a late copy
//!   of it is refused, and the answer `never_seen` proves it never ran;
//! * entries left in accepted/running by a previous agent process become
//!   `interrupted` (it may have partly run; a retry needs a new approval).
//!
//! Each line is `<checksum> <json>`; the checksum is the first 16 bytes of the
//! line's SHA-256 in hex. A line that does not check out makes the journal
//! corrupt, and a corrupt journal refuses every new high-risk action (fail
//! closed) until the file is looked at; low-risk tools keep working. Only an
//! incomplete last line (no newline: the write was cut short by a crash, and
//! nothing ran after it because execution waits for the flush) is dropped.
//!
//! The file stays bounded: entries older than seven days (by the UUIDv7 time
//! of their operation id) are compacted away at start, and the journal keeps
//! a horizon below which an operation id is neither run nor reported as
//! never seen (`expired`), so compaction cannot turn an old operation into a
//! false "never ran".

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Entries are kept this long (by their operation id's time).
pub const RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// A recorded result larger than this is replaced by its size.
pub const MAX_RESULT_BYTES: usize = 64 * 1024;
/// Upper bound of entries after a compaction (the oldest go first).
const MAX_ENTRIES: usize = 20_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Accepted,
    Running,
    Succeeded,
    Failed,
    Interrupted,
    Tombstone,
}

impl State {
    fn is_final(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Failed | Self::Interrupted | Self::Tombstone
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Record {
    op: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    state: State,
    at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "t")]
enum Line {
    #[serde(rename = "h")]
    Header { horizon: u64 },
    #[serde(rename = "e")]
    Entry(Record),
}

#[derive(Clone, Debug)]
struct Entry {
    ts: u64,
    state: State,
    nonce: Option<String>,
    kind: Option<String>,
    result: Option<Value>,
    error: Option<String>,
}

/// What `operation_status` answers.
#[derive(Clone, Debug, PartialEq)]
pub struct Status {
    /// never_seen | accepted | running | succeeded | failed | interrupted | expired
    pub state: &'static str,
    pub result: Option<Value>,
    pub error: Option<String>,
}

/// The outcome of `begin`.
#[derive(Debug, PartialEq)]
pub enum Begin {
    /// Recorded as accepted: the operation may run now.
    Started,
    /// The operation id (or its approval nonce) is already in the journal:
    /// it must not run again; this is what was recorded.
    Known(Status),
}

struct Journal {
    path: PathBuf,
    file: Option<File>,
    entries: HashMap<String, Entry>,
    nonces: HashMap<String, String>,
    horizon: u64,
    corrupt: Option<String>,
}

static JOURNALS: OnceLock<Mutex<HashMap<PathBuf, Journal>>> = OnceLock::new();

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The millisecond time of a canonical UUIDv7 operation id.
pub fn operation_time(op: &str) -> Result<u64> {
    if op.len() != 36 || op.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(anyhow!("invalid operation id"));
    }
    let id = uuid::Uuid::parse_str(op).map_err(|_| anyhow!("invalid operation id"))?;
    if id.get_version_num() != 7 {
        return Err(anyhow!("operation id is not a UUIDv7"));
    }
    let b = id.as_bytes();
    Ok(b[..6]
        .iter()
        .fold(0_u64, |acc, byte| (acc << 8) | u64::from(*byte)))
}

fn checksum(json: &str) -> String {
    let digest = Sha256::digest(json.as_bytes());
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn encode(line: &Line) -> Result<String> {
    let json = serde_json::to_string(line)?;
    Ok(format!("{} {json}\n", checksum(&json)))
}

fn decode(line: &str) -> Result<Line> {
    let (sum, json) = line
        .split_once(' ')
        .ok_or_else(|| anyhow!("journal line without checksum"))?;
    if sum.len() != 32 || checksum(json) != sum {
        return Err(anyhow!("journal checksum mismatch"));
    }
    serde_json::from_str(json).map_err(|_| anyhow!("journal line is not a record"))
}

/// A result kept in the journal: as is up to 64 KiB, else only its size.
pub fn bound_result(value: Value) -> Value {
    let size = serde_json::to_vec(&value)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if size <= MAX_RESULT_BYTES {
        value
    } else {
        serde_json::json!({ "truncated": true, "bytes": size })
    }
}

fn status_of(entry: &Entry) -> Status {
    let state = match entry.state {
        State::Accepted => "accepted",
        State::Running => "running",
        State::Succeeded => "succeeded",
        State::Failed => "failed",
        State::Interrupted => "interrupted",
        State::Tombstone => "never_seen",
    };
    Status {
        state,
        result: entry.result.clone(),
        error: entry.error.clone(),
    }
}

impl Journal {
    fn open(path: &Path, now: u64) -> Result<Journal> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).context("cannot create the operation journal directory")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
            }
        }
        let mut journal = Journal {
            path: path.to_owned(),
            file: None,
            entries: HashMap::new(),
            nonces: HashMap::new(),
            horizon: 0,
            corrupt: None,
        };
        let mut text = String::new();
        match File::open(path) {
            Ok(mut file) => {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes)
                    .context("cannot read the operation journal")?;
                match String::from_utf8(bytes) {
                    Ok(value) => text = value,
                    Err(_) => {
                        journal.corrupt = Some("operation journal is not valid text".into());
                        return Ok(journal);
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("cannot open the operation journal"),
        }
        // Only complete lines count; an incomplete last one was cut short by a
        // crash before its flush returned, so nothing acted on it.
        let complete = match text.rfind('\n') {
            Some(end) => &text[..=end],
            None => "",
        };
        for raw in complete.lines() {
            match decode(raw) {
                Ok(Line::Header { horizon }) => journal.horizon = journal.horizon.max(horizon),
                Ok(Line::Entry(record)) => {
                    if let Err(error) = journal.apply(record) {
                        journal.corrupt = Some(error.to_string());
                        return Ok(journal);
                    }
                }
                Err(error) => {
                    journal.corrupt = Some(error.to_string());
                    return Ok(journal);
                }
            }
        }
        // A previous agent process stopped while these were accepted or running.
        for entry in journal.entries.values_mut() {
            if !entry.state.is_final() {
                entry.state = State::Interrupted;
                entry.error = Some(
                    "the agent restarted while the operation was running; it may have partly run"
                        .into(),
                );
            }
        }
        journal.compact(now)?;
        Ok(journal)
    }

    fn apply(&mut self, record: Record) -> Result<()> {
        let ts = operation_time(&record.op)?;
        let entry = self.entries.entry(record.op.clone()).or_insert(Entry {
            ts,
            state: record.state,
            nonce: None,
            kind: None,
            result: None,
            error: None,
        });
        entry.state = record.state;
        if record.nonce.is_some() {
            entry.nonce = record.nonce;
        }
        if record.kind.is_some() {
            entry.kind = record.kind;
        }
        if record.result.is_some() {
            entry.result = record.result;
        }
        if record.error.is_some() {
            entry.error = record.error;
        }
        if let Some(nonce) = &entry.nonce {
            self.nonces.insert(nonce.clone(), record.op);
        }
        Ok(())
    }

    /// Drops entries at or below the horizon and rewrites the file.
    fn compact(&mut self, now: u64) -> Result<()> {
        self.horizon = self.horizon.max(now.saturating_sub(RETENTION_MS));
        let horizon = self.horizon;
        self.entries.retain(|_, entry| entry.ts > horizon);
        if self.entries.len() > MAX_ENTRIES {
            let mut times: Vec<u64> = self.entries.values().map(|e| e.ts).collect();
            times.sort_unstable();
            let cut = times[self.entries.len() - MAX_ENTRIES - 1];
            self.horizon = self.horizon.max(cut);
            let horizon = self.horizon;
            self.entries.retain(|_, entry| entry.ts > horizon);
        }
        let entries = &self.entries;
        self.nonces.retain(|_, op| entries.contains_key(op));

        let mut ordered: Vec<(&String, &Entry)> = self.entries.iter().collect();
        ordered.sort_by(|a, b| a.1.ts.cmp(&b.1.ts).then(a.0.cmp(b.0)));
        let temporary = self.path.with_extension("log.tmp");
        {
            let mut out = create_private(&temporary)?;
            out.write_all(
                encode(&Line::Header {
                    horizon: self.horizon,
                })?
                .as_bytes(),
            )?;
            for (op, entry) in ordered {
                let record = Record {
                    op: op.clone(),
                    nonce: entry.nonce.clone(),
                    kind: entry.kind.clone(),
                    state: entry.state,
                    at: now,
                    result: entry.result.clone(),
                    error: entry.error.clone(),
                };
                out.write_all(encode(&Line::Entry(record))?.as_bytes())?;
            }
            out.sync_all()
                .context("cannot write the operation journal")?;
        }
        fs::rename(&temporary, &self.path).context("cannot replace the operation journal")?;
        if let Some(dir) = self.path.parent() {
            if let Ok(dir) = File::open(dir) {
                let _ = dir.sync_all();
            }
        }
        self.file = Some(
            OpenOptions::new()
                .append(true)
                .open(&self.path)
                .context("cannot open the operation journal")?,
        );
        Ok(())
    }

    fn healthy(&self) -> Result<()> {
        match &self.corrupt {
            Some(reason) => Err(anyhow!(
                "operation journal is corrupt ({reason}); high-risk actions are refused until it is repaired"
            )),
            None => Ok(()),
        }
    }

    /// Appends one record and flushes it to disk before returning.
    fn append(&mut self, record: Record) -> Result<()> {
        self.healthy()?;
        let line = encode(&Line::Entry(record.clone()))?;
        let file = self
            .file
            .as_mut()
            .ok_or_else(|| anyhow!("operation journal is not open"))?;
        let written = file
            .write_all(line.as_bytes())
            .and_then(|_| file.sync_data());
        if let Err(error) = written {
            // The file may now hold a partial line: stop accepting work.
            self.corrupt = Some(format!("write failed: {error}"));
            return Err(anyhow!("cannot write the operation journal: {error}"));
        }
        self.apply(record)
    }

    fn begin(&mut self, op: &str, nonce: Option<&str>, kind: &str, now: u64) -> Result<Begin> {
        self.healthy()?;
        let ts = operation_time(op)?;
        if let Some(entry) = self.entries.get(op) {
            return Ok(Begin::Known(status_of(entry)));
        }
        if ts <= self.horizon {
            return Err(anyhow!("operation id is older than the operation journal"));
        }
        if let Some(previous) = nonce.and_then(|n| self.nonces.get(n)) {
            if let Some(entry) = self.entries.get(previous) {
                return Ok(Begin::Known(status_of(entry)));
            }
        }
        self.append(Record {
            op: op.to_owned(),
            nonce: nonce.map(str::to_owned),
            kind: Some(kind.to_owned()),
            state: State::Accepted,
            at: now,
            result: None,
            error: None,
        })?;
        Ok(Begin::Started)
    }

    fn advance(
        &mut self,
        op: &str,
        state: State,
        result: Option<Value>,
        error: Option<String>,
        now: u64,
    ) -> Result<()> {
        let current = self
            .entries
            .get(op)
            .map(|entry| entry.state)
            .ok_or_else(|| anyhow!("operation is not in the journal"))?;
        let allowed = match state {
            State::Running => current == State::Accepted,
            State::Succeeded | State::Failed => {
                matches!(current, State::Accepted | State::Running)
            }
            _ => false,
        };
        if !allowed {
            return Err(anyhow!("operation journal: invalid state change"));
        }
        self.append(Record {
            op: op.to_owned(),
            nonce: None,
            kind: None,
            state,
            at: now,
            result: result.map(bound_result),
            error: error.map(|e| e.chars().take(2_000).collect()),
        })
    }

    fn status(&mut self, op: &str, now: u64) -> Result<Status> {
        self.healthy()?;
        let ts = operation_time(op)?;
        if let Some(entry) = self.entries.get(op) {
            return Ok(status_of(entry));
        }
        if ts <= self.horizon {
            // Older than what the journal keeps: it cannot prove anything.
            return Ok(Status {
                state: "expired",
                result: None,
                error: None,
            });
        }
        // Never seen: the tombstone is on disk before the answer goes out, so
        // a copy that arrives later is refused and "never ran" stays true.
        self.append(Record {
            op: op.to_owned(),
            nonce: None,
            kind: None,
            state: State::Tombstone,
            at: now,
            result: None,
            error: None,
        })?;
        Ok(Status {
            state: "never_seen",
            result: None,
            error: None,
        })
    }
}

fn create_private(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .context("cannot write the operation journal")
}

fn path_for(device_id: &str) -> Result<PathBuf> {
    let safe: String = device_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(64)
        .collect();
    if safe.is_empty() {
        return Err(anyhow!("invalid device id for the operation journal"));
    }
    Ok(crate::approval::journal_dir()?.join(format!("{safe}.operations.log")))
}

fn with_journal<T>(device_id: &str, f: impl FnOnce(&mut Journal) -> Result<T>) -> Result<T> {
    let path = path_for(device_id)?;
    let journals = JOURNALS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut journals = journals
        .lock()
        .map_err(|_| anyhow!("operation journal lock poisoned"))?;
    if !journals.contains_key(&path) {
        let journal = Journal::open(&path, now_ms())?;
        journals.insert(path.clone(), journal);
    }
    let journal = journals
        .get_mut(&path)
        .ok_or_else(|| anyhow!("operation journal unavailable"))?;
    f(journal)
}

/// Opens the journal at agent start (restart → interrupted, compaction).
/// Returns "ok" or "corrupt".
pub fn open_at_start(device_id: &str) -> &'static str {
    health(device_id)
}

/// "ok" or "corrupt" (an unreadable journal counts as corrupt).
pub fn health(device_id: &str) -> &'static str {
    match with_journal(device_id, |journal| Ok(journal.corrupt.is_none())) {
        Ok(true) => "ok",
        _ => "corrupt",
    }
}

/// Fails unless the journal is readable and intact (high-risk actions).
pub fn ensure_healthy(device_id: &str) -> Result<()> {
    with_journal(device_id, |journal| journal.healthy())
}

pub fn begin(device_id: &str, op: &str, nonce: Option<&str>, kind: &str) -> Result<Begin> {
    with_journal(device_id, |journal| {
        journal.begin(op, nonce, kind, now_ms())
    })
}

pub fn running(device_id: &str, op: &str) -> Result<()> {
    with_journal(device_id, |journal| {
        journal.advance(op, State::Running, None, None, now_ms())
    })
}

pub fn finish(device_id: &str, op: &str, outcome: &Result<Value>) -> Result<()> {
    with_journal(device_id, |journal| match outcome {
        Ok(value) => journal.advance(op, State::Succeeded, Some(value.clone()), None, now_ms()),
        Err(error) => journal.advance(op, State::Failed, None, Some(error.to_string()), now_ms()),
    })
}

pub fn status(device_id: &str, op: &str) -> Result<Status> {
    with_journal(device_id, |journal| journal.status(op, now_ms()))
}

/// Corrupt journals kept beside the fresh one after a reset.
pub const KEPT_CORRUPT_COPIES: usize = 3;

/// P6b: a person's approved reset of a corrupt journal. The corrupt file is
/// moved aside as `<name>.corrupt-<unix seconds>` (the newest
/// [`KEPT_CORRUPT_COPIES`] are kept as evidence) and a fresh journal starts
/// whose horizon is now: every operation id from before the reset answers
/// `expired` (nothing can be proven about it, so it is never reported as
/// "never ran" and never runs). The approval nonce journal is not touched.
/// Refused while the journal is intact.
pub fn reset(device_id: &str) -> Result<Value> {
    let path = path_for(device_id)?;
    let journals = JOURNALS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut journals = journals
        .lock()
        .map_err(|_| anyhow!("operation journal lock poisoned"))?;
    let now = now_ms();
    let reason = match journals.get(&path) {
        Some(journal) => journal.corrupt.clone(),
        None => match Journal::open(&path, now) {
            Ok(journal) => {
                let reason = journal.corrupt.clone();
                journals.insert(path.clone(), journal);
                reason
            }
            Err(error) => Some(error.to_string()),
        },
    };
    let Some(reason) = reason else {
        return Err(anyhow!(
            "operation journal is not corrupt; there is nothing to reset"
        ));
    };
    // Close it before moving the file.
    journals.remove(&path);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .ok_or_else(|| anyhow!("invalid operation journal path"))?;
    let mut moved_to: Option<String> = None;
    if path.exists() {
        let secs = now / 1000;
        let mut aside = path.with_file_name(format!("{name}.corrupt-{secs}"));
        let mut n = 1;
        while aside.exists() {
            aside = path.with_file_name(format!("{name}.corrupt-{secs}-{n}"));
            n += 1;
        }
        fs::rename(&path, &aside).context("cannot move the corrupt operation journal aside")?;
        moved_to = aside.file_name().map(|n| n.to_string_lossy().into_owned());
    }
    prune_corrupt_copies(&path, &name);
    let mut fresh = Journal::open(&path, now)?;
    fresh.horizon = now;
    fresh.compact(now)?;
    journals.insert(path, fresh);
    Ok(serde_json::json!({
        "ok": true,
        "operationJournal": "ok",
        "movedTo": moved_to,
        "previousError": reason.chars().take(300).collect::<String>(),
        "horizon": now,
    }))
}

/// Keeps the newest [`KEPT_CORRUPT_COPIES`] `<name>.corrupt-*` files.
fn prune_corrupt_copies(path: &Path, name: &str) {
    let Some(dir) = path.parent() else { return };
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{name}.corrupt-");
    let mut copies: Vec<(u64, u64, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let file = entry.file_name().to_string_lossy().into_owned();
            let rest = file.strip_prefix(&prefix)?.to_owned();
            let mut parts = rest.splitn(2, '-');
            let secs = parts.next()?.parse::<u64>().ok()?;
            let n = parts.next().map_or(Some(0), |v| v.parse::<u64>().ok())?;
            Some((secs, n, entry.path()))
        })
        .collect();
    copies.sort();
    let extra = copies.len().saturating_sub(KEPT_CORRUPT_COPIES);
    for (_, _, old) in copies.into_iter().take(extra) {
        let _ = fs::remove_file(old);
    }
}

/// Tests: drop one device's open journal, as an agent restart would.
#[cfg(test)]
pub fn forget_open_journal(device_id: &str) {
    if let Some(journals) = JOURNALS.get() {
        journals
            .lock()
            .unwrap()
            .remove(&path_for(device_id).unwrap());
    }
}

#[cfg(test)]
pub fn path_for_test(device_id: &str) -> PathBuf {
    path_for(device_id).unwrap()
}

/// A UUIDv7 for `ms` (tests).
#[cfg(test)]
pub fn uuid_v7_at(ms: u64) -> String {
    let mut bytes = *uuid::Uuid::new_v4().as_bytes();
    for (i, byte) in bytes.iter_mut().take(6).enumerate() {
        *byte = (ms >> (8 * (5 - i))) as u8;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).hyphenated().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn device() -> String {
        format!("opj-{}", uuid::Uuid::new_v4().simple())
    }

    fn op() -> String {
        uuid_v7_at(now_ms())
    }

    #[test]
    fn uuid_v7_time_round_trips_and_other_ids_are_refused() {
        let ms = 1_765_000_000_123;
        assert_eq!(operation_time(&uuid_v7_at(ms)).unwrap(), ms);
        assert!(operation_time(&uuid::Uuid::new_v4().to_string()).is_err());
        assert!(operation_time("not-an-id").is_err());
        assert!(operation_time(&uuid_v7_at(ms).to_uppercase()).is_err());
    }

    #[test]
    fn write_then_replay_returns_the_recorded_state_and_result() {
        let device = device();
        let id = op();
        assert_eq!(
            begin(&device, &id, Some("nonce-aaaaaaaaaaaaaaaa"), "process_exec").unwrap(),
            Begin::Started
        );
        running(&device, &id).unwrap();
        finish(&device, &id, &Ok(json!({ "exitCode": 0, "stdout": "hi" }))).unwrap();

        // The same operation id: no second run, the recorded result.
        match begin(&device, &id, Some("nonce-bbbbbbbbbbbbbbbb"), "process_exec").unwrap() {
            Begin::Known(status) => {
                assert_eq!(status.state, "succeeded");
                assert_eq!(status.result.unwrap()["stdout"], "hi");
            }
            other => panic!("{other:?}"),
        }
        // The same nonce under another operation id: refused too.
        match begin(
            &device,
            &op(),
            Some("nonce-aaaaaaaaaaaaaaaa"),
            "process_exec",
        )
        .unwrap()
        {
            Begin::Known(status) => assert_eq!(status.state, "succeeded"),
            other => panic!("{other:?}"),
        }
        // And all of it survives a restart (the file is read back).
        forget_open_journal(&device);
        let status = status(&device, &id).unwrap();
        assert_eq!(status.state, "succeeded");
        assert_eq!(status.result.unwrap()["exitCode"], 0);
    }

    #[test]
    fn never_seen_writes_a_tombstone_that_refuses_a_late_copy() {
        let device = device();
        let id = op();
        assert_eq!(status(&device, &id).unwrap().state, "never_seen");
        forget_open_journal(&device);
        // Permanent: after a restart the late copy is still refused.
        match begin(&device, &id, Some("nonce-cccccccccccccccc"), "fs_delete").unwrap() {
            Begin::Known(status) => assert_eq!(status.state, "never_seen"),
            other => panic!("{other:?}"),
        }
        assert_eq!(status(&device, &id).unwrap().state, "never_seen");
    }

    #[test]
    fn a_restart_turns_accepted_and_running_into_interrupted() {
        let device = device();
        let accepted = op();
        let running_op = op();
        begin(&device, &accepted, None, "process_exec").unwrap();
        begin(&device, &running_op, None, "process_exec").unwrap();
        running(&device, &running_op).unwrap();
        assert_eq!(status(&device, &running_op).unwrap().state, "running");
        forget_open_journal(&device);
        for id in [&accepted, &running_op] {
            let status = status(&device, id).unwrap();
            assert_eq!(status.state, "interrupted");
            assert!(status.error.unwrap().contains("may have partly run"));
        }
        // An interrupted operation cannot be finished or started again.
        assert!(finish(&device, &running_op, &Ok(json!({}))).is_err());
        assert!(matches!(
            begin(&device, &running_op, None, "process_exec").unwrap(),
            Begin::Known(_)
        ));
    }

    #[test]
    fn a_corrupt_journal_refuses_new_work_and_reports_it() {
        let device = device();
        let id = op();
        begin(&device, &id, None, "process_exec").unwrap();
        forget_open_journal(&device);
        let path = path_for_test(&device);
        let mut text = fs::read_to_string(&path).unwrap();
        text = text.replacen("process_exec", "process_exeX", 1);
        fs::write(&path, text).unwrap();
        assert_eq!(health(&device), "corrupt");
        assert!(ensure_healthy(&device).is_err());
        let refused = begin(&device, &op(), None, "process_exec").unwrap_err();
        assert!(refused.to_string().contains("corrupt"), "{refused}");
        assert!(status(&device, &op()).is_err());
        // The evidence stays as it was.
        assert!(fs::read_to_string(&path).unwrap().contains("process_exeX"));
    }

    fn corrupt(device: &str) {
        forget_open_journal(device);
        let path = path_for_test(device);
        let mut text = fs::read_to_string(&path).unwrap();
        text = text.replacen("process_exec", "process_exeX", 1);
        fs::write(&path, text).unwrap();
    }

    #[test]
    fn a_reset_moves_the_corrupt_journal_aside_and_starts_fresh() {
        let device = device();
        // An intact journal is never reset.
        let before = op();
        begin(&device, &before, None, "process_exec").unwrap();
        assert!(reset(&device)
            .unwrap_err()
            .to_string()
            .contains("not corrupt"));
        corrupt(&device);
        assert_eq!(health(&device), "corrupt");
        let out = reset(&device).unwrap();
        assert_eq!(out["operationJournal"], "ok");
        let moved = out["movedTo"].as_str().unwrap().to_owned();
        let path = path_for_test(&device);
        let aside = path.with_file_name(&moved);
        assert!(fs::read_to_string(&aside).unwrap().contains("process_exeX"));
        assert_eq!(health(&device), "ok");
        // What happened before the reset can no longer be proven: expired,
        // never "never_seen", and it never runs.
        assert_eq!(status(&device, &before).unwrap().state, "expired");
        std::thread::sleep(std::time::Duration::from_millis(3));
        let after = op();
        assert_eq!(
            begin(&device, &after, None, "process_exec").unwrap(),
            Begin::Started
        );
        // The fresh journal survives a restart.
        forget_open_journal(&device);
        assert_eq!(health(&device), "ok");
        assert_eq!(status(&device, &after).unwrap().state, "interrupted");
    }

    #[test]
    fn a_reset_keeps_at_most_three_corrupt_copies() {
        let device = device();
        let path = path_for_test(&device);
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        for _ in 0..5 {
            std::thread::sleep(std::time::Duration::from_millis(3));
            begin(&device, &op(), None, "process_exec").unwrap();
            corrupt(&device);
            reset(&device).unwrap();
        }
        let copies = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(&format!("{name}.corrupt-"))
            })
            .count();
        assert_eq!(copies, KEPT_CORRUPT_COPIES);
    }

    #[test]
    fn an_incomplete_last_line_is_dropped_not_treated_as_corruption() {
        let device = device();
        let id = op();
        begin(&device, &id, None, "process_exec").unwrap();
        forget_open_journal(&device);
        let path = path_for_test(&device);
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"0123456789abcdef0123456789abcdef {\"t\":\"e\",\"op\"")
            .unwrap();
        drop(file);
        assert_eq!(health(&device), "ok");
        assert_eq!(status(&device, &id).unwrap().state, "interrupted");
    }

    #[test]
    fn compaction_drops_old_entries_and_keeps_a_horizon() {
        let dir = std::env::temp_dir().join(format!("wc-opj-compact-{}", uuid::Uuid::new_v4()));
        let path = dir.join("device.operations.log");
        let t0 = 1_765_000_000_000_u64;
        let old = uuid_v7_at(t0);
        let recent = uuid_v7_at(t0 + 6 * 24 * 3_600_000);
        {
            let mut journal = Journal::open(&path, t0).unwrap();
            assert_eq!(
                journal.begin(&old, None, "process_exec", t0).unwrap(),
                Begin::Started
            );
            journal
                .advance(&old, State::Succeeded, Some(json!({"ok": true})), None, t0)
                .unwrap();
            let later = t0 + 6 * 24 * 3_600_000;
            assert_eq!(
                journal.begin(&recent, None, "fs_delete", later).unwrap(),
                Begin::Started
            );
            journal
                .advance(&recent, State::Failed, None, Some("no".into()), later)
                .unwrap();
        }
        let eight_days = t0 + 8 * 24 * 3_600_000;
        let mut journal = Journal::open(&path, eight_days).unwrap();
        assert_eq!(journal.entries.len(), 1);
        // The old one is forgotten, never reported as "never seen", never run.
        assert_eq!(journal.status(&old, eight_days).unwrap().state, "expired");
        assert!(journal
            .begin(&old, None, "process_exec", eight_days)
            .is_err());
        assert_eq!(journal.status(&recent, eight_days).unwrap().state, "failed");
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains(&old));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn large_results_are_bounded() {
        let big = json!({ "stdout": "x".repeat(MAX_RESULT_BYTES + 10) });
        let bounded = bound_result(big);
        assert_eq!(bounded["truncated"], true);
        let small = json!({ "stdout": "ok" });
        assert_eq!(bound_result(small.clone()), small);
    }
}
