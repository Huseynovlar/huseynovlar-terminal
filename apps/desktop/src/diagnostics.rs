use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;

const MAX_LOG_ENTRIES: usize = 200;
const CHANNEL_CAPACITY: usize = 256;
const MAX_LOG_FILE_BYTES: u64 = 512 * 1024;
const ERROR_LOG_NDJSON_FILE: &str = "huseynovlar-errors.ndjson";
const ERROR_LOG_ROTATED_FILE: &str = "huseynovlar-errors.ndjson.1";
const LEGACY_ERROR_LOG_JSON_FILE: &str = "huseynovlar-errors.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

enum WriterMsg {
    Append(ErrorLogEntry),
    Clear,
    Flush,
}

struct RingInner {
    hydrated: bool,
    entries: VecDeque<ErrorLogEntry>,
    log_dir: Option<PathBuf>,
    pending_sync: Vec<ErrorLogEntry>,
}

impl Default for RingInner {
    fn default() -> Self {
        Self {
            hydrated: false,
            entries: VecDeque::with_capacity(MAX_LOG_ENTRIES),
            log_dir: None,
            pending_sync: Vec::new(),
        }
    }
}

pub struct DiagnosticsState {
    inner: Arc<Mutex<RingInner>>,
    tx: Mutex<Option<mpsc::Sender<WriterMsg>>>,
}

impl Default for DiagnosticsState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(RingInner::default())),
            tx: Mutex::new(None),
        }
    }
}

impl DiagnosticsState {
    pub fn init(&self, app: &AppHandle) {
        let Ok(log_dir) = resolve_log_dir(app) else {
            return;
        };

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.log_dir = Some(log_dir.clone());
            if !guard.hydrated {
                let loaded = load_entries_from_disk(&log_dir);
                for entry in loaded.into_iter().take(MAX_LOG_ENTRIES) {
                    guard.entries.push_back(entry);
                }
                guard.hydrated = true;
            }
        }

        let mut tx_guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        if tx_guard.is_some() {
            return;
        }

        let (tx, mut rx) = mpsc::channel::<WriterMsg>(CHANNEL_CAPACITY);
        *tx_guard = Some(tx);
        drop(tx_guard);

        let writer_dir = log_dir;
        let inner_ref = Arc::clone(&self.inner);

