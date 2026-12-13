//! A stable, private key for "this machine" (docs/DEVICE_IDENTITY.md).
//!
//! Sent on enroll and in the hello so the gateway can give a machine that
//! enrolls again (after a reinstall, under another account, with a lost
//! `agent.json`) its existing device record instead of a duplicate. It is the
//! SHA-256 (hex) of the OS machine id salted with a fixed app string, so the
//! raw id never leaves the machine:
//! - Windows: `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`
//! - Linux: `/etc/machine-id`, else `/var/lib/dbus/machine-id`
//! - macOS: `IOPlatformUUID` from `ioreg -rd1 -c IOPlatformExpertDevice`
//!
//! The OS account is hashed in too: two accounts on one machine are two
//! devices.
//!
//! When the id cannot be read nothing is sent and everything works as before.
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

/// Fixed and app-specific: the same machine id gives an unrelated value in
/// any other product. Changing it would make every machine look new.
const SALT: &str = "wecommander-machine-key-v1:";

/// The machine key, read once per process; None when the id is unreadable.
pub fn get() -> Option<String> {
    static KEY: OnceLock<Option<String>> = OnceLock::new();
    KEY.get_or_init(|| {
        let id = read_machine_id()?;
        key_from_id(&format!("{id}{}", user_suffix(&os_user())))
    })
    .clone()
}

/// The OS account the agent runs as. Two accounts on one machine each run
/// their own agent (per-user on Windows and macOS), so they are two devices;
/// only the same account enrolling again reuses its record.
fn os_user() -> String {
    #[cfg(unix)]
    {
        // SAFETY: getuid has no preconditions and cannot fail.
        format!("uid:{}", unsafe { libc::getuid() })
    }
    #[cfg(windows)]
    {
        let domain = std::env::var("USERDOMAIN").unwrap_or_default();
        let user = std::env::var("USERNAME").unwrap_or_default();
        format!("user:{domain}\\{user}")
    }
    #[cfg(not(any(unix, windows)))]
    {
        String::new()
    }
}

/// Appended to the machine id before hashing; empty when the account is unknown.
pub fn user_suffix(user: &str) -> String {
    let user = user.trim().to_lowercase();
    if user.is_empty() || user == "user:\\" {
        String::new()
    } else {
        format!("|{user}")
    }
}

/// The salted hash of a raw machine id; None for an empty or placeholder id.
pub fn key_from_id(raw: &str) -> Option<String> {
    let id = raw.trim().trim_matches('"').to_ascii_lowercase();
    let significant = id.chars().filter(|c| c.is_ascii_alphanumeric()).count();
    if significant < 8 || id.chars().all(|c| matches!(c, '0' | '-' | '{' | '}')) {
        return None;
    }
    if id == "uninitialized" {
        return None;
    }
    let digest = Sha256::digest(format!("{SALT}{id}").as_bytes());
    Some(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// `MachineGuid    REG_SZ    5b4c…` from `reg query`.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_reg_query(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        (parts.next()? == "MachineGuid" && parts.next()? == "REG_SZ")
            .then(|| parts.next().map(str::to_owned))
            .flatten()
    })
}

/// `"IOPlatformUUID" = "564D…"` from `ioreg`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_ioreg(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let (name, value) = line.split_once('=')?;
        (name.trim().trim_matches('"') == "IOPlatformUUID")
            .then(|| value.trim().trim_matches('"').to_owned())
            .filter(|v| !v.is_empty())
    })
}

#[cfg(target_os = "linux")]
fn read_machine_id() -> Option<String> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id"]
        .iter()
        .filter_map(|path| std::fs::read_to_string(path).ok())
        .map(|text| text.trim().to_owned())
        .find(|id| key_from_id(id).is_some())
}

#[cfg(target_os = "macos")]
fn read_machine_id() -> Option<String> {
    let output = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| parse_ioreg(&String::from_utf8_lossy(&output.stdout)))
        .flatten()
}

#[cfg(windows)]
fn read_machine_id() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // The full path (never a reg.exe found on PATH); /reg:64 reads the
    // 64-bit view whatever this process is.
    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let reg = std::path::Path::new(&system)
        .join("System32")
        .join("reg.exe");
    let output = std::process::Command::new(reg)
        .args([
            "query",
            "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
            "/v",
            "MachineGuid",
            "/reg:64",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| parse_reg_query(&String::from_utf8_lossy(&output.stdout)))
        .flatten()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn read_machine_id() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_account_changes_the_key_but_an_unknown_account_does_not() {
        assert_eq!(user_suffix(""), "");
        assert_eq!(user_suffix("user:\\"), "");
        assert_eq!(user_suffix("UID:1000"), "|uid:1000");
        let id = "0123456789abcdef0123456789abcdef";
        let a = key_from_id(&format!("{id}{}", user_suffix("uid:1000")));
        let b = key_from_id(&format!("{id}{}", user_suffix("uid:1001")));
        assert_ne!(a, b);
        assert_eq!(a, key_from_id(&format!("{id}{}", user_suffix("uid:1000"))));
    }

    #[test]
    fn key_is_a_salted_lowercase_sha256_and_never_the_raw_id() {
        let id = "4C4C4544-0042-3510-8051-B4C04F4E3232";
        let key = key_from_id(id).unwrap();
        assert_eq!(key.len(), 64);
        assert!(key
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(!key.contains(&id.to_ascii_lowercase()));
        // Case and surrounding space or quotes do not change it.
        assert_eq!(
            key_from_id(&format!(" \"{}\"\n", id.to_ascii_lowercase())),
            Some(key.clone())
        );
        // Not the plain hash of the id.
        let plain: String = Sha256::digest(id.to_ascii_lowercase().as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_ne!(key, plain);
    }

    #[test]
    fn placeholder_ids_give_no_key() {
        for id in [
            "",
            "  ",
            "uninitialized",
            "0000000000000000",
            "00000000-0000-0000-0000-000000000000",
            "abc",
        ] {
            assert_eq!(key_from_id(id), None, "{id:?}");
        }
    }

    #[test]
    fn reads_the_windows_registry_answer() {
        let output = "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    5b4c1e0a-1111-2222-3333-444455556666\r\n\r\n";
        assert_eq!(
            parse_reg_query(output).as_deref(),
            Some("5b4c1e0a-1111-2222-3333-444455556666")
        );
        assert_eq!(parse_reg_query("ERROR: not found"), None);
    }

    #[test]
    fn reads_the_macos_ioreg_answer() {
        let output = "+-o J314sAP  <class IOPlatformExpertDevice>\n    {\n      \"IOPlatformSerialNumber\" = \"X\"\n      \"IOPlatformUUID\" = \"564D1234-AAAA-BBBB-CCCC-0123456789AB\"\n    }\n";
        assert_eq!(
            parse_ioreg(output).as_deref(),
            Some("564D1234-AAAA-BBBB-CCCC-0123456789AB")
        );
        assert_eq!(parse_ioreg("{}"), None);
    }

    #[test]
    fn this_machine_gives_a_stable_key_or_none() {
        assert_eq!(get(), get());
    }
}
