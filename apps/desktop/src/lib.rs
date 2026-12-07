mod biometric;
mod diagnostics;
mod keep_awake;
mod macos;
mod menu;
mod secure_store;
mod vpn_check;

use diagnostics::DiagnosticsState;
use keep_awake::KeepAwakeState;
use macos::{
    haptics::HapticsState,
    touchbar::{
        apply_touchbar_to_windows, sync_touchbar_lock_state, TouchBarPayload, TouchBarState,
    },
};
use menu::TrayMenuHandles;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, UserAttentionType, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use vpn_check::VpnCheckState;

static NEXT_EXTERNAL_WINDOW_ID: AtomicU64 = AtomicU64::new(1);
// Default false: closing the last window by X completely terminates the application.
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);
// Atomic single-flight guard preventing double monitor-window creation on concurrent triggers.
static MONITOR_OPEN_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static APP_IS_EXITING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, serde::Serialize)]
pub(crate) struct DesktopSessionState {
    pub revision: u64,
    pub authenticated: bool,
    pub is_locked: bool,
    pub privacy_mode: bool,
    // A token is delivered only by the get command, never by a broadcast event.
    pub token: Option<String>,
}

impl Default for DesktopSessionState {
    fn default() -> Self {
        Self {
            revision: 0,
            authenticated: false,
            is_locked: false,
            privacy_mode: false,
            token: None,
        }
    }
}

struct AppState {
    session: Mutex<DesktopSessionState>,
    last_monitor_open: Mutex<Option<Instant>>,
    transport_owner: Mutex<String>,
    window_link_groups: Mutex<HashMap<String, String>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            session: Mutex::new(DesktopSessionState::default()),
            last_monitor_open: Mutex::new(None),
            transport_owner: Mutex::new("main".to_string()),
            window_link_groups: Mutex::new(HashMap::new()),
        }
    }
}

pub(crate) fn is_session_unlocked(app: &AppHandle) -> bool {
    app.state::<AppState>()
        .session
        .lock()
        .map(|s| s.authenticated && !s.is_locked)
        .unwrap_or(false)
}

pub(crate) fn graceful_exit(app: &AppHandle) {
    APP_IS_EXITING.store(true, Ordering::SeqCst);
    app.state::<KeepAwakeState>().release_all();
    app.state::<DiagnosticsState>().flush_on_shutdown();
    app.exit(0);
}

fn sync_native_shell_for_session(app: &AppHandle, state: &DesktopSessionState) {
    let unlocked = state.authenticated && !state.is_locked;

    // 1. Synchronously enable/disable EVERY gated macOS menu bar & tray item.
    let tray_handles = app.state::<TrayMenuHandles>();
    tray_handles.apply_auth_gating(unlocked);
    let mut tray_st = tray_handles.current();
    tray_st.is_authenticated = unlocked;
    tray_st.privacy_mode = state.privacy_mode;

    // 2. Hide floating auxiliary windows immediately when locked or logged out.
    if !unlocked {
        if let Some(popover) = app.get_webview_window("menubar-popover") {
            let _ = popover.hide();
        }
        if let Some(pip) = app.get_webview_window("pip") {
            let _ = pip.hide();
        }
        tray_st.pip_open = false;
        tray_handles.apply_checkmarks(&tray_st);
    }

    // 3. Update Apple Touch Bar immediately.
    sync_touchbar_lock_state(app, state.authenticated, state.is_locked);

    // 4. Broadcast unified state events to ALL open WebViews (`main`, `monitor-*`, `pip`, `popover`).
    let _ = app.emit(
        "desktop:lock-state-changed",
        serde_json::json!({
            "locked": state.is_locked,
            "authenticated": state.authenticated,
            "revision": state.revision,
            "privacy_mode": state.privacy_mode,
        }),
    );
    let _ = app.emit(
        "desktop:session-state-changed",
        serde_json::json!({
            "revision": state.revision,
            "authenticated": state.authenticated,
            "is_locked": state.is_locked,
            "privacy_mode": state.privacy_mode,
        }),
    );
    let _ = app.emit("tray:state-sync", &tray_st);
}

