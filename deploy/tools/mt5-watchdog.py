#!/usr/bin/env python3
"""Huseynovlar Terminal — Standalone MT5 Watchdog (Section 8.1).

Monitors local MT5 Docker containers via Terminal Read-Only API Token and performs
safe anti-flapping restarts (max 2/hour) when heartbeats stall outside weekend close.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from datetime import UTC, datetime

TERMINAL_API = os.environ.get("TERMINAL_API_URL", "https://terminal.huseynovlar.org/api/v1").rstrip("/")
API_TOKEN = os.environ.get("TERMINAL_RO_TOKEN", "").strip()
THRESHOLD_SEC = int(os.environ.get("WATCHDOG_THRESHOLD_SEC", "180"))
POLL_INTERVAL_SEC = int(os.environ.get("WATCHDOG_POLL_SEC", "60"))
MAX_RESTARTS_PER_HOUR = 2

_restarts: dict[str, list[float]] = {}


def is_weekend_closed() -> bool:
    now = datetime.now(UTC)
    wd = now.weekday()
    return wd == 5 or (wd == 4 and now.hour >= 22) or (wd == 6 and now.hour < 22)


MIN_COOLDOWN_SEC = int(os.environ.get("WATCHDOG_COOLDOWN_SEC", "600"))


def can_restart(cname: str) -> bool:
    now = time.monotonic()
    recent = [t for t in _restarts.get(cname, []) if now - t < 3600]
    _restarts[cname] = recent
    if len(recent) >= MAX_RESTARTS_PER_HOUR:
        return False
    return not (recent and (now - recent[-1]) < MIN_COOLDOWN_SEC)


def fetch_json(path: str) -> list[dict]:
    req = urllib.request.Request(f"{TERMINAL_API}{path}", headers={"Authorization": f"Bearer {API_TOKEN}"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_once() -> None:
    if is_weekend_closed():
        return
    if not API_TOKEN:
        print("[mt5-watchdog] TERMINAL_RO_TOKEN is not set", file=sys.stderr)
        return
    containers = fetch_json("/ops/containers")
    accounts = fetch_json("/accounts?env=all")
    now = datetime.now(UTC)

    acc_by_cid: dict[str, list[dict]] = {}
    for acc in accounts:
        cid = acc.get("container_id")
        if cid:
            acc_by_cid.setdefault(cid, []).append(acc)

    for c in containers:
        if not c.get("auto_heal_enabled"):
            continue
        if c.get("is_remote"):
            continue
        if str(c.get("state") or "").lower() != "running":
            continue
        cname = c.get("container_name") or c.get("name")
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
        if stale and cname and can_restart(cname):
            print(f"[mt5-watchdog] Restarting stale container {cname} (>{threshold}s without heartbeat)")
            subprocess.run(["docker", "restart", cname], check=False)
            _restarts.setdefault(cname, []).append(time.monotonic())


if __name__ == "__main__":
    print(f"[mt5-watchdog] Started polling {TERMINAL_API} every {POLL_INTERVAL_SEC}s")
    while True:
        try:
            run_once()
        except Exception as exc:
            print(f"[mt5-watchdog] Error: {exc}", file=sys.stderr)
        time.sleep(POLL_INTERVAL_SEC)
