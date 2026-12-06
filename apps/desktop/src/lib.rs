mod biometric;
mod diagnostics;
mod keep_awake;
mod macos;
mod menu;
mod secure_store;
mod vpn_check;

use keep_awake::KeepAwakeState;
use macos::{haptics::HapticsState, touchbar::{apply_touchbar_to_windows, TouchBarPayload, TouchBarState}};
use menu::TrayMenuHandles;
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

static NEXT_EXTERNAL_WINDOW_ID: AtomicU64 = AtomicU64::new(1);
// Default false: closing the last window by X completely terminates the application.
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);
// Atomic single-flight guard preventing double monitor-window creation on concurrent triggers.
static MONITOR_OPEN_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[derive(Clone, serde::Serialize)]
struct DesktopSessionState {
    revision: u64,
    authenticated: bool,
    is_locked: bool,
    privacy_mode: bool,
    // A token is delivered only by the get command, never by a broadcast event.
    token: Option<String>,
}

impl Default for DesktopSessionState {
    fn default() -> Self {
        Self { revision: 0, authenticated: false, is_locked: false, privacy_mode: false, token: None }
    }
}

#[derive(Default)]
struct AppState {
    session: Mutex<DesktopSessionState>,
    last_monitor_open: Mutex<Option<Instant>>,
}

fn emit_session_state(app: &AppHandle, state: &DesktopSessionState) {
    let _ = app.emit("desktop:session-state-changed", serde_json::json!({
        "revision": state.revision,
        "authenticated": state.authenticated,
        "is_locked": state.is_locked,
        "privacy_mode": state.privacy_mode,
    }));
}

