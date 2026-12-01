use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// Represents the live state rendered on the MacBook Pro Apple Touch Bar:
/// - Active ticker quote (throttled to 250ms): e.g. `XAUUSD 2642.50 +0.84%`
/// - Segmented timeframe control: `M1 | M5 | M15 | H1 | H4 | D1`
/// - Quick action buttons: `Алерт`, `CALC`, `Зоны`, `Snap`, `Mute`, `Lock`
/// - Lock Screen mode: clears controls and displays only `Touch ID / Разблокировать`
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TouchBarPayload {
    pub symbol: String,
    pub price: String,
    pub change_pct: f64,
    pub timeframe: String,
    pub muted: bool,
    pub locked: bool,
}

impl Default for TouchBarPayload {
    fn default() -> Self {
        Self {
            symbol: "XAUUSD".to_string(),
            price: "—".to_string(),
            change_pct: 0.0,
            timeframe: "H1".to_string(),
            muted: false,
            locked: false,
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
                Instant::now() - Duration::from_secs(1),
            )),
        }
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

    // Throttle high-frequency quote updates to 250ms unless lock/TF/mute state changed.
    let state_changed = guard.0.locked != payload.locked
        || guard.0.timeframe != payload.timeframe
        || guard.0.muted != payload.muted
        || guard.0.symbol != payload.symbol;

    if !state_changed && guard.1.elapsed() < Duration::from_millis(250) {
        return Ok(());
    }

    guard.0 = payload.clone();
    guard.1 = Instant::now();

    // Emit normalized Touch Bar state for diagnostics / macOS native bridge
    let _ = app.emit("desktop:touchbar-updated", &payload);

    #[cfg(target_os = "macos")]
    {
        // Safe no-op on Macs without Touch Bar; macOS main-window NSTouchBar reads latest state.
        let _ = &payload;
    }

    Ok(())
}

#[tauri::command]
pub fn trigger_touchbar_action(app: AppHandle, action: String, value: Option<String>) -> Result<(), String> {
    let _ = app.emit(
        "desktop:touchbar-action",
        serde_json::json!({ "action": action, "value": value }),
    );
    Ok(())
}
