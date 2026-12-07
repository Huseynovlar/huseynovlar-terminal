"""Experimental Shadow Comparison Harness for Native MQL5 vs Python V2 (WP5).

STATUS: EXPERIMENTAL · SHADOW-ONLY · DISABLED BY DEFAULT.

Compares two Protocol V2 event streams (e.g. `python_v2` baseline vs `native_shadow`
experimental adapter) recorded or replayed over the same broker session and reports:
- Per-instrument event count parity & missing/extra event counts
- Same-millisecond multiplicity parity (never deduplicating identical same-ms ticks)
- Raw field precision discrepancies (bid, ask, last, volume_integer, volume_real, flags)
- Capture latency distribution (p50, p95, p99, p99.9, max) without clamping negatives
"""

from __future__ import annotations

import json
import math
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

NATIVE_SHADOW_ENABLED_BY_DEFAULT = False


@dataclass(frozen=True)
class TickTupleKey:
    """Canonical raw-tick comparison key preserving multiplicity via Counter."""

    broker_symbol: str
    source_time_ms_raw: int | None
    bid: str | None
    ask: str | None
    last: str | None
    volume_integer: int | None
    volume_real: str | None
    flags: int | None


@dataclass
class LatencySummary:
    sample_count: int = 0
    min_ms: float | None = None
    p50_ms: float | None = None
    p95_ms: float | None = None
    p99_ms: float | None = None
    p999_ms: float | None = None
    max_ms: float | None = None


@dataclass
class SymbolParityReport:
    broker_symbol: str
    python_count: int = 0
    native_count: int = 0
    matched_count: int = 0
    missing_in_native: int = 0
    extra_in_native: int = 0
    same_ms_max_multiplicity_python: int = 0
    same_ms_max_multiplicity_native: int = 0


@dataclass
class ShadowComparisonReport:
    python_total_events: int = 0
    native_total_events: int = 0
    matched_events: int = 0
    missing_in_native: int = 0
    extra_in_native: int = 0
    per_symbol: dict[str, SymbolParityReport] = field(default_factory=dict)
    python_capture_lag: LatencySummary = field(default_factory=LatencySummary)
    native_capture_lag: LatencySummary = field(default_factory=LatencySummary)


def _norm_num_str(value: Any) -> str | None:
    if value is None:
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    # Preserve full source precision without global rounding
    return f"{f:.10f}".rstrip("0").rstrip(".")


