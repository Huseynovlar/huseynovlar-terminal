#!/usr/bin/env bash
# Persistent Headless Optimization for `mt5-market-feeder` (Xvfb-only, zero XFCE/VNC overhead).
#
# Safety invariants:
#   - Operates STRICTLY on `mt5-market-feeder` (NEVER touches `mt5-xau` or any trading container).
#   - NEVER stops Xvfb, MT5 terminal64.exe, or `market-feeder`.
#   - Disables unnecessary GUI processes (xfce4/xfwm4/x11vnc/novnc/websockify/xrdp) persistently
#     and provides `--enable-vnc` / `--disable-vnc` for on-demand administrative access.
#
# Usage:
#   bash deploy/scripts/optimize-mt5-feeder-headless.sh [--status|--apply|--enable-vnc|--disable-vnc]

set -euo pipefail

FEEDER_CONTAINER="${MT5_FEEDER_CONTAINER:-mt5-market-feeder}"
MODE="${1:---apply}"

# Guardrail: refuse to ever target trading containers
case "$FEEDER_CONTAINER" in
  mt5-xau|mt5-ustec|*trade*|*robot*)
    echo "ERROR: Refusing to modify trading container '$FEEDER_CONTAINER'." >&2
    exit 2
    ;;
esac

if ! docker inspect "$FEEDER_CONTAINER" >/dev/null 2>&1; then
  echo "ERROR: Container '$FEEDER_CONTAINER' not found." >&2
  exit 1
fi

GUI_PROGS=(xfce4 xfce xfwm4 xfdesktop xfce4-panel x11vnc vnc novnc websockify xrdp)

case "$MODE" in
  --status)
    echo "=== $FEEDER_CONTAINER supervisor status ==="
    docker exec "$FEEDER_CONTAINER" supervisorctl status 2>/dev/null || true
    echo "=== $FEEDER_CONTAINER top processes ==="
    docker exec "$FEEDER_CONTAINER" ps -eo pid,pcpu,pmem,comm --sort=-pcpu | head -n 20
    ;;

  --apply|--disable-vnc)
    echo "Applying persistent headless optimization on '$FEEDER_CONTAINER' (preserving Xvfb + MT5 + market-feeder)..."
    docker exec "$FEEDER_CONTAINER" bash -lc '
      set -e
      GUI_PAT="xfce|xfwm4|xfdesktop|x11vnc|novnc|websockify|xrdp|vnc"
      # 1. Stop unnecessary GUI supervisor programs if managed by supervisord
      if command -v supervisorctl >/dev/null 2>&1; then
        for prog in $(supervisorctl status 2>/dev/null | awk "{print \$1}" | grep -iE "$GUI_PAT" || true); do
          echo "  Stopping supervisor program: $prog"
          supervisorctl stop "$prog" || true
        done
      fi
      # 2. Persist autostart=false in supervisor config files for GUI/VNC programs (with backup)
      for conf in /etc/supervisor/conf.d/*.conf /etc/supervisord.conf; do
        [ -f "$conf" ] || continue
        if grep -qiE "^\[program:.*($GUI_PAT)" "$conf"; then
          cp -n "$conf" "${conf}.bak.pre-headless" 2>/dev/null || true
          python3 - "$conf" << "PYEOF"
import re, sys
p = sys.argv[1]
text = open(p, encoding="utf-8").read()
gui_re = re.compile(r"(xfce|xfwm4|xfdesktop|x11vnc|novnc|websockify|xrdp|vnc)", re.I)
blocks = re.split(r"(?m)(?=^\[)", text)
out = []
for blk in blocks:
    header = blk.splitlines()[0] if blk.splitlines() else ""
    if header.startswith("[program:") and gui_re.search(header):
        if re.search(r"(?m)^autostart\s*=", blk):
            blk = re.sub(r"(?m)^autostart\s*=.*$", "autostart=false", blk)
        else:
            blk = blk.rstrip() + "\nautostart=false\n"
    out.append(blk)
open(p, "w", encoding="utf-8").write("".join(out))
PYEOF
          echo "  Persisted autostart=false for GUI/VNC in $conf"
        fi
      done
      # 3. Stop any stray desktop/VNC processes (NEVER touch Xvfb, terminal64.exe, wineserver, market-feeder)
      for proc in xfwm4 xfdesktop xfce4-panel xfce4-session x11vnc websockify xrdp; do
        pkill -TERM -x "$proc" 2>/dev/null || true
      done
      echo "Headless optimization applied. Xvfb & MT5 remain running."
    '
    ;;

  --enable-vnc)
    echo "Starting on-demand admin VNC in '$FEEDER_CONTAINER'..."
    docker exec "$FEEDER_CONTAINER" bash -lc '
      if command -v supervisorctl >/dev/null 2>&1; then
        for prog in $(supervisorctl status 2>/dev/null | awk "{print \$1}" | grep -iE "x11vnc|vnc|novnc|websockify" || true); do
          echo "  Starting supervisor program: $prog"
          supervisorctl start "$prog" || true
        done
      else
        echo "  supervisorctl not found; start x11vnc manually on :0 if needed."
      fi
    '
    ;;

  *)
    echo "Usage: $0 [--status|--apply|--enable-vnc|--disable-vnc]" >&2
    exit 2
    ;;
esac
