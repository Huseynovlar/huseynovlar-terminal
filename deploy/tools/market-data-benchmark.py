#!/usr/bin/env python3
"""Huseynovlar Terminal — Non-Destructive Production Benchmark & Soak Tool (Spec Sections 11, 14).

Measures live production Market Data Engine V2 telemetry on huseynovlar-main:
  - Per-lane ingest & dispatch latency (p50, p95, p99, p99.9, max, samples)
  - Source age, msg/sec, queue depth, duplicate events, sequence gaps, diagnostic_state
  - Container CPU% and RAM usage (`docker stats --no-stream`)
  - Optional 24h soak mode (`--mode soak --interval 60 --duration 86400`)
  - Before/after JSON comparison table (`--compare before.json after.json`)
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime
from pathlib import Path
from typing import Any


def _fetch_json(url: str, token: str = "") -> dict[str, Any]:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=5) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data if isinstance(data, dict) else {}


def _docker_stats(containers: list[str]) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    try:
        res = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", *containers],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if res.returncode != 0:
            return out
        for line in res.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) == 3:
                out[parts[0].strip()] = {"cpu": parts[1].strip(), "mem": parts[2].strip()}
    except Exception:
        pass
    return out


def _sample_once(api_url: str, token: str, containers: list[str]) -> dict[str, Any]:
    base = api_url.rstrip("/")
    status_url = f"{base}/api/v1/mt5-feed/status"
    try:
        feed = _fetch_json(status_url, token=token)
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        feed = {"error": f"{type(exc).__name__}: {exc}"}
    return {
        "ts_utc": datetime.now(UTC).isoformat(),
        "feed_status": feed,
        "containers": _docker_stats(containers),
    }


def _compare_reports(before_path: Path, after_path: Path) -> int:
    before = json.loads(before_path.read_text(encoding="utf-8"))
    after = json.loads(after_path.read_text(encoding="utf-8"))
    bf = (before.get("last_sample") or {}).get("feed_status") or before.get("feed_status") or {}
    af = (after.get("last_sample") or {}).get("feed_status") or after.get("feed_status") or {}

    keys = [
        ("Diagnostic State", "diagnostic_state"),
        ("Ingest p50 (ms)", "latency_p50_ms"),
        ("Ingest p95 (ms)", "latency_p95_ms"),
        ("Ingest p99 (ms)", "latency_p99_ms"),
        ("Ingest p99.9 (ms)", "latency_p99_9_ms"),
        ("Ingest max (ms)", "latency_max_ms"),
        ("Source age p50 (ms)", "source_age_p50_ms"),
        ("Source age p95 (ms)", "source_age_p95_ms"),
        ("Source age p99 (ms)", "source_age_p99_ms"),
        ("Msg/sec", "msg_per_sec"),
        ("Queue depth", "queue_depth"),
        ("Duplicate events", "duplicate_events"),
        ("Gaps reported", "gaps_reported"),
        ("Active priority count", "active_priority_count"),
    ]
    print(f"{'Metric':<26} | {'Before':>14} | {'After':>14}")
    print("-" * 60)
    for label, k in keys:
        print(f"{label:<26} | {str(bf.get(k)):>14} | {str(af.get(k)):>14}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Huseynovlar Market Data V2 Production Benchmark & Soak Tool")
    parser.add_argument("--api-url", default="http://100.104.56.98:8000", help="Backend or market-ingest base URL")
    parser.add_argument("--token", default="", help="Optional Bearer token")
    parser.add_argument("--duration", type=int, default=60, help="Benchmark/soak duration in seconds (86400 for 24h)")
    parser.add_argument("--interval", type=int, default=5, help="Sampling interval in seconds")
    parser.add_argument("--out", default="", help="Output JSON report path")
    parser.add_argument("--jsonl", default="", help="Optional JSONL stream path for 24h soak")
    parser.add_argument(
        "--containers",
        default="mt5-market-feeder,terminal-backend,terminal-market-ingest",
        help="Comma-separated Docker container names for CPU/RAM sampling",
    )
    parser.add_argument("--compare", nargs=2, metavar=("BEFORE_JSON", "AFTER_JSON"), help="Compare two JSON reports")
    parser.add_argument(
        "--shadow-compare",
        nargs=2,
        metavar=("PYTHON_JSONL", "NATIVE_JSONL"),
        help="Compare Python Feeder vs Native MQL5 Shadow Mode tick JSONL logs",
    )
    args = parser.parse_args()

    if args.shadow_compare:
        repo_root = str(Path(__file__).resolve().parents[2])
        if repo_root not in sys.path:
            sys.path.insert(0, repo_root)
        from mt5_feeder.native.shadow_harness import compare_shadow_streams

        py_text = Path(args.shadow_compare[0]).read_text(encoding="utf-8")
        nat_text = Path(args.shadow_compare[1]).read_text(encoding="utf-8")
        py_rows = [json.loads(ln) for ln in py_text.splitlines() if ln.strip()]
        nat_rows = [json.loads(ln) for ln in nat_text.splitlines() if ln.strip()]
        res = compare_shadow_streams(py_rows, nat_rows)
        print(json.dumps(res, indent=2))
        return 0

    if args.compare:
        return _compare_reports(Path(args.compare[0]), Path(args.compare[1]))

    containers = [c.strip() for c in args.containers.split(",") if c.strip()]
    samples: list[dict[str, Any]] = []
    started = time.monotonic()
    end_mono = started + max(1, args.duration)

    import contextlib

    with contextlib.ExitStack() as stack:
        jsonl_fh = stack.enter_context(Path(args.jsonl).open("a", encoding="utf-8")) if args.jsonl else None
        while True:
            sample = _sample_once(args.api_url, args.token, containers)
            samples.append(sample)
            if jsonl_fh is not None:
                jsonl_fh.write(json.dumps(sample) + "\n")
                jsonl_fh.flush()
            fs = sample["feed_status"]
            print(
                f"[{sample['ts_utc']}] state={fs.get('diagnostic_state')} "
                f"p50={fs.get('latency_p50_ms')}ms p95={fs.get('latency_p95_ms')}ms "
                f"p99={fs.get('latency_p99_ms')}ms rate={fs.get('msg_per_sec')}/s "
                f"q={fs.get('queue_depth')} dup={fs.get('duplicate_events')} gaps={fs.get('gaps_reported')}"
            )
            if time.monotonic() >= end_mono:
                break
            time.sleep(max(1, args.interval))

    report = {
        "api_url": args.api_url,
        "duration_sec": round(time.monotonic() - started, 2),
        "sample_count": len(samples),
        "first_sample": samples[0] if samples else None,
        "last_sample": samples[-1] if samples else None,
    }
    if args.out:
        Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"Saved report to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
