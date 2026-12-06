use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ed25519_dalek::{Signer, SigningKey};
use hmac::{Hmac, Mac};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};

const KEYRING_SERVICE: &str = "com.huseynovlar.terminal";
const DEVICE_KEY_ACCOUNT: &str = "biometric_ed25519_privkey_v1";
const DEVICE_ID_ACCOUNT: &str = "biometric_device_id_v1";
const APP_SIGNING_SALT: &str = "huseynovlar-terminal-tauri-v2-desktop-client";

type HmacSha256 = Hmac<Sha256>;

#[cfg(target_os = "macos")]
extern "C" {
    fn ht_biometric_is_available() -> i32;
    fn ht_biometric_evaluate(
        reason_utf8: *const std::os::raw::c_char,
        err_buf: *mut std::os::raw::c_char,
        err_buf_len: usize,
    ) -> i32;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BiometricStatus {
    pub available: bool,
    pub enrolled: bool,
    pub device_id: Option<String>,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BiometricDeviceRegistration {
    pub device_id: String,
    pub public_key_b64: String,
    pub platform: String,
    pub device_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopSignatureHeaders {
    pub x_client_platform: String,
    pub x_app_version: String,
    pub x_app_timestamp: String,
    pub x_app_signature: String,
}

fn load_existing_signing_key() -> Result<Option<(String, SigningKey)>, String> {
    let key_entry = keyring::Entry::new(KEYRING_SERVICE, DEVICE_KEY_ACCOUNT)
        .map_err(|e| format!("Keychain unavailable: {e}"))?;
    let id_entry = keyring::Entry::new(KEYRING_SERVICE, DEVICE_ID_ACCOUNT)
        .map_err(|e| format!("Keychain unavailable: {e}"))?;

    if let (Ok(encoded_key), Ok(device_id)) = (key_entry.get_password(), id_entry.get_password()) {
        if let Ok(raw) = B64.decode(encoded_key.trim()) {
            if raw.len() == 32 {
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&raw);
                return Ok(Some((device_id, SigningKey::from_bytes(&arr))));
            }
        }
    }
    Ok(None)
}

fn load_or_create_signing_key() -> Result<(String, SigningKey), String> {
    if let Some(existing) = load_existing_signing_key()? {
        return Ok(existing);
    }

    let key_entry = keyring::Entry::new(KEYRING_SERVICE, DEVICE_KEY_ACCOUNT)
        .map_err(|e| format!("Keychain unavailable: {e}"))?;
    let id_entry = keyring::Entry::new(KEYRING_SERVICE, DEVICE_ID_ACCOUNT)
        .map_err(|e| format!("Keychain unavailable: {e}"))?;

    let mut csprng = OsRng;
    let signing_key = SigningKey::generate(&mut csprng);
    let encoded = B64.encode(signing_key.to_bytes());
    let now_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let device_id = format!("ht-dev-{:x}", now_nanos);

    key_entry
        .set_password(&encoded)
        .map_err(|e| format!("Failed to store Ed25519 key in Keychain: {e}"))?;
    id_entry
        .set_password(&device_id)
        .map_err(|e| format!("Failed to store device_id in Keychain: {e}"))?;

    Ok((device_id, signing_key))
}

fn is_os_biometrics_available() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { ht_biometric_is_available() == 1 }
    }

    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Prompt native OS-level biometric confirmation (macOS `LAContext.evaluatePolicy`).
/// Never silently succeeds on cancellation or hardware unavailability.
fn verify_os_biometrics(reason: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{CStr, CString};
        let c_reason = CString::new(reason)
            .unwrap_or_else(|_| CString::new("Подтвердите личность с помощью Touch ID").unwrap());
        let mut err_buf = [0u8; 512];
        let ok = unsafe {
            ht_biometric_evaluate(
                c_reason.as_ptr(),
                err_buf.as_mut_ptr() as *mut std::os::raw::c_char,
                err_buf.len(),
            )
        };
        if ok == 1 {
            return Ok(());
        }
        let err_msg = unsafe {
            CStr::from_ptr(err_buf.as_ptr() as *const std::os::raw::c_char)
                .to_string_lossy()
                .trim()
                .to_string()
        };
        return Err(if err_msg.is_empty() {
            "Touch ID отменён пользователем".to_string()
        } else {
            err_msg
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = reason;
        Err("Нативная биометрия поддерживается только на macOS с Touch ID".to_string())
    }
}

#[tauri::command]
pub async fn biometric_has_key() -> bool {
    tokio::task::spawn_blocking(|| load_existing_signing_key().ok().flatten().is_some())
        .await
        .unwrap_or(false)
}

#[tauri::command]
pub async fn biometric_status() -> BiometricStatus {
    tokio::task::spawn_blocking(|| {
        let available = is_os_biometrics_available();
        let existing = load_existing_signing_key().ok().flatten();
        let device_id = existing.as_ref().map(|(id, _)| id.clone());
        let enrolled = available && existing.is_some();
        BiometricStatus {
            available,
            enrolled,
            device_id,
            platform: std::env::consts::OS.to_string(),
        }
    })
    .await
    .unwrap_or_else(|_| BiometricStatus {
        available: false,
        enrolled: false,
        device_id: None,
        platform: std::env::consts::OS.to_string(),
    })
}

#[tauri::command]
pub async fn biometric_register_device(
    device_name: Option<String>,
) -> Result<BiometricDeviceRegistration, String> {
    tokio::task::spawn_blocking(move || {
        // Strictly require native Touch ID fingerprint scan FIRST before creating/storing any key.
        verify_os_biometrics("Приложите палец для подключения Huseynovlar Terminal")?;
        let (device_id, signing_key) = load_or_create_signing_key()?;
        let pub_b64 = B64.encode(signing_key.verifying_key().to_bytes());
        let platform = std::env::consts::OS.to_string();
        let name = device_name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Huseynovlar Desktop ({})", platform));

        Ok(BiometricDeviceRegistration {
            device_id,
            public_key_b64: pub_b64,
            platform,
            device_name: name,
        })
    })
    .await
    .map_err(|e| format!("Biometric task failed: {e}"))?
}

#[tauri::command]
pub async fn biometric_sign_challenge(
    challenge: String,
    reason: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (_device_id, signing_key) = load_existing_signing_key()?
            .ok_or_else(|| "Touch ID не подключён на этом устройстве".to_string())?;
        let prompt = reason
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Подтвердите вход в Huseynovlar Terminal с помощью Touch ID".to_string());
        verify_os_biometrics(&prompt)?;
        let signature = signing_key.sign(challenge.as_bytes());
        Ok(B64.encode(signature.to_bytes()))
    })
    .await
    .map_err(|e| format!("Biometric task failed: {e}"))?
}

