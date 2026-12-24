mod approval;
mod config;
mod docx_ops;
mod endpoint_ops;
mod fs_ops;
mod hardware_ops;
mod image_ops;
mod log_ops;
mod machine_key;
mod macos_security;
mod macos_services;
mod operation_journal;
mod ops;
mod parent_watch;
mod pdf_ops;
mod policy;
mod power_ops;
mod privilege;
mod process_ops;
mod protocol;
#[cfg(target_os = "linux")]
mod reaper;
mod redact;
mod sandbox_ops;
mod server_ops;
mod spreadsheet_ops;
mod stdio_mcp;
mod system_ops;
mod task_manager;
mod terminal;
mod terminal_history;
mod windows_cleanup;
mod windows_helper;
#[cfg(windows)]
mod windows_helper_host;
#[cfg(windows)]
mod windows_job;
mod windows_security;
#[cfg(windows)]
mod windows_service_host;
mod windows_services;

use anyhow::{anyhow, Context, Result};
use clap::{Parser, Subcommand};
use config::{default_allowed_root, AgentConfig, EnrollmentResponse, RouteResponse};
use futures_util::{Sink, SinkExt, StreamExt};
use policy::PathPolicy;
use protocol::{AgentAction, AgentError, AgentMessage, GatewayMessage};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use task_manager::TaskManager;
use terminal::TerminalManager;
use tokio::sync::{watch, Mutex};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue},
        Message,
    },
};
use tracing::{error, info, warn};

// Package version (1.0.<CI run>) when the release build sets WECOMMANDER_VERSION,
// so the console shows the installed package; otherwise the crate version.
const VERSION: &str = match option_env!("WECOMMANDER_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

#[derive(Clone)]
struct ActiveRequest {
    handle: tokio::task::AbortHandle,
    cancelled: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    is_search: bool,
}

#[derive(Parser)]
#[command(
    name = "webrising-commender",
    version = VERSION,
    about = "WebRising Commender native agent"
)]
struct Cli {
    #[arg(long, global = true)]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Enroll {
        #[arg(long)]
        control_url: String,
        #[arg(long, allow_hyphen_values = true)]
        pairing_code: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long = "allowed-root")]
        allowed_roots: Vec<PathBuf>,
        /// Refuse all file writes on this device (device-local policy).
        #[arg(long)]
        read_only: bool,
        /// Refuse command execution, tasks and terminals on this device.
        #[arg(long)]
        no_commands: bool,
    },
    /// Show or change device-local capabilities. Requires write access to the
    /// config file on this device; restart the service to apply.
    Capabilities {
        #[arg(long, value_parser = parse_on_off)]
        commands: Option<bool>,
        #[arg(long, value_parser = parse_on_off)]
        file_writes: Option<bool>,
        /// Mask secrets in command, task, terminal and process-list output.
        #[arg(long, value_parser = parse_on_off)]
        redact_output: Option<bool>,
        /// Allow log_query on the system journal.
        #[arg(long, value_parser = parse_on_off)]
        system_logs: Option<bool>,
        /// The machine owner's ceiling for "run as root" (Linux/macOS). Also
        /// needs passwordless sudo for the service user; install-linux.sh
        /// --allow-root sets both.
        #[arg(long, value_parser = parse_on_off)]
        allow_root: Option<bool>,
    },
    /// Show or replace the folders this device's agent may use. The desktop
    /// apps call it from their settings; restart the agent to apply.
    AllowedRoots {
        /// The complete new list (repeatable). Without it the list is shown.
        #[arg(long = "set")]
        set: Vec<PathBuf>,
        /// Check the new list and show its warnings without saving it.
        #[arg(long)]
        dry_run: bool,
        /// Print JSON: {"allowedRoots":[{"path","exists","warnings"}],"saved"}.
        #[arg(long)]
        json: bool,
    },
    /// Point an enrolled device at a new gateway origin (domain change)
    /// without re-enrolling. Restart the service to apply.
    SetControlUrl {
        #[arg(long)]
        url: String,
    },
    Run,
    /// Local mode: serve MCP over stdio to a local AI client (Claude Desktop,
    /// Cursor, …) with no gateway and no account. Configure the client to run
    /// `webrising-commender mcp-stdio --allowed-root <folder>`.
    McpStdio {
        /// Folders the tools may use (repeatable). Required.
        #[arg(long = "allowed-root", required = true)]
        allowed_roots: Vec<PathBuf>,
        /// Allow file writes (write, append, mkdir, move, replace, delete, undo).
        #[arg(long)]
        allow_writes: bool,
        /// Allow commands, tasks and terminals.
        #[arg(long)]
        allow_commands: bool,
        /// Append one JSON line per call (tool, risk, outcome; never contents).
        #[arg(long)]
        audit_log: Option<PathBuf>,
        /// Do not mask secrets in command, task, terminal and process output.
        #[arg(long)]
        no_redact: bool,
    },
    #[cfg(windows)]
    Service,
    /// The admin helper's LocalSystem service (started by the Service
    /// Control Manager from %ProgramFiles%\WECOMMANDER Helper only).
    #[cfg(windows)]
    HelperService,
    /// Install, update, remove or show the Windows admin helper
    /// ("Yönetici yardımcısı", docs/AI_PERMISSIONS.md).
    #[cfg(windows)]
    Helper {
        #[command(subcommand)]
        action: HelperCommand,
    },
    PrintConfig,
    Doctor,
}