        tauri::async_runtime::spawn(async move {
            let mut batch: Vec<ErrorLogEntry> = Vec::with_capacity(32);
            let mut flush_interval = tokio::time::interval(Duration::from_millis(750));
            flush_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

            loop {
                tokio::select! {
                    maybe_msg = rx.recv() => {
                        match maybe_msg {
                            Some(WriterMsg::Append(entry)) => {
                                batch.push(entry);
                                // Drain any immediately queued messages to coalesce disk writes.
                                while batch.len() < 32 {
                                    match rx.try_recv() {
                                        Ok(WriterMsg::Append(e)) => batch.push(e),
                                        Ok(WriterMsg::Clear) => {
                                            batch.clear();
                                            let _ = clear_disk_logs(&writer_dir);
                                            break;
                                        }
                                        Ok(WriterMsg::Flush) => break,
                                        Err(_) => break,
                                    }
                                }
                                if batch.len() >= 16 {
                                    let to_write = std::mem::take(&mut batch);
                                    let dir_clone = writer_dir.clone();
                                    let _ = tokio::task::spawn_blocking(move || {
                                        append_ndjson_batch(&dir_clone, &to_write)
                                    }).await;
                                    if let Ok(mut g) = inner_ref.lock() {
                                        g.pending_sync.clear();
                                    }
                                }
                            }
                            Some(WriterMsg::Clear) => {
                                batch.clear();
                                let dir_clone = writer_dir.clone();
                                let _ = tokio::task::spawn_blocking(move || clear_disk_logs(&dir_clone)).await;
                                if let Ok(mut g) = inner_ref.lock() {
                                    g.pending_sync.clear();
                                }
                            }
                            Some(WriterMsg::Flush) => {
                                if !batch.is_empty() {
                                    let to_write = std::mem::take(&mut batch);
                                    let dir_clone = writer_dir.clone();
                                    let _ = tokio::task::spawn_blocking(move || {
                                        append_ndjson_batch(&dir_clone, &to_write)
                                    }).await;
                                    if let Ok(mut g) = inner_ref.lock() {
                                        g.pending_sync.clear();
                                    }
                                }
                            }
                            None => {
                                if !batch.is_empty() {
                                    let _ = append_ndjson_batch(&writer_dir, &batch);
                                }
                                break;
                            }
                        }
                    }
                    _ = flush_interval.tick() => {
                        if !batch.is_empty() {
                            let to_write = std::mem::take(&mut batch);
                            let dir_clone = writer_dir.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                append_ndjson_batch(&dir_clone, &to_write)
                            }).await;
                            if let Ok(mut g) = inner_ref.lock() {
                                g.pending_sync.clear();
                            }
                        }
                    }
                }
            }
        });
    }

    pub fn push(&self, app: &AppHandle, mut entry: ErrorLogEntry) {
        sanitize_entry(&mut entry);

        // Lazily initialize writer if not yet started.
        if self.tx.lock().map(|g| g.is_none()).unwrap_or(true) {
            self.init(app);
        }

        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.entries.push_front(entry.clone());
            while guard.entries.len() > MAX_LOG_ENTRIES {
                guard.entries.pop_back();
            }
            if guard.pending_sync.len() < MAX_LOG_ENTRIES {
                guard.pending_sync.push(entry.clone());
            }
        }

        if let Ok(tx_guard) = self.tx.lock() {
            if let Some(tx) = tx_guard.as_ref() {
                // Non-blocking try_send: drop oldest write pressure rather than stalling IPC.
                let _ = tx.try_send(WriterMsg::Append(entry));
            }
        }
    }

    pub fn snapshot(&self, app: &AppHandle) -> Vec<ErrorLogEntry> {
        let needs_hydrate = self.inner.lock().map(|g| !g.hydrated).unwrap_or(false);
        if needs_hydrate {
            self.init(app);
        }
        self.inner
            .lock()
            .map(|g| g.entries.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clear(&self, app: &AppHandle) {
        if self.tx.lock().map(|g| g.is_none()).unwrap_or(true) {
            self.init(app);
        }
        if let Ok(mut guard) = self.inner.lock() {
            guard.entries.clear();
            guard.pending_sync.clear();
        }
        if let Ok(tx_guard) = self.tx.lock() {
            if let Some(tx) = tx_guard.as_ref() {
                let _ = tx.try_send(WriterMsg::Clear);
            }
        }
    }

    /// Synchronous flush called on graceful application exit so buffered entries are never lost.
    pub fn flush_on_shutdown(&self) {
        if let Ok(tx_guard) = self.tx.lock() {
            if let Some(tx) = tx_guard.as_ref() {
                let _ = tx.try_send(WriterMsg::Flush);
            }
        }
        let (dir_opt, pending) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            (
                guard.log_dir.clone(),
                std::mem::take(&mut guard.pending_sync),
            )
        };
        if let Some(dir) = dir_opt {
            if !pending.is_empty() {
                let _ = append_ndjson_batch(&dir, &pending);
            }
        }
    }
}

fn resolve_log_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| format!("Failed to resolve app_log_dir: {e}"))?;
    fs::create_dir_all(&log_dir).map_err(|e| format!("Failed to create app_log_dir: {e}"))?;
    Ok(log_dir)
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

fn sanitize_entry(entry: &mut ErrorLogEntry) {
    entry.message = sanitize_sensitive(&entry.message);
    if let Some(s) = entry.stack.as_deref() {
        entry.stack = Some(sanitize_sensitive(s));
    }
    if let Some(c) = entry.context.as_deref() {
        entry.context = Some(sanitize_sensitive(c));
    }
}

