"""Ordered per-instrument journal and replay buffer for MT5 Feeder V2.

Invariants (Master Spec Sections 4, 5, 7):
- Monotonic local sequence numbers per (feed_id, stream_epoch, instrument_id).
- Delivery ACK advances ONLY upon explicit receiver durable confirmation (`ack()`).
  A failed WebSocket send NEVER advances ACK or commits delivery state.
- Bounded memory retention per instrument; if a consumer requests replay from an
  evicted sequence, `replay_from()` explicitly signals `expired=True` so the caller
  emits a `gap` (`REPLAY_EXPIRED`) instead of silently dropping history.
- Optional append-only JSONL durability spool (`spool_path`) with explicit fsync policy.
"""

from __future__ import annotations

import os
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .protocol import dumps_strict


@dataclass(frozen=True)
class JournalRecord:
    seq: int
    enqueued_utc_ms: int
    event: dict[str, Any]


class OrderedJournal:
    """Bounded ordered event journal supporting idempotent retry, ACK tracking, and replay."""

    def __init__(
        self,
        *,
        feed_id: str,
        stream_epoch: str,
        max_events_per_instrument: int = 4096,
        spool_path: str | Path | None = None,
        fsync_policy: str = "none",
    ) -> None:
        self.feed_id = feed_id
        self.stream_epoch = stream_epoch
        self._max_per_inst = max(16, int(max_events_per_instrument))
        self._spool_path = Path(spool_path) if spool_path else None
        self._fsync_policy = fsync_policy if fsync_policy in ("none", "batch") else "none"
        self._lock = threading.Lock()

        self._next_seq: dict[str, int] = {}
        self._acked_seq: dict[str, int] = {}
        self._evicted_before_seq: dict[str, int] = {}
        self._buffers: dict[str, deque[JournalRecord]] = {}

        if self._spool_path is not None:
            self._spool_path.parent.mkdir(parents=True, exist_ok=True)

    def allocate_seq(self, instrument_id: str) -> int:
        with self._lock:
            seq = self._next_seq.get(instrument_id, 1)
            self._next_seq[instrument_id] = seq + 1
            return seq

    def append(self, instrument_id: str, event: dict[str, Any], *, now_utc_ms: int | None = None) -> int:
        """Append an event atomically, preserving pre-allocated monotonic `seq` or assigning the next one."""
        ts = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        with self._lock:
            buf = self._buffers.get(instrument_id)
            if buf is None:
                buf = deque()
                self._buffers[instrument_id] = buf

            last_stored = buf[-1].seq if buf else 0
            expected_seq = self._next_seq.get(instrument_id, 1)
            ev_seq = event.get("seq")
            if isinstance(ev_seq, int) and ev_seq > last_stored:
                seq = ev_seq
                if seq >= expected_seq:
                    self._next_seq[instrument_id] = seq + 1
            else:
                seq = max(expected_seq, last_stored + 1)
                self._next_seq[instrument_id] = seq + 1
                event = {**event, "seq": seq}

            if len(buf) >= self._max_per_inst:
                evicted = buf.popleft()
                self._evicted_before_seq[instrument_id] = evicted.seq + 1

            buf.append(JournalRecord(seq=seq, enqueued_utc_ms=ts, event=event))

            if self._spool_path is not None:
                line = dumps_strict(
                    {
                        "feed_id": self.feed_id,
                        "stream_epoch": self.stream_epoch,
                        "instrument_id": instrument_id,
                        "seq": seq,
                        "event": event,
                    }
                )
                with self._spool_path.open("a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
                    if self._fsync_policy == "batch":
                        fh.flush()
                        os.fsync(fh.fileno())
            return seq

    def append_batch(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        *,
        now_utc_ms: int | None = None,
    ) -> list[int]:
        """Append multiple ordered events for one instrument under a single lock & single spool write."""
        if not events:
            return []
        ts = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        seqs: list[int] = []
        spool_lines: list[str] = []
        with self._lock:
            buf = self._buffers.get(instrument_id)
            if buf is None:
                buf = deque()
                self._buffers[instrument_id] = buf
            for event in events:
                last_stored = buf[-1].seq if buf else 0
                expected_seq = self._next_seq.get(instrument_id, 1)
                ev_seq = event.get("seq")
                if isinstance(ev_seq, int) and ev_seq > last_stored:
                    seq = ev_seq
                    if seq >= expected_seq:
                        self._next_seq[instrument_id] = seq + 1
                else:
                    seq = max(expected_seq, last_stored + 1)
                    self._next_seq[instrument_id] = seq + 1
                    event = {**event, "seq": seq}
                if len(buf) >= self._max_per_inst:
                    evicted = buf.popleft()
                    self._evicted_before_seq[instrument_id] = max(
                        self._evicted_before_seq.get(instrument_id, 1),
                        evicted.seq + 1,
                    )
                buf.append(JournalRecord(seq=seq, enqueued_utc_ms=ts, event=event))
                seqs.append(seq)
                if self._spool_path is not None:
                    spool_lines.append(
                        dumps_strict(
                            {
                                "feed_id": self.feed_id,
                                "stream_epoch": self.stream_epoch,
                                "instrument_id": instrument_id,
                                "seq": seq,
                                "event": event,
                            }
                        )
                    )
            if spool_lines and self._spool_path is not None:
                with self._spool_path.open("a", encoding="utf-8") as fh:
                    fh.write("\n".join(spool_lines) + "\n")
                    if self._fsync_policy == "batch":
                        fh.flush()
                        os.fsync(fh.fileno())
        return seqs

    def ack(self, instrument_id: str, highest_contiguous_durable_seq: int) -> int:
        """Advance delivery ACK cursor monotonically for `instrument_id`."""
        with self._lock:
            prev = self._acked_seq.get(instrument_id, 0)
            if highest_contiguous_durable_seq > prev:
                self._acked_seq[instrument_id] = int(highest_contiguous_durable_seq)
            return self._acked_seq.get(instrument_id, 0)

    def acked_seq(self, instrument_id: str) -> int:
        with self._lock:
            return self._acked_seq.get(instrument_id, 0)

    def latest_seq(self, instrument_id: str) -> int:
        with self._lock:
            return max(0, self._next_seq.get(instrument_id, 1) - 1)

    def latest_global_acked_seq(self) -> int:
        with self._lock:
            if not self._acked_seq:
                return 0
            return max(self._acked_seq.values())

    def unacked_events(self, instrument_id: str, *, max_items: int = 256) -> list[dict[str, Any]]:
        """Return ordered events with seq > acked_seq without mutating ACK state."""
        with self._lock:
            acked = self._acked_seq.get(instrument_id, 0)
            buf = self._buffers.get(instrument_id)
            if not buf:
                return []
            out: list[dict[str, Any]] = []
            for rec in buf:
                if rec.seq > acked:
                    out.append(rec.event)
                    if len(out) >= max_items:
                        break
            return out

    def replay_from(
        self,
        instrument_id: str,
        after_seq: int,
        *,
        max_items: int = 1000,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Return `(events, expired)` strictly after `after_seq`.

        If `after_seq + 1 < earliest_retained_seq`, `expired` is True so callers emit `REPLAY_EXPIRED`.
        """
        with self._lock:
            evicted_before = self._evicted_before_seq.get(instrument_id, 1)
            expired = (after_seq + 1) < evicted_before
            buf = self._buffers.get(instrument_id)
            if not buf:
                return [], expired
            out: list[dict[str, Any]] = []
            for rec in buf:
                if rec.seq > after_seq:
                    out.append(rec.event)
                    if len(out) >= max_items:
                        break
            return out, expired

    def queue_stats(self, *, now_utc_ms: int | None = None) -> tuple[int, int]:
        """Return `(unacked_count, oldest_unacked_age_ms)` across all instruments."""
        now_ms = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        unacked = 0
        oldest_ts: int | None = None
        with self._lock:
            for inst_id, buf in self._buffers.items():
                acked = self._acked_seq.get(inst_id, 0)
                for rec in buf:
                    if rec.seq > acked:
                        unacked += 1
                        if oldest_ts is None or rec.enqueued_utc_ms < oldest_ts:
                            oldest_ts = rec.enqueued_utc_ms
        oldest_age = max(0, now_ms - oldest_ts) if oldest_ts is not None else 0
        return unacked, oldest_age

    def instruments_with_unacked(self) -> list[str]:
        with self._lock:
            out: list[str] = []
            for inst_id, buf in self._buffers.items():
                acked = self._acked_seq.get(inst_id, 0)
                if buf and buf[-1].seq > acked:
                    out.append(inst_id)
            return out
