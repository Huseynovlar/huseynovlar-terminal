use std::sync::atomic::{AtomicBool, Ordering};
use tauri::State;

pub struct HapticsState {
    enabled: AtomicBool,
}

impl Default for HapticsState {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(true),
        }
    }
}

impl HapticsState {
    pub fn set_enabled(&self, val: bool) {
        self.enabled.store(val, Ordering::Relaxed);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }
}

#[tauri::command]
pub fn set_haptics_enabled(enabled: bool, state: State<'_, HapticsState>) -> bool {
    state.set_enabled(enabled);
    enabled
}

#[tauri::command]
pub fn get_haptics_enabled(state: State<'_, HapticsState>) -> bool {
    state.is_enabled()
}

/// Triggers native macOS Force Touch trackpad haptic feedback (`alignment` | `level_change` | `generic`).
/// Safe no-op on Windows, Linux, and Macs without Force Touch.
#[tauri::command]
pub fn trigger_haptic(pattern: String, state: State<'_, HapticsState>) -> Result<(), String> {
    if !state.is_enabled() {
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{
            NSHapticFeedbackManager, NSHapticFeedbackPattern, NSHapticFeedbackPerformanceTime,
            NSHapticFeedbackPerformer,
        };

        let haptic_pattern = match pattern.as_str() {
            "alignment" => NSHapticFeedbackPattern::Alignment,
            "level_change" => NSHapticFeedbackPattern::LevelChange,
            _ => NSHapticFeedbackPattern::Generic,
        };

        let performer = NSHapticFeedbackManager::defaultPerformer();
        performer.performFeedbackPattern_performanceTime(
            haptic_pattern,
            NSHapticFeedbackPerformanceTime::Now,
        );
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = pattern;
    }

    Ok(())
}
