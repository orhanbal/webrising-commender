//! What a sandbox is: its id, name, image, limits and network, and the checks
//! every request goes through before anything reaches Podman.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Base images a sandbox may start from. The key is what the gateway, the apps
/// and the AI see; the reference is pulled once at create time and the
/// resolved image id becomes the sandbox's baseline, so a reset goes back to
/// exactly the same image. Nothing outside this list is ever pulled.
pub const IMAGES: &[(&str, &str)] = &[
    ("generic-debian", "docker.io/library/debian:bookworm-slim"),
    ("node-lts", "docker.io/library/node:22-bookworm-slim"),
    ("python", "docker.io/library/python:3.12-slim-bookworm"),
    ("rust", "docker.io/library/rust:1-slim-bookworm"),
];

pub fn image_reference(key: &str) -> Option<&'static str> {
    IMAGES.iter().find(|(k, _)| *k == key).map(|(_, r)| *r)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Network {
    /// No network at all (the default).
    None,
    /// Outbound access for installing packages. P2 narrows this to an allowlist.
    Packages,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub cpus: f32,
    pub memory_mb: u32,
    pub disk_gb: u32,
    pub pids: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            cpus: 2.0,
            memory_mb: 4096,
            disk_gb: 20,
            pids: 512,
        }
    }
}

/// The largest a single sandbox may ask for; the gateway's plan quota can be lower.
pub const MAX_CPUS: f32 = 16.0;
pub const MAX_MEMORY_MB: u32 = 65_536;
pub const MAX_DISK_GB: u32 = 500;
pub const MAX_PIDS: u32 = 8_192;

impl Limits {
    pub fn validate(&self) -> Result<(), String> {
        if !(self.cpus >= 0.25 && self.cpus <= MAX_CPUS) {
            return Err(format!("cpus must be between 0.25 and {MAX_CPUS}"));
        }
        if !(256..=MAX_MEMORY_MB).contains(&self.memory_mb) {
            return Err(format!("memoryMb must be between 256 and {MAX_MEMORY_MB}"));
        }
        if !(1..=MAX_DISK_GB).contains(&self.disk_gb) {
            return Err(format!("diskGb must be between 1 and {MAX_DISK_GB}"));
        }
        if !(32..=MAX_PIDS).contains(&self.pids) {
            return Err(format!("pids must be between 32 and {MAX_PIDS}"));
        }
        Ok(())
    }
}

/// A sandbox name: what people type ("Yerel Test Ortamım"). Shown, never used
/// in a path or a Podman argument; those use the id.
pub fn validate_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err("name must be 1 to 80 characters".into());
    }
    if name.chars().any(|c| c.is_control()) {
        return Err("name must not contain control characters".into());
    }
    Ok(name.to_string())
}

/// The container and directory name for a sandbox id. Only this, never the
/// name, reaches Podman.
pub fn container_name(id: Uuid) -> String {
    format!("wcsbx-{}", id.simple())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Creating,
    Ready,
    Running,
    Stopped,
    Resetting,
    Deleting,
    Error,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_images_resolve() {
        assert_eq!(
            image_reference("node-lts"),
            Some("docker.io/library/node:22-bookworm-slim")
        );
        assert_eq!(image_reference("docker.io/library/alpine"), None);
        assert_eq!(image_reference(""), None);
    }

    #[test]
    fn limits_are_bounded() {
        assert!(Limits::default().validate().is_ok());
        assert!(Limits {
            cpus: 0.0,
            ..Limits::default()
        }
        .validate()
        .is_err());
        assert!(Limits {
            cpus: f32::NAN,
            ..Limits::default()
        }
        .validate()
        .is_err());
        assert!(Limits {
            memory_mb: 100,
            ..Limits::default()
        }
        .validate()
        .is_err());
        assert!(Limits {
            disk_gb: 0,
            ..Limits::default()
        }
        .validate()
        .is_err());
        assert!(Limits {
            pids: 1_000_000,
            ..Limits::default()
        }
        .validate()
        .is_err());
    }

    #[test]
    fn names_are_trimmed_and_bounded() {
        assert_eq!(
            validate_name("  Yerel Test Ortamım ").unwrap(),
            "Yerel Test Ortamım"
        );
        assert!(validate_name("").is_err());
        assert!(validate_name("a\nb").is_err());
        assert!(validate_name(&"x".repeat(81)).is_err());
    }

    #[test]
    fn container_names_come_from_the_id_only() {
        let id = Uuid::parse_str("6b1f7a3e-1111-4222-8333-944455556666").unwrap();
        assert_eq!(container_name(id), "wcsbx-6b1f7a3e111142228333944455556666");
    }
}