fn append_ndjson_batch(log_dir: &Path, entries: &[ErrorLogEntry]) -> Result<(), String> {
    if entries.is_empty() {
        return Ok(());
    }
    fs::create_dir_all(log_dir).map_err(|e| format!("Failed to create log dir: {e}"))?;
    let active_path = log_dir.join(ERROR_LOG_NDJSON_FILE);
    let rotated_path = log_dir.join(ERROR_LOG_ROTATED_FILE);

    if let Ok(meta) = fs::metadata(&active_path) {
        if meta.len() >= MAX_LOG_FILE_BYTES {
            let _ = fs::remove_file(&rotated_path);
            let _ = fs::rename(&active_path, &rotated_path);
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&active_path)
        .map_err(|e| format!("Failed to open NDJSON error log: {e}"))?;

    for entry in entries {
        if let Ok(line) = serde_json::to_string(entry) {
            let _ = writeln!(file, "{line}");
        }
    }
    let _ = file.flush();
    Ok(())
}

fn clear_disk_logs(log_dir: &Path) -> Result<(), String> {
    for name in [
        ERROR_LOG_NDJSON_FILE,
        ERROR_LOG_ROTATED_FILE,
        LEGACY_ERROR_LOG_JSON_FILE,
    ] {
        let p = log_dir.join(name);
        if p.exists() {
            let _ = fs::remove_file(p);
        }
    }
    Ok(())
}

fn load_entries_from_disk(log_dir: &Path) -> Vec<ErrorLogEntry> {
    let ndjson_path = log_dir.join(ERROR_LOG_NDJSON_FILE);
    if ndjson_path.exists() {
        if let Ok(raw) = fs::read_to_string(&ndjson_path) {
            let mut parsed: Vec<ErrorLogEntry> = raw
                .lines()
                .filter(|line| !line.trim().is_empty())
                .filter_map(|line| serde_json::from_str::<ErrorLogEntry>(line).ok())
                .collect();
            parsed.reverse(); // newest first
            parsed.truncate(MAX_LOG_ENTRIES);
            return parsed;
        }
    }

    // Backwards-compatible fallback for legacy JSON array log file
    let legacy_path = log_dir.join(LEGACY_ERROR_LOG_JSON_FILE);
    if legacy_path.exists() {
        if let Ok(raw) = fs::read_to_string(&legacy_path) {
            let mut parsed: Vec<ErrorLogEntry> = serde_json::from_str(&raw).unwrap_or_default();
            parsed.truncate(MAX_LOG_ENTRIES);
            return parsed;
        }
    }

    Vec::new()
}

#[tauri::command]
pub fn append_error_log(
    app: AppHandle,
    entry: ErrorLogEntry,
    state: State<'_, DiagnosticsState>,
) -> Result<(), String> {
    state.push(&app, entry);
    Ok(())
}

#[tauri::command]
pub fn read_error_log(
    app: AppHandle,
    state: State<'_, DiagnosticsState>,
) -> Result<Vec<ErrorLogEntry>, String> {
    Ok(state.snapshot(&app))
}

#[tauri::command]
pub fn clear_error_log(app: AppHandle, state: State<'_, DiagnosticsState>) -> Result<(), String> {
    state.clear(&app);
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
    let target_clone = target.clone();
    tokio::task::spawn_blocking(move || fs::write(&target_clone, &bytes))
        .await
        .map_err(|e| format!("Export write task failed: {e}"))?
        .map_err(|e| format!("Failed to write file: {e}"))?;
    Ok(SaveExportResult {
        path: Some(target.to_string_lossy().to_string()),
        cancelled: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry(id: &str, msg: &str) -> ErrorLogEntry {
        ErrorLogEntry {
            id: id.to_string(),
            timestamp_utc: "2026-12-05T00:00:00Z".to_string(),
            category: "UI Crash".to_string(),
            message: msg.to_string(),
            route: Some("/dashboard".to_string()),
            stack: None,
            context: None,
        }
    }

    #[test]
    fn sanitizes_sensitive_tokens() {
        let mut entry = sample_entry("1", "auth failed for htk_secret12345 and htd_abc999");
        sanitize_entry(&mut entry);
        assert!(!entry.message.contains("htk_secret12345"));
        assert!(!entry.message.contains("htd_abc999"));
        assert!(entry.message.contains("[REDACTED_TOKEN]"));
    }

    #[test]
    fn appends_and_reloads_ndjson_in_reverse_chronological_order() {
        let dir = std::env::temp_dir().join(format!(
            "ht-diag-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let batch = vec![sample_entry("1", "first"), sample_entry("2", "second")];
        append_ndjson_batch(&dir, &batch).unwrap();

        let loaded = load_entries_from_disk(&dir);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].id, "2");
        assert_eq!(loaded[1].id, "1");

        clear_disk_logs(&dir).unwrap();
        assert!(load_entries_from_disk(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
