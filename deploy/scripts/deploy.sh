#!/usr/bin/env bash
# Installed on VPS as /usr/local/bin/huseynovlar-terminal-deploy and bound to
# deploy-bot SSH key via authorized_keys:
#   restrict,command="/usr/local/bin/huseynovlar-terminal-deploy" ssh-ed25519 ...
# GitHub Actions streams release.tgz on stdin (supports selective backend/frontend
# .tar.gz or .tar archives, SHA256SUMS integrity verification, and stale-release guard).
set -euo pipefail

BASE=/opt/huseynovlar-terminal
TAG="${SSH_ORIGINAL_COMMAND:-}"
[[ "$TAG" =~ ^[0-9a-f]{7,40}$ ]] || { echo "invalid release tag" >&2; exit 1; }

exec 9>"$BASE/.deploy.lock"
flock -n 9 || { echo "another deploy is running" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
tar -xzf - -C "$TMP" --no-same-owner --no-same-permissions

# ---------------------------------------------------------------------------
# 0. Artifact integrity verification (SHA256SUMS) & stale-release protection
# ---------------------------------------------------------------------------
if [ -f "$TMP/SHA256SUMS" ]; then
  echo "Verifying release bundle SHA256SUMS..."
  (cd "$TMP" && sha256sum -c SHA256SUMS --quiet)
fi

COMMIT_EPOCH=""
FORCE_DEPLOY="0"
if [ -f "$TMP/release_meta.env" ]; then
  # shellcheck disable=SC1091
  source "$TMP/release_meta.env"
fi

if [ -n "$COMMIT_EPOCH" ] && [ "$FORCE_DEPLOY" != "1" ] && [ -f "$BASE/current_commit_epoch" ]; then
  CUR_EPOCH="$(cat "$BASE/current_commit_epoch" 2>/dev/null || echo 0)"
  if [[ "$COMMIT_EPOCH" =~ ^[0-9]+$ ]] && [[ "$CUR_EPOCH" =~ ^[0-9]+$ ]]; then
    if (( COMMIT_EPOCH < CUR_EPOCH )); then
      echo "ERROR: Refusing stale release $TAG (commit_epoch=$COMMIT_EPOCH < deployed=$CUR_EPOCH)." >&2
      exit 1
    fi
  fi
fi

# ---------------------------------------------------------------------------
# Helpers: systemctl / root-safe wrappers & private NetBird IP validation
# ---------------------------------------------------------------------------
run_privileged() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo -n "$@"
  else
    return 126
  fi
}

read_env_var() {
  local key="$1" file="$2" val=""
  [ -f "$file" ] || return 0
  val="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" | tail -n 1 | sed -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=//" | tr -d '\r')"
  val="${val#\"}" ; val="${val%\"}"
  val="${val#\'}" ; val="${val%\'}"
  printf '%s' "$val"
}

validate_private_bind_ip() {
  local ip="$1"
  if [ -z "$ip" ]; then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP is not set in $BASE/.env (refusing 0.0.0.0 fallback)" >&2
    return 1
  fi
  case "$ip" in
    0.0.0.0|::|"[::]"|"*"|0:0:0:0:0:0:0:0)
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is a wildcard/public bind; forbidden." >&2
      return 1
      ;;
  esac
  if ! [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not a valid IPv4 address." >&2
    return 1
  fi
  local o1 o2 o3 o4
  IFS='.' read -r o1 o2 o3 o4 <<< "$ip"
  for oct in "$o1" "$o2" "$o3" "$o4"; do
    if (( oct < 0 || oct > 255 )); then
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' has out-of-range octet." >&2
      return 1
    fi
  done
  local is_private=0
  if (( o1 == 100 && o2 >= 64 && o2 <= 127 )); then is_private=1; fi
  if (( o1 == 10 )); then is_private=1; fi
  if (( o1 == 172 && o2 >= 16 && o2 <= 31 )); then is_private=1; fi
  if (( o1 == 192 && o2 == 168 )); then is_private=1; fi
  if (( o1 == 127 )); then is_private=1; fi
  if (( is_private == 0 )); then
    echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not a private/NetBird IPv4 address." >&2
    return 1
  fi
  if command -v ip >/dev/null 2>&1; then
    if ! ip -o -4 addr show | awk '{print $4}' | cut -d/ -f1 | grep -Fxq "$ip"; then
      echo "ERROR: BACKEND_PRIVATE_BIND_IP='$ip' is not assigned to any local interface (is NetBird up?)." >&2
      return 1
    fi
  fi
}

