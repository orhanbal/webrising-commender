//! Podman argument lists. Every argument is built here from validated values
//! (ids, limits, the image allowlist, directories sandboxd created itself);
//! nothing a client sends is passed through as an argument. The security
//! profile of a sandbox container lives in `create_args` and its tests.

use std::path::Path;

use crate::spec::{Limits, Network};

/// The label every sandbox container carries, so the inventory never mixes
/// in other containers of the same user.
pub const LABEL: &str = "app.wecommander.sandbox";
/// Inside the container: the unprivileged user, the project folder and home.
pub const SANDBOX_UID: u32 = 1000;
pub const WORKSPACE: &str = "/workspace";
pub const HOME: &str = "/home/dev";

pub fn pull_args(reference: &str) -> Vec<String> {
    vec!["pull".into(), "--quiet".into(), reference.into()]
}

/// `podman create` for a sandbox: rootless, the sandbox user mapped to the
/// service user (so sandboxd owns what the sandbox writes), no capabilities,
/// no privilege gain, a read-only root file system, the workspace as the only
/// host directory, its own cgroup limits and no network unless asked.
pub fn create_args(
    container: &str,
    sandbox_id: &str,
    image_id: &str,
    workspace: &Path,
    limits: &Limits,
    network: Network,
) -> Vec<String> {
    let memory = format!("{}m", limits.memory_mb);
    let mut args: Vec<String> = vec![
        "create".into(),
        "--name".into(),
        container.into(),
        "--hostname".into(),
        "sandbox".into(),
        "--label".into(),
        format!("{LABEL}={sandbox_id}"),
        "--user".into(),
        format!("{SANDBOX_UID}:{SANDBOX_UID}"),
        "--userns".into(),
        format!("keep-id:uid={SANDBOX_UID},gid={SANDBOX_UID}"),
        "--cap-drop".into(),
        "ALL".into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
        "--read-only".into(),
        "--tmpfs".into(),
        // Podman 4.x tmpfs takes no uid=; the container has one user, so a sticky shared mode is enough.
        format!("{HOME}:rw,nosuid,nodev,size=512m,mode=1777"),
        "--mount".into(),
        format!("type=bind,src={},dst={WORKSPACE},rw", workspace.display()),
        "--workdir".into(),
        WORKSPACE.into(),
        "--env".into(),
        format!("HOME={HOME}"),
        "--memory".into(),
        memory.clone(),
        "--memory-swap".into(),
        memory,
        "--cpus".into(),
        format!("{}", limits.cpus),
        "--pids-limit".into(),
        limits.pids.to_string(),
        "--init".into(),
        "--stop-timeout".into(),
        "10".into(),
        "--network".into(),
        match network {
            Network::None => "none".into(),
            Network::Packages => "pasta".into(),
        },
    ];
    args.push(image_id.into());
    args.extend(["sleep".into(), "infinity".into()]);
    args
}

pub fn start_args(container: &str) -> Vec<String> {
    vec!["start".into(), container.into()]
}

pub fn stop_args(container: &str) -> Vec<String> {
    vec![
        "stop".into(),
        "--time".into(),
        "10".into(),
        container.into(),
    ]
}

pub fn remove_args(container: &str) -> Vec<String> {
    vec![
        "rm".into(),
        "--force".into(),
        "--volumes".into(),
        container.into(),
    ]
}

/// Runs a command inside the sandbox as its user. The command is one argument
/// to `sh -c` inside the container: it never reaches a host shell. `timeout`
/// inside the container ends the process tree even if `podman exec` is killed.
pub fn exec_args(container: &str, command: &str, timeout_secs: u64) -> Vec<String> {
    vec![
        "exec".into(),
        "--user".into(),
        format!("{SANDBOX_UID}:{SANDBOX_UID}"),
        "--workdir".into(),
        WORKSPACE.into(),
        container.into(),
        "timeout".into(),
        "-s".into(),
        "KILL".into(),
        timeout_secs.to_string(),
        "sh".into(),
        "-c".into(),
        command.into(),
    ]
}

/// The state of every sandbox container, as JSON, filtered by our label.
pub fn inventory_args() -> Vec<String> {
    vec![
        "ps".into(),
        "--all".into(),
        "--filter".into(),
        format!("label={LABEL}"),
        "--format".into(),
        "json".into(),
    ]
}

pub fn image_id_args(reference: &str) -> Vec<String> {
    vec![
        "image".into(),
        "inspect".into(),
        "--format".into(),
        "{{.Id}}".into(),
        reference.into(),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn create() -> Vec<String> {
        create_args(
            "wcsbx-abc",
            "abc",
            "sha256:1234",
            &PathBuf::from("/srv/WECOMMANDER-Sandboxes/abc/workspace"),
            &Limits::default(),
            Network::None,
        )
    }

    fn has_pair(args: &[String], flag: &str, value: &str) -> bool {
        args.windows(2).any(|w| w[0] == flag && w[1] == value)
    }

    #[test]
    fn the_container_is_locked_down() {
        let a = create();
        assert!(has_pair(&a, "--cap-drop", "ALL"));
        assert!(has_pair(&a, "--security-opt", "no-new-privileges"));
        assert!(a.contains(&"--read-only".to_string()));
        assert!(has_pair(&a, "--user", "1000:1000"));
        assert!(has_pair(&a, "--network", "none"));
        assert!(has_pair(&a, "--memory", "4096m") && has_pair(&a, "--memory-swap", "4096m"));
        assert!(has_pair(&a, "--pids-limit", "512"));
        assert!(has_pair(&a, "--label", "app.wecommander.sandbox=abc"));
    }

    #[test]
    fn nothing_dangerous_is_ever_asked_for() {
        let joined = create().join(" ");
        for bad in [
            "--privileged",
            "--network host",
            "--network=host",
            "--pid host",
            "--ipc host",
            "--userns host",
            "--cap-add",
            "docker.sock",
            "podman.sock",
            "--device",
            "seccomp=unconfined",
            "apparmor=unconfined",
        ] {
            assert!(!joined.contains(bad), "{bad} must never be used");
        }
    }

    #[test]
    fn the_workspace_is_the_only_mount() {
        let a = create();
        let mounts: Vec<_> = a
            .windows(2)
            .filter(|w| w[0] == "--mount" || w[0] == "-v" || w[0] == "--volume")
            .collect();
        assert_eq!(mounts.len(), 1);
        assert_eq!(
            mounts[0][1],
            "type=bind,src=/srv/WECOMMANDER-Sandboxes/abc/workspace,dst=/workspace,rw"
        );
    }

    #[test]
    fn packages_network_is_user_mode_networking() {
        let a = create_args(
            "c",
            "i",
            "img",
            Path::new("/w"),
            &Limits::default(),
            Network::Packages,
        );
        assert!(has_pair(&a, "--network", "pasta"));
    }

    #[test]
    fn exec_stays_inside_the_container() {
        let a = exec_args("wcsbx-abc", "npm test; rm -rf /", 60);
        assert_eq!(a[0], "exec");
        assert!(has_pair(&a, "--user", "1000:1000"));
        let at = a.iter().position(|x| x == "wcsbx-abc").unwrap();
        assert_eq!(
            &a[at + 1..at + 7],
            ["timeout", "-s", "KILL", "60", "sh", "-c"]
        );
        assert_eq!(a.last().unwrap(), "npm test; rm -rf /");
    }
}
