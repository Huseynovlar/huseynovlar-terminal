use serde::Serialize;
use std::fs;
use std::time::{Duration, Instant};

const DEFAULT_HEALTH_URL: &str = "https://terminal.huseynovlar.org/healthz";

#[derive(Debug, Clone, Serialize)]
pub struct VpnStatusResponse {
    pub connected: bool,
    pub latency_ms: Option<u64>,
    pub endpoint: String,
    pub message: String,
}

fn build_http_client() -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .connect_timeout(Duration::from_secs(3))
        .user_agent(format!(
            "HuseynovlarTerminalDesktop/{}",
            env!("CARGO_PKG_VERSION")
        ));

    // Optional mTLS client certificate support (Section 2.2)
    if let Ok(cert_path) = std::env::var("HUSEYNOVLAR_MTLS_CERT_PATH") {
        let trimmed = cert_path.trim();
        if !trimmed.is_empty() {
            if let Ok(pem_bytes) = fs::read(trimmed) {
                if let Ok(identity) = reqwest::Identity::from_pem(&pem_bytes) {
                    builder = builder.identity(identity);
                }
            }
        }
    }

    builder
        .build()
        .map_err(|error| format!("Не удалось создать HTTP-клиент: {error}"))
}

/// Checks only whether the terminal server responds successfully to GET /healthz.
/// Network-interface state and local VPN clients are deliberately not inspected.
#[tauri::command]
pub async fn check_vpn_status(endpoint: Option<String>) -> VpnStatusResponse {
    let target = endpoint
        .filter(|value| !value.trim().is_empty())
        .or_else(|| std::env::var("HUSEYNOVLAR_VPN_HEALTH_URL").ok())
        .unwrap_or_else(|| DEFAULT_HEALTH_URL.to_string());

    let client = match build_http_client() {
        Ok(client) => client,
        Err(message) => {
            return VpnStatusResponse {
                connected: false,
                latency_ms: None,
                endpoint: target,
                message,
            };
        }
    };

    let started = Instant::now();
    match client
        .get(&target)
        .header("X-Client-Platform", "tauri-desktop")
        .header("X-App-Version", env!("CARGO_PKG_VERSION"))
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => VpnStatusResponse {
            connected: true,
            latency_ms: Some(started.elapsed().as_millis() as u64),
            endpoint: target,
            message: "Сервер доступен — /healthz вернул успешный ответ".to_string(),
        },
        Ok(response) => VpnStatusResponse {
            connected: false,
            latency_ms: Some(started.elapsed().as_millis() as u64),
            endpoint: target,
            message: format!(
                "Сервер ответил HTTP {} на /healthz",
                response.status().as_u16()
            ),
        },
        Err(error) => VpnStatusResponse {
            connected: false,
            latency_ms: None,
            endpoint: target,
            message: format!("Сервер недоступен: {error}"),
        },
    }
}
