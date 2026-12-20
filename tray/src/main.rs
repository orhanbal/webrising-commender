// WECOMMANDER Management Center: a tray app on the owner's own computer.
// It signs in through the browser, shows approval requests from every device
// as they arrive, approves or denies them, and turns autonomous mode on and
// off. It never runs device tools and never sees the account password, except
// the one typed to start autonomous mode, which goes straight to the gateway.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod alerts;
mod api;
mod containers;
mod downloads;
mod embedded;
mod endpoints;
mod fleet;
mod history;
#[cfg(target_os = "linux")]
mod hybrid;
#[cfg(not(target_os = "linux"))]
#[path = "hybrid_stub.rs"]
mod hybrid;
mod live;
mod netsec;
mod operations;
mod oplog;
mod perms;
mod power;
mod procs;
mod remediations;
mod removals;
mod sched;
mod selfupdate;
mod services;
mod store;
mod workspace;

use api::{Api, ApiError, AutonomyItem, Device, Me};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use store::Settings;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

/// Release builds stamp the CI version (WECOMMANDER_VERSION); local builds
/// show the crate version.
const VERSION: &str = match option_env!("WECOMMANDER_VERSION") {
    Some(v) => v,
    None => env!("CARGO_PKG_VERSION"),
};

const SYNC_EVERY: Duration = Duration::from_secs(4);
const TICK: Duration = Duration::from_secs(2);

#[derive(Clone)]
struct Link {
    id: String,
    secret: String,
    approve_url: String,
    deadline: Instant,
}

#[derive(Default)]
struct Inner {
    settings: Settings,
    token: Option<String>,
    me: Option<Me>,
    pending: Vec<ApprovalView>,
    devices: Vec<Device>,
    autonomy: Vec<AutonomyItem>,
    error: Option<String>,
    last_sync: Option<Instant>,
    synced_once: bool,
    seen: HashSet<String>,
    /// Requests this app approved or denied: not announced as "decided
    /// elsewhere" when they leave the pending list.
    decided_here: HashSet<String>,
    /// Linux: the desktop notification shown for each request, so it can be
    /// replaced when the request is decided elsewhere.
    notifications: HashMap<String, u32>,
    link: Option<Link>,
    /// The agent on this computer (Linux: systemd service).
    agent: Option<agent::AgentView>,
    agent_busy: bool,
    agent_version: Option<String>,
    agent_version_checked: Option<Instant>,
    /// The local AI operation log: last write and its error, if any.
    oplog: oplog::Status,
    /// İzleme: rates, sparklines, alerts and the last answer.
    monitor: fleet::Monitor,
    /// The İzleme tab is the one on screen.
    monitor_open: bool,
    /// The monitoring history (CSV) writer's last write or error.
    monitor_log: oplog::Status,
    /// This computer's own agent id (agent.json), read at most every minute.
    own_device_id: Option<String>,
    own_device_read: Option<Instant>,
    /// The Canlı Akış tab is the one on screen.
    live_open: bool,
    /// This app is running its own update (one at a time).
    self_updating: bool,
}

struct Menus {
    pending: MenuItem<Wry>,
    autonomy: MenuItem<Wry>,
    stop_autonomy: MenuItem<Wry>,
    notify: CheckMenuItem<Wry>,
    agent: CheckMenuItem<Wry>,
    account: MenuItem<Wry>,
}

struct AppState {
    dir: PathBuf,
    /// The agent inside the app (Linux desktop without the systemd service).
    embedded: Mutex<Option<embedded::Embedded>>,
    /// The agent runs inside this app (set once at start).
    has_embedded: bool,
    inner: Mutex<Inner>,
    tray: Mutex<Option<TrayIcon>>,
    menus: Mutex<Option<Menus>>,
    wake: tokio::sync::Notify,
    /// Runs the local AI operation log now (enabled, folder changed).
    oplog_wake: tokio::sync::Notify,
    /// Polls the fleet now (İzleme opened, history switched on).
    monitor_wake: tokio::sync::Notify,
    /// Canlı Akış opened or closed: the long poll starts or stops now.
    live_wake: tokio::sync::Notify,
    /// Linux: saved SSH hosts shared with remote AI through this computer
    /// (Hybrid Access), and the connector loop that serves them.
    #[cfg(target_os = "linux")]
    hybrid: hybrid::Hybrid,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalView {
    id: String,
    device_id: String,
    device_name: String,
    kind: String,
    summary: String,
    expires_at: String,
    created_at: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    phase: &'static str,
    server: String,
    approve_url: Option<String>,
    me: Option<Me>,
    pending: Vec<ApprovalView>,
    devices: Vec<Device>,
    autonomy: Vec<AutonomyItem>,
    error: Option<String>,
    synced_seconds_ago: Option<u64>,
    settings: Settings,
    autostart: bool,
    version: &'static str,
    agent: Option<agent::AgentView>,
    agent_busy: bool,
    agent_version: Option<String>,
    /// The window shows the SSH AI access tab (Linux).
    hybrid: bool,
    /// The agent inside the app is paired: its folders can be changed here.
    folders: bool,
    /// The local AI operation log's last write or error.
    oplog: oplog::Status,
    /// Suggested log folder: <Documents>/WECOMMANDER Kayıtları.
    oplog_suggested: String,
    /// The İzleme history writer's last write or error.
    monitor_log: oplog::Status,
    /// This computer's own device id, to mark its card.
    own_device_id: Option<String>,
    /// The update progress bar of each device that has one, by id.
    updates: HashMap<String, fleet::UpdateView>,
    /// Open (and acknowledged) server alerts: the Alarmlar tab's count.
    open_alerts: usize,
}

fn snapshot(app: &AppHandle) -> Snapshot {
    let state = app.state::<AppState>();
    let inner = state.inner.lock().unwrap();
    let phase = if inner.token.is_some() {
        "signedIn"
    } else if inner.link.is_some() {
        "linking"
    } else {
        "signedOut"
    };
    Snapshot {
        phase,
        server: inner.settings.server.clone(),
        approve_url: inner.link.as_ref().map(|l| l.approve_url.clone()),
        me: inner.me.clone(),
        pending: inner.pending.clone(),
        devices: inner.devices.clone(),
        autonomy: inner.autonomy.clone(),
        error: inner.error.clone(),
        synced_seconds_ago: inner.last_sync.map(|t| t.elapsed().as_secs()),
        settings: inner.settings.clone(),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        version: VERSION,
        agent: inner.agent.clone(),
        agent_busy: inner.agent_busy,
        agent_version: inner.agent_version.clone(),
        hybrid: cfg!(target_os = "linux"),
        // Not read from `embedded`: that lock is held while pairing.
        folders: state.has_embedded
            && inner
                .agent
                .as_ref()
                .is_some_and(|a| a.state != "notInstalled"),
        oplog: inner.oplog.clone(),
        oplog_suggested: suggested_log_folder(app).display().to_string(),
        monitor_log: inner.monitor_log.clone(),
        own_device_id: inner.own_device_id.clone(),
        updates: fleet::update_views(&inner.devices, now_seconds()),
        open_alerts: if inner.token.is_some() {
            alerts::open_now()
        } else {
            0
        },
    }
}

/// Seconds since the epoch.
fn now_seconds() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64 / 1000.0
}

/// A device's remote update is running (refresh faster while on screen).
fn devices_updating(inner: &Inner) -> bool {
    inner
        .devices
        .iter()
        .any(|d| d.update.as_ref().is_some_and(fleet::update_running))
}

fn publish(app: &AppHandle) {
    update_tray(app);
    let _ = app.emit("state", snapshot(app));
}

/// When the panel last lost focus; a tray click right after it is the same
/// click that took the focus away, so it must not open the panel again.
static LAST_HIDDEN: Mutex<Option<Instant>> = Mutex::new(None);

/// Place the window like the Windows notification center: a full-height
/// panel on the right edge of the screen's work area (above the taskbar).
fn place_panel(window: &tauri::WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let margin = (12.0 * scale).round() as i32;
    let width =
        ((400.0 * scale).round() as u32).min(area.size.width.saturating_sub(2 * margin as u32));
    let height = area.size.height.saturating_sub(2 * margin as u32);
    let x = area.position.x + area.size.width as i32 - width as i32 - margin;
    let y = area.position.y + margin;
    let _ = window.set_size(tauri::PhysicalSize::new(width, height));
    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        place_panel(&window);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hide_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

/// Tray click: open the panel, or close it when it is already open.
fn toggle_main(app: &AppHandle) {
    let recently_hidden = LAST_HIDDEN
        .lock()
        .unwrap()
        .map(|t| t.elapsed() < Duration::from_millis(400))
        .unwrap_or(false);
    let visible = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    if visible {
        hide_main(app);
    } else if !recently_hidden {
        show_main(app);
    }
}

fn tray_image(pending: bool, autonomy: bool) -> Option<Image<'static>> {
    let bytes: &[u8] = match (autonomy, pending) {
        (false, false) => include_bytes!("../icons/tray.png"),
        (false, true) => include_bytes!("../icons/tray-pending.png"),
        (true, false) => include_bytes!("../icons/tray-autonomy.png"),
        (true, true) => include_bytes!("../icons/tray-autonomy-pending.png"),
    };
    Image::from_bytes(bytes).ok()
}

