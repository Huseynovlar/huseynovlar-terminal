#!/usr/bin/env bash
# Fix `github-runner` container auto-start after host reboot (replaces `sleep infinity`
# with `deploy/github-runner/entrypoint.sh` -> `exec ./run.sh` while preserving
# existing runner registration, volumes, env, and Docker networks).
#
# Usage:
#   bash deploy/scripts/fix-github-runner-autostart.sh --status
#   bash deploy/scripts/fix-github-runner-autostart.sh --apply
set -euo pipefail

CONTAINER="${GITHUB_RUNNER_CONTAINER:-github-runner}"
MODE="${1:---status}"
SOCK_OPT="${2:-keep}"
RUNNER_DNS="${RUNNER_DNS:-1.1.1.1,8.8.8.8}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENTRYPOINT_SRC="${SCRIPT_DIR}/../github-runner/entrypoint.sh"
ENTRYPOINT_HOST="/opt/huseynovlar-terminal/github-runner-entrypoint.sh"

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "ERROR: Container '$CONTAINER' not found." >&2
  exit 1
fi

case "$MODE" in
  --status)
    echo "=== $CONTAINER current config ==="
    docker inspect "$CONTAINER" --format 'Image: {{.Config.Image}}
Status: {{.State.Status}}
RestartPolicy: {{.HostConfig.RestartPolicy.Name}}
Privileged: {{.HostConfig.Privileged}}
Dns: {{json .HostConfig.Dns}}
Entrypoint: {{json .Config.Entrypoint}}
Cmd: {{json .Config.Cmd}}
User: {{.Config.User}}
Mounts: {{range .Mounts}}{{.Source}}->{{.Destination}} {{end}}
Networks: {{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
    if docker inspect "$CONTAINER" --format '{{range .Mounts}}{{.Destination}} {{end}}' | grep -q '/var/run/docker.sock'; then
      echo "DockerSocketMounted: yes (self-hosted fallback capable)"
    else
      echo "DockerSocketMounted: no (hardened hybrid mode — zero host Docker access)"
    fi
    echo "=== Runner.Listener processes inside $CONTAINER ==="
    LISTENER_CNT="$(docker exec "$CONTAINER" pgrep -fc 'Runner\.Listener' 2>/dev/null || echo 0)"
    echo "Container Runner.Listener count: $LISTENER_CNT"
    docker exec "$CONTAINER" ps -eo pid,ppid,etime,cmd 2>/dev/null | grep -E 'Runner\.(Listener|Worker)|run\.sh|sleep' | grep -v grep || true
    echo "=== Host-wide Runner.Listener / systemd duplicate check ==="
    HOST_LISTENERS="$(pgrep -fc 'Runner\.Listener' 2>/dev/null || echo 0)"
    echo "Host total Runner.Listener count (including containers): $HOST_LISTENERS"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl list-units --type=service --all 'actions.runner.*' --no-pager 2>/dev/null || true
    fi
    ;;

  --apply)
    if [ ! -f "$ENTRYPOINT_SRC" ]; then
      echo "ERROR: Missing $ENTRYPOINT_SRC" >&2
      exit 1
    fi
    # Guard against a second conflicting host systemd runner service
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet 'actions.runner.*' 2>/dev/null; then
      echo "ERROR: An active host systemd actions.runner.* service was detected. Stop/disable duplicate runner first." >&2
      exit 1
    fi
    install -m 0755 "$ENTRYPOINT_SRC" "$ENTRYPOINT_HOST"

    # Extract full container spec via python3 (stdlib only) to recreate cleanly without losing registration
    python3 - "$CONTAINER" "$ENTRYPOINT_HOST" "$SOCK_OPT" "$RUNNER_DNS" << 'PYEOF'
import json, subprocess, sys

cname, ep_host, sock_opt, dns_csv = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
info = json.loads(subprocess.check_output(["docker", "inspect", cname], text=True))[0]
cfg = info["Config"]
hc = info["HostConfig"]
nets = list((info.get("NetworkSettings", {}).get("Networks") or {}).keys())

cmd = ["docker", "run", "-d", "--name", cname, "--restart", "unless-stopped"]
dns_servers = [d.strip() for d in dns_csv.split(",") if d.strip()] or list(hc.get("Dns") or [])
for d in dns_servers:
    cmd += ["--dns", d]
if cfg.get("User"):
    cmd += ["--user", cfg["User"]]
if cfg.get("WorkingDir"):
    cmd += ["-w", cfg["WorkingDir"]]
if hc.get("Privileged") and sock_opt != "--hybrid-no-docker-sock":
    cmd += ["--privileged"]
for grp in (hc.get("GroupAdd") or []):
    if sock_opt == "--hybrid-no-docker-sock" and str(grp).lower() in ("docker", "999", "998"):
        continue
    cmd += ["--group-add", grp]
envs = list(cfg.get("Env") or [])
if not any(e.startswith("RUNNER_ALLOW_RUNASROOT=") for e in envs):
    envs.append("RUNNER_ALLOW_RUNASROOT=1")
for e in envs:
    cmd += ["-e", e]
has_sock = False
for m in (info.get("Mounts") or []):
    src = m.get("Source") or m.get("Name")
    dst = m.get("Destination")
    if not src or not dst or dst == "/usr/local/bin/runner-autostart.sh":
        continue
    if dst == "/var/run/docker.sock":
        if sock_opt == "--hybrid-no-docker-sock":
            continue
        has_sock = True
    ro = ":ro" if not m.get("RW", True) else ""
    cmd += ["-v", f"{src}:{dst}{ro}"]
if sock_opt == "--with-docker-sock" and not has_sock:
    cmd += ["-v", "/var/run/docker.sock:/var/run/docker.sock"]
cmd += ["-v", f"{ep_host}:/usr/local/bin/runner-autostart.sh:ro"]
if nets:
    cmd += ["--network", nets[0]]
cmd += ["--entrypoint", "/usr/local/bin/runner-autostart.sh", cfg["Image"]]

print(f"Stopping & recreating container with persistent auto-start entrypoint (sock_opt={sock_opt})...")
subprocess.check_call(["docker", "rm", "-f", cname])
subprocess.check_call(cmd)
for extra_net in nets[1:]:
    subprocess.check_call(["docker", "network", "connect", extra_net, cname])
print(f"[OK] {cname} recreated with restart=unless-stopped and auto-start entrypoint (sock_opt={sock_opt}).")
PYEOF
    sleep 4
    LISTENER_CNT="$(docker exec "$CONTAINER" pgrep -fc 'Runner\.Listener' 2>/dev/null || echo 0)"
    echo "Verified Runner.Listener count inside $CONTAINER: $LISTENER_CNT"
    if [ "$LISTENER_CNT" -ne 1 ]; then
      echo "WARN: Expected exactly 1 Runner.Listener inside $CONTAINER, found $LISTENER_CNT" >&2
    fi
    docker logs --tail 15 "$CONTAINER" || true
    ;;

  *)
    echo "Usage: $0 [--status | --apply [--hybrid-no-docker-sock|--with-docker-sock]]" >&2
    exit 2
    ;;
esac
