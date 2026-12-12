//! Windows half of `listening_ports`, `firewall_status` and
//! `security_summary`, in the shapes of `wc_server::security` (the Linux
//! half), so the apps' Ağ ve güvenlik screen and the MCP tools read every
//! platform the same way.
//!
//! - Ports: `Get-NetTCPConnection -State Listen` and `Get-NetUDPEndpoint`,
//!   the owning process's name from `Get-Process` (the user is not read).
//! - Firewall: `Get-NetFirewallProfile` (Domain, Private, Public: enabled
//!   and the default inbound action) and the enabled inbound rules.
//! - Summary: pending reboot (Component Based Servicing and Windows Update
//!   keys), failed logons in 24 hours (Security log event 4625, needs
//!   administrator), the Administrators group (by its SID), the firewall
//!   and the exposed ports. Updates are not checked here (unknown).
//!
//! PowerShell runs the fixed scripts below through `windows_services`
//! (no request values reach them). Parsing is plain code, compiled and
//! tested on every OS; only the process part is Windows-only.
#![cfg_attr(not(windows), allow(dead_code))]

use serde::Deserialize;
use serde_json::Value;
use wc_server::{
    exposed_ports_check, failed_logins_check, finish_ports, firewall_check, local_admins_check,
    port_entry, reboot_check, security_check, FirewallProfile, FirewallStatus, ListeningPorts,
    SecurityCheck, ROOT_NOTE,
};

use crate::windows_services::{json_items, parse_script_output};

/// Failed logons counted at most.
pub const MAX_FAILED_EVENTS: u64 = 5000;

pub const PORTS_SCRIPT: &str = r#"$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$names = @{}
foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) { $names[[int]$p.Id] = [string]$p.ProcessName }
$tcp = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ a = [string]$_.LocalAddress; p = [int]$_.LocalPort; pid = [int]$_.OwningProcess; n = $names[[int]$_.OwningProcess] } })
$udp = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ a = [string]$_.LocalAddress; p = [int]$_.LocalPort; pid = [int]$_.OwningProcess; n = $names[[int]$_.OwningProcess] } })
[pscustomobject]@{ admin = $admin; tcp = $tcp; udp = $udp } | ConvertTo-Json -Compress -Depth 4
"#;

pub const FIREWALL_SCRIPT: &str = r#"$profiles = @(Get-NetFirewallProfile -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ name = [string]$_.Name; enabled = [string]$_.Enabled; inbound = [string]$_.DefaultInboundAction } })
$rules = $null
try { $rules = @(Get-NetFirewallRule -Enabled True -Direction Inbound -ErrorAction Stop).Count } catch {}
[pscustomobject]@{ profiles = $profiles; rules = $rules } | ConvertTo-Json -Compress -Depth 4
"#;

