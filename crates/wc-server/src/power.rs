//! Restarting or shutting down a Linux machine (INF-13): the same fixed
//! script over SSH (the apps' connector, wc-app-core) and on the machine
//! itself (the agent).
//!
//! The request names the machine: `confirm_name` must equal, exactly
//! (case-sensitive, trimmed), the machine's hostname or the display name the
//! caller vouches for (the gateway signs the device's name into the agent's
//! action; the app passes the saved host's label). The power command is
//! scheduled after `delay_seconds` (0-300, default 5) so the answer, with the
//! current boot id and boot time, gets back before the machine goes down;
//! the gateway compares them with the next ones to tell that it came back.
//!
//! With systemd: `systemd-run --on-active=<s> systemctl reboot|poweroff` in
//! its own transient unit. Without systemd: a detached `sleep <s>; shutdown
//! -r|-P +0`. Root or sudo without a password is needed. `dry_run` (the
//! agent's `WECOMMANDER_POWER_DRY_RUN=1`, tests) checks everything and
//! answers the same way without scheduling anything.

use serde::Serialize;

use crate::{first, run, sections, Shell, NEEDS_ROOT};

pub const POWER_ACTIONS: [&str; 2] = ["restart", "shutdown"];
pub const POWER_DEFAULT_DELAY: u64 = 5;
pub const POWER_MAX_DELAY: u64 = 300;
/// The longest name a request may carry.
pub const POWER_MAX_NAME: usize = 255;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PowerResult {
    pub ok: bool,
    /// restart or shutdown.
    pub action: String,
    /// Nothing was scheduled (dry run).
    pub dry_run: bool,
    pub delay_seconds: u64,
    /// When the power command runs, Unix seconds.
    pub scheduled_at: u64,
    /// The boot this answer comes from: /proc/sys/kernel/random/boot_id ("" when unknown).
    pub boot_id: String,
    /// When this boot started, Unix seconds (0 when unknown).
    pub boot_time: u64,
    pub hostname: String,
    /// The exact command scheduled.
    pub command: String,
}

/// Checks the request's own arguments; the delay with its default.
pub fn check_power_request(
    action: &str,
    confirm_name: &str,
    delay_seconds: Option<u64>,
) -> Result<u64, String> {
    if !POWER_ACTIONS.contains(&action) {
        return Err("Geçersiz işlem: restart ya da shutdown olmalı.".into());
    }
    let name = confirm_name.trim();
    if name.is_empty() || name.len() > POWER_MAX_NAME || name.contains(['\n', '\r', '\0']) {
        return Err("Onay için cihazın adı yazılmalı.".into());
    }
    let delay = delay_seconds.unwrap_or(POWER_DEFAULT_DELAY);
    if delay > POWER_MAX_DELAY {
        return Err(format!(
            "Gecikme 0-{POWER_MAX_DELAY} saniye arasında olmalı."
        ));
    }
    Ok(delay)
}

/// The typed name equals one of the machine's names: exact, case-sensitive,
/// surrounding spaces ignored; empty names never match.
pub fn confirm_name_matches(confirm_name: &str, names: &[&str]) -> bool {
    let typed = confirm_name.trim();
    !typed.is_empty()
        && names
            .iter()
            .any(|n| !n.trim().is_empty() && n.trim() == typed)
}

pub fn name_mismatch(confirm_name: &str) -> String {
    format!(
        "confirm_name_mismatch: Yazılan ad ({}) bu makinenin adıyla aynı değil; hiçbir şey yapılmadı.",
        confirm_name.trim().chars().take(80).collect::<String>()
    )
}

/// The power command with systemd (`systemd`) or without it.
pub fn linux_power_command(action: &str, delay: u64, systemd: bool, unit_suffix: u64) -> String {
    let restart = action == "restart";
    if systemd {
        // --on-active needs a positive time: 0 runs a second later.
        format!(
            "systemd-run --quiet --collect --unit=wecommander-power-{unit_suffix} --on-active={}s /bin/systemctl {}",
            delay.max(1),
            if restart { "reboot" } else { "poweroff" }
        )
    } else {
        format!(
            "sh -c 'sleep {delay}; exec shutdown {} +0'",
            if restart { "-r" } else { "-P" }
        )
    }
}

/// What the machine is now: name, boot, clock, privilege and systemd.
const PROBE: &str = r#"echo @@host; hostname
echo @@bootid; cat /proc/sys/kernel/random/boot_id 2>/dev/null
echo @@btime; grep '^btime' /proc/stat 2>/dev/null
echo @@now; date +%s
echo @@priv; echo "$R"
echo @@systemd; [ -d /run/systemd/system ] && command -v systemd-run >/dev/null 2>&1 && echo yes
"#;

/// `btime 1765530000` from /proc/stat → its seconds.
pub fn parse_btime(line: &str) -> u64 {
    line.trim()
        .strip_prefix("btime")
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(0)
}