#[cfg(windows)]
#[derive(Subcommand)]
enum HelperCommand {
    /// (Elevated) copy this exe to %ProgramFiles%\WECOMMANDER Helper, add the
    /// owner, create or update the service and start it.
    Install {
        /// The machine owner's user SID (S-1-5-21-… or S-1-12-1-…).
        #[arg(long)]
        owner_sid: String,
    },
    /// (Elevated) re-install for the existing owners when installed; else nothing.
    Update,
    /// (Elevated) stop and delete the service and remove its folders.
    Uninstall,
    /// Print {"installed","running","version","owners"} (no admin needed).
    Status,
}

fn print_allowed_roots(roots: &[PathBuf], saved: bool, json: bool) -> Result<()> {
    let home = dirs::home_dir().and_then(|h| std::fs::canonicalize(h).ok());
    let items: Vec<serde_json::Value> = roots
        .iter()
        .map(|root| {
            serde_json::json!({
                "path": display_root(root),
                "exists": root.is_dir(),
                "warnings": config::root_warnings(root, home.as_deref()),
            })
        })
        .collect();
    if json {
        println!(
            "{}",
            serde_json::json!({ "allowedRoots": items, "saved": saved })
        );
    } else {
        if saved {
            println!("Saved. Restart the agent to apply.");
        }
        for item in &items {
            println!("{}", item["path"].as_str().unwrap_or_default());
        }
    }
    Ok(())
}

/// A canonical Windows path without its \\?\ prefix, as people know it.
fn display_root(root: &std::path::Path) -> String {
    let text = root.display().to_string();
    match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_string(),
    }
}

fn main() -> Result<()> {
    // Reaper mode must run before any async runtime threads exist.
    #[cfg(target_os = "linux")]
    if let Some(code) = reaper::run_if_requested() {
        std::process::exit(code);
    }
    agent_main()
}

