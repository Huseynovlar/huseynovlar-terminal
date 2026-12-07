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
    python_instrument_id: str | None = None
    native_instrument_id: str | None = None
    instrument_id_match: bool = True


@dataclass
class ShadowComparisonReport:
    python_total_events: int = 0
    native_total_events: int = 0
    matched_events: int = 0
    missing_in_native: int = 0
    extra_in_native: int = 0
    instrument_id_mismatches: int = 0
    per_symbol: dict[str, SymbolParityReport] = field(default_factory=dict)
    python_capture_lag: LatencySummary = field(default_factory=LatencySummary)
    native_capture_lag: LatencySummary = field(default_factory=LatencySummary)
    native_recovery_lag: LatencySummary = field(default_factory=LatencySummary)
    paired_native_minus_python_ms: LatencySummary = field(default_factory=LatencySummary)
    clock_skew: dict[str, Any] = field(default_factory=dict)
    stage_latencies_ms: dict[str, LatencySummary] = field(default_factory=dict)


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
            inst_id = frame.get("instrument_id")
            is_rec = bool(frame.get("is_recovery", False))
            epoch = frame.get("stream_epoch")
            for ev in frame.get("events") or []:
                if isinstance(ev, dict):
                    merged = dict(ev)
                    if not merged.get("broker_symbol"):
                        merged["broker_symbol"] = sym
                    if inst_id and not merged.get("instrument_id"):
                        merged["instrument_id"] = inst_id
                    if is_rec and "is_recovery" not in merged:
                        merged["is_recovery"] = True
                    if epoch and "stream_epoch" not in merged:
                        merged["stream_epoch"] = epoch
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


def _collect_capture_lags(events: list[dict[str, Any]], *, recovery_only: bool = False) -> list[float]:
    lags: list[float] = []
    for ev in events:
        is_rec = bool(ev.get("is_recovery", False))
        if recovery_only != is_rec:
            continue
        src = ev.get("source_time_utc_ms")
        cap = ev.get("capture_time_utc_ms")
        if src is not None and cap is not None:
            try:
                lags.append(float(cap) - float(src))
            except (TypeError, ValueError):
                continue
    return lags


def _collect_stage_latencies(events: list[dict[str, Any]]) -> dict[str, LatencySummary]:
    """Compute separate stage latencies (capture, serialization, ipc, journal, backend, wss, frontend)."""
    stage_pairs: tuple[tuple[str, str, str], ...] = (
        ("capture", "source_time_utc_ms", "capture_time_utc_ms"),
        ("serialization", "capture_time_utc_ms", "serialized_time_utc_ms"),
        ("ipc", "capture_time_utc_ms", "ipc_received_utc_ms"),
        ("journal", "ipc_received_utc_ms", "journal_appended_utc_ms"),
        ("backend", "ipc_received_utc_ms", "backend_received_utc_ms"),
        ("wss", "backend_received_utc_ms", "wss_emitted_utc_ms"),
        ("frontend", "wss_emitted_utc_ms", "frontend_received_utc_ms"),
    )
    buckets: dict[str, list[float]] = {name: [] for name, _, _ in stage_pairs}
    for ev in events:
        if ev.get("is_recovery"):
            continue
        for name, start_k, end_k in stage_pairs:
            t0 = ev.get(start_k)
            t1 = ev.get(end_k)
            if t0 is not None and t1 is not None:
                try:
                    buckets[name].append(float(t1) - float(t0))
                except (TypeError, ValueError):
                    continue
    return {name: summarize_latencies(vals) for name, vals in buckets.items() if vals}