/// Authoritative atomic lock/unlock state transition for the entire desktop shell.
pub(crate) fn apply_app_lock_state(
    app: &AppHandle,
    locked: bool,
) -> Result<DesktopSessionState, String> {
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        if locked && !session.authenticated {
            return Err("No active desktop session".into());
        }
        session.is_locked = locked;
        session.revision += 1;
        session.clone()
    };
    sync_native_shell_for_session(app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
fn set_app_lock_state(app: AppHandle, locked: bool) -> Result<DesktopSessionState, String> {
    apply_app_lock_state(&app, locked)
}

#[tauri::command]
fn get_desktop_session_state(
    state: tauri::State<'_, AppState>,
) -> Result<DesktopSessionState, String> {
    state
        .session
        .lock()
        .map(|s| s.clone())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_desktop_window_label(window: WebviewWindow) -> String {
    window.label().to_string()
}

#[tauri::command]
fn get_desktop_transport_owner(state: tauri::State<'_, AppState>) -> String {
    state
        .transport_owner
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "main".to_string())
}

#[tauri::command]
fn focus_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
    Ok(())
}

#[tauri::command]
fn set_desktop_session_token(app: AppHandle, token: String) -> Result<(), String> {
    if token.is_empty() {
        return Err("Empty session token".into());
    }
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        if session.is_locked {
            return Err("Desktop session is locked".into());
        }
        if session.authenticated && session.token.as_deref() == Some(token.as_str()) {
            return Ok(());
        }
        session.token = Some(token);
        session.authenticated = true;
        session.revision += 1;
        session.clone()
    };
    sync_native_shell_for_session(&app, &snapshot);
    Ok(())
}

#[tauri::command]
fn restore_locked_desktop_session(
    app: AppHandle,
    token: String,
) -> Result<DesktopSessionState, String> {
    if token.is_empty() {
        return Err("Empty session token".into());
    }
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        session.token = Some(token);
        session.authenticated = true;
        session.is_locked = true;
        session.revision += 1;
        session.clone()
    };
    sync_native_shell_for_session(&app, &snapshot);
    Ok(snapshot)
}

#[tauri::command]
fn set_desktop_session_locked(app: AppHandle, locked: bool) -> Result<(), String> {
    if !locked {
        return Err("Unlock requires a verified authentication response".into());
    }
    apply_app_lock_state(&app, true).map(|_| ())
}

#[tauri::command]
fn unlock_desktop_session(app: AppHandle, token: String) -> Result<(), String> {
    if token.is_empty() {
        return Err("Empty authentication response".into());
    }
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        session.token = Some(token);
        session.authenticated = true;
        session.is_locked = false;
        session.revision += 1;
        session.clone()
    };
    sync_native_shell_for_session(&app, &snapshot);
    Ok(())
}

#[tauri::command]
fn set_desktop_privacy_mode(app: AppHandle, enabled: bool) -> Result<(), String> {
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        if session.privacy_mode == enabled {
            return Ok(());
        }
        session.privacy_mode = enabled;
        session.revision += 1;
        session.clone()
    };
    let _ = app.emit(
        "desktop:session-state-changed",
        serde_json::json!({
            "revision": snapshot.revision,
            "authenticated": snapshot.authenticated,
            "is_locked": snapshot.is_locked,
            "privacy_mode": snapshot.privacy_mode,
        }),
    );
    Ok(())
}

#[tauri::command]
fn clear_desktop_session(app: AppHandle) -> Result<(), String> {
    let snapshot = {
        let state = app.state::<AppState>();
        let mut session = state.session.lock().map_err(|e| e.to_string())?;
        let next_revision = session.revision + 1;
        *session = DesktopSessionState {
            revision: next_revision,
            ..DesktopSessionState::default()
        };
        session.clone()
    };
    sync_native_shell_for_session(&app, &snapshot);
    tauri::async_runtime::spawn_blocking(|| {
        let _ = secure_store::clear_persisted_refresh_token();
    });
    for (label, window) in app.webview_windows() {
        if label != "main" && (is_terminal_window_label(&label) || label.starts_with("popout-")) {
            let _ = window.close();
        } else if label == "pip" || label == "menubar-popover" {
            let _ = window.hide();
        }
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
    Ok(())
}

const MAX_MONITOR_WINDOWS: usize = 4;
const DEFAULT_TERMINAL_ORIGIN: &str = "https://terminal.huseynovlar.org";

fn is_terminal_window_label(label: &str) -> bool {
    label == "main" || label.starts_with("monitor-") || label.starts_with("window-")
}

fn elect_next_transport_owner(app: &AppHandle, closing_label: &str) {
    let state = app.state::<AppState>();
    let mut owner_guard = match state.transport_owner.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if *owner_guard != closing_label {
        return;
    }

    let mut candidates: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|k| k.as_str() != closing_label && is_terminal_window_label(k))
        .cloned()
        .collect();
    candidates.sort();
    let next_owner = if candidates.iter().any(|k| k == "main") {
        "main".to_string()
    } else if let Some(first) = candidates.into_iter().next() {
        first
    } else {
        "main".to_string()
    };

    *owner_guard = next_owner.clone();
    drop(owner_guard);

    let _ = app.emit(
        "desktop:transport-owner-changed",
        serde_json::json!({ "owner": next_owner }),
    );
}

