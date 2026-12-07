"""Windowed Shadow Parity Reporter for Native MQL5 vs Python V2 (Supervisor stdout).

Compares identical source-time windows from both Python V2 and Native MQ5 shadow streams:
- Excludes initial warmup period so cold-start cursor differences never pollute parity metrics.
- Aligns both streams to their common overlapping source-time window minus a trailing edge guard
  so in-flight boundary ticks do not create false missing/extra counts.
- Tracks python/native/matched/missing/extra ticks, instrument_id mismatches, same-millisecond
  multiplicity parity, sequence gaps, rejected frames, native heartbeat metrics, and latency
  percentiles (p50, p95, p99, p99.9, max).
- Strictly bounded memory and bounded JSON report payload size for Supervisor stdout.
"""

from __future__ import annotations

import time
from collections import deque
from typing import Any

from .native.shadow_harness import (
    LatencySummary,
    LiveShadowComparator,
    compare_shadow_streams,
)


def _latency_dict(summary: LatencySummary) -> dict[str, Any]:
    def _r(val: float | None) -> float | None:
        return round(val, 3) if val is not None else None

    return {
        "sample_count": summary.sample_count,
        "min": _r(summary.min_ms),
        "p50": _r(summary.p50_ms),
        "p95": _r(summary.p95_ms),
        "p99": _r(summary.p99_ms),
        "p999": _r(summary.p999_ms),
        "max": _r(summary.max_ms),
    }


def _extract_source_ts_ms(ev: dict[str, Any]) -> int | None:
    raw = ev.get("source_time_ms_raw", ev.get("source_time_utc_ms", ev.get("ts_ms")))
    if raw is None:
        return None
    try:
        val = int(raw)
        return val if val > 0 else None
    except (TypeError, ValueError):
        return None


def _flatten_to_tick_frames(frames: list[dict[str, Any]]) -> list[tuple[int, dict[str, Any]]]:
    """Flatten tick_batch/tick frames into `(source_ts_ms, single_tick_frame)` pairs."""
    out: list[tuple[int, dict[str, Any]]] = []
    for frame in frames:
        ftype = str(frame.get("type") or "")
        if ftype == "tick_batch":
            sym = str(frame.get("broker_symbol") or frame.get("symbol") or "")
            inst_id = frame.get("instrument_id")
            for ev in frame.get("events") or []:
                if not isinstance(ev, dict):
                    continue
                ts = _extract_source_ts_ms(ev)
                if ts is None:
                    continue
                merged = dict(ev)
                if not merged.get("broker_symbol"):
                    merged["broker_symbol"] = sym
                if inst_id and not merged.get("instrument_id"):
                    merged["instrument_id"] = inst_id
                out.append((ts, {"type": "tick", "data": merged}))
        elif ftype == "tick":
            data = frame.get("data") if isinstance(frame.get("data"), dict) else frame
            ts = _extract_source_ts_ms(data)
            if ts is not None:
                out.append((ts, {"type": "tick", "data": dict(data)}))
    return out


