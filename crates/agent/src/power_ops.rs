//! `machine_power` (INF-13): restart or shut down this machine after a short
//! delay, and the boot identity the gateway uses to tell that it came back.
//!
//! Linux runs `wc_server::machine_power` (systemd-run, or a detached
//! `shutdown` without systemd) through server_ops.rs. Windows runs
//! `shutdown.exe /r|/s /t <s> /c "WECOMMANDER"` (needs the agent elevated or
//! LocalSystem, or else the admin helper, windows_helper.rs). macOS runs `sleep <s>; /sbin/shutdown -r|-h now` as root or
//! through `sudo -n`, in its own process group, so the answer leaves first.
//!
//! `confirm_name` must equal (exact, case-sensitive, trimmed) this machine's
//! hostname or the device name the gateway signed into the action.
//!
//! Never in tests: `WECOMMANDER_POWER_DRY_RUN=1` makes the agent check
//! everything and answer without scheduling anything; then
//! `WECOMMANDER_POWER_DRY_RUN_BOOT_ID` stands in for the boot id, so an e2e
//! test can restart the agent with another value to look like a reboot.
// Each OS uses its own part; every part is compiled and tested on every OS.
#![allow(dead_code)]

use serde_json::{json, Value};

use crate::system_ops::rfc3339;

pub const DRY_RUN_ENV: &str = "WECOMMANDER_POWER_DRY_RUN";
pub const DRY_RUN_BOOT_ID_ENV: &str = "WECOMMANDER_POWER_DRY_RUN_BOOT_ID";

/// The agent only pretends (`WECOMMANDER_POWER_DRY_RUN=1`).
pub fn dry_run() -> bool {
    std::env::var(DRY_RUN_ENV).is_ok_and(|v| v.trim() == "1")
}

/// The stand-in boot id of a dry run, when one is set.
pub fn fake_boot_id() -> Option<String> {
    if !dry_run() {
        return None;
    }
    std::env::var(DRY_RUN_BOOT_ID_ENV)
        .ok()
        .map(|v| v.trim().chars().take(64).collect::<String>())
        .filter(|v| !v.is_empty())
}