fn attach_window_close_handler(app: &AppHandle, win: &WebviewWindow) {
    let app_handle = app.clone();
    let win_clone = win.clone();
    let win_label = win.label().to_string();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let open_terminal_windows = app_handle
                .webview_windows()
                .keys()
                .filter(|k| is_terminal_window_label(k))
                .count();

            if CLOSE_TO_TRAY.load(Ordering::Relaxed) && open_terminal_windows <= 1 {
                api.prevent_close();
                let _ = win_clone.hide();
                return;
            }

            if open_terminal_windows <= 1 {
                graceful_exit(&app_handle);
                return;
            }

            // Surviving terminal windows exist: re-elect transport owner if the owner is closing.
            elect_next_transport_owner(&app_handle, &win_label);
        }
    });
}

fn resolve_terminal_url(app: &AppHandle, path: &str) -> WebviewUrl {
    if let Some(main) = app.get_webview_window("main") {
        if let Ok(mut current) = main.url() {
            if current.scheme() == "http" || current.scheme() == "https" {
                if let Ok(joined) = current.join(path) {
                    return WebviewUrl::External(joined);
                }
                current.set_path(path);
                current.set_query(None);
                return WebviewUrl::External(current);
            }
        }
    }
    let full = format!("{DEFAULT_TERMINAL_ORIGIN}{path}");
    if let Ok(parsed) = url::Url::parse(&full) {
        return WebviewUrl::External(parsed);
    }
    WebviewUrl::App("index.html".into())
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|error| format!("Invalid URL: {error}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Only HTTP and HTTPS links can be opened".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|error| format!("Could not open external URL: {error}"))
}

#[tauri::command]
fn open_external_window(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|error| format!("Invalid URL: {error}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Only HTTP and HTTPS links can be opened".to_string());
    }

    let host = parsed.host_str().unwrap_or("External link").to_string();
    let label = format!(
        "external-{}",
        NEXT_EXTERNAL_WINDOW_ID.fetch_add(1, Ordering::Relaxed)
    );

    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed));

    #[cfg(target_os = "macos")]
    let builder = {
        let main_window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main application window is unavailable".to_string())?;
        builder
            .parent(&main_window)
            .map_err(|error| format!("Could not attach external window to main window: {error}"))?
    };

    let window = builder
        .title(host)
        .inner_size(1180.0, 820.0)
        .min_inner_size(640.0, 480.0)
        .resizable(true)
        .center()
        .visible(false)
        .build()
        .map_err(|error| format!("Could not create external window: {error}"))?;

    #[cfg(target_os = "macos")]
    {
        let window_on_main_thread = window.clone();
        window
            .run_on_main_thread(move || {
                use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};

                if let Ok(native_ptr) = window_on_main_thread.ns_window() {
                    if !native_ptr.is_null() {
                        let native_window = unsafe { &*(native_ptr as *mut NSWindow) };
                        let mut behavior = native_window.collectionBehavior();
                        behavior.remove(NSWindowCollectionBehavior::FullScreenPrimary);
                        behavior.remove(NSWindowCollectionBehavior::FullScreenNone);
                        behavior.insert(NSWindowCollectionBehavior::FullScreenAuxiliary);
                        native_window.setCollectionBehavior(behavior);
                    }
                }

                let _ = window_on_main_thread.show();
                let _ = window_on_main_thread.set_focus();
            })
            .map_err(|error| format!("Could not configure external window: {error}"))?;
    }

    #[cfg(not(target_os = "macos"))]
    {
        window
            .show()
            .map_err(|error| format!("Could not show external window: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Could not focus external window: {error}"))?;
    }

    Ok(())
}

struct InFlightReset;
impl Drop for InFlightReset {
    fn drop(&mut self) {
        MONITOR_OPEN_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn open_monitor_window_impl(
    app: AppHandle,
    route: Option<String>,
) -> Result<String, String> {
    if MONITOR_OPEN_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Window creation already in flight".into());
    }
    let _in_flight_guard = InFlightReset;

    let app_state = app.state::<AppState>();
    let mut last_open = app_state
        .last_monitor_open
        .lock()
        .map_err(|e| e.to_string())?;
    if last_open.is_some_and(|at| at.elapsed() < Duration::from_millis(650)) {
        return Err("Window creation already handled".into());
    }
    {
        let session = app_state.session.lock().map_err(|e| e.to_string())?;
        if !session.authenticated || session.is_locked {
            return Err("Unlock the terminal before opening a new window".into());
        }
    }
    *last_open = Some(Instant::now());
    let existing: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|k| is_terminal_window_label(k))
        .cloned()
        .collect();

