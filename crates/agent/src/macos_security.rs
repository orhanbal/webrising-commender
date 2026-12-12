//! macOS half of `listening_ports`, `firewall_status` and
//! `security_summary`, in the shapes of `wc_server::security` (the Linux
//! half).
//!
//! - Ports: `lsof -nP +c 0 -iTCP -sTCP:LISTEN` and `lsof -nP +c 0 -iUDP`
//!   (bound UDP sockets, connected ones left out). lsof shows other users'
//!   sockets only to root, so it runs as root when the agent is root or has
//!   sudo without a password; otherwise the list is partial.
//! - Firewall: the application firewall (`socketfilterfw --getglobalstate`,
//!   `--getstealthmode`) and, as root, pf (`pfctl -s info`, `-s rules`).
//! - Summary: SSH root and password login (the sshd config files), the
//!   admin group (`dscl`), the firewall and the exposed ports. Updates
//!   (`softwareupdate -l` is slow) and failed logins are not read: unknown.
//!
//! Every command is an argument vector from a fixed path, never a shell
//! line. Parsing is plain code, compiled and tested on every OS; only the
//! process part is macOS-only.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use wc_server::{
    exposed_ports_check, finish_ports, firewall_check, local_admins_check, port_entry,
    security_check, ssh_checks, ssh_listening, FirewallStatus, ListeningPort, ListeningPorts,
    SecurityCheck, ROOT_NOTE,
};

pub const LSOF: &str = "/usr/sbin/lsof";
pub const SOCKETFILTERFW: &str = "/usr/libexec/ApplicationFirewall/socketfilterfw";
pub const PFCTL: &str = "/sbin/pfctl";
pub const DSCL: &str = "/usr/bin/dscl";
pub const SSHD_CONFIG: &str = "/etc/ssh/sshd_config";
pub const SSHD_CONFIG_DIR: &str = "/etc/ssh/sshd_config.d";

/// lsof's escapes in a command name (`\x20` for a space).
fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("\\x") {
        out.push_str(&rest[..at]);
        let hex = rest.get(at + 2..at + 4);
        match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(b) if b.is_ascii() => {
                out.push(b as char);
                rest = &rest[at + 4..];
            }
            _ => {
                out.push_str("\\x");
                rest = &rest[at + 2..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The listening (TCP) or bound (UDP) sockets of `lsof -nP` output.
pub fn parse_lsof(text: &str) -> Vec<ListeningPort> {
    let mut out = Vec::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 9 || f[0] == "COMMAND" {
            continue;
        }
        let Some(node) = f.iter().position(|t| *t == "TCP" || *t == "UDP") else {
            continue;
        };
        let Some(name) = f.get(node + 1) else {
            continue;
        };
        let proto = if f[node] == "TCP" { "tcp" } else { "udp" };
        if name.contains("->") {
            continue;
        }
        if proto == "tcp" && f.get(node + 2).is_some_and(|s| *s != "(LISTEN)") {
            continue;
        }
        let Some((host, port)) = name.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let v6 = f.contains(&"IPv6");
        let address = match host.trim_start_matches('[').trim_end_matches(']') {
            "*" if v6 => "::".to_owned(),
            "*" => "0.0.0.0".to_owned(),
            h => h.to_owned(),
        };
        out.push(port_entry(
            proto,
            &address,
            port,
            f[1].parse().ok(),
            Some(unescape(f[0])),
            Some(f[2].to_owned()),
        ));
    }
    out
}

pub fn ports_from_lsof(tcp: &str, udp: &str, as_root: bool) -> ListeningPorts {
    let mut ports = parse_lsof(tcp);
    ports.extend(parse_lsof(udp));
    finish_ports(ports, !as_root, (!as_root).then(|| ROOT_NOTE.to_owned()))
}

/// `socketfilterfw --getglobalstate`: Some(on), and whether it blocks all
/// incoming connections (state 2).
pub fn parse_alf_state(text: &str) -> Option<(bool, bool)> {
    let t = text.to_ascii_lowercase();
    if t.contains("state = 2") || t.contains("blocking all") {
        return Some((true, true));
    }
    if t.contains("state = 1") || t.contains("is enabled") {
        return Some((true, false));
    }
    if t.contains("state = 0") || t.contains("is disabled") {
        return Some((false, false));
    }
    None
}

pub fn parse_stealth(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("enabled") || t.contains("is on")
}

/// `pfctl -s info`: Some(enabled).
pub fn parse_pf_info(text: &str) -> Option<bool> {
    let status = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("Status:"))?;
    Some(status.trim_start().starts_with("Enabled"))
}

/// `pfctl -s rules`: the rules besides Apple's anchors and scrub rules.
pub fn count_pf_rules(text: &str) -> u64 {
    text.lines()
        .map(str::trim)
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("scrub-anchor")
                && !l.starts_with("anchor")
                && !l.starts_with("nat-anchor")
                && !l.starts_with("rdr-anchor")
                && !l.starts_with("dummynet-anchor")
                && !l.starts_with("load anchor")
        })
        .count() as u64
}