#[tokio::main]
async fn agent_main() -> Result<()> {
    let cli = Cli::parse();
    // In local stdio mode stdout carries JSON-RPC only, so logs go to stderr.
    let builder = tracing_subscriber::fmt().with_env_filter(
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| "info,webrising_commender=info".into()),
    );
    #[cfg(windows)]
    let json_stdout = matches!(
        cli.command,
        Command::McpStdio { .. } | Command::Helper { .. }
    );
    #[cfg(not(windows))]
    let json_stdout = matches!(cli.command, Command::McpStdio { .. });
    if json_stdout {
        builder.with_writer(std::io::stderr).init();
    } else {
        builder.init();
    }
    let config_path = match cli.config {
        Some(path) => path,
        None => AgentConfig::default_path()?,
    };

    match cli.command {
        Command::Enroll {
            control_url,
            pairing_code,
            name,
            allowed_roots,
            read_only,
            no_commands,
        } => {
            enroll(
                &config_path,
                &control_url,
                &pairing_code,
                name,
                allowed_roots,
                config::DeviceCapabilities {
                    commands: !no_commands,
                    file_writes: !read_only,
                    redact_output: true,
                    system_logs: true,
                    allow_root: false,
                },
            )
            .await
        }
        Command::Capabilities {
            commands,
            file_writes,
            redact_output,
            system_logs,
            allow_root,
        } => {
            let mut config = AgentConfig::load(&config_path)?;
            if commands.is_some()
                || file_writes.is_some()
                || redact_output.is_some()
                || system_logs.is_some()
                || allow_root.is_some()
            {
                if let Some(value) = allow_root {
                    config.capabilities.allow_root = value;
                }
                if let Some(value) = system_logs {
                    config.capabilities.system_logs = value;
                }
                if let Some(value) = redact_output {
                    config.capabilities.redact_output = value;
                }
                if let Some(value) = commands {
                    config.capabilities.commands = value;
                }
                if let Some(value) = file_writes {
                    config.capabilities.file_writes = value;
                }
                config.save(&config_path)?;
                println!("Saved. Restart the agent service to apply.");
            }
            print_capabilities(&config.capabilities);
            Ok(())
        }
        Command::AllowedRoots { set, dry_run, json } => {
            let mut config = AgentConfig::load_unchecked_roots(&config_path)?;
            if !set.is_empty() {
                config.set_allowed_roots(&set)?;
            }
            let saved = !set.is_empty() && !dry_run;
            if saved {
                config.save(&config_path)?;
            }
            print_allowed_roots(&config.allowed_roots, saved, json)
        }
        Command::SetControlUrl { url } => {
            let mut config = AgentConfig::load(&config_path)?;
            let (control, ws) =
                config::retarget_gateway(&config.control_url, &config.gateway_ws_url, &url)?;
            config.control_url = control;
            config.gateway_ws_url = ws;
            config.save(&config_path)?;
            AgentConfig::load(&config_path)?;
            println!("Saved. Restart the agent service to apply.");
            println!("control: {}", config.control_url);
            println!("gateway: {}", config.gateway_ws_url);
            Ok(())
        }
        Command::Run => {
            if let Some(parent) = parent_watch::parent_from_env() {
                parent_watch::exit_with(parent);
            }
            let config = AgentConfig::load(&config_path)?;
            run(config, policy::private_paths(Some(&config_path))).await
        }
        Command::McpStdio {
            allowed_roots,
            allow_writes,
            allow_commands,
            audit_log,
            no_redact,
        } => {
            stdio_mcp::serve(stdio_mcp::LocalOptions {
                allowed_roots,
                allow_writes,
                allow_commands,
                audit_log,
                redact_output: !no_redact,
            })
            .await
        }
        #[cfg(windows)]
        Command::Service => windows_service_host::dispatch(config_path),
        #[cfg(windows)]
        Command::HelperService => windows_helper_host::dispatch(),
        #[cfg(windows)]
        Command::Helper { action } => {
            let value = match action {
                HelperCommand::Install { owner_sid } => {
                    windows_helper_host::install(Some(&owner_sid))?
                }
                HelperCommand::Update => windows_helper_host::update()?,
                HelperCommand::Uninstall => windows_helper_host::uninstall()?,
                HelperCommand::Status => windows_helper_host::status().await,
            };
            println!("{value}");
            Ok(())
        }
        Command::PrintConfig => {
            let config = AgentConfig::load(&config_path)?;
            println!("{}", config.masked_json()?);
            Ok(())
        }
        Command::Doctor => {
            let config = AgentConfig::load(&config_path)?;
            let policy = PathPolicy::new(&config.allowed_roots)?;
            println!("config: ok");
            println!("device: {}", config.device_id);
            println!("gateway: {}", config.gateway_ws_url);
            print_capabilities(&config.capabilities);
            println!("allowed roots: {}", policy.roots().len());
            for root in policy.roots() {
                println!("  - {}", root.display());
            }
            Ok(())
        }
    }
}

async fn enroll(
    config_path: &std::path::Path,
    control_url: &str,
    pairing_code: &str,
    name: Option<String>,
    mut allowed_roots: Vec<PathBuf>,
    capabilities: config::DeviceCapabilities,
) -> Result<()> {
    if allowed_roots.is_empty() {
        allowed_roots.push(default_allowed_root()?);
    }

    let hostname = hostname::get()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let platform = std::env::consts::OS.to_owned();
    let endpoint = format!("{}/api/agent/enroll", control_url.trim_end_matches('/'));

    let response = reqwest::Client::new()
        .post(&endpoint)
        .json(&serde_json::json!({
            "pairingCode": pairing_code,
            "name": name,
            "hostname": hostname,
            "platform": platform,
            // docs/DEVICE_IDENTITY.md: a re-enrolled machine keeps its device record.
            "machineKey": machine_key::get()
        }))
        .send()
        .await
        .context("enrollment request failed")?;

    if !response.status().is_success() {
        return Err(anyhow!(
            "enrollment rejected: HTTP {} {}",
            response.status(),
            response.text().await.unwrap_or_default()
        ));
    }

    let enrolled: EnrollmentResponse = response.json().await?;
    let config = AgentConfig {
        device_id: enrolled.device_id,
        device_token: enrolled.device_token,
        approval_key: enrolled.approval_key,
        gateway_ws_url: enrolled.gateway_ws_url,
        control_url: control_url.trim_end_matches('/').to_owned(),
        name: name.unwrap_or_else(|| hostname.clone()),
        allowed_roots,
        capabilities,
    };

    config.save(config_path)?;
    // Re-load to canonicalize roots and fail before claiming success.
    AgentConfig::load(config_path)?;
    println!("Enrollment complete.");
    println!("Config: {}", config_path.display());
    println!("Device: {}", config.device_id);
    Ok(())
}

fn parse_on_off(value: &str) -> std::result::Result<bool, String> {
    match value {
        "on" | "true" | "enabled" => Ok(true),
        "off" | "false" | "disabled" => Ok(false),
        _ => Err("expected on or off".into()),
    }
}