    if existing.len() >= MAX_MONITOR_WINDOWS {
        return Err(format!(
            "Достигнут лимит окон ({MAX_MONITOR_WINDOWS} монитора)."
        ));
    }

    let mut slot = 2usize;
    while app.get_webview_window(&format!("monitor-{slot}")).is_some() {
        slot += 1;
    }
    let label = format!("monitor-{slot}");
    let target_path = route
        .filter(|r| r.starts_with('/'))
        .unwrap_or_else(|| "/multichart".to_string());

    let url = resolve_terminal_url(&app, &target_path);
    let win = WebviewWindowBuilder::new(&app, &label, url)
        .title(format!("Huseynovlar Terminal — Окно {slot}"))
        .inner_size(1360.0, 860.0)
        .min_inner_size(960.0, 640.0)
        .resizable(true)
        .build()
        .map_err(|e| {
            *last_open = None;
            format!("Failed to open monitor window: {e}")
        })?;

    attach_window_close_handler(&app, &win);
    let _ = win.show();
    let _ = win.set_focus();
    Ok(label)
}

#[tauri::command]
fn open_monitor_window(app: AppHandle, route: Option<String>) -> Result<String, String> {
    open_monitor_window_impl(app, route)
}

#[tauri::command]
fn open_new_terminal_window(app: AppHandle, route: Option<String>) -> Result<String, String> {
    open_monitor_window_impl(app, route)
}

pub(crate) fn gather_windows_to_primary_impl(app: AppHandle) -> Result<usize, String> {
    let mut moved = 0usize;
    let mut offset = 40i32;
    for (label, win) in app.webview_windows() {
        if label == "menubar-popover" {
            continue;
        }
        let _ = win.set_position(PhysicalPosition::new(offset, offset));
        let _ = win.unminimize();
        let _ = win.show();
        offset += 36;
        moved += 1;
    }
    Ok(moved)
}

#[tauri::command]
fn gather_windows_to_primary(app: AppHandle) -> Result<usize, String> {
    gather_windows_to_primary_impl(app)
}

fn configure_floating_window_macos(win: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let window_on_main_thread = win.clone();
        let _ = win.run_on_main_thread(move || {
            use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};

            if let Ok(native_ptr) = window_on_main_thread.ns_window() {
                if !native_ptr.is_null() {
                    let native_window = unsafe { &*(native_ptr as *mut NSWindow) };
                    let mut behavior = native_window.collectionBehavior();
                    behavior.remove(NSWindowCollectionBehavior::FullScreenPrimary);
                    behavior.remove(NSWindowCollectionBehavior::FullScreenNone);
                    behavior.insert(NSWindowCollectionBehavior::FullScreenAuxiliary);
                    behavior.insert(NSWindowCollectionBehavior::CanJoinAllSpaces);
                    native_window.setCollectionBehavior(behavior);
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
    }
}

fn ensure_pip_safe_bounds(app: &AppHandle, win: &WebviewWindow) {
    let monitor = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(mon) = monitor else {
        return;
    };
    let mon_pos = mon.position();
    let mon_size = mon.size();
    let win_size = win
        .outer_size()
        .unwrap_or(tauri::PhysicalSize::new(340, 196));
    let margin = 24i32;

    let min_x = mon_pos.x + margin;
    let min_y = mon_pos.y + margin;
    let max_x = (mon_pos.x + mon_size.width as i32 - win_size.width as i32 - margin).max(min_x);
    let max_y = (mon_pos.y + mon_size.height as i32 - win_size.height as i32 - margin).max(min_y);

    let needs_reposition = match win.outer_position() {
        Ok(pos) => pos.x < min_x || pos.y < min_y || pos.x > max_x || pos.y > max_y,
        Err(_) => true,
    };

    if needs_reposition {
        let _ = win.set_position(PhysicalPosition::new(max_x, max_y));
    }
}

pub(crate) fn set_pip_window_visible_impl(
    app: AppHandle,
    visible: bool,
    symbol: Option<String>,
) -> Result<bool, String> {
    let tray_handles = app.state::<TrayMenuHandles>();

    if !visible {
        if let Some(win) = app.get_webview_window("pip") {
            let _ = win.hide();
        }
        tray_handles.set_pip_open(&app, false);
        let _ = app.emit(
            "desktop:window-visibility-changed",
            serde_json::json!({ "label": "pip", "visible": false }),
        );
        return Ok(false);
    }

    if !is_session_unlocked(&app) {
        tray_handles.set_pip_open(&app, false);
        return Ok(false);
    }

    let cleaned_symbol = symbol
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_uppercase());

    if let Some(win) = app.get_webview_window("pip") {
        if let Some(sym) = cleaned_symbol {
            let _ = app.emit("desktop:pip-symbol", serde_json::json!({ "symbol": sym }));
        }
        let _ = win.set_always_on_top(true);
        configure_floating_window_macos(&win);
        ensure_pip_safe_bounds(&app, &win);
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        tray_handles.set_pip_open(&app, true);
        let _ = app.emit(
            "desktop:window-visibility-changed",
            serde_json::json!({ "label": "pip", "visible": true }),
        );
        return Ok(true);
    }

    let path = match cleaned_symbol {
        Some(sym) => format!("/pip?symbol={sym}"),
        None => "/pip".to_string(),
    };
    let url = resolve_terminal_url(&app, &path);
    let win = WebviewWindowBuilder::new(&app, "pip", url)
        .title("Huseynovlar PiP")
        .inner_size(340.0, 196.0)
        .min_inner_size(280.0, 160.0)
        .max_inner_size(520.0, 320.0)
        .always_on_top(true)
        .decorations(false)
        .resizable(true)
        .skip_taskbar(true)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to open PiP window: {e}"))?;

    // Intercept close to hide & reuse the PiP WebView instead of tearing it down.
    let app_for_close = app.clone();
    let win_for_close = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if !APP_IS_EXITING.load(Ordering::SeqCst) {
                api.prevent_close();
                let _ = win_for_close.hide();
                app_for_close
                    .state::<TrayMenuHandles>()
                    .set_pip_open(&app_for_close, false);
                let _ = app_for_close.emit(
                    "desktop:window-visibility-changed",
                    serde_json::json!({ "label": "pip", "visible": false }),
                );
            }
        }
    });

    configure_floating_window_macos(&win);
    ensure_pip_safe_bounds(&app, &win);
    let _ = win.show();
    let _ = win.set_focus();
    tray_handles.set_pip_open(&app, true);
    let _ = app.emit(
        "desktop:window-visibility-changed",
        serde_json::json!({ "label": "pip", "visible": true }),
    );
    Ok(true)
}