PREV="$(cat "$BASE/current_tag" 2>/dev/null || true)"
PREV_BACKEND_TAG="$(cat "$BASE/backend_tag" 2>/dev/null || echo "$PREV")"
PREV_FRONTEND_TAG="$(cat "$BASE/frontend_tag" 2>/dev/null || echo "$PREV")"
MARKET_INGEST_TAG_FILE="$BASE/market_ingest_tag"
MARKET_INGEST_HASH_FILE="$BASE/market_ingest.sha256"
PREV_INGEST_TAG="$(cat "$MARKET_INGEST_TAG_FILE" 2>/dev/null || echo "$PREV_BACKEND_TAG")"

# ---------------------------------------------------------------------------
# 1. Load selective Docker images (.tar.gz or .tar) & resolve component tags
# ---------------------------------------------------------------------------
BACKEND_TAG="$PREV_BACKEND_TAG"
FRONTEND_TAG="$PREV_FRONTEND_TAG"

if [ -f "$TMP/backend.tar.gz" ]; then
  echo "Loading backend image ($TAG, gzip)..."
  gzip -dc "$TMP/backend.tar.gz" | docker load
  BACKEND_TAG="$TAG"
elif [ -f "$TMP/backend.tar" ]; then
  echo "Loading backend image ($TAG)..."
  docker load -i "$TMP/backend.tar"
  BACKEND_TAG="$TAG"
else
  echo "INFO: Backend image omitted from selective bundle; reusing existing tag '$BACKEND_TAG'."
fi

if [ -f "$TMP/frontend.tar.gz" ]; then
  echo "Loading frontend image ($TAG, gzip)..."
  gzip -dc "$TMP/frontend.tar.gz" | docker load
  FRONTEND_TAG="$TAG"
elif [ -f "$TMP/frontend.tar" ]; then
  echo "Loading frontend image ($TAG)..."
  docker load -i "$TMP/frontend.tar"
  FRONTEND_TAG="$TAG"
else
  echo "INFO: Frontend image omitted from selective bundle; reusing existing tag '$FRONTEND_TAG'."
fi

[ -n "$BACKEND_TAG" ] && docker image inspect "huseynovlar-terminal-backend:$BACKEND_TAG" >/dev/null || {
  echo "ERROR: Backend image huseynovlar-terminal-backend:$BACKEND_TAG not found locally." >&2
  exit 1
}
[ -n "$FRONTEND_TAG" ] && docker image inspect "huseynovlar-terminal-frontend:$FRONTEND_TAG" >/dev/null || {
  echo "ERROR: Frontend image huseynovlar-terminal-frontend:$FRONTEND_TAG not found locally." >&2
  exit 1
}

INGEST_TAG="$BACKEND_TAG"
if [ -f "$TMP/market_ingest.sha256" ] && [ -f "$MARKET_INGEST_HASH_FILE" ] && [ -n "$PREV_INGEST_TAG" ]; then
  if cmp -s "$TMP/market_ingest.sha256" "$MARKET_INGEST_HASH_FILE"; then
    if docker image inspect "huseynovlar-terminal-backend:$PREV_INGEST_TAG" >/dev/null 2>&1; then
      INGEST_TAG="$PREV_INGEST_TAG"
      echo "INFO: market-ingest code unchanged; keeping terminal-market-ingest on $INGEST_TAG (zero feeder disconnect)."
    fi
  fi