/// The firewall from the application firewall's answers and, when read
/// (root), pf's.
pub fn build_firewall(
    global: Option<&str>,
    stealth: Option<&str>,
    pf_info: Option<&str>,
    pf_rules: Option<&str>,
) -> FirewallStatus {
    let alf = global.and_then(parse_alf_state);
    let pf = pf_info.and_then(parse_pf_info);
    let pf_count = pf_rules.map(count_pf_rules);
    match alf {
        Some((true, block_all)) => {
            let mut summary = "Application firewall on".to_owned();
            if block_all {
                summary.push_str(", blocking all incoming connections");
            }
            if stealth.is_some_and(parse_stealth) {
                summary.push_str(", stealth mode on");
            }
            if pf == Some(true) {
                summary.push_str(&format!(
                    "; pf enabled with {} rules",
                    pf_count.unwrap_or(0)
                ));
            }
            FirewallStatus {
                active: Some(true),
                product: Some("macos-alf".into()),
                summary,
                rules: pf_count.filter(|_| pf == Some(true)),
                ..Default::default()
            }
        }
        _ if pf == Some(true) && pf_count.unwrap_or(0) > 0 => FirewallStatus {
            active: Some(true),
            product: Some("pf".into()),
            summary: format!(
                "pf enabled with {} rules; application firewall off",
                pf_count.unwrap_or(0)
            ),
            rules: pf_count,
            ..Default::default()
        },
        Some((false, _)) => FirewallStatus {
            active: Some(false),
            product: Some("macos-alf".into()),
            summary: "Application firewall off".into(),
            ..Default::default()
        },
        None => FirewallStatus {
            active: None,
            product: Some("macos-alf".into()),
            summary: "Firewall state unknown".into(),
            error: Some(
                global
                    .map(wc_server::clip_detail)
                    .filter(|g| !g.is_empty())
                    .unwrap_or_else(|| "socketfilterfw did not answer".into()),
            ),
            ..Default::default()
        },
    }
}

/// `dscl . -read /Groups/admin GroupMembership`.
pub fn parse_dscl_members(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let rest = line.trim().strip_prefix("GroupMembership:").unwrap_or(
            if out.is_empty() && !line.contains(':') {
                line
            } else {
                ""
            },
        );
        for m in rest.split_whitespace() {
            if !out.iter().any(|x| x == m) {
                out.push(m.to_owned());
            }
        }
    }
    out
}

/// sshd config files as `grep -H` would print the lines that matter
/// (`file:line`), the drop-ins first.
pub fn sshd_config_lines(files: &[(String, String)]) -> Vec<String> {
    let mut out = Vec::new();
    for (file, text) in files {
        for line in text.lines() {
            let t = line.trim_start().to_ascii_lowercase();
            if ["permitrootlogin", "passwordauthentication", "match"]
                .iter()
                .any(|k| {
                    t.starts_with(k)
                        && t[k.len()..]
                            .chars()
                            .next()
                            .is_some_and(|c| c.is_whitespace() || c == '=')
                })
            {
                out.push(format!("{file}:{line}"));
            }
        }
    }
    out
}