#[tauri::command]
fn set_pip_window_visible(
    app: AppHandle,
    visible: bool,
    symbol: Option<String>,
) -> Result<bool, String> {
    set_pip_window_visible_impl(app, visible, symbol)
}

pub(crate) fn toggle_menubar_popover_impl(app: AppHandle) -> Result<bool, String> {
    if !is_session_unlocked(&app) {
        if let Some(win) = app.get_webview_window("menubar-popover") {
            let _ = win.hide();
        }
        return Ok(false);
    }

    if let Some(win) = app.get_webview_window("menubar-popover") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            let _ = app.emit(
                "desktop:window-visibility-changed",
                serde_json::json!({ "label": "menubar-popover", "visible": false }),
            );
            return Ok(false);
        }
        configure_floating_window_macos(&win);
        let _ = win.show();
        let _ = win.set_focus();
        let _ = app.emit(
            "desktop:window-visibility-changed",
            serde_json::json!({ "label": "menubar-popover", "visible": true }),
        );
        return Ok(true);
    }

    let url = resolve_terminal_url(&app, "/popover");
    let win = WebviewWindowBuilder::new(&app, "menubar-popover", url)
        .title("Huseynovlar Quick Bar")
        .inner_size(320.0, 420.0)
        .resizable(false)
        .always_on_top(true)
        .decorations(false)
        .skip_taskbar(true)
        .focused(true)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to open Menu Bar Popover: {e}"))?;

    let app_for_close = app.clone();
    let win_for_close = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if !APP_IS_EXITING.load(Ordering::SeqCst) {
                api.prevent_close();
                let _ = win_for_close.hide();
                let _ = app_for_close.emit(
                    "desktop:window-visibility-changed",
                    serde_json::json!({ "label": "menubar-popover", "visible": false }),
                );
            }
        }
    });

    configure_floating_window_macos(&win);
    let _ = win.show();
    let _ = win.set_focus();
    let _ = app.emit(
        "desktop:window-visibility-changed",
        serde_json::json!({ "label": "menubar-popover", "visible": true }),
    );
    Ok(true)
}

#[tauri::command]
fn toggle_menubar_popover(app: AppHandle) -> Result<bool, String> {
    toggle_menubar_popover_impl(app)
}

#[tauri::command]
fn close_menubar_popover(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("menubar-popover") {
        let _ = win.hide();
    }
    let _ = app.emit(
        "desktop:window-visibility-changed",
        serde_json::json!({ "label": "menubar-popover", "visible": false }),
    );
    Ok(false)
}

