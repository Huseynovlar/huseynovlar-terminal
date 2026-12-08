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
import contextlib
import json
import math
import os
import signal
import subprocess
import sys
import threading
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


def _docker_stats_once(containers: list[str]) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    if not containers:
        return out
    try:
        res = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", *containers],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
        if res.returncode != 0:
            return out
        for line in res.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) == 3:
                out[parts[0].strip()] = {"cpu": parts[1].strip(), "mem": parts[2].strip()}
    except (OSError, subprocess.SubprocessError):
        return out
    return out


class _AsyncDockerStatsCollector:
    """Non-blocking background `docker stats` collector so sampling cadence never stalls on Docker CLI."""

    def __init__(self, containers: list[str], interval_sec: float = 5.0) -> None:
        self._containers = list(containers)
        self._interval = max(2.0, float(interval_sec))
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._latest: dict[str, dict[str, str]] = {}
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if not self._containers or self._thread is not None:
            return
        self._thread = threading.Thread(target=self._run, name="docker-stats-poller", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=1.5)

    def snapshot(self) -> dict[str, dict[str, str]]:
        with self._lock:
            return dict(self._latest)

    def _run(self) -> None:
        while not self._stop.is_set():
            stats = _docker_stats_once(self._containers)
            if stats:
                with self._lock:
                    self._latest = stats
            self._stop.wait(self._interval)


