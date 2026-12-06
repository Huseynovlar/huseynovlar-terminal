use serde::{Deserialize, Serialize};
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "macos")]
static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" {
    fn ht_touchbar_update(
        ns_window_ptr: *mut std::ffi::c_void,
        mode: i32,
        readout_utf8: *const std::os::raw::c_char,
        timeframe_utf8: *const std::os::raw::c_char,
        in_watchlist: i32,
        privacy_mode: i32,
        action_cb: extern "C" fn(*const std::os::raw::c_char),
    );
}

#[cfg(target_os = "macos")]
extern "C" fn touchbar_action_trampoline(action_ptr: *const std::os::raw::c_char) {
    if action_ptr.is_null() {
        return;
    }
    let action_str = unsafe {
        std::ffi::CStr::from_ptr(action_ptr)
            .to_string_lossy()
            .into_owned()
    };
    if let Some(app) = GLOBAL_APP_HANDLE.get() {
        if let Some(route) = action_str.strip_prefix("nav:") {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            let _ = app.emit("desktop:menu-nav", serde_json::json!({ "route": route }));
        } else if let Some(tf) = action_str.strip_prefix("tf:") {
            let _ = app.emit(
                "desktop:touchbar-action",
                serde_json::json!({ "action": "timeframe", "value": tf }),
            );
        } else {
            if action_str == "new_window" {
                let _ = crate::open_monitor_window_impl(app.clone(), None);
                return;
            }
            if action_str == "lock_screen" || action_str == "lock" {
                let _ = crate::apply_app_lock_state(app, true);
                return;
            }
            let _ = app.emit(
                "desktop:touchbar-action",
                serde_json::json!({ "action": action_str, "value": serde_json::Value::Null }),
            );
            if matches!(action_str.as_str(), "command_bar" | "ai_summary") {
                let _ = app.emit(
                    "desktop:menu-action",
                    serde_json::json!({ "action": action_str }),
                );
            }
        }
    }
}

/// Dynamic MacBook Pro Apple Touch Bar state:
/// - `locked` / unauthenticated: strictly auth-gated — shows ONLY `Touch ID Unlock`
/// - `general`: Quick Nav (`Dashboard`, `Markets`, `Portfolio`, `BMAP`), `⌘K`, Privacy, AI Summary, Lock
/// - `asset` (`/asset/:symbol`): Active symbol + live price, Timeframes (`M1`..`D1`), Alert, AI Forecast, Watchlist ★, Back
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TouchBarPayload {
    pub mode: String,
    pub symbol: String,
    pub price: String,
    pub change_pct: f64,
    pub timeframe: String,
    pub in_watchlist: bool,
    pub privacy_mode: bool,
    pub muted: bool,
    pub locked: bool,
    pub is_authenticated: bool,
    pub equity_text: Option<String>,
    pub wss_connected: Option<bool>,
}

impl Default for TouchBarPayload {
    fn default() -> Self {
        Self {
            mode: "locked".to_string(),
            symbol: String::new(),
            price: "—".to_string(),
            change_pct: 0.0,
            timeframe: "H1".to_string(),
            in_watchlist: false,
            privacy_mode: false,
            muted: false,
            locked: true,
            is_authenticated: false,
            equity_text: None,
            wss_connected: Some(false),
        }
    }
}

pub struct TouchBarState {
    inner: Mutex<(TouchBarPayload, Instant)>,
}

impl Default for TouchBarState {
    fn default() -> Self {
        Self {
            inner: Mutex::new((
                TouchBarPayload::default(),
                Instant::now() - Duration::from_secs(2),
            )),
        }
    }
}