def compare_shadow_streams(
    python_frames: Iterable[dict[str, Any]],
    native_frames: Iterable[dict[str, Any]],
) -> ShadowComparisonReport:
    """Compare Python V2 and Native MQL5 Shadow Protocol V2 streams with multiset, paired latency & clock skew."""
    py_events = _extract_tick_events(python_frames)
    nat_events = _extract_tick_events(native_frames)

    py_by_sym: dict[str, Counter[TickTupleKey]] = defaultdict(Counter)
    nat_by_sym: dict[str, Counter[TickTupleKey]] = defaultdict(Counter)
    py_ms_mult: dict[str, Counter[int]] = defaultdict(Counter)
    nat_ms_mult: dict[str, Counter[int]] = defaultdict(Counter)
    py_inst_id: dict[str, str] = {}
    nat_inst_id: dict[str, str] = {}
    py_cap_by_key: dict[TickTupleKey, list[float]] = defaultdict(list)
    nat_cap_by_key: dict[TickTupleKey, list[float]] = defaultdict(list)

    for ev in py_events:
        key = _make_tick_key(ev)
        py_by_sym[key.broker_symbol][key] += 1
        if key.source_time_ms_raw is not None:
            py_ms_mult[key.broker_symbol][key.source_time_ms_raw] += 1
        if ev.get("instrument_id") and key.broker_symbol not in py_inst_id:
            py_inst_id[key.broker_symbol] = str(ev["instrument_id"])
        if not ev.get("is_recovery") and ev.get("capture_time_utc_ms") is not None:
            try:
                py_cap_by_key[key].append(float(ev["capture_time_utc_ms"]))
            except (TypeError, ValueError):
                pass

    for ev in nat_events:
        key = _make_tick_key(ev)
        nat_by_sym[key.broker_symbol][key] += 1
        if key.source_time_ms_raw is not None:
            nat_ms_mult[key.broker_symbol][key.source_time_ms_raw] += 1
        if ev.get("instrument_id") and key.broker_symbol not in nat_inst_id:
            nat_inst_id[key.broker_symbol] = str(ev["instrument_id"])
        if not ev.get("is_recovery") and ev.get("capture_time_utc_ms") is not None:
            try:
                nat_cap_by_key[key].append(float(ev["capture_time_utc_ms"]))
            except (TypeError, ValueError):
                pass

    # Paired tick-by-tick latency delta (native_capture - python_capture) on identical ticks
    paired_deltas: list[float] = []
    for key, py_caps in py_cap_by_key.items():
        nat_caps = nat_cap_by_key.get(key)
        if not nat_caps:
            continue
        for p_c, n_c in zip(py_caps, nat_caps, strict=False):
            paired_deltas.append(n_c - p_c)

    py_live_lags = _collect_capture_lags(py_events, recovery_only=False)
    nat_live_lags = _collect_capture_lags(nat_events, recovery_only=False)
    nat_rec_lags = _collect_capture_lags(nat_events, recovery_only=True)

    py_lag_sum = summarize_latencies(py_live_lags)
    nat_lag_sum = summarize_latencies(nat_live_lags)

    clock_skew = {
        "python_negative_samples": sum(1 for x in py_live_lags if x < 0),
        "native_negative_samples": sum(1 for x in nat_live_lags if x < 0),
        "python_min_ms": round(py_lag_sum.min_ms, 3) if py_lag_sum.min_ms is not None else None,
        "native_min_ms": round(nat_lag_sum.min_ms, 3) if nat_lag_sum.min_ms is not None else None,
    }

    all_symbols = sorted(set(py_by_sym.keys()) | set(nat_by_sym.keys()))
    report = ShadowComparisonReport(
        python_total_events=len(py_events),
        native_total_events=len(nat_events),
        python_capture_lag=py_lag_sum,
        native_capture_lag=nat_lag_sum,
        native_recovery_lag=summarize_latencies(nat_rec_lags),
        paired_native_minus_python_ms=summarize_latencies(paired_deltas),
        clock_skew=clock_skew,
        stage_latencies_ms=_collect_stage_latencies(nat_events),
    )

    for sym in all_symbols:
        py_c = py_by_sym[sym]
        nat_c = nat_by_sym[sym]
        matched = sum((py_c & nat_c).values())
        missing = sum((py_c - nat_c).values())
        extra = sum((nat_c - py_c).values())
        p_iid = py_inst_id.get(sym)
        n_iid = nat_inst_id.get(sym)
        iid_match = (p_iid == n_iid) if (p_iid is not None and n_iid is not None) else True
        if not iid_match:
            report.instrument_id_mismatches += 1
        sym_rep = SymbolParityReport(
            broker_symbol=sym,
            python_count=sum(py_c.values()),
            native_count=sum(nat_c.values()),
            matched_count=matched,
            missing_in_native=missing,
            extra_in_native=extra,
            same_ms_max_multiplicity_python=max(py_ms_mult[sym].values(), default=0),
            same_ms_max_multiplicity_native=max(nat_ms_mult[sym].values(), default=0),
            python_instrument_id=p_iid,
            native_instrument_id=n_iid,
            instrument_id_match=iid_match,
        )
        report.per_symbol[sym] = sym_rep
        report.matched_events += matched
        report.missing_in_native += missing
        report.extra_in_native += extra

    return report