def _pct(values: list[float], q: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = min(len(s) - 1, max(0, math.ceil(q * len(s)) - 1))
    return round(s[idx], 3)


def _summarize_samples(samples: list[dict[str, Any]]) -> dict[str, Any]:
    def _extract(field: str, nested: str | None = None) -> list[float]:
        out: list[float] = []
        for s in samples:
            fs = s.get("feed_status") or {}
            val = (fs.get(nested) or {}).get(field) if nested else fs.get(field)
            if isinstance(val, (int, float)) and math.isfinite(float(val)):
                out.append(float(val))
        return out

    def _dist(vals: list[float]) -> dict[str, float | int | None]:
        return {
            "count": len(vals),
            "min": round(min(vals), 3) if vals else None,
            "p50": _pct(vals, 0.50),
            "p95": _pct(vals, 0.95),
            "p99": _pct(vals, 0.99),
            "max": round(max(vals), 3) if vals else None,
        }

    return {
        "ingest_p50_ms": _dist(_extract("latency_p50_ms")),
        "ingest_p95_ms": _dist(_extract("latency_p95_ms")),
        "ingest_p99_ms": _dist(_extract("latency_p99_ms")),
        "active_ingest_p95_ms": _dist(_extract("p95_ms", nested="active_ingest_latency")),
        "background_ingest_p95_ms": _dist(_extract("p95_ms", nested="background_ingest_latency")),
        "replay_ingest_p95_ms": _dist(_extract("p95_ms", nested="replay_ingest_latency")),
        "msg_per_sec": _dist(_extract("msg_per_sec")),
        "queue_depth": _dist(_extract("queue_depth")),
    }


def _sample_once(api_url: str, token: str, stats_collector: _AsyncDockerStatsCollector) -> dict[str, Any]:
    base = api_url.rstrip("/")
    status_url = f"{base}/api/v1/mt5-feed/status"
    try:
        feed = _fetch_json(status_url, token=token)
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        feed = {"error": f"{type(exc).__name__}: {exc}"}
    return {
        "ts_utc": datetime.now(UTC).isoformat(),
        "feed_status": feed,
        "containers": stats_collector.snapshot(),
    }


def _compare_reports(before_path: Path, after_path: Path) -> int:
    before = json.loads(before_path.read_text(encoding="utf-8"))
    after = json.loads(after_path.read_text(encoding="utf-8"))
    bf = (before.get("last_sample") or {}).get("feed_status") or before.get("feed_status") or {}
    af = (after.get("last_sample") or {}).get("feed_status") or after.get("feed_status") or {}

    def _get(doc: dict[str, Any], key: str, nested: str | None = None) -> Any:
        if nested:
            return (doc.get(nested) or {}).get(key)
        return doc.get(key)

    keys: list[tuple[str, str, str | None]] = [
        ("Diagnostic State", "diagnostic_state", None),
        ("Ingest p50 (ms)", "latency_p50_ms", None),
        ("Ingest p95 (ms)", "latency_p95_ms", None),
        ("Ingest p99 (ms)", "latency_p99_ms", None),
        ("Ingest p99.9 (ms)", "latency_p99_9_ms", None),
        ("Ingest max (ms)", "latency_max_ms", None),
        ("Active lane p95 (ms)", "p95_ms", "active_ingest_latency"),
        ("Background lane p95 (ms)", "p95_ms", "background_ingest_latency"),
        ("Replay lane samples", "samples", "replay_ingest_latency"),
        ("Source age p50 (ms)", "source_age_p50_ms", None),
        ("Source age p95 (ms)", "source_age_p95_ms", None),
        ("Source age p99 (ms)", "source_age_p99_ms", None),
        ("Msg/sec", "msg_per_sec", None),
        ("Queue depth", "queue_depth", None),
        ("Duplicate events", "duplicate_events", None),
        ("Gaps reported", "gaps_reported", None),
        ("Active priority count", "active_priority_count", None),
        ("Redis pub sent", "redis_publish_sent", "ws_hub_metrics"),
        ("Redis pub dropped", "redis_publish_dropped", "ws_hub_metrics"),
    ]
    print(f"{'Metric':<28} | {'Before / A':>14} | {'After / B':>14}")
    print("-" * 62)
    for label, k, nested in keys:
        print(f"{label:<28} | {_get(bf, k, nested)!s:>14} | {_get(af, k, nested)!s:>14}")
    return 0


def _read_network_env() -> dict[str, str]:
    out: dict[str, str] = {}
    net_env = Path(__file__).resolve().parents[1] / "network.env"
    if not net_env.is_file():
        return out
    for raw in net_env.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def _default_api_url() -> str:
    explicit = (os.environ.get("MARKET_INGEST_URL") or os.environ.get("MT5_FEEDER_API_URL") or "").strip()
    if explicit:
        return explicit.rstrip("/")
    net_env = _read_network_env()
    port = (os.environ.get("MARKET_INGEST_PORT") or net_env.get("MARKET_INGEST_PORT") or "8001").strip()
    bind_ip = (os.environ.get("BACKEND_PRIVATE_BIND_IP") or net_env.get("MAIN_NETBIRD_IP") or "").strip()
    if bind_ip and bind_ip not in ("0.0.0.0", "::", "*"):
        return f"http://{bind_ip}:{port}"
    return f"http://127.0.0.1:{port}"


def main() -> int:
    parser = argparse.ArgumentParser(description="Huseynovlar Market Data V2 Production Benchmark & Soak Tool")
    parser.add_argument(
        "--api-url",
        default=_default_api_url(),
        help="Market Ingest (:8001, default via MARKET_INGEST_URL or BACKEND_PRIVATE_BIND_IP) or Backend (:8000) base URL",
    )
    parser.add_argument("--token", default="", help="Optional Bearer token")
    parser.add_argument("--duration", type=int, default=60, help="Benchmark/soak duration in seconds (86400 for 24h)")
    parser.add_argument("--interval", type=int, default=5, help="Sampling interval in seconds")
    parser.add_argument("--out", default="", help="Output JSON report path (saved cleanly even on Ctrl+C / SIGTERM)")
    parser.add_argument("--jsonl", default="", help="Optional JSONL stream path for 24h soak")
    parser.add_argument(
        "--containers",
        default="mt5-market-feeder,terminal-backend,terminal-market-ingest",
        help="Comma-separated Docker container names for non-blocking CPU/RAM sampling",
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
        print(json.dumps(res, indent=2, default=str))
        return 0

    if args.compare:
        return _compare_reports(Path(args.compare[0]), Path(args.compare[1]))

    stop_requested = False

    def _on_signal(signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True
        print(f"\nSignal {signum} received — flushing intermediate report cleanly...", file=sys.stderr)

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    containers = [c.strip() for c in args.containers.split(",") if c.strip()]
    stats_collector = _AsyncDockerStatsCollector(containers, interval_sec=max(3.0, float(args.interval)))
    stats_collector.start()

    samples: list[dict[str, Any]] = []
    started = time.monotonic()
    end_mono = started + max(1, args.duration)

    try:
        with contextlib.ExitStack() as stack:
            jsonl_fh = stack.enter_context(Path(args.jsonl).open("a", encoding="utf-8")) if args.jsonl else None
            while not stop_requested:
                sample = _sample_once(args.api_url, args.token, stats_collector)
                samples.append(sample)
                if jsonl_fh is not None:
                    jsonl_fh.write(json.dumps(sample) + "\n")
                    jsonl_fh.flush()
                fs = sample["feed_status"]
                wh = fs.get("ws_hub_metrics") or {}
                print(
                    f"[{sample['ts_utc']}] state={fs.get('diagnostic_state')} "
                    f"p50={fs.get('latency_p50_ms')}ms p95={fs.get('latency_p95_ms')}ms "
                    f"p99={fs.get('latency_p99_ms')}ms rate={fs.get('msg_per_sec')}/s "
                    f"active={fs.get('active_priority_count')} q={fs.get('queue_depth')} "
                    f"redis_sent={wh.get('redis_publish_sent')} redis_drop={wh.get('redis_publish_dropped')} "
                    f"dup={fs.get('duplicate_events')} gaps={fs.get('gaps_reported')}"
                )
                if time.monotonic() >= end_mono or stop_requested:
                    break
                sleep_until = min(end_mono, time.monotonic() + max(1, args.interval))
                while not stop_requested and time.monotonic() < sleep_until:
                    time.sleep(min(0.25, max(0.0, sleep_until - time.monotonic())))
    finally:
        stats_collector.stop()
        report = {
            "api_url": args.api_url,
            "interrupted": stop_requested,
            "duration_sec": round(time.monotonic() - started, 2),
            "sample_count": len(samples),
            "summary": _summarize_samples(samples),
            "first_sample": samples[0] if samples else None,
            "last_sample": samples[-1] if samples else None,
        }
        if args.out:
            Path(args.out).write_text(json.dumps(report, indent=2), encoding="utf-8")
            print(f"Saved report ({len(samples)} samples, interrupted={stop_requested}) to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