fi

dc_tags() {
  local base_tag="$1" be_tag="$2" fe_tag="$3" ing_tag="$4"; shift 4
  local -a compose_files=(-f "$BASE/docker-compose.yml")
  if [ -f "$BASE/docker-compose.override.yml" ]; then
    compose_files+=(-f "$BASE/docker-compose.override.yml")
  fi
  IMAGE_TAG="$base_tag" \
  BACKEND_IMAGE_TAG="$be_tag" \
  FRONTEND_IMAGE_TAG="$fe_tag" \
  MARKET_INGEST_IMAGE_TAG="$ing_tag" \
    docker compose -p huseynovlar-terminal --env-file "$BASE/.env" \
    "${compose_files[@]}" "$@"
}

# ---------------------------------------------------------------------------
# 2. Validate NetBird private bind IP & new Docker Compose BEFORE touching live state
# ---------------------------------------------------------------------------
BIND_IP="$(read_env_var BACKEND_PRIVATE_BIND_IP "$BASE/.env")"
FRONTEND_LOCAL_PORT="$(read_env_var FRONTEND_LOCAL_PORT "$BASE/.env")"
FRONTEND_LOCAL_PORT="${FRONTEND_LOCAL_PORT:-18443}"
validate_private_bind_ip "$BIND_IP"

if [ -f "$BASE/docker-compose.yml" ]; then
  cp "$BASE/docker-compose.yml" "$TMP/prev-docker-compose.yml"
fi
if [ -f "$TMP/docker-compose.yml" ]; then
  cp "$TMP/docker-compose.yml" "$BASE/docker-compose.yml"
fi

if ! dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" config >/dev/null; then
  echo "ERROR: New docker-compose.yml failed validation; restoring previous compose." >&2
  [ -f "$TMP/prev-docker-compose.yml" ] && cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
  exit 1
fi

if [ -d "$TMP/config" ]; then
  rm -rf "$BASE/config"
  cp -r "$TMP/config" "$BASE/config"
fi
if [ -d "$TMP/mql5" ]; then
  rm -rf "$BASE/mql5"
  cp -r "$TMP/mql5" "$BASE/mql5"
fi

docker network inspect exness_mt5_ingest >/dev/null 2>&1 || docker network create exness_mt5_ingest --internal

# ---------------------------------------------------------------------------
# 3. Detect & stop temporary terminal-ingest-proxy right before publishing :8000
# ---------------------------------------------------------------------------
PROXY_SOCKET="terminal-ingest-proxy.socket"
PROXY_SERVICE="terminal-ingest-proxy.service"
PROXY_WAS_ACTIVE=0
PROXY_FILES_PRESENT=0

if [ -f "/etc/systemd/system/$PROXY_SOCKET" ] || [ -f "/etc/systemd/system/$PROXY_SERVICE" ] || [ -f "/usr/local/bin/terminal-ingest-proxy" ]; then
  PROXY_FILES_PRESENT=1
