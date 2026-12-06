use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::time::{Duration, Instant};
use tauri::State;
use tokio::sync::{broadcast, Mutex};

const DEFAULT_HEALTH_URL: &str = "https://terminal.huseynovlar.org/healthz";

#[derive(Debug, Clone, Serialize)]
pub struct VpnStatusResponse {
    pub connected: bool,
    pub latency_ms: Option<u64>,
    pub endpoint: String,
    pub message: String,
}

pub struct VpnCheckState {
    client: Result<reqwest::Client, String>,
    in_flight: Mutex<HashMap<String, broadcast::Sender<VpnStatusResponse>>>,
}

impl Default for VpnCheckState {
    fn default() -> Self {
        Self::new()
    }
}

impl VpnCheckState {
    pub fn new() -> Self {
        Self {
            client: build_http_client(),
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    pub async fn probe(&self, target: String) -> VpnStatusResponse {
        // Single-flight: if a health check for the exact same endpoint is already running, await its result.
        let existing_rx = {
            let mut map = self.in_flight.lock().await;
            if let Some(tx) = map.get(&target) {
                Some(tx.subscribe())
            } else {
                let (tx, _rx) = broadcast::channel(1);
                map.insert(target.clone(), tx);
                None
            }
        };

        if let Some(mut rx) = existing_rx {
            if let Ok(result) = rx.recv().await {
                return result;
            }
        }

        let result = self.execute_probe(&target).await;

        let tx_opt = {
            let mut map = self.in_flight.lock().await;
            map.remove(&target)
        };
        if let Some(tx) = tx_opt {
            let _ = tx.send(result.clone());
        }

        result
    }

    async fn execute_probe(&self, target: &str) -> VpnStatusResponse {
        let client = match &self.client {
            Ok(client) => client,
            Err(message) => {
                return VpnStatusResponse {
                    connected: false,
                    latency_ms: None,
                    endpoint: target.to_string(),
                    message: message.clone(),
                };
            }
        };

        let started = Instant::now();
        match client
            .get(target)
            .header("X-Client-Platform", "tauri-desktop")
            .header("X-App-Version", env!("CARGO_PKG_VERSION"))
            .send()
            .await
        {
            Ok(response) if response.status().is_success() => VpnStatusResponse {
                connected: true,
                latency_ms: Some(started.elapsed().as_millis() as u64),
                endpoint: target.to_string(),
                message: "Сервер доступен — /healthz вернул успешный ответ".to_string(),
            },
            Ok(response) => VpnStatusResponse {
                connected: false,
                latency_ms: Some(started.elapsed().as_millis() as u64),
                endpoint: target.to_string(),
                message: format!(
                    "Сервер ответил HTTP {} на /healthz",
                    response.status().as_u16()
                ),
            },
            Err(error) => VpnStatusResponse {
                connected: false,
                latency_ms: None,
                endpoint: target.to_string(),
                message: format!("Сервер недоступен: {error}"),
            },
        }
    }
}

fn build_http_client() -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .connect_timeout(Duration::from_secs(3))
        .pool_max_idle_per_host(2)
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
pub async fn check_vpn_status(
    endpoint: Option<String>,
    state: State<'_, VpnCheckState>,
) -> Result<VpnStatusResponse, String> {
    let target = endpoint
        .filter(|value| !value.trim().is_empty())
        .or_else(|| std::env::var("HUSEYNOVLAR_VPN_HEALTH_URL").ok())
        .unwrap_or_else(|| DEFAULT_HEALTH_URL.to_string());

    Ok(state.probe(target).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_shared_http_client_once() {
        let state = VpnCheckState::new();
        assert!(state.client.is_ok());
    }
}
