#!/usr/bin/env bash
# Persistent auto-start entrypoint for self-hosted `github-runner` container.
# Preserves existing GitHub Actions registration (.runner / .credentials) across reboots
# instead of idling with `sleep infinity`.
set -euo pipefail

find_runner_dir() {
  local d
  for d in \
    "${RUNNER_WORKDIR:-}" \
    "/actions-runner" \
    "/home/runner/actions-runner" \
    "/runner" \
    "/opt/actions-runner" \
    "$(pwd)"; do
    if [ -n "$d" ] && [ -f "$d/run.sh" ] && [ -f "$d/.runner" ]; then
      printf '%s' "$d"
      return 0
    fi
  done
  return 1
}

RUNNER_DIR="$(find_runner_dir || true)"
if [ -z "$RUNNER_DIR" ]; then
  echo "ERROR: Could not find existing registered GitHub runner (.runner + run.sh)." >&2
  exit 1
fi

cd "$RUNNER_DIR"

# Prevent duplicate Runner.Listener processes inside the container
exec 9>"$RUNNER_DIR/.runner-autostart.lock"
if ! flock -n 9; then
  echo "ERROR: Another runner entrypoint instance already holds $RUNNER_DIR/.runner-autostart.lock" >&2
  exit 1
fi
if pgrep -f "Runner\.Listener" >/dev/null 2>&1; then
  echo "ERROR: Duplicate Runner.Listener process already running; refusing to start a second listener." >&2
  exit 1
fi

# Wait briefly for Docker socket ONLY if mounted (absent in hardened hybrid mode -> zero host Docker access)
if [ -S /var/run/docker.sock ]; then
  for _ in $(seq 1 30); do
    if docker info >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  echo "[github-runner] Starting registered runner in $RUNNER_DIR (docker_sock=present, self-hosted fallback capable)..."
else
  echo "[github-runner] Starting registered runner in $RUNNER_DIR (docker_sock=absent, hardened hybrid mode)..."
fi
exec ./run.sh