fn print_capabilities(capabilities: &config::DeviceCapabilities) {
    let state = |on: bool| if on { "enabled" } else { "disabled" };
    println!("command execution: {}", state(capabilities.commands));
    println!("file writes: {}", state(capabilities.file_writes));
    println!("output redaction: {}", state(capabilities.redact_output));
    println!("system logs: {}", state(capabilities.system_logs));
    println!(
        "run as root (machine owner's ceiling): {}",
        state(capabilities.allow_root)
    );
}

async fn run(config: AgentConfig, protected: Vec<PathBuf>) -> Result<()> {
    let (_shutdown_tx, shutdown_rx) = watch::channel(false);
    run_until_shutdown(config, protected, shutdown_rx).await
}

pub(crate) async fn run_until_shutdown(
    config: AgentConfig,
    protected: Vec<PathBuf>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<()> {
    let policy = Arc::new(PathPolicy::new(&config.allowed_roots)?.with_protected(&protected));
    // B03: read the operation journal now: entries a previous process left
    // accepted or running become interrupted, old ones are compacted. A
    // corrupt journal refuses high-risk actions until it is looked at.
    let device_for_journal = config.device_id.clone();
    let journal =
        tokio::task::spawn_blocking(move || operation_journal::open_at_start(&device_for_journal))
            .await
            .unwrap_or("corrupt");
    if journal != "ok" {
        error!("operation journal is corrupt: high-risk actions are refused until it is repaired");
    }
    let terminals = TerminalManager::for_device(&config.device_id)?;
    let tasks = TaskManager::default();
    let active = Arc::new(Mutex::new(HashMap::<String, ActiveRequest>::new()));

    let mut backoff = Duration::from_secs(1);
    let mut gateway_ws_url = config.gateway_ws_url.clone();
    loop {
        if *shutdown.borrow() {
            abort_active(&active).await;
            return Ok(());
        }

        let result = connected_loop(
            &config,
            &gateway_ws_url,
            Arc::clone(&policy),
            terminals.clone(),
            tasks.clone(),
            Arc::clone(&active),
            shutdown.clone(),
        )
        .await;
        // A disconnected relay must not leave stale native scans running.
        abort_active(&active).await;

        if *shutdown.borrow() {
            abort_active(&active).await;
            return Ok(());
        }

        let connected = match result {
            Ok(()) => {
                warn!("gateway connection closed");
                true
            }
            Err(error) => {
                warn!(%error, "gateway connection failed");
                false
            }
        };

        if connected {
            backoff = Duration::from_secs(1);
        }

        if let Some(route) = refresh_gateway_route(&config, &gateway_ws_url).await {
            if route != gateway_ws_url {
                info!(gateway = %route, "updated gateway route");
                gateway_ws_url = route;
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    abort_active(&active).await;
                    return Ok(());
                }
            }
        }

        if !connected {
            backoff = std::cmp::min(backoff.saturating_mul(2), Duration::from_secs(30));
        }
    }
}

async fn refresh_gateway_route(
    config: &AgentConfig,
    failed_gateway_ws_url: &str,
) -> Option<String> {
    let endpoint = format!(
        "{}/api/agent/route",
        config.control_url.trim_end_matches('/')
    );

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let response = match client
        .post(endpoint)
        .header("x-device-id", &config.device_id)
        .bearer_auth(&config.device_token)
        .json(&serde_json::json!({
            "failedGatewayWsUrl": failed_gateway_ws_url,
        }))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            warn!(%error, "gateway route refresh failed");
            return None;
        }
    };

    if !response.status().is_success() {
        warn!(
            status = %response.status(),
            "gateway route refresh rejected"
        );
        return None;
    }

    let route: RouteResponse = match response.json().await {
        Ok(route) => route,
        Err(error) => {
            warn!(%error, "invalid gateway route response");
            return None;
        }
    };

    if !route.gateway_ws_url.starts_with("ws://") && !route.gateway_ws_url.starts_with("wss://") {
        warn!("route response returned a non-WebSocket URL");
        return None;
    }

    if let Some(relay_id) = route.relay_id.as_deref() {
        info!(
            relay = relay_id,
            region = route.region.as_deref().unwrap_or("unknown"),
            "selected regional relay"
        );
    }

    Some(route.gateway_ws_url)
}

async fn abort_active(active: &Arc<Mutex<HashMap<String, ActiveRequest>>>) {
    let handles: Vec<_> = active
        .lock()
        .await
        .drain()
        .map(|(_, request)| request)
        .collect();
    for request in handles {
        request.cancelled.store(true, Ordering::Relaxed);
        request.handle.abort();
    }
}

