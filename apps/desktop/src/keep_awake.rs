use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Mutex;
#[cfg(not(target_os = "macos"))]
use std::sync::{mpsc, Mutex};
use tauri::{AppHandle, Emitter, State};

use crate::menu::TrayMenuHandles;

#[cfg(target_os = "macos")]
extern "C" {
    fn ht_keep_awake_acquire(display_id_out: *mut u32, idle_id_out: *mut u32) -> i32;
    fn ht_keep_awake_release(display_id: u32, idle_id: u32);
}

/// Non-blocking Keep Awake manager:
/// - macOS: uses IOKit `IOPMAssertionCreateWithName` / `IOPMAssertionRelease` directly
///   (< 0.5ms, zero subprocesses, never freezes the UI or IPC thread).
/// - Windows / Linux: dispatches `keepawake::KeepAwake` acquisition/release onto a
///   dedicated background thread so the UI / IPC thread always returns immediately.
pub struct KeepAwakeState {
    enabled: AtomicBool,
    #[cfg(target_os = "macos")]
    assertions: Mutex<Option<(u32, u32)>>,
    #[cfg(not(target_os = "macos"))]
    worker_tx: Mutex<Option<mpsc::Sender<bool>>>,
}

impl Default for KeepAwakeState {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            #[cfg(target_os = "macos")]
            assertions: Mutex::new(None),
            #[cfg(not(target_os = "macos"))]
            worker_tx: Mutex::new(None),
        }
    }
}

impl KeepAwakeState {
    #[cfg(not(target_os = "macos"))]
    fn send_worker(&self, target: bool) {
        let mut guard = match self.worker_tx.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(tx) = guard.as_ref() {
            if tx.send(target).is_ok() {
                return;
            }
        }
        let (tx, rx) = mpsc::channel::<bool>();
        let _ = std::thread::Builder::new()
            .name("ht-keep-awake".into())
            .spawn(move || {
                let mut active: Option<keepawake::KeepAwake> = None;
                while let Ok(want) = rx.recv() {
                    if want {
                        if active.is_none() {
                            active = keepawake::Builder::default()
                                .display(true)
                                .idle(true)
                                .sleep(true)
                                .reason("Huseynovlar Terminal active trading session")
                                .app_name("Huseynovlar Terminal")
                                .create()
                                .ok();
                        }
                    } else {
                        active = None;
                    }
                }
                drop(active);
            });
        let _ = tx.send(target);
        *guard = Some(tx);
    }

    pub fn set(&self, enabled: bool) -> Result<bool, String> {
        let prev = self.enabled.load(Ordering::Acquire);
        if prev == enabled {
            return Ok(enabled);
        }

        #[cfg(target_os = "macos")]
        {
            let mut slot = self
                .assertions
                .lock()
                .map_err(|_| "KeepAwake mutex poisoned".to_string())?;
            if enabled {
                if slot.is_none() {
                    let mut display_id: u32 = 0;
                    let mut idle_id: u32 = 0;
                    let ok = unsafe { ht_keep_awake_acquire(&mut display_id, &mut idle_id) };
                    if ok == 1 && (display_id != 0 || idle_id != 0) {
                        *slot = Some((display_id, idle_id));
                        self.enabled.store(true, Ordering::Release);
                        return Ok(true);
                    }
                    return Err("Failed to acquire macOS IOKit Keep-Awake assertion".to_string());
                }
                self.enabled.store(true, Ordering::Release);
                Ok(true)
            } else {
                if let Some((display_id, idle_id)) = slot.take() {
                    unsafe {
                        ht_keep_awake_release(display_id, idle_id);
                    }
                }
                self.enabled.store(false, Ordering::Release);
                Ok(false)
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            self.enabled.store(enabled, Ordering::Release);
            self.send_worker(enabled);
            Ok(enabled)
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// Guaranteed non-blocking cleanup on RunEvent::Exit so the OS display can sleep normally.
    pub fn release_all(&self) {
        self.enabled.store(false, Ordering::Release);
        #[cfg(target_os = "macos")]
        {
            if let Ok(mut slot) = self.assertions.lock() {
                if let Some((display_id, idle_id)) = slot.take() {
                    unsafe {
                        ht_keep_awake_release(display_id, idle_id);
                    }
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            if let Ok(mut guard) = self.worker_tx.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(false);
                }
            }
        }
    }
}

#[tauri::command]
pub fn set_keep_awake(
    app: AppHandle,
    enabled: bool,
    state: State<'_, KeepAwakeState>,
    handles: State<'_, TrayMenuHandles>,
) -> Result<bool, String> {
    let actual = state.set(enabled)?;
    let mut synced = handles.current();
    if synced.keep_awake != actual {
        synced.keep_awake = actual;
        handles.apply_checkmarks(&synced);
        let _ = app.emit("tray:state-sync", &synced);
    }
    Ok(actual)
}

#[tauri::command]
pub fn get_keep_awake(state: State<'_, KeepAwakeState>) -> bool {
    state.is_enabled()
}
