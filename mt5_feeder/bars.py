"""Authoritative OHLCV Bar Tracker for Read-Only MT5 Feeder (Protocol V2).

Produces authoritative `bar_update` messages directly from MT5 `CopyRates` without
continuously polling all 358 x 7 timeframes:
- Priority 1: Reconnect catch-up for missed closed bars (`final=True, authoritative=True`).
- Priority 2: Active / subscribed instruments (all 7 spec timeframes: M1..D1) with bounded
  forming-bar refresh cadence + immediate boundary-close reconciliation.
- Priority 3: Recently ticking catalog instruments at timeframe close boundaries (M1/M5/M15/H1).
- Strict per-cycle IPC call budget (`max_ipc_calls_per_cycle`) so tick capture is never starved.
- Honest `tick_volume` and nullable `real_volume` (never fabricated).
- Bounded memory for tracked revisions, watermarks, and recent-activity indices.
"""

from __future__ import annotations

import math
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from .protocol import build_bar_update
from .symbols import InstrumentRecord

TIMEFRAME_MS: dict[str, int] = {
    "M1": 60_000,
    "M5": 300_000,
    "M15": 900_000,
    "M30": 1_800_000,
    "H1": 3_600_000,
    "H4": 14_400_000,
    "D1": 86_400_000,
}

ALL_TIMEFRAMES: tuple[str, ...] = ("M1", "M5", "M15", "M30", "H1", "H4", "D1")
BOUNDARY_ONLY_TIMEFRAMES: tuple[str, ...] = ("M1", "M5", "M15", "H1")

ACTIVE_FORMING_INTERVAL_SEC: dict[str, float] = {
    "M1": 2.0,
    "M5": 3.0,
    "M15": 5.0,
    "M30": 10.0,
    "H1": 15.0,
    "H4": 30.0,
    "D1": 60.0,
}


@dataclass(frozen=True, slots=True)
class BarPollTask:
    instrument_id: str
    timeframe: str
    count: int
    reason: str  # "reconnect" | "boundary_close" | "active_forming"


@dataclass(slots=True)
class _BarRevisionState:
    revision: int
    final: bool
    signature: tuple[Any, ...]


