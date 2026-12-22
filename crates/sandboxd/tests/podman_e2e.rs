//! Real rootless Podman: the sandbox profile holds. Runs only with
//! WC_SANDBOX_E2E=1 (the sandboxd-e2e CI job); skipped elsewhere.
#![cfg(unix)]

use serde_json::Value;
use uuid::Uuid;
use wecommander_sandboxd::engine::{Engine, Podman, Request};
use wecommander_sandboxd::spec::{Limits, Network};
use wecommander_sandboxd::store::Store;

fn enabled() -> bool {
    std::env::var("WC_SANDBOX_E2E").as_deref() == Ok("1")
}

async fn exec(e: &Engine<Podman>, id: Uuid, command: &str) -> Value {
    e.handle(Request::Exec {
        id,
        command: command.into(),
        timeout_secs: Some(60),
    })
    .await
    .unwrap()
}

fn out(v: &Value) -> String {
    v["stdout"].as_str().unwrap().trim().to_string()
}

#[tokio::test]
async fn the_sandbox_profile_holds_on_real_podman() {
    if !enabled() {
        eprintln!("skipped: set WC_SANDBOX_E2E=1 to run against rootless podman");
        return;
    }
    let base = std::env::var("WC_SANDBOX_E2E_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let tmp = tempfile::tempdir_in(base).unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    std::fs::create_dir(root.join("WECOMMANDER-Sandboxes")).unwrap();
    let e = Engine::new(
        Store::open(&root.join("state")).unwrap(),
        Podman {
            binary: "podman".into(),
        },
    );

    let created = e
        .handle(Request::Create {
            name: "E2E".into(),
            image: "generic-debian".into(),
            storage_root: root.to_str().unwrap().into(),
            limits: Some(Limits {
                cpus: 1.0,
                memory_mb: 512,
                disk_gb: 1,
                pids: 128,
            }),
            network: Some(Network::None),
        })
        .await
        .expect("create");
    let id: Uuid = serde_json::from_value(created["id"].clone()).unwrap();
    e.handle(Request::Start { id }).await.expect("start");

    // Unprivileged user, no capabilities, no way up.
    assert_eq!(out(&exec(&e, id, "id -u").await), "1000");
    assert_eq!(
        out(&exec(&e, id, "grep CapEff /proc/self/status | awk '{print $2}'").await),
        "0000000000000000"
    );
    assert_eq!(
        out(&exec(
            &e,
            id,
            "grep NoNewPrivs /proc/self/status | awk '{print $2}'"
        )
        .await),
        "1"
    );
    assert_ne!(
        exec(&e, id, "su -c id root </dev/null").await["exitCode"],
        0
    );

    // Read-only system, writable workspace that is the host folder.
    assert_ne!(
        exec(&e, id, "touch /etc/wecommander-test").await["exitCode"],
        0
    );
    assert_eq!(
        exec(&e, id, "echo hello > /workspace/a.txt").await["exitCode"],
        0
    );
    let record = e.store.get(id).unwrap();
    assert_eq!(
        std::fs::read_to_string(record.workspace().join("a.txt"))
            .unwrap()
            .trim(),
        "hello"
    );

    // No network, no host files, no container sockets.
    assert_eq!(out(&exec(&e, id, "ls /sys/class/net").await), "lo");
    let home = std::env::var("HOME").unwrap_or_else(|_| "/root".into());
    assert_ne!(exec(&e, id, &format!("ls {home}")).await["exitCode"], 0);
    assert_ne!(
        exec(&e, id, "ls /var/run/docker.sock /run/podman/podman.sock").await["exitCode"],
        0
    );

    // Limits come from cgroups.
    assert_eq!(
        out(&exec(&e, id, "cat /sys/fs/cgroup/memory.max").await),
        (512u64 * 1024 * 1024).to_string()
    );
    assert_eq!(
        out(&exec(&e, id, "cat /sys/fs/cgroup/pids.max").await),
        "128"
    );

    // A command that runs too long is stopped.
    let slow = e
        .handle(Request::Exec {
            id,
            command: "sleep 30".into(),
            timeout_secs: Some(2),
        })
        .await
        .unwrap();
    assert_eq!(slow["timedOut"], true);

    // Reset: same sandbox, clean workspace, same image.
    let baseline = record.baseline_image_id.clone();
    let reset = e.handle(Request::Reset { id }).await.expect("reset");
    assert_eq!(reset["state"], "ready");
    assert_eq!(reset["baselineImageId"], Value::String(baseline));
    assert!(!record.workspace().join("a.txt").exists());
    e.handle(Request::Start { id })
        .await
        .expect("start after reset");
    assert_eq!(out(&exec(&e, id, "ls -A /workspace | wc -l").await), "0");

    // Delete removes the container and the folder.
    e.handle(Request::Delete { id }).await.expect("delete");
    assert!(!record.dir().exists());
    let ps = std::process::Command::new("podman")
        .args(["ps", "-a", "--format", "{{.Names}}"])
        .output()
        .unwrap();
    assert!(!String::from_utf8_lossy(&ps.stdout).contains(&format!("wcsbx-{}", id.simple())));
}
