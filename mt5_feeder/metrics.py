"""Latency histograms and data-quality / transport counters for MT5 Feeder V2."""

from __future__ import annotations

import math
import threading
from collections import deque
from typing import Any


class LatencyHistogram:
    """Bounded thread-safe latency sample window reporting honest p50/p95/p99/p99.9 and sample count.

    Does NOT clamp negative values (clock offset / skew must remain observable).
    """

    def __init__(self, max_samples: int = 10_000) -> None:
        self._max_samples = max(16, int(max_samples))
        self._samples: deque[float] = deque(maxlen=self._max_samples)
        self._total_count = 0
        self._max_val: float | None = None
        self._min_val: float | None = None
        self._lock = threading.Lock()

    def observe(self, value_ms: float) -> None:
        if not math.isfinite(value_ms):
            return
        with self._lock:
            self._samples.append(float(value_ms))
            self._total_count += 1
            if self._max_val is None or value_ms > self._max_val:
                self._max_val = float(value_ms)
            if self._min_val is None or value_ms < self._min_val:
                self._min_val = float(value_ms)

    def _percentile(self, ordered: list[float], pct: float) -> float | None:
        if not ordered:
            return None
        idx = int(math.ceil((pct / 100.0) * len(ordered))) - 1
        idx = max(0, min(len(ordered) - 1, idx))
        return ordered[idx]

    def summary(self) -> dict[str, Any]:
        with self._lock:
            n_window = len(self._samples)
            total = self._total_count
            min_v = self._min_val
            max_v = self._max_val
            ordered = sorted(self._samples) if n_window else []
        return {
            "count": total,
            "window_samples": n_window,
            "min_ms": min_v,
            "p50_ms": self._percentile(ordered, 50.0),
            "p95_ms": self._percentile(ordered, 95.0),
            "p99_ms": self._percentile(ordered, 99.0),
            "p99_9_ms": self._percentile(ordered, 99.9),
            "max_ms": max_v,
        }


class FeederMetrics:
    """Thread-safe counters, gauges, and per-stage latency histograms for MT5 Feeder V2."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.counters: dict[str, int] = {
            "events_captured": 0,
            "events_durable": 0,
            "events_delivered": 0,
            "volume_only_events": 0,
            "crossed_or_invalid_events": 0,
            "gaps_detected": 0,
            "ambiguous_overlaps": 0,
            "duplicates_filtered": 0,
            "ipc_errors": 0,
            "ipc_reconnects": 0,
            "dom_snapshots_sent": 0,
            "history_incomplete_count": 0,
            "queue_overloaded_count": 0,
        }
        self.gauges: dict[str, Any] = {
            "catalog_raw_count": 0,
            "catalog_selected_count": 0,
            "catalog_collision_count": 0,
            "catalog_subscription_failed_count": 0,
            "received_symbols_count": 0,
            "queue_depth": 0,
            "queue_oldest_age_ms": 0,
            "ipc_state": "DISCONNECTED",
            "capture_state": "IDLE",
            "last_successful_ipc_utc_ms": None,
        }
        self._received_symbols: set[str] = set()
        self.ipc_call_ms = LatencyHistogram()
        self.full_scan_ms = LatencyHistogram()
        self.capture_to_send_ms = LatencyHistogram()
        self.history_rpc_ms = LatencyHistogram()

    def inc(self, name: str, delta: int = 1) -> None:
        with self._lock:
            self.counters[name] = self.counters.get(name, 0) + int(delta)

    def set_gauge(self, name: str, value: Any) -> None:
        with self._lock:
            self.gauges[name] = value

    def mark_symbol_received(self, instrument_id: str) -> None:
        with self._lock:
            self._received_symbols.add(instrument_id)
            self.gauges["received_symbols_count"] = len(self._received_symbols)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            counters_copy = dict(self.counters)
            gauges_copy = dict(self.gauges)
        return {
            "counters": counters_copy,
            "gauges": gauges_copy,
            "histograms": {
                "ipc_call_ms": self.ipc_call_ms.summary(),
                "full_scan_ms": self.full_scan_ms.summary(),
                "capture_to_send_ms": self.capture_to_send_ms.summary(),
                "history_rpc_ms": self.history_rpc_ms.summary(),
            },
        }
