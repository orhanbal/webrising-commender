//! wecommander-sandboxd [--socket PATH] [--state-dir PATH] [--allow-uid UID]... [--podman PATH]
//!
//! Runs as the dedicated sandbox user (wcsandbox), never as root. The agent
//! talks to it over the socket; see docs/WECOMMANDER_SANDBOX_P0.md.

#[cfg(unix)]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use std::path::PathBuf;
    use std::sync::Arc;
    use wecommander_sandboxd::{engine, server, store};

    let mut socket = PathBuf::from("/run/wecommander-sandbox/sandboxd.sock");
    let mut state_dir = dirs_state();
    let mut allowed = Vec::new();
    let mut podman = "podman".to_string();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .ok_or_else(|| anyhow::anyhow!("{arg} needs a value"))
        };
        match arg.as_str() {
            "--socket" => socket = PathBuf::from(value()?),
            "--state-dir" => state_dir = PathBuf::from(value()?),
            "--allow-uid" => allowed.push(value()?.parse::<u32>()?),
            "--podman" => podman = value()?,
            "--version" => {
                println!("wecommander-sandboxd {}", engine::VERSION);
                return Ok(());
            }
            other => anyhow::bail!("unknown argument {other}"),
        }
    }
    if unsafe { libc::geteuid() } == 0 {
        anyhow::bail!("wecommander-sandboxd must not run as root; run it as the wcsandbox user");
    }
    if allowed.is_empty() {
        anyhow::bail!("--allow-uid is required: the agent's user id");
    }
    // Podman keeps its runtime state in XDG_RUNTIME_DIR; it must be this
    // account's own, never one inherited from whoever started the service.
    let own_runtime = PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() }));
    if own_runtime.is_dir()
        && std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .as_ref()
            != Some(&own_runtime)
    {
        std::env::set_var("XDG_RUNTIME_DIR", &own_runtime);
    }
    let store = store::Store::open(&state_dir)?;
    let engine = Arc::new(engine::Engine::new(
        store,
        engine::Podman { binary: podman },
    ));
    server::serve(&socket, allowed, engine).await
}

#[cfg(unix)]
fn dirs_state() -> std::path::PathBuf {
    match std::env::var_os("STATE_DIRECTORY") {
        Some(dir) => std::path::PathBuf::from(dir),
        None => std::path::PathBuf::from("/var/lib/wecommander-sandbox"),
    }
}

#[cfg(not(unix))]
fn main() {
    eprintln!(
        "wecommander-sandboxd runs on Linux; on Windows and macOS sandboxes run inside a Linux VM."
    );
    std::process::exit(1);
}
