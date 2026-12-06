const SERVICE_NAME: &str = "com.huseynovlar.terminal";
pub const SESSION_REFRESH_KEY: &str = "desktop_session_refresh_token";

pub fn save_persisted_refresh_token(token: &str) -> Result<(), String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Empty refresh token".to_string());
    }
    let entry =
        keyring::Entry::new(SERVICE_NAME, SESSION_REFRESH_KEY).map_err(|e| e.to_string())?;
    entry.set_password(trimmed).map_err(|e| e.to_string())
}

pub fn load_persisted_refresh_token() -> Result<Option<String>, String> {
    let entry =
        keyring::Entry::new(SERVICE_NAME, SESSION_REFRESH_KEY).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(v) if !v.trim().is_empty() => Ok(Some(v)),
        Ok(_) | Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

pub fn clear_persisted_refresh_token() -> Result<(), String> {
    let entry =
        keyring::Entry::new(SERVICE_NAME, SESSION_REFRESH_KEY).map_err(|e| e.to_string())?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn desktop_save_refresh_token(token: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || save_persisted_refresh_token(&token))
        .await
        .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn desktop_get_refresh_token() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(load_persisted_refresh_token)
        .await
        .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn desktop_clear_refresh_token() -> Result<(), String> {
    tokio::task::spawn_blocking(clear_persisted_refresh_token)
        .await
        .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn secure_store_set(key: String, value: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(SERVICE_NAME, &key).map_err(|e| e.to_string())?;
        entry.set_password(&value).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn secure_store_get(key: String) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(SERVICE_NAME, &key).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn secure_store_delete(key: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let entry = keyring::Entry::new(SERVICE_NAME, &key).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| format!("Keychain task failed: {e}"))?
}
