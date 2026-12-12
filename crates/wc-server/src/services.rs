//! systemd services: list every system service (loaded or not, disabled
//! ones included) with its state, and start, stop, restart, enable or
//! disable one.
//!
//! `list-units --all` lists loaded services only and `list-unit-files`
//! lists the installed ones, so both are read and every service is then
//! read with `systemctl show`, as the timers are ([`crate::timers`]).
//! Reading needs no root. A change needs root (or sudo without a password),
//! names only a service systemd lists, never touches the services that keep
//! the server reachable or WECOMMANDER's own ([`crate::is_protected_service`])
//! and returns the exact command it ran.
//!
//! A service's journal is read with [`crate::service_journal`] on SSH
//! servers (the same shape as the agent's `log_query`, which agent devices
//! use: source `journal`, `unit`).

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;

use crate::timers::{get, parse_timestamp, show_blocks, valid_unit};
use crate::{first, is_protected_service, quote, run, sections, Shell, NEEDS_ROOT};

/// Services listed at most (the rest is left out and `truncated` is set).
pub const MAX_SERVICES: usize = 1000;
pub const SERVICE_ACTIONS: [&str; 5] = ["start", "stop", "restart", "enable", "disable"];

const SHOW_PROPS: &str = "Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,MemoryCurrent,ActiveEnterTimestamp,StateChangeTimestamp,NRestarts";
/// Units per `systemctl show` command.
const SHOW_BATCH: usize = 200;

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    /// `name.service`.
    pub unit: String,
    pub description: String,
    /// `loaded`, `not-found`, `masked`…
    pub load_state: String,
    /// `active`, `inactive`, `failed`, `activating`…
    pub active_state: String,
    /// `running`, `exited`, `dead`, `failed`…
    pub sub_state: String,
    /// `enabled`, `disabled`, `static`, `masked`, `indirect`, `generated`…
    pub unit_file_state: String,
    pub main_pid: Option<u32>,
    pub memory_bytes: Option<u64>,
    /// Unix seconds: since it became active (running services), else since
    /// its last state change.
    pub since: Option<u64>,
    pub restarts: Option<u32>,
    /// Never started, stopped or changed from here.
    pub protected: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServiceSummary {
    pub total: usize,
    pub running: usize,
    pub failed: usize,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServiceList {
    /// "root", "sudo" or "" (only reading is possible).
    pub privilege: String,
    pub items: Vec<Service>,
    pub summary: ServiceSummary,
    /// More than [`MAX_SERVICES`] services: the rest is not listed.
    pub truncated: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceActionResult {
    pub ok: bool,
    pub unit: String,
    pub action: String,
    /// The exact command that ran (as root).
    pub command: String,
    /// The service's state after the action.
    pub active_state: String,
    pub sub_state: String,
    pub unit_file_state: String,
    /// The last lines the command printed.
    pub output: String,
}

/// A service a change may name: `[A-Za-z0-9@._-]`, ends with `.service`,
/// never a template (`x@.service`) or an option (`-x`); the same characters
/// as [`crate::valid_owner`].
pub fn is_valid_service_unit(unit: &str) -> bool {
    valid_unit(unit, ".service")
        && unit
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "@._-".contains(c))
}

/// One shell word for a unit name ([`valid_unit`] allows `\x2d` escapes).
fn word(unit: &str) -> String {
    if unit
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "@._:-".contains(c))
    {
        unit.to_owned()
    } else {
        quote(unit)
    }
}

// ---- reading ----------------------------------------------------------------

const DISCOVER: &str = "echo @@priv; echo \"$R\"
echo @@systemctl; command -v systemctl >/dev/null 2>&1 && echo yes
echo @@units; systemctl list-units --type=service --all --plain --no-legend --no-pager 2>&1; rc=$?
echo @@unitsrc; echo $rc
echo @@files; systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null
";

