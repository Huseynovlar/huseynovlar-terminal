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
    """Periodic bounded shadow parity reporter with per-symbol watermarks, closed intervals & paired latency (v2.11)."""

    def __init__(
        self,
        comparator: LiveShadowComparator | None = None,
        *,
        max_events_per_side: int = 65536,
        warmup_sec: float = 15.0,
        edge_guard_ms: int = 5000,
        max_discrepancies: int = 10,
    ) -> None:
        self.comparator = comparator if comparator is not None else LiveShadowComparator(max_frames=max_events_per_side)
        self._max_events = max(64, int(max_events_per_side))
        self._warmup_ms = max(0, int(float(warmup_sec) * 1000.0))
        self._edge_guard_ms = max(0, int(edge_guard_ms))
        self._max_discrepancies = max(1, min(50, int(max_discrepancies)))

        self._python_ticks: deque[tuple[int, str, dict[str, Any]]] = deque(maxlen=self._max_events)
        self._native_ticks: deque[tuple[int, str, dict[str, Any]]] = deque(maxlen=self._max_events)

        self._first_py_ts_ms: int | None = None
        self._first_nat_ts_ms: int | None = None
        self._warmup_start_ms: int | None = None
        self._native_ready_ts_ms: int | None = None

        # Pre-warmup ignored counters & interval/cumulative post-warmup tracking (v2.12)
        self.pre_warmup_ignored_python: int = 0
        self.pre_warmup_ignored_native: int = 0
        self._last_interval_end_by_sym: dict[str, int] = {}
        self._cum_python_ticks: int = 0
        self._cum_native_ticks: int = 0
        self._cum_matched_ticks: int = 0
        self._cum_missing_ticks: int = 0
        self._cum_extra_ticks: int = 0

        # Per-symbol watermarks, eviction & late-arrival tracking (v2.11)
        self._py_sym_max_ts: dict[str, int] = {}
        self._nat_sym_max_ts: dict[str, int] = {}
        self.evicted_python_ticks: int = 0
        self.evicted_native_ticks: int = 0
        self.late_arrivals_python: int = 0
        self.late_arrivals_native: int = 0
        self.active_native_epoch: str = ""
        self.native_epoch_changes: int = 0

        # Sequence gap counters
        self.python_gap_frames: int = 0
        self.native_gap_frames: int = 0
        self.native_seq_discontinuities: int = 0
        self._native_last_seq: dict[tuple[str, str], int] = {}
        self._max_seq_keys = 4096

    def mark_native_ready(self, ts_utc_ms: int | None = None) -> None:
        """Mark the exact UTC ms when Native handshake + catalog completed so pre-handshake ticks are excluded."""
        ready_ms = int(ts_utc_ms if ts_utc_ms is not None else time.time() * 1000)
        self._native_ready_ts_ms = ready_ms
        if self._warmup_start_ms is None or ready_ms > self._warmup_start_ms:
            self._warmup_start_ms = ready_ms

    def _update_warmup_anchor(self) -> None:
        if self._warmup_start_ms is None and self._first_py_ts_ms is not None and self._first_nat_ts_ms is not None:
            anchor = max(self._first_py_ts_ms, self._first_nat_ts_ms)
            if self._native_ready_ts_ms is not None:
                anchor = max(anchor, self._native_ready_ts_ms)
            self._warmup_start_ms = anchor

    def record_python_frame(self, frame: dict[str, Any]) -> None:
        ftype = str(frame.get("type") or "")
        if ftype == "gap":
            self.python_gap_frames += 1
            return
        if ftype not in ("tick_batch", "tick"):
            return
        self.comparator.record_python_frame(frame)
        for ts, tick_frame in _flatten_to_tick_frames([frame]):
            sym = str(tick_frame.get("data", {}).get("broker_symbol") or "")
            if self._first_py_ts_ms is None or ts < self._first_py_ts_ms:
                self._first_py_ts_ms = ts
            prev_max = self._py_sym_max_ts.get(sym)
            if prev_max is not None and ts < prev_max:
                self.late_arrivals_python += 1
            elif prev_max is None or ts > prev_max:
                self._py_sym_max_ts[sym] = ts
            if len(self._python_ticks) == self._max_events:
                self.evicted_python_ticks += 1
            self._python_ticks.append((ts, sym, tick_frame))
        self._update_warmup_anchor()

    def record_native_frame(self, frame: dict[str, Any]) -> None:
        ftype = str(frame.get("type") or "")
        if ftype == "gap":
            self.native_gap_frames += 1
            return
        if ftype not in ("tick_batch", "tick"):
            return
        self.comparator.record_native_frame(frame)

        epoch = str(frame.get("stream_epoch") or "")
        if epoch and epoch != self.active_native_epoch:
            if self.active_native_epoch:
                self.native_epoch_changes += 1
            self.active_native_epoch = epoch

        # Detect native sequence discontinuities per (stream_epoch, instrument_id)
        if ftype == "tick_batch":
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
            sym = str(tick_frame.get("data", {}).get("broker_symbol") or "")
            if self._first_nat_ts_ms is None or ts < self._first_nat_ts_ms:
                self._first_nat_ts_ms = ts
            prev_max = self._nat_sym_max_ts.get(sym)
            if prev_max is not None and ts < prev_max:
                self.late_arrivals_native += 1
            elif prev_max is None or ts > prev_max:
                self._nat_sym_max_ts[sym] = ts
            if len(self._native_ticks) == self._max_events:
                self.evicted_native_ticks += 1
            self._native_ticks.append((ts, sym, tick_frame))
        self._update_warmup_anchor()

    def build_structured_report(
        self,
        *,
        rejected_frames: int = 0,
        native_heartbeat_metrics: dict[str, Any] | None = None,
        now_utc_ms: int | None = None,
        advance_interval: bool = False,
    ) -> dict[str, Any]:
        """Build a bounded, per-symbol closed-interval JSON-serializable Shadow Parity Report (v2.12)."""
        ts_now = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)

        raw_full = self.comparator.build_report()

        py_all = list(self._python_ticks)
        nat_all = list(self._native_ticks)

        warmup_anchor = self._warmup_start_ms
        if self._native_ready_ts_ms is not None:
            warmup_anchor = (
                max(warmup_anchor, self._native_ready_ts_ms) if warmup_anchor is not None else self._native_ready_ts_ms
            )
        warmup_cutoff_ms = (warmup_anchor + self._warmup_ms) if warmup_anchor is not None else None

        if warmup_cutoff_ms is not None:
            py_post = [(ts, sym, f) for ts, sym, f in py_all if ts >= warmup_cutoff_ms]
            nat_post = [(ts, sym, f) for ts, sym, f in nat_all if ts >= warmup_cutoff_ms]
            pre_warmup_py = len(py_all) - len(py_post)
            pre_warmup_nat = len(nat_all) - len(nat_post)
        else:
            py_post = []
            nat_post = []
            pre_warmup_py = len(py_all)
            pre_warmup_nat = len(nat_all)
        self.pre_warmup_ignored_python = max(self.pre_warmup_ignored_python, pre_warmup_py)
        self.pre_warmup_ignored_native = max(self.pre_warmup_ignored_native, pre_warmup_nat)

        # Per-symbol closed intervals:
        # [max(py_min_s, nat_min_s, prev_interval_end+1), min(py_max_s, nat_max_s) - edge_guard_ms]
        py_sym_bounds: dict[str, list[int]] = {}
        nat_sym_bounds: dict[str, list[int]] = {}
        for ts, sym, _ in py_post:
            b = py_sym_bounds.get(sym)
            if b is None:
                py_sym_bounds[sym] = [ts, ts]
            else:
                b[0] = min(b[0], ts)
                b[1] = max(b[1], ts)
        for ts, sym, _ in nat_post:
            b = nat_sym_bounds.get(sym)
            if b is None:
                nat_sym_bounds[sym] = [ts, ts]
            else:
                b[0] = min(b[0], ts)
                b[1] = max(b[1], ts)

        closed_windows: dict[str, tuple[int, int]] = {}
        interval_windows: dict[str, tuple[int, int]] = {}
        for sym in set(py_sym_bounds.keys()) & set(nat_sym_bounds.keys()):
            w_s = max(py_sym_bounds[sym][0], nat_sym_bounds[sym][0])
            w_e = min(py_sym_bounds[sym][1], nat_sym_bounds[sym][1]) - self._edge_guard_ms
            if w_e >= w_s:
                closed_windows[sym] = (w_s, w_e)
                prev_end = self._last_interval_end_by_sym.get(sym)
                iv_s = max(w_s, prev_end + 1) if prev_end is not None else w_s
                if w_e >= iv_s:
                    interval_windows[sym] = (iv_s, w_e)

        window_start_ms: int | None = None
        window_end_ms: int | None = None
        warmup_complete = bool(closed_windows)
        pending_python_ticks = 0
        pending_native_ticks = 0

        if warmup_complete:
            window_start_ms = min(w[0] for w in closed_windows.values())
            window_end_ms = max(w[1] for w in closed_windows.values())
            py_aligned: list[dict[str, Any]] = []
            nat_aligned: list[dict[str, Any]] = []
            py_iv_aligned: list[dict[str, Any]] = []
            nat_iv_aligned: list[dict[str, Any]] = []
            for ts, sym, f in py_post:
                cw = closed_windows.get(sym)
                if cw is None:
                    pending_python_ticks += 1
                elif cw[0] <= ts <= cw[1]:
                    py_aligned.append(f)
                    iv = interval_windows.get(sym)
                    if iv is not None and iv[0] <= ts <= iv[1]:
                        py_iv_aligned.append(f)
                elif ts > cw[1]:
                    pending_python_ticks += 1
            for ts, sym, f in nat_post:
                cw = closed_windows.get(sym)
                if cw is None:
                    pending_native_ticks += 1
                elif cw[0] <= ts <= cw[1]:
                    nat_aligned.append(f)
                    iv = interval_windows.get(sym)
                    if iv is not None and iv[0] <= ts <= iv[1]:
                        nat_iv_aligned.append(f)
                elif ts > cw[1]:
                    pending_native_ticks += 1
            rep = compare_shadow_streams(py_aligned, nat_aligned)
            iv_rep = (
                compare_shadow_streams(py_iv_aligned, nat_iv_aligned)
                if interval_windows
                else compare_shadow_streams([], [])
            )
            if advance_interval and interval_windows:
                self._cum_python_ticks += iv_rep.python_total_events
                self._cum_native_ticks += iv_rep.native_total_events
                self._cum_matched_ticks += iv_rep.matched_events
                self._cum_missing_ticks += iv_rep.missing_in_native
                self._cum_extra_ticks += iv_rep.extra_in_native
                for sym, (_iv_s, iv_e) in interval_windows.items():
                    self._last_interval_end_by_sym[sym] = iv_e
        else:
            pending_python_ticks = len(py_post)
            pending_native_ticks = len(nat_post)
            rep = compare_shadow_streams([], [])
            iv_rep = rep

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

        bounded_hb: dict[str, Any] = {}
        if isinstance(native_heartbeat_metrics, dict):
            for idx, (k, v) in enumerate(native_heartbeat_metrics.items()):
                if idx >= 32:
                    break
                if isinstance(v, (int, float, str, bool)) or v is None:
                    bounded_hb[str(k)] = v

        def _parity_pct(matched: int, py_total: int) -> float | None:
            if py_total <= 0:
                return None
            return round((matched / py_total) * 100.0, 4)

        cum_py = self._cum_python_ticks if self._cum_python_ticks > 0 else rep.python_total_events
        cum_nat = self._cum_native_ticks if self._cum_python_ticks > 0 else rep.native_total_events
        cum_matched = self._cum_matched_ticks if self._cum_python_ticks > 0 else rep.matched_events
        cum_missing = self._cum_missing_ticks if self._cum_python_ticks > 0 else rep.missing_in_native
        cum_extra = self._cum_extra_ticks if self._cum_python_ticks > 0 else rep.extra_in_native

        return {
            "event": "shadow_parity_report",
            "ts_utc_ms": ts_now,
            "warmup_complete": warmup_complete,
            "warmup_sec": round(self._warmup_ms / 1000.0, 2),
            "edge_guard_ms": self._edge_guard_ms,
            "pre_warmup_ignored_python": self.pre_warmup_ignored_python,
            "pre_warmup_ignored_native": self.pre_warmup_ignored_native,
            "window_start_ms": window_start_ms,
            "window_end_ms": window_end_ms,
            "window_duration_ms": (
                (window_end_ms - window_start_ms)
                if (window_start_ms is not None and window_end_ms is not None)
                else 0
            ),
            "per_symbol_closed_windows": len(closed_windows),
            "active_native_epoch": self.active_native_epoch,
            "native_epoch_changes": self.native_epoch_changes,
            "buffered_python_ticks": len(py_all),
            "buffered_native_ticks": len(nat_all),
            "pending_python_ticks": pending_python_ticks,
            "pending_native_ticks": pending_native_ticks,
            "evicted_python_ticks": self.evicted_python_ticks,
            "evicted_native_ticks": self.evicted_native_ticks,
            "late_arrivals_python": self.late_arrivals_python,
            "late_arrivals_native": self.late_arrivals_native,
            "raw_comparator_python_ticks": raw_full.python_total_events,
            "raw_comparator_native_ticks": raw_full.native_total_events,
            "python_ticks": rep.python_total_events,
            "native_ticks": rep.native_total_events,
            "matched_ticks": rep.matched_events,
            "missing_ticks": rep.missing_in_native,
            "extra_ticks": rep.extra_in_native,
            "interval_parity": {
                "python_ticks": iv_rep.python_total_events,
                "native_ticks": iv_rep.native_total_events,
                "matched_ticks": iv_rep.matched_events,
                "missing_ticks": iv_rep.missing_in_native,
                "extra_ticks": iv_rep.extra_in_native,
                "parity_pct": _parity_pct(iv_rep.matched_events, iv_rep.python_total_events),
            },
            "cumulative_post_warmup_parity": {
                "python_ticks": cum_py,
                "native_ticks": cum_nat,
                "matched_ticks": cum_matched,
                "missing_ticks": cum_missing,
                "extra_ticks": cum_extra,
                "parity_pct": _parity_pct(cum_matched, cum_py),
            },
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
            "clock_skew_diagnostics": rep.clock_skew,
            "latency_ms": {
                "python": _latency_dict(rep.python_capture_lag),
                "native": _latency_dict(rep.native_capture_lag),
                "native_recovery": _latency_dict(rep.native_recovery_lag),
                "paired_native_minus_python": _latency_dict(rep.paired_native_minus_python_ms),
            },
            "stage_latencies_ms": {k: _latency_dict(v) for k, v in rep.stage_latencies_ms.items()},
            "top_discrepancies": discrepancies,
        }