pub const SUMMARY_SCRIPT: &str = r#"$reboot = @()
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') { $reboot += 'Component Based Servicing' }
if (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') { $reboot += 'Windows Update' }
$failed = $null
$failedError = ''
try {
  $failed = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 4625; StartTime = (Get-Date).AddDays(-1) } -MaxEvents 5000 -ErrorAction Stop).Count
} catch {
  if ([string]$_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $failed = 0 } else { $failedError = [string]$_.Exception.Message }
}
$admins = @()
$adminsError = ''
try {
  $admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { [string]$_.Name })
} catch {
  try {
    $g = (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')).Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
    $admins = @(([ADSI]('WinNT://./' + $g + ',group')).psbase.Invoke('Members') | ForEach-Object { [string]$_.GetType().InvokeMember('Name', 'GetProperty', $null, $_, $null) })
  } catch { $adminsError = [string]$_.Exception.Message }
}
[pscustomobject]@{ reboot = @($reboot); failed = $failed; failedError = $failedError; admins = @($admins); adminsError = $adminsError } | ConvertTo-Json -Compress -Depth 4
"#;

#[derive(Deserialize)]
struct Socket {
    a: Option<String>,
    p: Option<u32>,
    pid: Option<u32>,
    n: Option<String>,
}

fn sockets(value: Option<Value>) -> Vec<Socket> {
    value
        .map(json_items)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect()
}

/// The ports script's output.
pub fn parse_ports(stdout: &str) -> Result<ListeningPorts, String> {
    let mut v = parse_script_output(stdout)?;
    let admin = v.get("admin").and_then(Value::as_bool).unwrap_or(false);
    let mut ports = Vec::new();
    for proto in ["tcp", "udp"] {
        for s in sockets(v.get_mut(proto).map(Value::take)) {
            let (Some(address), Some(port)) = (s.a, s.p.and_then(|p| u16::try_from(p).ok())) else {
                continue;
            };
            if port == 0 {
                continue;
            }
            // PID 0 is the idle process: no owner.
            let pid = s.pid.filter(|p| *p != 0);
            let process = pid.and(s.n).filter(|n| !n.is_empty());
            ports.push(port_entry(proto, address.trim(), port, pid, process, None));
        }
    }
    let partial = !admin && ports.iter().any(|p| p.process.is_none());
    Ok(finish_ports(
        ports,
        partial,
        partial.then(|| ROOT_NOTE.replace("root", "administrator")),
    ))
}

/// The firewall script's output.
pub fn parse_firewall(stdout: &str) -> Result<FirewallStatus, String> {
    let mut v = parse_script_output(stdout)?;
    let profiles: Vec<FirewallProfile> = json_items(
        v.get_mut("profiles")
            .map(Value::take)
            .unwrap_or(Value::Null),
    )
    .into_iter()
    .filter_map(|p| {
        let name = p.get("name")?.as_str()?.to_owned();
        let enabled = p.get("enabled").and_then(Value::as_str).unwrap_or("");
        let inbound = p.get("inbound").and_then(Value::as_str).unwrap_or("");
        Some(FirewallProfile {
            name,
            enabled: enabled.eq_ignore_ascii_case("true") || enabled == "1",
            // NotConfigured falls back to Windows' default: block.
            default_inbound: Some(
                if inbound.eq_ignore_ascii_case("allow") {
                    "allow"
                } else {
                    "block"
                }
                .to_owned(),
            ),
        })
    })
    .collect();
    if profiles.is_empty() {
        return Err("Windows did not list any firewall profile".into());
    }
    let on: Vec<&str> = profiles
        .iter()
        .filter(|p| p.enabled)
        .map(|p| p.name.as_str())
        .collect();
    let off: Vec<&str> = profiles
        .iter()
        .filter(|p| !p.enabled)
        .map(|p| p.name.as_str())
        .collect();
    let summary = if off.is_empty() {
        format!("Windows Firewall on ({})", on.join(", "))
    } else if on.is_empty() {
        "Windows Firewall off for every profile".to_owned()
    } else {
        format!(
            "Windows Firewall off for {}; on for {}",
            off.join(", "),
            on.join(", ")
        )
    };
    let rules = v.get("rules").and_then(Value::as_u64);
    Ok(FirewallStatus {
        active: Some(!on.is_empty()),
        product: Some("windows".into()),
        summary,
        profiles: Some(profiles),
        rules,
        error: None,
    })
}

/// The firewall check: a profile switched off is a warning too.
pub fn windows_firewall_check(firewall: Result<&FirewallStatus, &str>) -> SecurityCheck {
    let mut c = firewall_check(firewall);
    if let Ok(f) = firewall {
        if f.profiles
            .as_ref()
            .is_some_and(|p| p.iter().any(|p| !p.enabled))
        {
            c.status = "warn".into();
        }
    }
    c
}

/// The checks from the summary script's output and the two other reads.
pub fn build_summary(
    stdout: Result<&str, &str>,
    ports: Result<&ListeningPorts, &str>,
    firewall: Result<&FirewallStatus, &str>,
) -> Vec<SecurityCheck> {
    let parsed = stdout.map_err(str::to_owned).and_then(parse_script_output);
    let mut checks = Vec::new();
    match &parsed {
        Ok(v) => {
            let reboot: Vec<String> = json_items(v.get("reboot").cloned().unwrap_or(Value::Null))
                .into_iter()
                .filter_map(|r| r.as_str().map(str::to_owned))
                .collect();
            checks.push(if reboot.is_empty() {
                reboot_check(Some(false), "No restart pending")
            } else {
                reboot_check(
                    Some(true),
                    &format!("A restart is pending ({})", reboot.join(", ")),
                )
            });
        }
        Err(e) => checks.push(reboot_check(None, e)),
    }
    checks.push(security_check(
        "updates_pending",
        "unknown",
        "Not checked on Windows (see Windows Update)",
    ));
    match &parsed {
        Ok(v) => {
            let failed = v.get("failed").and_then(Value::as_u64);
            let mut c =
                failed_logins_check(failed, "Reading the Security event log needs administrator");
            if failed == Some(MAX_FAILED_EVENTS) {
                c.detail =
                    format!("At least {MAX_FAILED_EVENTS} failed logins in the last 24 hours");
            }
            checks.push(c);
            let admins: Vec<String> = json_items(v.get("admins").cloned().unwrap_or(Value::Null))
                .into_iter()
                .filter_map(|r| r.as_str().map(str::to_owned))
                .filter(|n| !n.is_empty())
                .collect();
            let error = v.get("adminsError").and_then(Value::as_str).unwrap_or("");
            checks.push(if admins.is_empty() && !error.is_empty() {
                security_check("local_admins", "unknown", error)
            } else {
                local_admins_check(&admins, "No members in the Administrators group")
            });
        }
        Err(e) => {
            checks.push(failed_logins_check(None, e));
            checks.push(security_check("local_admins", "unknown", e));
        }
    }
    checks.push(windows_firewall_check(firewall));
    checks.push(exposed_ports_check(ports));
    checks
}

#[cfg(windows)]
pub async fn listening_ports() -> Result<ListeningPorts, String> {
    parse_ports(&crate::windows_services::powershell(PORTS_SCRIPT, &[], 60).await?)
}

#[cfg(windows)]
pub async fn firewall_status() -> Result<FirewallStatus, String> {
    parse_firewall(&crate::windows_services::powershell(FIREWALL_SCRIPT, &[], 60).await?)
}

#[cfg(windows)]
pub async fn security_summary() -> wc_server::SecuritySummary {
    let (ports, firewall, out) = tokio::join!(
        listening_ports(),
        firewall_status(),
        crate::windows_services::powershell(SUMMARY_SCRIPT, &[], 90)
    );
    wc_server::security_summary_of(build_summary(
        out.as_deref().map_err(String::as_str),
        ports.as_ref().map_err(String::as_str),
        firewall.as_ref().map_err(String::as_str),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    type Row = (String, String, u16, bool, Option<u32>, Option<String>);

    #[test]
    fn ports_are_read_from_powershell() {
        let out = r#"{"admin":false,"tcp":[{"a":"0.0.0.0","p":135,"pid":1012,"n":"svchost"},{"a":"::","p":445,"pid":4,"n":"System"},{"a":"127.0.0.1","p":5939,"pid":3300,"n":null},{"a":"0.0.0.0","p":135,"pid":1012,"n":"svchost"}],"udp":{"a":"0.0.0.0","p":5353,"pid":2200,"n":"chrome"}}"#;
        let p = parse_ports(out).unwrap();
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
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (
                    "tcp".into(),
                    "0.0.0.0".into(),
                    135,
                    true,
                    Some(1012),
                    Some("svchost".into())
                ),
                (
                    "tcp".into(),
                    "::".into(),
                    445,
                    true,
                    Some(4),
                    Some("System".into())
                ),
                (
                    "udp".into(),
                    "0.0.0.0".into(),
                    5353,
                    true,
                    Some(2200),
                    Some("chrome".into())
                ),
                (
                    "tcp".into(),
                    "127.0.0.1".into(),
                    5939,
                    false,
                    Some(3300),
                    None
                ),
            ]
        );
        assert!(p.partial);
        assert_eq!(
            p.note.as_deref(),
            Some("run as administrator to see all processes")
        );
        // PowerShell 5.1's {"value": [...], "Count": n} wrapping, as admin.
        let wrapped = r#"{"admin":true,"tcp":{"value":[{"a":"::1","p":8080,"pid":0,"n":"Idle"}],"Count":1},"udp":null}"#;
        let p = parse_ports(wrapped).unwrap();
        assert_eq!(p.ports.len(), 1);
        assert_eq!(p.ports[0].pid, None);
        assert!(!p.partial);
        assert!(parse_ports(r#"{"error":"Access denied"}"#)
            .unwrap_err()
            .contains("Access denied"));
    }

    #[test]
    fn firewall_profiles_are_read() {
        let out = r#"{"profiles":[{"name":"Domain","enabled":"True","inbound":"NotConfigured"},{"name":"Private","enabled":"True","inbound":"Block"},{"name":"Public","enabled":"False","inbound":"Allow"}],"rules":143}"#;
        let f = parse_firewall(out).unwrap();
        assert_eq!(f.active, Some(true));
        assert_eq!(f.product.as_deref(), Some("windows"));
        assert_eq!(f.rules, Some(143));
        assert_eq!(
            f.summary,
            "Windows Firewall off for Public; on for Domain, Private"
        );
        let profiles = f.profiles.clone().unwrap();
        assert_eq!(profiles[0].default_inbound.as_deref(), Some("block"));
        assert_eq!(profiles[2].default_inbound.as_deref(), Some("allow"));
        assert!(!profiles[2].enabled);
        assert_eq!(windows_firewall_check(Ok(&f)).status, "warn");
        let json = serde_json::to_value(&f).unwrap();
        assert_eq!(json["profiles"][0]["defaultInbound"], "block");
        let on = parse_firewall(
            r#"{"profiles":{"name":"Public","enabled":"True","inbound":"Block"},"rules":null}"#,
        )
        .unwrap();
        assert_eq!(on.summary, "Windows Firewall on (Public)");
        assert_eq!(windows_firewall_check(Ok(&on)).status, "ok");
        assert!(serde_json::to_value(&on).unwrap().get("rules").is_none());
        let off = parse_firewall(
            r#"{"profiles":[{"name":"Public","enabled":"False","inbound":"Block"}]}"#,
        )
        .unwrap();
        assert_eq!(off.active, Some(false));
        assert!(parse_firewall(r#"{"profiles":[]}"#).is_err());
    }

    #[test]
    fn the_summary_is_built() {
        let ports = parse_ports(
            r#"{"admin":true,"tcp":[{"a":"0.0.0.0","p":3389,"pid":1100,"n":"svchost"}],"udp":[]}"#,
        )
        .unwrap();
        let fw = parse_firewall(
            r#"{"profiles":[{"name":"Public","enabled":"True","inbound":"Block"}]}"#,
        )
        .unwrap();
        let out = r#"{"reboot":["Windows Update"],"failed":250,"failedError":"","admins":["PC\\Administrator","PC\\alice"],"adminsError":""}"#;
        let checks = build_summary(Ok(out), Ok(&ports), Ok(&fw));
        let ids: Vec<&str> = checks.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "reboot_required",
                "updates_pending",
                "failed_logins_24h",
                "local_admins",
                "firewall",
                "exposed_ports"
            ]
        );
        assert_eq!(checks[0].status, "warn");
        assert_eq!(checks[0].detail, "A restart is pending (Windows Update)");
        assert_eq!(checks[1].status, "unknown");
        assert_eq!(checks[2].status, "critical");
        assert_eq!(checks[3].detail, "PC\\Administrator, PC\\alice");
        assert_eq!(checks[4].status, "ok");
        assert_eq!(checks[5].detail, "1 exposed port: tcp/3389 svchost");
        let user = build_summary(
            Ok(
                r#"{"reboot":[],"failed":null,"failedError":"Attempted to perform an unauthorized operation.","admins":[],"adminsError":"boom"}"#,
            ),
            Err("ports failed"),
            Err("firewall failed"),
        );
        assert_eq!(user[0].status, "ok");
        assert_eq!(user[2].status, "unknown");
        assert_eq!(
            user[2].detail,
            "Reading the Security event log needs administrator"
        );
        assert_eq!(user[3].status, "unknown");
        assert_eq!(user[4].status, "unknown");
        assert_eq!(user[5].detail, "ports failed");
        let capped = build_summary(
            Ok(r#"{"reboot":[],"failed":5000,"admins":[]}"#),
            Err("x"),
            Err("y"),
        );
        assert!(capped[2].detail.starts_with("At least 5000"));
        let broken = build_summary(Err("PowerShell yanıt vermedi"), Err("x"), Err("y"));
        assert!(broken
            .iter()
            .take(4)
            .all(|c| c.status == "unknown" || c.id == "updates_pending"));
        let s = wc_server::security_summary_of(broken);
        assert!(s.generated_at.ends_with('Z'));
    }
}