/// The first word of each line that is a service unit (`list-units` and
/// `list-unit-files` both start with it); the second word for files.
fn parse_listed(lines: &[String]) -> Vec<(String, String)> {
    lines
        .iter()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            let unit = f.next()?.trim_start_matches('●');
            let unit = if unit.is_empty() { f.next()? } else { unit };
            valid_unit(unit, ".service")
                .then(|| (unit.to_owned(), f.next().unwrap_or("").to_owned()))
        })
        .collect()
}

/// `MemoryCurrent`: bytes; `[not set]` and u64::MAX (no accounting) are `None`.
fn memory(value: &str) -> Option<u64> {
    value.trim().parse::<u64>().ok().filter(|m| *m != u64::MAX)
}

/// A service from its `systemctl show` block.
pub fn service_from_show(block: &[(String, String)]) -> Service {
    let active_state = get(block, "ActiveState").to_owned();
    let entered = parse_timestamp(get(block, "ActiveEnterTimestamp"));
    let changed = parse_timestamp(get(block, "StateChangeTimestamp"));
    let unit = get(block, "Id").to_owned();
    Service {
        protected: is_protected_service(&unit),
        description: get(block, "Description").to_owned(),
        load_state: get(block, "LoadState").to_owned(),
        sub_state: get(block, "SubState").to_owned(),
        unit_file_state: get(block, "UnitFileState").to_owned(),
        main_pid: get(block, "MainPID").parse().ok().filter(|p| *p > 0),
        memory_bytes: memory(get(block, "MemoryCurrent")),
        since: if active_state == "active" {
            entered.or(changed)
        } else {
            changed
        },
        restarts: get(block, "NRestarts").parse().ok(),
        active_state,
        unit,
    }
}

fn summary(items: &[Service]) -> ServiceSummary {
    ServiceSummary {
        total: items.len(),
        running: items.iter().filter(|s| s.sub_state == "running").count(),
        failed: items.iter().filter(|s| s.active_state == "failed").count(),
    }
}

/// Why systemd could not be read (`System has not been booted with systemd
/// as init system (PID 1). Can't operate.` in a container).
fn no_systemd(s: &HashMap<String, Vec<String>>) -> String {
    let why = s
        .get("units")
        .into_iter()
        .flatten()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_owned();
    format!("Bu sistemde systemd servisleri okunamadı: {why}")
        .trim()
        .trim_end_matches(':')
        .to_owned()
}

/// `show` commands for `units`, in batches; an `echo` after each so the
/// last block of one batch is not joined to the first of the next.
fn show_script(units: &[String], section: &str) -> String {
    let mut script = format!("echo @@{section}\n");
    for batch in units.chunks(SHOW_BATCH) {
        let list: Vec<String> = batch.iter().map(|u| quote(u)).collect();
        script.push_str(&format!(
            "TZ=UTC systemctl show {} -p {SHOW_PROPS} --no-pager 2>/dev/null; echo\n",
            list.join(" ")
        ));
    }
    script
}

