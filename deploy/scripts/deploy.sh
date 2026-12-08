#!/usr/bin/env bash
# Installed on VPS as /usr/local/bin/huseynovlar-terminal-deploy and bound to
# deploy-bot SSH key via authorized_keys (matching server_telegram_bot pattern):
#   restrict,command="/usr/local/bin/huseynovlar-terminal-deploy" ssh-ed25519 ...
# GitHub Actions streams release.tgz containing backend.tar + frontend.tar on stdin.
set -euo pipefail

BASE=/opt/huseynovlar-terminal
TAG="${SSH_ORIGINAL_COMMAND:-}"
[[ "$TAG" =~ ^[0-9a-f]{7,40}$ ]] || { echo "invalid release tag" >&2; exit 1; }

exec 9>"$BASE/.deploy.lock"
flock -n 9 || { echo "another deploy is running" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
tar -xzf - -C "$TMP" --no-same-owner --no-same-permissions
[ -f "$TMP/backend.tar" ] && [ -f "$TMP/frontend.tar" ] || { echo "bundle missing image tars" >&2; exit 1; }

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
  # Allow only NetBird CGNAT (100.64.0.0/10), RFC1918 (10/8, 172.16/12, 192.168/16), or loopback (127/8).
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

MARKET_INGEST_TAG_FILE="$BASE/market_ingest_tag"
MARKET_INGEST_HASH_FILE="$BASE/market_ingest.sha256"
INGEST_TAG="$TAG"
if [ -f "$TMP/market_ingest.sha256" ] && [ -f "$MARKET_INGEST_HASH_FILE" ] && [ -f "$MARKET_INGEST_TAG_FILE" ]; then
  if cmp -s "$TMP/market_ingest.sha256" "$MARKET_INGEST_HASH_FILE"; then
    EXISTING_INGEST_TAG="$(cat "$MARKET_INGEST_TAG_FILE" 2>/dev/null || true)"
    if [ -n "$EXISTING_INGEST_TAG" ] && docker image inspect "huseynovlar-terminal-backend:$EXISTING_INGEST_TAG" >/dev/null 2>&1; then
      INGEST_TAG="$EXISTING_INGEST_TAG"
      echo "INFO: market-ingest code unchanged; keeping terminal-market-ingest on $INGEST_TAG (zero feeder disconnect)."
    fi
  fi
fi

dc() {
  local tag="$1"; shift
  local ingest_tag="${INGEST_TAG:-$tag}"
  local -a compose_files=(-f "$BASE/docker-compose.yml")
  if [ -f "$BASE/docker-compose.override.yml" ]; then
    compose_files+=(-f "$BASE/docker-compose.override.yml")
  fi
  IMAGE_TAG="$tag" MARKET_INGEST_IMAGE_TAG="$ingest_tag" docker compose -p huseynovlar-terminal --env-file "$BASE/.env" \
    "${compose_files[@]}" "$@"
}

# ---------------------------------------------------------------------------
# 1. Validate NetBird private bind IP & new Docker Compose BEFORE touching live state
# ---------------------------------------------------------------------------
BIND_IP="$(read_env_var BACKEND_PRIVATE_BIND_IP "$BASE/.env")"
validate_private_bind_ip "$BIND_IP"

if [ -f "$BASE/docker-compose.yml" ]; then
  cp "$BASE/docker-compose.yml" "$TMP/prev-docker-compose.yml"
fi
if [ -f "$TMP/docker-compose.yml" ]; then
  cp "$TMP/docker-compose.yml" "$BASE/docker-compose.yml"
fi

if ! dc "$TAG" config >/dev/null; then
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

# ---------------------------------------------------------------------------
# 2. Load & verify new images are ready BEFORE stopping temporary proxy
# ---------------------------------------------------------------------------
docker load -i "$TMP/backend.tar"
docker load -i "$TMP/frontend.tar"
docker image inspect "huseynovlar-terminal-backend:$TAG" >/dev/null
docker image inspect "huseynovlar-terminal-frontend:$TAG" >/dev/null

docker network inspect exness_mt5_ingest >/dev/null 2>&1 || docker network create exness_mt5_ingest --internal

PREV="$(cat "$BASE/current_tag" 2>/dev/null || true)"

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
# 4. Apply new backend configuration & verify /healthz via NetBird private IP
# ---------------------------------------------------------------------------
verify_private_ingest() {
  local attempt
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
  return 0
}

rollback_deploy() {
  echo "Deploy of $TAG FAILED — initiating rollback" >&2
  dc "$TAG" logs --tail 40 backend market-ingest >&2 || true
  if [ -f "$TMP/prev-docker-compose.yml" ]; then
    cp "$TMP/prev-docker-compose.yml" "$BASE/docker-compose.yml"
  fi
  if [ -n "$PREV" ]; then
    echo "Rolling back stack to $PREV" >&2
    dc "$PREV" up -d --remove-orphans --wait --wait-timeout 150 || true
  fi
  if [ "$PROXY_WAS_ACTIVE" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
    echo "Restoring temporary $PROXY_SOCKET after rollback" >&2
    run_privileged systemctl start "$PROXY_SOCKET" || true
  fi
}

if dc "$TAG" up -d --remove-orphans --wait --wait-timeout 150 && verify_private_ingest; then
  echo "$PREV" > "$BASE/previous_tag"
  echo "$TAG" > "$BASE/current_tag"
  echo "$INGEST_TAG" > "$MARKET_INGEST_TAG_FILE"
  [ -f "$TMP/market_ingest.sha256" ] && cp "$TMP/market_ingest.sha256" "$MARKET_INGEST_HASH_FILE"
  echo "Deployed huseynovlar-terminal:$TAG (backend=http://${BIND_IP}:8000/healthz, ingest=http://${BIND_IP}:8001/readyz, market-ingest=$INGEST_TAG)"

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
        echo "WARN: Deployed cleanly, but automatic removal of temporary proxy files requires root. Run once on MAIN:" >&2
        echo "  sudo systemctl disable --now $PROXY_SOCKET $PROXY_SERVICE; sudo rm -f /etc/systemd/system/$PROXY_SOCKET /etc/systemd/system/$PROXY_SERVICE /usr/local/bin/terminal-ingest-proxy && sudo systemctl daemon-reload" >&2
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

for repo in huseynovlar-terminal-backend huseynovlar-terminal-frontend; do
  docker images "$repo" --format '{{.Tag}}' | tail -n +6 | while read -r t; do
    docker rmi "$repo:$t" >/dev/null 2>&1 || true
  done
done