def _extract_tick_events(frames: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Flatten Protocol V2 `tick_batch` or single `tick` envelopes into ordered tick records."""
    out: list[dict[str, Any]] = []
    for frame in frames:
        ftype = str(frame.get("type") or "")
        if ftype == "tick_batch":
            sym = str(frame.get("broker_symbol") or frame.get("symbol") or "")
            for ev in frame.get("events") or []:
                if isinstance(ev, dict):
                    merged = dict(ev)
                    if not merged.get("broker_symbol"):
                        merged["broker_symbol"] = sym
                    out.append(merged)
        elif ftype == "tick":
            data = frame.get("data") if isinstance(frame.get("data"), dict) else frame
            out.append(dict(data))
    return out


def _make_tick_key(ev: dict[str, Any]) -> TickTupleKey:
    raw_ts = ev.get("source_time_ms_raw", ev.get("source_time_utc_ms", ev.get("ts_ms")))
    ts_int = int(raw_ts) if raw_ts is not None else None
    vol_int_raw = ev.get("volume_integer")
    vol_int = int(vol_int_raw) if vol_int_raw is not None else None
    flags_raw = ev.get("flags")
    flags_int = int(flags_raw) if flags_raw is not None else None
    return TickTupleKey(
        broker_symbol=str(ev.get("broker_symbol") or ev.get("symbol") or ""),
        source_time_ms_raw=ts_int,
        bid=_norm_num_str(ev.get("bid")),
        ask=_norm_num_str(ev.get("ask")),
        last=_norm_num_str(ev.get("last")),
        volume_integer=vol_int,
        volume_real=_norm_num_str(ev.get("volume_real")),
        flags=flags_int,
    )


def _compute_percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = (len(sorted_vals) - 1) * (pct / 100.0)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return sorted_vals[lo]
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (idx - lo)


def summarize_latencies(samples_ms: list[float]) -> LatencySummary:
    """Summarize latency samples honestly (never clamping negative cross-clock deltas)."""
    finite = sorted(v for v in samples_ms if math.isfinite(v))
    if not finite:
        return LatencySummary()
    return LatencySummary(
        sample_count=len(finite),
        min_ms=finite[0],
        p50_ms=_compute_percentile(finite, 50.0),
        p95_ms=_compute_percentile(finite, 95.0),
        p99_ms=_compute_percentile(finite, 99.0),
        p999_ms=_compute_percentile(finite, 99.9),
        max_ms=finite[-1],
    )


def _collect_capture_lags(events: list[dict[str, Any]]) -> list[float]:
    lags: list[float] = []
    for ev in events:
        src = ev.get("source_time_utc_ms")
        cap = ev.get("capture_time_utc_ms")
        if src is not None and cap is not None:
            try:
                lags.append(float(cap) - float(src))
            except (TypeError, ValueError):
                continue
    return lags


def compare_shadow_streams(
    python_frames: Iterable[dict[str, Any]],
    native_frames: Iterable[dict[str, Any]],
) -> ShadowComparisonReport:
    """Compare Python V2 and Native MQL5 Shadow Protocol V2 streams with multiset parity."""
    py_events = _extract_tick_events(python_frames)
    nat_events = _extract_tick_events(native_frames)

    py_by_sym: dict[str, Counter[TickTupleKey]] = defaultdict(Counter)
    nat_by_sym: dict[str, Counter[TickTupleKey]] = defaultdict(Counter)
    py_ms_mult: dict[str, Counter[int]] = defaultdict(Counter)
    nat_ms_mult: dict[str, Counter[int]] = defaultdict(Counter)

    for ev in py_events:
        key = _make_tick_key(ev)
        py_by_sym[key.broker_symbol][key] += 1
        if key.source_time_ms_raw is not None:
            py_ms_mult[key.broker_symbol][key.source_time_ms_raw] += 1

    for ev in nat_events:
        key = _make_tick_key(ev)
        nat_by_sym[key.broker_symbol][key] += 1
        if key.source_time_ms_raw is not None:
            nat_ms_mult[key.broker_symbol][key.source_time_ms_raw] += 1

    all_symbols = sorted(set(py_by_sym.keys()) | set(nat_by_sym.keys()))
    report = ShadowComparisonReport(
        python_total_events=len(py_events),
        native_total_events=len(nat_events),
        python_capture_lag=summarize_latencies(_collect_capture_lags(py_events)),
        native_capture_lag=summarize_latencies(_collect_capture_lags(nat_events)),
    )

    for sym in all_symbols:
        py_c = py_by_sym[sym]
        nat_c = nat_by_sym[sym]
        matched = sum((py_c & nat_c).values())
        missing = sum((py_c - nat_c).values())
        extra = sum((nat_c - py_c).values())
        sym_rep = SymbolParityReport(
            broker_symbol=sym,
            python_count=sum(py_c.values()),
            native_count=sum(nat_c.values()),
            matched_count=matched,
            missing_in_native=missing,
            extra_in_native=extra,
            same_ms_max_multiplicity_python=max(py_ms_mult[sym].values(), default=0),
            same_ms_max_multiplicity_native=max(nat_ms_mult[sym].values(), default=0),
        )
        report.per_symbol[sym] = sym_rep
        report.matched_events += matched
        report.missing_in_native += missing
        report.extra_in_native += extra

    return report


def load_jsonl_frames(path: str | Path) -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    with Path(path).open("r", encoding="utf-8") as fh:
        for line in fh:
            text = line.strip()
            if not text:
                continue
            obj = json.loads(text)
            if isinstance(obj, dict):
                frames.append(obj)
    return frames