#[tauri::command]
pub async fn biometric_authenticate(
    challenge: Option<String>,
    reason: Option<String>,
) -> Result<String, String> {
    let ch = challenge.unwrap_or_else(|| "ht-local-verify".to_string());
    biometric_sign_challenge(ch, reason).await
}

#[tauri::command]
pub async fn biometric_get_device_id() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let id_entry = keyring::Entry::new(KEYRING_SERVICE, DEVICE_ID_ACCOUNT)
            .map_err(|e| format!("Keychain unavailable: {e}"))?;
        match id_entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn biometric_delete_key() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, DEVICE_KEY_ACCOUNT) {
            let _ = entry.delete_credential();
        }
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, DEVICE_ID_ACCOUNT) {
            let _ = entry.delete_credential();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Keychain task failed: {e}"))?
}

#[tauri::command]
pub async fn biometric_reset() -> Result<(), String> {
    biometric_delete_key().await
}

/// Generates signed desktop headers (`X-Client-Platform`, `X-App-Version`, `X-App-Timestamp`, `X-App-Signature`)
/// verified by backend when `REQUIRE_DESKTOP_APP_SIGNATURE=true`.
#[tauri::command]
pub fn get_desktop_signature_headers(path: Option<String>) -> DesktopSignatureHeaders {
    let version = env!("CARGO_PKG_VERSION").to_string();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_else(|_| "0".to_string());
    let secret = std::env::var("HUSEYNOVLAR_DESKTOP_SIGNATURE_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| APP_SIGNING_SALT.to_string());

    let target_path = path.unwrap_or_else(|| "/api/v1".to_string());
    let payload = format!("tauri-desktop:{version}:{ts}:{target_path}");
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes())
        .expect("HMAC can take key of any size");
    mac.update(payload.as_bytes());
    let sig = hex::encode(mac.finalize().into_bytes());

    DesktopSignatureHeaders {
        x_client_platform: "tauri-desktop".to_string(),
        x_app_version: version,
        x_app_timestamp: ts,
        x_app_signature: sig,
    }
}