pub fn build_summary(
    ports: Result<&ListeningPorts, &str>,
    firewall: &FirewallStatus,
    sshd_files: &[(String, String)],
    admins: Result<Vec<String>, String>,
) -> Vec<SecurityCheck> {
    let mut checks = vec![
        security_check(
            "updates_pending",
            "unknown",
            "Not checked on macOS (softwareupdate -l is slow); see System Settings → Software Update",
        ),
        security_check(
            "failed_logins_24h",
            "unknown",
            "Not read on macOS",
        ),
    ];
    let exists = sshd_files.iter().any(|(f, _)| f == SSHD_CONFIG);
    checks.extend(ssh_checks(
        &[],
        &sshd_config_lines(sshd_files),
        exists,
        ssh_listening(ports.ok()),
    ));
    checks.push(match admins {
        Ok(names) => local_admins_check(&names, "No members in the admin group"),
        Err(e) => security_check("local_admins", "unknown", &e),
    });
    checks.push(firewall_check(Ok(firewall)));
    checks.push(exposed_ports_check(ports));
    checks
}

#[cfg(target_os = "macos")]
async fn as_root(
    program: &str,
    args: &[&str],
    secs: u64,
) -> Result<(bool, String, String), String> {
    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
    if crate::privilege::agent_is_root() {
        return crate::macos_services::run(program, &args, secs).await;
    }
    let mut full = vec!["-n".to_owned(), "--".to_owned(), program.to_owned()];
    full.extend(args);
    crate::macos_services::run(crate::privilege::sudo_program(), &full, secs).await
}

const LSOF_TCP: [&str; 5] = ["-nP", "+c", "0", "-iTCP", "-sTCP:LISTEN"];
const LSOF_UDP: [&str; 4] = ["-nP", "+c", "0", "-iUDP"];

#[cfg(target_os = "macos")]
pub async fn listening_ports() -> Result<ListeningPorts, String> {
    let root = !crate::macos_services::privilege().await.is_empty();
    let read = |args: &'static [&'static str]| async move {
        if root {
            as_root(LSOF, args, 30).await
        } else {
            let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
            crate::macos_services::run(LSOF, &args, 30).await
        }
    };
    let (tcp, udp) = tokio::join!(read(&LSOF_TCP), read(&LSOF_UDP));
    // lsof exits 1 when it finds nothing: only a failure to start counts.
    let (_, tcp, _) = tcp?;
    let (_, udp, _) = udp?;
    Ok(ports_from_lsof(&tcp, &udp, root))
}

#[cfg(target_os = "macos")]
pub async fn firewall_status() -> FirewallStatus {
    let text = |r: Result<(bool, String, String), String>| match r {
        Ok((_, out, err)) => Some(if out.trim().is_empty() { err } else { out }),
        Err(e) => Some(e),
    };
    let global = text(
        crate::macos_services::run(SOCKETFILTERFW, &["--getglobalstate".to_owned()], 15).await,
    );
    let stealth = text(
        crate::macos_services::run(SOCKETFILTERFW, &["--getstealthmode".to_owned()], 15).await,
    );
    let root = !crate::macos_services::privilege().await.is_empty();
    let (pf_info, pf_rules) = if root {
        let info = as_root(PFCTL, &["-s", "info"], 15).await.ok().map(|r| r.1);
        let rules = as_root(PFCTL, &["-s", "rules"], 15).await.ok().map(|r| r.1);
        (info, rules)
    } else {
        (None, None)
    };
    build_firewall(
        global.as_deref(),
        stealth.as_deref(),
        pf_info.as_deref(),
        pf_rules.as_deref(),
    )
}

#[cfg(target_os = "macos")]
async fn sshd_files() -> Vec<(String, String)> {
    let mut files = Vec::new();
    if let Ok(mut dir) = tokio::fs::read_dir(SSHD_CONFIG_DIR).await {
        let mut names = Vec::new();
        while let Ok(Some(entry)) = dir.next_entry().await {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "conf") {
                names.push(path);
            }
        }
        names.sort();
        for path in names {
            if let Ok(text) = tokio::fs::read_to_string(&path).await {
                files.push((path.to_string_lossy().into_owned(), text));
            }
        }
    }
    if let Ok(text) = tokio::fs::read_to_string(SSHD_CONFIG).await {
        files.push((SSHD_CONFIG.to_owned(), text));
    }
    files
}