async fn connected_loop(
    config: &AgentConfig,
    gateway_ws_url: &str,
    policy: Arc<PathPolicy>,
    terminals: TerminalManager,
    tasks: TaskManager,
    active: Arc<Mutex<HashMap<String, ActiveRequest>>>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<()> {
    let capabilities = config.capabilities;
    let mut request = gateway_ws_url.to_owned().into_client_request()?;
    request.headers_mut().insert(
        HeaderName::from_static("x-device-id"),
        HeaderValue::from_str(&config.device_id)?,
    );
    request.headers_mut().insert(
        HeaderName::from_static("authorization"),
        HeaderValue::from_str(&format!("Bearer {}", config.device_token))?,
    );

    let (stream, _) = connect_async(request).await?;
    info!("connected to gateway");
    // Checked per connection, so removing the sudoers drop-in or the ceiling
    // shows up at the next reconnect (and the gateway falls back to user).
    let agent_root = privilege::agent_is_root();
    let root_capable = tokio::task::spawn_blocking(move || privilege::root_capable(capabilities))
        .await
        .unwrap_or(false);
    let mut hello_capabilities: Vec<String> = vec![
        "fs".into(),
        "xlsx-read".into(),
        "docx-read".into(),
        "process".into(),
        "task".into(),
        "pty".into(),
        "system".into(),
        // process_kill honours expectedStartTime (refuses a reused PID); the
        // gateway ends processes from the apps only on agents that say so.
        "process-kill-start-time".into(),
        // machine_power, and bootId/bootTime in health_snapshot for the
        // gateway's "came back" check.
        "machine-power".into(),
        // endpoint_check: HTTP, TCP and TLS checks from this machine
        // (the gateway's endpoint checks "via device").
        "endpoint-check".into(),
        // listening_ports, firewall_status and security_summary (Ağ ve
        // güvenlik in the apps).
        "network-security".into(),
        // gpus and temperatures in health_snapshot (GPU, VRAM and CPU
        // temperature on İzleme; gpu_temp_high / cpu_temp_high alerts).
        "gpu".into(),
        // B03: approved operations carry an operation id, are journaled
        // before they run (operation_accepted/operation_running) and can be
        // asked about after a lost connection (operation_status).
        "operations".into(),
        // P6b: operation_journal_reset (a person's approved reset of a
        // corrupt journal from an app); hello carries operationJournal.
        "operation-journal-reset".into(),
    ];
    if root_capable {
        hello_capabilities.push("root-capable".into());
    }
    // wecommander-sandboxd answers this account: sandbox_* actions work
    // (scripts/install-linux-sandbox.sh, sandbox_ops.rs).
    let sandbox_on = sandbox_ops::available().await;
    if sandbox_on {
        hello_capabilities.push("sandbox".into());
    }
    // The Windows admin helper answers: service, power and task changes
    // work without the agent being elevated (windows_helper.rs).
    #[cfg(windows)]
    if windows_helper::available().await {
        hello_capabilities.push("windows-helper".into());
    }
    if agent_root {
        hello_capabilities.push("agent-root".into());
    }
    // Started by a WECOMMANDER desktop app: that app installs agent updates
    // (the gateway's remote update asks the app, not the installer).
    if parent_watch::parent_from_env().is_some() {
        hello_capabilities.push("app-managed".into());
    }

    let device_for_journal = config.device_id.clone();
    let operation_journal =
        tokio::task::spawn_blocking(move || operation_journal::health(&device_for_journal))
            .await
            .unwrap_or("corrupt");

    let (writer, mut reader) = stream.split();
    let writer = Arc::new(Mutex::new(writer));

    send(
        &writer,
        AgentMessage::Hello {
            device_id: config.device_id.clone(),
            hostname: hostname::get()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            os: std::env::consts::OS.to_owned(),
            version: VERSION.to_owned(),
            capabilities: hello_capabilities,
            root_capable,
            agent_root,
            operation_journal: operation_journal.to_owned(),
            machine_key: machine_key::get(),
        },
    )
    .await?;

    // Pre-sign-in presence (docs/DEVICE_PRESENCE.md): the app's agent gives
    // the Windows admin helper a presence key, once per run, and again when
    // the gateway refused the helper's key.
    #[cfg(windows)]
    if parent_watch::parent_from_env().is_some() {
        static PRESENCE_TRIED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        // Until one attempt went through (a failed one is tried again at the
        // next connection).
        let only_if_refused = PRESENCE_TRIED.load(Ordering::Relaxed);
        let (server, device_id, token) = (
            config.control_url.clone(),
            config.device_id.clone(),
            config.device_token.clone(),
        );
        tokio::spawn(async move {
            match windows_helper::ensure_presence(&server, &device_id, &token, only_if_refused)
                .await
            {
                // No helper (yet): asked again at the next connection.
                Ok(None) => {}
                Ok(Some(configured)) => {
                    PRESENCE_TRIED.store(true, Ordering::Relaxed);
                    if configured {
                        info!("admin helper presence configured");
                    }
                }
                Err(error) => warn!(%error, "admin helper presence setup failed"),
            }
        });
    }

    let heartbeat_writer = Arc::clone(&writer);
    let heartbeat = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(20));
        loop {
            interval.tick().await;
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|value| value.as_secs())
                .unwrap_or(0)
                .to_string();
            if send(&heartbeat_writer, AgentMessage::Heartbeat { timestamp })
                .await
                .is_err()
            {
                break;
            }
        }
    });

    // Liveness: once the gateway has shown that it pings (every 20 s), a
    // silence longer than GATEWAY_SILENCE means the path is dead even if the
    // local TCP socket still looks open (for example behind a proxy), so the
    // connection is dropped and the normal reconnect with backoff takes over.
    // Older gateways that never ping are not affected.
    const GATEWAY_SILENCE: Duration = Duration::from_secs(90);
    let mut gateway_pings = false;
    // Sandboxes turned on or off by the owner's installer while connected:
    // reconnect, so hello carries the new `sandbox` capability (no app or
    // agent restart needed).
    let (sandbox_changed_tx, mut sandbox_changed) = tokio::sync::oneshot::channel::<()>();
    let sandbox_watch = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(120)).await;
            if sandbox_ops::available().await != sandbox_on {
                let _ = sandbox_changed_tx.send(());
                break;
            }
        }
    });
    let _sandbox_watch = AbortOnDrop(sandbox_watch);
    loop {
        let message = tokio::select! {
            Ok(()) = &mut sandbox_changed => {
                heartbeat.abort();
                return Err(anyhow!("sandboxes were turned {} on this machine; reconnecting", if sandbox_on { "off" } else { "on" }));
            }
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
                continue;
            }
            message = tokio::time::timeout(GATEWAY_SILENCE, reader.next()) => match message {
                Ok(message) => message,
                Err(_) if gateway_pings => {
                    heartbeat.abort();
                    return Err(anyhow!("gateway silent for {}s; reconnecting", GATEWAY_SILENCE.as_secs()));
                }
                Err(_) => continue,
            },
        };

        let Some(message) = message else {
            break;
        };
        let message = message?;
        match message {
            Message::Text(text) => {
                let gateway: GatewayMessage = match serde_json::from_str(&text) {
                    Ok(value) => value,
                    Err(error) => {
                        warn!(%error, "invalid gateway message");
                        continue;
                    }
                };

                match gateway {
                    GatewayMessage::Request {
                        request_id,
                        action,
                        approval_token,
                        start_paused,
                        undo_scope,
                        operation_id,
                    } => {
                        // The journal reset is never journaled (the journal
                        // is what it repairs); it runs as a plain request.
                        let operation_id = operation_id
                            .filter(|_| !matches!(action, AgentAction::OperationJournalReset));
                        if let Some(operation_id) = operation_id {
                            // An approved operation is not tied to this
                            // connection: a dropped socket or a gateway
                            // timeout does not stop it, its outcome goes to
                            // the journal and the gateway asks for it later.
                            let run = OperationRun {
                                writer: Arc::clone(&writer),
                                request_id,
                                operation_id,
                                action,
                                approval_token,
                                approval_key: config.approval_key.clone(),
                                device_id: config.device_id.clone(),
                                policy: Arc::clone(&policy),
                                terminals: terminals.clone(),
                                tasks: tasks.clone(),
                                undo_scope,
                                capabilities,
                            };
                            // Journaled before the next message is read, so
                            // an operation_status that follows this request
                            // sees it (and never tombstones it).
                            if accept_operation(&run).await {
                                tokio::spawn(run_operation(run));
                            }
                            continue;
                        }
                        let task_writer = Arc::clone(&writer);
                        let task_policy = Arc::clone(&policy);
                        let task_terminals = terminals.clone();
                        let persistent_tasks = tasks.clone();
                        let active_map = Arc::clone(&active);
                        let id_for_task = request_id.clone();
                        let approval_key = config.approval_key.clone();
                        let device_id = config.device_id.clone();
                        let is_search = matches!(
                            &action,
                            AgentAction::FsSearch { .. } | AgentAction::TextSearch { .. }
                        );
                        let cancelled = Arc::new(AtomicBool::new(false));
                        let task_cancelled = Arc::clone(&cancelled);
                        let paused =
                            Arc::new(AtomicBool::new(is_search && start_paused.unwrap_or(false)));
                        let task_paused = Arc::clone(&paused);
                        // Register the handle before allowing a fast task to complete.
                        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<()>();

                        let handle = tokio::spawn(async move {
                            if start_rx.await.is_err() {
                                return;
                            }
                            let (progress_tx, mut progress_rx) =
                                tokio::sync::mpsc::channel::<serde_json::Value>(8);
                            let progress_writer = Arc::clone(&task_writer);
                            let progress_request = id_for_task.clone();
                            let progress_forwarder = tokio::spawn(async move {
                                while let Some(progress) = progress_rx.recv().await {
                                    let items =
                                        progress["items"].as_array().cloned().unwrap_or_default();
                                    let scanned_entries =
                                        progress["scannedEntries"].as_u64().unwrap_or(0) as usize;
                                    let scanned_bytes =
                                        progress["scannedBytes"].as_u64().unwrap_or(0);
                                    let checkpoint = progress
                                        .get("checkpoint")
                                        .filter(|value| !value.is_null())
                                        .cloned();
                                    if send(
                                        &progress_writer,
                                        AgentMessage::SearchProgress {
                                            request_id: progress_request.clone(),
                                            items,
                                            scanned_entries,
                                            scanned_bytes,
                                            checkpoint,
                                        },
                                    )
                                    .await
                                    .is_err()
                                    {
                                        break;
                                    }
                                }
                            });
                            let result = ops::execute(
                                ops::ExecutionContext {
                                    policy: &task_policy,
                                    terminals: &task_terminals,
                                    tasks: &persistent_tasks,
                                    approval_token: approval_token.as_deref(),
                                    approval_key: &approval_key,
                                    device_id: &device_id,
                                    undo_scope: undo_scope.as_ref(),
                                    cancelled: task_cancelled,
                                    paused: task_paused,
                                    // Consume the sender on every path. If this is not a
                                    // search, then_some drops it immediately, allowing the
                                    // progress forwarder to exit instead of deadlocking the
                                    // normal operation while waiting for a channel close.
                                    search_progress: is_search.then_some(progress_tx),
                                    capabilities,
                                    pre_authorized: false,
                                },
                                action,
                            )
                            .await;
                            // Flush ordered progress messages before the terminal result.
                            let _ = progress_forwarder.await;

                            let message = match result {
                                Ok(data) => AgentMessage::Result {
                                    request_id: id_for_task.clone(),
                                    ok: true,
                                    data: Some(data),
                                    error: None,
                                },
                                Err(error) => AgentMessage::Result {
                                    request_id: id_for_task.clone(),
                                    ok: false,
                                    data: None,
                                    error: Some(AgentError {
                                        code: "operation_failed".into(),
                                        message: error.to_string(),
                                    }),
                                },
                            };

                            if let Err(error) = send(&task_writer, message).await {
                                error!(%error, "failed to send operation result");
                            }
                            active_map.lock().await.remove(&id_for_task);
                        });

                        active.lock().await.insert(
                            request_id,
                            ActiveRequest {
                                handle: handle.abort_handle(),
                                cancelled,
                                paused,
                                is_search,
                            },
                        );
                        let _ = start_tx.send(());
                    }
                    GatewayMessage::OperationStatus {
                        request_id,
                        operation_id,
                    } => {
                        let device_id = config.device_id.clone();
                        let op = operation_id.clone();
                        let answer = tokio::task::spawn_blocking(move || {
                            operation_journal::status(&device_id, &op)
                        })
                        .await
                        .map_err(|error| anyhow!("operation journal task failed: {error}"))
                        .and_then(|answer| answer);
                        let reply = match answer {
                            Ok(status) => AgentMessage::OperationStatus {
                                request_id,
                                operation_id,
                                state: status.state.into(),
                                result: status.result,
                                error: status.error,
                            },
                            Err(error) => AgentMessage::OperationStatus {
                                request_id,
                                operation_id,
                                state: "error".into(),
                                result: None,
                                error: Some(error.to_string()),
                            },
                        };
                        send(&writer, reply).await?;
                    }
                    GatewayMessage::Cancel { request_id } => {
                        let request = active.lock().await.get(&request_id).cloned();
                        if let Some(request) = request {
                            request.cancelled.store(true, Ordering::Relaxed);
                            // Tokio abort does not stop a running blocking scan.
                            // Let the scan observe cancellation and finish cooperatively.
                            if !request.is_search {
                                active.lock().await.remove(&request_id);
                                request.handle.abort();
                            }
                        }
                    }
                    GatewayMessage::SearchControl { request_id, paused } => {
                        let request = active.lock().await.get(&request_id).cloned();
                        if let Some(request) = request {
                            if request.is_search && !request.cancelled.load(Ordering::Relaxed) {
                                request.paused.store(paused, Ordering::Relaxed);
                                send(
                                    &writer,
                                    AgentMessage::SearchControlAck { request_id, paused },
                                )
                                .await?;
                            }
                        }
                    }
                    GatewayMessage::Ping { .. } => {}
                }
            }
            Message::Close(_) => break,
            Message::Ping(payload) => {
                gateway_pings = true;
                writer.lock().await.send(Message::Pong(payload)).await?;
            }
            _ => {}
        }
    }

    heartbeat.abort();
    Ok(())
}