#[tauri::command]
fn set_window_link_group(
    window: WebviewWindow,
    group: String,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let clean = group.trim().to_lowercase();
    let norm = match clean.as_str() {
        "red" | "blue" | "green" | "yellow" | "amber" | "purple" | "orange" => clean,
        _ => "none".to_string(),
    };
    let mut map = state.window_link_groups.lock().map_err(|e| e.to_string())?;
    map.insert(window.label().to_string(), norm.clone());
    Ok(norm)
}

#[tauri::command]
fn get_window_link_group(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> String {
    state
        .window_link_groups
        .lock()
        .ok()
        .and_then(|map| map.get(window.label()).cloned())
        .unwrap_or_else(|| "none".to_string())
}

/// Broadcasts a ticker selection across all windows participating in the same color sync group.
#[tauri::command]
fn broadcast_ticker_group(
    app: AppHandle,
    group: String,
    symbol: String,
    source_window: String,
) -> Result<(), String> {
    if !is_session_unlocked(&app) {
        return Ok(());
    }
    let payload = serde_json::json!({
        "group": group,
        "symbol": symbol,
        "sourceWindow": source_window,
        "source": source_window,
    });
    let _ = app.emit("desktop:link-symbol-changed", payload.clone());
    app.emit("desktop:ticker-group-sync", payload)
        .map_err(|e| e.to_string())
}

pub(crate) fn is_sensitive_relay_channel(channel: &str) -> bool {
    matches!(
        channel,
        "live"
            | "account"
            | "market"
            | "market_batch"
            | "market_analytical_batch"
            | "bar_update"
            | "replay"
            | "snapshot"
    )
}

/// Shared 6-WSS transport relay: owner window relays incoming frames to monitor/PiP/popover windows.
/// Strictly checks auth/lock state before relaying sensitive account/market/analytical/replay frames.
#[tauri::command]
fn relay_ws_event(
    app: AppHandle,
    channel: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    if is_sensitive_relay_channel(channel.as_str()) && !is_session_unlocked(&app) {
        return Ok(());
    }
    app.emit(
        "desktop:shared-ws-frame",
        serde_json::json!({ "channel": channel, "payload": payload }),
    )
    .map_err(|e| e.to_string())
}

/// Control plane for DesktopTransportCoordinator (e.g. secondary window market subscriptions & snapshot requests).
#[tauri::command]
fn relay_transport_control(app: AppHandle, payload: serde_json::Value) -> Result<(), String> {
    if !is_session_unlocked(&app) {
        return Ok(());
    }
    app.emit("desktop:transport-control", payload)
        .map_err(|e| e.to_string())
}

/// Sets Dock / Taskbar badge count for unread alerts and High-Impact news.
#[tauri::command]
fn set_dock_badge(app: AppHandle, count: Option<i64>) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let normalized = count.filter(|c| *c > 0);
        let _ = win.set_badge_count(normalized);
    }
    Ok(())
}

/// Requests critical OS user attention (Dock bounce on macOS / taskbar flash on Windows).
#[tauri::command]
fn request_critical_attention(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.request_user_attention(Some(UserAttentionType::Critical));
    }
    Ok(())
}

#[tauri::command]
fn set_close_to_tray(enabled: bool) -> bool {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
    enabled
}

#[tauri::command]
fn get_close_to_tray() -> bool {
    CLOSE_TO_TRAY.load(Ordering::Relaxed)
}

#[tauri::command]
fn set_all_windows_theme(app: AppHandle, mode: Option<String>) -> Result<(), String> {
    let theme = match mode.as_deref() {
        Some("light") => Some(tauri::Theme::Light),
        Some("dark") => Some(tauri::Theme::Dark),
        _ => None, // System auto-follow (macOS / Windows OS theme)
    };
    for (_label, win) in app.webview_windows() {
        let _ = win.set_theme(theme);
    }
    Ok(())
}

