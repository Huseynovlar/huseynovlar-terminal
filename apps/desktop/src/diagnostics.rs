use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

const MAX_LOG_ENTRIES: usize = 200;
const ERROR_LOG_FILE: &str = "huseynovlar-errors.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorLogEntry {
    pub id: String,
    pub timestamp_utc: String,
    pub category: String,
    pub message: String,
    pub route: Option<String>,
    pub stack: Option<String>,
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveExportResult {
    pub path: Option<String>,
    pub cancelled: bool,
}

fn error_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("Failed to resolve app_log_dir: {e}"))?;
    fs::create_dir_all(&log_dir).map_err(|e| format!("Failed to create app_log_dir: {e}"))?;
    Ok(log_dir.join(ERROR_LOG_FILE))
}

fn sanitize_sensitive(input: &str) -> String {
    let mut out = input.to_string();
    for prefix in ["htk_", "htd_", "htro_"] {
        while let Some(idx) = out.find(prefix) {
            let end = out[idx..]
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '&' || c == ',')
                .map(|rel| idx + rel)
                .unwrap_or(out.len());
            out.replace_range(idx..end, "[REDACTED_TOKEN]");
        }
    }
    out
}

#[tauri::command]
pub fn append_error_log(app: AppHandle, mut entry: ErrorLogEntry) -> Result<(), String> {
    entry.message = sanitize_sensitive(&entry.message);
    if let Some(s) = entry.stack.as_deref() {
        entry.stack = Some(sanitize_sensitive(s));
    }
    if let Some(c) = entry.context.as_deref() {
        entry.context = Some(sanitize_sensitive(c));
    }

    let path = error_log_path(&app)?;
    let mut entries: Vec<ErrorLogEntry> = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();

    entries.insert(0, entry);
    if entries.len() > MAX_LOG_ENTRIES {
        entries.truncate(MAX_LOG_ENTRIES);
    }

    let serialized = serde_json::to_string_pretty(&entries)
        .map_err(|e| format!("Failed to serialize error log: {e}"))?;
    fs::write(&path, serialized).map_err(|e| format!("Failed to write error log: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn read_error_log(app: AppHandle) -> Result<Vec<ErrorLogEntry>, String> {
    let path = error_log_path(&app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(&path).map_err(|e| format!("Failed to read error log: {e}"))?;
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

#[tauri::command]
pub fn clear_error_log(app: AppHandle) -> Result<(), String> {
    let path = error_log_path(&app)?;
    if path.exists() {
        fs::write(&path, "[]").map_err(|e| format!("Failed to clear error log: {e}"))?;
    }
    Ok(())
}

/// Saves an exported file (PDF, CSV, Excel, UTF-16LE `.set`, JSON/TXT logs)
/// into the user's Downloads directory or chosen path via native save dialog.
/// Returns `{ path: None, cancelled: true }` when cancelled instead of an error.
#[tauri::command]
pub async fn save_exported_file(
    app: AppHandle,
    filename: String,
    bytes: Vec<u8>,
) -> Result<SaveExportResult, String> {
    use tauri_plugin_dialog::DialogExt;

    let safe_name = PathBuf::from(&filename)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("export.bin")
        .to_string();

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(&safe_name)
        .save_file(move |file_path| {
            let _ = tx.send(file_path);
        });

    let chosen = match rx.await {
        Ok(c) => c,
        Err(_) => {
            return Ok(SaveExportResult {
                path: None,
                cancelled: true,
            });
        }
    };

    let Some(file_path) = chosen else {
        return Ok(SaveExportResult {
            path: None,
            cancelled: true,
        });
    };

    let target = file_path
        .into_path()
        .map_err(|e| format!("Unsupported save path: {e}"))?;
    fs::write(&target, &bytes).map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(SaveExportResult {
        path: Some(target.to_string_lossy().to_string()),
        cancelled: false,
    })
}
