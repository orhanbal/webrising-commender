//! Server management for MCP: the same fixed scripts as the apps' "Sunucu
//! yönetimi" (`wc-server`), run with `sh` on this machine instead of over
//! SSH. Nothing is installed; changes need root (or sudo without a
//! password) and refuse the processes that keep the server reachable.

use anyhow::{anyhow, Result};
use serde_json::Value;

use crate::protocol::AgentAction;

const MAX_OUTPUT: usize = 4 * 1024 * 1024;

/// Runs a script with this machine's `sh`; the output is capped like the
/// SSH runner's.
#[cfg(target_os = "linux")]
struct Local;

#[cfg(target_os = "linux")]
impl wc_server::Shell for Local {
    async fn run_script(&self, script: &str, secs: u64) -> Result<String, String> {
        let child = tokio::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("sh could not start: {e}"))?;
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(secs),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| "Sunucu zamanında yanıt vermedi.".to_owned())?
        .map_err(|e| e.to_string())?;
        let mut stdout = out.stdout;
        stdout.truncate(MAX_OUTPUT);
        Ok(String::from_utf8_lossy(&stdout).into_owned())
    }
}

/// Runs Docker as an argument vector, no shell: container names and log
/// windows from the request are separate arguments (validated in
/// `wc_server` before this runs). Both streams are capped like the scripts'.
#[cfg(target_os = "linux")]
impl wc_server::Exec for Local {
    async fn exec(&self, argv: &[String], secs: u64) -> Result<wc_server::ExecOutput, String> {
        let (program, args) = argv.split_first().ok_or("empty command")?;
        let child = tokio::process::Command::new(program)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("{program} could not start: {e}"))?;
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(secs),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| "Docker zamanında yanıt vermedi.".to_owned())?
        .map_err(|e| e.to_string())?;
        let text = |mut bytes: Vec<u8>| {
            bytes.truncate(MAX_OUTPUT);
            String::from_utf8_lossy(&bytes).into_owned()
        };
        Ok(wc_server::ExecOutput {
            code: out.status.code().unwrap_or(-1),
            stdout: text(out.stdout),
            stderr: text(out.stderr),
        })
    }
}

fn json<T: serde::Serialize>(value: T) -> Result<Value> {
    Ok(serde_json::to_value(value)?)
}