/// This boot's id: Linux's /proc/sys/kernel/random/boot_id (or a dry run's
/// stand-in); None elsewhere (boot time tells the boots apart there).
pub fn boot_id() -> Option<String> {
    if let Some(fake) = fake_boot_id() {
        return Some(fake);
    }
    #[cfg(target_os = "linux")]
    {
        let raw = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        let id = wc_server::clean_boot_id(&raw);
        (!id.is_empty()).then_some(id)
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// `{ sec = 1765530000, usec = 12345 } Fri Dec 12 ...` (sysctl -n
/// kern.boottime) → its seconds; 0 when unreadable.
pub fn parse_kern_boottime(text: &str) -> u64 {
    text.split("sec =")
        .nth(1)
        .and_then(|rest| {
            rest.trim_start()
                .split(|c: char| !c.is_ascii_digit())
                .next()
        })
        .and_then(|digits| digits.parse().ok())
        .unwrap_or(0)
}

/// shutdown.exe's arguments: restart (`/r`) or shut down (`/s`) after the
/// delay, with WECOMMANDER as the reason shown to anyone signed in.
pub fn windows_shutdown_args(action: &str, delay: u64) -> Vec<String> {
    vec![
        if action == "restart" { "/r" } else { "/s" }.to_owned(),
        "/t".to_owned(),
        delay.to_string(),
        "/c".to_owned(),
        "WECOMMANDER".to_owned(),
    ]
}

/// The macOS command, run with `/bin/sh -c` as root.
pub fn macos_shutdown_script(action: &str, delay: u64) -> String {
    format!(
        "sleep {delay}; exec /sbin/shutdown {} now",
        if action == "restart" { "-r" } else { "-h" }
    )
}

/// What the Windows probe printed: administrator, boot time, hostname.
#[derive(Debug, PartialEq)]
pub struct WindowsProbe {
    pub admin: bool,
    pub boot_time: u64,
    pub hostname: String,
}

pub fn parse_windows_probe(text: &str) -> Result<WindowsProbe, String> {
    let line = text
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or_else(|| "PowerShell yanıtı okunamadı.".to_owned())?;
    let v: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if let Some(error) = v.get("error").and_then(Value::as_str) {
        return Err(error.chars().take(300).collect());
    }
    Ok(WindowsProbe {
        admin: v.get("admin").and_then(Value::as_bool).unwrap_or(false),
        boot_time: v
            .get("bootTime")
            .and_then(Value::as_u64)
            .or_else(|| v.get("bootTime").and_then(Value::as_f64).map(|f| f as u64))
            .unwrap_or(0),
        hostname: v
            .get("hostname")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned(),
    })
}

/// The answer, the same on every OS. Times are RFC 3339 UTC.
#[allow(clippy::too_many_arguments)]
pub fn result_value(
    action: &str,
    dry_run: bool,
    delay: u64,
    scheduled_at: u64,
    boot_id: Option<String>,
    boot_time: u64,
    hostname: &str,
    command: &str,
) -> Value {
    json!({
        "ok": true,
        "action": action,
        "dryRun": dry_run,
        "delaySeconds": delay,
        "scheduledAt": rfc3339(scheduled_at),
        "bootId": boot_id,
        "bootTime": (boot_time > 0).then(|| rfc3339(boot_time)),
        "hostname": hostname,
        "command": command,
    })
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn this_hostname() -> String {
    hostname::get()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

/// Checks the request and the name; the delay.
fn check(
    action: &str,
    confirm_name: &str,
    device_name: Option<&str>,
    delay: Option<u64>,
    hostname: &str,
) -> Result<u64, String> {
    let delay = wc_server::check_power_request(action, confirm_name, delay)?;
    let mut names = vec![hostname];
    if let Some(name) = device_name {
        names.push(name);
    }
    if !wc_server::confirm_name_matches(confirm_name, &names) {
        return Err(wc_server::name_mismatch(confirm_name));
    }
    Ok(delay)
}

/// Linux: the agent's answer from `wc_server`'s (boot time as RFC 3339,
/// the dry run's stand-in boot id).
pub fn linux_value(r: wc_server::PowerResult) -> Value {
    let boot_id = fake_boot_id().or((!r.boot_id.is_empty()).then_some(r.boot_id));
    result_value(
        &r.action,
        r.dry_run,
        r.delay_seconds,
        r.scheduled_at,
        boot_id,
        r.boot_time,
        &r.hostname,
        &r.command,
    )
}

#[cfg(windows)]
const WINDOWS_PROBE: &str = "$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or $id.IsSystem
$os = Get-CimInstance -ClassName Win32_OperatingSystem
$boot = ([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeSeconds()
[pscustomobject]@{ admin = $admin; bootTime = $boot; hostname = [string]$env:COMPUTERNAME } | ConvertTo-Json -Compress
";

#[cfg(windows)]
pub async fn windows(
    action: &str,
    confirm_name: &str,
    device_name: Option<&str>,
    delay: Option<u64>,
) -> Result<Value, String> {
    let hostname = this_hostname();
    let delay = check(action, confirm_name, device_name, delay, &hostname)?;
    let probe =
        parse_windows_probe(&crate::windows_services::powershell(WINDOWS_PROBE, &[], 30).await?)?;
    let args = windows_shutdown_args(action, delay);
    let command = format!("shutdown.exe {}", args.join(" "));
    let dry = dry_run();
    let value = result_value(
        action,
        dry,
        delay,
        now_secs() + delay,
        boot_id(),
        probe.boot_time,
        &hostname,
        &command,
    );
    if dry {
        return Ok(value);
    }
    if !probe.admin {
        // Not elevated: the admin helper (windows_helper.rs) restarts or
        // shuts down with the same delay when it is installed.
        if crate::windows_helper::available().await {
            crate::windows_helper::helper_call(&crate::windows_helper::HelperRequest::Power {
                action: action.to_owned(),
                delay_seconds: delay,
            })
            .await
            .map_err(|e| e.to_string())?;
            return Ok(value);
        }
        return Err(crate::windows_services::NEEDS_ADMIN.into());
    }
    let program = std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("shutdown.exe")
        })
        .filter(|path| path.is_file())
        .unwrap_or_else(|| std::path::PathBuf::from("shutdown.exe"));
    let out = tokio::process::Command::new(program)
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output()
        .await
        .map_err(|e| format!("shutdown.exe başlatılamadı: {e}"))?;
    if !out.status.success() {
        let text = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "shutdown.exe başarısız (çıkış {}): {}",
            out.status.code().unwrap_or(-1),
            text.trim().chars().take(300).collect::<String>()
        ));
    }
    Ok(value)
}

#[cfg(target_os = "macos")]
pub async fn macos(
    action: &str,
    confirm_name: &str,
    device_name: Option<&str>,
    delay: Option<u64>,
) -> Result<Value, String> {
    let hostname = this_hostname();
    let delay = check(action, confirm_name, device_name, delay, &hostname)?;
    let boot = tokio::process::Command::new("/usr/sbin/sysctl")
        .args(["-n", "kern.boottime"])
        .stdin(std::process::Stdio::null())
        .output()
        .await
        .map(|o| parse_kern_boottime(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(0);
    let script = macos_shutdown_script(action, delay);
    let dry = dry_run();
    let value = result_value(
        action,
        dry,
        delay,
        now_secs() + delay,
        boot_id(),
        boot,
        &hostname,
        &script,
    );
    if dry {
        return Ok(value);
    }
    let root = crate::privilege::agent_is_root();
    if !root
        && !tokio::task::spawn_blocking(crate::privilege::sudo_works)
            .await
            .unwrap_or(false)
    {
        return Err(crate::macos_services::NEEDS_ROOT.into());
    }
    use std::os::unix::process::CommandExt;
    let mut command = if root {
        let mut c = std::process::Command::new("/bin/sh");
        c.args(["-c", script.as_str()]);
        c
    } else {
        let mut c = std::process::Command::new(crate::privilege::sudo_program());
        c.args(["-n", "--", "/bin/sh", "-c", script.as_str()]);
        c
    };
    // Its own process group: the agent stopping on the way down does not
    // take the countdown with it.
    let mut child = command
        .process_group(0)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("shutdown başlatılamadı: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kern_boottime_parses() {
        assert_eq!(
            parse_kern_boottime("{ sec = 1765530000, usec = 123456 } Fri Dec 12 10:00:00 2026"),
            1_765_530_000
        );
        assert_eq!(parse_kern_boottime("garbage"), 0);
        assert_eq!(parse_kern_boottime(""), 0);
    }

    #[test]
    fn windows_and_macos_commands_are_fixed() {
        assert_eq!(
            windows_shutdown_args("restart", 5),
            ["/r", "/t", "5", "/c", "WECOMMANDER"]
        );
        assert_eq!(
            windows_shutdown_args("shutdown", 300),
            ["/s", "/t", "300", "/c", "WECOMMANDER"]
        );
        assert_eq!(
            macos_shutdown_script("restart", 5),
            "sleep 5; exec /sbin/shutdown -r now"
        );
        assert_eq!(
            macos_shutdown_script("shutdown", 0),
            "sleep 0; exec /sbin/shutdown -h now"
        );
    }

    #[test]
    fn the_windows_probe_parses() {
        let p = parse_windows_probe(
            "{\"admin\":true,\"bootTime\":1765530000,\"hostname\":\"WIN-1\"}\r\n",
        )
        .unwrap();
        assert_eq!(
            p,
            WindowsProbe {
                admin: true,
                boot_time: 1_765_530_000,
                hostname: "WIN-1".into()
            }
        );
        assert!(!parse_windows_probe("{\"admin\":false}").unwrap().admin);
        assert_eq!(
            parse_windows_probe("{\"error\":\"Access denied\"}").unwrap_err(),
            "Access denied"
        );
        assert!(parse_windows_probe("").is_err());
    }

    #[test]
    fn name_and_arguments_are_checked() {
        assert_eq!(check("restart", "host-1", None, None, "host-1"), Ok(5));
        assert_eq!(
            check("shutdown", "Ofis PC", Some("Ofis PC"), Some(0), "DESKTOP-1"),
            Ok(0)
        );
        assert!(
            check("restart", "ofis pc", Some("Ofis PC"), None, "DESKTOP-1")
                .unwrap_err()
                .starts_with("confirm_name_mismatch")
        );
        assert!(check("restart", "host-1", None, Some(301), "host-1").is_err());
        assert!(check("halt", "host-1", None, None, "host-1").is_err());
    }

    #[test]
    fn the_answer_has_rfc3339_times() {
        let v = result_value(
            "restart",
            true,
            5,
            1_765_600_005,
            Some("b".into()),
            1_765_530_000,
            "h",
            "cmd",
        );
        assert_eq!(v["scheduledAt"], "2025-12-13T04:26:45Z");
        assert_eq!(v["bootTime"], "2025-12-12T09:00:00Z");
        assert_eq!(v["bootId"], "b");
        assert_eq!(v["dryRun"], true);
        let none = result_value("shutdown", false, 0, 1, None, 0, "h", "c");
        assert!(none["bootTime"].is_null() && none["bootId"].is_null());
    }
}
