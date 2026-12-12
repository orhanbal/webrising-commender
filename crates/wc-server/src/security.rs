//! Network and security, read-only (INF-17, INF-20): the listening ports,
//! the firewall's state and a short security summary, in one JSON shape on
//! every platform. Linux is read here with fixed `sh` scripts (over SSH in
//! the apps, on the machine in the agent); the agent reads Windows
//! (PowerShell) and macOS (lsof, socketfilterfw) itself and builds the same
//! shapes with the helpers below.
//!
//! - [`listening_ports`]: `/proc/net/{tcp,tcp6,udp,udp6}` (listening TCP,
//!   bound unconnected UDP) and the socket inodes under `/proc/<pid>/fd`.
//!   Without root other users' processes stay unknown (`partial`).
//! - [`firewall_status`]: ufw, then firewalld, then nftables, then
//!   iptables; rules and most states need root (or sudo without a password).
//! - [`security_summary`]: reboot required, pending updates, failed SSH
//!   logins in 24 hours, SSH root and password login, administrators, the
//!   firewall and the exposed ports, each ok, warn, critical or unknown.
//!
//! Nothing changes on the server. Details are cut at [`MAX_DETAIL`]
//! characters; masking secrets is the caller's (apps, agent, gateway).

use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use serde::Serialize;

use crate::{first, run, sections, Shell};

/// Listening sockets listed at most.
pub const MAX_PORTS: usize = 2000;
/// Characters of a check's detail at most.
pub const MAX_DETAIL: usize = 300;
pub const FAILED_LOGINS_WARN: u64 = 20;
pub const FAILED_LOGINS_CRITICAL: u64 = 200;
/// More exposed ports than this is a warning.
pub const EXPOSED_PORTS_WARN: usize = 20;
/// Administrators named in the detail at most.
pub const MAX_ADMIN_NAMES: usize = 20;
/// Exposed ports named in the detail at most.
pub const MAX_PORT_NAMES: usize = 10;
pub const ROOT_NOTE: &str = "run as root to see all processes";
pub const FIREWALL_NEEDS_ROOT: &str = "needs root";

