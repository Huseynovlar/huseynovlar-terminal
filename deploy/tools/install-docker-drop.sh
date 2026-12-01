#!/usr/bin/env bash
# Huseynovlar Docker Drop — 1-line Linux Container Installer (Section 9.2)
set -euo pipefail

BASE_URL="${TERMINAL_BASE_URL:-https://terminal.huseynovlar.org}"
INSTALL_DIR="$HOME/.local/bin"
AUTOSTART_DIR="$HOME/.config/autostart"

mkdir -p "$INSTALL_DIR" "$AUTOSTART_DIR" "$HOME/_inbox"
curl -fsSL "${BASE_URL}/downloads/tools/docker-drop.py" -o "${INSTALL_DIR}/huseynovlar-docker-drop"
chmod +x "${INSTALL_DIR}/huseynovlar-docker-drop"

python3 -m pip install --user -q websockets 2>/dev/null || true

cat <<EOF > "${AUTOSTART_DIR}/huseynovlar-docker-drop.desktop"
[Desktop Entry]
Type=Application
Name=Huseynovlar Docker Drop
Exec=/usr/bin/python3 ${INSTALL_DIR}/huseynovlar-docker-drop
Terminal=false
X-GNOME-Autostart-enabled=true
EOF

echo "[OK] Huseynovlar Docker Drop installed to ${INSTALL_DIR}/huseynovlar-docker-drop"
echo "Run now: python3 ${INSTALL_DIR}/huseynovlar-docker-drop &"