fn update_tray(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (signed_in, pending, autonomy, notifications, email, agent_view, agent_busy) = {
        let inner = state.inner.lock().unwrap();
        (
            inner.token.is_some(),
            inner.pending.len(),
            inner.autonomy.len(),
            inner.settings.notifications,
            inner.me.as_ref().and_then(|m| m.email.clone()),
            inner.agent.clone(),
            inner.agent_busy,
        )
    };
    let tooltip = if !signed_in {
        "WECOMMANDER Yönetim Merkezi — bağlı değil".to_owned()
    } else {
        let mut text = match pending {
            0 => "WECOMMANDER — bekleyen onay yok".to_owned(),
            n => format!("WECOMMANDER — {n} bekleyen onay"),
        };
        if autonomy > 0 {
            text.push_str(&format!(" · otonom mod açık ({autonomy} cihaz)"));
        }
        let open_alerts = alerts::open_now();
        if open_alerts > 0 {
            text.push_str(&format!(" · {open_alerts} açık alarm"));
        }
        text
    };
    if let Some(tray) = state.tray.lock().unwrap().as_ref() {
        let _ = tray.set_icon(tray_image(pending > 0, autonomy > 0));
        let _ = tray.set_tooltip(Some(&tooltip));
    };
    if let Some(menus) = state.menus.lock().unwrap().as_ref() {
        let _ = menus.pending.set_text(match (signed_in, pending) {
            (false, _) => "Bağlı değil — bağlanmak için aç".to_owned(),
            (true, 0) => "Bekleyen onay yok".to_owned(),
            (true, n) => format!("Bekleyen onaylar: {n}"),
        });
        let _ = menus.autonomy.set_text(if autonomy > 0 {
            format!("Otonom mod açık: {autonomy} cihaz")
        } else {
            "Otonom mod kapalı".to_owned()
        });
        let _ = menus.stop_autonomy.set_enabled(signed_in && autonomy > 0);
        let _ = menus.notify.set_checked(notifications);
        let _ = menus.agent.set_text(match &agent_view {
            Some(a) => format!("Ajan çalışsın — {}", a.label.to_lowercase()),
            None => "Ajan çalışsın".to_owned(),
        });
        let _ = menus
            .agent
            .set_checked(agent_view.as_ref().is_some_and(|a| a.running()));
        let _ = menus.agent.set_enabled(
            !agent_busy
                && agent_view
                    .as_ref()
                    .is_some_and(|a| a.state != "notInstalled"),
        );
        let _ = menus.account.set_text(match (signed_in, email) {
            (false, _) => "Oturum aç…".to_owned(),
            (true, Some(email)) => format!("Oturumu kapat ({email})"),
            (true, None) => "Oturumu kapat".to_owned(),
        });
    };
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

/// Turkish name of an approval's operation kind.
fn kind_label(kind: &str) -> &str {
    match kind {
        "process_exec" => "Komut çalıştır",
        "process_kill" => "İşlemi sonlandır",
        "task_start" => "Arka plan görevi başlat",
        "task_cancel" => "Görevi iptal et",
        "terminal_start" => "Terminal aç",
        "terminal_stop" => "Terminali kapat",
        "terminal_input" => "Terminale yaz",
        "fs_delete" => "Dosya sil",
        "fs_move" => "Dosya taşı",
        other => other,
    }
}

/// One approval request as a notification. On Windows it is the system's
/// own notification with Approve / Deny buttons; it stays on screen until
/// answered and keeps its buttons in the notification center.
#[cfg(windows)]
fn notify_request(app: &AppHandle, item: &ApprovalView) {
    use tauri_winrt_notification::{IconCrop, Scenario, Toast};
    let identifier = app.config().identifier.clone();
    let what = if item.summary.is_empty() {
        kind_label(&item.kind).to_owned()
    } else {
        item.summary.clone()
    };
    let icon = app.state::<AppState>().dir.join("icon.png");
    let handle = app.clone();
    let id = item.id.clone();
    let device = item.device_name.clone();
    let mut toast = Toast::new(&identifier)
        .title(&format!("Onay bekliyor · {}", item.device_name))
        .text1(&what)
        .text2(&format!(
            "{} · yalnız bu işlem, bir kez",
            kind_label(&item.kind)
        ))
        .scenario(Scenario::Reminder)
        .add_button("Onayla", &format!("approve:{id}"))
        .add_button("Reddet", &format!("deny:{id}"))
        .on_activated(move |action| {
            let app = handle.clone();
            let device = device.clone();
            match action.as_deref().and_then(|a| a.split_once(':')) {
                Some((verb @ ("approve" | "deny"), request)) => {
                    let approve = verb == "approve";
                    let request = request.to_owned();
                    tauri::async_runtime::spawn(async move {
                        let Ok((api, token)) = session(&app) else {
                            return;
                        };
                        match api.decide(&token, &request, approve).await {
                            Ok(()) => notify(
                                &app,
                                "WECOMMANDER",
                                &format!(
                                    "{} · {}",
                                    device,
                                    if approve {
                                        "onaylandı, yapay zekâ bir kez çalıştırabilir"
                                    } else {
                                        "reddedildi"
                                    }
                                ),
                            ),
                            Err(e) => notify(&app, "WECOMMANDER", &e.message()),
                        }
                        sync(&app).await;
                    });
                }
                _ => show_main(&app),
            }
            Ok(())
        });
    if icon.exists() {
        toast = toast.icon(&icon, IconCrop::Square, "WECOMMANDER");
    }
    if toast.show().is_err() {
        notify(app, &format!("Onay bekliyor · {}", item.device_name), &what);
    }
}

/// Linux: a freedesktop notification with Onayla / Reddet actions (GNOME,
/// KDE and most desktops show them as buttons). It stays until answered or
/// until the request expires; when the request is decided elsewhere it is
/// replaced in place by a short notice.
#[cfg(target_os = "linux")]
fn notify_request(app: &AppHandle, item: &ApprovalView) {
    let what = if item.summary.is_empty() {
        kind_label(&item.kind).to_owned()
    } else {
        item.summary.clone()
    };
    let title = format!("Onay bekliyor · {}", item.device_name);
    let body = format!(
        "{what}\n{} · yalnız bu işlem, bir kez{}",
        kind_label(&item.kind),
        deadline_text(&item.expires_at)
    );
    let shown = notify_rust::Notification::new()
        .appname("WECOMMANDER")
        .summary(&title)
        .body(&body)
        .icon("wecommander-center")
        .action("approve", "Onayla")
        .action("deny", "Reddet")
        .action("default", "Aç")
        .hint(notify_rust::Hint::Category("im.received".into()))
        .urgency(notify_rust::Urgency::Critical)
        .timeout(notify_rust::Timeout::Never)
        .show();
    let Ok(handle) = shown else {
        notify(app, &title, &what);
        return;
    };
    app.state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .notifications
        .insert(item.id.clone(), handle.id());
    let app = app.clone();
    let id = item.id.clone();
    let device = item.device_name.clone();
    // wait_for_action blocks until a click or the notification closes.
    std::thread::spawn(move || {
        handle.wait_for_action(|action| match action {
            "approve" | "deny" => {
                let approve = action == "approve";
                let app = app.clone();
                let id = id.clone();
                let device = device.clone();
                tauri::async_runtime::spawn(async move {
                    decide_from_notification(&app, &id, &device, approve).await;
                });
            }
            "default" => show_main(&app),
            _ => {}
        });
    });
}

/// " · 15:28'e kadar" from an RFC 3339 deadline, in local time when known.
#[cfg(target_os = "linux")]
fn deadline_text(expires_at: &str) -> String {
    let Some(time) = expires_at.get(11..16) else {
        return String::new();
    };
    let local = std::process::Command::new("date")
        .args(["-d", expires_at, "+%H:%M"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|t| t.trim().to_owned())
        .filter(|t| t.len() == 5)
        .unwrap_or_else(|| format!("{time} UTC"));
    format!("\nSüre: {local}'e kadar")
}

/// Replace (Linux) or follow up (elsewhere) the request notification with a
/// short notice: "macOS'tan onaylandı · cihaz".
fn notify_decided_elsewhere(app: &AppHandle, id: &str, title: &str, body: &str) {
    #[cfg(target_os = "linux")]
    {
        let existing = app
            .state::<AppState>()
            .inner
            .lock()
            .unwrap()
            .notifications
            .remove(id);
        if let Some(existing) = existing {
            let replaced = notify_rust::Notification::new()
                .appname("WECOMMANDER")
                .id(existing)
                .summary(title)
                .body(body)
                .icon("wecommander-center")
                .timeout(notify_rust::Timeout::Milliseconds(8000))
                .show();
            if replaced.is_ok() {
                return;
            }
        }
    }
    let _ = id;
    notify(app, title, body);
}

async fn decide_from_notification(app: &AppHandle, id: &str, device: &str, approve: bool) {
    let Ok((api, token)) = session(app) else {
        return;
    };
    app.state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .decided_here
        .insert(id.to_owned());
    match api.decide(&token, id, approve).await {
        Ok(()) => notify_decided_elsewhere(
            app,
            id,
            "WECOMMANDER",
            &format!(
                "{device} · {}",
                if approve {
                    "onaylandı, yapay zekâ bir kez çalıştırabilir"
                } else {
                    "reddedildi"
                }
            ),
        ),
        Err(e) => {
            app.state::<AppState>()
                .inner
                .lock()
                .unwrap()
                .decided_here
                .remove(id);
            notify(app, "WECOMMANDER", &e.message());
        }
    }
    sync(app).await;
}

#[cfg(not(any(windows, target_os = "linux")))]
fn notify_request(app: &AppHandle, item: &ApprovalView) {
    let what = if item.summary.is_empty() {
        kind_label(&item.kind).to_owned()
    } else {
        item.summary.clone()
    };
    notify(
        app,
        &format!("Onay bekliyor · {}", item.device_name),
        &format!("{}: {}", kind_label(&item.kind), what),
    );
}

fn session(app: &AppHandle) -> Result<(Api, String), String> {
    let state = app.state::<AppState>();
    let inner = state.inner.lock().unwrap();
    let token = inner.token.clone().ok_or("Önce hesabına bağlan.")?;
    Ok((Api::new(&inner.settings.server), token))
}

/// Forget the token everywhere (revoked on the server, or the user left).
fn sign_out(app: &AppHandle, message: Option<String>) {
    let state = app.state::<AppState>();
    let server = {
        let mut inner = state.inner.lock().unwrap();
        let server = inner.settings.server.clone();
        *inner = Inner {
            settings: inner.settings.clone(),
            error: message,
            ..Inner::default()
        };
        server
    };
    store::delete_token(&state.dir, &server);
    // The SSH connector stops with the sign-in (Linux).
    #[cfg(target_os = "linux")]
    hybrid::tick(app);
}

async fn sync(app: &AppHandle) {
    let Ok((api, token)) = session(app) else {
        return;
    };
    let need_me = app.state::<AppState>().inner.lock().unwrap().me.is_none();
    let me = if need_me {
        Some(api.me(&token).await)
    } else {
        None
    };
    let (pending, devices, autonomy) = tokio::join!(
        api.pending(&token),
        api.devices(&token),
        api.autonomy(&token)
    );
    let pending_ok = pending.is_ok();
    let first_error = [
        me.as_ref().and_then(|r| r.as_ref().err()),
        pending.as_ref().err(),
        devices.as_ref().err(),
        autonomy.as_ref().err(),
    ]
    .into_iter()
    .flatten()
    .next()
    .map(|e| (matches!(e, ApiError::Unauthorized), e.message()));
    if let Some((true, message)) = &first_error {
        sign_out(app, Some(message.clone()));
        publish(app);
        return;
    }

    let state = app.state::<AppState>();
    let (fresh, open_on_request, notifications, first, vanished) = {
        let mut inner = state.inner.lock().unwrap();
        let previous: Vec<ApprovalView> = inner.pending.clone();
        if let Some(Ok(me)) = me {
            inner.me = Some(me);
        }
        if let Ok(devices) = devices {
            inner.devices = devices;
        }
        if let Ok(autonomy) = autonomy {
            inner.autonomy = autonomy;
        }
        let mut fresh = Vec::new();
        if let Ok(pending) = pending {
            let names: std::collections::HashMap<_, _> = inner
                .devices
                .iter()
                .map(|d| (d.id.clone(), d.name.clone()))
                .collect();
            inner.pending = pending
                .into_iter()
                .map(|a| ApprovalView {
                    device_name: names
                        .get(&a.device_id)
                        .cloned()
                        .or_else(|| a.target_label.clone().filter(|l| !l.is_empty()))
                        .unwrap_or_else(|| "bilinmeyen cihaz".into()),
                    summary: api::summary(&a.action),
                    id: a.id,
                    device_id: a.device_id,
                    kind: a.action_kind,
                    expires_at: a.expires_at,
                    created_at: a.created_at,
                })
                .collect();
            let Inner { pending, seen, .. } = &mut *inner;
            for item in pending.iter() {
                if seen.insert(item.id.clone()) {
                    fresh.push(item.clone());
                }
            }
        }
        // Gone from the pending list: decided here, elsewhere, or expired.
        let mut vanished = Vec::new();
        if pending_ok {
            let current: HashSet<String> = inner.pending.iter().map(|p| p.id.clone()).collect();
            for item in previous {
                if !current.contains(&item.id) && !inner.decided_here.remove(&item.id) {
                    vanished.push(item);
                } else if !current.contains(&item.id) {
                    inner.notifications.remove(&item.id);
                }
            }
        }
        inner.error = first_error.map(|(_, message)| message);
        inner.last_sync = Some(Instant::now());
        let first = !inner.synced_once;
        inner.synced_once = true;
        (
            fresh,
            inner.settings.open_on_request,
            inner.settings.notifications,
            first,
            vanished,
        )
    };

    // Say where a request this center showed was decided ("Windows'tan
    // onaylandı"); an expired one only loses its notification.
    if notifications {
        for item in vanished.into_iter().take(5) {
            let app = app.clone();
            let api = api.clone();
            let token = token.clone();
            tauri::async_runtime::spawn(async move {
                let what = if item.summary.is_empty() {
                    kind_label(&item.kind).to_owned()
                } else {
                    item.summary.clone()
                };
                match api.outcome(&token, &item.id).await {
                    Ok(outcome) => {
                        if let Some(text) = api::decided_elsewhere(&outcome) {
                            notify_decided_elsewhere(
                                &app,
                                &item.id,
                                &format!("{text} · {}", item.device_name),
                                &what,
                            );
                        } else {
                            close_request_notification(&app, &item.id, "Onay isteği kapandı.");
                        }
                    }
                    Err(_) => close_request_notification(&app, &item.id, "Onay isteği kapandı."),
                }
            });
        }
    }

    if !fresh.is_empty() {
        // On Windows each request is a Windows notification with Approve and
        // Deny buttons; the panel opens only when notifications are off.
        let actionable = (cfg!(windows) || cfg!(target_os = "linux")) && notifications;
        if notifications {
            if first && fresh.len() > 3 {
                notify(
                    app,
                    "WECOMMANDER",
                    &format!("{} bekleyen onay isteği var.", fresh.len()),
                );
            } else {
                for item in fresh.iter().take(3) {
                    notify_request(app, item);
                }
            }
        }
        if open_on_request && !actionable {
            show_main(app);
        }
    }
    remote_update_pickup(app);
    publish(app);
}

/// This computer's agent id from the embedded agent's config; only the
/// `deviceId` field is read. Cached for a minute.
fn own_device_id(app: &AppHandle) -> Option<String> {
    let state = app.state::<AppState>();
    if !state.has_embedded {
        return None;
    }
    {
        let inner = state.inner.lock().unwrap();
        if inner
            .own_device_read
            .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
        {
            return inner.own_device_id.clone();
        }
    }
    // The embedded lock is held while pairing: try again next time.
    let config = match state.embedded.try_lock() {
        Ok(guard) => guard.as_ref().map(|e| e.config.clone()),
        Err(_) => return state.inner.lock().unwrap().own_device_id.clone(),
    };
    let id = config.as_deref().and_then(fleet::read_device_id);
    let mut inner = state.inner.lock().unwrap();
    inner.own_device_id = id.clone();
    inner.own_device_read = Some(Instant::now());
    id
}

/// An admin asked (from any app) to update this computer's agent: the app
/// carries the agent, so it installs its own update, without asking again,
/// once per request.
fn remote_update_pickup(app: &AppHandle) {
    let Some(own) = own_device_id(app) else {
        return;
    };
    let state = app.state::<AppState>();
    {
        let mut inner = state.inner.lock().unwrap();
        let Some(requested) =
            fleet::pending_self_update(&own, &inner.devices, &inner.settings.remote_update_handled)
        else {
            return;
        };
        // Remembered before starting, so a crash loop cannot repeat it.
        inner.settings.remote_update_handled = requested;
        let _ = store::save_settings(&state.dir, &inner.settings);
    }
    // Requested by an admin (or the minimum version): quietly, in the
    // background; the progress and any failure go to the gateway.
    let _ = start_app_update(app, true);
}

/// Runs the app's own update in the background and reports its progress to
/// the gateway (for the bar under this machine). Used for a remote request
/// and for "Ajanı güncelle"; without a remote request the gateway ignores
/// the reports.
fn start_app_update(app: &AppHandle, quiet: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    let server = {
        let mut inner = state.inner.lock().unwrap();
        if inner.self_updating {
            return Ok(());
        }
        inner.self_updating = true;
        inner.settings.server.clone()
    };
    let tracked = match selfupdate::spawn(&state.dir, &server) {
        Ok(tracked) => tracked,
        Err(e) => {
            state.inner.lock().unwrap().self_updating = false;
            return Err(e);
        }
    };
    let Some(tracked) = tracked else {
        return Ok(());
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        track_app_update(&app, tracked, quiet).await;
        app.state::<AppState>().inner.lock().unwrap().self_updating = false;
    });
    Ok(())
}

/// Sends one progress report, if this computer's device is known; failures
/// are ignored.
async fn report_update(
    app: &AppHandle,
    throttle: &mut selfupdate::Throttle,
    stage: &'static str,
    percent: Option<u8>,
    message: Option<&str>,
) {
    if !throttle.should_send(stage, percent, now_seconds()) {
        return;
    }
    let Some(own) = own_device_id(app) else {
        return;
    };
    let Ok((api, token)) = session(app) else {
        return;
    };
    let _ = api
        .update_progress(&token, &own, stage, percent, message)
        .await;
}

/// Follows the installer until it ends (or ends this app).
async fn track_app_update(app: &AppHandle, mut tracked: selfupdate::Tracked, quiet: bool) {
    use selfupdate::Phase;
    let mut throttle = selfupdate::Throttle::default();
    let mut total: Option<Option<u64>> = None;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let log = std::fs::read_to_string(&tracked.log).unwrap_or_default();
        match tracked.child.try_wait() {
            Ok(None) => {}
            Ok(Some(status)) if status.success() => {
                // Still here: the new app starts by itself (or no desktop).
                report_update(app, &mut throttle, "restarting", None, None).await;
                return;
            }
            Ok(Some(status)) => {
                let message = selfupdate::failure_message(&log, status.code());
                report_update(app, &mut throttle, "failed", None, Some(&message)).await;
                if !quiet {
                    notify(
                        app,
                        "WECOMMANDER",
                        &format!("Güncelleme başarısız: {message}"),
                    );
                }
                return;
            }
            Err(_) => return,
        }
        match selfupdate::phase(&log) {
            Phase::Checking => {}
            Phase::Downloading => {
                if total.is_none() {
                    let size = match selfupdate::download_tag(&log) {
                        Some(tag) => selfupdate::asset_size(&selfupdate::asset_url(&tag)).await,
                        None => None,
                    };
                    total = Some(size);
                }
                let done = selfupdate::download_size(&tracked.tmp).unwrap_or(0);
                let percent = selfupdate::percent(done, total.flatten()).unwrap_or(0);
                // 100 only once the installer moves on to the checksum.
                let percent = percent.min(99);
                report_update(app, &mut throttle, "downloading", Some(percent), None).await;
            }
            Phase::Installing => {
                report_update(app, &mut throttle, "downloading", Some(100), None).await;
                report_update(app, &mut throttle, "installing", None, None).await;
                if selfupdate::unpacked(&tracked.tmp) {
                    // The installer ends this app next.
                    report_update(app, &mut throttle, "restarting", None, None).await;
                }
            }
        }
    }
}

