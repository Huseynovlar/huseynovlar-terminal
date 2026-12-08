#!/usr/bin/env bash
# Persistent Headless & Resource Limit Optimization for `mt5-market-feeder`.
#
# Safety invariants:
#   - Operates STRICTLY on `mt5-market-feeder` (NEVER touches `mt5-xau` or any trading container).
#   - NEVER restarts the container, Xvfb, XFCE, MT5 terminal64.exe, or `market-feeder`.
#   - Preserves XFCE + Xvfb + MT5 + `market-feeder`; disables ONLY remote-desktop daemons
#     (x11vnc/vnc/novnc/websockify/xrdp) persistently with `--enable-vnc` / `--disable-vnc` toggle.
#   - Enforces persistent Docker RAM limit (default 6g / 6 GiB) via live `docker update`.
#
# Usage:
#   bash deploy/scripts/optimize-mt5-feeder-headless.sh [--status|--apply|--enable-vnc|--disable-vnc]

set -euo pipefail

FEEDER_CONTAINER="${MT5_FEEDER_CONTAINER:-mt5-market-feeder}"
FEEDER_MEM_LIMIT="${MT5_FEEDER_MEMORY_LIMIT:-6g}"
FEEDER_MEM_SWAP="${MT5_FEEDER_MEMORY_SWAP:-6g}"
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

apply_memory_limit() {
  echo "Applying live Docker RAM limit on '$FEEDER_CONTAINER': memory=${FEEDER_MEM_LIMIT}, memory-swap=${FEEDER_MEM_SWAP} (no container restart)..."
  docker update --memory "$FEEDER_MEM_LIMIT" --memory-swap "$FEEDER_MEM_SWAP" "$FEEDER_CONTAINER" >/dev/null
  docker inspect --format '  Verified HostConfig.Memory={{.HostConfig.Memory}} MemorySwap={{.HostConfig.MemorySwap}}' "$FEEDER_CONTAINER"
}

disable_remote_desktop() {
  echo "Applying persistent headless optimization on '$FEEDER_CONTAINER' (preserving Xvfb + XFCE + MT5 + market-feeder; disabling VNC/RDP/noVNC only)..."
  docker exec "$FEEDER_CONTAINER" bash -lc '
    set -e
    VNC_PAT="x11vnc|novnc|websockify|xrdp|vnc"
    # 1. Stop remote-desktop supervisor programs if managed by supervisord (NEVER stop Xvfb, XFCE, MT5, or market-feeder)
    if command -v supervisorctl >/dev/null 2>&1; then
      for prog in $(supervisorctl status 2>/dev/null | awk "{print \$1}" | grep -iE "$VNC_PAT" || true); do
        echo "  Stopping supervisor program: $prog"
        supervisorctl stop "$prog" || true
      done
    fi
    # 2. Persist autostart=false in supervisor config files for VNC/RDP/noVNC programs only
    for conf in /etc/supervisor/conf.d/*.conf /etc/supervisord.conf; do
      [ -f "$conf" ] || continue
      if grep -qiE "^\[program:.*($VNC_PAT)" "$conf"; then
        python3 - "$conf" << "PYEOF"
import re, sys
p = sys.argv[1]
text = open(p, encoding="utf-8").read()
vnc_re = re.compile(r"(x11vnc|novnc|websockify|xrdp|vnc)", re.I)
blocks = re.split(r"(?m)(?=^\[)", text)
out = []
for blk in blocks:
    header = blk.splitlines()[0] if blk.splitlines() else ""
    if header.startswith("[program:") and vnc_re.search(header):
        if re.search(r"(?m)^autostart\s*=", blk):
            blk = re.sub(r"(?m)^autostart\s*=.*$", "autostart=false", blk)
        else:
            blk = blk.rstrip() + "\nautostart=false\n"
    out.append(blk)
open(p, "w", encoding="utf-8").write("".join(out))
PYEOF
        echo "  Persisted autostart=false for VNC/RDP/noVNC in $conf"
      fi
    done
    # 3. Stop any stray VNC/RDP processes (NEVER touch Xvfb, XFCE, terminal64.exe, wineserver, market-feeder)
    for proc in x11vnc websockify xrdp; do
      pkill -TERM -x "$proc" 2>/dev/null || true
    done
    echo "Headless VNC/RDP optimization applied. Xvfb, XFCE, MT5 & market-feeder remain running."
  '
}

case "$MODE" in
  --status)
    echo "=== $FEEDER_CONTAINER Docker resource limits ==="
    docker inspect --format 'Memory={{.HostConfig.Memory}} bytes | MemorySwap={{.HostConfig.MemorySwap}} bytes | NanoCpus={{.HostConfig.NanoCpus}}' "$FEEDER_CONTAINER"
    docker stats --no-stream --format 'CPU={{.CPUPerc}} | MemUsage={{.MemUsage}} | PIDs={{.PIDs}}' "$FEEDER_CONTAINER" 2>/dev/null || true
    echo "=== $FEEDER_CONTAINER supervisor status ==="
    docker exec "$FEEDER_CONTAINER" supervisorctl status 2>/dev/null || true
    echo "=== $FEEDER_CONTAINER top processes ==="
    docker exec "$FEEDER_CONTAINER" ps -eo pid,pcpu,pmem,comm --sort=-pcpu | head -n 20
    ;;

  --apply)
    apply_memory_limit
    disable_remote_desktop
    ;;

  --disable-vnc)
    disable_remote_desktop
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