#[cfg(target_os = "macos")]
pub async fn security_summary() -> wc_server::SecuritySummary {
    let (ports, firewall, files) = tokio::join!(listening_ports(), firewall_status(), sshd_files());
    let admins = crate::macos_services::run(
        DSCL,
        &[
            ".".to_owned(),
            "-read".to_owned(),
            "/Groups/admin".to_owned(),
            "GroupMembership".to_owned(),
        ],
        15,
    )
    .await
    .map(|(_, out, _)| parse_dscl_members(&out));
    wc_server::security_summary_of(build_summary(
        ports.as_ref().map_err(String::as_str),
        &firewall,
        &files,
        admins,
    ))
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

    const TCP: &str = "COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
launchd       1   root   42u  IPv6 0x1f2e3d4c5b6a7980      0t0  TCP *:22 (LISTEN)
launchd       1   root   43u  IPv4 0x1f2e3d4c5b6a7981      0t0  TCP *:22 (LISTEN)
rapportd    512  alice    4u  IPv4 0x1f2e3d4c5b6a7982      0t0  TCP *:49152 (LISTEN)
ControlCenter 600 alice   9u  IPv6 0x1f2e3d4c5b6a7983      0t0  TCP [::1]:7000 (LISTEN)
postgres    700  alice    7u  IPv4 0x1f2e3d4c5b6a7984      0t0  TCP 127.0.0.1:5432 (LISTEN)
Google\\x20Chrome 800 alice 30u IPv4 0x1f2e3d4c5b6a7985 0t0 TCP 10.0.0.5:51000->1.2.3.4:443 (ESTABLISHED)
";
    const UDP: &str = "COMMAND     PID   USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
mDNSResponder 300 _mdnsresponder 6u IPv4 0x1f2e3d4c5b6a7990 0t0 UDP *:5353
mDNSResponder 300 _mdnsresponder 7u IPv6 0x1f2e3d4c5b6a7991 0t0 UDP *:5353
Spotify     900  alice   80u  IPv4 0x1f2e3d4c5b6a7992      0t0  UDP 192.168.1.5:60000->1.2.3.4:4070
rapportd    512  alice    5u  IPv4 0x1f2e3d4c5b6a7993      0t0  UDP *:*
";

    #[test]
    fn lsof_is_read() {
        let p = ports_from_lsof(TCP, UDP, true);
        let got: Vec<Row> = p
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
            got,
            vec![
                (
                    "tcp".into(),
                    "0.0.0.0".into(),
                    22,
                    true,
                    Some(1),
                    Some("launchd".into()),
                    Some("root".into())
                ),
                (
                    "tcp".into(),
                    "::".into(),
                    22,
                    true,
                    Some(1),
                    Some("launchd".into()),
                    Some("root".into())
                ),
                (
                    "udp".into(),
                    "0.0.0.0".into(),
                    5353,
                    true,
                    Some(300),
                    Some("mDNSResponder".into()),
                    Some("_mdnsresponder".into())
                ),
                (
                    "udp".into(),
                    "::".into(),
                    5353,
                    true,
                    Some(300),
                    Some("mDNSResponder".into()),
                    Some("_mdnsresponder".into())
                ),
                (
                    "tcp".into(),
                    "127.0.0.1".into(),
                    5432,
                    false,
                    Some(700),
                    Some("postgres".into()),
                    Some("alice".into())
                ),
                (
                    "tcp".into(),
                    "::1".into(),
                    7000,
                    false,
                    Some(600),
                    Some("ControlCenter".into()),
                    Some("alice".into())
                ),
                (
                    "tcp".into(),
                    "0.0.0.0".into(),
                    49152,
                    true,
                    Some(512),
                    Some("rapportd".into()),
                    Some("alice".into())
                ),
            ]
        );
        assert!(!p.partial);
        let user = ports_from_lsof(TCP, "", false);
        assert!(user.partial);
        assert_eq!(user.note.as_deref(), Some(ROOT_NOTE));
        assert_eq!(
            unescape("Google\\x20Chrome\\x20Helper"),
            "Google Chrome Helper"
        );
        assert_eq!(unescape("odd\\xZZ"), "odd\\xZZ");
    }

    #[test]
    fn the_firewall_is_read() {
        assert_eq!(
            parse_alf_state("Firewall is enabled. (State = 1)"),
            Some((true, false))
        );
        assert_eq!(
            parse_alf_state("Firewall is disabled. (State = 0)"),
            Some((false, false))
        );
        assert_eq!(
            parse_alf_state(
                "Firewall is blocking all non-essential incoming connections. (State = 2)"
            ),
            Some((true, true))
        );
        assert_eq!(parse_alf_state("command not found"), None);
        let f = build_firewall(
            Some("Firewall is enabled. (State = 1)"),
            Some("Firewall stealth mode is on"),
            None,
            None,
        );
        assert_eq!(f.active, Some(true));
        assert_eq!(f.product.as_deref(), Some("macos-alf"));
        assert_eq!(f.summary, "Application firewall on, stealth mode on");
        let pf = build_firewall(
            Some("Firewall is disabled. (State = 0)"),
            Some("Firewall stealth mode is off"),
            Some("Status: Enabled for 0 days 01:02:03           Debug: Urgent\n"),
            Some("scrub-anchor \"com.apple/*\" all fragment reassemble\nanchor \"com.apple/*\" all\nblock drop in quick proto tcp from any to any port = 23\n"),
        );
        assert_eq!(pf.product.as_deref(), Some("pf"));
        assert_eq!(pf.rules, Some(1));
        let off = build_firewall(
            Some("Firewall is disabled. (State = 0)"),
            None,
            Some("Status: Disabled"),
            Some(""),
        );
        assert_eq!(off.active, Some(false));
        assert_eq!(firewall_check(Ok(&off)).status, "warn");
        let unknown = build_firewall(None, None, None, None);
        assert_eq!(unknown.active, None);
        assert_eq!(
            unknown.error.as_deref(),
            Some("socketfilterfw did not answer")
        );
    }

    #[test]
    fn the_summary_is_built() {
        let ports = ports_from_lsof(TCP, UDP, true);
        let fw = build_firewall(Some("Firewall is enabled. (State = 1)"), None, None, None);
        let files = vec![
            ("/etc/ssh/sshd_config.d/100-macos.conf".to_owned(), "PasswordAuthentication no\nKbdInteractiveAuthentication no\n".to_owned()),
            (SSHD_CONFIG.to_owned(), "#PermitRootLogin prohibit-password\nPermitRootLogin yes\nMatch User x\n  PasswordAuthentication yes\n".to_owned()),
        ];
        let admins = Ok(parse_dscl_members("GroupMembership: root alice\n"));
        let checks = build_summary(Ok(&ports), &fw, &files, admins);
        let ids: Vec<&str> = checks.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "updates_pending",
                "failed_logins_24h",
                "ssh_root_login",
                "ssh_password_auth",
                "local_admins",
                "firewall",
                "exposed_ports"
            ]
        );
        assert_eq!(checks[2].status, "warn", "{:?}", checks[2]);
        assert_eq!(checks[3].status, "ok");
        assert_eq!(checks[4].detail, "root, alice");
        assert_eq!(checks[5].status, "ok");
        assert_eq!(
            checks[6].detail,
            "3 exposed ports: tcp/22 launchd, udp/5353 mDNSResponder, tcp/49152 rapportd"
        );
        // Remote Login off: nothing listens on 22.
        let quiet = ports_from_lsof("", "", true);
        let off = build_summary(Ok(&quiet), &fw, &files, Err("dscl failed".into()));
        assert!(off
            .iter()
            .filter(|c| c.id.starts_with("ssh_"))
            .all(|c| c.status == "ok"));
        assert_eq!(
            off.iter().find(|c| c.id == "local_admins").unwrap().status,
            "unknown"
        );
        assert!(build_summary(Ok(&quiet), &fw, &[], Ok(vec![]))
            .iter()
            .all(|c| !c.id.starts_with("ssh_")));
    }
}
