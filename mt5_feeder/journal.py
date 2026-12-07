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

import json
import logging
import os
import queue
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .protocol import dumps_strict

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class JournalRecord:
    seq: int
    enqueued_utc_ms: int
    event: dict[str, Any]


class OrderedJournal:
    """Bounded ordered event journal supporting idempotent retry, ACK tracking, replay, and non-blocking disk spool.

    Disk durability policy:
    - `fsync_policy="none"`: OS page-cache flush only (zero Hot Lane stall).
    - `fsync_policy="periodic"`: background writer fsyncs at most once every `fsync_interval_sec`
      (explicit bounded crash-loss window, zero Hot Lane stall).
    - `fsync_policy="batch"`: background writer fsyncs every flushed batch (zero Hot Lane stall).
    - Rotation caps disk usage at `max_spool_bytes` (keeps 1 rotated `.1` file).
    """

    def __init__(
        self,
        *,
        feed_id: str,
        stream_epoch: str,
        max_events_per_instrument: int = 4096,
        spool_path: str | Path | None = None,
        checkpoint_path: str | Path | None = None,
        fsync_policy: str = "periodic",
        fsync_interval_sec: float = 1.0,
        max_spool_bytes: int = 64 * 1024 * 1024,
        spool_queue_max: int = 8192,
        async_spool: bool | None = None,
    ) -> None:
        self.feed_id = feed_id
        self.stream_epoch = stream_epoch
        self._max_per_inst = max(16, int(max_events_per_instrument))
        self._spool_path = Path(spool_path) if spool_path else None
        self._checkpoint_path = (
            Path(checkpoint_path)
            if checkpoint_path
            else (self._spool_path.with_suffix(".checkpoints.json") if self._spool_path else None)
        )
        self._fsync_policy = fsync_policy if fsync_policy in ("none", "periodic", "batch") else "periodic"
        self._fsync_interval_sec = max(0.05, float(fsync_interval_sec))
        self._max_spool_bytes = max(1024 * 1024, int(max_spool_bytes))
        self._async_spool = (self._fsync_policy != "batch") if async_spool is None else bool(async_spool)
        self._lock = threading.Lock()

        self._next_seq: dict[str, int] = {}
        self._acked_seq: dict[str, int] = {}
        self._evicted_before_seq: dict[str, int] = {}
        self._buffers: dict[str, deque[JournalRecord]] = {}

        self.spool_dropped_writes: int = 0
        self.spool_rotations: int = 0
        self.spool_recovered_events: int = 0

        self._spool_q: queue.Queue[list[str] | None] | None = None
        self._spool_stop = threading.Event()
        self._spool_thread: threading.Thread | None = None
        self._last_fsync_mono: float = time.monotonic()

        if self._spool_path is not None:
            self._spool_path.parent.mkdir(parents=True, exist_ok=True)
            if self._async_spool:
                self._spool_q = queue.Queue(maxsize=max(64, int(spool_queue_max)))
                self._spool_thread = threading.Thread(
                    target=self._spool_writer_loop,
                    name="mt5-journal-spool",
                    daemon=True,
                )
                self._spool_thread.start()

    def _rotate_spool_if_needed(self) -> None:
        if self._spool_path is None or not self._spool_path.exists():
            return
        try:
            if self._spool_path.stat().st_size >= self._max_spool_bytes:
                rotated = self._spool_path.with_suffix(self._spool_path.suffix + ".1")
                if rotated.exists():
                    rotated.unlink()
                self._spool_path.replace(rotated)
                self.spool_rotations += 1
        except OSError as exc:
            logger.warning("mt5_journal: spool rotation error: %s", exc)

    def _write_spool_lines_sync(self, lines: list[str]) -> None:
        if not lines or self._spool_path is None:
            return
        try:
            self._rotate_spool_if_needed()
            with self._spool_path.open("a", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
                now_m = time.monotonic()
                if self._fsync_policy == "batch" or (
                    self._fsync_policy == "periodic"
                    and (now_m - self._last_fsync_mono) >= self._fsync_interval_sec
                ):
                    fh.flush()
                    os.fsync(fh.fileno())
                    self._last_fsync_mono = now_m
        except OSError as exc:
            logger.warning("mt5_journal: spool write failed: %s", exc)

    def _spool_writer_loop(self) -> None:
        assert self._spool_q is not None
        while not self._spool_stop.is_set() or not self._spool_q.empty():
            try:
                first = self._spool_q.get(timeout=0.2)
            except queue.Empty:
                continue
            if first is None:
                break
            batch: list[str] = list(first)
            while len(batch) < 512:
                try:
                    nxt = self._spool_q.get_nowait()
                except queue.Empty:
                    break
                if nxt is None:
                    self._spool_stop.set()
                    break
                batch.extend(nxt)
            self._write_spool_lines_sync(batch)

    def _enqueue_spool_lines(self, lines: list[str]) -> None:
        if not lines or self._spool_path is None:
            return
        if self._spool_q is not None:
            try:
                self._spool_q.put_nowait(lines)
            except queue.Full:
                self.spool_dropped_writes += len(lines)
        else:
            self._write_spool_lines_sync(lines)

    def flush_spool(self, timeout_sec: float = 2.0) -> None:
        """Wait briefly for async spool queue to drain (used in tests and graceful shutdown)."""
        if self._spool_q is None:
            return
        deadline = time.monotonic() + max(0.05, timeout_sec)
        while not self._spool_q.empty() and time.monotonic() < deadline:
            time.sleep(0.01)

    def save_checkpoints(self) -> None:
        """Persist current acked_seq and next_seq watermarks atomically for restart recovery."""
        if self._checkpoint_path is None:
            return
        with self._lock:
            payload = {
                "feed_id": self.feed_id,
                "stream_epoch": self.stream_epoch,
                "saved_utc_ms": int(time.time() * 1000),
                "acked_seq": dict(self._acked_seq),
                "next_seq": dict(self._next_seq),
            }
        try:
            self._checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._checkpoint_path.with_suffix(".tmp")
            tmp.write_text(dumps_strict(payload), encoding="utf-8")
            tmp.replace(self._checkpoint_path)
        except OSError as exc:
            logger.warning("mt5_journal: checkpoint save failed: %s", exc)

    def recover_from_spool(self) -> int:
        """Recover unacked events and sequence checkpoints from disk after Python Feeder restart."""
        recovered = 0
        if self._checkpoint_path is not None and self._checkpoint_path.is_file():
            try:
                cp = json.loads(self._checkpoint_path.read_text(encoding="utf-8"))
                if isinstance(cp, dict) and cp.get("feed_id") == self.feed_id:
                    with self._lock:
                        for iid, seq in (cp.get("acked_seq") or {}).items():
                            if isinstance(seq, int) and seq > self._acked_seq.get(iid, 0):
                                self._acked_seq[iid] = seq
                        for iid, seq in (cp.get("next_seq") or {}).items():
                            if isinstance(seq, int) and seq > self._next_seq.get(iid, 1):
                                self._next_seq[iid] = seq
            except Exception as exc:  # noqa: BLE001
                logger.warning("mt5_journal: checkpoint load failed: %s", exc)

        if self._spool_path is None:
            return 0
        candidates = [
            self._spool_path.with_suffix(self._spool_path.suffix + ".1"),
            self._spool_path,
        ]
        now_ms = int(time.time() * 1000)
        for path in candidates:
            if not path.is_file():
                continue
            try:
                with path.open("r", encoding="utf-8") as fh:
                    for raw_line in fh:
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            row = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(row, dict):
                            continue
                        if row.get("feed_id") != self.feed_id:
                            continue
                        inst_id = str(row.get("instrument_id") or "")
                        seq = row.get("seq")
                        ev = row.get("event")
                        if not inst_id or not isinstance(seq, int) or not isinstance(ev, dict):
                            continue
                        with self._lock:
                            acked = self._acked_seq.get(inst_id, 0)
                            if seq >= self._next_seq.get(inst_id, 1):
                                self._next_seq[inst_id] = seq + 1
                            if seq <= acked:
                                continue
                            buf = self._buffers.setdefault(inst_id, deque())
                            if buf and seq <= buf[-1].seq:
                                continue
                            if len(buf) >= self._max_per_inst:
                                evicted = buf.popleft()
                                self._evicted_before_seq[inst_id] = max(
                                    self._evicted_before_seq.get(inst_id, 1),
                                    evicted.seq + 1,
                                )
                            buf.append(JournalRecord(seq=seq, enqueued_utc_ms=now_ms, event=ev))
                            recovered += 1
            except OSError as exc:
                logger.warning("mt5_journal: spool recovery read failed (%s): %s", path, exc)
        self.spool_recovered_events += recovered
        return recovered

    def close(self) -> None:
        """Flush checkpoints and stop background spool writer cleanly."""
        self.save_checkpoints()
        if self._spool_q is not None:
            self._spool_stop.set()
            try:
                self._spool_q.put_nowait(None)
            except queue.Full:
                logger.debug("mt5_journal: spool queue full during shutdown")
            if self._spool_thread is not None and self._spool_thread.is_alive():
                self._spool_thread.join(timeout=2.0)

    def allocate_seq(self, instrument_id: str) -> int:
        with self._lock:
            seq = self._next_seq.get(instrument_id, 1)
            self._next_seq[instrument_id] = seq + 1
            return seq

    def append(self, instrument_id: str, event: dict[str, Any], *, now_utc_ms: int | None = None) -> int:
        """Append an event atomically, preserving pre-allocated monotonic `seq` or assigning the next one."""
        ts = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        spool_line: str | None = None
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
                spool_line = dumps_strict(
                    {
                        "feed_id": self.feed_id,
                        "stream_epoch": self.stream_epoch,
                        "instrument_id": instrument_id,
                        "seq": seq,
                        "event": event,
                    }
                )
        if spool_line is not None:
            self._enqueue_spool_lines([spool_line])
        return seq

    def append_batch(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        *,
        now_utc_ms: int | None = None,
    ) -> list[int]:
        """Append multiple ordered events for one instrument under a single lock & non-blocking spool enqueue."""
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
        if spool_lines:
            self._enqueue_spool_lines(spool_lines)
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
