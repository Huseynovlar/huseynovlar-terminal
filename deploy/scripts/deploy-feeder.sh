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
ENV_FILE="${TERMINAL_ENV_FILE:-/opt/huseynovlar-terminal/.env}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NETWORK_ENV_FILE="${TERMINAL_NETWORK_ENV_FILE:-${SCRIPT_DIR}/../network.env}"
BACKEND_PORT="${BACKEND_PORT:-8000}"
MARKET_INGEST_PORT="${MARKET_INGEST_PORT:-8001}"

if [ -z "${BACKEND_PRIVATE_BIND_IP:-}" ] && [ -f "$ENV_FILE" ]; then
  BACKEND_PRIVATE_BIND_IP="$(
    grep -E '^[[:space:]]*(export[[:space:]]+)?BACKEND_PRIVATE_BIND_IP=' "$ENV_FILE" \
      | tail -n 1 \
      | sed -E 's/^[[:space:]]*(export[[:space:]]+)?BACKEND_PRIVATE_BIND_IP=//' \
      | tr -d '\r"' | tr -d "'"
  )"
fi
if [ -z "${BACKEND_PRIVATE_BIND_IP:-}" ] && [ -f "$NETWORK_ENV_FILE" ]; then
  # shellcheck source=deploy/network.env
  source "$NETWORK_ENV_FILE"
  BACKEND_PRIVATE_BIND_IP="${MAIN_NETBIRD_IP:-}"
fi

if [ -n "${BACKEND_PRIVATE_BIND_IP:-}" ]; then
  DEFAULT_BACKEND_HEALTHZ_URL="http://${BACKEND_PRIVATE_BIND_IP}:${BACKEND_PORT}/healthz"
  DEFAULT_FEEDER_STATUS_URL="http://${BACKEND_PRIVATE_BIND_IP}:${MARKET_INGEST_PORT}/api/v1/mt5-feed/status"
else
  DEFAULT_BACKEND_HEALTHZ_URL=""
  DEFAULT_FEEDER_STATUS_URL=""
fi

# Backend healthz is checked on port 8000; Feeder status API is checked on port 8001 (Market Ingest).
BACKEND_HEALTHZ_URL="${BACKEND_HEALTHZ_URL:-${MT5_FEEDER_STATUS_URL:-$DEFAULT_BACKEND_HEALTHZ_URL}}"
FEEDER_STATUS_URL="${MT5_FEEDER_FEED_STATUS_URL:-$DEFAULT_FEEDER_STATUS_URL}"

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
  local attempt feed_json
  for attempt in $(seq 1 25); do
    local proc_ok=1
    if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -Fxq "$FEEDER_CONTAINER"; then
      docker exec "$FEEDER_CONTAINER" supervisorctl status "$FEEDER_SUPERVISOR_PROG" 2>/dev/null | grep -q "RUNNING" || proc_ok=0
    fi
    if [ "$proc_ok" -eq 1 ]; then
      # Verify real fresh quote flow on Market Ingest (:8001) when status endpoint is configured
      feed_json=""
      if [ -n "$FEEDER_STATUS_URL" ]; then
        feed_json="$(curl -fsS --max-time 3 "$FEEDER_STATUS_URL" 2>/dev/null || true)"
      fi
      if [ -n "$feed_json" ]; then
        if printf '%s' "$feed_json" | grep -q '"connected":true' && \
           (printf '%s' "$feed_json" | grep -q '"fresh":true' || printf '%s' "$feed_json" | grep -Eq '"active_symbols_count":[1-9]'); then
          return 0
        fi
      elif [ -n "$BACKEND_HEALTHZ_URL" ] && curl -fsS --max-time 3 "$BACKEND_HEALTHZ_URL" >/dev/null 2>&1; then
        # Fallback to Backend /healthz (:8000) if :8001 status endpoint is temporarily unreachable
        if [ "$attempt" -ge 5 ]; then
          return 0
        fi
      elif [ -z "$FEEDER_STATUS_URL" ] && [ -z "$BACKEND_HEALTHZ_URL" ]; then
        if [ "$attempt" -ge 3 ]; then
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

ensure_feeder_memory_limit() {
  local target_mem="${MT5_FEEDER_MEMORY_LIMIT:-6g}"
  local target_swap="${MT5_FEEDER_MEMORY_SWAP:-6g}"
  if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -Fxq "$FEEDER_CONTAINER"; then
    local cur_mem
    cur_mem="$(docker inspect --format '{{.HostConfig.Memory}}' "$FEEDER_CONTAINER" 2>/dev/null || echo 0)"
    if [ "$cur_mem" != "6442450944" ] || [ "$target_mem" != "6g" ]; then
      docker update --memory "$target_mem" --memory-swap "$target_swap" "$FEEDER_CONTAINER" >/dev/null 2>&1 || \
        echo "WARN: Could not update memory limit on $FEEDER_CONTAINER (non-fatal)." >&2
    fi
  fi
}

# 3. Restart ONLY market-feeder and verify; rollback on failure
if restart_feeder_only && verify_feeder_running; then
  rm -rf "$BACKUP_DIR"
  ensure_feeder_memory_limit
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