async fn poll_link(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (link, server) = {
        let inner = state.inner.lock().unwrap();
        (inner.link.clone(), inner.settings.server.clone())
    };
    let Some(link) = link else { return };
    if Instant::now() > link.deadline {
        state.inner.lock().unwrap().link = None;
        state.inner.lock().unwrap().error =
            Some("Bağlantı isteğinin süresi doldu. Yeniden dene.".into());
        publish(app);
        return;
    }
    match Api::new(&server).link_poll(&link.id, &link.secret).await {
        Ok(poll) if poll.status == "approved" => {
            let Some(token) = poll.center_token else {
                return;
            };
            let saved = store::save_token(&state.dir, &server, &token);
            {
                let mut inner = state.inner.lock().unwrap();
                inner.link = None;
                inner.token = Some(token);
                inner.error = saved.err().map(|e| format!("Bağlandı, ancak anahtar kaydedilemedi ({e}); yeniden açılışta tekrar bağlanman gerekir."));
            }
            notify(app, "WECOMMANDER", "Yönetim Merkezi hesabına bağlandı.");
            ensure_paired(app, true).await;
            show_main(app);
            sync(app).await;
        }
        Ok(poll) if poll.status == "pending" => {}
        Ok(_) => {
            let mut inner = state.inner.lock().unwrap();
            inner.link = None;
            inner.error = Some("Bağlantı isteği geçersiz ya da kullanılmış. Yeniden dene.".into());
            drop(inner);
            publish(app);
        }
        Err(error) => {
            state.inner.lock().unwrap().error = Some(error.message());
            publish(app);
        }
    }
}