/// Every system service (at most [`MAX_SERVICES`]), sorted by name, read in
/// two runs: discovery, then `systemctl show`.
pub async fn service_list<S: Shell>(sh: &S) -> Result<ServiceList, String> {
    let s = sections(&run(sh, DISCOVER, 60).await?);
    if first(&s, "systemctl") != "yes" {
        return Err(
            "Bu sistemde systemctl yok: systemd servisleri yalnız Linux'ta systemd ile okunur."
                .into(),
        );
    }
    let empty = Vec::new();
    let loaded = parse_listed(s.get("units").unwrap_or(&empty));
    if first(&s, "unitsrc") != "0" && loaded.is_empty() {
        return Err(no_systemd(&s));
    }
    let files = parse_listed(s.get("files").unwrap_or(&empty));
    let file_states: HashMap<&str, &str> = files
        .iter()
        .map(|(u, st)| (u.as_str(), st.as_str()))
        .collect();
    // Loaded services first, then installed ones, until the cap.
    let loaded_set: BTreeSet<String> = loaded.iter().map(|(u, _)| u.clone()).collect();
    let mut chosen: BTreeSet<String> = loaded_set.iter().take(MAX_SERVICES).cloned().collect();
    let mut truncated = loaded_set.len() > MAX_SERVICES;
    for (unit, _) in &files {
        if chosen.contains(unit) {
            continue;
        }
        if chosen.len() >= MAX_SERVICES {
            truncated = true;
            break;
        }
        chosen.insert(unit.clone());
    }
    let mut out = ServiceList {
        privilege: first(&s, "priv").to_owned(),
        truncated,
        ..Default::default()
    };
    if chosen.is_empty() {
        return Ok(out);
    }
    let units: Vec<String> = chosen.into_iter().collect();
    let shown = sections(&run(sh, &show_script(&units, "show"), 120).await?);
    let mut seen = BTreeSet::new();
    for block in show_blocks(shown.get("show").unwrap_or(&empty)) {
        let mut service = service_from_show(&block);
        // An alias shows its target's Id: listed once.
        if !valid_unit(&service.unit, ".service") || !seen.insert(service.unit.clone()) {
            continue;
        }
        if service.unit_file_state.is_empty() {
            service.unit_file_state = file_states
                .get(service.unit.as_str())
                .copied()
                .unwrap_or("")
                .to_owned();
        }
        out.items.push(service);
    }
    out.items.sort_by(|a, b| a.unit.cmp(&b.unit));
    out.summary = summary(&out.items);
    Ok(out)
}

// ---- changes ----------------------------------------------------------------

/// The command for one action on a service.
pub fn service_command(unit: &str, action: &str) -> Result<String, String> {
    if !SERVICE_ACTIONS.contains(&action) {
        return Err(format!(
            "Geçersiz işlem: {action} (start, stop, restart, enable ya da disable)."
        ));
    }
    Ok(format!("systemctl {action} {}", word(unit)))
}

fn protected_message(unit: &str) -> String {
    format!("{unit} korunan bir servis: sunucuya erişimi (SSH, Docker, containerd, D-Bus, journald, logind) ya da WECOMMANDER'ın kendisini ayakta tutar; buradan başlatılamaz, durdurulamaz, yeniden başlatılamaz ve açılış ayarı değiştirilemez.")
}

