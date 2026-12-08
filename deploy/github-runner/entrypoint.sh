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

# Wait briefly for Docker socket / network readiness after host reboot
for _ in $(seq 1 30); do
  if [ ! -S /var/run/docker.sock ] || docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "[github-runner] Starting registered runner in $RUNNER_DIR (auto-start enabled)..."
exec ./run.sh