fi
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet "$PROXY_SOCKET" 2>/dev/null || systemctl is-active --quiet "$PROXY_SERVICE" 2>/dev/null; then
    PROXY_WAS_ACTIVE=1
    echo "Stopping temporary $PROXY_SOCKET and $PROXY_SERVICE before binding ${BIND_IP}:8000..."
    if ! run_privileged systemctl stop "$PROXY_SOCKET" "$PROXY_SERVICE"; then
      echo "ERROR: Cannot stop active $PROXY_SOCKET/$PROXY_SERVICE (insufficient privileges). Aborting before port conflict." >&2
      [ -f "$TMP/prev-docker-compose.yml" ] && cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
      exit 1
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 4. Post-deploy verification: Backend, Frontend, Redis, Postgres, Market Ingest, WSS/Feeder
# ---------------------------------------------------------------------------
is_weekend_closed_utc() {
  local dow hour
  dow="$(date -u +%u)"   # 1=Mon .. 5=Fri, 6=Sat, 7=Sun
  hour="$(date -u +%H)"
  hour=$((10#$hour))
  if (( dow == 6 )); then return 0; fi
  if (( dow == 5 && hour >= 22 )); then return 0; fi
  if (( dow == 7 && hour < 22 )); then return 0; fi
  return 1
}

verify_private_ingest() {
  local attempt
  # 4a. Backend :8000/healthz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://${BIND_IP}:8000/healthz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://${BIND_IP}:8000/healthz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4b. Market Ingest :8001/healthz & /readyz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://${BIND_IP}:8001/healthz" >/dev/null 2>&1 && \
       curl -fsS --max-time 3 "http://${BIND_IP}:8001/readyz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://${BIND_IP}:8001/healthz or /readyz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4c. Frontend local healthz
  for attempt in $(seq 1 15); do
    if curl -fsS --max-time 3 "http://127.0.0.1:${FRONTEND_LOCAL_PORT}/healthz" >/dev/null 2>&1; then
      break
    fi
    if [ "$attempt" -eq 15 ]; then
      echo "ERROR: http://127.0.0.1:${FRONTEND_LOCAL_PORT}/healthz failed after 15 attempts." >&2
      return 1
    fi
    sleep 1
  done

  # 4d. Redis & PostgreSQL container health
  for cname in terminal-redis terminal-postgres; do
    local hst
    hst="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cname" 2>/dev/null || echo missing)"
    if [ "$hst" != "healthy" ] && [ "$hst" != "running" ]; then
      echo "ERROR: $cname is not healthy (status=$hst)." >&2
      return 1
    fi
  done

  # 4e. Verify zero 0.0.0.0/wildcard exposure on ports 8000 & 8001
  if command -v ss >/dev/null 2>&1; then
    local listeners port
    for port in 8000 8001; do
      listeners="$(ss -H -ltn "( sport = :${port} )" 2>/dev/null || true)"
      if printf '%s\n' "$listeners" | grep -Eq "(^|[[:space:]])(0\\.0\\.0\\.0:${port}|\\*:${port}|\\[::\\]:${port}|:::${port})([[:space:]]|$)"; then
        echo "ERROR: TCP ${port} is bound to a wildcard/public address: $listeners" >&2
        return 1
      fi
      if ! printf '%s\n' "$listeners" | grep -Fq "${BIND_IP}:${port}"; then
        echo "ERROR: TCP ${port} is not listening on ${BIND_IP}:${port} (found: $listeners)" >&2
        return 1
      fi
    done
  fi

  # 4f. Native Feeder & Market Ingest status check (trading-session aware)
  local feed_json
  feed_json="$(curl -fsS --max-time 3 "http://${BIND_IP}:8001/api/v1/mt5-feed/status" 2>/dev/null || true)"
  if [ -n "$feed_json" ]; then
    if is_weekend_closed_utc; then
      echo "INFO: Weekend market close (UTC); Market Ingest status reachable (stale ticks expected)."
    elif printf '%s' "$feed_json" | grep -q '"connected":true'; then
      echo "INFO: Market Ingest :8001 feeder connected & streaming."
    else
      echo "WARN: Market Ingest :8001 reachable, feeder currently reconnecting."
    fi
  fi
  return 0
}

rollback_deploy() {
  echo "Deploy of $TAG FAILED — initiating automatic rollback" >&2
  dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" logs --tail 40 backend market-ingest frontend >&2 || true
  if [ -f "$TMP/prev-docker-compose.yml" ]; then
    cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
  fi
  if [ -n "$PREV" ]; then
    echo "Rolling back stack to prev=$PREV (backend=$PREV_BACKEND_TAG frontend=$PREV_FRONTEND_TAG ingest=$PREV_INGEST_TAG)" >&2
    dc_tags "$PREV" "$PREV_BACKEND_TAG" "$PREV_FRONTEND_TAG" "$PREV_INGEST_TAG" \
      up -d --remove-orphans --wait --wait-timeout 150 || true
  fi
  if [ "$PROXY_WAS_ACTIVE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
    echo "Restoring temporary $PROXY_SOCKET after rollback" >&2
    run_privileged systemctl start "$PROXY_SOCKET" || true
  fi
}

if dc_tags "$TAG" "$BACKEND_TAG" "$FRONTEND_TAG" "$INGEST_TAG" up -d --remove-orphans --wait --wait-timeout 150 && verify_private_ingest; then
  echo "$PREV" > "$BASE/previous_tag"
  echo "$TAG" > "$BASE/current_tag"
  echo "$BACKEND_TAG" > "$BASE/backend_tag"
  echo "$FRONTEND_TAG" > "$BASE/frontend_tag"
  echo "$INGEST_TAG" > "$MARKET_INGEST_TAG_FILE"
  [ -n "$COMMIT_EPOCH" ] && echo "$COMMIT_EPOCH" > "$BASE/current_commit_epoch"
  [ -f "$TMP/market_ingest.sha256" ] && cp "$TMP/market_ingest.sha256" "$MARKET_INGEST_HASH_FILE"
  echo "Deployed huseynovlar-terminal:$TAG (backend=$BACKEND_TAG frontend=$FRONTEND_TAG ingest=$INGEST_TAG, bind=$BIND_IP)"

  # -------------------------------------------------------------------------
  # 5. Post-success cleanup: disable & remove legacy temporary proxy files
  # -------------------------------------------------------------------------
  if [ "$PROXY_WAS_ACTIVE" -eq 1 ] || [ "$PROXY_FILES_PRESENT" -eq 1 ]; then
    if run_privileged systemctl disable "$PROXY_SOCKET" "$PROXY_SERVICE" 2>/dev/null || true; then
      if run_privileged rm -f \
        "/etc/systemd/system/$PROXY_SOCKET" \
        "/etc/systemd/system/$PROXY_SERVICE" \
        "/usr/local/bin/terminal-ingest-proxy" && run_privileged systemctl daemon-reload; then
        echo "Removed legacy temporary terminal-ingest-proxy unit and binary."
      else
        echo "WARN: Deployed cleanly, but automatic removal of temporary proxy files requires root." >&2
      fi
    fi
  fi

  # -------------------------------------------------------------------------
  # 6. Staged MT5 Feeder rollout (SHA256-verified, restarts market-feeder ONLY if code changed)
  # -------------------------------------------------------------------------
  if [ -d "$TMP/mt5_feeder" ] && [ -f "$TMP/deploy-feeder.sh" ]; then
    FEEDER_COMMIT="$(cat "$TMP/mt5_feeder.commit_sha" 2>/dev/null || echo "$TAG")"
    BACKEND_PRIVATE_BIND_IP="$BIND_IP" \
    BACKEND_HEALTHZ_URL="http://${BIND_IP}:8000/healthz" \
    MT5_FEEDER_FEED_STATUS_URL="http://${BIND_IP}:8001/api/v1/mt5-feed/status" \
      bash "$TMP/deploy-feeder.sh" "$TMP/mt5_feeder" "$TMP/mt5_feeder.sha256" "$FEEDER_COMMIT" || \
      echo "WARN: Staged mt5_feeder rollout skipped/failed (backend deploy succeeded)." >&2
  fi
else
  rollback_deploy
  exit 1
fi

# Prune only stale old images (keep last 5 tags per repo, never remove currently pinned tags)
for repo in huseynovlar-terminal-backend huseynovlar-terminal-frontend; do
  docker images "$repo" --format '{{.Tag}}' | tail -n +6 | while read -r t; do
    if [ "$t" != "$BACKEND_TAG" ] && [ "$t" != "$FRONTEND_TAG" ] && [ "$t" != "$INGEST_TAG" ]; then
      docker rmi "$repo:$t" >/dev/null 2>&1 || true
    fi
  done
done