#[tauri::command]
fn get_desktop_session_state(state: tauri::State<'_, AppState>) -> Result<DesktopSessionState, String> {
    state.session.lock().map(|s| s.clone()).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_desktop_window_label(window: WebviewWindow) -> String {
    window.label().to_string()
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
    if token.is_empty() { return Err("Empty session token".into()); }
    let state = app.state::<AppState>();
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    if session.is_locked { return Err("Desktop session is locked".into()); }
    if session.authenticated && session.token.as_deref() == Some(token.as_str()) { return Ok(()); }
    session.token = Some(token);
    session.authenticated = true;
    session.revision += 1;
    emit_session_state(&app, &session);
    Ok(())
}

#[tauri::command]
fn set_desktop_session_locked(app: AppHandle, locked: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    if !locked { return Err("Unlock requires a verified authentication response".into()); }
    if !session.authenticated { return Err("No active desktop session".into()); }
    if session.is_locked { return Ok(()); }
    session.is_locked = true;
    session.revision += 1;
    emit_session_state(&app, &session);
    drop(session);
    if let Some(popover) = app.get_webview_window("menubar-popover") {
        let _ = popover.hide();
    }
    Ok(())
}

#[tauri::command]
fn unlock_desktop_session(app: AppHandle, token: String) -> Result<(), String> {
    if token.is_empty() { return Err("Empty authentication response".into()); }
    let state = app.state::<AppState>();
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    session.token = Some(token);
    session.authenticated = true;
    session.is_locked = false;
    session.revision += 1;
    emit_session_state(&app, &session);
    Ok(())
}

#[tauri::command]
fn set_desktop_privacy_mode(app: AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    if session.privacy_mode == enabled { return Ok(()); }
    session.privacy_mode = enabled;
    session.revision += 1;
    emit_session_state(&app, &session);
    Ok(())
}

#[tauri::command]
fn clear_desktop_session(app: AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let mut session = state.session.lock().map_err(|e| e.to_string())?;
    let next_revision = session.revision + 1;
    *session = DesktopSessionState { revision: next_revision, ..DesktopSessionState::default() };
    emit_session_state(&app, &session);
    drop(session);
    let _ = secure_store::clear_persisted_refresh_token();
    for (label, window) in app.webview_windows() {
        if label != "main" && (is_terminal_window_label(&label) || label.starts_with("popout-") || label == "pip" || label == "menubar-popover") {
            let _ = window.close();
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

fn attach_window_close_handler(app: &AppHandle, win: &WebviewWindow) {
    let app_handle = app.clone();
    let win_clone = win.clone();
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
                app_handle.state::<KeepAwakeState>().release_all();
                app_handle.exit(0);
            }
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

pub(crate) fn open_monitor_window_impl(app: AppHandle, route: Option<String>) -> Result<String, String> {
    if MONITOR_OPEN_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Window creation already in flight".into());
    }
    let _in_flight_guard = InFlightReset;

    let app_state = app.state::<AppState>();
    let mut last_open = app_state.last_monitor_open.lock().map_err(|e| e.to_string())?;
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

pub(crate) fn set_pip_window_visible_impl(
    app: AppHandle,
    visible: bool,
    symbol: Option<String>,
) -> Result<bool, String> {
    if !visible {
        if let Some(win) = app.get_webview_window("pip") {
            let _ = win.close();
        }
        return Ok(false);
    }

    if let Some(win) = app.get_webview_window("pip") {
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(true);
    }

    let path = match symbol {
        Some(sym) if !sym.trim().is_empty() => format!("/pip?symbol={}", sym.trim()),
        _ => "/pip".to_string(),
    };
    let url = resolve_terminal_url(&app, &path);
    let win = WebviewWindowBuilder::new(&app, "pip", url)
        .title("Huseynovlar PiP")
        .inner_size(340.0, 200.0)
        .min_inner_size(280.0, 160.0)
        .always_on_top(true)
        .decorations(false)
        .resizable(true)
        .build()
        .map_err(|e| format!("Failed to open PiP window: {e}"))?;

    let _ = win.show();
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
    if let Some(win) = app.get_webview_window("menubar-popover") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
            return Ok(false);
        }
        let _ = win.show();
        let _ = win.set_focus();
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
        .build()
        .map_err(|e| format!("Failed to open Menu Bar Popover: {e}"))?;

    let _ = win.show();
    let _ = win.set_focus();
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
    Ok(false)
}

/// Broadcasts a ticker selection across all windows participating in the same color sync group.
#[tauri::command]
fn broadcast_ticker_group(app: AppHandle, group: String, symbol: String, source_window: String) -> Result<(), String> {
    app.emit(
        "desktop:ticker-group-sync",
        serde_json::json!({ "group": group, "symbol": symbol, "source": source_window }),
    )
    .map_err(|e| e.to_string())
}

/// Shared 6-WSS transport relay: main window relays incoming frames to monitor/PiP/popover windows.
#[tauri::command]
fn relay_ws_event(app: AppHandle, channel: String, payload: serde_json::Value) -> Result<(), String> {
    app.emit(
        "desktop:shared-ws-frame",
        serde_json::json!({ "channel": channel, "payload": payload }),
    )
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
            // 1. Native 8-section macOS / desktop menu bar (Zero-Reload, auth-gated until login)
            let app_menu = menu::build_app_menu(app)?;
            app.set_menu(app_menu)?;
            app.on_menu_event(|app_handle, event| {
                menu::handle_menu_event(app_handle, event.id.as_ref());
            });

            // 2. Synchronized System Tray + Menu Bar Popover trigger
            menu::build_system_tray(app)?;

            // 3. Global shortcut: Cmd/Ctrl + Shift + Space to toggle main terminal window
            let shortcut = Shortcut::new(
                Some(Modifiers::SUPER | Modifiers::SHIFT),
                Code::Space,
            );
            let _ = app.global_shortcut().on_shortcut(shortcut, |app_handle, _sc, ev| {
                if ev.state == ShortcutState::Pressed {
                    if let Some(win) = app_handle.get_webview_window("main") {
                        if win.is_visible().unwrap_or(false) && win.is_focused().unwrap_or(false) {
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
            focus_main_window,
            set_desktop_session_token,
            set_desktop_session_locked,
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
            app_handle.state::<KeepAwakeState>().release_all();
        }
    });
}
