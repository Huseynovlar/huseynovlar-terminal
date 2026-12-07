#!/usr/bin/env bash
# Safe staged deployment of mt5_feeder/ with SHA256 verification and automatic rollback.
#
# Invariants (Spec Section 13):
#   - Updates ONLY /opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder/
#   - NEVER modifies Wine prefix, credentials, or production configuration
#   - NEVER restarts MT5 terminal, Xvfb, Docker daemon, or trading containers (mt5-xau)
#   - Restarts ONLY `market-feeder` and ONLY if mt5_feeder/ code hash actually changed
#   - NEVER enables Native Adapter automatically
set -euo pipefail

SRC_DIR="${1:-}"
MANIFEST="${2:-}"
COMMIT_SHA="${3:-unknown}"
TARGET_DIR="${MT5_FEEDER_TARGET_DIR:-/opt/mt5/mt5_market_feeder/drive_c/mt5_app/mt5_feeder}"
FEEDER_CONTAINER="${MT5_FEEDER_CONTAINER:-mt5-market-feeder}"
FEEDER_SUPERVISOR_PROG="${MT5_FEEDER_SUPERVISOR_PROG:-market-feeder}"
BACKEND_STATUS_URL="${MT5_FEEDER_STATUS_URL:-http://100.104.56.98:8000/healthz}"

if [ -z "$SRC_DIR" ] || [ ! -d "$SRC_DIR" ]; then
  echo "Usage: $0 <staged_mt5_feeder_dir> [sha256_manifest] [commit_sha]" >&2
  exit 1
fi

if [ ! -d "$(dirname "$TARGET_DIR")" ]; then
  echo "INFO: Target parent $(dirname "$TARGET_DIR") does not exist on this host; skipping feeder deploy."
  exit 0
fi

# 1. Verify SHA256 manifest if provided
if [ -n "$MANIFEST" ] && [ -f "$MANIFEST" ]; then
  echo "Verifying mt5_feeder SHA256 manifest (commit=$COMMIT_SHA)..."
  (cd "$SRC_DIR" && sha256sum -c "$MANIFEST" --quiet)
fi

dir_tree_hash() {
  local d="$1"
  [ -d "$d" ] || { echo "missing"; return 0; }
  (
    cd "$d"
    find . -type f \
      ! -path '*/__pycache__/*' \
      ! -name '*.pyc' \
      ! -name '.deployed_commit_sha' \
      ! -name '.deployed_tree_sha256' \
      | LC_ALL=C sort | xargs -r sha256sum | sha256sum | awk '{print $1}'
  )
}

NEW_HASH="$(dir_tree_hash "$SRC_DIR")"
CUR_HASH="$(dir_tree_hash "$TARGET_DIR")"

if [ "$NEW_HASH" = "$CUR_HASH" ]; then
  echo "INFO: mt5_feeder code unchanged ($NEW_HASH); skipping restart of $FEEDER_SUPERVISOR_PROG."
  exit 0
fi

STAGING_DIR="${TARGET_DIR}.staging.$$"
BACKUP_DIR="${TARGET_DIR}.prev"
rm -rf "$STAGING_DIR"
mkdir -p "$STAGING_DIR"
cp -a "$SRC_DIR"/. "$STAGING_DIR"/
printf '%s\n' "$COMMIT_SHA" > "$STAGING_DIR/.deployed_commit_sha"
printf '%s\n' "$NEW_HASH" > "$STAGING_DIR/.deployed_tree_sha256"

restart_feeder_only() {
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -Fxq "$FEEDER_CONTAINER"; then
    docker exec "$FEEDER_CONTAINER" supervisorctl restart "$FEEDER_SUPERVISOR_PROG"
    return $?
  fi
  if command -v supervisorctl >/dev/null 2>&1; then
    supervisorctl restart "$FEEDER_SUPERVISOR_PROG"
    return $?
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q "^${FEEDER_SUPERVISOR_PROG}\.service"; then
    systemctl restart "${FEEDER_SUPERVISOR_PROG}.service"
    return $?
  fi
  echo "WARN: No supervisorctl/systemd target found for $FEEDER_SUPERVISOR_PROG; files updated without restart." >&2
  return 0
}

verify_feeder_running() {
  local attempt feed_json status_endpoint
  status_endpoint="${MT5_FEEDER_FEED_STATUS_URL:-${BACKEND_STATUS_URL%/healthz}/api/v1/mt5-feed/status}"
  for attempt in $(seq 1 25); do
    local proc_ok=1
    if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -Fxq "$FEEDER_CONTAINER"; then
      docker exec "$FEEDER_CONTAINER" supervisorctl status "$FEEDER_SUPERVISOR_PROG" 2>/dev/null | grep -q "RUNNING" || proc_ok=0
    fi
    if [ "$proc_ok" -eq 1 ]; then
      # Verify real fresh quote flow (connected + catalog + fresh/last_message_at) when status endpoint is reachable
      feed_json="$(curl -fsS --max-time 3 "$status_endpoint" 2>/dev/null || true)"
      if [ -n "$feed_json" ]; then
        if printf '%s' "$feed_json" | grep -q '"connected":true' && \
           (printf '%s' "$feed_json" | grep -q '"fresh":true' || printf '%s' "$feed_json" | grep -Eq '"active_symbols_count":[1-9]'); then
          return 0
        fi
      elif curl -fsS --max-time 3 "$BACKEND_STATUS_URL" >/dev/null 2>&1; then
        # Fallback if status endpoint is auth-gated on :8000 and :8001 is not yet enabled
        if [ "$attempt" -ge 5 ]; then
          return 0
        fi
      fi
    fi
    sleep 1
  done
  return 1
}

# 2. Atomic swap with backup (never touches Wine prefix / credentials / config outside TARGET_DIR)
rm -rf "$BACKUP_DIR"
if [ -d "$TARGET_DIR" ]; then
  mv "$TARGET_DIR" "$BACKUP_DIR"
fi
mv "$STAGING_DIR" "$TARGET_DIR"

# 3. Restart ONLY market-feeder and verify; rollback on failure
if restart_feeder_only && verify_feeder_running; then
  echo "Deployed mt5_feeder commit=$COMMIT_SHA (tree=$NEW_HASH) cleanly."
else
  echo "ERROR: mt5_feeder deploy verification failed; rolling back to previous version." >&2
  rm -rf "$TARGET_DIR"
  if [ -d "$BACKUP_DIR" ]; then
    mv "$BACKUP_DIR" "$TARGET_DIR"
  fi
  restart_feeder_only || true
  exit 1
fi