class ShadowParityReporter:
    """Periodic bounded shadow parity reporter wrapping `LiveShadowComparator`."""

    def __init__(
        self,
        comparator: LiveShadowComparator | None = None,
        *,
        max_events_per_side: int = 16384,
        warmup_sec: float = 15.0,
        edge_guard_ms: int = 500,
        max_discrepancies: int = 10,
    ) -> None:
        self.comparator = comparator if comparator is not None else LiveShadowComparator(max_frames=max_events_per_side)
        self._max_events = max(64, int(max_events_per_side))
        self._warmup_ms = max(0, int(float(warmup_sec) * 1000.0))
        self._edge_guard_ms = max(0, int(edge_guard_ms))
        self._max_discrepancies = max(1, min(50, int(max_discrepancies)))

        self._python_ticks: deque[tuple[int, dict[str, Any]]] = deque(maxlen=self._max_events)
        self._native_ticks: deque[tuple[int, dict[str, Any]]] = deque(maxlen=self._max_events)

        self._first_py_ts_ms: int | None = None
        self._first_nat_ts_ms: int | None = None
        self._warmup_start_ms: int | None = None

        # Sequence gap counters
        self.python_gap_frames: int = 0
        self.native_gap_frames: int = 0
        self.native_seq_discontinuities: int = 0
        self._native_last_seq: dict[tuple[str, str], int] = {}
        self._max_seq_keys = 4096

    def _update_warmup_anchor(self) -> None:
        if self._warmup_start_ms is None and self._first_py_ts_ms is not None and self._first_nat_ts_ms is not None:
            self._warmup_start_ms = max(self._first_py_ts_ms, self._first_nat_ts_ms)

    def record_python_frame(self, frame: dict[str, Any]) -> None:
        ftype = str(frame.get("type") or "")
        if ftype == "gap":
            self.python_gap_frames += 1
            return
        if ftype not in ("tick_batch", "tick"):
            return
        self.comparator.record_python_frame(frame)
        for ts, tick_frame in _flatten_to_tick_frames([frame]):
            if self._first_py_ts_ms is None or ts < self._first_py_ts_ms:
                self._first_py_ts_ms = ts
            self._python_ticks.append((ts, tick_frame))
        self._update_warmup_anchor()

    def record_native_frame(self, frame: dict[str, Any]) -> None:
        ftype = str(frame.get("type") or "")
        if ftype == "gap":
            self.native_gap_frames += 1
            return
        if ftype not in ("tick_batch", "tick"):
            return
        self.comparator.record_native_frame(frame)

        # Detect native sequence discontinuities per (stream_epoch, instrument_id)
        if ftype == "tick_batch":
            epoch = str(frame.get("stream_epoch") or "")
            inst_id = str(frame.get("instrument_id") or "")
            if inst_id:
                key = (epoch, inst_id)
                prev_seq = self._native_last_seq.get(key)
                for ev in frame.get("events") or []:
                    if not isinstance(ev, dict):
                        continue
                    raw_seq = ev.get("seq")
                    if not isinstance(raw_seq, int):
                        continue
                    if prev_seq is not None and raw_seq > prev_seq + 1:
                        self.native_seq_discontinuities += 1
                    if prev_seq is None or raw_seq > prev_seq:
                        prev_seq = raw_seq
                if prev_seq is not None:
                    if key not in self._native_last_seq and len(self._native_last_seq) >= self._max_seq_keys:
                        self._native_last_seq.pop(next(iter(self._native_last_seq)))
                    self._native_last_seq[key] = prev_seq

        for ts, tick_frame in _flatten_to_tick_frames([frame]):
            if self._first_nat_ts_ms is None or ts < self._first_nat_ts_ms:
                self._first_nat_ts_ms = ts
            self._native_ticks.append((ts, tick_frame))
        self._update_warmup_anchor()

    def build_structured_report(
        self,
        *,
        rejected_frames: int = 0,
        native_heartbeat_metrics: dict[str, Any] | None = None,
        now_utc_ms: int | None = None,
    ) -> dict[str, Any]:
        """Build a bounded, aligned-window JSON-serializable Shadow Parity Report."""
        ts_now = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)

        # Also invoke underlying comparator.build_report() for full compatibility/sanity
        raw_full = self.comparator.build_report()

        py_all = list(self._python_ticks)
        nat_all = list(self._native_ticks)

        warmup_cutoff_ms = (
            (self._warmup_start_ms + self._warmup_ms) if self._warmup_start_ms is not None else None
        )

        if warmup_cutoff_ms is not None:
            py_post = [(ts, f) for ts, f in py_all if ts >= warmup_cutoff_ms]
            nat_post = [(ts, f) for ts, f in nat_all if ts >= warmup_cutoff_ms]
        else:
            py_post = []
            nat_post = []

        window_start_ms: int | None = None
        window_end_ms: int | None = None
        warmup_complete = False

        if py_post and nat_post:
            py_min = min(ts for ts, _ in py_post)
            py_max = max(ts for ts, _ in py_post)
            nat_min = min(ts for ts, _ in nat_post)
            nat_max = max(ts for ts, _ in nat_post)
            w_start = max(py_min, nat_min)
            w_end = min(py_max, nat_max) - self._edge_guard_ms
            if w_end >= w_start:
                window_start_ms = w_start
                window_end_ms = w_end
                warmup_complete = True

        if warmup_complete and window_start_ms is not None and window_end_ms is not None:
            py_aligned = [f for ts, f in py_post if window_start_ms <= ts <= window_end_ms]
            nat_aligned = [f for ts, f in nat_post if window_start_ms <= ts <= window_end_ms]
            rep = compare_shadow_streams(py_aligned, nat_aligned)
        else:
            rep = compare_shadow_streams([], [])

        # Same-millisecond multiplicity parity across aligned symbols
        mult_mismatches = 0
        max_mult_py = 0
        max_mult_nat = 0
        discrepancies: list[dict[str, Any]] = []

        for sym, sym_rep in rep.per_symbol.items():
            max_mult_py = max(max_mult_py, sym_rep.same_ms_max_multiplicity_python)
            max_mult_nat = max(max_mult_nat, sym_rep.same_ms_max_multiplicity_native)
            if sym_rep.same_ms_max_multiplicity_python != sym_rep.same_ms_max_multiplicity_native:
                mult_mismatches += 1
            if (
                sym_rep.missing_in_native > 0
                or sym_rep.extra_in_native > 0
                or not sym_rep.instrument_id_match
                or sym_rep.same_ms_max_multiplicity_python != sym_rep.same_ms_max_multiplicity_native
            ):
                discrepancies.append(
                    {
                        "symbol": sym,
                        "python_ticks": sym_rep.python_count,
                        "native_ticks": sym_rep.native_count,
                        "matched_ticks": sym_rep.matched_count,
                        "missing_ticks": sym_rep.missing_in_native,
                        "extra_ticks": sym_rep.extra_in_native,
                        "instrument_id_match": sym_rep.instrument_id_match,
                        "same_ms_max_python": sym_rep.same_ms_max_multiplicity_python,
                        "same_ms_max_native": sym_rep.same_ms_max_multiplicity_native,
                    }
                )

        discrepancies.sort(key=lambda d: (d["missing_ticks"] + d["extra_ticks"]), reverse=True)
        discrepancies = discrepancies[: self._max_discrepancies]

        # Bound native_heartbeat_metrics size so stdout log stays compact
        bounded_hb: dict[str, Any] = {}
        if isinstance(native_heartbeat_metrics, dict):
            for idx, (k, v) in enumerate(native_heartbeat_metrics.items()):
                if idx >= 32:
                    break
                if isinstance(v, (int, float, str, bool)) or v is None:
                    bounded_hb[str(k)] = v

        return {
            "event": "shadow_parity_report",
            "ts_utc_ms": ts_now,
            "warmup_complete": warmup_complete,
            "warmup_sec": round(self._warmup_ms / 1000.0, 2),
            "edge_guard_ms": self._edge_guard_ms,
            "window_start_ms": window_start_ms,
            "window_end_ms": window_end_ms,
            "window_duration_ms": (
                (window_end_ms - window_start_ms)
                if (window_start_ms is not None and window_end_ms is not None)
                else 0
            ),
            "buffered_python_ticks": len(py_all),
            "buffered_native_ticks": len(nat_all),
            "raw_comparator_python_ticks": raw_full.python_total_events,
            "raw_comparator_native_ticks": raw_full.native_total_events,
            "python_ticks": rep.python_total_events,
            "native_ticks": rep.native_total_events,
            "matched_ticks": rep.matched_events,
            "missing_ticks": rep.missing_in_native,
            "extra_ticks": rep.extra_in_native,
            "instrument_id_mismatches": rep.instrument_id_mismatches,
            "same_ms_multiplicity": {
                "symbols_compared": len(rep.per_symbol),
                "parity_mismatches": mult_mismatches,
                "max_python": max_mult_py,
                "max_native": max_mult_nat,
            },
            "sequence_gaps": {
                "python_gap_frames": self.python_gap_frames,
                "native_gap_frames": self.native_gap_frames,
                "native_seq_discontinuities": self.native_seq_discontinuities,
            },
            "rejected_frames": int(rejected_frames),
            "native_heartbeat_metrics": bounded_hb,
            "latency_ms": {
                "python": _latency_dict(rep.python_capture_lag),
                "native": _latency_dict(rep.native_capture_lag),
            },
            "top_discrepancies": discrepancies,
        }