def compare_against_mt5_reference(
    reference_ticks: Iterable[dict[str, Any]],
    python_frames: Iterable[dict[str, Any]],
    native_frames: Iterable[dict[str, Any]],
) -> dict[str, Any]:
    """Compare BOTH Python V2 and Native MQ5 streams against ground-truth MT5 CopyTicksRange history."""
    ref_frames = [{"type": "tick", "data": dict(t)} for t in reference_ticks]
    py_vs_ref = compare_shadow_streams(ref_frames, python_frames)
    nat_vs_ref = compare_shadow_streams(ref_frames, native_frames)
    ref_total = py_vs_ref.python_total_events
    return {
        "reference_total_ticks": ref_total,
        "python_vs_reference": {
            "matched": py_vs_ref.matched_events,
            "missing": py_vs_ref.missing_in_native,
            "extra": py_vs_ref.extra_in_native,
            "parity_pct": round(100.0 * py_vs_ref.matched_events / ref_total, 4) if ref_total > 0 else 100.0,
        },
        "native_vs_reference": {
            "matched": nat_vs_ref.matched_events,
            "missing": nat_vs_ref.missing_in_native,
            "extra": nat_vs_ref.extra_in_native,
            "parity_pct": round(100.0 * nat_vs_ref.matched_events / ref_total, 4) if ref_total > 0 else 100.0,
        },
    }


_SECRET_KEY_TOKENS = ("token", "secret", "password", "api_key", "authorization", "cookie")


def _redact_secrets(obj: Any) -> Any:
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            kl = str(k).lower()
            if any(tok in kl for tok in _SECRET_KEY_TOKENS):
                out[k] = "[REDACTED]"
            else:
                out[k] = _redact_secrets(v)
        return out
    if isinstance(obj, list):
        return [_redact_secrets(x) for x in obj]
    return obj


class BoundedShadowLogger:
    """Non-blocking bounded shadow stream logger (DISABLED by default, zero secrets)."""

    def __init__(
        self,
        *,
        enabled: bool = False,
        output_path: str | Path | None = None,
        max_records: int = 8192,
    ) -> None:
        from collections import deque

        self.enabled = bool(enabled)
        self._path = Path(output_path) if output_path else None
        self._buf: deque[str] = deque(maxlen=max(64, int(max_records)))
        self.dropped_records: int = 0
        self.written_records: int = 0

    def record(self, stream_name: str, frame: dict[str, Any]) -> bool:
        if not self.enabled:
            return False
        if len(self._buf) == self._buf.maxlen:
            self.dropped_records += 1
        sanitized = _redact_secrets({"stream": stream_name, "frame": frame})
        self._buf.append(json.dumps(sanitized, separators=(",", ":")))
        return True

    def flush(self) -> int:
        if not self.enabled or not self._buf:
            return 0
        lines = list(self._buf)
        self._buf.clear()
        if self._path is not None:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with self._path.open("a", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
        self.written_records += len(lines)
        return len(lines)


class LiveShadowComparator:
    """Bounded in-memory collector for live `native_shadow` runs inside `MT5MarketFeeder`."""

    def __init__(self, *, max_frames: int = 16384) -> None:
        from collections import deque

        self._python_frames: deque[dict[str, Any]] = deque(maxlen=max(64, int(max_frames)))
        self._native_frames: deque[dict[str, Any]] = deque(maxlen=max(64, int(max_frames)))

    def record_python_frame(self, frame: dict[str, Any]) -> None:
        if frame.get("type") in ("tick_batch", "tick"):
            self._python_frames.append(frame)

    def record_native_frame(self, frame: dict[str, Any]) -> None:
        if frame.get("type") in ("tick_batch", "tick"):
            self._native_frames.append(frame)

    def build_report(self) -> ShadowComparisonReport:
        return compare_shadow_streams(list(self._python_frames), list(self._native_frames))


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


if __name__ == "__main__":
    import dataclasses
    import sys

    if len(sys.argv) != 3:
        print("Usage: python -m mt5_feeder.native.shadow_harness <python_v2.jsonl> <native_shadow.jsonl>")
        raise SystemExit(2)
    rep = compare_shadow_streams(load_jsonl_frames(sys.argv[1]), load_jsonl_frames(sys.argv[2]))
    print(json.dumps(dataclasses.asdict(rep), indent=2))