/// Reads the agent's state; a stop of an agent that should run is reported
/// once (systemd restarts crashes itself, and starting it needs a password).
async fn check_agent(app: &AppHandle) {
    if app.state::<AppState>().inner.lock().unwrap().agent_busy {
        return;
    }
    if app.state::<AppState>().embedded.lock().unwrap().is_some() {
        check_embedded(app).await;
        return;
    }
    let Ok(Some(view)) = tauri::async_runtime::spawn_blocking(agent::status).await else {
        return;
    };
    let version_due = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .agent_version_checked
        .is_none_or(|t| t.elapsed() >= Duration::from_secs(300));
    if version_due && view.state != "notInstalled" {
        let version = tauri::async_runtime::spawn_blocking(agent::installed_version)
            .await
            .ok()
            .flatten();
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.agent_version_checked = Some(Instant::now());
        if inner.agent_version != version {
            inner.agent_version = version;
            drop(inner);
            publish(app);
        }
    }
    let (changed, stopped_now, notifications) = {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        let before = inner.agent.replace(view.clone());
        let stopped_now =
            before.as_ref().is_some_and(|b| b.running()) && !view.running() && view.enabled;
        (
            before.as_ref() != Some(&view),
            stopped_now,
            inner.settings.notifications,
        )
    };
    if stopped_now && notifications {
        notify(app, "WECOMMANDER", agent::STOPPED_NOTICE);
    }
    if changed {
        publish(app);
    }
}

// ---- the agent inside the app (Linux desktop) ----

fn embedded_view(e: &mut embedded::Embedded, keep: bool) -> agent::AgentView {
    let state = e.state();
    agent::AgentView {
        state,
        enabled: keep,
        label: match state {
            "notInstalled" => "Bu bilgisayar henüz bağlı değil",
            other => agent::label(other, keep),
        },
    }
}

/// Signed in and not paired yet: pair this computer with a one-time code,
/// then start the agent.
async fn ensure_paired(app: &AppHandle, force: bool) {
    // Retried at most every five minutes, unless the person just signed in.
    static LAST_TRY: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let mut last = LAST_TRY.lock().unwrap();
        if !force && last.is_some_and(|t| t.elapsed() < Duration::from_secs(300)) {
            return;
        }
        *last = Some(Instant::now());
    }
    let needed = {
        let state = app.state::<AppState>();
        let mut guard = state.embedded.lock().unwrap();
        guard.as_mut().is_some_and(|e| !e.paired())
    };
    if !needed {
        return;
    }
    let Ok((api, token)) = session(app) else {
        return;
    };
    let server = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .server
        .clone();
    let code = match api.pairing_code(&token).await {
        Ok(code) => code,
        Err(e) => {
            app.state::<AppState>().inner.lock().unwrap().error =
                Some(format!("Bu bilgisayar hesaba bağlanamadı: {}", e.message()));
            publish(app);
            return;
        }
    };
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<AppState>();
        let mut guard = state.embedded.lock().unwrap();
        let Some(e) = guard.as_mut() else {
            return Ok(());
        };
        let root = embedded::Embedded::default_root().ok_or("HOME yok")?;
        e.pair(&server, &code, &root)?;
        e.start();
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r);
    match result {
        Ok(()) => notify(
            app,
            "WECOMMANDER",
            "Bu bilgisayar hesabına bağlandı. Ajan arka planda çalışıyor.",
        ),
        Err(e) => app.state::<AppState>().inner.lock().unwrap().error = Some(e),
    }
    publish(app);
}

async fn check_embedded(app: &AppHandle) {
    let keep = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .agent_keep_running;
    let (view, tick, why, version) = {
        let state = app.state::<AppState>();
        let mut guard = state.embedded.lock().unwrap();
        let Some(e) = guard.as_mut() else {
            return;
        };
        let before = e.state();
        let tick = e.tick(keep, Instant::now());
        let restarted = tick == embedded::Tick::Started && before == "stopped" && e.running();
        let version_due = state
            .inner
            .lock()
            .unwrap()
            .agent_version_checked
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(3600));
        let version = version_due.then(|| e.version());
        (
            embedded_view(e, keep),
            (tick, restarted),
            e.last_error.clone(),
            version,
        )
    };
    match tick {
        (_, true) => notify(
            app,
            "WECOMMANDER",
            "Bu bilgisayardaki ajan durmuştu; yeniden başlatıldı.",
        ),
        (embedded::Tick::GaveUp, _) => notify(
            app,
            "WECOMMANDER",
            &format!(
                "Bu bilgisayardaki ajan durdu ve yeniden başlatılamadı.{}",
                why.map(|w| format!(" ({w})")).unwrap_or_default()
            ),
        ),
        _ => {}
    }
    let changed = {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        if let Some(version) = version {
            inner.agent_version_checked = Some(Instant::now());
            inner.agent_version = version;
        }
        inner.agent.replace(view.clone()).as_ref() != Some(&view)
    };
    let unpaired = view.state == "notInstalled";
    if unpaired
        && app
            .state::<AppState>()
            .inner
            .lock()
            .unwrap()
            .token
            .is_some()
    {
        ensure_paired(app, false).await;
    }
    if changed {
        publish(app);
    }
}

async fn set_embedded(app: &AppHandle, on: bool) {
    {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.settings.agent_keep_running = on;
        let _ = store::save_settings(&state.dir, &inner.settings);
    }
    let view = {
        let state = app.state::<AppState>();
        let mut guard = state.embedded.lock().unwrap();
        let Some(e) = guard.as_mut() else {
            return;
        };
        e.reset();
        if on {
            e.start();
        } else {
            e.stop();
        }
        embedded_view(e, on)
    };
    app.state::<AppState>().inner.lock().unwrap().agent = Some(view);
    if on {
        ensure_paired(app, true).await;
    }
    publish(app);
}

// ---- folders the AI may use (the agent inside the app) ----

/// The folder picker is open: losing the focus to it must not hide the panel.
static PICKING: AtomicBool = AtomicBool::new(false);