/// Aborts a background task when the connection it belongs to ends.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct OperationRun<S> {
    writer: Arc<Mutex<S>>,
    request_id: String,
    operation_id: String,
    action: AgentAction,
    approval_token: Option<String>,
    approval_key: String,
    device_id: String,
    policy: Arc<PathPolicy>,
    terminals: TerminalManager,
    tasks: TaskManager,
    undo_scope: Option<protocol::UndoScope>,
    capabilities: config::DeviceCapabilities,
}

fn operation_refusal(request_id: &str, code: &str, message: String) -> AgentMessage {
    AgentMessage::Result {
        request_id: request_id.to_owned(),
        ok: false,
        data: None,
        error: Some(AgentError {
            code: code.into(),
            message,
        }),
    }
}

/// B03, first half, in message order: authorize the approved operation and
/// journal it as accepted (fsync), then send `operation_accepted`. A known
/// operation id or nonce, a refused approval or an unusable journal ends it
/// here with an error result; nothing runs. Returns whether it may run.
async fn accept_operation<S>(run: &OperationRun<S>) -> bool
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let capabilities = run.capabilities;
    let token = run.approval_token.clone();
    let key = run.approval_key.clone();
    let device_id = run.device_id.clone();
    let operation_id = run.operation_id.clone();
    let action = run.action.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let nonce = ops::authorize(capabilities, token.as_deref(), &key, &device_id, &action)
            .map_err(|error| ("operation_failed", error.to_string()))?;
        match operation_journal::begin(
            &device_id,
            &operation_id,
            nonce.as_deref(),
            action.kind_name(),
        ) {
            Ok(operation_journal::Begin::Started) => Ok(()),
            Ok(operation_journal::Begin::Known(status)) => Err((
                "operation_already_recorded",
                format!(
                    "operation already recorded on this device ({}); it does not run again",
                    status.state
                ),
            )),
            Err(error) => Err(("operation_refused", error.to_string())),
        }
    })
    .await
    .unwrap_or_else(|_| Err(("operation_refused", "operation journal task failed".into())));
    if let Err((code, message)) = outcome {
        let _ = send(
            &run.writer,
            operation_refusal(&run.request_id, code, message),
        )
        .await;
        return false;
    }
    let _ = send(
        &run.writer,
        AgentMessage::OperationAccepted {
            request_id: run.request_id.clone(),
            operation_id: run.operation_id.clone(),
        },
    )
    .await;
    true
}