pub fn apply_touchbar_to_windows(app: &AppHandle, payload: &TouchBarPayload) {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        let _ = GLOBAL_APP_HANDLE.set(app.clone());
        let authed = payload.is_authenticated && !payload.locked;
        let mode_code: i32 = if !authed || payload.mode == "locked" {
            0
        } else if payload.mode == "asset" && !payload.symbol.trim().is_empty() {
            2
        } else {
            1
        };

        let readout_display = if mode_code == 2 {
            if payload.price != "—" && !payload.price.trim().is_empty() {
                let sign = if payload.change_pct >= 0.0 { "+" } else { "" };
                format!(
                    "{} {} {}{:.2}%",
                    payload.symbol.trim(),
                    payload.price.trim(),
                    sign,
                    payload.change_pct
                )
            } else {
                payload.symbol.trim().to_string()
            }
        } else {
            payload
                .equity_text
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Huseynovlar Terminal")
                .to_string()
        };

        let tf_display = if payload.timeframe.trim().is_empty() {
            "H1"
        } else {
            payload.timeframe.trim()
        };

        let c_readout = CString::new(readout_display).unwrap_or_else(|_| CString::new("").unwrap());
        let c_tf = CString::new(tf_display).unwrap_or_else(|_| CString::new("H1").unwrap());

        let app_for_main = app.clone();
        let in_watchlist_flag = if payload.in_watchlist { 1 } else { 0 };
        let privacy_flag = if payload.privacy_mode { 1 } else { 0 };
        let _ = app.run_on_main_thread(move || {
            for (label, win) in app_for_main.webview_windows() {
                if label == "main" || label.starts_with("monitor-") || label.starts_with("window-") {
                    if let Ok(ptr) = win.ns_window() {
                        if !ptr.is_null() {
                            unsafe {
                                ht_touchbar_update(
                                    ptr,
                                    mode_code,
                                    c_readout.as_ptr(),
                                    c_tf.as_ptr(),
                                    in_watchlist_flag,
                                    privacy_flag,
                                    touchbar_action_trampoline,
                                );
                            }
                        }
                    }
                }
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, payload);
    }
}

pub fn sync_touchbar_lock_state(app: &AppHandle, authenticated: bool, locked: bool) {
    let payload = {
        let state = app.state::<TouchBarState>();
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.0.is_authenticated = authenticated;
        guard.0.locked = locked;
        if !authenticated || locked {
            guard.0.mode = "locked".to_string();
        } else if guard.0.mode == "locked" {
            guard.0.mode = if guard.0.symbol.trim().is_empty() {
                "general".to_string()
            } else {
                "asset".to_string()
            };
        }
        guard.1 = Instant::now();
        guard.0.clone()
    };

    let _ = app.emit("desktop:touchbar-updated", &payload);
    apply_touchbar_to_windows(app, &payload);
}

#[tauri::command]
pub fn update_touchbar(
    app: AppHandle,
    payload: TouchBarPayload,
    state: State<'_, TouchBarState>,
) -> Result<(), String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "TouchBar state lock poisoned".to_string())?;

    // Immediately apply structural/route/control changes; throttle high-frequency price-only ticks to 400ms.
    let state_changed = guard.0.mode != payload.mode
        || guard.0.locked != payload.locked
        || guard.0.is_authenticated != payload.is_authenticated
        || guard.0.symbol != payload.symbol
        || guard.0.timeframe != payload.timeframe
        || guard.0.in_watchlist != payload.in_watchlist
        || guard.0.privacy_mode != payload.privacy_mode
        || guard.0.wss_connected != payload.wss_connected;

    if !state_changed && guard.1.elapsed() < Duration::from_millis(400) {
        return Ok(());
    }

    guard.0 = payload.clone();
    guard.1 = Instant::now();
    drop(guard);

    let _ = app.emit("desktop:touchbar-updated", &payload);
    apply_touchbar_to_windows(&app, &payload);

    Ok(())
}

#[tauri::command]
pub fn trigger_touchbar_action(
    app: AppHandle,
    action: String,
    value: Option<String>,
) -> Result<(), String> {
    let _ = app.emit(
        "desktop:touchbar-action",
        serde_json::json!({ "action": action, "value": value }),
    );
    Ok(())
}