/// A boot id as /proc prints it (36 characters, hex and dashes); "" otherwise.
pub fn clean_boot_id(raw: &str) -> String {
    let id = raw.trim();
    if id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        id.to_ascii_lowercase()
    } else {
        String::new()
    }
}

/// Schedules a restart or shutdown (or, with `dry_run`, only checks and
/// answers). `names` are the names the caller vouches for (the gateway's
/// signed device name, the saved host's label); the machine's hostname is
/// always accepted.
pub async fn machine_power<S: Shell>(
    sh: &S,
    action: &str,
    confirm_name: &str,
    names: &[&str],
    delay_seconds: Option<u64>,
    dry_run: bool,
) -> Result<PowerResult, String> {
    let delay = check_power_request(action, confirm_name, delay_seconds)?;
    let s = sections(&run(sh, PROBE, 30).await?);
    let hostname = first(&s, "host").to_owned();
    let mut accepted: Vec<&str> = names.to_vec();
    accepted.push(&hostname);
    if !confirm_name_matches(confirm_name, &accepted) {
        return Err(name_mismatch(confirm_name));
    }
    let now: u64 = first(&s, "now").parse().unwrap_or(0);
    let systemd = first(&s, "systemd") == "yes";
    let command = linux_power_command(action, delay, systemd, now);
    let result = PowerResult {
        ok: true,
        action: action.to_owned(),
        dry_run,
        delay_seconds: delay,
        scheduled_at: now + delay,
        boot_id: clean_boot_id(first(&s, "bootid")),
        boot_time: parse_btime(first(&s, "btime")),
        hostname,
        command: command.clone(),
    };
    if dry_run {
        return Ok(result);
    }
    if first(&s, "priv").is_empty() {
        return Err(NEEDS_ROOT.into());
    }
    let script = if systemd {
        format!(
            "[ \"$R\" ] || {{ echo @@noroot; exit 0; }}
out=$(r {command} 2>&1); c=$?
echo @@out; printf '%s\\n' \"$out\" | tail -5; echo @@code; echo $c
"
        )
    } else {
        // Detached, so the answer (and this SSH session) ends first.
        format!(
            "[ \"$R\" ] || {{ echo @@noroot; exit 0; }}
r nohup {command} </dev/null >/dev/null 2>&1 &
echo @@out; echo @@code; echo 0
"
        )
    };
    let s = sections(&run(sh, &script, 30).await?);
    if s.contains_key("noroot") {
        return Err(NEEDS_ROOT.into());
    }
    let code = first(&s, "code");
    if code != "0" {
        let out = s.get("out").map(|l| l.join(" ")).unwrap_or_default();
        return Err(format!(
            "Güç komutu planlanamadı (çıkış {code}): {}",
            out.trim().chars().take(300).collect::<String>()
        ));
    }
    Ok(result)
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

    const BOOT: &str = "6f1d7c2a-4b0e-4c1e-9a55-0d3f5e8b9c11";

    fn probe(host: &str, privilege: &str, systemd: bool) -> String {
        format!(
            "@@host\n{host}\n@@bootid\n{BOOT}\n@@btime\nbtime 1765530000\n@@now\n1765600000\n@@priv\n{privilege}\n@@systemd\n{}\n",
            if systemd { "yes" } else { "" }
        )
    }

    #[test]
    fn arguments_are_checked_before_anything_runs() {
        assert_eq!(check_power_request("restart", "web-1", None), Ok(5));
        assert_eq!(check_power_request("shutdown", " web-1 ", Some(0)), Ok(0));
        assert_eq!(check_power_request("restart", "web-1", Some(300)), Ok(300));
        assert!(check_power_request("restart", "web-1", Some(301)).is_err());
        assert!(check_power_request("reboot", "web-1", None).is_err());
        assert!(check_power_request("restart", "  ", None).is_err());
        assert!(check_power_request("restart", "a\nb", None).is_err());
        assert!(check_power_request("restart", &"x".repeat(256), None).is_err());
        let sh = Canned::new(&[]);
        assert!(block_on(machine_power(&sh, "halt", "web-1", &[], None, false)).is_err());
        assert!(sh.scripts().is_empty(), "nothing ran");
    }

    #[test]
    fn the_name_must_match_exactly() {
        assert!(confirm_name_matches("web-1", &["web-1"]));
        assert!(confirm_name_matches("  web-1 ", &["web-1"]));
        assert!(confirm_name_matches("Web Sunucu", &["web-1", "Web Sunucu"]));
        assert!(!confirm_name_matches("WEB-1", &["web-1"]));
        assert!(!confirm_name_matches("web", &["web-1"]));
        assert!(!confirm_name_matches("", &[""]));
        assert!(!confirm_name_matches(" ", &["  "]));
    }

    #[test]
    fn boot_id_and_time_parse() {
        assert_eq!(parse_btime("btime 1765530000"), 1_765_530_000);
        assert_eq!(parse_btime("btime x"), 0);
        assert_eq!(parse_btime(""), 0);
        assert_eq!(clean_boot_id(&format!(" {} ", BOOT.to_uppercase())), BOOT);
        assert_eq!(clean_boot_id("not-a-boot-id"), "");
        assert_eq!(clean_boot_id(""), "");
    }

    #[test]
    fn commands_are_fixed() {
        assert_eq!(
            linux_power_command("restart", 5, true, 42),
            "systemd-run --quiet --collect --unit=wecommander-power-42 --on-active=5s /bin/systemctl reboot"
        );
        assert_eq!(
            linux_power_command("shutdown", 0, true, 42),
            "systemd-run --quiet --collect --unit=wecommander-power-42 --on-active=1s /bin/systemctl poweroff"
        );
        assert_eq!(
            linux_power_command("restart", 30, false, 0),
            "sh -c 'sleep 30; exec shutdown -r +0'"
        );
        assert_eq!(
            linux_power_command("shutdown", 0, false, 0),
            "sh -c 'sleep 0; exec shutdown -P +0'"
        );
    }

    #[test]
    fn a_wrong_name_schedules_nothing() {
        let sh = Canned::new(&[&probe("web-1", "root", true)]);
        let err = block_on(machine_power(
            &sh,
            "restart",
            "web-2",
            &["Web"],
            None,
            false,
        ))
        .unwrap_err();
        assert!(err.starts_with("confirm_name_mismatch"), "{err}");
        assert_eq!(sh.scripts().len(), 1, "only the probe ran");
        assert!(!sh.scripts()[0].contains("systemctl"));
    }

    #[test]
    fn dry_run_answers_with_the_boot_and_runs_nothing() {
        let sh = Canned::new(&[&probe("web-1", "", true)]);
        let r = block_on(machine_power(&sh, "restart", "web-1", &[], Some(7), true)).unwrap();
        assert!(r.ok && r.dry_run);
        assert_eq!(r.boot_id, BOOT);
        assert_eq!(r.boot_time, 1_765_530_000);
        assert_eq!(r.scheduled_at, 1_765_600_007);
        assert_eq!(r.delay_seconds, 7);
        assert!(r.command.contains("systemctl reboot"));
        assert_eq!(sh.scripts().len(), 1, "no power script in a dry run");
    }

    #[test]
    fn without_root_nothing_is_scheduled() {
        let sh = Canned::new(&[&probe("web-1", "", true)]);
        let err = block_on(machine_power(&sh, "restart", "web-1", &[], None, false)).unwrap_err();
        assert_eq!(err, NEEDS_ROOT);
        assert_eq!(sh.scripts().len(), 1);
    }

    #[test]
    fn restart_is_scheduled_with_systemd_run_and_answers_first() {
        let sh = Canned::new(&[&probe("web-1", "sudo", true), "@@out\n\n@@code\n0\n"]);
        // The signed display name is accepted as well as the hostname.
        let r = block_on(machine_power(
            &sh,
            "restart",
            "Web Sunucu",
            &["Web Sunucu"],
            None,
            false,
        ))
        .unwrap();
        assert!(r.ok && !r.dry_run);
        assert_eq!(r.action, "restart");
        let scripts = sh.scripts();
        assert_eq!(scripts.len(), 2);
        assert!(scripts[1].contains(
            "r systemd-run --quiet --collect --unit=wecommander-power-1765600000 --on-active=5s /bin/systemctl reboot"
        ), "{}", scripts[1]);
    }

    #[test]
    fn without_systemd_the_shutdown_is_detached() {
        let sh = Canned::new(&[&probe("box", "root", false), "@@out\n@@code\n0\n"]);
        let r = block_on(machine_power(&sh, "shutdown", "box", &[], Some(10), false)).unwrap();
        assert_eq!(r.command, "sh -c 'sleep 10; exec shutdown -P +0'");
        assert!(sh.scripts()[1].contains(
            "r nohup sh -c 'sleep 10; exec shutdown -P +0' </dev/null >/dev/null 2>&1 &"
        ));
    }

    /// Only the read-only probe runs on this machine; nothing is scheduled.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_probe_reads_this_machine() {
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("{}{PROBE}", crate::PRELUDE))
            .output()
            .unwrap();
        let s = sections(&String::from_utf8_lossy(&out.stdout));
        assert_eq!(clean_boot_id(first(&s, "bootid")).len(), 36);
        assert!(parse_btime(first(&s, "btime")) > 1_000_000_000);
        assert!(first(&s, "now").parse::<u64>().unwrap() > 1_000_000_000);
        assert!(!first(&s, "host").is_empty());
    }

    #[test]
    fn a_failing_schedule_is_an_error() {
        let sh = Canned::new(&[
            &probe("web-1", "root", true),
            "@@out\nFailed to start\n@@code\n1\n",
        ]);
        let err = block_on(machine_power(&sh, "restart", "web-1", &[], None, false)).unwrap_err();
        assert!(
            err.contains("çıkış 1") && err.contains("Failed to start"),
            "{err}"
        );
    }
}