def sanitize_copy_rates_v2(raw_bars: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Sanitize raw CopyRates V2 rows preserving honest tick_volume and nullable real_volume."""
    by_ts: dict[int, dict[str, Any]] = {}
    for row in raw_bars:
        if not isinstance(row, dict):
            continue
        raw_ts = row.get("open_time_utc_ms", row.get("time_utc_ms", row.get("time")))
        if raw_ts is None:
            continue
        try:
            ts_int = int(raw_ts)
            open_ms = ts_int * 1000 if ts_int < 10_000_000_000 else ts_int
            o = float(row["open"])
            h = float(row["high"])
            lo = float(row["low"])
            c = float(row["close"])
        except (KeyError, TypeError, ValueError):
            continue
        if open_ms <= 0 or not all(math.isfinite(x) and x > 0 for x in (o, h, lo, c)):
            continue

        eff_high = max(h, o, c, lo)
        eff_low = min(lo, o, c, h)
        if eff_low <= 0 or eff_high < eff_low:
            continue

        tv_raw = row.get("tick_volume")
        if tv_raw is None:
            tv_raw = row.get("volume", 0)
        try:
            tv_f = float(tv_raw) if tv_raw is not None else 0.0
            tick_vol = max(0, int(tv_f)) if math.isfinite(tv_f) else 0
        except (TypeError, ValueError):
            tick_vol = 0

        rv_raw = row.get("real_volume")
        real_vol: float | None = None
        if rv_raw is not None and not isinstance(rv_raw, bool):
            try:
                rv_f = float(rv_raw)
                if math.isfinite(rv_f) and rv_f >= 0.0:
                    real_vol = rv_f
            except (TypeError, ValueError):
                real_vol = None

        by_ts[open_ms] = {
            "open_time_utc_ms": open_ms,
            "open": o,
            "high": eff_high,
            "low": eff_low,
            "close": c,
            "tick_volume": tick_vol,
            "real_volume": real_vol,
        }
    return [by_ts[k] for k in sorted(by_ts.keys())]


class AuthoritativeBarTracker:
    """Schedules bounded MT5 CopyRates checks and builds deduplicated Protocol V2 `bar_update` frames."""

    def __init__(
        self,
        *,
        max_ipc_calls_per_cycle: int = 4,
        max_reconnect_bars: int = 50,
        max_recent_instruments: int = 128,
        recent_activity_ttl_sec: float = 600.0,
        max_bar_states: int = 4096,
    ) -> None:
        self.max_ipc_calls_per_cycle = max(1, int(max_ipc_calls_per_cycle))
        self.max_reconnect_bars = max(2, min(200, int(max_reconnect_bars)))
        self._max_recent = max(8, int(max_recent_instruments))
        self._recent_ttl_sec = max(30.0, float(recent_activity_ttl_sec))
        self._max_bar_states = max(64, int(max_bar_states))

        # Priority 1: explicitly active / subscribed instruments (DOM, chart, get_bars)
        self._active_instruments: set[str] = set()
        # Priority 2: recently ticking instruments (bounded LRU -> last tick monotonic time)
        self._recent_instruments: OrderedDict[str, float] = OrderedDict()
        # Pending reconnect catch-up pairs: (instrument_id, timeframe)
        self._reconnect_queue: OrderedDict[tuple[str, str], None] = OrderedDict()

        # Scheduling metadata per (instrument_id, timeframe)
        self._last_poll_mono: dict[tuple[str, str], float] = {}
        self._last_bucket_ms: dict[tuple[str, str], int] = {}
        self._last_finalized_open_ms: OrderedDict[tuple[str, str], int] = OrderedDict()
        # Bounded bar revision & dedup state per (instrument_id, timeframe, open_time_utc_ms)
        self._bar_states: OrderedDict[tuple[str, str, int], _BarRevisionState] = OrderedDict()
        self._rr_cursor: int = 0

    def mark_active(self, instrument_id: str) -> None:
        if instrument_id:
            self._active_instruments.add(instrument_id)

    def unmark_active(self, instrument_id: str) -> None:
        self._active_instruments.discard(instrument_id)

    def note_tick_activity(self, instrument_id: str, *, now_mono: float | None = None) -> None:
        if not instrument_id:
            return
        t = now_mono if now_mono is not None else time.monotonic()
        self._recent_instruments[instrument_id] = t
        self._recent_instruments.move_to_end(instrument_id)
        while len(self._recent_instruments) > self._max_recent:
            self._recent_instruments.popitem(last=False)

    def mark_reconnect(self) -> None:
        """Queue missed-bar catch-up for all active and previously tracked instruments after reconnect."""
        for iid in sorted(self._active_instruments):
            for tf in ALL_TIMEFRAMES:
                self._reconnect_queue[(iid, tf)] = None
        for iid, tf in list(self._last_finalized_open_ms.keys()):
            if iid in self._active_instruments or iid in self._recent_instruments:
                self._reconnect_queue[(iid, tf)] = None
        # Clear non-final dedup signatures so forming bars re-emit cleanly after reconnect
        for key, st in list(self._bar_states.items()):
            if not st.final:
                self._bar_states[key] = _BarRevisionState(
                    revision=st.revision,
                    final=False,
                    signature=(),
                )

    def _prune_stale_recent(self, now_mono: float) -> None:
        cutoff = now_mono - self._recent_ttl_sec
        while self._recent_instruments:
            _oldest_iid, oldest_ts = next(iter(self._recent_instruments.items()))
            if oldest_ts < cutoff:
                self._recent_instruments.popitem(last=False)
            else:
                break

    def collect_due_tasks(
        self,
        *,
        now_utc_ms: int | None = None,
        now_mono: float | None = None,
        budget: int | None = None,
    ) -> list[BarPollTask]:
        """Select up to `budget` (default `max_ipc_calls_per_cycle`) due CopyRates tasks."""
        utc_ms = now_utc_ms if now_utc_ms is not None else int(time.time() * 1000)
        mono = now_mono if now_mono is not None else time.monotonic()
        cap = self.max_ipc_calls_per_cycle if budget is None else max(1, int(budget))
        self._prune_stale_recent(mono)

        tasks: list[BarPollTask] = []
        scheduled_keys: set[tuple[str, str]] = set()

        # 1. Highest priority: reconnect catch-up for missed bars
        while self._reconnect_queue and len(tasks) < cap:
            (iid, tf), _ = self._reconnect_queue.popitem(last=False)
            tf_ms = TIMEFRAME_MS.get(tf)
            if tf_ms is None:
                continue
            last_fin = self._last_finalized_open_ms.get((iid, tf))
            if last_fin is not None and utc_ms > last_fin:
                missed = int((utc_ms - last_fin) // tf_ms) + 2
                count = max(2, min(missed, self.max_reconnect_bars))
            else:
                count = 3
            tasks.append(BarPollTask(instrument_id=iid, timeframe=tf, count=count, reason="reconnect"))
            scheduled_keys.add((iid, tf))
            self._last_poll_mono[(iid, tf)] = mono
            self._last_bucket_ms[(iid, tf)] = (utc_ms // tf_ms) * tf_ms

        if len(tasks) >= cap:
            return tasks

        # 2. Active / subscribed instruments: boundary close first, then forming-bar cadence
        active_candidates: list[tuple[str, str]] = [
            (iid, tf) for iid in sorted(self._active_instruments) for tf in ALL_TIMEFRAMES
        ]
        if active_candidates:
            n = len(active_candidates)
            start = self._rr_cursor % n
            rotated = active_candidates[start:] + active_candidates[:start]

            # 2a. Boundary crossings for active instruments
            for iid, tf in rotated:
                if len(tasks) >= cap:
                    break
                key = (iid, tf)
                if key in scheduled_keys:
                    continue
                tf_ms = TIMEFRAME_MS[tf]
                cur_bucket = (utc_ms // tf_ms) * tf_ms
                prev_bucket = self._last_bucket_ms.get(key)
                if prev_bucket is not None and cur_bucket > prev_bucket:
                    missed = int((cur_bucket - prev_bucket) // tf_ms) + 2
                    count = max(2, min(missed, self.max_reconnect_bars))
                    tasks.append(BarPollTask(instrument_id=iid, timeframe=tf, count=count, reason="boundary_close"))
                    scheduled_keys.add(key)
                    self._last_poll_mono[key] = mono
                    self._last_bucket_ms[key] = cur_bucket

            # 2b. Forming-bar refresh cadence for active instruments
            for idx, (iid, tf) in enumerate(rotated):
                if len(tasks) >= cap:
                    break
                key = (iid, tf)
                if key in scheduled_keys:
                    continue
                tf_ms = TIMEFRAME_MS[tf]
                cur_bucket = (utc_ms // tf_ms) * tf_ms
                last_poll = self._last_poll_mono.get(key)
                cadence = ACTIVE_FORMING_INTERVAL_SEC[tf]
                if last_poll is None or (mono - last_poll) >= cadence:
                    tasks.append(BarPollTask(instrument_id=iid, timeframe=tf, count=2, reason="active_forming"))
                    scheduled_keys.add(key)
                    self._last_poll_mono[key] = mono
                    self._last_bucket_ms[key] = cur_bucket
                    self._rr_cursor = (start + idx + 1) % n

        if len(tasks) >= cap:
            return tasks

        # 3. Recently ticking (non-active) instruments: boundary close ONLY (M1/M5/M15/H1)
        for iid in list(self._recent_instruments.keys()):
            if len(tasks) >= cap:
                break
            if iid in self._active_instruments:
                continue
            for tf in BOUNDARY_ONLY_TIMEFRAMES:
                if len(tasks) >= cap:
                    break
                key = (iid, tf)
                if key in scheduled_keys:
                    continue
                tf_ms = TIMEFRAME_MS[tf]
                cur_bucket = (utc_ms // tf_ms) * tf_ms
                prev_bucket = self._last_bucket_ms.get(key)
                if prev_bucket is None:
                    # Initialize bucket watermark without hammering IPC immediately for all symbols
                    self._last_bucket_ms[key] = cur_bucket
                    continue
                if cur_bucket > prev_bucket:
                    tasks.append(BarPollTask(instrument_id=iid, timeframe=tf, count=2, reason="boundary_close"))
                    scheduled_keys.add(key)
                    self._last_poll_mono[key] = mono
                    self._last_bucket_ms[key] = cur_bucket

        return tasks

    def build_updates_from_rates(
        self,
        rec: InstrumentRecord,
        timeframe: str,
        raw_rates: list[dict[str, Any]],
        *,
        feed_id: str,
        stream_epoch: str,
        through_seq: int | None = None,
        now_utc_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        """Convert sanitized CopyRates rows into validated, deduplicated `bar_update` messages."""
        tf = timeframe.upper()
        tf_ms = TIMEFRAME_MS.get(tf)
        if tf_ms is None:
            return []
        bars = sanitize_copy_rates_v2(raw_rates)
        if not bars:
            return []

        utc_ms = now_utc_ms if now_utc_ms is not None else int(time.time() * 1000)
        newest_open_ms = bars[-1]["open_time_utc_ms"]
        chart_mode = rec.chart_mode if rec.chart_mode in ("BID", "LAST") else "BID"
        emitted: list[dict[str, Any]] = []

        for bar in bars:
            open_ms = int(bar["open_time_utc_ms"])
            close_ms = open_ms + tf_ms
            is_final = (open_ms < newest_open_ms) or (utc_ms >= close_ms)
            sig = (
                bar["open"],
                bar["high"],
                bar["low"],
                bar["close"],
                bar["tick_volume"],
                bar["real_volume"],
                is_final,
            )

            state_key = (rec.instrument_id, tf, open_ms)
            prev = self._bar_states.get(state_key)
            if prev is not None:
                # Never emit redundant identical bar or downgrade a finalized bar back to forming
                if prev.final and (not is_final or prev.signature == sig):
                    self._bar_states.move_to_end(state_key)
                    continue
                if prev.signature == sig:
                    self._bar_states.move_to_end(state_key)
                    continue
                next_rev = prev.revision + 1
            else:
                next_rev = 1

            msg = build_bar_update(
                feed_id=feed_id,
                stream_epoch=stream_epoch,
                instrument_id=rec.instrument_id,
                provider_id=rec.provider_id,
                broker_symbol=rec.broker_symbol,
                timeframe=tf,
                open_time_utc_ms=open_ms,
                close_time_utc_ms=close_ms,
                chart_mode=chart_mode,
                open_price=bar["open"],
                high_price=bar["high"],
                low_price=bar["low"],
                close_price=bar["close"],
                tick_volume=bar["tick_volume"],
                real_volume=bar["real_volume"],
                revision=next_rev,
                final=is_final,
                authoritative=True,
                through_seq=through_seq,
                quality_flags=[],
            )
            emitted.append(msg)

            self._bar_states[state_key] = _BarRevisionState(
                revision=next_rev,
                final=is_final,
                signature=sig,
            )
            self._bar_states.move_to_end(state_key)
            while len(self._bar_states) > self._max_bar_states:
                self._bar_states.popitem(last=False)

            if is_final:
                fin_key = (rec.instrument_id, tf)
                prev_fin = self._last_finalized_open_ms.get(fin_key, 0)
                if open_ms >= prev_fin:
                    self._last_finalized_open_ms[fin_key] = open_ms
                    self._last_finalized_open_ms.move_to_end(fin_key)
                    while len(self._last_finalized_open_ms) > self._max_bar_states:
                        self._last_finalized_open_ms.popitem(last=False)

        return emitted