/// Lightweight wall-clock jump detector to detect OS Wake-from-Sleep and force 6-WSS reconnect.
fn spawn_wake_monitor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut last_wall = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            let now_wall = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            // If wall clock jumped > 18s during a 5s tick, the machine resumed from sleep.
            if now_wall.saturating_sub(last_wall) > 18 {
                let _ = app.emit(
                    "desktop:wake-from-sleep",
                    serde_json::json!({ "slept_secs": now_wall.saturating_sub(last_wall) }),
                );
            }
            last_wall = now_wall;
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .manage(AppState::default())
        .manage(KeepAwakeState::default())
        .manage(HapticsState::default())
        .manage(TouchBarState::default())
        .manage(TrayMenuHandles::default())
        .manage(VpnCheckState::new())
        .manage(DiagnosticsState::default())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
            for arg in argv {
                if arg.starts_with("huseynovlar://") {
                    let _ = app.emit("desktop:deep-link", serde_json::json!({ "url": arg }));
                }
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());

    // Zero-Reload & Native Context Menu Guard in production builds:
    // Blocks default WKWebView / WebView2 Context Menu (Back / Reload / Inspect), Reload, Print, Find, DevTools.
    #[cfg(not(debug_assertions))]
    {
        use tauri_plugin_prevent_default::Flags;
        builder = builder.plugin(
            tauri_plugin_prevent_default::Builder::new()
                .with_flags(
                    Flags::CONTEXT_MENU
                        | Flags::RELOAD
                        | Flags::PRINT
                        | Flags::FIND
                        | Flags::DEV_TOOLS,
                )
                .build(),
        );
    }

    let app = builder
        .setup(|app| {
            // 0. Initialize bounded async NDJSON diagnostics logger
            app.state::<DiagnosticsState>().init(app.handle());

            // 1. Native 8-section macOS / desktop menu bar (Zero-Reload, auth-gated until login)
            let app_menu = menu::build_app_menu(app)?;
            app.set_menu(app_menu)?;
            app.on_menu_event(|app_handle, event| {
                menu::handle_menu_event(app_handle, event.id.as_ref());
            });

            // 2. Synchronized System Tray + Menu Bar Popover trigger
            menu::build_system_tray(app)?;

            // 3. Global shortcut: Cmd/Ctrl + Shift + Space to toggle main terminal window
            let shortcut = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::Space);
            let _ = app
                .global_shortcut()
                .on_shortcut(shortcut, |app_handle, _sc, ev| {
                    if ev.state == ShortcutState::Pressed {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            if win.is_visible().unwrap_or(false)
                                && win.is_focused().unwrap_or(false)
                            {
                                let _ = win.hide();
                            } else {
                                let _ = win.show();
                                let _ = win.unminimize();
                                let _ = win.set_focus();
                            }
                        }
                    }
                });

            // 4. Close behavior on main window: exit app on last window close unless CLOSE_TO_TRAY is enabled
            if let Some(main_win) = app.get_webview_window("main") {
                attach_window_close_handler(app.handle(), &main_win);
            }

            // 5. Initialize macOS Touch Bar in locked/unauthenticated state until frontend reports login
            apply_touchbar_to_windows(app.handle(), &TouchBarPayload::default());

            // 6. Wake-from-Sleep monitor for 6-WSS auto-reconnect
            spawn_wake_monitor(app.handle().clone());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            keep_awake::set_keep_awake,
            keep_awake::get_keep_awake,
            vpn_check::check_vpn_status,
            secure_store::secure_store_set,
            secure_store::secure_store_get,
            secure_store::secure_store_delete,
            secure_store::desktop_save_refresh_token,
            secure_store::desktop_get_refresh_token,
            secure_store::desktop_clear_refresh_token,
            biometric::biometric_status,
            biometric::biometric_has_key,
            biometric::biometric_register_device,
            biometric::biometric_sign_challenge,
            biometric::biometric_authenticate,
            biometric::biometric_get_device_id,
            biometric::biometric_delete_key,
            biometric::biometric_reset,
            biometric::get_desktop_signature_headers,
            get_app_version,
            get_desktop_session_state,
            get_desktop_window_label,
            get_desktop_transport_owner,
            focus_main_window,
            set_app_lock_state,
            set_desktop_session_token,
            restore_locked_desktop_session,
            set_desktop_session_locked,
            set_window_link_group,
            get_window_link_group,
            unlock_desktop_session,
            set_desktop_privacy_mode,
            clear_desktop_session,
            macos::haptics::set_haptics_enabled,
            macos::haptics::get_haptics_enabled,
            macos::haptics::trigger_haptic,
            macos::touchbar::update_touchbar,
            macos::touchbar::trigger_touchbar_action,
            menu::sync_tray_state,
            menu::get_tray_state,
            menu::update_menubar_ticker,
            diagnostics::append_error_log,
            diagnostics::read_error_log,
            diagnostics::clear_error_log,
            diagnostics::save_exported_file,
            open_external_url,
            open_external_window,
            open_monitor_window,
            open_new_terminal_window,
            gather_windows_to_primary,
            set_pip_window_visible,
            toggle_menubar_popover,
            close_menubar_popover,
            broadcast_ticker_group,
            relay_ws_event,
            relay_transport_control,
            set_dock_badge,
            request_critical_attention,
            set_close_to_tray,
            get_close_to_tray,
            set_all_windows_theme,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Huseynovlar Terminal desktop");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            APP_IS_EXITING.store(true, Ordering::SeqCst);
            app_handle.state::<KeepAwakeState>().release_all();
            app_handle.state::<DiagnosticsState>().flush_on_shutdown();
        }
    });
}