async fn run_allowed_folders(
    app: &AppHandle,
    set: Vec<String>,
    dry_run: bool,
) -> Result<Vec<embedded::AllowedFolder>, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<AppState>();
        let mut guard = state.embedded.lock().unwrap();
        match guard.as_mut() {
            Some(e) if e.paired() => e.allowed_folders(&set, dry_run),
            _ => Ok(Vec::new()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// "Yapay zekânın kullanabileceği klasörler": the agent's current list.
#[tauri::command]
async fn allowed_folders(app: AppHandle) -> Result<Vec<embedded::AllowedFolder>, String> {
    run_allowed_folders(&app, Vec::new(), false).await
}

/// "Klasör ekle…": the native folder picker, then the agent's check of the
/// chosen folder (warnings for a whole disk, the home folder, system folders).
#[tauri::command]
async fn pick_folder(app: AppHandle) -> Result<Option<embedded::AllowedFolder>, String> {
    PICKING.store(true, Ordering::SeqCst);
    let handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        handle
            .dialog()
            .file()
            .set_title("Yapay zekânın kullanabileceği klasörü seç")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string());
    PICKING.store(false, Ordering::SeqCst);
    show_main(&app);
    let Some(picked) = picked? else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|_| "Bu klasör kullanılamaz.".to_owned())?;
    let checked = run_allowed_folders(&app, vec![path.display().to_string()], true).await?;
    Ok(checked.into_iter().next())
}

/// Saves the list and restarts the agent so it applies at once.
#[tauri::command]
async fn set_allowed_folders(
    app: AppHandle,
    folders: Vec<String>,
) -> Result<Vec<embedded::AllowedFolder>, String> {
    if folders.is_empty() {
        return Err("En az bir klasör kalmalı.".into());
    }
    let saved = run_allowed_folders(&app, folders, false).await?;
    wake(&app);
    Ok(saved)
}

/// "Ajanı güncelle": the official installer in a terminal window.
/// With no agent yet and a signed-in Center, the installer gets a one-time
/// pairing code (in a private file) and pairs without a browser sign-in.
#[tauri::command]
async fn update_agent(app: AppHandle) -> Result<(), String> {
    if app.state::<AppState>().embedded.lock().unwrap().is_some() {
        // The agent comes with the app: update the app with the one-line installer.
        return start_app_update(&app, false);
    }
    let (server, not_installed) = {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.agent_version_checked = None;
        let not_installed = inner
            .agent
            .as_ref()
            .is_some_and(|a| a.state == "notInstalled");
        (inner.settings.server.clone(), not_installed)
    };
    let mut code_file = None;
    if not_installed {
        if let Ok((api, token)) = session(&app) {
            if let Ok(code) = api.pairing_code(&token).await {
                code_file = agent::write_pairing_code_file(&code).ok();
            }
        }
    }
    agent::open_update_terminal(&server, code_file.as_deref())?;
    notify(
        &app,
        "WECOMMANDER",
        if code_file.is_some() {
            "Ajan kurulumu bir terminalde açıldı. Yönetici şifresi istenecek; ajan bu hesapla otomatik bağlanır."
        } else {
            "Ajan güncellemesi bir terminalde açıldı. Yönetici şifresi istenecek; cihazın kaydı korunur."
        },
    );
    Ok(())
}

/// "Ajan çalışsın" in the panel and the tray menu.
#[tauri::command]
async fn set_agent(app: AppHandle, enabled: bool) -> Result<Snapshot, String> {
    if app.state::<AppState>().embedded.lock().unwrap().is_some() {
        set_embedded(&app, enabled).await;
        return Ok(snapshot(&app));
    }
    {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        if inner.agent_busy {
            return Ok(snapshot(&app));
        }
        inner.agent_busy = true;
    }
    publish(&app);
    let result = tauri::async_runtime::spawn_blocking(move || agent::set_enabled(enabled))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
    let view = tauri::async_runtime::spawn_blocking(agent::status)
        .await
        .ok()
        .flatten();
    {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.agent_busy = false;
        if view.is_some() {
            inner.agent = view;
        }
        if let Err(e) = &result {
            inner.error = Some(e.clone());
        }
    }
    publish(&app);
    result?;
    Ok(snapshot(&app))
}

async fn background(app: AppHandle) {
    let mut last = Instant::now() - SYNC_EVERY;
    let mut last_agent = Instant::now() - Duration::from_secs(60);
    loop {
        let state = app.state::<AppState>();
        tokio::select! {
            _ = tokio::time::sleep(TICK) => {}
            _ = state.wake.notified() => { last = Instant::now() - SYNC_EVERY; }
        }
        let (linking, signed_in, updating) = {
            let inner = state.inner.lock().unwrap();
            (
                inner.link.is_some(),
                inner.token.is_some(),
                devices_updating(&inner),
            )
        };
        // While an update runs, the bars on screen refresh every 3 s.
        let every = if updating && window_visible(&app) {
            Duration::from_secs(fleet::UPDATE_EVERY_SECS)
        } else {
            SYNC_EVERY
        };
        if linking {
            poll_link(&app).await;
        } else if signed_in && last.elapsed() >= every {
            last = Instant::now();
            sync(&app).await;
        }
        // Linux: the SSH connector runs while signed in, stops on sign-out.
        #[cfg(target_os = "linux")]
        hybrid::tick(&app);
        if last_agent.elapsed() >= Duration::from_secs(10) {
            last_agent = Instant::now();
            check_agent(&app).await;
        }
    }
}

fn wake(app: &AppHandle) {
    app.state::<AppState>().wake.notify_one();
}

// ---- İzleme: live monitoring ----

fn window_visible(app: &AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

/// Polls GET /api/fleet/health every 5 s while the İzleme tab is on screen,
/// every 60 s while history recording is on, and never otherwise.
async fn monitor_loop(app: AppHandle) {
    let visible_every = Duration::from_secs(fleet::VISIBLE_EVERY_SECS);
    // A little early, so a 5 s poll near the minute still counts.
    let history_every = Duration::from_secs(fleet::HISTORY_EVERY_SECS - 2);
    let mut last_poll: Option<Instant> = None;
    let mut last_history: Option<Instant> = None;
    loop {
        let state = app.state::<AppState>();
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            _ = state.monitor_wake.notified() => { last_poll = None; }
        }
        let (token, server, open, history_on, folder, retention, updating) = {
            let inner = state.inner.lock().unwrap();
            (
                inner.token.clone(),
                inner.settings.server.clone(),
                inner.monitor_open,
                inner.settings.monitor_history,
                inner.settings.oplog_folder.clone(),
                inner.settings.oplog_retention_days,
                inner.monitor.updating() || devices_updating(&inner),
            )
        };
        let visible_every = if updating {
            Duration::from_secs(fleet::UPDATE_EVERY_SECS)
        } else {
            visible_every
        };
        let Some(token) = token else {
            last_history = None;
            continue;
        };
        let history_due = history_on
            && !folder.is_empty()
            && last_history.is_none_or(|t| t.elapsed() >= history_every);
        let poll_due =
            open && window_visible(&app) && last_poll.is_none_or(|t| t.elapsed() >= visible_every);
        if !poll_due && !history_due {
            continue;
        }
        last_poll = Some(Instant::now());
        let response = match Api::new(&server)
            .fleet_health::<fleet::FleetResponse>(&token)
            .await
        {
            Ok(response) => response,
            Err(e) => {
                // A revoked token signs out through the regular sync; the
                // history row for this minute is skipped (a gap, no retry loop).
                if history_due {
                    last_history = Some(Instant::now());
                }
                state.inner.lock().unwrap().monitor.failed(e.message());
                emit_fleet(&app);
                continue;
            }
        };
        let now = now_seconds();
        state.inner.lock().unwrap().monitor.ingest(&response, now);
        if history_due {
            last_history = Some(Instant::now());
            let root = PathBuf::from(&folder);
            let time = chrono::Local::now().fixed_offset();
            let rows = state
                .inner
                .lock()
                .unwrap()
                .monitor
                .csv_rows(&response, &root, &time, now);
            let dir = state.dir.clone();
            let (written, error) = tauri::async_runtime::spawn_blocking(move || {
                // Missing folder (unplugged disk, offline share): skip, never recreate.
                if !root.is_dir() {
                    return (0, Some("klasör bulunamadı".to_owned()));
                }
                let result = fleet::write_rows(&rows);
                oplog::run_retention(&dir, &root, retention);
                result
            })
            .await
            .unwrap_or_else(|e| (0, Some(e.to_string())));
            {
                let mut inner = state.inner.lock().unwrap();
                if inner.settings.monitor_history && inner.settings.oplog_folder == folder {
                    let stamp = chrono::Utc::now().to_rfc3339();
                    inner.monitor_log.last_check = Some(stamp.clone());
                    if written > 0 {
                        inner.monitor_log.last_write = Some(stamp);
                        inner.monitor_log.last_count = written;
                    }
                    inner.monitor_log.error = error.map(|reason| {
                        format!("Klasöre yazılamadı: {reason}. Bağlantı gelince devam eder.")
                    });
                }
            }
            publish(&app);
        }
        emit_fleet(&app);
    }
}

fn emit_fleet(app: &AppHandle) {
    let view = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .monitor
        .snapshot();
    let _ = app.emit("fleet", view);
}

/// The İzleme tab opened or closed (polling runs only while it is open).
#[tauri::command]
fn set_monitor_open(app: AppHandle, open: bool) -> fleet::View {
    let state = app.state::<AppState>();
    let view = {
        let mut inner = state.inner.lock().unwrap();
        inner.monitor_open = open;
        inner.monitor.snapshot()
    };
    if open {
        state.monitor_wake.notify_one();
    }
    view
}

// ---- Canlı Akış: live AI activity ----