#[cfg(target_os = "linux")]
pub async fn execute(action: AgentAction) -> Result<Value> {
    let sh = Local;
    let done = |r: Result<String, String>| -> Result<Value> {
        r.map(|_| serde_json::json!({ "ok": true }))
            .map_err(|e| anyhow!(e))
    };
    match action {
        AgentAction::ServerOverview => {
            json(wc_server::overview(&sh).await.map_err(|e| anyhow!(e))?)
        }
        AgentAction::ServerDiskUsage { path } => json(
            wc_server::disk_usage(&sh, path, &|_, _| {})
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::ServerCleanupScan => {
            json(wc_server::cleanup_scan(&sh).await.map_err(|e| anyhow!(e))?)
        }
        AgentAction::ServerCleanupRun { ids } => json(
            wc_server::cleanup_run(&sh, ids)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::ServerProcesses => {
            json(wc_server::processes(&sh).await.map_err(|e| anyhow!(e))?)
        }
        AgentAction::ServerTimersList => timers_list(&sh).await,
        AgentAction::ServerProcessSignal {
            pid,
            name,
            action,
            confirm_database,
        } => done(
            wc_server::process_signal(&sh, pid, name, action, confirm_database.unwrap_or(false))
                .await,
        ),
        AgentAction::ServerRestartOwner { owner_kind, id } => {
            done(wc_server::restart_owner(&sh, owner_kind, id).await)
        }
        AgentAction::DockerContainersList { daemon } => json(
            wc_server::docker_containers(&sh, daemon.as_deref())
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::DockerContainerLogs {
            daemon,
            container,
            tail,
            since,
        } => json(
            wc_server::container_logs(&sh, &container, daemon.as_deref(), tail, since.as_deref())
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::DockerContainerAction {
            daemon,
            container,
            action,
        } => json(
            wc_server::container_action(&sh, &container, daemon.as_deref(), &action)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::ServiceList => {
            json(wc_server::service_list(&sh).await.map_err(|e| anyhow!(e))?)
        }
        AgentAction::ListeningPorts => json(
            wc_server::listening_ports(&sh)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::FirewallStatus => json(
            wc_server::firewall_status(&sh)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::SecuritySummary => json(
            wc_server::security_summary(&sh)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::ServiceAction { unit, action } => json(
            wc_server::service_action(&sh, &unit, &action)
                .await
                .map_err(|e| anyhow!(e))?,
        ),
        AgentAction::MachinePower {
            action,
            confirm_name,
            device_name,
            delay_seconds,
        } => {
            let names: Vec<&str> = device_name.as_deref().into_iter().collect();
            let result = wc_server::machine_power(
                &sh,
                &action,
                &confirm_name,
                &names,
                delay_seconds,
                crate::power_ops::dry_run(),
            )
            .await
            .map_err(|e| anyhow!(e))?;
            Ok(crate::power_ops::linux_value(result))
        }
        other => Err(anyhow!("not a server action: {}", other.kind_name())),
    }
}

/// Timers and cron entries as the agent's user sees them (no root needed),
/// with `unreadable`: what could not be read or is never read, so a short
/// list is not mistaken for a complete one. Unreadable cron files are listed
/// there instead of as empty entries.
#[cfg(target_os = "linux")]
async fn timers_list<S: wc_server::Shell>(sh: &S) -> Result<Value> {
    let mut timers = wc_server::timers(sh).await.map_err(|e| anyhow!(e))?;
    let unreadable = wc_server::timers_unreadable(&timers);
    timers
        .cron
        .retain(|entry| !wc_server::cron_unreadable(entry));
    let mut value = json(&timers)?;
    if let Some(object) = value.as_object_mut() {
        object.insert("unreadable".into(), json(unreadable)?);
    }
    Ok(value)
}

/// The scripts are written for Linux (procfs, systemd, GNU find). On
/// Windows the services come from the Service Control Manager
/// (windows_services.rs) and on macOS from launchd's system domain
/// (macos_services.rs), in the same shapes; the rest refuse.
#[cfg(not(target_os = "linux"))]
pub async fn execute(action: AgentAction) -> Result<Value> {
    let _ = (MAX_OUTPUT, json::<()>);
    #[cfg(windows)]
    match &action {
        AgentAction::ListeningPorts => {
            return json(
                crate::windows_security::listening_ports()
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::FirewallStatus => {
            return json(
                crate::windows_security::firewall_status()
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::SecuritySummary => {
            return json(crate::windows_security::security_summary().await)
        }
        AgentAction::ServiceList => {
            let list = crate::windows_services::service_list()
                .await
                .map_err(|e| anyhow!(e))?;
            let mut value = serde_json::to_value(list)?;
            // The apps enable the service buttons on `privilege` or on this:
            // service_action goes through the admin helper then.
            let helper = crate::windows_helper::available().await;
            value["windowsHelper"] = serde_json::Value::Bool(helper);
            // Apps that only know `privilege` (macOS, iOS, Android, tray)
            // enable the buttons too.
            if helper && value["privilege"].as_str().unwrap_or("").is_empty() {
                value["privilege"] = serde_json::Value::String("admin".into());
            }
            return Ok(value);
        }
        AgentAction::ServiceAction { unit, action } => {
            return match crate::windows_services::service_action(unit, action).await {
                Ok(result) => json(result),
                // Not elevated: the admin helper does it when installed
                // (the gateway's approval and policy checks already ran).
                Err(error) if crate::windows_helper::is_needs_admin(&error) => {
                    crate::windows_helper::service_action_via_helper(unit, action, error).await
                }
                Err(error) => Err(anyhow!(error)),
            };
        }
        AgentAction::ServerCleanupScan => {
            return json(
                crate::windows_cleanup::scan()
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::ServerCleanupRun { ids } => {
            return json(
                crate::windows_cleanup::cleanup(ids.clone())
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::MachinePower {
            action,
            confirm_name,
            device_name,
            delay_seconds,
        } => {
            return crate::power_ops::windows(
                action,
                confirm_name,
                device_name.as_deref(),
                *delay_seconds,
            )
            .await
            .map_err(|e| anyhow!(e))
        }
        _ => {}
    }
    #[cfg(target_os = "macos")]
    match &action {
        AgentAction::ListeningPorts => {
            return json(
                crate::macos_security::listening_ports()
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::FirewallStatus => return json(crate::macos_security::firewall_status().await),
        AgentAction::SecuritySummary => {
            return json(crate::macos_security::security_summary().await)
        }
        AgentAction::ServiceList => {
            return json(
                crate::macos_services::service_list()
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::ServiceAction { unit, action } => {
            return json(
                crate::macos_services::service_action(unit, action)
                    .await
                    .map_err(|e| anyhow!(e))?,
            )
        }
        AgentAction::MachinePower {
            action,
            confirm_name,
            device_name,
            delay_seconds,
        } => {
            return crate::power_ops::macos(
                action,
                confirm_name,
                device_name.as_deref(),
                *delay_seconds,
            )
            .await
            .map_err(|e| anyhow!(e))
        }
        _ => {}
    }
    Err(anyhow!(
        "server_unsupported: {} works on Linux servers only",
        action.kind_name()
    ))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn action(json: serde_json::Value) -> AgentAction {
        serde_json::from_value(json).unwrap()
    }

    #[tokio::test]
    async fn the_gateway_actions_run_the_app_scripts_here() {
        let overview = execute(action(serde_json::json!({ "kind": "server_overview" })))
            .await
            .unwrap();
        assert!(overview["cpus"].as_u64().unwrap_or(0) >= 1, "{overview}");
        assert!(!overview["disks"].as_array().unwrap().is_empty());

        let scan = execute(action(serde_json::json!({ "kind": "server_cleanup_scan" })))
            .await
            .unwrap();
        assert!(scan["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == "journal"));

        let processes = execute(action(serde_json::json!({ "kind": "server_processes" })))
            .await
            .unwrap();
        let me = std::process::id() as u64;
        assert!(processes["processes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["pid"].as_u64() == Some(me)));

        let timers = execute(action(serde_json::json!({ "kind": "server_timers_list" })))
            .await
            .unwrap();
        assert!(timers["timers"].is_array(), "{timers}");
        assert!(timers["cron"].is_array());
        assert!(timers["unreadable"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["source"] == "other users"));
    }

    #[test]
    fn change_actions_carry_the_gateway_field_names() {
        let a = action(serde_json::json!({
            "kind": "server_process_signal", "pid": 42, "name": "nginx", "action": "reap", "confirmDatabase": false
        }));
        assert_eq!(a.kind_name(), "server_process_signal");
        assert_eq!(a.risk(), crate::protocol::Risk::High);
        let r = action(
            serde_json::json!({ "kind": "server_restart_owner", "ownerKind": "service", "id": "nginx.service" }),
        );
        assert!(
            matches!(r, AgentAction::ServerRestartOwner { ref owner_kind, .. } if owner_kind == "service")
        );
        let c = action(serde_json::json!({ "kind": "server_cleanup_run", "ids": ["apt-cache"] }));
        assert_eq!(c.risk(), crate::protocol::Risk::High);
    }

    #[test]
    fn docker_actions_carry_the_gateway_field_names_and_risk() {
        let list = action(serde_json::json!({ "kind": "docker_containers_list" }));
        assert_eq!(list.risk(), crate::protocol::Risk::Low);
        let logs = action(serde_json::json!({
            "kind": "docker_container_logs", "daemon": "u1000", "container": "web", "tail": 50, "since": "10m"
        }));
        assert_eq!(logs.kind_name(), "docker_container_logs");
        assert_eq!(logs.risk(), crate::protocol::Risk::Low);
        let act = action(serde_json::json!({
            "kind": "docker_container_action", "daemon": "system", "container": "web", "action": "restart"
        }));
        assert_eq!(act.risk(), crate::protocol::Risk::High);
        assert!(
            matches!(act, AgentAction::DockerContainerAction { ref action, .. } if action == "restart")
        );
        // Local stdio mode passes the MCP arguments as they are: the daemon
        // may be left out or named by the container (`ref@u<uid>`).
        let rootless = action(serde_json::json!({
            "kind": "docker_container_action", "container": "web@u1000", "action": "stop"
        }));
        assert!(matches!(
            rootless,
            AgentAction::DockerContainerAction { daemon: None, ref container, .. } if container == "web@u1000"
        ));
        let one =
            action(serde_json::json!({ "kind": "docker_containers_list", "daemon": "u1000" }));
        assert!(
            matches!(one, AgentAction::DockerContainersList { daemon: Some(ref d) } if d == "u1000")
        );
    }

    #[tokio::test]
    async fn bad_docker_input_is_refused_before_anything_runs() {
        for (json, expected) in [
            (
                serde_json::json!({ "kind": "docker_container_action", "daemon": "system", "container": "web;reboot", "action": "stop" }),
                "invalid container",
            ),
            (
                serde_json::json!({ "kind": "docker_container_action", "daemon": "system", "container": "web", "action": "rm" }),
                "invalid action",
            ),
            (
                serde_json::json!({ "kind": "docker_container_logs", "daemon": "system", "container": "web", "since": "$(id)" }),
                "invalid since",
            ),
            (
                serde_json::json!({ "kind": "docker_container_logs", "daemon": "system", "container": "web@u1000" }),
                "invalid daemon",
            ),
            (
                serde_json::json!({ "kind": "docker_containers_list", "daemon": "u0" }),
                "invalid daemon",
            ),
        ] {
            let err = execute(action(json)).await.unwrap_err();
            assert!(err.to_string().contains(expected), "{err}");
        }
    }

    #[test]
    fn service_actions_carry_the_gateway_field_names_and_risk() {
        let list = action(serde_json::json!({ "kind": "service_list" }));
        assert_eq!(list.kind_name(), "service_list");
        assert_eq!(list.risk(), crate::protocol::Risk::Low);
        let act = action(
            serde_json::json!({ "kind": "service_action", "unit": "nginx.service", "action": "restart" }),
        );
        assert_eq!(act.kind_name(), "service_action");
        assert_eq!(act.risk(), crate::protocol::Risk::High);
        assert!(
            matches!(act, AgentAction::ServiceAction { ref unit, ref action } if unit == "nginx.service" && action == "restart")
        );
    }

    #[tokio::test]
    async fn bad_or_protected_service_actions_are_refused_before_anything_runs() {
        for (json, expected) in [
            (
                serde_json::json!({ "kind": "service_action", "unit": "sshd.service", "action": "stop" }),
                "korunan bir servis",
            ),
            (
                serde_json::json!({ "kind": "service_action", "unit": "wecommander-agent.service", "action": "restart" }),
                "korunan bir servis",
            ),
            (
                serde_json::json!({ "kind": "service_action", "unit": "nginx.service;reboot", "action": "stop" }),
                "Geçersiz servis adı",
            ),
            (
                serde_json::json!({ "kind": "service_action", "unit": "nginx.service", "action": "mask" }),
                "Geçersiz işlem",
            ),
        ] {
            let err = execute(action(json)).await.unwrap_err();
            assert!(err.to_string().contains(expected), "{err}");
        }
    }

    #[tokio::test]
    async fn the_service_list_runs_here_or_says_why_not() {
        // CI containers may have no systemd as PID 1: then the error says so.
        match execute(action(serde_json::json!({ "kind": "service_list" }))).await {
            Ok(list) => {
                assert!(list["items"].is_array(), "{list}");
                assert!(list["summary"]["total"].is_u64(), "{list}");
            }
            Err(err) => assert!(
                err.to_string().contains("systemd") || err.to_string().contains("systemctl"),
                "{err}"
            ),
        }
    }

    #[tokio::test]
    async fn network_and_security_reads_run_here() {
        for kind in ["listening_ports", "firewall_status", "security_summary"] {
            let a = action(serde_json::json!({ "kind": kind }));
            assert_eq!(a.kind_name(), kind);
            assert_eq!(a.risk(), crate::protocol::Risk::Low);
        }
        let ports = execute(action(serde_json::json!({ "kind": "listening_ports" })))
            .await
            .unwrap();
        assert!(ports["ports"].is_array(), "{ports}");
        assert!(ports["partial"].is_boolean(), "{ports}");
        let firewall = execute(action(serde_json::json!({ "kind": "firewall_status" })))
            .await
            .unwrap();
        assert!(firewall["summary"].is_string(), "{firewall}");
        let summary = execute(action(serde_json::json!({ "kind": "security_summary" })))
            .await
            .unwrap();
        let ids: Vec<&str> = summary["checks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["id"].as_str())
            .collect();
        assert!(
            ids.contains(&"firewall") && ids.contains(&"exposed_ports"),
            "{summary}"
        );
        assert!(summary["generatedAt"].is_string());
    }

    #[tokio::test]
    async fn unsafe_restarts_are_refused_before_anything_runs() {
        let err = execute(action(serde_json::json!({ "kind": "server_restart_owner", "ownerKind": "service", "id": "sshd.service" })))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("yeniden başlatılamaz"), "{err}");
    }
}