#[cfg(test)]
mod acl_tests {
    use std::collections::HashSet;
    use std::fs;
    use std::path::PathBuf;

    fn extract_invoke_handler_commands(lib_rs: &str) -> Vec<String> {
        let marker = "tauri::generate_handler![";
        let start = lib_rs
            .find(marker)
            .expect("tauri::generate_handler![ not found in src/lib.rs")
            + marker.len();
        let rest = &lib_rs[start..];
        let end = rest
            .find("])")
            .expect("closing ]) of tauri::generate_handler! not found");
        rest[..end]
            .lines()
            .map(|line| line.split("//").next().unwrap_or("").trim())
            .filter(|line| !line.is_empty())
            .map(|line| line.trim_end_matches(',').trim())
            .filter(|line| !line.is_empty())
            .map(|entry| entry.rsplit("::").next().unwrap_or(entry).to_string())
            .collect()
    }

    fn extract_build_rs_commands(build_rs: &str) -> HashSet<String> {
        let marker = "commands(&[";
        let start = build_rs
            .find(marker)
            .expect("commands(&[ not found in build.rs")
            + marker.len();
        let rest = &build_rs[start..];
        let end = rest.find("])").expect("closing ]) of commands(&[ not found");
        rest[..end]
            .lines()
            .filter_map(|line| {
                let trimmed = line.split("//").next().unwrap_or("").trim().trim_end_matches(',');
                trimmed
                    .strip_prefix('"')
                    .and_then(|s| s.strip_suffix('"'))
                    .map(|s| s.to_string())
            })
            .collect()
    }

    #[test]
    fn every_invoke_handler_command_is_allowed_in_build_and_capabilities() {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let lib_rs = fs::read_to_string(manifest_dir.join("src/lib.rs"))
            .expect("failed to read src/lib.rs");
        let build_rs = fs::read_to_string(manifest_dir.join("build.rs"))
            .expect("failed to read build.rs");
        let cap_json = fs::read_to_string(manifest_dir.join("capabilities/desktop.json"))
            .expect("failed to read capabilities/desktop.json");

        let cap_val: serde_json::Value =
            serde_json::from_str(&cap_json).expect("invalid capabilities/desktop.json");

        let remote_urls: Vec<String> = cap_val
            .get("remote")
            .and_then(|r| r.get("urls"))
            .and_then(|u| u.as_array())
            .expect("remote.urls missing in capabilities/desktop.json")
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        assert!(
            remote_urls
                .iter()
                .any(|u| u.starts_with("https://terminal.huseynovlar.org")),
            "capabilities/desktop.json must allow https://terminal.huseynovlar.org/*"
        );

        let permissions: HashSet<String> = cap_val
            .get("permissions")
            .and_then(|p| p.as_array())
            .expect("permissions missing in capabilities/desktop.json")
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();

        let build_commands = extract_build_rs_commands(&build_rs);
        let handler_commands = extract_invoke_handler_commands(&lib_rs);
        assert!(
            !handler_commands.is_empty(),
            "expected non-empty invoke_handler commands"
        );

        let mut missing_in_build = Vec::new();
        let mut missing_in_cap = Vec::new();
        for cmd in &handler_commands {
            if !build_commands.contains(cmd) {
                missing_in_build.push(cmd.clone());
            }
            let perm = format!("allow-{}", cmd.replace('_', "-"));
            if !permissions.contains(&perm) {
                missing_in_cap.push(format!("{cmd} ({perm})"));
            }
        }

        assert!(
            missing_in_build.is_empty(),
            "Commands in invoke_handler missing from build.rs AppManifest: {:?}",
            missing_in_build
        );
        assert!(
            missing_in_cap.is_empty(),
            "Commands in invoke_handler missing from capabilities/desktop.json: {:?}",
            missing_in_cap
        );
    }

    #[test]
    fn sensitive_relay_channels_require_unlocked_session() {
        for ch in [
            "live",
            "account",
            "market",
            "market_batch",
            "market_analytical_batch",
            "bar_update",
            "replay",
            "snapshot",
        ] {
            assert!(
                super::is_sensitive_relay_channel(ch),
                "channel {ch} must be gated behind session unlock"
            );
        }
        assert!(!super::is_sensitive_relay_channel("transport_status"));
    }
}