/// Starts, stops, restarts, enables or disables one service systemd lists.
pub async fn service_action<S: Shell>(
    sh: &S,
    unit: &str,
    action: &str,
) -> Result<ServiceActionResult, String> {
    let unit = unit.trim();
    if !SERVICE_ACTIONS.contains(&action) {
        return Err(service_command(unit, action).unwrap_err());
    }
    if !is_valid_service_unit(unit) {
        return Err(format!(
            "Geçersiz servis adı: {} (harf, rakam, @ . _ - ve sonunda .service).",
            unit.chars().take(80).collect::<String>()
        ));
    }
    if is_protected_service(unit) {
        return Err(protected_message(unit));
    }
    let command = service_command(unit, action)?;
    let check = format!(
        "echo @@priv; echo \"$R\"
echo @@units; systemctl list-units --type=service --all --plain --no-legend --no-pager 2>/dev/null
echo @@files; systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null
echo @@show; systemctl show {} -p Id,LoadState --no-pager 2>/dev/null
",
        word(unit)
    );
    let s = sections(&run(sh, &check, 60).await?);
    let empty = Vec::new();
    let listed = parse_listed(s.get("units").unwrap_or(&empty))
        .iter()
        .chain(parse_listed(s.get("files").unwrap_or(&empty)).iter())
        .any(|(u, _)| u == unit);
    let blocks = show_blocks(s.get("show").unwrap_or(&empty));
    let block = blocks.first().map(|b| b.as_slice()).unwrap_or(&[]);
    let id = get(block, "Id");
    if !listed || id.is_empty() || get(block, "LoadState") == "not-found" {
        return Err(format!("Bu servis bulunamadı: {unit}"));
    }
    // An alias of a protected service (sshd.service → ssh.service).
    if is_protected_service(id) {
        return Err(protected_message(id));
    }
    if first(&s, "priv").is_empty() {
        return Err(NEEDS_ROOT.into());
    }
    let script = format!(
        "[ \"$R\" ] || {{ echo @@noroot; exit 0; }}
out=$(r timeout 150 {command} 2>&1); c=$?
echo @@out; printf '%s\\n' \"$out\" | tail -20; echo @@code; echo $c
echo @@state; TZ=UTC systemctl show {} -p ActiveState,SubState,UnitFileState --no-pager 2>/dev/null
",
        word(unit)
    );
    let s = sections(&run(sh, &script, 180).await?);
    if s.contains_key("noroot") {
        return Err(NEEDS_ROOT.into());
    }
    let output = s
        .get("out")
        .map(|l| l.join("\n"))
        .unwrap_or_default()
        .trim()
        .to_owned();
    if first(&s, "code") != "0" {
        return Err(format!("{command} başarısız oldu: {output}")
            .trim()
            .trim_end_matches(':')
            .to_owned());
    }
    let state = show_blocks(s.get("state").unwrap_or(&empty));
    let state = state.first().map(|b| b.as_slice()).unwrap_or(&[]);
    Ok(ServiceActionResult {
        ok: true,
        unit: unit.to_owned(),
        action: action.to_owned(),
        command,
        active_state: get(state, "ActiveState").to_owned(),
        sub_state: get(state, "SubState").to_owned(),
        unit_file_state: get(state, "UnitFileState").to_owned(),
        output,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Answers each script with the next canned output and keeps the scripts.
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

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(str::to_owned).collect()
    }

    // Shaped like an Ubuntu 24.04 server's output (systemd 255).
    const UNITS: &str = "cron.service                 loaded    active   running Regular background program processing daemon
nginx.service                loaded    failed   failed  A high performance web server and a reverse proxy server
ssh.service                  loaded    active   running OpenBSD Secure Shell server
apparmor.service             loaded    active   exited  Load AppArmor profiles
plymouth-quit.service        not-found inactive dead    plymouth-quit.service
systemd-fsck@dev-disk-by\\x2duuid-1234.service loaded active exited File System Check on /dev/disk/by-uuid/1234";

    const FILES: &str = "apparmor.service                  enabled         enabled
cron.service                      enabled         enabled
getty@.service                    enabled         enabled
nginx.service                     enabled         enabled
postgresql.service                disabled        enabled
ssh.service                       enabled         enabled
sshd.service                      alias           -
wecommander-agent.service         enabled         enabled";

    const SHOW: &str = "Id=apparmor.service
Description=Load AppArmor profiles
LoadState=loaded
ActiveState=active
SubState=exited
UnitFileState=enabled
MainPID=0
MemoryCurrent=[not set]
ActiveEnterTimestamp=Tue 2026-11-17 00:00:01 UTC
StateChangeTimestamp=Tue 2026-11-17 00:00:01 UTC
NRestarts=0

Id=cron.service
Description=Regular background program processing daemon
LoadState=loaded
ActiveState=active
SubState=running
UnitFileState=enabled
MainPID=812
MemoryCurrent=1572864
ActiveEnterTimestamp=Tue 2026-11-17 00:00:01 UTC
StateChangeTimestamp=Wed 2026-11-18 00:00:00 UTC
NRestarts=0

Id=nginx.service
Description=A high performance web server and a reverse proxy server
LoadState=loaded
ActiveState=failed
SubState=failed
UnitFileState=enabled
MainPID=0
MemoryCurrent=18446744073709551615
ActiveEnterTimestamp=Tue 2026-11-17 00:00:01 UTC
StateChangeTimestamp=Wed 2026-11-18 00:00:00 UTC
NRestarts=5

Id=plymouth-quit.service
Description=plymouth-quit.service
LoadState=not-found
ActiveState=inactive
SubState=dead
UnitFileState=
MainPID=0
MemoryCurrent=[not set]
ActiveEnterTimestamp=
StateChangeTimestamp=
NRestarts=0
";

    const SHOW2: &str = "Id=postgresql.service
Description=PostgreSQL RDBMS
LoadState=loaded
ActiveState=inactive
SubState=dead
UnitFileState=
MainPID=0
NRestarts=0

Id=ssh.service
Description=OpenBSD Secure Shell server
LoadState=loaded
ActiveState=active
SubState=running
UnitFileState=enabled
MainPID=901
MemoryCurrent=5242880
ActiveEnterTimestamp=@1794873601
NRestarts=0

Id=ssh.service
Description=OpenBSD Secure Shell server
LoadState=loaded
ActiveState=active
SubState=running

Id=systemd-fsck@dev-disk-by\\x2duuid-1234.service
Description=File System Check on /dev/disk/by-uuid/1234
LoadState=loaded
ActiveState=active
SubState=exited

Id=wecommander-agent.service
Description=WECOMMANDER agent
LoadState=loaded
ActiveState=active
SubState=running
UnitFileState=enabled
MainPID=1000
";

    fn discover(priv_: &str) -> String {
        format!(
            "@@priv\n{priv_}\n@@systemctl\nyes\n@@units\n{UNITS}\n@@unitsrc\n0\n@@files\n{FILES}\n"
        )
    }

    #[test]
    fn a_service_is_read_from_systemctl_show() {
        let blocks = show_blocks(&lines(SHOW));
        assert_eq!(blocks.len(), 4);
        let cron = service_from_show(&blocks[1]);
        assert_eq!(cron.unit, "cron.service");
        assert_eq!(cron.main_pid, Some(812));
        assert_eq!(cron.memory_bytes, Some(1572864));
        // Running: since it became active, not since its last change.
        assert_eq!(cron.since, Some(1794873601));
        assert_eq!(cron.restarts, Some(0));
        assert!(!cron.protected);
        let nginx = service_from_show(&blocks[2]);
        assert_eq!(
            (nginx.active_state.as_str(), nginx.sub_state.as_str()),
            ("failed", "failed")
        );
        assert_eq!(nginx.main_pid, None);
        assert_eq!(nginx.memory_bytes, None);
        assert_eq!(nginx.since, Some(1794960000));
        assert_eq!(nginx.restarts, Some(5));
        let gone = service_from_show(&blocks[3]);
        assert_eq!(gone.load_state, "not-found");
        assert_eq!((gone.since, gone.memory_bytes), (None, None));
    }

    #[test]
    fn the_list_joins_loaded_and_installed_services() {
        let sh = Canned::new(&[&discover(""), &format!("@@show\n{SHOW}\n{SHOW2}")]);
        let l = block_on(service_list(&sh)).unwrap();
        let units: Vec<&str> = l.items.iter().map(|s| s.unit.as_str()).collect();
        assert_eq!(
            units,
            [
                "apparmor.service",
                "cron.service",
                "nginx.service",
                "plymouth-quit.service",
                "postgresql.service",
                "ssh.service",
                "systemd-fsck@dev-disk-by\\x2duuid-1234.service",
                "wecommander-agent.service",
            ]
        );
        assert!(!l.truncated);
        assert_eq!(l.privilege, "");
        // Disabled and not loaded: the unit file's state fills in.
        let pg = l
            .items
            .iter()
            .find(|s| s.unit == "postgresql.service")
            .unwrap();
        assert_eq!(pg.unit_file_state, "disabled");
        let protected: Vec<&str> = l
            .items
            .iter()
            .filter(|s| s.protected)
            .map(|s| s.unit.as_str())
            .collect();
        assert_eq!(protected, ["ssh.service", "wecommander-agent.service"]);
        assert_eq!(
            l.summary,
            ServiceSummary {
                total: 8,
                running: 3,
                failed: 1
            }
        );
        let scripts = sh.scripts();
        assert!(scripts[0].contains("list-units --type=service --all"));
        assert!(scripts[0].contains("list-unit-files --type=service"));
        // Templates are not shown; aliases and escapes are quoted.
        let show = &scripts[1];
        assert!(!show.contains("getty@.service"), "{show}");
        assert!(show.contains("'sshd.service'"));
        assert!(show.contains("'systemd-fsck@dev-disk-by\\x2duuid-1234.service'"));
        assert!(show.contains("-p Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,MemoryCurrent,ActiveEnterTimestamp,StateChangeTimestamp,NRestarts"));
        let json = serde_json::to_value(&l).unwrap();
        assert!(json["items"][0]["unitFileState"].is_string());
        assert!(json["items"][1]["memoryBytes"].is_u64());
        assert!(json["summary"]["running"].is_u64());
    }

    #[test]
    fn the_list_is_capped_and_shown_in_batches() {
        let units: String = (0..1100)
            .map(|i| format!("svc{i:04}.service loaded active running x\n"))
            .collect();
        let sh = Canned::new(&[
            &format!("@@priv\nroot\n@@systemctl\nyes\n@@units\n{units}@@unitsrc\n0\n@@files\n"),
            "@@show\nId=svc0000.service\nActiveState=active\nSubState=running\n",
        ]);
        let l = block_on(service_list(&sh)).unwrap();
        assert!(l.truncated);
        let show = &sh.scripts()[1];
        assert_eq!(show.matches("systemctl show").count(), 5);
        assert_eq!(show.matches(".service'").count(), MAX_SERVICES);
        assert!(!show.contains("svc1000.service"));
        assert_eq!(l.items.len(), 1);
    }

    #[test]
    fn without_systemd_the_list_says_why() {
        let sh = Canned::new(&["@@priv\n\n@@systemctl\nyes\n@@units\nSystem has not been booted with systemd as init system (PID 1). Can't operate.\nFailed to connect to bus: Host is down\n@@unitsrc\n1\n@@files\n"]);
        let e = block_on(service_list(&sh)).unwrap_err();
        assert!(e.contains("has not been booted with systemd"), "{e}");
        let sh = Canned::new(&["@@priv\n\n@@systemctl\n@@units\n@@unitsrc\n127\n"]);
        assert!(block_on(service_list(&sh))
            .unwrap_err()
            .contains("systemctl yok"));
    }

    #[test]
    fn names_and_actions_are_checked_before_anything_runs() {
        assert!(is_valid_service_unit("nginx.service"));
        assert!(is_valid_service_unit("getty@tty1.service"));
        for bad in [
            "",
            ".service",
            "nginx",
            "nginx.timer",
            "getty@.service",
            "-x.service",
            "a b.service",
            "a;reboot.service",
            "dev-x\\x2dy.service",
            "$(id).service",
        ] {
            assert!(!is_valid_service_unit(bad), "{bad}");
        }
        let sh = Canned::new(&[]);
        for (unit, action, expect) in [
            ("nginx.service", "mask", "Geçersiz işlem"),
            ("nginx.service; reboot", "stop", "Geçersiz servis adı"),
            ("nginx", "stop", "Geçersiz servis adı"),
            ("sshd.service", "stop", "korunan bir servis"),
            ("ssh.service", "restart", "korunan bir servis"),
            ("docker.service", "disable", "korunan bir servis"),
            ("wecommander-agent.service", "stop", "korunan bir servis"),
            ("wecommander-gateway.service", "start", "korunan bir servis"),
        ] {
            let e = block_on(service_action(&sh, unit, action)).unwrap_err();
            assert!(e.contains(expect), "{unit} {action}: {e}");
        }
        assert!(sh.scripts().is_empty(), "nothing ran");
        assert_eq!(
            service_command("nginx.service", "enable").unwrap(),
            "systemctl enable nginx.service"
        );
    }

    fn known(priv_: &str, show: &str) -> String {
        format!("@@priv\n{priv_}\n@@units\n{UNITS}\n@@files\n{FILES}\n@@show\n{show}\n")
    }

    #[test]
    fn actions_need_a_listed_service_and_root() {
        let sh = Canned::new(&[&known("", "Id=nginx.service\nLoadState=loaded\n")]);
        assert_eq!(
            block_on(service_action(&sh, "nginx.service", "restart")).unwrap_err(),
            NEEDS_ROOT
        );
        assert_eq!(sh.scripts().len(), 1, "no change without root");
        let sh = Canned::new(&[&known("sudo", "Id=other.service\nLoadState=not-found\n")]);
        assert!(block_on(service_action(&sh, "other.service", "start"))
            .unwrap_err()
            .contains("bulunamadı"));
        // Listed as an alias of a protected service: refused by its Id.
        let sh = Canned::new(&[
            "@@priv\nsudo\n@@units\n@@files\nopenssh.service alias -\n@@show\nId=ssh.service\nLoadState=loaded\n",
        ]);
        assert!(block_on(service_action(&sh, "openssh.service", "stop"))
            .unwrap_err()
            .contains("ssh.service korunan"));
        assert_eq!(sh.scripts().len(), 1);
    }

    #[test]
    fn an_action_runs_as_root_and_reports_the_new_state() {
        let sh = Canned::new(&[
            &known("sudo", "Id=nginx.service\nLoadState=loaded\n"),
            "@@out\n\n@@code\n0\n@@state\nActiveState=active\nSubState=running\nUnitFileState=enabled\n",
        ]);
        let r = block_on(service_action(&sh, "nginx.service", "restart")).unwrap();
        assert_eq!(
            r,
            ServiceActionResult {
                ok: true,
                unit: "nginx.service".into(),
                action: "restart".into(),
                command: "systemctl restart nginx.service".into(),
                active_state: "active".into(),
                sub_state: "running".into(),
                unit_file_state: "enabled".into(),
                output: String::new(),
            }
        );
        let scripts = sh.scripts();
        assert!(scripts[1].contains("r timeout 150 systemctl restart nginx.service"));
        assert!(scripts[1]
            .contains("systemctl show nginx.service -p ActiveState,SubState,UnitFileState"));

        let sh = Canned::new(&[
            &known("root", "Id=postgresql.service\nLoadState=loaded\n"),
            "@@out\nCreated symlink /etc/systemd/system/multi-user.target.wants/postgresql.service.\n@@code\n0\n@@state\nActiveState=inactive\nSubState=dead\nUnitFileState=enabled\n",
        ]);
        let r = block_on(service_action(&sh, "postgresql.service", "enable")).unwrap();
        assert_eq!(r.command, "systemctl enable postgresql.service");
        assert_eq!(r.unit_file_state, "enabled");
        assert!(r.output.starts_with("Created symlink"));

        let sh = Canned::new(&[
            &known("root", "Id=nginx.service\nLoadState=loaded\n"),
            "@@out\nJob for nginx.service failed because the control process exited with error code.\n@@code\n1\n@@state\nActiveState=failed\n",
        ]);
        let e = block_on(service_action(&sh, "nginx.service", "start")).unwrap_err();
        assert!(
            e.starts_with("systemctl start nginx.service başarısız oldu: Job for"),
            "{e}"
        );

        let sh = Canned::new(&[
            &known("root", "Id=nginx.service\nLoadState=loaded\n"),
            "@@noroot\n",
        ]);
        assert_eq!(
            block_on(service_action(&sh, "nginx.service", "stop")).unwrap_err(),
            NEEDS_ROOT
        );
    }

    /// The discovery script runs on a real shell (Linux CI) and parses,
    /// with or without systemd as PID 1.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_discovery_script_runs_on_a_real_shell() {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("{}{}", crate::PRELUDE, DISCOVER))
            .output()
            .unwrap();
        let s = sections(&String::from_utf8_lossy(&out.stdout));
        assert!(s.contains_key("unitsrc") || first(&s, "systemctl").is_empty());
        let _ = parse_listed(s.get("units").unwrap_or(&Vec::new()));
    }
}
