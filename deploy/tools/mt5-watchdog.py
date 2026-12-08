#!/usr/bin/env python3
"""Huseynovlar Terminal — Standalone MT5 Watchdog (Section 8.1).

Monitors ONLY local MT5 Docker containers via Terminal Read-Only API Token
(e.g. TERMINAL_API_URL=http://<BACKEND_PRIVATE_BIND_IP>:8000/api/v1 over NetBird) and
performs safe anti-flapping restarts (max 2/hour) when heartbeats stall outside
weekend close.

Safety guarantees:
  - API unavailability / Connection refused / 5xx / timeout is NEVER treated as
    evidence of an MT5 crash (stale strike counters are reset instead).
  - Remote Docker nodes (is_remote=true or node_id != "local") and containers
    absent from the local Docker daemon are NEVER restarted locally.
  - Requires consecutive stale poll cycles (WATCHDOG_STALE_STRIKES, default 2)
    so a normal backend deploy or momentary telemetry drop never restarts MT5.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import UTC, datetime


def _resolve_terminal_api() -> str:
    explicit = os.environ.get("TERMINAL_API_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    bind_ip = os.environ.get("BACKEND_PRIVATE_BIND_IP", "").strip()
    if bind_ip and bind_ip not in ("0.0.0.0", "::", "*"):
        port = os.environ.get("BACKEND_PORT", "8000").strip() or "8000"
        return f"http://{bind_ip}:{port}/api/v1"
    return "https://terminal.huseynovlar.org/api/v1"


TERMINAL_API = _resolve_terminal_api()
API_TOKEN = os.environ.get("TERMINAL_RO_TOKEN", "").strip()
THRESHOLD_SEC = int(os.environ.get("WATCHDOG_THRESHOLD_SEC", "180"))
POLL_INTERVAL_SEC = int(os.environ.get("WATCHDOG_POLL_SEC", "60"))
MIN_COOLDOWN_SEC = int(os.environ.get("WATCHDOG_COOLDOWN_SEC", "600"))
STALE_STRIKES_REQUIRED = max(1, int(os.environ.get("WATCHDOG_STALE_STRIKES", "2")))
MAX_RESTARTS_PER_HOUR = 2

_restarts: dict[str, list[float]] = {}
_stale_strikes: dict[str, int] = {}


def is_weekend_closed() -> bool:
    now = datetime.now(UTC)
    wd = now.weekday()
    return wd == 5 or (wd == 4 and now.hour >= 22) or (wd == 6 and now.hour < 22)


def can_restart(cname: str) -> bool:
    now = time.monotonic()
    recent = [t for t in _restarts.get(cname, []) if now - t < 3600]
    _restarts[cname] = recent
    if len(recent) >= MAX_RESTARTS_PER_HOUR:
        return False
    return not (recent and (now - recent[-1]) < MIN_COOLDOWN_SEC)


def _healthz_url(api_url: str) -> str:
    parsed = urllib.parse.urlsplit(api_url)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, "/healthz", "", ""))


def check_backend_health() -> bool:
    """Return True only if the Terminal backend /healthz responds HTTP 200."""
    req = urllib.request.Request(_healthz_url(TERMINAL_API))
    with urllib.request.urlopen(req, timeout=5) as resp:
        return 200 <= getattr(resp, "status", 200) < 300


def fetch_json(path: str) -> list[dict]:
    req = urllib.request.Request(f"{TERMINAL_API}{path}", headers={"Authorization": f"Bearer {API_TOKEN}"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data if isinstance(data, list) else []


def is_remote_container(container: dict) -> bool:
    """Strictly identify remote Docker containers so they are never restarted locally."""
    if container.get("is_remote"):
        return True
    node_id = str(container.get("node_id") or "local").strip().lower()
    if node_id not in ("", "local"):
        return True
    node_host = str(container.get("node_host") or "").strip().lower()
    return bool(node_host and node_host not in ("local", "localhost", "127.0.0.1"))


def list_local_docker_containers() -> set[str] | None:
    """Query local Docker daemon for running container names. Returns None if Docker is unavailable."""
    try:
        res = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if res.returncode != 0:
            return None
        return {line.strip() for line in res.stdout.splitlines() if line.strip()}
    except Exception:
        return None


def run_once() -> None:
    if is_weekend_closed():
        _stale_strikes.clear()
        return
    if not API_TOKEN:
        print("[mt5-watchdog] TERMINAL_RO_TOKEN is not set", file=sys.stderr)
        return

    try:
        if not check_backend_health():
            print("[mt5-watchdog] Backend /healthz unhealthy — skipping cycle (not restarting MT5)", file=sys.stderr)
            _stale_strikes.clear()
            return
        containers = fetch_json("/ops/containers")
        accounts = fetch_json("/accounts?env=all")
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        # API unavailability / Connection refused / backend deploy is NEVER proof of MT5 failure.
        print(
            f"[mt5-watchdog] Backend API unavailable ({type(exc).__name__}: {exc}) — skipping cycle, MT5 untouched",
            file=sys.stderr,
        )
        _stale_strikes.clear()
        return

    local_containers = list_local_docker_containers()
    if local_containers is None:
        print("[mt5-watchdog] Local Docker daemon unavailable — skipping cycle", file=sys.stderr)
        return

    now = datetime.now(UTC)
    acc_by_cid: dict[str, list[dict]] = {}
    for acc in accounts:
        cid = acc.get("container_id")
        if cid:
            acc_by_cid.setdefault(cid, []).append(acc)

    for c in containers:
        if not c.get("auto_heal_enabled"):
            continue
        if is_remote_container(c):
            continue
        if str(c.get("state") or "").lower() != "running":
            continue
        cname = str(c.get("container_name") or c.get("name") or "").strip()
        if not cname or cname not in local_containers:
            # Never attempt to restart a container that does not exist on the local Docker daemon.
            continue

        cid = c.get("id")
        threshold = int(c.get("watchdog_threshold_sec") or THRESHOLD_SEC)
        stale = False
        for acc in acc_by_cid.get(cid, []):
            hb_raw = acc.get("last_heartbeat_at") or acc.get("last_seen_at")
            if not hb_raw:
                continue
            hb = datetime.fromisoformat(hb_raw.replace("Z", "+00:00"))
            if (now - hb).total_seconds() > threshold:
                stale = True
                break

        if not stale:
            _stale_strikes.pop(cname, None)
            continue

        strikes = _stale_strikes.get(cname, 0) + 1
        _stale_strikes[cname] = strikes
        if strikes < STALE_STRIKES_REQUIRED:
            print(
                f"[mt5-watchdog] Container {cname} stale "
                f"({strikes}/{STALE_STRIKES_REQUIRED}) — waiting for confirmation"
            )
            continue

        if can_restart(cname):
            print(f"[mt5-watchdog] Restarting local stale container {cname} (>{threshold}s without heartbeat)")
            subprocess.run(["docker", "restart", cname], check=False)
            _restarts.setdefault(cname, []).append(time.monotonic())
            _stale_strikes.pop(cname, None)


if __name__ == "__main__":
    print(
        f"[mt5-watchdog] Started polling {TERMINAL_API} "
        f"every {POLL_INTERVAL_SEC}s (strikes={STALE_STRIKES_REQUIRED})"
    )
    while True:
        try:
            run_once()
        except Exception as exc:
            print(f"[mt5-watchdog] Unexpected error: {exc}", file=sys.stderr)
        time.sleep(POLL_INTERVAL_SEC)