/// B03, second half, not tied to the connection: journal running →
/// `operation_running` → run → journal the outcome → result. A dropped socket
/// or a gateway timeout does not stop it; the gateway asks the journal later.
async fn run_operation<S>(run: OperationRun<S>)
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let OperationRun {
        writer,
        request_id,
        operation_id,
        action,
        approval_token,
        approval_key,
        device_id,
        policy,
        terminals,
        tasks,
        undo_scope,
        capabilities,
    } = run;
    if let Err(error) = operation_journal::running(&device_id, &operation_id) {
        // Fail closed: what cannot be journaled does not run.
        let _ = send(
            &writer,
            operation_refusal(&request_id, "operation_refused", error.to_string()),
        )
        .await;
        return;
    }
    let _ = send(
        &writer,
        AgentMessage::OperationRunning {
            request_id: request_id.clone(),
            operation_id: operation_id.clone(),
        },
    )
    .await;
    let result = ops::execute(
        ops::ExecutionContext {
            policy: &policy,
            terminals: &terminals,
            tasks: &tasks,
            approval_token: approval_token.as_deref(),
            approval_key: &approval_key,
            device_id: &device_id,
            undo_scope: undo_scope.as_ref(),
            cancelled: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            search_progress: None,
            capabilities,
            pre_authorized: true,
        },
        action,
    )
    .await;
    if let Err(error) = operation_journal::finish(&device_id, &operation_id, &result) {
        error!(%error, "cannot journal the operation outcome");
    }
    let message = match result {
        Ok(data) => AgentMessage::Result {
            request_id,
            ok: true,
            data: Some(data),
            error: None,
        },
        Err(error) => operation_refusal(&request_id, "operation_failed", error.to_string()),
    };
    if let Err(error) = send(&writer, message).await {
        // The gateway asks for it again (operation_status) after reconnecting.
        warn!(%error, "operation result not delivered; it stays in the journal");
    }
}

async fn send<S>(writer: &Arc<Mutex<S>>, message: AgentMessage) -> Result<()>
where
    S: Sink<Message> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let payload = serde_json::to_string(&message)?;
    writer
        .lock()
        .await
        .send(Message::Text(payload.into()))
        .await?;
    Ok(())
}