/// The check ids, in the order a summary lists them.
pub const CHECK_IDS: [&str; 8] = [
    "reboot_required",
    "updates_pending",
    "failed_logins_24h",
    "ssh_root_login",
    "ssh_password_auth",
    "local_admins",
    "firewall",
    "exposed_ports",
];

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPort {
    /// `tcp` or `udp`.
    pub proto: String,
    /// The bound address: `0.0.0.0`, `::`, `127.0.0.1`…
    pub address: String,
    pub port: u16,
    /// Not bound to a loopback address.
    pub exposed: bool,
    pub pid: Option<u32>,
    pub process: Option<String>,
    pub user: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPorts {
    pub ports: Vec<ListeningPort>,
    /// Some owners are unknown (not root) or the list was cut.
    pub partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FirewallProfile {
    pub name: String,
    pub enabled: bool,
    /// `allow` or `block`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_inbound: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FirewallStatus {
    /// None: could not be told (see `error`).
    pub active: Option<bool>,
    /// `ufw`, `firewalld`, `nftables`, `iptables`, `windows`, `macos-alf`, `pf`.
    pub product: Option<String>,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profiles: Option<Vec<FirewallProfile>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecurityCheck {
    pub id: String,
    /// `ok`, `warn`, `critical` or `unknown`.
    pub status: String,
    pub title: String,
    pub detail: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecuritySummary {
    pub checks: Vec<SecurityCheck>,
    pub generated_at: String,
}

// ---- shared helpers (every platform) --------------------------------------

/// Loopback addresses (127.0.0.0/8, ::1, ::ffff:127.x.x.x, localhost).
pub fn is_loopback_address(address: &str) -> bool {
    let a = address.trim().trim_start_matches('[').trim_end_matches(']');
    let a = a.split('%').next().unwrap_or(a);
    match a.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => a.eq_ignore_ascii_case("localhost"),
    }
}

pub fn port_entry(
    proto: &str,
    address: &str,
    port: u16,
    pid: Option<u32>,
    process: Option<String>,
    user: Option<String>,
) -> ListeningPort {
    ListeningPort {
        proto: proto.to_owned(),
        address: address.to_owned(),
        port,
        exposed: !is_loopback_address(address),
        pid,
        process: process.filter(|p| !p.is_empty()),
        user: user.filter(|u| !u.is_empty()),
    }
}

/// Sorted by port (then protocol and address), one entry per protocol,
/// address and port (a known owner first), at most [`MAX_PORTS`].
pub fn finish_ports(
    mut ports: Vec<ListeningPort>,
    partial: bool,
    note: Option<String>,
) -> ListeningPorts {
    ports.sort_by(|a, b| {
        (a.port, &a.proto, &a.address, a.pid.is_none(), a.pid).cmp(&(
            b.port,
            &b.proto,
            &b.address,
            b.pid.is_none(),
            b.pid,
        ))
    });
    ports.dedup_by(|b, a| a.port == b.port && a.proto == b.proto && a.address == b.address);
    let mut out = ListeningPorts {
        partial,
        note,
        ..Default::default()
    };
    if ports.len() > MAX_PORTS {
        ports.truncate(MAX_PORTS);
        out.partial = true;
        let cut =
            format!("more than {MAX_PORTS} listening sockets: the first {MAX_PORTS} are shown");
        out.note = Some(match out.note.take() {
            Some(n) => format!("{n}; {cut}"),
            None => cut,
        });
    }
    out.ports = ports;
    out
}

/// A detail cut to [`MAX_DETAIL`] characters, on one line.
pub fn clip(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let flat = flat.trim();
    match flat.char_indices().nth(MAX_DETAIL) {
        Some((cut, _)) => format!("{}…", &flat[..cut]),
        None => flat.to_owned(),
    }
}

/// The English title of a check id.
pub fn check_title(id: &str) -> &'static str {
    match id {
        "reboot_required" => "Restart required",
        "updates_pending" => "Pending updates",
        "failed_logins_24h" => "Failed logins (24 h)",
        "ssh_root_login" => "SSH root login",
        "ssh_password_auth" => "SSH password login",
        "local_admins" => "Administrators",
        "firewall" => "Firewall",
        "exposed_ports" => "Exposed ports",
        "tls_certificates" => "TLS certificates",
        _ => "Check",
    }
}

pub fn check(id: &str, status: &str, detail: &str) -> SecurityCheck {
    SecurityCheck {
        id: id.to_owned(),
        status: status.to_owned(),
        title: check_title(id).to_owned(),
        detail: clip(detail),
    }
}

pub fn summary(checks: Vec<SecurityCheck>) -> SecuritySummary {
    SecuritySummary {
        checks,
        generated_at: crate::journal::rfc3339(now_unix()),
    }
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// `reboot_required`: Some(true) warn, Some(false) ok, None unknown.
pub fn reboot_check(required: Option<bool>, detail: &str) -> SecurityCheck {
    let status = match required {
        Some(true) => "warn",
        Some(false) => "ok",
        None => "unknown",
    };
    check("reboot_required", status, detail)
}

/// `failed_logins_24h`: warn from [`FAILED_LOGINS_WARN`], critical from
/// [`FAILED_LOGINS_CRITICAL`]; None is unknown with `why`.
pub fn failed_logins_check(count: Option<u64>, why: &str) -> SecurityCheck {
    match count {
        None => check("failed_logins_24h", "unknown", why),
        Some(n) => {
            let status = if n >= FAILED_LOGINS_CRITICAL {
                "critical"
            } else if n >= FAILED_LOGINS_WARN {
                "warn"
            } else {
                "ok"
            };
            let detail = match n {
                0 => "No failed logins in the last 24 hours".to_owned(),
                1 => "1 failed login in the last 24 hours".to_owned(),
                n => format!("{n} failed logins in the last 24 hours"),
            };
            check("failed_logins_24h", status, &detail)
        }
    }
}

/// `local_admins`: always ok, the names (at most [`MAX_ADMIN_NAMES`]).
pub fn local_admins_check(names: &[String], empty: &str) -> SecurityCheck {
    if names.is_empty() {
        return check("local_admins", "ok", empty);
    }
    let mut detail = names
        .iter()
        .take(MAX_ADMIN_NAMES)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if names.len() > MAX_ADMIN_NAMES {
        detail.push_str(&format!(" (+{} more)", names.len() - MAX_ADMIN_NAMES));
    }
    check("local_admins", "ok", &detail)
}

/// `firewall`: inactive warn, active ok, unknown otherwise.
pub fn firewall_check(firewall: Result<&FirewallStatus, &str>) -> SecurityCheck {
    match firewall {
        Err(e) => check("firewall", "unknown", e),
        Ok(f) => {
            let status = match f.active {
                Some(true) => "ok",
                Some(false) => "warn",
                None => "unknown",
            };
            let mut detail = f.summary.clone();
            if let (None, Some(e)) = (f.active, &f.error) {
                if !detail.contains(e.as_str()) {
                    detail = format!("{detail} ({e})");
                }
            }
            check("firewall", status, &detail)
        }
    }
}

/// `exposed_ports`: the distinct protocol/port pairs not bound to loopback;
/// ok (informational) unless more than [`EXPOSED_PORTS_WARN`].
pub fn exposed_ports_check(ports: Result<&ListeningPorts, &str>) -> SecurityCheck {
    let ports = match ports {
        Err(e) => return check("exposed_ports", "unknown", e),
        Ok(p) => p,
    };
    let mut seen = BTreeSet::new();
    let mut named = Vec::new();
    for p in ports.ports.iter().filter(|p| p.exposed) {
        if seen.insert((p.proto.clone(), p.port)) {
            named.push(match &p.process {
                Some(process) => format!("{}/{} {process}", p.proto, p.port),
                None => format!("{}/{}", p.proto, p.port),
            });
        }
    }
    let count = seen.len();
    let status = if count > EXPOSED_PORTS_WARN {
        "warn"
    } else {
        "ok"
    };
    let mut detail = match count {
        0 => "No ports open beyond this machine".to_owned(),
        1 => "1 exposed port: ".to_owned(),
        n => format!("{n} exposed ports: "),
    };
    if count > 0 {
        detail.push_str(&named[..count.min(MAX_PORT_NAMES)].join(", "));
        if count > MAX_PORT_NAMES {
            detail.push_str(&format!(" (+{} more)", count - MAX_PORT_NAMES));
        }
    }
    if ports.partial {
        detail.push_str(" (some owners unknown)");
    }
    check("exposed_ports", status, &detail)
}

/// Whether an SSH server listens: a `sshd` process or port 22; None when
/// the list is partial and shows neither.
pub fn ssh_listening(ports: Option<&ListeningPorts>) -> Option<bool> {
    let ports = ports?;
    let found = ports.ports.iter().any(|p| {
        p.proto == "tcp"
            && (p.port == 22
                || p.process
                    .as_deref()
                    .is_some_and(|n| n == "sshd" || n.starts_with("sshd")))
    });
    if found {
        Some(true)
    } else if ports.partial {
        None
    } else {
        Some(false)
    }
}

/// `ssh_root_login` and `ssh_password_auth` from sshd's effective settings
/// (`sshd -T`, lower-case `key value` lines) or, without them, the config
/// files as `grep -H` prints them (`file:line`, the drop-ins first: the
/// first value wins, a `Match` block ends what applies to everyone in that
/// file). Empty when there is no SSH server configuration.
pub fn ssh_checks(
    effective: &[String],
    config: &[String],
    config_exists: bool,
    listening: Option<bool>,
) -> Vec<SecurityCheck> {
    let mut values: HashMap<String, String> = HashMap::new();
    for line in effective {
        let mut f = line.split_whitespace();
        if let (Some(k), Some(v)) = (f.next(), f.next()) {
            values
                .entry(k.to_ascii_lowercase())
                .or_insert_with(|| v.to_ascii_lowercase());
        }
    }
    let from_sshd_t = !values.is_empty();
    if !from_sshd_t {
        let mut in_match: BTreeSet<String> = BTreeSet::new();
        for line in config {
            let (file, text) = line.split_once(':').unwrap_or(("", line.as_str()));
            let text = text.trim();
            if text.starts_with('#') {
                continue;
            }
            let mut f = text
                .split(|c: char| c.is_whitespace() || c == '=')
                .filter(|s| !s.is_empty());
            let (Some(k), Some(v)) = (f.next(), f.next()) else {
                continue;
            };
            let k = k.to_ascii_lowercase();
            if k == "match" {
                in_match.insert(file.to_owned());
                continue;
            }
            if in_match.contains(file) {
                continue;
            }
            values.entry(k).or_insert_with(|| v.to_ascii_lowercase());
        }
    }
    if !from_sshd_t && !config_exists {
        return Vec::new();
    }
    if listening == Some(false) {
        return vec![
            check("ssh_root_login", "ok", "SSH server is not listening"),
            check("ssh_password_auth", "ok", "SSH server is not listening"),
        ];
    }
    let root = values.get("permitrootlogin").map(String::as_str);
    let root_check = match root {
        Some("yes") => check(
            "ssh_root_login",
            "warn",
            "PermitRootLogin yes: root can log in over SSH with a password",
        ),
        Some(v) => check("ssh_root_login", "ok", &format!("PermitRootLogin {v}")),
        None => check(
            "ssh_root_login",
            "ok",
            "PermitRootLogin not set (default prohibit-password)",
        ),
    };
    let password = values.get("passwordauthentication").map(String::as_str);
    let password_check = match password {
        Some("no") => check(
            "ssh_password_auth",
            "ok",
            "PasswordAuthentication no: keys only",
        ),
        Some(v) => check(
            "ssh_password_auth",
            "warn",
            &format!("PasswordAuthentication {v}: passwords are accepted over SSH"),
        ),
        None => check(
            "ssh_password_auth",
            "warn",
            "PasswordAuthentication not set (default yes): passwords are accepted over SSH",
        ),
    };
    vec![root_check, password_check]
}

// ---- Linux: listening ports ------------------------------------------------

const PORTS: &str = r#"echo @@priv; echo "$R"
for f in tcp tcp6 udp udp6; do echo "@@$f"; cat "/proc/net/$f" 2>/dev/null; done
echo @@fds; r find /proc/[0-9]*/fd -maxdepth 1 -lname 'socket:*' -printf '%h %l\n' 2>/dev/null
echo @@ps; ps -eo pid=,user:32=,comm= 2>/dev/null
echo @@passwd; cut -d: -f1,3 /etc/passwd 2>/dev/null
"#;

/// One socket of `/proc/net/*`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcSocket {
    pub proto: &'static str,
    pub address: String,
    pub port: u16,
    pub uid: Option<u32>,
    pub inode: u64,
}

/// A `/proc/net` address: 8 hex digits (IPv4) or 32 (IPv6), each 32-bit
/// word in the kernel's (little-endian) byte order.
pub fn decode_proc_address(hex: &str) -> Option<String> {
    if !hex.is_ascii() {
        return None;
    }
    match hex.len() {
        8 => {
            let n = u32::from_str_radix(hex, 16).ok()?;
            Some(Ipv4Addr::from(n.to_le_bytes()).to_string())
        }
        32 => {
            let mut bytes = [0u8; 16];
            for (i, word) in bytes.chunks_mut(4).enumerate() {
                let n = u32::from_str_radix(&hex[i * 8..i * 8 + 8], 16).ok()?;
                word.copy_from_slice(&n.to_le_bytes());
            }
            Some(Ipv6Addr::from(bytes).to_string())
        }
        _ => None,
    }
}

/// Listening TCP sockets (state 0A) or bound, unconnected UDP ones (state
/// 07, no remote port) of one `/proc/net/{tcp,tcp6,udp,udp6}` file.
pub fn parse_proc_net(lines: &[String], proto: &'static str) -> Vec<ProcSocket> {
    let mut out = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 10 || f[0] == "sl" {
            continue;
        }
        let (Some((addr, port)), Some((_, remote_port))) =
            (f[1].split_once(':'), f[2].split_once(':'))
        else {
            continue;
        };
        let wanted = if proto == "tcp" {
            f[3] == "0A"
        } else {
            f[3] == "07" && remote_port == "0000"
        };
        if !wanted {
            continue;
        }
        let (Some(address), Ok(port)) = (decode_proc_address(addr), u16::from_str_radix(port, 16))
        else {
            continue;
        };
        if port == 0 {
            continue;
        }
        out.push(ProcSocket {
            proto,
            address,
            port,
            uid: f[7].parse().ok(),
            inode: f[9].parse().unwrap_or(0),
        });
    }
    out
}

/// Socket inode → the lowest PID holding it, from `find … -printf '%h %l'`
/// (`/proc/123/fd socket:[4567]`).
pub fn parse_socket_fds(lines: &[String]) -> HashMap<u64, u32> {
    let mut map: HashMap<u64, u32> = HashMap::new();
    for line in lines {
        let Some((dir, link)) = line.trim().split_once(' ') else {
            continue;
        };
        let pid = dir
            .strip_prefix("/proc/")
            .and_then(|r| r.strip_suffix("/fd"))
            .and_then(|p| p.parse::<u32>().ok());
        let inode = link
            .trim()
            .strip_prefix("socket:[")
            .and_then(|r| r.strip_suffix(']'))
            .and_then(|i| i.parse::<u64>().ok());
        if let (Some(pid), Some(inode)) = (pid, inode) {
            let e = map.entry(inode).or_insert(pid);
            *e = (*e).min(pid);
        }
    }
    map
}

/// PID → (user, command) from `ps -eo pid=,user:32=,comm=`.
pub fn parse_ps_owners(lines: &[String]) -> HashMap<u32, (String, String)> {
    let mut map = HashMap::new();
    for line in lines {
        let mut f = line.split_whitespace();
        let (Some(pid), Some(user)) = (f.next(), f.next()) else {
            continue;
        };
        let Ok(pid) = pid.parse::<u32>() else {
            continue;
        };
        map.insert(pid, (user.to_owned(), f.collect::<Vec<_>>().join(" ")));
    }
    map
}

/// uid → user name from `name:uid` lines.
pub fn parse_passwd(lines: &[String]) -> HashMap<u32, String> {
    lines
        .iter()
        .filter_map(|l| {
            let (name, uid) = l.trim().split_once(':')?;
            Some((uid.parse().ok()?, name.to_owned()))
        })
        .collect()
}

pub fn parse_listening_ports(text: &str) -> ListeningPorts {
    let s = sections(text);
    let empty = Vec::new();
    let get = |k: &str| s.get(k).unwrap_or(&empty);
    let privilege = first(&s, "priv");
    let fds = parse_socket_fds(get("fds"));
    let owners = parse_ps_owners(get("ps"));
    let users = parse_passwd(get("passwd"));
    let mut ports = Vec::new();
    for (section, proto) in [
        ("tcp", "tcp"),
        ("tcp6", "tcp"),
        ("udp", "udp"),
        ("udp6", "udp"),
    ] {
        for socket in parse_proc_net(get(section), proto) {
            let pid = (socket.inode != 0)
                .then(|| fds.get(&socket.inode).copied())
                .flatten();
            let owner = pid.and_then(|p| owners.get(&p));
            let user = owner
                .map(|(u, _)| u.clone())
                .or_else(|| socket.uid.and_then(|u| users.get(&u).cloned()))
                .or_else(|| socket.uid.map(|u| u.to_string()));
            ports.push(port_entry(
                proto,
                &socket.address,
                socket.port,
                pid,
                owner.map(|(_, c)| c.clone()),
                user,
            ));
        }
    }
    let partial = privilege.is_empty() && ports.iter().any(|p| p.pid.is_none());
    finish_ports(ports, partial, partial.then(|| ROOT_NOTE.to_owned()))
}

/// The listening TCP and bound UDP sockets with their processes.
pub async fn listening_ports<S: Shell>(sh: &S) -> Result<ListeningPorts, String> {
    let text = run(sh, PORTS, 30).await?;
    if !text.contains("@@tcp") {
        return Err("The server did not answer the port listing.".into());
    }
    Ok(parse_listening_ports(&text))
}

// ---- Linux: firewall -----------------------------------------------------------

const FIREWALL: &str = r#"echo @@priv; echo "$R"
if command -v ufw >/dev/null 2>&1 || [ -f /etc/ufw/ufw.conf ]; then
  echo @@ufwconf; grep -E '^ENABLED=' /etc/ufw/ufw.conf 2>/dev/null; echo installed
  if [ "$R" ] && command -v ufw >/dev/null 2>&1; then echo @@ufw; r ufw status verbose 2>&1 | head -2000; fi
fi
if command -v firewall-cmd >/dev/null 2>&1; then
  echo @@fwdstate; firewall-cmd --state 2>&1 | head -1
  if [ "$R" ]; then echo @@fwdzone; r firewall-cmd --list-all 2>/dev/null | head -500; fi
fi
if [ "$R" ]; then
  if command -v nft >/dev/null 2>&1; then echo @@nft; r nft list ruleset 2>/dev/null | head -50000; fi
  if command -v iptables >/dev/null 2>&1; then echo @@iptables; r iptables -S 2>/dev/null | head -50000; fi
fi
"#;

/// `ufw status verbose`: (active, default incoming allow/block, rules).
pub fn parse_ufw(lines: &[String]) -> Option<(bool, Option<String>, u64)> {
    let status = lines
        .iter()
        .find_map(|l| l.trim().strip_prefix("Status:"))?
        .trim()
        .to_owned();
    let default_in = lines
        .iter()
        .find_map(|l| l.trim().strip_prefix("Default:"))
        .and_then(|d| {
            d.split(',')
                .find(|p| p.contains("(incoming)"))
                .map(|p| p.split_whitespace().next().unwrap_or("").to_owned())
        })
        .map(|v| {
            if v == "allow" {
                "allow".to_owned()
            } else {
                "block".to_owned()
            }
        });
    let mut rules = 0;
    let mut after = false;
    for line in lines {
        let t = line.trim();
        if t.starts_with("--") {
            after = true;
            continue;
        }
        if after && !t.is_empty() {
            rules += 1;
        }
    }
    Some((status == "active", default_in, rules))
}

/// `firewall-cmd --list-all` of the default zone: (zone, rules: services,
/// ports and rich rules).
pub fn parse_firewalld_zone(lines: &[String]) -> (String, u64) {
    let zone = lines
        .iter()
        .find(|l| !l.trim().is_empty() && !l.starts_with(' ') && !l.starts_with('\t'))
        .map(|l| l.split_whitespace().next().unwrap_or("").to_owned())
        .unwrap_or_default();
    let mut rules = 0;
    let mut rich = false;
    for line in lines {
        let t = line.trim();
        if let Some((k, v)) = t.split_once(':') {
            rich = k == "rich rules";
            if matches!(k, "services" | "ports" | "forward-ports" | "source-ports") {
                rules += v.split_whitespace().count() as u64;
            }
        } else if rich && !t.is_empty() {
            rules += 1;
        }
    }
    (zone, rules)
}

/// `nft list ruleset`: (rules in every chain, whether an input hook drops by
/// default or has rules).
pub fn parse_nft(lines: &[String]) -> (u64, bool) {
    let mut stack: Vec<String> = Vec::new();
    let mut input_chains: BTreeSet<usize> = BTreeSet::new();
    let mut chain_rules: HashMap<usize, u64> = HashMap::new();
    let mut chain_id = 0usize;
    let mut current = 0usize;
    let mut input_filtered = false;
    let mut total = 0;
    for line in lines {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if stack.last().map(String::as_str) == Some("chain") && !t.starts_with('}') {
            let header = ["type ", "policy ", "comment ", "devices "];
            if header.iter().any(|h| t.starts_with(h)) {
                if t.contains("hook input") {
                    input_chains.insert(current);
                    if t.contains("policy drop") || t.contains("policy reject") {
                        input_filtered = true;
                    }
                }
            } else {
                total += 1;
                *chain_rules.entry(current).or_default() += 1;
            }
        }
        for c in t.chars() {
            match c {
                '{' => {
                    let word = t.split_whitespace().next().unwrap_or("");
                    let kind = if t.ends_with('{') && stack.len() < 2 {
                        word.to_owned()
                    } else {
                        "anon".to_owned()
                    };
                    if kind == "chain" {
                        chain_id += 1;
                        current = chain_id;
                    }
                    stack.push(kind);
                }
                '}' => {
                    stack.pop();
                }
                _ => {}
            }
        }
    }
    if input_chains
        .iter()
        .any(|c| chain_rules.get(c).copied().unwrap_or(0) > 0)
    {
        input_filtered = true;
    }
    (total, input_filtered)
}

/// `iptables -S`: (appended rules, whether INPUT drops by default or has rules).
pub fn parse_iptables(lines: &[String]) -> (u64, bool) {
    let mut rules = 0;
    let mut input = false;
    for line in lines {
        let t = line.trim();
        if t.starts_with("-A ") {
            rules += 1;
            if t.starts_with("-A INPUT ") {
                input = true;
            }
        }
        if t == "-P INPUT DROP" || t == "-P INPUT REJECT" {
            input = true;
        }
    }
    (rules, input)
}

pub fn parse_firewall(text: &str) -> FirewallStatus {
    let s = sections(text);
    let root = !first(&s, "priv").is_empty();
    let lines = |k: &str| s.get(k).cloned();
    let ufw_installed = s.contains_key("ufwconf");
    let ufw_enabled_conf = lines("ufwconf").unwrap_or_default().iter().find_map(|l| {
        l.trim()
            .strip_prefix("ENABLED=")
            .map(|v| v.trim_matches('"') == "yes")
    });
    let ufw = lines("ufw").and_then(|l| parse_ufw(&l));
    let fwd_state = first(&s, "fwdstate").to_owned();
    let fwd_installed = s.contains_key("fwdstate");
    let fwd_running = fwd_state == "running";
    let nft = lines("nft")
        .filter(|l| l.iter().any(|x| !x.trim().is_empty()))
        .map(|l| parse_nft(&l));
    let ipt = lines("iptables")
        .filter(|l| l.iter().any(|x| !x.trim().is_empty()))
        .map(|l| parse_iptables(&l));

    let status =
        |active: Option<bool>, product: &str, summary: String, rules: Option<u64>| FirewallStatus {
            active,
            product: Some(product.to_owned()),
            summary,
            rules,
            ..Default::default()
        };
    // ufw, as root.
    if let Some((true, default_in, rules)) = &ufw {
        let mut f = status(
            Some(true),
            "ufw",
            format!(
                "ufw active, incoming {} by default, {rules} rule{}",
                default_in.as_deref().unwrap_or("unknown"),
                if *rules == 1 { "" } else { "s" }
            ),
            Some(*rules),
        );
        if let Some(d) = default_in {
            f.profiles = Some(vec![FirewallProfile {
                name: "incoming".into(),
                enabled: true,
                default_inbound: Some(d.clone()),
            }]);
        }
        return f;
    }
    // ufw without root: its config says whether it is on.
    if ufw.is_none() && ufw_enabled_conf == Some(true) {
        return status(
            Some(true),
            "ufw",
            "ufw enabled (rules need root)".into(),
            None,
        );
    }
    if fwd_running {
        let (zone, rules) = lines("fwdzone")
            .filter(|l| !l.is_empty())
            .map(|l| parse_firewalld_zone(&l))
            .map(|(z, r)| (z, Some(r)))
            .unwrap_or((String::new(), None));
        let mut summary = "firewalld running".to_owned();
        if !zone.is_empty() {
            summary.push_str(&format!(", zone {zone}"));
        }
        if let Some(r) = rules {
            summary.push_str(&format!(", {r} allowed services/ports"));
        }
        return status(Some(true), "firewalld", summary, rules);
    }
    if let Some((rules, true)) = nft {
        return status(
            Some(true),
            "nftables",
            format!("nftables filters incoming traffic, {rules} rules"),
            Some(rules),
        );
    }
    if let Some((rules, true)) = ipt {
        return status(
            Some(true),
            "iptables",
            format!("iptables filters incoming traffic, {rules} rules"),
            Some(rules),
        );
    }
    if !root {
        let product = if ufw_installed {
            Some("ufw")
        } else if fwd_installed {
            Some("firewalld")
        } else {
            None
        };
        return FirewallStatus {
            active: None,
            product: product.map(str::to_owned),
            summary: "Firewall state unknown: reading the rules needs root".into(),
            error: Some(FIREWALL_NEEDS_ROOT.into()),
            ..Default::default()
        };
    }
    // Root and nothing filters incoming traffic.
    let (product, rules) = if ufw_installed {
        ("ufw", ufw.map(|(_, _, r)| r))
    } else if fwd_installed {
        ("firewalld", None)
    } else if let Some((r, _)) = nft {
        ("nftables", Some(r))
    } else if let Some((r, _)) = ipt {
        ("iptables", Some(r))
    } else {
        return FirewallStatus {
            active: Some(false),
            product: None,
            summary: "No firewall found".into(),
            ..Default::default()
        };
    };
    let summary = match product {
        "ufw" => "ufw installed but inactive".to_owned(),
        "firewalld" => format!(
            "firewalld not running{}",
            if fwd_state.is_empty() {
                String::new()
            } else {
                format!(" ({})", clip(&fwd_state))
            }
        ),
        p => format!("{p}: nothing filters incoming traffic"),
    };
    status(Some(false), product, summary, rules)
}

/// The firewall's state (ufw, firewalld, nftables or iptables).
pub async fn firewall_status<S: Shell>(sh: &S) -> Result<FirewallStatus, String> {
    let text = run(sh, FIREWALL, 30).await?;
    if !text.contains("@@priv") {
        return Err("The server did not answer the firewall check.".into());
    }
    Ok(parse_firewall(&text))
}

// ---- Linux: security summary ------------------------------------------------------

const SUMMARY: &str = r#"echo @@priv; echo "$R"
echo @@now; date +%s
echo @@tz; date +%z
echo @@reboot
if [ -f /var/run/reboot-required ]; then echo yes; head -20 /var/run/reboot-required.pkgs 2>/dev/null
elif [ -d /var/lib/dpkg ]; then echo no
elif command -v needs-restarting >/dev/null 2>&1; then timeout 20 needs-restarting -r >/dev/null 2>&1; echo "rc$?"
fi
echo @@updates; cat /var/lib/update-notifier/updates-available 2>/dev/null
echo @@sshd; r sshd -T 2>/dev/null | grep -iE '^(permitrootlogin|passwordauthentication) '
echo @@sshcfg; r grep -iHE '^[[:space:]]*(permitrootlogin|passwordauthentication|match)[[:space:]=]' /etc/ssh/sshd_config.d/*.conf /etc/ssh/sshd_config 2>/dev/null
echo @@sshexists; [ -e /etc/ssh/sshd_config ] && echo yes
echo @@admins; getent group sudo wheel admin 2>/dev/null
if command -v journalctl >/dev/null 2>&1 && { [ "$R" ] || id -Gn 2>/dev/null | grep -qwE 'adm|systemd-journal|wheel'; }; then
  echo @@journal; r journalctl --since -24h -t sshd -t sshd-session -o cat --no-pager 2>/dev/null | grep -cE 'Failed password|Invalid user'
fi
for f in /var/log/auth.log /var/log/secure; do
  if [ -f "$f" ] && { [ "$R" ] || [ -r "$f" ]; }; then
    echo @@authlog; r grep -hE 'sshd.*(Failed password|Invalid user)' "$f" 2>/dev/null | tail -n 50000 | cut -c1-40
  fi
done
"#;

fn month_number(name: &str) -> Option<i64> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    MONTHS.iter().position(|m| *m == name).map(|i| i as i64 + 1)
}

fn hms(text: &str) -> Option<i64> {
    let mut p = text.split(':');
    let h: i64 = p.next()?.parse().ok()?;
    let m: i64 = p.next()?.parse().ok()?;
    let s: i64 = p.next()?.split('.').next()?.parse().ok()?;
    (h < 24 && m < 60 && s < 61).then_some(h * 3600 + m * 60 + s)
}

/// `+0300` or `-05:30` in seconds.
pub fn parse_tz_offset(text: &str) -> Option<i64> {
    let t = text.trim();
    let (sign, rest) = match t.as_bytes().first()? {
        b'+' => (1, &t[1..]),
        b'-' => (-1, &t[1..]),
        _ => return None,
    };
    let digits: String = rest.chars().filter(|c| *c != ':').collect();
    if digits.len() != 4 || !digits.is_ascii() {
        return None;
    }
    let h: i64 = digits[..2].parse().ok()?;
    let m: i64 = digits[2..].parse().ok()?;
    Some(sign * (h * 3600 + m * 60))
}

/// A syslog line's time as Unix seconds: RFC 3339 (`2026-12-12T10:00:00.1+03:00`)
/// or the classic `Dec 12 10:00:00` in the machine's zone (`tz` seconds
/// east of UTC), in the year that puts it at most a day after `now`.
pub fn parse_syslog_time(line: &str, now: i64, tz: i64) -> Option<i64> {
    let t = line.trim_start();
    let first_token = t.split_whitespace().next()?;
    if first_token.len() >= 19 && first_token.as_bytes()[4] == b'-' && first_token.is_ascii() {
        let (date, rest) = first_token.split_once('T')?;
        let mut d = date.split('-');
        let (y, mo, da): (i64, i64, i64) = (
            d.next()?.parse().ok()?,
            d.next()?.parse().ok()?,
            d.next()?.parse().ok()?,
        );
        let zone_at = rest.find(['Z', '+', '-']).unwrap_or(rest.len());
        let secs = hms(&rest[..zone_at])?;
        let zone = &rest[zone_at..];
        let offset = if zone.is_empty() {
            tz
        } else if zone == "Z" {
            0
        } else {
            parse_tz_offset(zone)?
        };
        return Some(crate::timers::days_from_civil(y, mo, da) * 86_400 + secs - offset);
    }
    let mut f = t.split_whitespace();
    let month = month_number(f.next()?)?;
    let day: i64 = f.next()?.parse().ok()?;
    let secs = hms(f.next()?)?;
    let local_now = now + tz;
    let year = civil_year(local_now.div_euclid(86_400));
    let at = |y: i64| crate::timers::days_from_civil(y, month, day) * 86_400 + secs - tz;
    let mut ts = at(year);
    if ts > now + 86_400 {
        ts = at(year - 1);
    }
    Some(ts)
}

fn civil_year(days: i64) -> i64 {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    yoe + era * 400 + i64::from(month <= 2)
}

/// Lines of an auth log (their first 40 characters) from the last 24 hours.
pub fn count_recent(lines: &[String], now: i64, tz: i64) -> u64 {
    lines
        .iter()
        .filter_map(|l| parse_syslog_time(l, now, tz))
        .filter(|t| *t >= now - 86_400 && *t <= now + 300)
        .count() as u64
}

/// `updates_pending` from update-notifier's cached message.
pub fn updates_check(lines: Option<&Vec<String>>) -> SecurityCheck {
    let lines: Vec<&str> = lines
        .map(|l| l.iter().map(|x| x.trim()).collect())
        .unwrap_or_default();
    let number = |needle: &str| {
        lines
            .iter()
            .find(|l| l.contains(needle))
            .and_then(|l| l.split_whitespace().find_map(|w| w.parse::<u64>().ok()))
    };
    let total = number("can be applied");
    let security = number("security update");
    match (total, security) {
        (None, None) => check(
            "updates_pending",
            "unknown",
            "No cached update information on this server",
        ),
        (total, security) => {
            let total = total.unwrap_or(0);
            let security = security.unwrap_or(0);
            let status = if security > 0 { "warn" } else { "ok" };
            let detail = match (total, security) {
                (0, 0) => "No pending updates".to_owned(),
                (t, 0) => format!("{t} pending updates, none for security"),
                (t, s) => format!("{t} pending updates, {s} for security"),
            };
            check("updates_pending", status, &detail)
        }
    }
}

/// Members of the sudo, wheel and admin groups (`getent group` lines).
pub fn parse_admin_groups(lines: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in lines {
        let members = line.trim().splitn(4, ':').nth(3).unwrap_or("");
        for m in members.split(',').map(str::trim).filter(|m| !m.is_empty()) {
            if !out.iter().any(|x| x == m) {
                out.push(m.to_owned());
            }
        }
    }
    out
}

/// The summary from the script's sections and the two other reads.
pub fn build_linux_summary(
    text: &str,
    ports: Result<&ListeningPorts, &str>,
    firewall: Result<&FirewallStatus, &str>,
) -> Vec<SecurityCheck> {
    let s = sections(text);
    let empty = Vec::new();
    let get = |k: &str| s.get(k).unwrap_or(&empty);
    let mut checks = Vec::new();

    let reboot = get("reboot");
    let flag = first(&s, "reboot");
    checks.push(match flag {
        "yes" => {
            let pkgs: Vec<&str> = reboot
                .iter()
                .skip(1)
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect();
            let detail = if pkgs.is_empty() {
                "A restart is required to finish updates".to_owned()
            } else {
                format!("A restart is required by: {}", pkgs.join(", "))
            };
            reboot_check(Some(true), &detail)
        }
        "no" | "rc0" => reboot_check(Some(false), "No restart required"),
        "rc1" => reboot_check(
            Some(true),
            "A restart is required to finish updates (needs-restarting)",
        ),
        _ => reboot_check(None, "Not known on this system"),
    });

    checks.push(updates_check(s.get("updates")));

    let now: i64 = first(&s, "now").parse().unwrap_or(0);
    let tz = parse_tz_offset(first(&s, "tz")).unwrap_or(0);
    let journal = s
        .get("journal")
        .map(|_| first(&s, "journal").parse::<u64>().unwrap_or(0));
    let authlog =
        (s.contains_key("authlog") && now > 0).then(|| count_recent(get("authlog"), now, tz));
    let failed = match (journal, authlog) {
        (None, None) => None,
        (a, b) => Some(a.unwrap_or(0).max(b.unwrap_or(0))),
    };
    checks.push(failed_logins_check(
        failed,
        "Reading the login logs needs root or the adm group",
    ));

    checks.extend(ssh_checks(
        get("sshd"),
        get("sshcfg"),
        first(&s, "sshexists") == "yes",
        ssh_listening(ports.ok()),
    ));

    checks.push(local_admins_check(
        &parse_admin_groups(get("admins")),
        "No members in the sudo, wheel or admin groups (root only)",
    ));
    checks.push(firewall_check(firewall));
    checks.push(exposed_ports_check(ports));
    checks
}

/// The security summary of a Linux server.
pub async fn security_summary<S: Shell>(sh: &S) -> Result<SecuritySummary, String> {
    let ports = listening_ports(sh).await;
    let firewall = firewall_status(sh).await;
    let text = run(sh, SUMMARY, 60).await?;
    if !text.contains("@@priv") {
        return Err("The server did not answer the security check.".into());
    }
    Ok(summary(build_linux_summary(
        &text,
        ports.as_ref().map_err(String::as_str),
        firewall.as_ref().map_err(String::as_str),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    type Row = (
        String,
        String,
        u16,
        bool,
        Option<u32>,
        Option<String>,
        Option<String>,
    );

    fn lines(text: &str) -> Vec<String> {
        text.lines().map(str::to_owned).collect()
    }

    const TCP: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 21345 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000   112        0 22000 1 0000000000000000 100 0 0 10 0
   2: 0F02000A:0016 0202000A:D2C4 01 00000000:00000000 02:000A7B2F 00000000     0        0 33333 4 0000000000000000 20 4 29 10 -1
";
    const TCP6: &str = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000    33        0 24000 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000001000000:0277 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 24001 1 0000000000000000 100 0 0 10 0
";
    const UDP: &str = "   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  100: 3500007F:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000   101        0 19000 2 0000000000000000 0
  101: 00000000:0044 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 19001 2 0000000000000000 0
  102: 0F02000A:A1B2 08080808:0035 01 00000000:00000000 00:00000000 00000000  1000        0 19002 2 0000000000000000 0
";

    #[test]
    fn proc_net_addresses_are_decoded() {
        assert_eq!(decode_proc_address("0100007F").unwrap(), "127.0.0.1");
        assert_eq!(decode_proc_address("00000000").unwrap(), "0.0.0.0");
        assert_eq!(decode_proc_address("0F02000A").unwrap(), "10.0.2.15");
        assert_eq!(
            decode_proc_address("00000000000000000000000001000000").unwrap(),
            "::1"
        );
        assert_eq!(
            decode_proc_address("0000000000000000FFFF00000100007F").unwrap(),
            "::ffff:127.0.0.1"
        );
        assert_eq!(
            decode_proc_address("B80D0120000000000000000001000000").unwrap(),
            "2001:db8::1"
        );
        assert!(decode_proc_address("xyz").is_none());
        assert!(decode_proc_address("ÄÄÄÄ").is_none());
    }

    #[test]
    fn listening_and_bound_sockets_are_read() {
        let tcp = parse_proc_net(&lines(TCP), "tcp");
        assert_eq!(tcp.len(), 2, "established ones are left out: {tcp:?}");
        assert_eq!(tcp[0].address, "0.0.0.0");
        assert_eq!(tcp[0].port, 22);
        assert_eq!(tcp[0].inode, 21345);
        assert_eq!(tcp[1].port, 5432);
        assert_eq!(tcp[1].uid, Some(112));
        let udp = parse_proc_net(&lines(UDP), "udp");
        assert_eq!(
            udp.iter().map(|u| u.port).collect::<Vec<_>>(),
            vec![53, 68],
            "a connected UDP socket is left out"
        );
        assert_eq!(udp[0].address, "127.0.0.53");
    }

    #[test]
    fn ports_are_joined_with_their_processes() {
        let text = format!(
            "@@priv\n\n@@tcp\n{TCP}@@tcp6\n{TCP6}@@udp\n{UDP}@@udp6\n@@fds\n/proc/812/fd socket:[21345]\n/proc/900/fd socket:[21345]\n/proc/1200/fd socket:[24000]\n/proc/77/fd socket:[19000]\nbroken line\n@@ps\n  812 root     sshd\n 1200 www-data nginx: worker\n   77 systemd-resolve systemd-resolve\n@@passwd\nroot:0\npostgres:112\n"
        );
        let p = parse_listening_ports(&text);
        let summary: Vec<Row> = p
            .ports
            .iter()
            .map(|x| {
                (
                    x.proto.clone(),
                    x.address.clone(),
                    x.port,
                    x.exposed,
                    x.pid,
                    x.process.clone(),
                    x.user.clone(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    "tcp".into(),
                    "0.0.0.0".into(),
                    22,
                    true,
                    Some(812),
                    Some("sshd".into()),
                    Some("root".into())
                ),
                (
                    "udp".into(),
                    "127.0.0.53".into(),
                    53,
                    false,
                    Some(77),
                    Some("systemd-resolve".into()),
                    Some("systemd-resolve".into())
                ),
                (
                    "udp".into(),
                    "0.0.0.0".into(),
                    68,
                    true,
                    None,
                    None,
                    Some("root".into())
                ),
                (
                    "tcp".into(),
                    "::".into(),
                    80,
                    true,
                    Some(1200),
                    Some("nginx: worker".into()),
                    Some("www-data".into())
                ),
                (
                    "tcp".into(),
                    "::1".into(),
                    631,
                    false,
                    None,
                    None,
                    Some("root".into())
                ),
                (
                    "tcp".into(),
                    "127.0.0.1".into(),
                    5432,
                    false,
                    None,
                    None,
                    Some("postgres".into())
                ),
            ]
        );
        assert!(p.partial, "not root and some owners unknown");
        assert_eq!(p.note.as_deref(), Some(ROOT_NOTE));
        let json = serde_json::to_value(&p).unwrap();
        assert_eq!(json["ports"][0]["pid"], 812);
        assert_eq!(json["ports"][2]["pid"], serde_json::Value::Null);
        // As root nothing is partial even when a kernel socket has no process.
        let root = parse_listening_ports(&text.replace("@@priv\n\n", "@@priv\nroot\n"));
        assert!(!root.partial);
        assert!(serde_json::to_value(&root).unwrap().get("note").is_none());
    }

    #[test]
    fn the_list_is_capped_and_deduplicated() {
        let mut ports: Vec<ListeningPort> = (0..2500u16)
            .map(|i| port_entry("tcp", "0.0.0.0", 10000 + i, None, None, None))
            .collect();
        ports.push(port_entry(
            "tcp",
            "0.0.0.0",
            10000,
            Some(5),
            Some("x".into()),
            None,
        ));
        let p = finish_ports(ports, false, None);
        assert_eq!(p.ports.len(), MAX_PORTS);
        assert_eq!(p.ports[0].pid, Some(5), "the entry with a process is kept");
        assert_eq!(p.ports[1].port, 10001);
        assert!(p.partial);
        assert!(p.note.unwrap().contains("2000"));
    }

    #[test]
    fn loopback_is_not_exposed() {
        for a in [
            "127.0.0.1",
            "127.0.0.53",
            "::1",
            "[::1]",
            "::ffff:127.0.0.1",
            "localhost",
        ] {
            assert!(is_loopback_address(a), "{a}");
        }
        for a in ["0.0.0.0", "::", "10.0.0.5", "fe80::1%eth0", "*"] {
            assert!(!is_loopback_address(a), "{a}");
        }
    }

    #[test]
    fn ufw_is_read() {
        let out = lines("Status: active\nLogging: on (low)\nDefault: deny (incoming), allow (outgoing), disabled (routed)\nNew profiles: skip\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW IN    Anywhere\n80,443/tcp                 ALLOW IN    Anywhere\n22/tcp (v6)                ALLOW IN    Anywhere (v6)\n");
        assert_eq!(parse_ufw(&out), Some((true, Some("block".into()), 3)));
        let f = parse_firewall(&format!(
            "@@priv\nroot\n@@ufwconf\nENABLED=yes\ninstalled\n@@ufw\n{}\n",
            out.join("\n")
        ));
        assert_eq!(f.active, Some(true));
        assert_eq!(f.product.as_deref(), Some("ufw"));
        assert_eq!(f.rules, Some(3));
        assert_eq!(f.summary, "ufw active, incoming block by default, 3 rules");
        assert_eq!(
            f.profiles.unwrap()[0].default_inbound.as_deref(),
            Some("block")
        );
        // Without root the config file tells.
        let user = parse_firewall("@@priv\n\n@@ufwconf\nENABLED=yes\ninstalled\n");
        assert_eq!(user.active, Some(true));
        assert_eq!(user.rules, None);
        let off = parse_firewall("@@priv\n\n@@ufwconf\nENABLED=no\ninstalled\n");
        assert_eq!(off.active, None);
        assert_eq!(off.error.as_deref(), Some(FIREWALL_NEEDS_ROOT));
        assert_eq!(off.product.as_deref(), Some("ufw"));
        let inactive = parse_firewall(
            "@@priv\nroot\n@@ufwconf\nENABLED=no\ninstalled\n@@ufw\nStatus: inactive\n@@iptables\n-P INPUT ACCEPT\n-P FORWARD DROP\n-A FORWARD -j DOCKER-USER\n",
        );
        assert_eq!(inactive.active, Some(false));
        assert_eq!(inactive.summary, "ufw installed but inactive");
    }

    #[test]
    fn firewalld_nft_and_iptables_are_read() {
        let f = parse_firewall("@@priv\nroot\n@@fwdstate\nrunning\n@@fwdzone\npublic (active)\n  target: default\n  interfaces: eth0\n  services: dhcpv6-client ssh\n  ports: 8080/tcp\n  rich rules: \n\trule family=\"ipv4\" source address=\"10.0.0.0/8\" accept\n");
        assert_eq!(f.product.as_deref(), Some("firewalld"));
        assert_eq!(f.active, Some(true));
        assert_eq!(f.rules, Some(4));
        assert!(f.summary.contains("zone public"), "{}", f.summary);
        let user = parse_firewall("@@priv\n\n@@fwdstate\nrunning\n");
        assert_eq!(user.active, Some(true));
        assert_eq!(user.rules, None);

        let nft = lines("table inet filter {\n\tset blocked {\n\t\ttype ipv4_addr\n\t\telements = { 1.2.3.4, 5.6.7.8,\n\t\t\t     9.9.9.9 }\n\t}\n\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n\t\tct state established,related accept\n\t\tiif \"lo\" accept\n\t\ttcp dport { 22, 80, 443 } accept\n\t}\n\tchain forward {\n\t\ttype filter hook forward priority filter; policy accept;\n\t}\n}\ntable ip nat {\n\tchain POSTROUTING {\n\t\ttype nat hook postrouting priority srcnat; policy accept;\n\t\toifname \"eth0\" masquerade\n\t}\n}\n");
        assert_eq!(parse_nft(&nft), (4, true));
        let docker_only = lines("table ip filter {\n\tchain INPUT {\n\t\ttype filter hook input priority filter; policy accept;\n\t}\n\tchain FORWARD {\n\t\ttype filter hook forward priority filter; policy drop;\n\t\tcounter jump DOCKER-USER\n\t}\n}\n");
        assert_eq!(parse_nft(&docker_only), (1, false));
        let f = parse_firewall(&format!("@@priv\nsudo\n@@nft\n{}\n", nft.join("\n")));
        assert_eq!(f.product.as_deref(), Some("nftables"));
        assert_eq!(f.rules, Some(4));
        let f = parse_firewall(&format!(
            "@@priv\nroot\n@@nft\n{}\n@@iptables\n-P INPUT ACCEPT\n-A FORWARD -j DOCKER\n",
            docker_only.join("\n")
        ));
        assert_eq!(f.active, Some(false));
        assert_eq!(f.product.as_deref(), Some("nftables"));

        assert_eq!(
            parse_iptables(&lines("-P INPUT DROP\n-P FORWARD ACCEPT\n-N f2b\n-A INPUT -p tcp --dport 22 -j ACCEPT\n-A f2b -j RETURN\n")),
            (2, true)
        );
        let f =
            parse_firewall("@@priv\nroot\n@@iptables\n-P INPUT DROP\n-A INPUT -i lo -j ACCEPT\n");
        assert_eq!(f.product.as_deref(), Some("iptables"));
        assert_eq!(f.active, Some(true));
        assert_eq!(
            parse_firewall("@@priv\nroot\n").summary,
            "No firewall found"
        );
        let unknown = parse_firewall("@@priv\n\n");
        assert_eq!(unknown.active, None);
        assert_eq!(unknown.product, None);
    }

    #[test]
    fn syslog_times_are_read() {
        // 2026-12-12T12:00:00Z
        let now = crate::timers::days_from_civil(2026, 12, 12) * 86_400 + 12 * 3600;
        assert_eq!(
            parse_syslog_time(
                "2026-12-12T13:00:00.123456+03:00 web sshd[1]: Failed",
                now,
                0
            ),
            Some(now - 2 * 3600)
        );
        assert_eq!(
            parse_syslog_time("2026-12-12T11:00:00Z web", now, 0),
            Some(now - 3600)
        );
        assert_eq!(
            parse_syslog_time("Dec 12 14:00:00 web sshd[1]:", now, 3 * 3600),
            Some(now - 3600)
        );
        // A December line read on 1 January is last year's.
        let jan = crate::timers::days_from_civil(2027, 1, 1) * 86_400 + 3600;
        assert_eq!(
            parse_syslog_time("Dec 31 23:00:00 web", jan, 0),
            Some(jan - 2 * 3600)
        );
        assert_eq!(parse_syslog_time("garbage", now, 0), None);
        assert_eq!(parse_tz_offset("+0300"), Some(10_800));
        assert_eq!(parse_tz_offset("-05:30"), Some(-19_800));
        let auth = lines("Dec 12 11:30:00 web sshd[2]: Failed password for root\nDec 10 11:30:00 web sshd[2]: Failed password for root\nDec 12 09:00:00 web sshd[3]: Invalid user x\n");
        assert_eq!(count_recent(&auth, now, 0), 2);
    }

    #[test]
    fn ssh_settings_are_judged() {
        let t = ssh_checks(
            &lines("permitrootlogin yes\npasswordauthentication no\n"),
            &[],
            true,
            Some(true),
        );
        assert_eq!(t[0].status, "warn");
        assert_eq!(t[1].status, "ok");
        // Config files: drop-ins first, the first value wins, Match ends a file.
        let cfg = lines("/etc/ssh/sshd_config.d/50-cloud-init.conf:PasswordAuthentication yes\n/etc/ssh/sshd_config:PermitRootLogin no\n/etc/ssh/sshd_config:PasswordAuthentication no\n/etc/ssh/sshd_config:Match User backup\n/etc/ssh/sshd_config:  PermitRootLogin yes\n");
        let c = ssh_checks(&[], &cfg, true, None);
        assert_eq!(c[0].status, "ok", "{c:?}");
        assert_eq!(c[0].detail, "PermitRootLogin no");
        assert_eq!(c[1].status, "warn");
        let defaults = ssh_checks(&[], &[], true, Some(true));
        assert_eq!(defaults[0].status, "ok");
        assert_eq!(defaults[1].status, "warn");
        assert!(ssh_checks(&[], &[], false, None).is_empty());
        let off = ssh_checks(&[], &cfg, true, Some(false));
        assert!(off.iter().all(|c| c.status == "ok"));
    }

    #[test]
    fn checks_have_thresholds_and_short_details() {
        assert_eq!(failed_logins_check(Some(19), "").status, "ok");
        assert_eq!(failed_logins_check(Some(20), "").status, "warn");
        assert_eq!(failed_logins_check(Some(200), "").status, "critical");
        assert_eq!(failed_logins_check(None, "why").status, "unknown");
        let long = "x".repeat(1000);
        assert_eq!(
            check("firewall", "ok", &long).detail.chars().count(),
            MAX_DETAIL + 1
        );
        assert_eq!(check("firewall", "ok", "a\nb").detail, "a b");
        let names: Vec<String> = (0..25).map(|i| format!("u{i}")).collect();
        let a = local_admins_check(&names, "");
        assert!(a.detail.ends_with("(+5 more)"), "{}", a.detail);
        let many: Vec<ListeningPort> = (0..22u16)
            .map(|i| port_entry("tcp", "0.0.0.0", 1000 + i, None, Some("svc".into()), None))
            .chain([
                port_entry("tcp", "::", 1000, None, None, None),
                port_entry("tcp", "127.0.0.1", 9, None, None, None),
            ])
            .collect();
        let ports = finish_ports(many, false, None);
        let e = exposed_ports_check(Ok(&ports));
        assert_eq!(e.status, "warn");
        assert!(
            e.detail.starts_with("22 exposed ports: tcp/1000 svc, "),
            "{}",
            e.detail
        );
        assert!(e.detail.ends_with("(+12 more)"), "{}", e.detail);
        let few = finish_ports(
            vec![port_entry(
                "tcp",
                "0.0.0.0",
                22,
                Some(1),
                Some("sshd".into()),
                None,
            )],
            false,
            None,
        );
        assert_eq!(
            exposed_ports_check(Ok(&few)).detail,
            "1 exposed port: tcp/22 sshd"
        );
        assert_eq!(exposed_ports_check(Err("boom")).status, "unknown");
        let fw = FirewallStatus {
            active: Some(false),
            summary: "off".into(),
            ..Default::default()
        };
        assert_eq!(firewall_check(Ok(&fw)).status, "warn");
    }

    #[test]
    fn the_linux_summary_is_built_from_the_script() {
        let text = "@@priv\nroot\n@@now\n1797076800\n@@tz\n+0000\n@@reboot\nyes\nlinux-image-6.8.0-50-generic\n@@updates\n\n31 updates can be applied immediately.\n12 of these updates are standard security updates.\n@@sshd\npermitrootlogin without-password\npasswordauthentication no\n@@sshcfg\n@@sshexists\nyes\n@@admins\nsudo:x:27:alice,bob\nadmin:x:118:bob\n@@journal\n57\n";
        let ports = finish_ports(
            vec![port_entry(
                "tcp",
                "0.0.0.0",
                22,
                Some(1),
                Some("sshd".into()),
                None,
            )],
            false,
            None,
        );
        let fw = FirewallStatus {
            active: Some(true),
            product: Some("ufw".into()),
            summary: "ufw active".into(),
            ..Default::default()
        };
        let checks = build_linux_summary(text, Ok(&ports), Ok(&fw));
        let by: HashMap<&str, &SecurityCheck> = checks.iter().map(|c| (c.id.as_str(), c)).collect();
        assert_eq!(
            checks.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            CHECK_IDS
        );
        assert_eq!(by["reboot_required"].status, "warn");
        assert!(by["reboot_required"].detail.contains("linux-image"));
        assert_eq!(by["updates_pending"].status, "warn");
        assert_eq!(
            by["updates_pending"].detail,
            "31 pending updates, 12 for security"
        );
        assert_eq!(by["failed_logins_24h"].status, "warn");
        assert_eq!(by["ssh_root_login"].status, "ok");
        assert_eq!(by["ssh_password_auth"].status, "ok");
        assert_eq!(by["local_admins"].detail, "alice, bob");
        assert_eq!(by["firewall"].status, "ok");
        assert_eq!(by["exposed_ports"].status, "ok");
        let bare = build_linux_summary("@@priv\n\n@@now\n1\n", Err("no ports"), Err("no firewall"));
        let by: HashMap<&str, &SecurityCheck> = bare.iter().map(|c| (c.id.as_str(), c)).collect();
        assert_eq!(by["reboot_required"].status, "unknown");
        assert_eq!(by["updates_pending"].status, "unknown");
        assert_eq!(by["failed_logins_24h"].status, "unknown");
        assert!(!by.contains_key("ssh_root_login"));
        assert_eq!(by["firewall"].status, "unknown");
        assert_eq!(by["exposed_ports"].detail, "no ports");
        assert_eq!(
            updates_check(Some(&lines("0 updates can be applied immediately.\n"))).status,
            "ok"
        );
        let s = summary(bare);
        assert!(s.generated_at.ends_with('Z'));
        assert_eq!(
            serde_json::to_value(&s).unwrap()["generatedAt"],
            s.generated_at
        );
    }

    /// The scripts on this machine (no root needed): the shapes hold.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_scripts_run_here() {
        fn block_on<F: std::future::Future>(f: F) -> F::Output {
            let mut f = std::pin::pin!(f);
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            loop {
                if let std::task::Poll::Ready(v) = f.as_mut().poll(&mut cx) {
                    return v;
                }
            }
        }
        struct Here;
        impl Shell for Here {
            async fn run_script(&self, script: &str, _secs: u64) -> Result<String, String> {
                let out = std::process::Command::new("sh")
                    .arg("-c")
                    .arg(script)
                    .output()
                    .map_err(|e| e.to_string())?;
                Ok(String::from_utf8_lossy(&out.stdout).into_owned())
            }
        }
        let ports = block_on(listening_ports(&Here)).unwrap();
        assert!(ports.ports.windows(2).all(|w| w[0].port <= w[1].port));
        let fw = block_on(firewall_status(&Here)).unwrap();
        assert!(!fw.summary.is_empty());
        let s = block_on(security_summary(&Here)).unwrap();
        assert!(s.checks.iter().any(|c| c.id == "exposed_ports"), "{s:?}");
        assert!(s.checks.iter().any(|c| c.id == "firewall"));
    }
}
