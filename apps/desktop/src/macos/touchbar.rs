use serde::{Deserialize, Serialize};
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};
#[cfg(target_os = "macos")]
use tauri::Manager;

#[cfg(target_os = "macos")]
static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" {
    fn ht_touchbar_update(
        ns_window_ptr: *mut std::ffi::c_void,
        is_authenticated: i32,
        equity_utf8: *const std::os::raw::c_char,
        wss_utf8: *const std::os::raw::c_char,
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
        } else {
            let _ = app.emit(
                "desktop:touchbar-action",
                serde_json::json!({ "action": action_str, "value": serde_json::Value::Null }),
            );
            if action_str == "command_bar" {
                let _ = app.emit(
                    "desktop:menu-action",
                    serde_json::json!({ "action": "command_bar" }),
                );
            }
        }
    }
}

/// Live state rendered on the MacBook Pro Apple Touch Bar:
/// - Unauthenticated / Locked: shows only `Huseynovlar Terminal — Требуется вход`
/// - Authenticated: live Equity/Day P&L, WSS status, and quick buttons:
///   `Дашборд`, `Рынок`, `BMAP`, `Консоль`, `Поиск (⌘K)`
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TouchBarPayload {
    pub symbol: String,
    pub price: String,
    pub change_pct: f64,
    pub timeframe: String,
    pub muted: bool,
    pub locked: bool,
    pub is_authenticated: bool,
    pub equity_text: Option<String>,
    pub wss_connected: Option<bool>,
}

impl Default for TouchBarPayload {
    fn default() -> Self {
        Self {
            symbol: "XAUUSD".to_string(),
            price: "—".to_string(),
            change_pct: 0.0,
            timeframe: "H1".to_string(),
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
        let equity_display = payload
            .equity_text
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                if payload.price != "—" && !payload.price.is_empty() {
                    let sign = if payload.change_pct >= 0.0 { "+" } else { "" };
                    format!("{} {} {}{:.2}%", payload.symbol, payload.price, sign, payload.change_pct)
                } else {
                    "Huseynovlar Terminal".to_string()
                }
            });
        let wss_display = if payload.wss_connected.unwrap_or(true) {
            "WSS ON"
        } else {
            "WSS OFF"
        };

        let c_equity = CString::new(equity_display).unwrap_or_else(|_| CString::new("").unwrap());
        let c_wss = CString::new(wss_display).unwrap_or_else(|_| CString::new("WSS").unwrap());

        for (label, win) in app.webview_windows() {
            if label == "main" || label.starts_with("monitor-") || label.starts_with("window-") {
                if let Ok(ptr) = win.ns_window() {
                    if !ptr.is_null() {
                        unsafe {
                            ht_touchbar_update(
                                ptr,
                                if authed { 1 } else { 0 },
                                c_equity.as_ptr(),
                                c_wss.as_ptr(),
                                touchbar_action_trampoline,
                            );
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, payload);
    }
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

    // Throttle equity/price updates to at most once per second unless auth/lock/WSS changed.
    let state_changed = guard.0.locked != payload.locked
        || guard.0.is_authenticated != payload.is_authenticated
        || guard.0.wss_connected != payload.wss_connected;

    if !state_changed && guard.1.elapsed() < Duration::from_secs(1) {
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
