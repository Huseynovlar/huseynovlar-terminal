#!/usr/bin/env bash
# Huseynovlar Terminal — 1-line MT5 Watchdog Installer (Section 8.1)
set -euo pipefail

BASE_URL="${TERMINAL_BASE_URL:-https://terminal.huseynovlar.org}"
INSTALL_DIR="/opt/huseynovlar-watchdog"

sudo mkdir -p "$INSTALL_DIR"
sudo curl -fsSL "${BASE_URL}/downloads/tools/mt5-watchdog.py" -o "${INSTALL_DIR}/mt5-watchdog.py"
sudo chmod +x "${INSTALL_DIR}/mt5-watchdog.py"

if [[ ! -f /etc/huseynovlar/watchdog.env ]]; then
  sudo mkdir -p /etc/huseynovlar
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -z "${BACKEND_PRIVATE_BIND_IP:-}" && -f "${SCRIPT_DIR}/../network.env" ]]; then
    # shellcheck source=deploy/network.env
    source "${SCRIPT_DIR}/../network.env"
    BACKEND_PRIVATE_BIND_IP="${MAIN_NETBIRD_IP:-}"
  fi
  DEFAULT_API_URL="${TERMINAL_API_URL:-}"
  if [[ -z "$DEFAULT_API_URL" && -n "${BACKEND_PRIVATE_BIND_IP:-}" ]]; then
    DEFAULT_API_URL="http://${BACKEND_PRIVATE_BIND_IP}:${BACKEND_PORT:-8000}/api/v1"
  fi
  if [[ -z "$DEFAULT_API_URL" ]]; then
    DEFAULT_API_URL="${BASE_URL}/api/v1"
  fi
  cat <<EOF | sudo tee /etc/huseynovlar/watchdog.env >/dev/null
# For NetBird private ingest set BACKEND_PRIVATE_BIND_IP or TERMINAL_API_URL=http://<BACKEND_PRIVATE_BIND_IP>:8000/api/v1
TERMINAL_API_URL=${DEFAULT_API_URL}
TERMINAL_RO_TOKEN=PASTE_YOUR_HTRO_READ_ONLY_TOKEN
WATCHDOG_THRESHOLD_SEC=180
WATCHDOG_POLL_SEC=60
WATCHDOG_STALE_STRIKES=2
EOF
  sudo chmod 600 /etc/huseynovlar/watchdog.env
fi

cat <<'EOF' | sudo tee /etc/systemd/system/huseynovlar-mt5-watchdog.service >/dev/null
[Unit]
Description=Huseynovlar MT5 Watchdog Auto-Heal Service
After=network-online.target docker.service

[Service]
Type=simple
EnvironmentFile=/etc/huseynovlar/watchdog.env
ExecStart=/usr/bin/python3 /opt/huseynovlar-watchdog/mt5-watchdog.py
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now huseynovlar-mt5-watchdog.service
echo "[OK] Huseynovlar MT5 Watchdog installed. Set TERMINAL_RO_TOKEN in /etc/huseynovlar/watchdog.env and restart service."