/// Long-polls GET /api/live/activity while the Canlı Akış tab is on screen
/// and sends the window ready-made lines ("live" events). The cursor is kept
/// while the same account stays signed in.
async fn live_loop(app: AppHandle) {
    let mut cursor = live::Cursor::default();
    let mut cursor_token: Option<String> = None;
    loop {
        let state = app.state::<AppState>();
        let (token, server, open) = {
            let inner = state.inner.lock().unwrap();
            (
                inner.token.clone(),
                inner.settings.server.clone(),
                inner.live_open,
            )
        };
        let Some(token) = token.filter(|_| open && window_visible(&app)) else {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                _ = state.live_wake.notified() => {}
            }
            continue;
        };
        if cursor_token.as_deref() != Some(token.as_str()) {
            // Another sign-in: another account's lines.
            if cursor_token.is_some() {
                emit_live(
                    &app,
                    live::LiveBatch {
                        reset: true,
                        ..live::LiveBatch::default()
                    },
                );
            }
            cursor = live::Cursor::default();
            cursor_token = Some(token.clone());
        }
        let api = Api::new(&server);
        let answer = tokio::select! {
            answer = api.live_activity::<live::LiveResponse>(&token, cursor.after) => answer,
            // The tab closed or opened again: stop waiting.
            _ = state.live_wake.notified() => continue,
        };
        match answer {
            Ok(response) => match cursor.apply(response) {
                live::Applied::Reset => emit_live(
                    &app,
                    live::LiveBatch {
                        reset: true,
                        ..live::LiveBatch::default()
                    },
                ),
                live::Applied::Lines(items) => {
                    let names: HashMap<String, String> = state
                        .inner
                        .lock()
                        .unwrap()
                        .devices
                        .iter()
                        .map(|d| (d.id.clone(), d.name.clone()))
                        .collect();
                    emit_live(
                        &app,
                        live::LiveBatch {
                            reset: false,
                            lines: live::lines(&items, &names),
                            error: None,
                        },
                    );
                }
            },
            Err(e) => {
                let forbidden = matches!(e, ApiError::Http { status: 403, .. });
                emit_live(
                    &app,
                    live::LiveBatch {
                        error: Some(if forbidden {
                            live::FORBIDDEN.to_owned()
                        } else {
                            e.message()
                        }),
                        ..live::LiveBatch::default()
                    },
                );
                // A role does not change by itself: wait for the tab to
                // open again. Network errors: try again in 3 s.
                if forbidden {
                    state.inner.lock().unwrap().live_open = false;
                    continue;
                }
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(live::RETRY_SECS)) => {}
                    _ = state.live_wake.notified() => {}
                }
            }
        }
    }
}

fn emit_live(app: &AppHandle, batch: live::LiveBatch) {
    let _ = app.emit("live", batch);
}

/// The Canlı Akış tab opened or closed (reading runs only while it is open).
#[tauri::command]
fn set_live_open(app: AppHandle, open: bool) {
    let state = app.state::<AppState>();
    state.inner.lock().unwrap().live_open = open;
    state.live_wake.notify_one();
}

/// "Güncelle" on a device card: asks the gateway, then refreshes the list.
#[tauri::command]
async fn device_update(app: AppHandle, id: String) -> Result<fleet::UpdateOutcome, String> {
    let (api, token) = session(&app)?;
    let (name, server) = {
        let state = app.state::<AppState>();
        let inner = state.inner.lock().unwrap();
        (
            inner
                .devices
                .iter()
                .find(|d| d.id == id)
                .map(|d| d.name.clone())
                .unwrap_or_else(|| "Cihaz".into()),
            inner.settings.server.clone(),
        )
    };
    let result = api.update_device(&token, &id).await;
    let outcome = fleet::update_outcome(&name, &result, &server);
    sync(&app).await;
    Ok(outcome)
}

/// "Eski kaydı kaldır" (after the confirmation in the window): revokes an old
/// record of a machine that enrolled again (docs/DEVICE_IDENTITY.md).
#[tauri::command]
async fn device_revoke(app: AppHandle, id: String, name: String) -> Result<String, String> {
    let (api, token) = session(&app)?;
    let result = api.revoke_device(&token, &id).await;
    let text = fleet::revoke_text(&name, &result);
    if !matches!(result, Err(ApiError::Unauthorized)) {
        sync(&app).await;
        app.state::<AppState>().monitor_wake.notify_one();
    }
    text
}

/// "Alarm bildirimleri" (server alerts, alerts.rs) and "İzleme geçmişini kaydet" (into the log folder).
#[tauri::command]
fn set_monitor(
    app: AppHandle,
    alerts: bool,
    history: bool,
    folder: String,
) -> Result<Snapshot, String> {
    let folder = folder.trim().to_owned();
    if !folder.is_empty() && !std::path::Path::new(&folder).is_absolute() {
        return Err("Klasör tam yol olmalı.".into());
    }
    if history && folder.is_empty() {
        return Err("Önce kayıtların yazılacağı klasörü seç.".into());
    }
    if history {
        std::fs::create_dir_all(&folder)
            .map_err(|e| format!("Klasör oluşturulamadı: {}.", oplog::io_reason(&e)))?;
    }
    let run_now = {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        let before = inner.settings.clone();
        inner.settings.monitor_alerts = alerts;
        inner.settings.monitor_history = history;
        inner.settings.oplog_folder = folder;
        store::save_settings(&state.dir, &inner.settings)?;
        let turned_on = history && !before.monitor_history;
        let moved = before.oplog_folder != inner.settings.oplog_folder;
        if turned_on || moved || !history {
            inner.monitor_log = oplog::Status::default();
        }
        history && (turned_on || moved)
    };
    if run_now {
        app.state::<AppState>().monitor_wake.notify_one();
    }
    publish(&app);
    Ok(snapshot(&app))
}

/// The İzleme filter chip (Tümü / Sorunlu / Çevrimiçi / Çevrimdışı),
/// remembered in the settings.
#[tauri::command]
fn set_monitor_filter(app: AppHandle, filter: String) -> Result<(), String> {
    if !matches!(filter.as_str(), "all" | "problem" | "online" | "offline") {
        return Err("Bilinmeyen filtre.".into());
    }
    let state = app.state::<AppState>();
    let mut inner = state.inner.lock().unwrap();
    if inner.settings.monitor_filter != filter {
        inner.settings.monitor_filter = filter;
        store::save_settings(&state.dir, &inner.settings)?;
    }
    Ok(())
}

// ---- local AI operation log ----

const OPLOG_EVERY: Duration = Duration::from_secs(60);

fn suggested_log_folder(app: &AppHandle) -> PathBuf {
    app.path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .unwrap_or_default()
        .join(oplog::DEFAULT_FOLDER_NAME)
}

/// Runs while the app runs: at once when switched on, then every minute.
async fn oplog_loop(app: AppHandle) {
    // The first pass shortly after start, then every minute.
    let mut wait = Duration::from_secs(5);
    loop {
        let state = app.state::<AppState>();
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = state.oplog_wake.notified() => {}
        }
        oplog_run(&app).await;
        wait = OPLOG_EVERY;
    }
}

/// One pass: copy new operations, then retention.
async fn oplog_run(app: &AppHandle) {
    let state = app.state::<AppState>();
    let (settings, token, forbidden) = {
        let inner = state.inner.lock().unwrap();
        (
            inner.settings.clone(),
            inner.token.clone(),
            inner.oplog.forbidden,
        )
    };
    if !settings.oplog_enabled || settings.oplog_folder.is_empty() || forbidden {
        return;
    }
    let Some(token) = token else { return };
    let api = Api::new(&settings.server);
    let root = PathBuf::from(&settings.oplog_folder);
    let (written, error) =
        oplog::sync_once(&api, &token, &state.dir, &settings.server, &root).await;
    if !matches!(error, Some(oplog::RunError::Folder(_))) {
        let dir = state.dir.clone();
        let days = settings.oplog_retention_days;
        let root = root.clone();
        let _ =
            tauri::async_runtime::spawn_blocking(move || oplog::run_retention(&dir, &root, days))
                .await;
    }
    {
        let mut inner = state.inner.lock().unwrap();
        // Switched off, signed out or moved while this ran: nothing to report.
        if !inner.settings.oplog_enabled
            || inner.token.is_none()
            || inner.settings.oplog_folder != settings.oplog_folder
        {
            return;
        }
        let now = chrono::Utc::now().to_rfc3339();
        inner.oplog.last_check = Some(now.clone());
        if written > 0 {
            inner.oplog.last_write = Some(now);
            inner.oplog.last_count = written;
        }
        inner.oplog.forbidden = matches!(error, Some(oplog::RunError::Forbidden));
        inner.oplog.error = error.map(|e| e.message());
    }
    publish(app);
}

/// "Klasör seç…": the native folder picker for the log folder.
#[tauri::command]
async fn oplog_pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let current = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .oplog_folder
        .clone();
    let suggested = suggested_log_folder(&app);
    let start = [PathBuf::from(&current), suggested.clone()]
        .into_iter()
        .chain(suggested.parent().map(PathBuf::from))
        .find(|p| !p.as_os_str().is_empty() && p.is_dir());
    PICKING.store(true, Ordering::SeqCst);
    let handle = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = handle
            .dialog()
            .file()
            .set_title("Yapay zekâ işlem kayıtlarının yazılacağı klasörü seç");
        if let Some(start) = start {
            dialog = dialog.set_directory(start);
        }
        dialog.blocking_pick_folder()
    })
    .await
    .map_err(|e| e.to_string());
    PICKING.store(false, Ordering::SeqCst);
    show_main(&app);
    let Some(picked) = picked? else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|_| "Bu klasör kullanılamaz.".to_owned())?;
    Ok(Some(path.display().to_string()))
}

