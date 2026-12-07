"""Capture engine, dedicated single-owner MT5 IPC worker, CopyTicks cursor, and bounded history tail.

Invariants (Master Spec Section 5):
- Single dedicated IPC owner thread serializes ALL MetaTrader5 Python API calls;
  asyncio event loop NEVER blocks on MT5 IPC.
- Bounded live and history queues: live priority with fairness; deadline-aware history jobs.
- Controlled IPC recovery: classifies `no_data` vs `ipc_error`, uses bounded backoff,
  re-initializes existing terminal connection WITHOUT launching duplicate terminal instances,
  and re-selects catalog + active DOM subscriptions once.
- CopyTicks cursor: tracks last committed source timestamp and ordered records at that exact
  millisecond WITH multiplicity. Matches overlap prefix without `timestamp + 1` or global hash dedup.
  Emits explicit `GapNotice` on ambiguous overlap or saturation.
- Bounded recent-history tail: anchored to last available broker tick (not `now - 6h`),
  handles closed markets/weekends, enforces deadline & record/window budgets, returns
  explicit `complete` / `error_code` instead of disguising IPC failures as empty history.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import queue
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from .metrics import FeederMetrics
from .protocol import normalize_raw_tick

logger = logging.getLogger("mt5_feeder.capture")

DEFAULT_BACKWARD_WINDOWS_SEC: tuple[int, ...] = (60, 600, 3600, 21600, 86400, 604800)


# ---------------------------------------------------------------------------
# CopyTicks Cursor with Same-ms Multiplicity & Ambiguous Overlap Detection
# ---------------------------------------------------------------------------


def _tick_identity_tuple(raw: dict[str, Any]) -> tuple[Any, ...]:
    """Canonical tuple for exact ordered matching within the same millisecond.

    Includes prices, raw last, volumes, and flags — never collapses distinct records
    or strips multiplicity.
    """
    return (
        raw.get("time_msc"),
        raw.get("bid"),
        raw.get("ask"),
        raw.get("last_raw", raw.get("last")),
        raw.get("volume_integer"),
        raw.get("volume_real"),
        raw.get("flags"),
    )


@dataclass(frozen=True)
class GapNotice:
    instrument_id: str
    reason: str
    recoverable: bool
    from_source_time_ms: int | None
    to_source_time_ms: int | None
    evidence: dict[str, Any] = field(default_factory=dict)


@dataclass
class CursorAdvanceResult:
    accepted_events: list[dict[str, Any]] = field(default_factory=list)
    gaps: list[GapNotice] = field(default_factory=list)
    duplicates_filtered: int = 0


@dataclass
class SymbolTickCursor:
    """Per-instrument CopyTicks cursor preserving same-millisecond multiplicity."""

    instrument_id: str
    last_committed_time_msc: int | None = None
    last_ms_records: list[tuple[Any, ...]] = field(default_factory=list)
    last_mid: float | None = None


class TickCursorEngine:
    """Stateful per-instrument CopyTicks cursor with overlap matching and gap detection."""

    def __init__(
        self,
        *,
        max_same_ms_records: int = 1000,
        metrics: FeederMetrics | None = None,
    ) -> None:
        self._cursors: dict[str, SymbolTickCursor] = {}
        self._max_same_ms = max(16, int(max_same_ms_records))
        self._metrics = metrics

    def get_cursor(self, instrument_id: str) -> SymbolTickCursor:
        cur = self._cursors.get(instrument_id)
        if cur is None:
            cur = SymbolTickCursor(instrument_id=instrument_id)
            self._cursors[instrument_id] = cur
        return cur

    def reset_instrument(self, instrument_id: str) -> None:
        self._cursors.pop(instrument_id, None)

    def reset_all(self) -> None:
        self._cursors.clear()

    def suggested_overlap_start_utc(self, instrument_id: str, *, fallback_lookback_sec: int = 2) -> datetime:
        """Compute overlap start datetime (second granularity) including last committed millisecond."""
        cur = self._cursors.get(instrument_id)
        if cur is None or cur.last_committed_time_msc is None:
            return datetime.now(UTC) - timedelta(seconds=fallback_lookback_sec)
        # Floor to whole second so Python MT5 copy_ticks_range includes all records in last_committed_time_msc
        sec = max(0, (cur.last_committed_time_msc // 1000) - 1)
        return datetime.fromtimestamp(sec, tz=UTC)

    def ingest_raw_ticks(
        self,
        instrument_id: str,
        raw_ticks: list[dict[str, Any]],
        *,
        seq_allocator: Callable[[str], int],
        capture_time_utc_ms: int | None = None,
        utc_mapping_confirmed: bool = True,
    ) -> CursorAdvanceResult:
        """Process an overlapping CopyTicks batch for one instrument.

        Algorithm:
        1. Filter out ticks strictly older than `last_committed_time_msc`.
        2. For ticks at `time_msc == last_committed_time_msc`, match the ordered prefix
           against `last_ms_records` WITH multiplicity (never hash-dedup or timestamp+1).
        3. If the fetched ticks at `last_committed_time_msc` do not match `last_ms_records`
           (ambiguous overlap / truncation / saturation), emit a `GapNotice` with evidence
           and still process strictly newer ticks without silent data loss.
        4. Advance cursor state monotonically.
        """
        result = CursorAdvanceResult()
        if not raw_ticks:
            return result

        cap_ms = int(capture_time_utc_ms if capture_time_utc_ms is not None else time.time() * 1000)
        cur = self.get_cursor(instrument_id)

        # Separate ticks into (< last_ms), (== last_ms), (> last_ms), preserving broker order
        same_ms_rows: list[tuple[dict[str, Any], tuple[Any, ...]]] = []
        newer_rows: list[tuple[dict[str, Any], tuple[Any, ...]]] = []
        missing_ts_rows: list[dict[str, Any]] = []

        last_ts = cur.last_committed_time_msc
        for row in raw_ticks:
            ts = row.get("time_msc")
            if not isinstance(ts, int) or ts <= 0:
                missing_ts_rows.append(row)
                continue
            ident = _tick_identity_tuple(row)
            if last_ts is None or ts > last_ts:
                newer_rows.append((row, ident))
            elif ts == last_ts:
                same_ms_rows.append((row, ident))
            else:
                result.duplicates_filtered += 1

        # Match overlap prefix at last_committed_time_msc with exact multiplicity
        accepted_same_ms: list[tuple[dict[str, Any], tuple[Any, ...]]] = []
        if last_ts is not None and cur.last_ms_records:
            committed = cur.last_ms_records
            fetched_idents = [ident for _, ident in same_ms_rows]

            if len(same_ms_rows) >= self._max_same_ms:
                # Saturation at same millisecond
                gap = GapNotice(
                    instrument_id=instrument_id,
                    reason="same_ms_saturation",
                    recoverable=False,
                    from_source_time_ms=last_ts,
                    to_source_time_ms=newer_rows[0][0]["time_msc"] if newer_rows else last_ts,
                    evidence={
                        "committed_count_at_ms": len(committed),
                        "fetched_count_at_ms": len(same_ms_rows),
                        "max_same_ms_records": self._max_same_ms,
                    },
                )
                result.gaps.append(gap)
                if self._metrics:
                    self._metrics.inc("gaps_detected")
                    self._metrics.inc("ambiguous_overlaps")
                # Keep any tail beyond committed length if prefix matched
                if fetched_idents[: len(committed)] == committed:
                    accepted_same_ms = same_ms_rows[len(committed) :]
                    result.duplicates_filtered += len(committed)
            elif len(fetched_idents) >= len(committed) and fetched_idents[: len(committed)] == committed:
                # Exact ordered prefix match! Everything after len(committed) is genuinely new in same ms!
                result.duplicates_filtered += len(committed)
                accepted_same_ms = same_ms_rows[len(committed) :]
            elif not same_ms_rows and newer_rows:
                # Overlap window did not return the last committed millisecond at all -> ambiguous gap!
                gap = GapNotice(
                    instrument_id=instrument_id,
                    reason="ambiguous_overlap",
                    recoverable=True,
                    from_source_time_ms=last_ts,
                    to_source_time_ms=newer_rows[0][0]["time_msc"],
                    evidence={
                        "committed_count_at_ms": len(committed),
                        "fetched_count_at_ms": 0,
                        "detail": "overlap_boundary_missing_from_fetched_window",
                    },
                )
                result.gaps.append(gap)
                if self._metrics:
                    self._metrics.inc("gaps_detected")
                    self._metrics.inc("ambiguous_overlaps")
            elif same_ms_rows:
                # Fetched records at last_ts diverged from committed prefix -> ambiguous overlap!
                gap = GapNotice(
                    instrument_id=instrument_id,
                    reason="ambiguous_overlap",
                    recoverable=True,
                    from_source_time_ms=last_ts,
                    to_source_time_ms=newer_rows[0][0]["time_msc"] if newer_rows else last_ts,
                    evidence={
                        "committed_count_at_ms": len(committed),
                        "fetched_count_at_ms": len(same_ms_rows),
                        "detail": "prefix_mismatch_at_overlap_millisecond",
                    },
                )
                result.gaps.append(gap)
                if self._metrics:
                    self._metrics.inc("gaps_detected")
                    self._metrics.inc("ambiguous_overlaps")
                # Do not silently duplicate already-committed records; accept strictly newer rows below.
        else:
            accepted_same_ms = same_ms_rows

        # Emit normalized events for accepted same-ms rows + newer rows + missing-ts quarantined rows
        to_emit: list[tuple[dict[str, Any], tuple[Any, ...] | None]] = [
            *accepted_same_ms,
            *newer_rows,
            *((row, None) for row in missing_ts_rows),
        ]

        for row, ident in to_emit:
            seq = seq_allocator(instrument_id)
            ev = normalize_raw_tick(
                seq=seq,
                capture_time_utc_ms=cap_ms,
                bid=row.get("bid"),
                ask=row.get("ask"),
                last=row.get("last_raw", row.get("last")),
                volume_integer=row.get("volume_integer"),
                volume_real=row.get("volume_real"),
                flags=row.get("flags"),
                source_time_ms_raw=row.get("time_msc"),
                utc_mapping_confirmed=utc_mapping_confirmed,
                prev_mid=cur.last_mid,
            )
            if ev["mid"] is not None:
                cur.last_mid = ev["mid"]
            result.accepted_events.append(ev)

            if self._metrics:
                self._metrics.inc("events_captured")
                self._metrics.mark_symbol_received(instrument_id)
                if ev["kind"] == "volume_update":
                    self._metrics.inc("volume_only_events")
                if not ev["price_valid"] or "nan_or_inf_rejected" in ev["quality_flags"]:
                    self._metrics.inc("crossed_or_invalid_events")

            # Advance cursor timestamp & same-ms ordered record list
            ts = row.get("time_msc")
            if isinstance(ts, int) and ts > 0 and ident is not None:
                if cur.last_committed_time_msc is None or ts > cur.last_committed_time_msc:
                    cur.last_committed_time_msc = ts
                    cur.last_ms_records = [ident]
                elif ts == cur.last_committed_time_msc:
                    cur.last_ms_records.append(ident)

        if self._metrics and result.duplicates_filtered > 0:
            self._metrics.inc("duplicates_filtered", result.duplicates_filtered)

        return result


# ---------------------------------------------------------------------------
# Bounded Backward Recent-History Tail Search
# ---------------------------------------------------------------------------


@dataclass
class HistoryFetchResult:
    ticks: list[dict[str, Any]]
    complete: bool
    error_code: str | None = None
    windows_scanned: int = 0
    anchor_time_msc: int | None = None


def _row_field(row: Any, name: str, default: Any = None) -> Any:
    if isinstance(row, dict):
        return row.get(name, default)
    # numpy.void structured record
    dtype = getattr(row, "dtype", None)
    names = getattr(dtype, "names", None) if dtype is not None else None
    if names is not None:
        return row[name] if name in names else default
    return getattr(row, name, default)


def extract_raw_tick_dict(row: Any) -> dict[str, Any]:
    """Extract raw broker tick fields from an MT5 tick object, numpy row, or dict without fabricating values."""
    raw_bid = _row_field(row, "bid")
    raw_ask = _row_field(row, "ask")
    raw_last = _row_field(row, "last")
    raw_vol_int = _row_field(row, "volume")
    raw_vol_real = _row_field(row, "volume_real")
    raw_flags = _row_field(row, "flags")

    raw_msc = _row_field(row, "time_msc")
    time_msc: int | None = None
    if raw_msc is not None:
        try:
            v = int(raw_msc)
            if v > 0:
                time_msc = v
        except (TypeError, ValueError):
            time_msc = None
    if time_msc is None:
        raw_sec = _row_field(row, "time")
        if raw_sec is not None:
            try:
                v = int(raw_sec)
                if v > 0:
                    time_msc = v * 1000
            except (TypeError, ValueError):
                time_msc = None

    return {
        "time_msc": time_msc,
        "bid": raw_bid,
        "ask": raw_ask,
        "last": raw_last,
        "last_raw": raw_last,
        "volume_integer": raw_vol_int,
        "volume_real": raw_vol_real,
        "flags": raw_flags,
    }


def extract_raw_ticks_fast(raw_rows: Any) -> list[dict[str, Any]]:
    """Vectorized C-speed extraction for NumPy structured arrays from MT5 CopyTicksRange.

    Falls back seamlessly to `extract_raw_tick_dict` for plain Python lists/dicts/objects.
    """
    if raw_rows is None:
        return []
    dtype = getattr(raw_rows, "dtype", None)
    names = getattr(dtype, "names", None) if dtype is not None else None
    if names is not None:
        n = len(raw_rows)
        if n == 0:
            return []
        name_set = set(names)
        if "time_msc" in name_set:
            ts_col = raw_rows["time_msc"].tolist()
            sec_col = raw_rows["time"].tolist() if "time" in name_set else [None] * n
            times = [
                int(tm) if (tm is not None and int(tm) > 0) else (int(ts) * 1000 if (ts is not None and int(ts) > 0) else None)
                for tm, ts in zip(ts_col, sec_col, strict=False)
            ]
        elif "time" in name_set:
            times = [int(ts) * 1000 if (ts is not None and int(ts) > 0) else None for ts in raw_rows["time"].tolist()]
        else:
            times = [None] * n

        bids = raw_rows["bid"].tolist() if "bid" in name_set else [None] * n
        asks = raw_rows["ask"].tolist() if "ask" in name_set else [None] * n
        lasts = raw_rows["last"].tolist() if "last" in name_set else [None] * n
        vols = raw_rows["volume"].tolist() if "volume" in name_set else [None] * n
        vreal = raw_rows["volume_real"].tolist() if "volume_real" in name_set else [None] * n
        flags = raw_rows["flags"].tolist() if "flags" in name_set else [None] * n

        return [
            {
                "time_msc": tm,
                "bid": b,
                "ask": a,
                "last": la,
                "last_raw": la,
                "volume_integer": vi,
                "volume_real": vr,
                "flags": fl,
            }
            for tm, b, a, la, vi, vr, fl in zip(times, bids, asks, lasts, vols, vreal, flags, strict=False)
        ]
    return [extract_raw_tick_dict(r) for r in raw_rows]


@dataclass
class _ActiveSchedState:
    last_polled_mono: float = 0.0
    next_due_mono: float = 0.0
    last_interval_ms: float = 0.0
    deadline_misses: int = 0
    polls: int = 0


class ActiveInstrumentScheduler:
    """Independent deadline-driven scheduler for ACTIVE user-viewed instruments (5–15ms target).

    Guarantees:
    - ACTIVE instruments never auto-demote to COLD or IDLE.
    - Never adds a fixed sleep after an already-overdue deadline.
    - Supports multiple simultaneously open instruments and windows via round-robin deadline ordering.
    - Measures actual poll interval and deadline misses per active instrument.
    """

    def __init__(
        self,
        *,
        target_interval_ms: float = 10.0,
        miss_tolerance_ms: float = 5.0,
    ) -> None:
        self._interval_s = max(0.005, min(0.050, float(target_interval_ms) / 1000.0))
        self._miss_tol_s = max(0.001, float(miss_tolerance_ms) / 1000.0)
        self._state: dict[str, _ActiveSchedState] = {}
        self.total_deadline_misses: int = 0
        self.total_polls: int = 0

    @property
    def target_interval_ms(self) -> float:
        return self._interval_s * 1000.0

    def sync_active(self, active_ids: set[str], *, now_mono: float | None = None) -> None:
        now = now_mono if now_mono is not None else time.monotonic()
        for iid in list(self._state.keys()):
            if iid not in active_ids:
                self._state.pop(iid, None)
        for iid in active_ids:
            if iid not in self._state:
                # Immediately due upon activation
                self._state[iid] = _ActiveSchedState(last_polled_mono=0.0, next_due_mono=now)

    def due_now(self, *, now_mono: float | None = None) -> list[str]:
        """Return all ACTIVE instrument_ids whose deadline <= now, ordered oldest-deadline first."""
        if not self._state:
            return []
        now = now_mono if now_mono is not None else time.monotonic()
        due = [(st.next_due_mono, iid) for iid, st in self._state.items() if now >= st.next_due_mono]
        if not due:
            return []
        due.sort(key=lambda item: item[0])
        return [iid for _, iid in due]

    def next_deadline_mono(self) -> float | None:
        if not self._state:
            return None
        return min(st.next_due_mono for st in self._state.values())

    def time_until_next_due(self, *, now_mono: float | None = None) -> float | None:
        dl = self.next_deadline_mono()
        if dl is None:
            return None
        now = now_mono if now_mono is not None else time.monotonic()
        return max(0.0, dl - now)

    def record_poll(self, inst_id: str, *, now_mono: float | None = None) -> tuple[float | None, bool]:
        """Record completion of an ACTIVE poll. Returns `(actual_interval_ms, deadline_missed)`."""
        now = now_mono if now_mono is not None else time.monotonic()
        st = self._state.get(inst_id)
        if st is None:
            st = _ActiveSchedState(last_polled_mono=0.0, next_due_mono=now)
            self._state[inst_id] = st
        actual_ms: float | None = None
        missed = False
        if st.last_polled_mono > 0:
            actual_s = max(0.0, now - st.last_polled_mono)
            actual_ms = actual_s * 1000.0
            st.last_interval_ms = actual_ms
            if actual_s > (self._interval_s + self._miss_tol_s):
                missed = True
                st.deadline_misses += 1
                self.total_deadline_misses += 1
        st.last_polled_mono = now
        st.polls += 1
        self.total_polls += 1
        # Advance deadline from `now` without adding extra slack when already overdue
        st.next_due_mono = now + self._interval_s
        return actual_ms, missed

    def stats(self) -> dict[str, Any]:
        return {
            "active_symbols": len(self._state),
            "target_interval_ms": round(self.target_interval_ms, 2),
            "total_polls": self.total_polls,
            "total_deadline_misses": self.total_deadline_misses,
        }


@dataclass
class _SymbolSchedState:
    sym_class: str = "COLD"
    activity_ewma: float = 0.0
    last_polled_mono: float = 0.0
    next_due_mono: float = 0.0
    last_activity_mono: float = 0.0


class AdaptiveSymbolScheduler:
    """Deadline-driven HOT/WARM/COLD/IDLE EWMA background scheduler (500+ symbols, zero starvation)."""

    def __init__(
        self,
        *,
        hot_interval_ms: float = 15.0,
        warm_interval_ms: float = 80.0,
        cold_interval_ms: float = 1200.0,
        idle_interval_ms: float = 3000.0,
        max_poll_age_ms: float = 4000.0,
        max_batch_per_cycle: int = 12,
    ) -> None:
        self._hot_s = max(0.005, hot_interval_ms / 1000.0)
        self._warm_s = max(0.01, warm_interval_ms / 1000.0)
        self._cold_s = max(0.05, cold_interval_ms / 1000.0)
        self._idle_s = max(0.1, idle_interval_ms / 1000.0)
        self._max_age_s = max(0.2, max_poll_age_ms / 1000.0)
        self._max_batch = max(8, int(max_batch_per_cycle))
        self._state: dict[str, _SymbolSchedState] = {}
        self._rr_cursor: int = 0
        self.max_polling_age_ms: float = 0.0
        self.starvation_count: int = 0

    def _get(self, inst_id: str, now_mono: float) -> _SymbolSchedState:
        st = self._state.get(inst_id)
        if st is None:
            st = _SymbolSchedState(last_polled_mono=now_mono, next_due_mono=0.0)
            self._state[inst_id] = st
        return st

    def select_due(
        self,
        instrument_ids: list[str],
        *,
        now_mono: float | None = None,
        limit: int | None = None,
        pinned_ids: set[str] | None = None,
        exclude_ids: set[str] | None = None,
    ) -> list[str]:
        """Select due background instruments prioritizing anti-starvation, HOT -> WARM -> COLD/IDLE.

        Instruments in `exclude_ids` (handled by independent ActiveInstrumentScheduler) are skipped
        so they are never double-polled or delayed behind background chunks.
        """
        filtered = [iid for iid in instrument_ids if not exclude_ids or iid not in exclude_ids]
        n = len(filtered)
        if n == 0:
            return []
        now = now_mono if now_mono is not None else time.monotonic()
        cap = limit if limit is not None else self._max_batch
        if n <= 32:
            return list(filtered)

        rr_start = self._rr_cursor % n
        due_pinned: list[str] = []
        overdue_starving: list[str] = []
        due_hot: list[str] = []
        due_warm: list[str] = []
        due_other: list[str] = []

        for step in range(n):
            inst_id = filtered[(rr_start + step) % n]
            st = self._get(inst_id, now)
            if pinned_ids and inst_id in pinned_ids:
                due_pinned.append(inst_id)
                continue
            age_s = max(0.0, now - st.last_polled_mono)
            if age_s >= self._max_age_s:
                overdue_starving.append(inst_id)
            elif now >= st.next_due_mono:
                if st.sym_class == "HOT":
                    due_hot.append(inst_id)
                elif st.sym_class == "WARM":
                    due_warm.append(inst_id)
                else:
                    due_other.append(inst_id)

        selected = (due_pinned + overdue_starving + due_hot + due_warm + due_other)[:cap]
        self._rr_cursor = (rr_start + max(1, len(selected))) % n
        return selected

    def record_poll(
        self,
        inst_id: str,
        ticks_count: int,
        *,
        now_mono: float | None = None,
        is_active: bool = False,
    ) -> None:
        now = now_mono if now_mono is not None else time.monotonic()
        st = self._get(inst_id, now)
        age_s = max(0.0, now - st.last_polled_mono)
        age_ms = age_s * 1000.0
        if st.last_polled_mono > 0:
            self.max_polling_age_ms = max(self.max_polling_age_ms, age_ms)
            if age_s > self._max_age_s * 2.0:
                self.starvation_count += 1
        st.last_polled_mono = now

        dt = max(0.015, age_s)
        inst_rate = float(ticks_count) / dt
        st.activity_ewma = st.activity_ewma * 0.75 + inst_rate * 0.25
        if ticks_count > 0:
            st.last_activity_mono = now

        if is_active:
            st.sym_class = "ACTIVE"
            st.next_due_mono = now + self._hot_s
        elif ticks_count > 0 or st.activity_ewma >= 1.5:
            st.sym_class = "HOT"
            st.next_due_mono = now + self._hot_s
        elif st.activity_ewma >= 0.2:
            st.sym_class = "WARM"
            st.next_due_mono = now + self._warm_s
        elif st.last_activity_mono > 0 and (now - st.last_activity_mono) <= 30.0:
            st.sym_class = "COLD"
            st.next_due_mono = now + self._cold_s
        else:
            st.sym_class = "IDLE"
            st.next_due_mono = now + self._idle_s

    def stats(self) -> dict[str, Any]:
        counts = {"ACTIVE": 0, "HOT": 0, "WARM": 0, "COLD": 0, "IDLE": 0}
        for st in self._state.values():
            counts[st.sym_class] = counts.get(st.sym_class, 0) + 1
        return {
            "active_symbols": counts["ACTIVE"],
            "hot_symbols": counts["HOT"],
            "warm_symbols": counts["WARM"],
            "cold_symbols": counts["COLD"],
            "idle_symbols": counts["IDLE"],
            "max_polling_age_ms": round(self.max_polling_age_ms, 2),
            "starvation_count": self.starvation_count,
        }


def fetch_recent_ticks_bounded(
    *,
    get_latest_tick_fn: Callable[[], dict[str, Any] | None],
    copy_ticks_range_fn: Callable[[datetime, datetime], list[Any] | None],
    limit: int = 300,
    deadline_sec: float = 4.0,
    max_records: int = 20_000,
    windows_sec: tuple[int, ...] = DEFAULT_BACKWARD_WINDOWS_SEC,
    metrics: FeederMetrics | None = None,
) -> HistoryFetchResult:
    """Retrieve exact last `limit` valid broker ticks working backward from the last available broker tick.

    Handles closed sessions/weekends, preserves same-ms multiplicity, enforces deadline and
    record/window budgets, and reports `IPC_UNAVAILABLE` or `HISTORY_INCOMPLETE` honestly.
    """
    t0 = time.monotonic()
    deadline = t0 + max(0.05, float(deadline_sec))
    count = max(1, min(int(limit), 1000))

    latest = get_latest_tick_fn()
    if latest is None:
        return HistoryFetchResult(ticks=[], complete=False, error_code="IPC_UNAVAILABLE", windows_scanned=0)

    anchor_ms = latest.get("time_msc")
    if not isinstance(anchor_ms, int) or anchor_ms <= 0:
        return HistoryFetchResult(ticks=[], complete=False, error_code="IPC_UNAVAILABLE", windows_scanned=0)

    end_dt = datetime.fromtimestamp(anchor_ms / 1000.0, tz=UTC)
    # Python MT5 datetime endpoints have second granularity; add 1s and filter exact upper ms below
    end_range = end_dt.replace(microsecond=0) + timedelta(seconds=1)

    valid_out: list[dict[str, Any]] = []
    windows_scanned = 0
    hit_budget = False

    for sec in windows_sec:
        if time.monotonic() >= deadline:
            hit_budget = True
            break

        windows_scanned += 1
        start_range = end_range - timedelta(seconds=sec)
        raw_rows = copy_ticks_range_fn(start_range, end_range)
        if raw_rows is None:
            if metrics:
                metrics.inc("ipc_errors")
                metrics.inc("history_incomplete_count")
            return HistoryFetchResult(
                ticks=[],
                complete=False,
                error_code="IPC_UNAVAILABLE",
                windows_scanned=windows_scanned,
                anchor_time_msc=anchor_ms,
            )

        parsed: list[dict[str, Any]] = []
        truncated_by_records = False
        for idx, row in enumerate(raw_rows):
            if idx >= max_records:
                truncated_by_records = True
                break
            d = extract_raw_tick_dict(row)
            ts = d["time_msc"]
            if ts is None or ts <= 0 or ts > anchor_ms:
                continue
            bid = d["bid"]
            ask = d["ask"]
            try:
                bid_f = float(bid) if bid is not None else math.nan
                ask_f = float(ask) if ask is not None else math.nan
            except (TypeError, ValueError):
                continue
            if not (math.isfinite(bid_f) and math.isfinite(ask_f) and 0 < bid_f <= ask_f):
                continue
            last_raw = d["last_raw"]
            last_f = float(last_raw) if last_raw is not None else 0.0
            vol_real = d["volume_real"]
            vol_int = d["volume_integer"]
            if not math.isfinite(last_f):
                continue
            vr_f = float(vol_real) if vol_real is not None else 0.0
            vi_i = int(vol_int) if vol_int is not None else 0
            if not math.isfinite(vr_f):
                continue
            vol_eff = vr_f if vr_f > 0 else float(vi_i)
            parsed.append(
                {
                    "time_msc": ts,
                    "bid": bid_f,
                    "ask": ask_f,
                    "last": last_f,
                    "last_raw": last_f,
                    "volume": vol_eff,
                    "volume_integer": vi_i,
                    "volume_real": vr_f,
                    "flags": int(d["flags"]) if d["flags"] is not None else None,
                }
            )

        # Python's Timsort is stable -> preserves exact broker order for equal-ms multiplicity!
        parsed.sort(key=lambda r: r["time_msc"])
        valid_out = parsed

        if len(valid_out) >= count:
            break
        if truncated_by_records:
            hit_budget = True
            break

    elapsed_ms = (time.monotonic() - t0) * 1000.0
    if metrics:
        metrics.history_rpc_ms.observe(elapsed_ms)

    tail = valid_out[-count:]
    if hit_budget and len(tail) < count:
        if metrics:
            metrics.inc("history_incomplete_count")
        return HistoryFetchResult(
            ticks=tail,
            complete=False,
            error_code="HISTORY_INCOMPLETE",
            windows_scanned=windows_scanned,
            anchor_time_msc=anchor_ms,
        )

    return HistoryFetchResult(
        ticks=tail,
        complete=True,
        error_code=None,
        windows_scanned=windows_scanned,
        anchor_time_msc=anchor_ms,
    )


# ---------------------------------------------------------------------------
# Dedicated Single-Owner MT5 IPC Thread with Controlled Recovery
# ---------------------------------------------------------------------------


@dataclass
class _IpcJob:
    fn: Callable[[], Any]
    loop: asyncio.AbstractEventLoop
    future: asyncio.Future[Any]
    enqueued_mono: float
    tier: str = "BACKGROUND_LIVE"
    deadline_mono: float | None = None
    is_history: bool = False


def _safe_set_result(fut: asyncio.Future[Any], value: Any) -> None:
    if not fut.done():
        fut.set_result(value)


def _safe_set_exception(fut: asyncio.Future[Any], exc: BaseException) -> None:
    if not fut.done():
        fut.set_exception(exc)


class MT5IpcOwner:
    """Single dedicated worker thread owning all MetaTrader5 IPC calls.

    - Never blocks the asyncio event loop.
    - Enforces strict serialization of MT5 API calls (no concurrent MT5 access).
    - 5 bounded logical queues in strict priority order:
        ACTIVE_LIVE > DOM > BACKGROUND_LIVE > HISTORY > RECOVERY.
    - Deadline-aware history execution: yields to imminent ACTIVE_LIVE deadlines while
      retaining a bounded anti-starvation budget.
    - Cancels expired or already-cancelled Futures BEFORE executing `job.fn()`.
    - Safe cross-thread Future completion (zero InvalidStateError races on timeout/cancel).
    - Controlled IPC recovery: classifies `no_data` (including RES_E_NOT_FOUND=-1) vs
      real `ipc_error`, reconnects with bounded backoff without spawning duplicate terminals.
    """

    def __init__(
        self,
        adapter: Any,
        *,
        active_queue_max: int = 128,
        dom_queue_max: int = 128,
        live_queue_max: int = 256,
        history_queue_max: int = 64,
        recovery_queue_max: int = 32,
        live_burst_fairness: int = 8,
        history_yield_margin_sec: float = 0.005,
        history_max_defer_sec: float = 0.50,
        max_recovery_attempts: int = 5,
        recovery_backoff_base_sec: float = 0.25,
        recovery_backoff_max_sec: float = 5.0,
        metrics: FeederMetrics | None = None,
        on_recovered: Callable[[], None] | None = None,
    ) -> None:
        self._adapter = adapter
        self._active_q: queue.Queue[_IpcJob] = queue.Queue(maxsize=max(4, active_queue_max))
        self._dom_q: queue.Queue[_IpcJob] = queue.Queue(maxsize=max(4, dom_queue_max))
        self._live_q: queue.Queue[_IpcJob] = queue.Queue(maxsize=max(4, live_queue_max))
        self._history_q: queue.Queue[_IpcJob] = queue.Queue(maxsize=max(4, history_queue_max))
        self._recovery_q: queue.Queue[_IpcJob] = queue.Queue(maxsize=max(4, recovery_queue_max))
        self._queues_by_tier: dict[str, queue.Queue[_IpcJob]] = {
            "ACTIVE_LIVE": self._active_q,
            "DOM": self._dom_q,
            "BACKGROUND_LIVE": self._live_q,
            "HISTORY": self._history_q,
            "RECOVERY": self._recovery_q,
        }
        self._live_burst_fairness = max(1, int(live_burst_fairness))
        self._history_yield_margin_s = max(0.0, float(history_yield_margin_sec))
        self._history_max_defer_s = max(0.05, float(history_max_defer_sec))
        self._max_recovery_attempts = max(1, int(max_recovery_attempts))
        self._backoff_base = max(0.01, float(recovery_backoff_base_sec))
        self._backoff_max = max(self._backoff_base, float(recovery_backoff_max_sec))
        self._metrics = metrics
        self._on_recovered = on_recovered

        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._ipc_state = "CONNECTED"
        self._recovery_in_progress = False
        self._recovery_attempts = 0
        self._last_success_utc_ms: int | None = None
        self._next_active_deadline_mono: float | None = None
        self._last_history_run_mono: float = time.monotonic()
        self._state_lock = threading.Lock()

    @property
    def ipc_state(self) -> str:
        with self._state_lock:
            return self._ipc_state

    @property
    def last_successful_ipc_utc_ms(self) -> int | None:
        with self._state_lock:
            return self._last_success_utc_ms

    @property
    def worker_thread_ident(self) -> int | None:
        return self._thread.ident if self._thread is not None else None

    def set_next_active_deadline(self, deadline_mono: float | None) -> None:
        """Inform IPC owner of the earliest upcoming ACTIVE_LIVE deadline."""
        with self._state_lock:
            self._next_active_deadline_mono = deadline_mono

    def _set_ipc_state(self, state: str) -> None:
        with self._state_lock:
            self._ipc_state = state
        if self._metrics:
            self._metrics.set_gauge("ipc_state", state)

    def _mark_success(self) -> None:
        now_ms = int(time.time() * 1000)
        with self._state_lock:
            self._last_success_utc_ms = now_ms
            self._ipc_state = "CONNECTED"
            self._recovery_attempts = 0
        if self._metrics:
            self._metrics.set_gauge("last_successful_ipc_utc_ms", now_ms)
            self._metrics.set_gauge("ipc_state", "CONNECTED")

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run_loop, name="mt5-ipc-owner", daemon=True)
        self._thread.start()

    def stop(self, timeout_sec: float = 2.0) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=timeout_sec)

    async def _submit_tier(
        self,
        tier: str,
        fn: Callable[[], Any],
        *,
        timeout_sec: float,
        is_history: bool = False,
    ) -> Any:
        self.start()
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        now_m = time.monotonic()
        job = _IpcJob(
            fn=fn,
            loop=loop,
            future=fut,
            enqueued_mono=now_m,
            tier=tier,
            deadline_mono=now_m + timeout_sec,
            is_history=is_history,
        )
        target_q = self._queues_by_tier[tier]
        try:
            target_q.put_nowait(job)
        except queue.Full as exc:
            if self._metrics:
                self._metrics.inc("queue_overloaded_count")
            raise RuntimeError(f"OVERLOADED: {tier} IPC queue full") from exc
        self._wake.set()
        return await asyncio.wait_for(fut, timeout=timeout_sec)

    async def submit_active_live(self, fn: Callable[[], Any], *, timeout_sec: float = 2.0) -> Any:
        """Schedule a top-priority ACTIVE_LIVE IPC operation."""
        return await self._submit_tier("ACTIVE_LIVE", fn, timeout_sec=timeout_sec)

    async def submit_dom(self, fn: Callable[[], Any], *, timeout_sec: float = 2.0) -> Any:
        """Schedule a DOM IPC operation."""
        return await self._submit_tier("DOM", fn, timeout_sec=timeout_sec)

    async def submit_live(
        self,
        fn: Callable[[], Any],
        *,
        timeout_sec: float = 5.0,
        tier: str = "BACKGROUND_LIVE",
    ) -> Any:
        """Schedule a live IPC operation (defaults to BACKGROUND_LIVE; supports ACTIVE_LIVE/DOM)."""
        chosen = tier if tier in self._queues_by_tier else "BACKGROUND_LIVE"
        return await self._submit_tier(chosen, fn, timeout_sec=timeout_sec)

    async def submit_history(self, fn: Callable[[], Any], *, deadline_sec: float = 4.0) -> Any:
        """Schedule a bounded, deadline-aware HISTORY IPC operation."""
        return await self._submit_tier("HISTORY", fn, timeout_sec=deadline_sec, is_history=True)

    async def submit_recovery(self, fn: Callable[[], Any], *, deadline_sec: float = 5.0) -> Any:
        """Schedule a RECOVERY IPC operation (lowest priority, bounded)."""
        return await self._submit_tier("RECOVERY", fn, timeout_sec=deadline_sec, is_history=True)

    def classify_ipc_result(self, result: Any, exc: BaseException | None = None) -> str:
        """Classify an MT5 IPC outcome as 'ok', 'no_data', or 'ipc_error'."""
        if exc is not None:
            return "ipc_error"
        if result is not None:
            return "ok"
        last_err_fn = getattr(self._adapter, "last_error", None)
        if callable(last_err_fn):
            try:
                err = last_err_fn()
                if isinstance(err, tuple) and len(err) >= 1:
                    code = int(err[0])
                    # MT5 RES_S_OK=1, 0, RES_E_NOT_FOUND=-1: quiet/closed/unlisted symbol, NOT an IPC crash
                    if code in (0, 1, -1):
                        return "no_data"
                    return "ipc_error"
            except Exception:  # noqa: BLE001
                return "ipc_error"
        return "no_data"

    def recover_ipc(self) -> bool:
        """Controlled single-threaded IPC recovery: shutdown + connect without spawning duplicate terminals."""
        if self._recovery_in_progress:
            return False
        self._recovery_in_progress = True
        self._set_ipc_state("RECOVERING")
        t_start = time.monotonic()
        try:
            backoff = self._backoff_base
            for attempt in range(1, self._max_recovery_attempts + 1):
                if self._stop.is_set():
                    return False
                self._recovery_attempts = attempt
                if self._metrics:
                    self._metrics.inc("ipc_reconnects")
                try:
                    shutdown_fn = getattr(self._adapter, "shutdown", None)
                    if callable(shutdown_fn):
                        shutdown_fn()
                    connect_fn = getattr(self._adapter, "connect", None)
                    if callable(connect_fn) and bool(connect_fn()):
                        if self._on_recovered is not None:
                            self._on_recovered()
                        self._mark_success()
                        if self._metrics:
                            self._metrics.recovery_duration_ms.observe((time.monotonic() - t_start) * 1000.0)
                        return True
                except Exception as exc:  # noqa: BLE001
                    logger.warning("mt5_ipc: recovery attempt %d failed: %s", attempt, exc)
                if attempt < self._max_recovery_attempts:
                    self._stop.wait(timeout=backoff)
                    backoff = min(self._backoff_max, backoff * 2.0)

            self._set_ipc_state("IPC_DOWN")
            return False
        finally:
            self._recovery_in_progress = False

    def _finish_job_ok(self, job: _IpcJob, value: Any) -> None:
        if not job.loop.is_closed():
            with contextlib.suppress(RuntimeError):
                job.loop.call_soon_threadsafe(_safe_set_result, job.future, value)

    def _finish_job_err(self, job: _IpcJob, exc: BaseException) -> None:
        if not job.loop.is_closed():
            with contextlib.suppress(RuntimeError):
                job.loop.call_soon_threadsafe(_safe_set_exception, job.future, exc)

    def _execute_job(self, job: _IpcJob) -> None:
        # Cancel expired or caller-cancelled Futures BEFORE touching MT5 IPC
        if job.future.done():
            return
        t_start = time.monotonic()
        if job.deadline_mono is not None and t_start >= job.deadline_mono:
            self._finish_job_err(job, TimeoutError(f"IPC {job.tier} job deadline expired before execution"))
            return
        wait_ms = max(0.0, (t_start - job.enqueued_mono) * 1000.0)
        try:
            res = job.fn()
            exec_ms = max(0.0, (time.monotonic() - t_start) * 1000.0)
            if self._metrics:
                self._metrics.observe_ipc_tier(job.tier, wait_ms=wait_ms, exec_ms=exec_ms)
            status = self.classify_ipc_result(res)
            if status == "ok":
                self._mark_success()
            elif status == "ipc_error":
                if self._metrics:
                    self._metrics.inc("ipc_errors")
                self.recover_ipc()
            self._finish_job_ok(job, res)
        except Exception as exc:  # noqa: BLE001
            exec_ms = max(0.0, (time.monotonic() - t_start) * 1000.0)
            if self._metrics:
                self._metrics.observe_ipc_tier(job.tier, wait_ms=wait_ms, exec_ms=exec_ms)
                self._metrics.inc("ipc_errors")
            self.recover_ipc()
            self._finish_job_err(job, exc)

    def _can_run_history_now(self, now_mono: float) -> bool:
        """Allow HISTORY only if no ACTIVE_LIVE deadline is imminent, unless anti-starvation budget expired."""
        if (now_mono - self._last_history_run_mono) >= self._history_max_defer_s:
            return True
        with self._state_lock:
            next_dl = self._next_active_deadline_mono
        if next_dl is None:
            return True
        return (next_dl - now_mono) > self._history_yield_margin_s

    def _pop_nowait(self, q: queue.Queue[_IpcJob]) -> _IpcJob | None:
        try:
            return q.get_nowait()
        except queue.Empty:
            return None

    def _run_loop(self) -> None:
        bg_streak = 0
        while not self._stop.is_set():
            now_m = time.monotonic()
            # 1. ACTIVE_LIVE always preempts everything
            job = self._pop_nowait(self._active_q)

            # 2. DOM (tied to actively viewed instruments)
            if job is None:
                job = self._pop_nowait(self._dom_q)

            # 3. Fairness between BACKGROUND_LIVE and HISTORY (deadline-aware wrt ACTIVE_LIVE)
            if job is None:
                prefer_history = (
                    bg_streak >= self._live_burst_fairness
                    and not self._history_q.empty()
                    and self._can_run_history_now(now_m)
                )
                if prefer_history:
                    job = self._pop_nowait(self._history_q)
                    if job is not None:
                        bg_streak = 0
                        self._last_history_run_mono = now_m

            if job is None:
                job = self._pop_nowait(self._live_q)
                if job is not None:
                    bg_streak += 1

            if job is None and self._can_run_history_now(now_m):
                job = self._pop_nowait(self._history_q)
                if job is not None:
                    bg_streak = 0
                    self._last_history_run_mono = now_m

            if job is None and self._can_run_history_now(now_m):
                job = self._pop_nowait(self._recovery_q)
                if job is not None:
                    bg_streak = 0
                    self._last_history_run_mono = now_m

            if job is not None:
                self._execute_job(job)
                continue

            self._wake.wait(timeout=0.020)
            self._wake.clear()
