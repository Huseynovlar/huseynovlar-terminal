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
        idx = math.ceil((pct / 100.0) * len(ordered)) - 1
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
    """Thread-safe counters, gauges, and per-stage / per-lane latency histograms for MT5 Feeder V2."""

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
            "active_polls": 0,
            "background_polls": 0,
            "active_deadline_misses": 0,
            "dropped_events": 0,
            "spool_recovered_events": 0,
            "spool_rotations": 0,
        }
        self.gauges: dict[str, Any] = {
            "catalog_raw_count": 0,
            "catalog_selected_count": 0,
            "catalog_collision_count": 0,
            "catalog_subscription_failed_count": 0,
            "received_symbols_count": 0,
            "queue_depth": 0,
            "queue_oldest_age_ms": 0,
            "active_subscriptions_count": 0,
            "ipc_state": "DISCONNECTED",
            "capture_state": "IDLE",
            "last_successful_ipc_utc_ms": None,
        }
        self._received_symbols: set[str] = set()
        self.ipc_call_ms = LatencyHistogram()
        self.ipc_queue_wait_ms = LatencyHistogram()
        self.full_scan_ms = LatencyHistogram()
        self.capture_to_send_ms = LatencyHistogram()
        self.active_capture_to_send_ms = LatencyHistogram()
        self.background_capture_to_send_ms = LatencyHistogram()
        self.active_poll_interval_ms = LatencyHistogram()
        self.history_rpc_ms = LatencyHistogram()
        self.recovery_duration_ms = LatencyHistogram()

        # Per-queue-tier IPC latency histograms
        self.ipc_wait_by_tier: dict[str, LatencyHistogram] = {
            "ACTIVE_LIVE": LatencyHistogram(max_samples=4096),
            "DOM": LatencyHistogram(max_samples=2048),
            "BACKGROUND_LIVE": LatencyHistogram(max_samples=4096),
            "HISTORY": LatencyHistogram(max_samples=1024),
            "RECOVERY": LatencyHistogram(max_samples=512),
        }
        self.ipc_exec_by_tier: dict[str, LatencyHistogram] = {
            "ACTIVE_LIVE": LatencyHistogram(max_samples=4096),
            "DOM": LatencyHistogram(max_samples=2048),
            "BACKGROUND_LIVE": LatencyHistogram(max_samples=4096),
            "HISTORY": LatencyHistogram(max_samples=1024),
            "RECOVERY": LatencyHistogram(max_samples=512),
        }
        # Per-active-instrument telemetry snapshots (bounded to active set)
        self._active_instruments: dict[str, dict[str, Any]] = {}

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

    def observe_ipc_tier(self, tier: str, *, wait_ms: float, exec_ms: float) -> None:
        self.ipc_queue_wait_ms.observe(wait_ms)
        self.ipc_call_ms.observe(exec_ms)
        wait_h = self.ipc_wait_by_tier.get(tier)
        if wait_h is not None:
            wait_h.observe(wait_ms)
        exec_h = self.ipc_exec_by_tier.get(tier)
        if exec_h is not None:
            exec_h.observe(exec_ms)

    def update_active_instrument(
        self,
        instrument_id: str,
        *,
        actual_poll_interval_ms: float | None = None,
        deadline_missed: bool = False,
        source_time_utc_ms: int | None = None,
        capture_time_utc_ms: int | None = None,
        quote_age_ms: float | None = None,
        status: str | None = None,
    ) -> None:
        with self._lock:
            rec = self._active_instruments.get(instrument_id)
            if rec is None:
                rec = {
                    "instrument_id": instrument_id,
                    "polls": 0,
                    "deadline_misses": 0,
                    "last_poll_interval_ms": None,
                    "source_time_utc_ms": None,
                    "capture_time_utc_ms": None,
                    "quote_age_ms": None,
                    "status": "NO_NEW_TICKS",
                }
                self._active_instruments[instrument_id] = rec
            rec["polls"] += 1
            if deadline_missed:
                rec["deadline_misses"] += 1
            if actual_poll_interval_ms is not None:
                rec["last_poll_interval_ms"] = round(actual_poll_interval_ms, 2)
            if source_time_utc_ms is not None:
                rec["source_time_utc_ms"] = int(source_time_utc_ms)
            if capture_time_utc_ms is not None:
                rec["capture_time_utc_ms"] = int(capture_time_utc_ms)
            if quote_age_ms is not None:
                rec["quote_age_ms"] = round(quote_age_ms, 2)
            if status is not None:
                rec["status"] = status

    def prune_active_instruments(self, active_ids: set[str]) -> None:
        with self._lock:
            for iid in list(self._active_instruments.keys()):
                if iid not in active_ids:
                    self._active_instruments.pop(iid, None)
            self.gauges["active_subscriptions_count"] = len(active_ids)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            counters_copy = dict(self.counters)
            gauges_copy = dict(self.gauges)
            active_copy = {k: dict(v) for k, v in self._active_instruments.items()}
        return {
            "counters": counters_copy,
            "gauges": gauges_copy,
            "histograms": {
                "ipc_call_ms": self.ipc_call_ms.summary(),
                "ipc_queue_wait_ms": self.ipc_queue_wait_ms.summary(),
                "full_scan_ms": self.full_scan_ms.summary(),
                "capture_to_send_ms": self.capture_to_send_ms.summary(),
                "active_capture_to_send_ms": self.active_capture_to_send_ms.summary(),
                "background_capture_to_send_ms": self.background_capture_to_send_ms.summary(),
                "active_poll_interval_ms": self.active_poll_interval_ms.summary(),
                "history_rpc_ms": self.history_rpc_ms.summary(),
                "recovery_duration_ms": self.recovery_duration_ms.summary(),
            },
            "ipc_by_tier": {
                tier: {
                    "queue_wait": self.ipc_wait_by_tier[tier].summary(),
                    "exec": self.ipc_exec_by_tier[tier].summary(),
                }
                for tier in self.ipc_wait_by_tier
            },
            "active_instruments": active_copy,
        }