/// The "Kayıtlar" settings: on/off, folder and how long files are kept.
#[tauri::command]
fn set_oplog(
    app: AppHandle,
    enabled: bool,
    folder: String,
    retention_days: u32,
) -> Result<Snapshot, String> {
    if !oplog::RETENTION_CHOICES.contains(&retention_days) {
        return Err("Geçersiz saklama süresi.".into());
    }
    let folder = folder.trim().to_owned();
    if !folder.is_empty() && !std::path::Path::new(&folder).is_absolute() {
        return Err("Klasör tam yol olmalı.".into());
    }
    if enabled && folder.is_empty() {
        return Err("Önce kayıtların yazılacağı klasörü seç.".into());
    }
    if enabled {
        std::fs::create_dir_all(&folder)
            .map_err(|e| format!("Klasör oluşturulamadı: {}.", oplog::io_reason(&e)))?;
    }
    let run_now = {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        let before = inner.settings.clone();
        inner.settings.oplog_enabled = enabled;
        inner.settings.oplog_folder = folder;
        inner.settings.oplog_retention_days = retention_days;
        store::save_settings(&state.dir, &inner.settings)?;
        let turned_on = enabled && !before.oplog_enabled;
        let moved = before.oplog_folder != inner.settings.oplog_folder;
        if before.oplog_retention_days != retention_days {
            // A new retention applies today, not tomorrow.
            let mut log_state = oplog::load_state(&state.dir);
            log_state.retention_day = None;
            let _ = oplog::save_state(&state.dir, &log_state);
        }
        if turned_on || moved || !enabled {
            // Re-enabling also retries after a 403.
            inner.oplog = oplog::Status::default();
        }
        enabled && (turned_on || moved || before.oplog_retention_days != retention_days)
    };
    if run_now {
        app.state::<AppState>().oplog_wake.notify_one();
    }
    publish(&app);
    Ok(snapshot(&app))
}

/// "Klasörü aç": the log folder in the file manager.
#[tauri::command]
fn open_oplog_folder(app: AppHandle) -> Result<(), String> {
    let folder = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .oplog_folder
        .clone();
    if folder.is_empty() {
        return Err("Henüz klasör seçilmedi.".into());
    }
    if !std::path::Path::new(&folder).is_dir() {
        return Err("Klasör bulunamadı. Disk ya da ağ klasörü bağlı mı?".into());
    }
    app.opener()
        .open_path(folder, None::<&str>)
        .map_err(|e| e.to_string())
}

// ---- commands called by the window ----

#[tauri::command]
fn get_state(app: AppHandle) -> Snapshot {
    snapshot(&app)
}

#[tauri::command]
async fn connect(app: AppHandle, server: String, name: String) -> Result<Snapshot, String> {
    let server = store::normalize_server(&server)?;
    let name = name
        .trim()
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .take(80)
        .collect::<String>();
    let name = if name.is_empty() {
        "Yönetim Merkezi".to_owned()
    } else {
        name
    };
    let start = Api::new(&server)
        .link_start(&name)
        .await
        .map_err(|e| e.message())?;
    {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.settings.server = server;
        let _ = store::save_settings(&state.dir, &inner.settings);
        inner.error = None;
        inner.link = Some(Link {
            id: start.request_id,
            secret: start.request_secret,
            approve_url: start.approve_url.clone(),
            deadline: Instant::now() + Duration::from_secs(start.expires_in_seconds.min(600)),
        });
    }
    let _ = app.opener().open_url(start.approve_url, None::<&str>);
    wake(&app);
    publish(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
fn cancel_connect(app: AppHandle) -> Snapshot {
    app.state::<AppState>().inner.lock().unwrap().link = None;
    publish(&app);
    snapshot(&app)
}

#[tauri::command]
fn open_link(app: AppHandle) -> Result<(), String> {
    let url = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .link
        .as_ref()
        .map(|l| l.approve_url.clone());
    match url {
        Some(url) => app
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Linux: replace a request's notification with a short notice that goes
/// away by itself (expired, or answered in the panel).
fn close_request_notification(app: &AppHandle, id: &str, notice: &str) {
    #[cfg(target_os = "linux")]
    {
        let existing = app
            .state::<AppState>()
            .inner
            .lock()
            .unwrap()
            .notifications
            .remove(id);
        if let Some(existing) = existing {
            // Replacing with an immediately expiring notice closes it on
            // every server without needing the original handle.
            let _ = notify_rust::Notification::new()
                .appname("WECOMMANDER")
                .id(existing)
                .summary("WECOMMANDER")
                .body(notice)
                .timeout(notify_rust::Timeout::Milliseconds(4000))
                .show();
        }
    }
    let _ = (app, id, notice);
}

#[tauri::command]
async fn decide(app: AppHandle, id: String, approve: bool) -> Result<Snapshot, String> {
    let (api, token) = session(&app)?;
    app.state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .decided_here
        .insert(id.clone());
    let result = api.decide(&token, &id, approve).await;
    if result.is_err() {
        app.state::<AppState>()
            .inner
            .lock()
            .unwrap()
            .decided_here
            .remove(&id);
    } else {
        close_request_notification(
            &app,
            &id,
            if approve {
                "Onaylandı."
            } else {
                "Reddedildi."
            },
        );
    }
    sync(&app).await;
    result.map_err(|e| e.message())?;
    Ok(snapshot(&app))
}

#[tauri::command]
async fn autonomy_start(
    app: AppHandle,
    minutes: Option<u32>,
    device_ids: Option<Vec<String>>,
    password: String,
) -> Result<Snapshot, String> {
    if password.is_empty() {
        return Err("Otonom modu açmak için hesap şifreni gir.".into());
    }
    if let Some(m) = minutes {
        if !(5..=30 * 24 * 60).contains(&m) {
            return Err("Süre 5 dakika ile 30 gün arasında olmalı.".into());
        }
    }
    let (api, token) = session(&app)?;
    api.set_autonomy(&token, true, minutes, device_ids, Some(password))
        .await
        .map_err(|e| e.message())?;
    sync(&app).await;
    Ok(snapshot(&app))
}

#[tauri::command]
async fn autonomy_stop(
    app: AppHandle,
    device_ids: Option<Vec<String>>,
) -> Result<Snapshot, String> {
    let (api, token) = session(&app)?;
    api.set_autonomy(&token, false, None, device_ids, None)
        .await
        .map_err(|e| e.message())?;
    sync(&app).await;
    Ok(snapshot(&app))
}

#[tauri::command]
async fn disconnect(app: AppHandle) -> Result<Snapshot, String> {
    if let Ok((api, token)) = session(&app) {
        let _ = api.disconnect(&token).await;
    }
    sign_out(&app, None);
    publish(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
fn open_dashboard(app: AppHandle, page: Option<String>) -> Result<(), String> {
    let server = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .server
        .clone();
    let page = match page.as_deref() {
        Some("approvals") => "/approvals",
        Some("devices") => "/devices",
        Some("audit") => "/audit",
        _ => "/dashboard",
    };
    app.opener()
        .open_url(format!("{server}{page}"), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn set_settings(
    app: AppHandle,
    notifications: bool,
    open_on_request: bool,
) -> Result<Snapshot, String> {
    {
        let state = app.state::<AppState>();
        let mut inner = state.inner.lock().unwrap();
        inner.settings.notifications = notifications;
        inner.settings.open_on_request = open_on_request;
        store::save_settings(&state.dir, &inner.settings)?;
    }
    publish(&app);
    Ok(snapshot(&app))
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<Snapshot, String> {
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    }
    .map_err(|e| e.to_string())?;
    Ok(snapshot(&app))
}

#[tauri::command]
fn hide_panel(app: AppHandle) {
    hide_main(&app);
}

#[tauri::command]
fn refresh(app: AppHandle) {
    wake(&app);
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|s| s.trim().to_owned())
        })
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Yönetim Merkezi".to_owned())
}

#[tauri::command]
fn default_name() -> String {
    computer_name()
}

/// Windows shows toasts of an unpackaged app only when its AppUserModelID is
/// registered; the per-user key needs no administrator rights.
#[cfg(windows)]
fn register_toast_identity(app: &AppHandle) {
    use winreg::enums::HKEY_CURRENT_USER;
    let identifier = app.config().identifier.clone();
    let key = format!("Software\\Classes\\AppUserModelId\\{identifier}");
    if let Ok((entry, _)) = winreg::RegKey::predef(HKEY_CURRENT_USER).create_subkey(&key) {
        let _ = entry.set_value("DisplayName", &"WECOMMANDER Yönetim Merkezi");
        let dir = app.state::<AppState>().dir.clone();
        let icon = dir.join("icon.png");
        if std::fs::create_dir_all(&dir).is_ok()
            && std::fs::write(&icon, include_bytes!("../icons/128x128.png")).is_ok()
        {
            let _ = entry.set_value("IconUri", &icon.to_string_lossy().to_string());
        }
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Yönetim Merkezini aç", true, None::<&str>)?;
    let pending = MenuItem::with_id(
        app,
        "pending",
        "Bağlı değil — bağlanmak için aç",
        true,
        None::<&str>,
    )?;
    let autonomy = MenuItem::with_id(app, "autonomy", "Otonom mod kapalı", true, None::<&str>)?;
    let stop_autonomy = MenuItem::with_id(
        app,
        "stop_autonomy",
        "Otonom modu durdur (tüm cihazlar)",
        false,
        None::<&str>,
    )?;
    let dashboard =
        MenuItem::with_id(app, "dashboard", "Paneli tarayıcıda aç", true, None::<&str>)?;
    let downloads = MenuItem::with_id(app, "downloads", "Uygulamaları indir", true, None::<&str>)?;
    let notifications = app
        .state::<AppState>()
        .inner
        .lock()
        .unwrap()
        .settings
        .notifications;
    let notify_item = CheckMenuItem::with_id(
        app,
        "notify",
        "Bildirimler",
        true,
        notifications,
        None::<&str>,
    )?;
    let agent_item =
        CheckMenuItem::with_id(app, "agent", "Ajan çalışsın", false, false, None::<&str>)?;
    let account = MenuItem::with_id(app, "account", "Oturum aç…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Çıkış", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &PredefinedMenuItem::separator(app)?,
            &pending,
            &autonomy,
            &stop_autonomy,
            &PredefinedMenuItem::separator(app)?,
            &dashboard,
            &downloads,
            &notify_item,
            &PredefinedMenuItem::separator(app)?,
            &agent_item,
            &PredefinedMenuItem::separator(app)?,
            &account,
            &quit,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("WECOMMANDER Yönetim Merkezi")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" | "pending" | "autonomy" => show_main(app),
            // Signed in: sign out (the token is revoked on the server and
            // forgotten here). Signed out: open the panel to sign in.
            "account" => {
                let signed_in = app
                    .state::<AppState>()
                    .inner
                    .lock()
                    .unwrap()
                    .token
                    .is_some();
                if signed_in {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = disconnect(app.clone()).await;
                        notify(
                            &app,
                            "WECOMMANDER",
                            "Oturum kapatıldı. Yeniden açmak için tepsi simgesine tıkla.",
                        );
                    });
                } else {
                    show_main(app);
                }
            }
            "stop_autonomy" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Ok((api, token)) = session(&app) {
                        match api.set_autonomy(&token, false, None, None, None).await {
                            Ok(()) => notify(
                                &app,
                                "WECOMMANDER",
                                "Otonom mod durduruldu. Onaylar yeniden isteniyor.",
                            ),
                            Err(e) => notify(&app, "WECOMMANDER", &e.message()),
                        }
                        sync(&app).await;
                    }
                });
            }
            "dashboard" => {
                let _ = open_dashboard(app.clone(), None);
            }
            // "Uygulamaları indir": the panel opens on its download list.
            "downloads" => {
                show_main(app);
                let _ = app.emit("open-downloads", ());
            }
            "notify" => {
                let state = app.state::<AppState>();
                let mut inner = state.inner.lock().unwrap();
                inner.settings.notifications = !inner.settings.notifications;
                let _ = store::save_settings(&state.dir, &inner.settings);
                drop(inner);
                publish(app);
            }
            "agent" => {
                let running = app
                    .state::<AppState>()
                    .inner
                    .lock()
                    .unwrap()
                    .agent
                    .as_ref()
                    .is_some_and(|a| a.running());
                if running {
                    // Switching off is confirmed in the panel.
                    show_main(app);
                } else {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = set_agent(app, true).await;
                    });
                }
            }
            "quit" => {
                if let Some(e) = app.state::<AppState>().embedded.lock().unwrap().as_mut() {
                    e.stop();
                }
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main(tray.app_handle());
            }
        });
    if let Some(icon) = tray_image(false, false) {
        builder = builder.icon(icon);
    }
    let tray = builder.build(app)?;
    let state = app.state::<AppState>();
    *state.tray.lock().unwrap() = Some(tray);
    *state.menus.lock().unwrap() = Some(Menus {
        pending,
        autonomy,
        stop_autonomy,
        notify: notify_item,
        agent: agent_item,
        account,
    });
    Ok(())
}

