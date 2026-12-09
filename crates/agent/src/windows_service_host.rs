#![cfg(windows)]

use crate::{config::AgentConfig, run_until_shutdown};
use anyhow::{anyhow, Context, Result};
use std::{ffi::OsString, path::PathBuf, sync::OnceLock, time::Duration};
use tokio::sync::watch;
use windows_service::{
    define_windows_service,
    service::{
        ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus,
        ServiceType,
    },
    service_control_handler::{self, ServiceControlHandlerResult},
    service_dispatcher,
};

const SERVICE_NAME: &str = "WebRisingCommender";
static CONFIG_PATH: OnceLock<PathBuf> = OnceLock::new();

define_windows_service!(ffi_service_main, service_main);

pub fn dispatch(config_path: PathBuf) -> Result<()> {
    CONFIG_PATH
        .set(config_path)
        .map_err(|_| anyhow!("Windows service config path was already initialized"))?;

    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
        .context("failed to connect to the Windows Service Control Manager")
}

fn service_main(_arguments: Vec<OsString>) {
    if let Err(error) = run_service() {
        eprintln!("WebRising Commender service failed: {error:#}");
    }
}

fn run_service() -> Result<()> {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let event_handler = move |control_event| -> ServiceControlHandlerResult {
        match control_event {
            ServiceControl::Stop => {
                let _ = shutdown_tx.send(true);
                ServiceControlHandlerResult::NoError
            }
            ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
            _ => ServiceControlHandlerResult::NotImplemented,
        }
    };

    let status_handle = service_control_handler::register(SERVICE_NAME, event_handler)
        .context("failed to register Windows service control handler")?;

    status_handle
        .set_service_status(status(
            ServiceState::StartPending,
            ServiceControlAccept::empty(),
        ))
        .context("failed to report Windows service StartPending state")?;

    // Initialize before marking the Windows service Running. A bad config
    // previously caused an immediate silent service exit with no useful status.
    let config_result = CONFIG_PATH
        .get()
        .cloned()
        .ok_or_else(|| anyhow!("Windows service config path is unavailable"))
        .and_then(|path| AgentConfig::load(&path));
    let config = match config_result {
        Ok(config) => config,
        Err(error) => {
            let _ = status_handle.set_service_status(ServiceStatus {
                exit_code: ServiceExitCode::ServiceSpecific(1), // Configuration inaccessible/invalid
                ..status(ServiceState::Stopped, ServiceControlAccept::empty())
            });
            return Err(error);
        }
    };

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = status_handle.set_service_status(ServiceStatus {
                exit_code: ServiceExitCode::ServiceSpecific(2), // Runtime initialization
                ..status(ServiceState::Stopped, ServiceControlAccept::empty())
            });
            return Err(error).context("failed to create Windows service async runtime");
        }
    };

    status_handle
        .set_service_status(status(ServiceState::Running, ServiceControlAccept::STOP))
        .context("failed to report Windows service Running state")?;
    let run_result = runtime.block_on(run_until_shutdown(
        config,
        crate::policy::private_paths(CONFIG_PATH.get().map(|p| p.as_path())),
        shutdown_rx,
    ));
    status_handle
        .set_service_status(ServiceStatus {
            exit_code: if run_result.is_ok() {
                ServiceExitCode::Win32(0)
            } else {
                ServiceExitCode::ServiceSpecific(3) // Agent runtime terminated unexpectedly
            },
            ..status(ServiceState::Stopped, ServiceControlAccept::empty())
        })
        .context("failed to report Windows service Stopped state")?;
    run_result
}

fn status(state: ServiceState, controls_accepted: ServiceControlAccept) -> ServiceStatus {
    ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted,
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 0,
        wait_hint: match state {
            ServiceState::StartPending => Duration::from_secs(15),
            _ => Duration::default(),
        },
        process_id: None,
    }
}