fn main() {
    // `--version` prints and exits without a display: the package smoke test.
    if std::env::args().any(|a| a == "--version") {
        println!("WECOMMANDER Center {VERSION}");
        return;
    }
    let hidden = std::env::args().any(|a| a == "--hidden");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app)
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .setup(move |app| {
            let dir = app.path().app_config_dir()?;
            let (settings, existed) = store::load_settings(&dir);
            let token = store::load_token(&dir, &settings.server);
            if !existed {
                let _ = store::save_settings(&dir, &settings);
                // First start: come back after every sign-in to Windows/macOS.
                let _ = app.autolaunch().enable();
            }
            let signed_in = token.is_some();
            // Linux desktop: the agent inside the app, unless this computer
            // runs the systemd service (servers keep that).
            let embedded = if cfg!(target_os = "linux") {
                embedded::Embedded::for_this_app().filter(|e| {
                    e.available() && agent::status().is_none_or(|v| v.state == "notInstalled")
                })
            } else {
                None
            };
            app.manage(AppState {
                #[cfg(target_os = "linux")]
                hybrid: hybrid::Hybrid::new(&dir),
                dir,
                has_embedded: embedded.is_some(),
                embedded: Mutex::new(embedded),
                inner: Mutex::new(Inner {
                    settings,
                    token,
                    ..Inner::default()
                }),
                tray: Mutex::new(None),
                menus: Mutex::new(None),
                wake: tokio::sync::Notify::new(),
                oplog_wake: tokio::sync::Notify::new(),
                monitor_wake: tokio::sync::Notify::new(),
                live_wake: tokio::sync::Notify::new(),
            });
            #[cfg(windows)]
            register_toast_identity(app.handle());
            build_tray(app.handle())?;
            update_tray(app.handle());
            if !hidden || !signed_in {
                show_main(app.handle());
            }
            tauri::async_runtime::spawn(background(app.handle().clone()));
            tauri::async_runtime::spawn(oplog_loop(app.handle().clone()));
            tauri::async_runtime::spawn(monitor_loop(app.handle().clone()));
            tauri::async_runtime::spawn(alerts::run(app.handle().clone()));
            tauri::async_runtime::spawn(live_loop(app.handle().clone()));
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing the panel keeps the app in the tray; "Çıkış" quits.
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let _ = window.hide();
            }
            // Like the notification center: clicking elsewhere closes it.
            tauri::WindowEvent::Focused(false)
                if window.is_visible().unwrap_or(false) && !PICKING.load(Ordering::SeqCst) =>
            {
                *LAST_HIDDEN.lock().unwrap() = Some(Instant::now());
                let _ = window.hide();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            connect,
            cancel_connect,
            open_link,
            decide,
            autonomy_start,
            autonomy_stop,
            disconnect,
            open_dashboard,
            set_settings,
            set_autostart,
            set_agent,
            update_agent,
            allowed_folders,
            pick_folder,
            set_allowed_folders,
            oplog_pick_folder,
            set_oplog,
            open_oplog_folder,
            set_monitor_open,
            set_live_open,
            device_update,
            device_revoke,
            set_monitor,
            set_monitor_filter,
            procs::processes_load,
            procs::processes_view,
            procs::processes_close,
            procs::process_kill,
            containers::containers_load,
            containers::containers_close,
            containers::container_confirm,
            containers::container_action,
            containers::container_logs,
            services::services_load,
            services::services_view,
            services::services_close,
            services::service_confirm,
            services::service_action,
            power::machine_power,
            netsec::netsec_load,
            history::metric_history,
            operations::operations_list,
            operations::operation_detail,
            remediations::remediations_list,
            remediations::remediation_detail,
            remediations::remediation_approve,
            remediations::remediation_reject,
            remediations::remediation_cancel,
            remediations::operation_journal_reset,
            removals::device_removals_list,
            removals::device_removal_approve,
            removals::device_removal_reject,
            services::service_logs,
            perms::permissions_open,
            perms::permissions_check,
            perms::permissions_save,
            perms::permissions_allow_add,
            perms::permissions_allow_remove,
            perms::permissions_close,
            workspace::files_roots,
            workspace::files_list,
            workspace::file_open,
            workspace::file_save,
            workspace::file_new,
            workspace::files_mkdir,
            workspace::files_rename,
            workspace::files_delete,
            workspace::terminal_open,
            workspace::terminal_poll,
            workspace::terminal_send,
            workspace::terminal_resize,
            workspace::terminal_close,
            sched::sched_list,
            sched::sched_set_enabled,
            sched::sched_run,
            sched::sched_delete,
            sched::sched_runs,
            sched::sched_editor,
            sched::sched_check,
            sched::sched_save,
            sched::sched_preview,
            alerts::alerts_list,
            alerts::alerts_refresh,
            alerts::alert_ack,
            alerts::alert_context,
            alerts::alert_settings,
            alerts::alert_rule_save,
            alerts::alert_rule_reset,
            alerts::alert_mute,
            alerts::alert_unmute,
            alerts::alert_prefs,
            endpoints::endpoints_list,
            endpoints::endpoint_detail,
            endpoints::endpoint_save,
            endpoints::endpoint_set_enabled,
            endpoints::endpoint_mute,
            endpoints::endpoint_unmute,
            endpoints::endpoint_delete,
            endpoints::endpoint_run,
            endpoints::endpoint_test,
            downloads::downloads_list,
            downloads::downloads_qr,
            downloads::downloads_fetch,
            downloads::downloads_reveal,
            refresh,
            hide_panel,
            default_name,
            hybrid::hybrid_view,
            hybrid::hybrid_import,
            hybrid::hybrid_add,
            hybrid::hybrid_verify,
            hybrid::hybrid_set,
            hybrid::hybrid_delete,
            hybrid::hybrid_root_terminal
        ])
        .run(tauri::generate_context!())
        .expect("WECOMMANDER Management Center failed to start");
}
