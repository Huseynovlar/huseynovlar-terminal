"""Ordered per-instrument journal and replay buffer for MT5 Feeder V2.

Invariants (Master Spec Sections 4, 5, 7 & Production Stability Hardening):
- Monotonic local sequence numbers per (feed_id, stream_epoch, instrument_id).
- Delivery ACK advances ONLY upon explicit receiver durable confirmation (`ack()`).
  A failed WebSocket send NEVER advances ACK or commits delivery state.
- Separate watermarks for actually delivered events (`acked_seq`) vs resolved
  sequences (`resolved_seq`, which also advances past explicitly declared
  unrecoverable gaps without confirming missing events as delivered).
- Independent LIVE vs Replay cursors (`live_sent_seq` vs `resolved_seq`) so fresh
  LIVE ticks are NEVER head-of-line blocked by an older unacked event.
- Segmented append-only JSONL durability spool (`spool_path`) with safe rotation:
  unacked segments are retained on disk and NEVER deleted while they contain
  `seq > resolved_seq` (up to an explicit hard disk cap / ENOSPC guard).
- Eviction from RAM does NOT imply data loss: before declaring an unrecoverable
  gap, `replay_unacked_events()` / `replay_from()` MUST check all available disk
  segments for `(feed_id, stream_epoch, instrument_id)`.
- Epoch rotation (`rotate_epoch`) preserves unacked events of the previous epoch
  on disk and in a bounded archived-epoch map instead of destroying them.
- O(instruments) `queue_stats()` and immediate RAM pruning of acked events so
  memory and CPU stay flat over 24h+ continuous operation.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import queue
import re
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .protocol import dumps_strict

logger = logging.getLogger(__name__)

_SEG_RE = re.compile(r"\.seg\.(\d+)\.jsonl$")


def _percentile_summary(samples: list[float]) -> dict[str, Any]:
    if not samples:
        return {"samples": 0, "p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0}
    ordered = sorted(samples)
    n = len(ordered)

    def _pct(p: float) -> float:
        idx = min(n - 1, max(0, int((p / 100.0) * (n - 1))))
        return round(float(ordered[idx]), 3)

    return {
        "samples": n,
        "p50": _pct(50.0),
        "p95": _pct(95.0),
        "p99": _pct(99.0),
        "max": round(float(ordered[-1]), 3),
    }


@dataclass(frozen=True)
class JournalRecord:
    seq: int
    enqueued_utc_ms: int
    event: dict[str, Any]
    is_replay: bool = False


@dataclass(frozen=True)
class ReplaySlice:
    """Result of querying unacked replay events for an instrument.

    `missing_range` is populated ONLY after verifying that both RAM and ALL
    available disk spool segments lack `[from_seq, to_seq]`.
    """

    events: list[dict[str, Any]]
    missing_range: tuple[int, int] | None = None
    from_disk: bool = False


class OrderedJournal:
    """Bounded ordered event journal supporting idempotent retry, separated LIVE/Replay cursors,
    safe segmented disk spool rotation, and O(instruments) queue telemetry.

    Disk durability policy:
    - `fsync_policy="none"`: OS page-cache flush only (zero Hot Lane stall).
    - `fsync_policy="periodic"`: background writer fsyncs at most once every `fsync_interval_sec`
      (explicit bounded crash-loss window, zero Hot Lane stall).
    - `fsync_policy="batch"`: background writer fsyncs every flushed batch (zero Hot Lane stall).
    - Rotation creates numbered segments `*.seg.<N>.jsonl` and only prunes segments whose
      events are fully resolved (`seq <= resolved_seq`), subject to `max_total_spool_bytes`.
    """

    def __init__(
        self,
        *,
        feed_id: str,
        stream_epoch: str,
        max_events_per_instrument: int = 4096,
        acked_retention_per_instrument: int = 64,
        spool_path: str | Path | None = None,
        checkpoint_path: str | Path | None = None,
        fsync_policy: str = "periodic",
        fsync_interval_sec: float = 1.0,
        max_spool_bytes: int = 64 * 1024 * 1024,
        max_total_spool_bytes: int | None = None,
        spool_queue_max: int = 8192,
        async_spool: bool | None = None,
    ) -> None:
        self.feed_id = feed_id
        self.stream_epoch = stream_epoch
        self._max_per_inst = max(16, int(max_events_per_instrument))
        self._acked_retention = max(0, min(self._max_per_inst // 2, int(acked_retention_per_instrument)))
        self._spool_path = Path(spool_path) if spool_path else None
        self._checkpoint_path = (
            Path(checkpoint_path)
            if checkpoint_path
            else (self._spool_path.with_suffix(".checkpoints.json") if self._spool_path else None)
        )
        self._fsync_policy = fsync_policy if fsync_policy in ("none", "periodic", "batch") else "periodic"
        self._fsync_interval_sec = max(0.05, float(fsync_interval_sec))
        self._max_spool_bytes = max(64 * 1024, int(max_spool_bytes))
        self._max_total_spool_bytes = (
            max(self._max_spool_bytes * 2, int(max_total_spool_bytes))
            if max_total_spool_bytes is not None
            else max(self._max_spool_bytes * 4, 256 * 1024 * 1024)
        )
        self._async_spool = (self._fsync_policy != "batch") if async_spool is None else bool(async_spool)
        self._lock = threading.Lock()

        self._next_seq: dict[str, int] = {}
        self._published_max_seq: dict[str, int] = {}  # highest durably published seq (excludes in-flight reservations)
        self._acked_seq: dict[str, int] = {}  # actually delivered & durably confirmed
        self._resolved_seq: dict[str, int] = {}  # delivered OR explicitly declared unrecoverable gap
        self._live_sent_seq: dict[str, int] = {}  # highest seq dispatched on LIVE lane
        self._live_pending_max_seq: dict[str, int] = {}  # highest non-replay seq buffered
        self._replay_only_max_seq: dict[str, int] = {}  # highest replay/recovery-only seq buffered
        self._replay_only_sent_seq: dict[str, int] = {}  # highest replay/recovery-only seq sent at least once
        self._evicted_before_seq: dict[str, int] = {}  # lowest seq still guaranteed in RAM
        self._buffers: dict[str, deque[JournalRecord]] = {}
        self._missing_ranges: dict[str, list[tuple[int, int]]] = {}

        # Incremental O(1) queue stats per instrument
        self._unacked_count_by_inst: dict[str, int] = {}
        self._oldest_unacked_ts_by_inst: dict[str, int] = {}

        # Segment metadata: seg_path -> {inst_id: max_seq_in_segment} for active epoch
        self._segment_seq_id: int = 0
        self._active_seg_max_seq: dict[str, int] = {}
        self._segment_max_seq: dict[Path, dict[str, int]] = {}
        self._segment_epoch: dict[Path, str] = {}

        # Archived previous epochs (bounded) so epoch switch never destroys unacked state
        self._archived_epochs: deque[dict[str, Any]] = deque(maxlen=8)

        # Telemetry counters
        self.spool_dropped_writes: int = 0
        self.spool_rotations: int = 0
        self.spool_recovered_events: int = 0
        self.spool_corrupt_lines: int = 0
        self.spool_disk_full_events: int = 0
        self.spool_disk_reads: int = 0
        self.spool_segments_pruned: int = 0
        self.spool_segments_retained_unacked: int = 0
        self.spool_disk_backpressure: bool = False
        self.durability_compromised: bool = False
        self.spool_fsync_count: int = 0
        self.spool_group_commits: int = 0
        self.spool_gc_requests_total: int = 0
        self.spool_gc_batch_size_last: int = 0
        self.spool_gc_batch_size_max: int = 0
        self.spool_fsync_duration_ms_last: float = 0.0
        self.spool_fsync_duration_ms_max: float = 0.0
        self._fsync_duration_ms_samples: deque[float] = deque(maxlen=512)
        self._gc_batch_size_samples: deque[int] = deque(maxlen=512)
        self._last_disk_bp_log_mono: float = 0.0

        self._active_spool_bytes: int = 0
        self._total_spool_bytes_approx: int = 0

        self._spool_io_lock = threading.Lock()
        self._checkpoint_io_lock = threading.Lock()
        self._durable_inst_locks_guard = threading.Lock()
        self._durable_inst_locks: dict[str, threading.Lock] = {}
        self._pending_retry_lines: deque[str] = deque()
        self._max_retry_lines: int = max(1024, int(spool_queue_max) * 4)

        # Bounded group-commit worker for require_durable=True (guaranteed fsync outside asyncio loop)
        self._gc_cond = threading.Condition()
        self._gc_pending: list[tuple[list[str], threading.Event, list[bool], float]] = []
        self._gc_stop = threading.Event()
        self._gc_thread: threading.Thread | None = None
        self._gc_window_sec: float = 0.001
        self._gc_max_batch_reqs: int = 128
        self._gc_max_batch_lines: int = 2048

        self._spool_q: queue.Queue[list[str] | None] | None = None
        self._spool_stop = threading.Event()
        self._spool_thread: threading.Thread | None = None
        self._last_fsync_mono: float = time.monotonic()

        if self._spool_path is not None:
            self._spool_path.parent.mkdir(parents=True, exist_ok=True)
            self._discover_existing_segments()
            if self._spool_path.is_file():
                with contextlib.suppress(OSError):
                    self._active_spool_bytes = self._spool_path.stat().st_size
            self._total_spool_bytes_approx = self.spool_size_bytes()
            if self._async_spool:
                self._spool_q = queue.Queue(maxsize=max(64, int(spool_queue_max)))
                self._spool_thread = threading.Thread(
                    target=self._spool_writer_loop,
                    name="mt5-journal-spool",
                    daemon=True,
                )
                self._spool_thread.start()
                self._gc_thread = threading.Thread(
                    target=self._group_commit_loop,
                    name="mt5-journal-group-commit",
                    daemon=True,
                )
                self._gc_thread.start()

    # ------------------------------------------------------------------
    # Disk segment discovery, safe rotation, and pruning
    # ------------------------------------------------------------------
    def _segment_path(self, seg_num: int) -> Path:
        assert self._spool_path is not None
        stem = self._spool_path.stem
        return self._spool_path.with_name(f"{stem}.seg.{seg_num:06d}.jsonl")

    def _discover_existing_segments(self) -> None:
        if self._spool_path is None or not self._spool_path.parent.is_dir():
            return
        max_num = 0
        stem = self._spool_path.stem
        for p in self._spool_path.parent.glob(f"{stem}.seg.*.jsonl"):
            m = _SEG_RE.search(p.name)
            if m:
                num = int(m.group(1))
                max_num = max(max_num, num)
        self._segment_seq_id = max_num

    def _list_spool_files_ordered(self) -> list[Path]:
        """Return all existing spool files from oldest to newest."""
        if self._spool_path is None:
            return []
        files: list[Path] = []
        legacy_rot = self._spool_path.with_suffix(self._spool_path.suffix + ".1")
        if legacy_rot.is_file():
            files.append(legacy_rot)
        stem = self._spool_path.stem
        numbered: list[tuple[int, Path]] = []
        if self._spool_path.parent.is_dir():
            for p in self._spool_path.parent.glob(f"{stem}.seg.*.jsonl"):
                m = _SEG_RE.search(p.name)
                if m:
                    numbered.append((int(m.group(1)), p))
        numbered.sort(key=lambda pair: pair[0])
        files.extend(p for _, p in numbered)
        if self._spool_path.is_file():
            files.append(self._spool_path)
        return files

    def _segment_has_unacked(self, seg_path: Path) -> bool:
        """Return True if segment may still contain events with seq > resolved_seq."""
        with self._lock:
            seg_ep = self._segment_epoch.get(seg_path)
            seg_map = self._segment_max_seq.get(seg_path)
            if seg_map is None:
                # Unknown metadata (e.g., pre-existing segment after restart): scan conservatively
                return self._scan_segment_has_unacked_unlocked(seg_path)
            if seg_ep and seg_ep != self.stream_epoch:
                # Previous epoch segment: check archived epoch resolved map
                for arch in self._archived_epochs:
                    if arch.get("stream_epoch") == seg_ep:
                        arch_resolved = arch.get("resolved_seq") or {}
                        for iid, max_s in seg_map.items():
                            if max_s > int(arch_resolved.get(iid, 0)):
                                return True
                        return False
                return False
            for iid, max_s in seg_map.items():
                if max_s > self._resolved_seq.get(iid, 0):
                    return True
            return False

    def _scan_segment_has_unacked_unlocked(self, seg_path: Path) -> bool:
        """Fallback scan for pre-existing segments whose max_seq map is not yet in memory."""
        if not seg_path.is_file():
            return False
        seg_map: dict[str, int] = {}
        seg_ep: str | None = None
        try:
            with seg_path.open("r", encoding="utf-8") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line:
                        continue
                    try:
                        row = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(row, dict) or row.get("feed_id") != self.feed_id:
                        continue
                    iid = str(row.get("instrument_id") or "")
                    seq = row.get("seq")
                    if iid and isinstance(seq, int):
                        if seq > seg_map.get(iid, 0):
                            seg_map[iid] = seq
                        if seg_ep is None and isinstance(row.get("stream_epoch"), str):
                            seg_ep = row["stream_epoch"]
        except OSError:
            return True
        self._segment_max_seq[seg_path] = seg_map
        if seg_ep:
            self._segment_epoch[seg_path] = seg_ep
        for iid, max_s in seg_map.items():
            if max_s > self._resolved_seq.get(iid, 0):
                return True
        return False

    def _prune_fully_acked_segments(self) -> None:
        """Delete old rotated segments ONLY when all events in them are resolved (<= resolved_seq).

        NEVER deletes segments that still contain unacked events: if total spool bytes reach
        `max_total_spool_bytes` with unacked segments remaining, activates `spool_disk_backpressure`
        so new writes pause instead of destroying unacked durability data.
        """
        if self._spool_path is None:
            return
        all_files = self._list_spool_files_ordered()
        rotated = [p for p in all_files if p != self._spool_path]
        retained = 0
        for seg in rotated:
            if not self._segment_has_unacked(seg):
                try:
                    seg.unlink(missing_ok=True)
                    with self._lock:
                        self._segment_max_seq.pop(seg, None)
                        self._segment_epoch.pop(seg, None)
                    self.spool_segments_pruned += 1
                except OSError as exc:
                    logger.warning("mt5_journal: segment prune error (%s): %s", seg, exc)
            else:
                retained += 1
        self.spool_segments_retained_unacked = retained

        # Measure total spool disk usage across retained unacked segments + active spool file.
        remaining = [p for p in self._list_spool_files_ordered() if p != self._spool_path]
        total_bytes = 0
        for p in remaining:
            with contextlib.suppress(OSError):
                total_bytes += p.stat().st_size
        active_bytes = 0
        if self._spool_path.is_file():
            with contextlib.suppress(OSError):
                active_bytes = self._spool_path.stat().st_size
                total_bytes += active_bytes
        self._active_spool_bytes = active_bytes
        self._total_spool_bytes_approx = total_bytes

        if total_bytes >= self._max_total_spool_bytes:
            self.spool_disk_backpressure = True
            self.spool_disk_full_events += 1
            now_m = time.monotonic()
            if (now_m - self._last_disk_bp_log_mono) >= 30.0:
                self._last_disk_bp_log_mono = now_m
                logger.warning(
                    "mt5_journal: disk spool limit reached (%d >= %d bytes); retaining %d unacked segments "
                    "and engaging disk backpressure (zero unacked segments deleted)",
                    total_bytes,
                    self._max_total_spool_bytes,
                    retained,
                )
        elif self.spool_disk_backpressure and total_bytes <= int(self._max_total_spool_bytes * 0.85):
            self.spool_disk_backpressure = False
            logger.info(
                "mt5_journal: disk spool backpressure cleared (%d / %d bytes, retained_unacked=%d)",
                total_bytes,
                self._max_total_spool_bytes,
                retained,
            )

    def _rotate_spool_if_needed(self) -> None:
        if self._spool_path is None or self._active_spool_bytes < self._max_spool_bytes:
            return
        if not self._spool_path.exists():
            self._active_spool_bytes = 0
            return
        try:
            if self._spool_path.stat().st_size >= self._max_spool_bytes:
                with self._lock:
                    self._segment_seq_id += 1
                    seg_path = self._segment_path(self._segment_seq_id)
                    seg_max = dict(self._active_seg_max_seq)
                    seg_ep = self.stream_epoch
                    self._active_seg_max_seq.clear()
                self._spool_path.replace(seg_path)
                self._active_spool_bytes = 0
                with self._lock:
                    self._segment_max_seq[seg_path] = seg_max
                    self._segment_epoch[seg_path] = seg_ep
                self.spool_rotations += 1
                self._prune_fully_acked_segments()
        except OSError as exc:
            logger.warning("mt5_journal: spool rotation error: %s", exc)

    def _buffer_lines_for_retry_locked(self, lines: list[str]) -> None:
        """Retain unwritten spool lines in bounded FIFO retry buffer; explicitly flag durability loss only if all buffers exhaust."""
        if not lines:
            return
        available = self._max_retry_lines - len(self._pending_retry_lines)
        if available >= len(lines):
            self._pending_retry_lines.extend(lines)
            return
        if available > 0:
            self._pending_retry_lines.extend(lines[:available])
        overflow = len(lines) - max(0, available)
        if overflow > 0:
            self.spool_dropped_writes += overflow
            self.durability_compromised = True
            logger.critical(
                "mt5_journal: ALL durability buffers exhausted (retry_cap=%d, overflow=%d); "
                "cannot guarantee persistence of new records until disk space / ACK recovers",
                self._max_retry_lines,
                overflow,
            )

    def _get_durable_inst_lock(self, instrument_id: str) -> threading.Lock:
        with self._durable_inst_locks_guard:
            lk = self._durable_inst_locks.get(instrument_id)
            if lk is None:
                lk = threading.Lock()
                self._durable_inst_locks[instrument_id] = lk
            return lk

    def _write_spool_lines_sync(
        self,
        lines: list[str],
        *,
        force_fsync: bool = False,
        defer_on_failure: bool = True,
    ) -> bool:
        """Persist `lines` (plus any previously deferred retry lines) to disk spool.

        Guarantees:
        - When `force_fsync=True`, ALWAYS calls `fh.flush()` + `os.fsync()` regardless of `fsync_policy`.
        - On partial write / ENOSPC / fsync failure, truncates the active spool file back to its exact
          pre-write byte offset (`start_offset`) so zero torn lines or ghost seqs remain on disk.
        - When `defer_on_failure=False` (used by `require_durable=True`), NEVER places `lines` into
          `_pending_retry_lines`, eliminating any race between the retry writer and caller rollback.
        """
        if self._spool_path is None:
            return True
        with self._spool_io_lock:
            prev_retry: list[str] = list(self._pending_retry_lines)
            combined: list[str] = list(prev_retry)
            if lines:
                combined.extend(lines)
            if not combined:
                return True
            self._pending_retry_lines.clear()
            fh = None
            start_offset: int | None = None
            try:
                self._rotate_spool_if_needed()
                if self.spool_disk_backpressure:
                    self._prune_fully_acked_segments()
                    if self.spool_disk_backpressure:
                        self._buffer_lines_for_retry_locked(combined if defer_on_failure else prev_retry)
                        return False
                payload = ("\n".join(combined) + "\n").encode("utf-8")
                fh = self._spool_path.open("a+b")
                fh.seek(0, os.SEEK_END)
                start_offset = fh.tell()
                written = fh.write(payload)
                if written != len(payload):
                    raise OSError(28, f"Short spool write ({written}/{len(payload)} bytes)")
                fh.flush()
                now_m = time.monotonic()
                do_fsync = (
                    force_fsync
                    or self._fsync_policy == "batch"
                    or (self._fsync_policy == "periodic" and (now_m - self._last_fsync_mono) >= self._fsync_interval_sec)
                )
                if do_fsync:
                    fsync_t0 = time.monotonic()
                    os.fsync(fh.fileno())
                    fsync_dur_ms = (time.monotonic() - fsync_t0) * 1000.0
                    self._last_fsync_mono = now_m
                    self.spool_fsync_count += 1
                    self.spool_fsync_duration_ms_last = round(fsync_dur_ms, 3)
                    if fsync_dur_ms > self.spool_fsync_duration_ms_max:
                        self.spool_fsync_duration_ms_max = round(fsync_dur_ms, 3)
                    self._fsync_duration_ms_samples.append(fsync_dur_ms)
                fh.close()
                fh = None
                self._active_spool_bytes = start_offset + len(payload)
                self._total_spool_bytes_approx += len(payload)
                if self._total_spool_bytes_approx >= self._max_total_spool_bytes:
                    self._prune_fully_acked_segments()
                return True
            except OSError as exc:
                # Roll back any partial/un-fsynced bytes written to disk so the file stays byte-exact
                if fh is not None:
                    if start_offset is not None:
                        with contextlib.suppress(OSError):
                            fh.seek(start_offset)
                            fh.truncate(start_offset)
                            fh.flush()
                            os.fsync(fh.fileno())
                            self._active_spool_bytes = start_offset
                    with contextlib.suppress(OSError):
                        fh.close()
                if getattr(exc, "errno", None) == 28:  # ENOSPC
                    self.spool_disk_full_events += 1
                    self._prune_fully_acked_segments()
                self.spool_disk_backpressure = True
                # Only re-buffer `prev_retry` when defer_on_failure=False (caller rolls back `lines`)
                self._buffer_lines_for_retry_locked(combined if defer_on_failure else prev_retry)
                logger.warning("mt5_journal: spool write failed and rolled back to clean offset (%s)", exc)
                return False

    def _group_commit_loop(self) -> None:
        """Coalesce concurrent require_durable=True writes into a single bounded write+fsync."""
        while True:
            with self._gc_cond:
                while not self._gc_pending and not self._gc_stop.is_set():
                    self._gc_cond.wait(timeout=0.2)
                if not self._gc_pending and self._gc_stop.is_set():
                    break
                # Wait at most `_gc_window_sec` from the OLDEST pending request's enqueue time.
                # - If requests accumulated during the previous fsync, oldest_age >= _gc_window_sec
                #   already, so rem <= 0 and we flush IMMEDIATELY with zero extra wait.
                # - On an idle loop at the start of a burst, waiting up to 1ms coalesces the whole burst.
                deadline = self._gc_pending[0][3] + self._gc_window_sec
                while (
                    not self._gc_stop.is_set()
                    and len(self._gc_pending) < self._gc_max_batch_reqs
                    and sum(len(r[0]) for r in self._gc_pending) < self._gc_max_batch_lines
                ):
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        break
                    self._gc_cond.wait(timeout=rem)
                batch = self._gc_pending[: self._gc_max_batch_reqs]
                del self._gc_pending[: len(batch)]

            all_lines: list[str] = []
            for req_lines, _waiter, _res, _enq in batch:
                all_lines.extend(req_lines)
            ok = self._write_spool_lines_sync(all_lines, force_fsync=True, defer_on_failure=False)
            if ok:
                batch_reqs = len(batch)
                self.spool_group_commits += 1
                self.spool_gc_requests_total += batch_reqs
                self.spool_gc_batch_size_last = batch_reqs
                self.spool_gc_batch_size_max = max(self.spool_gc_batch_size_max, batch_reqs)
                self._gc_batch_size_samples.append(batch_reqs)
            for _req_lines, waiter, res, _enq in batch:
                if isinstance(waiter, threading.Event):
                    res[0] = ok
                    waiter.set()
                else:
                    loop, fut = waiter
                    if not loop.is_closed():
                        loop.call_soon_threadsafe(self._resolve_gc_future, fut, ok)

    @staticmethod
    def _resolve_gc_future(fut: Any, ok: bool) -> None:
        if not fut.done():
            fut.set_result(ok)

    def _commit_durable_lines(self, lines: list[str]) -> bool:
        """Guarantee fsync durability for `lines` via bounded group commit (or direct sync fsync)."""
        if not lines or self._spool_path is None:
            return True
        if self._gc_thread is not None and self._gc_thread.is_alive() and not self._gc_stop.is_set():
            done = threading.Event()
            res = [False]
            enq_mono = time.monotonic()
            with self._gc_cond:
                if not self._gc_stop.is_set():
                    self._gc_pending.append((lines, done, res, enq_mono))
                    self._gc_cond.notify()
                else:
                    return self._write_spool_lines_sync(lines, force_fsync=True, defer_on_failure=False)
            done.wait()
            return res[0]
        return self._write_spool_lines_sync(lines, force_fsync=True, defer_on_failure=False)

    async def _commit_durable_lines_async(self, lines: list[str]) -> bool:
        """Non-blocking asyncio group-commit fsync (zero ThreadPoolExecutor thread held during wait)."""
        if not lines or self._spool_path is None:
            return True
        import asyncio

        if self._gc_thread is not None and self._gc_thread.is_alive() and not self._gc_stop.is_set():
            loop = asyncio.get_running_loop()
            fut: asyncio.Future[bool] = loop.create_future()
            enq_mono = time.monotonic()
            with self._gc_cond:
                if not self._gc_stop.is_set():
                    self._gc_pending.append((lines, (loop, fut), [], enq_mono))
                    self._gc_cond.notify()
                else:
                    return await asyncio.to_thread(
                        self._write_spool_lines_sync, lines, force_fsync=True, defer_on_failure=False
                    )
            return await fut
        return await asyncio.to_thread(
            self._write_spool_lines_sync, lines, force_fsync=True, defer_on_failure=False
        )

    def _spool_writer_loop(self) -> None:
        assert self._spool_q is not None
        while not self._spool_stop.is_set() or not self._spool_q.empty():
            try:
                first = self._spool_q.get(timeout=0.2)
            except queue.Empty:
                if self._pending_retry_lines:
                    self._write_spool_lines_sync([])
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

    def can_accept_durable(self) -> bool:
        """Return True iff the journal can accept a new batch without violating disk/queue durability bounds."""
        if self._spool_path is None:
            return True
        if self.spool_disk_backpressure or self._pending_retry_lines:
            return False
        if self._spool_q is not None:
            high_water = max(1, int(self._spool_q.maxsize * 0.9))
            if self._spool_q.qsize() >= high_water:
                return False
        return True

    def _enqueue_spool_lines(self, lines: list[str]) -> bool:
        if not lines or self._spool_path is None:
            return True
        if self._spool_q is not None:
            try:
                self._spool_q.put_nowait(lines)
                return True
            except queue.Full:
                return self._write_spool_lines_sync(lines)
        return self._write_spool_lines_sync(lines)

    def flush_spool(self, timeout_sec: float = 2.0) -> None:
        """Wait briefly for async spool queue and retry buffer to drain."""
        if self._spool_q is not None:
            deadline = time.monotonic() + max(0.05, timeout_sec)
            while not self._spool_q.empty() and time.monotonic() < deadline:
                time.sleep(0.005)
        if self._pending_retry_lines:
            self._write_spool_lines_sync([])

    def spool_size_bytes(self) -> int:
        total = 0
        for p in self._list_spool_files_ordered():
            try:
                total += p.stat().st_size
            except OSError:
                continue
        return total

    # ------------------------------------------------------------------
    # Checkpoints & Epoch Rotation
    # ------------------------------------------------------------------
    def save_checkpoints(self) -> None:
        """Persist current acked_seq, resolved_seq, next_seq, and missing_ranges atomically with fsync.

        Serialized via `_checkpoint_io_lock` to prevent concurrent `.tmp` collisions or epoch races.
        """
        if self._checkpoint_path is None:
            return
        with self._checkpoint_io_lock:
            with self._lock:
                payload = {
                    "feed_id": self.feed_id,
                    "stream_epoch": self.stream_epoch,
                    "saved_utc_ms": int(time.time() * 1000),
                    "acked_seq": dict(self._acked_seq),
                    "resolved_seq": dict(self._resolved_seq),
                    "next_seq": dict(self._next_seq),
                    "missing_ranges": {k: [list(r) for r in v] for k, v in self._missing_ranges.items() if v},
                    "archived_epochs": list(self._archived_epochs),
                }
            try:
                self._checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self._checkpoint_path.with_name(f"{self._checkpoint_path.name}.tmp.{threading.get_ident()}")
                raw = dumps_strict(payload)
                with tmp.open("w", encoding="utf-8") as fh:
                    fh.write(raw)
                    fh.flush()
                    if self._fsync_policy != "none":
                        os.fsync(fh.fileno())
                tmp.replace(self._checkpoint_path)
            except OSError as exc:
                logger.warning("mt5_journal: checkpoint save failed: %s", exc)

    def rotate_epoch(self, new_epoch: str, *, carry_over_unacked: bool = True) -> dict[str, Any]:
        """Transition to a new `stream_epoch` WITHOUT destroying unacked events or breaking monotonic seqs.

        Flushes spool, archives previous epoch metadata/watermarks, and keeps all unacked events
        intact for delivery under `new_epoch` while resetting `_live_sent_seq` to `_resolved_seq`.
        """
        if not new_epoch or new_epoch == self.stream_epoch:
            return {"rotated": False, "stream_epoch": self.stream_epoch}
        self.flush_spool(timeout_sec=1.0)
        self.save_checkpoints()
        with self._lock:
            prev_epoch = self.stream_epoch
            prev_unacked = sum(self._unacked_count_by_inst.values())
            if prev_unacked > 0 or self._next_seq:
                self._archived_epochs.append(
                    {
                        "stream_epoch": prev_epoch,
                        "acked_seq": dict(self._acked_seq),
                        "resolved_seq": dict(self._resolved_seq),
                        "next_seq": dict(self._next_seq),
                        "unacked_count": prev_unacked,
                        "archived_utc_ms": int(time.time() * 1000),
                    }
                )
            self.stream_epoch = new_epoch
            if carry_over_unacked:
                # Carry over unacked events from the previous epoch strictly via the Replay lane
                # (`is_replay=True`) so pre-transition events never pollute LIVE latency metrics,
                # while newly arriving events in the new epoch flow immediately on the LIVE lane.
                for inst_id, next_s in self._next_seq.items():
                    latest = max(0, next_s - 1)
                    if latest > self._live_sent_seq.get(inst_id, 0):
                        self._live_sent_seq[inst_id] = latest
                    resolved = self._resolved_seq.get(inst_id, 0)
                    if latest > resolved:
                        buf = self._buffers.get(inst_id)
                        if buf:
                            self._buffers[inst_id] = deque(
                                JournalRecord(
                                    seq=r.seq,
                                    enqueued_utc_ms=r.enqueued_utc_ms,
                                    event=r.event,
                                    is_replay=(True if r.seq > resolved else r.is_replay),
                                )
                                for r in buf
                            )
                        if latest > self._replay_only_max_seq.get(inst_id, 0):
                            self._replay_only_max_seq[inst_id] = latest
                self._replay_only_sent_seq.clear()
            else:
                self._next_seq.clear()
                self._published_max_seq.clear()
                self._acked_seq.clear()
                self._resolved_seq.clear()
                self._live_sent_seq.clear()
                self._live_pending_max_seq.clear()
                self._replay_only_max_seq.clear()
                self._replay_only_sent_seq.clear()
                self._evicted_before_seq.clear()
                self._buffers.clear()
                self._missing_ranges.clear()
                self._unacked_count_by_inst.clear()
                self._oldest_unacked_ts_by_inst.clear()
            self._active_seg_max_seq.clear()
        self.save_checkpoints()
        return {
            "rotated": True,
            "previous_epoch": prev_epoch,
            "stream_epoch": new_epoch,
            "archived_unacked": prev_unacked,
            "carried_over": prev_unacked if carry_over_unacked else 0,
        }

    def recover_from_spool(self, *, adopt_checkpoint_epoch: bool = False) -> int:
        """Recover unacked events and sequence checkpoints from disk after Python Feeder restart.

        - Validates `feed_id` and `stream_epoch` consistency.
        - If `adopt_checkpoint_epoch=True` and checkpoint has a valid epoch for this `feed_id`,
          adopts it so restart resumes the same epoch seamlessly without losing unacked events.
        - Tolerates truncated/corrupt JSONL lines from unclean crashes (`spool_corrupt_lines`).
        """
        recovered = 0
        cp_epoch: str | None = None
        if self._checkpoint_path is not None and self._checkpoint_path.is_file():
            try:
                cp = json.loads(self._checkpoint_path.read_text(encoding="utf-8"))
                if isinstance(cp, dict) and cp.get("feed_id") == self.feed_id:
                    raw_ep = cp.get("stream_epoch")
                    if isinstance(raw_ep, str) and raw_ep.strip():
                        cp_epoch = raw_ep.strip()
                    if adopt_checkpoint_epoch and cp_epoch:
                        self.stream_epoch = cp_epoch
                    with self._lock:
                        if cp_epoch and cp_epoch != self.stream_epoch:
                            # Record previous epoch metadata in archive while still carrying over unacked events
                            self._archived_epochs.append(
                                {
                                    "stream_epoch": cp_epoch,
                                    "acked_seq": dict(cp.get("acked_seq") or {}),
                                    "resolved_seq": dict(cp.get("resolved_seq") or cp.get("acked_seq") or {}),
                                    "next_seq": dict(cp.get("next_seq") or {}),
                                    "archived_utc_ms": int(time.time() * 1000),
                                }
                            )
                        for iid, seq in (cp.get("acked_seq") or {}).items():
                            if isinstance(seq, int) and seq > self._acked_seq.get(iid, 0):
                                self._acked_seq[iid] = seq
                        resolved_src = cp.get("resolved_seq") or cp.get("acked_seq") or {}
                        for iid, seq in resolved_src.items():
                            if isinstance(seq, int) and seq > self._resolved_seq.get(iid, 0):
                                self._resolved_seq[iid] = seq
                        for iid, seq in (cp.get("next_seq") or {}).items():
                            if isinstance(seq, int) and seq > self._next_seq.get(iid, 1):
                                self._next_seq[iid] = seq
                            if isinstance(seq, int) and (seq - 1) > self._published_max_seq.get(iid, 0):
                                self._published_max_seq[iid] = max(0, seq - 1)
                        for iid, ranges in (cp.get("missing_ranges") or {}).items():
                            if isinstance(ranges, list):
                                parsed = [
                                    (int(r[0]), int(r[1]))
                                    for r in ranges
                                    if isinstance(r, list) and len(r) == 2
                                ]
                                if parsed:
                                    self._missing_ranges[iid] = parsed
            except Exception as exc:  # noqa: BLE001
                logger.warning("mt5_journal: checkpoint load failed: %s", exc)

        if self._spool_path is None:
            return 0

        allowed_epochs = {self.stream_epoch}
        if cp_epoch:
            allowed_epochs.add(cp_epoch)

        candidates = self._list_spool_files_ordered()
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
                            self.spool_corrupt_lines += 1
                            continue
                        if not isinstance(row, dict):
                            self.spool_corrupt_lines += 1
                            continue
                        if row.get("feed_id") != self.feed_id:
                            continue
                        row_ep = row.get("stream_epoch")
                        if row_ep and row_ep not in allowed_epochs:
                            continue
                        inst_id = str(row.get("instrument_id") or "")
                        seq = row.get("seq")
                        ev = row.get("event")
                        if not inst_id or not isinstance(seq, int) or not isinstance(ev, dict):
                            self.spool_corrupt_lines += 1
                            continue
                        with self._lock:
                            resolved = self._resolved_seq.get(inst_id, 0)
                            if seq >= self._next_seq.get(inst_id, 1):
                                self._next_seq[inst_id] = seq + 1
                            if seq > self._published_max_seq.get(inst_id, 0):
                                self._published_max_seq[inst_id] = seq
                            if seq <= resolved:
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
                            enq_ts = int(ev.get("capture_time_utc_ms") or now_ms)
                            buf.append(JournalRecord(seq=seq, enqueued_utc_ms=enq_ts, event=ev, is_replay=True))
                            if seq > self._replay_only_max_seq.get(inst_id, 0):
                                self._replay_only_max_seq[inst_id] = seq
                            self._recompute_inst_stats_locked(inst_id)
                            recovered += 1
            except OSError as exc:
                logger.warning("mt5_journal: spool recovery read failed (%s): %s", path, exc)
        self.spool_recovered_events += recovered
        return recovered

    def _read_from_spool_records(
        self,
        instrument_id: str,
        after_seq: int,
        *,
        max_items: int | None = 256,
        stream_epoch: str | None = None,
    ) -> list[tuple[int, dict[str, Any], bool]]:
        """Scan all available disk spool segments for `(feed_id, stream_epoch, instrument_id)`
        with `seq > after_seq`, returning `(seq, event, is_replay)` tuples.

        Legacy spool lines without an `is_replay` field default cleanly to `is_replay=False`.
        """
        if self._spool_path is None:
            return []
        self.flush_spool(timeout_sec=1.0)
        target_epoch = stream_epoch or self.stream_epoch
        found: dict[int, tuple[dict[str, Any], bool]] = {}
        self.spool_disk_reads += 1
        for path in self._list_spool_files_ordered():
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
                            self.spool_corrupt_lines += 1
                            continue
                        if not isinstance(row, dict):
                            continue
                        if row.get("feed_id") != self.feed_id:
                            continue
                        row_ep = row.get("stream_epoch")
                        if row_ep and row_ep != target_epoch:
                            continue
                        if row.get("instrument_id") != instrument_id:
                            continue
                        seq = row.get("seq")
                        ev = row.get("event")
                        if isinstance(seq, int) and seq > after_seq and isinstance(ev, dict) and seq not in found:
                            found[seq] = (ev, bool(row.get("is_replay", False)))
            except OSError as exc:
                logger.warning("mt5_journal: disk spool read failed (%s): %s", path, exc)
        if not found:
            return []
        ordered_seqs = sorted(found.keys())
        if max_items is not None:
            ordered_seqs = ordered_seqs[:max_items]
        return [(s, found[s][0], found[s][1]) for s in ordered_seqs]

    def read_from_spool(
        self,
        instrument_id: str,
        after_seq: int,
        *,
        max_items: int = 256,
        stream_epoch: str | None = None,
    ) -> list[dict[str, Any]]:
        """Scan all available disk spool segments for `(feed_id, stream_epoch, instrument_id)`
        with `seq > after_seq`. Used when events were evicted from RAM."""
        return [
            ev
            for _, ev, _ in self._read_from_spool_records(
                instrument_id,
                after_seq,
                max_items=max_items,
                stream_epoch=stream_epoch,
            )
        ]

    def close(self) -> None:
        """Flush checkpoints and stop background spool & group-commit writers cleanly."""
        self.flush_spool(timeout_sec=2.0)
        self.save_checkpoints()
        if self._gc_thread is not None:
            with self._gc_cond:
                self._gc_stop.set()
                self._gc_cond.notify_all()
            if self._gc_thread.is_alive():
                self._gc_thread.join(timeout=2.0)
        if self._spool_q is not None:
            self._spool_stop.set()
            try:
                self._spool_q.put_nowait(None)
            except queue.Full:
                logger.debug("mt5_journal: spool queue full during shutdown")
            if self._spool_thread is not None and self._spool_thread.is_alive():
                self._spool_thread.join(timeout=2.0)

    # ------------------------------------------------------------------
    # Incremental stats & RAM pruning helpers (called under self._lock)
    # ------------------------------------------------------------------
    def _recompute_inst_stats_locked(self, instrument_id: str) -> None:
        resolved = self._resolved_seq.get(instrument_id, 0)
        next_s = self._next_seq.get(instrument_id, 1)
        latest = max(0, next_s - 1)
        pending = max(0, latest - resolved)
        if pending <= 0:
            self._unacked_count_by_inst.pop(instrument_id, None)
            self._oldest_unacked_ts_by_inst.pop(instrument_id, None)
            return
        self._unacked_count_by_inst[instrument_id] = pending
        buf = self._buffers.get(instrument_id)
        if buf:
            oldest: int | None = None
            for rec in buf:
                if rec.seq > resolved:
                    oldest = rec.enqueued_utc_ms
                    break
            if oldest is not None:
                self._oldest_unacked_ts_by_inst[instrument_id] = oldest
            else:
                self._oldest_unacked_ts_by_inst.setdefault(instrument_id, int(time.time() * 1000))

    def _prune_acked_ram_locked(self, instrument_id: str) -> None:
        """Immediately free acked/resolved records from RAM beyond small retention window."""
        buf = self._buffers.get(instrument_id)
        if not buf:
            return
        resolved = self._resolved_seq.get(instrument_id, 0)
        keep_from = max(1, resolved - self._acked_retention + 1)
        while buf and buf[0].seq < keep_from and buf[0].seq <= resolved:
            evicted = buf.popleft()
            self._evicted_before_seq[instrument_id] = max(
                self._evicted_before_seq.get(instrument_id, 1),
                evicted.seq + 1,
            )

    def _record_missing_range_locked(self, instrument_id: str, from_seq: int, to_seq: int) -> None:
        if to_seq < from_seq:
            return
        ranges = self._missing_ranges.setdefault(instrument_id, [])
        ranges.append((from_seq, to_seq))
        ranges.sort()
        merged: list[tuple[int, int]] = []
        for lo, hi in ranges:
            if merged and lo <= merged[-1][1] + 1:
                merged[-1] = (merged[-1][0], max(merged[-1][1], hi))
            else:
                merged.append((lo, hi))
        if len(merged) > 64:
            merged = merged[-64:]
        self._missing_ranges[instrument_id] = merged

    # ------------------------------------------------------------------
    # Sequence allocation and atomic append
    # ------------------------------------------------------------------
    def allocate_seq(self, instrument_id: str) -> int:
        with self._lock:
            seq = self._next_seq.get(instrument_id, 1)
            self._next_seq[instrument_id] = seq + 1
            return seq

    def append(
        self,
        instrument_id: str,
        event: dict[str, Any],
        *,
        now_utc_ms: int | None = None,
        is_replay: bool = False,
    ) -> int:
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

            # NEVER evict unacked events from RAM while disk persistence is deferred/under backpressure
            can_evict_ram = not self.spool_disk_backpressure and not self._pending_retry_lines
            if len(buf) >= self._max_per_inst and can_evict_ram:
                evicted = buf.popleft()
                self._evicted_before_seq[instrument_id] = max(
                    self._evicted_before_seq.get(instrument_id, 1),
                    evicted.seq + 1,
                )

            buf.append(JournalRecord(seq=seq, enqueued_utc_ms=ts, event=event, is_replay=is_replay))
            if seq > self._published_max_seq.get(instrument_id, 0):
                self._published_max_seq[instrument_id] = seq
            if is_replay:
                if seq > self._replay_only_max_seq.get(instrument_id, 0):
                    self._replay_only_max_seq[instrument_id] = seq
            elif seq > self._live_pending_max_seq.get(instrument_id, 0):
                self._live_pending_max_seq[instrument_id] = seq
            if seq > self._active_seg_max_seq.get(instrument_id, 0):
                self._active_seg_max_seq[instrument_id] = seq

            resolved = self._resolved_seq.get(instrument_id, 0)
            if seq > resolved:
                self._unacked_count_by_inst[instrument_id] = max(0, seq - resolved)
                if instrument_id not in self._oldest_unacked_ts_by_inst:
                    self._oldest_unacked_ts_by_inst[instrument_id] = ts

            if self._spool_path is not None:
                spool_row: dict[str, Any] = {
                    "feed_id": self.feed_id,
                    "stream_epoch": self.stream_epoch,
                    "instrument_id": instrument_id,
                    "seq": seq,
                    "event": event,
                }
                if is_replay:
                    spool_row["is_replay"] = True
                spool_line = dumps_strict(spool_row)
        if spool_line is not None:
            self._enqueue_spool_lines([spool_line])
        return seq

    # ------------------------------------------------------------------
    # Two-phase durable append: RESERVE (seq only) -> fsync -> atomic PUBLISH.
    # Records are NOT visible to streamer/ACK/stats (buffers, live/replay lanes, unacked counters)
    # until the group-commit fsync succeeded, so an unfinished or failed durable write can never be
    # delivered, ACKed, or counted. Rollback only returns the reserved seq range.
    # ------------------------------------------------------------------
    def _reserve_durable_locked(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        ts: int,
        *,
        is_replay: bool = False,
    ) -> tuple[list[JournalRecord], list[str], int | None, int]:
        buf = self._buffers.get(instrument_id)
        last_stored = buf[-1].seq if buf else 0
        prev_next_seq = self._next_seq.get(instrument_id)
        records: list[JournalRecord] = []
        spool_lines: list[str] = []
        for event in events:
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
            last_stored = seq
            records.append(JournalRecord(seq=seq, enqueued_utc_ms=ts, event=event, is_replay=is_replay))
            if self._spool_path is not None:
                spool_row = {
                    "feed_id": self.feed_id,
                    "stream_epoch": self.stream_epoch,
                    "instrument_id": instrument_id,
                    "seq": seq,
                    "event": event,
                }
                if is_replay:
                    spool_row["is_replay"] = True
                spool_lines.append(dumps_strict(spool_row))
        return records, spool_lines, prev_next_seq, self._next_seq.get(instrument_id, 1)

    def _rollback_reservation_locked(self, instrument_id: str, prev_next_seq: int | None, reserved_next: int) -> None:
        # Only release the range if nobody allocated after us; otherwise keep numbering monotonic
        # (a hole is resolved by the producer retransmitting the original frame).
        if self._next_seq.get(instrument_id) != reserved_next:
            return
        if prev_next_seq is None:
            self._next_seq.pop(instrument_id, None)
        else:
            self._next_seq[instrument_id] = prev_next_seq

    def _publish_durable_locked(self, instrument_id: str, records: list[JournalRecord], ts: int) -> list[int]:
        buf = self._buffers.get(instrument_id)
        if buf is None:
            buf = deque()
            self._buffers[instrument_id] = buf
        seqs: list[int] = []
        for rec in records:
            buf.append(rec)
            seqs.append(rec.seq)
            if rec.seq > self._published_max_seq.get(instrument_id, 0):
                self._published_max_seq[instrument_id] = rec.seq
            if rec.is_replay:
                if rec.seq > self._replay_only_max_seq.get(instrument_id, 0):
                    self._replay_only_max_seq[instrument_id] = rec.seq
            elif rec.seq > self._live_pending_max_seq.get(instrument_id, 0):
                self._live_pending_max_seq[instrument_id] = rec.seq
            if rec.seq > self._active_seg_max_seq.get(instrument_id, 0):
                self._active_seg_max_seq[instrument_id] = rec.seq
        if seqs:
            resolved = self._resolved_seq.get(instrument_id, 0)
            if seqs[-1] > resolved:
                self._unacked_count_by_inst[instrument_id] = max(0, seqs[-1] - resolved)
                if instrument_id not in self._oldest_unacked_ts_by_inst:
                    self._oldest_unacked_ts_by_inst[instrument_id] = ts
        while len(buf) > self._max_per_inst:
            evicted = buf.popleft()
            self._evicted_before_seq[instrument_id] = max(
                self._evicted_before_seq.get(instrument_id, 1),
                evicted.seq + 1,
            )
        return seqs

    def _append_batch_durable_sync(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        ts: int,
        *,
        is_replay: bool = False,
    ) -> list[int]:
        with self._get_durable_inst_lock(instrument_id):
            with self._lock:
                if not self.can_accept_durable():
                    return []
                records, spool_lines, prev_next_seq, reserved_next = self._reserve_durable_locked(
                    instrument_id, events, ts, is_replay=is_replay
                )
            if spool_lines and not self._commit_durable_lines(spool_lines):
                with self._lock:
                    self._rollback_reservation_locked(instrument_id, prev_next_seq, reserved_next)
                return []
            with self._lock:
                return self._publish_durable_locked(instrument_id, records, ts)

    def append_batch(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        *,
        now_utc_ms: int | None = None,
        require_durable: bool = False,
        is_replay: bool = False,
    ) -> list[int]:
        """Append multiple ordered events for one instrument under a single lock.

        When `require_durable=True` (used by Native IPC ACK path):
        - Rejects BEFORE allocating seqs or mutating RAM if disk/queue backpressure is active.
        - Serializes disk write/enqueue and atomically rolls back RAM + seq allocation if
          persistence fails (ENOSPC / queue full / disk limit), eliminating ACK/seq races.
        """
        if not events:
            return []
        ts = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        if require_durable:
            return self._append_batch_durable_sync(instrument_id, events, ts, is_replay=is_replay)
        seqs: list[int] = []
        spool_lines: list[str] = []
        prev_next_seq: int | None = None
        prev_active_max: int | None = None
        prev_unacked_cnt: int | None = None
        prev_oldest_ts: int | None = None
        had_oldest_ts = False
        appended_cnt = 0

        inst_lock = self._get_durable_inst_lock(instrument_id) if require_durable else contextlib.nullcontext()
        with inst_lock:
            with self._lock:
                if require_durable and not self.can_accept_durable():
                    return []
                buf = self._buffers.get(instrument_id)
                if buf is None:
                    buf = deque()
                    self._buffers[instrument_id] = buf
                prev_next_seq = self._next_seq.get(instrument_id)
                prev_active_max = self._active_seg_max_seq.get(instrument_id)
                prev_unacked_cnt = self._unacked_count_by_inst.get(instrument_id)
                had_oldest_ts = instrument_id in self._oldest_unacked_ts_by_inst
                prev_oldest_ts = self._oldest_unacked_ts_by_inst.get(instrument_id)

                can_evict_ram = (
                    not require_durable and not self.spool_disk_backpressure and not self._pending_retry_lines
                )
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
                    if len(buf) >= self._max_per_inst and can_evict_ram:
                        evicted = buf.popleft()
                        self._evicted_before_seq[instrument_id] = max(
                            self._evicted_before_seq.get(instrument_id, 1),
                            evicted.seq + 1,
                        )
                    buf.append(JournalRecord(seq=seq, enqueued_utc_ms=ts, event=event, is_replay=is_replay))
                    appended_cnt += 1
                    seqs.append(seq)
                    if seq > self._published_max_seq.get(instrument_id, 0):
                        self._published_max_seq[instrument_id] = seq
                    if is_replay:
                        if seq > self._replay_only_max_seq.get(instrument_id, 0):
                            self._replay_only_max_seq[instrument_id] = seq
                    elif seq > self._live_pending_max_seq.get(instrument_id, 0):
                        self._live_pending_max_seq[instrument_id] = seq
                    if seq > self._active_seg_max_seq.get(instrument_id, 0):
                        self._active_seg_max_seq[instrument_id] = seq
                    if self._spool_path is not None:
                        spool_row = {
                            "feed_id": self.feed_id,
                            "stream_epoch": self.stream_epoch,
                            "instrument_id": instrument_id,
                            "seq": seq,
                            "event": event,
                        }
                        if is_replay:
                            spool_row["is_replay"] = True
                        spool_lines.append(dumps_strict(spool_row))
                if seqs:
                    resolved = self._resolved_seq.get(instrument_id, 0)
                    if seqs[-1] > resolved:
                        self._unacked_count_by_inst[instrument_id] = max(0, seqs[-1] - resolved)
                        if instrument_id not in self._oldest_unacked_ts_by_inst:
                            self._oldest_unacked_ts_by_inst[instrument_id] = ts

            if spool_lines:
                if require_durable:
                    # Guaranteed fsync via bounded group commit (outside asyncio loop).
                    # On partial write / ENOSPC / fsync error, disk file is truncated to clean offset
                    # and `spool_lines` are NEVER placed in `_pending_retry_lines` (zero retry race).
                    persisted = self._commit_durable_lines(spool_lines)
                    if not persisted:
                        with self._lock:
                            buf = self._buffers.get(instrument_id)
                            if buf is not None:
                                for _ in range(appended_cnt):
                                    if buf:
                                        buf.pop()
                            if prev_next_seq is None:
                                self._next_seq.pop(instrument_id, None)
                            else:
                                self._next_seq[instrument_id] = prev_next_seq
                            if prev_active_max is None:
                                self._active_seg_max_seq.pop(instrument_id, None)
                            else:
                                self._active_seg_max_seq[instrument_id] = prev_active_max
                            if prev_unacked_cnt is None:
                                self._unacked_count_by_inst.pop(instrument_id, None)
                            else:
                                self._unacked_count_by_inst[instrument_id] = prev_unacked_cnt
                            if not had_oldest_ts:
                                self._oldest_unacked_ts_by_inst.pop(instrument_id, None)
                            elif prev_oldest_ts is not None:
                                self._oldest_unacked_ts_by_inst[instrument_id] = prev_oldest_ts
                        return []
                    # Safe to enforce RAM cap now that lines are fsynced on disk
                    with self._lock:
                        buf = self._buffers.get(instrument_id)
                        if buf is not None:
                            while len(buf) > self._max_per_inst:
                                evicted = buf.popleft()
                                self._evicted_before_seq[instrument_id] = max(
                                    self._evicted_before_seq.get(instrument_id, 1),
                                    evicted.seq + 1,
                                )
                else:
                    self._enqueue_spool_lines(spool_lines)
            return seqs

    async def append_batch_durable_async(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        *,
        now_utc_ms: int | None = None,
        is_replay: bool = False,
    ) -> list[int]:
        """Async durable append that awaits group-commit fsync via asyncio.Future (zero thread-pool blocking).

        Caller MUST serialize calls per `instrument_id` (enforced by NativeIpcBridge sharded workers).
        Preserves identical atomicity, fsync durability, and rollback guarantees as `append_batch(require_durable=True)`.
        """
        if not events:
            return []
        ts = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        with self._lock:
            if not self.can_accept_durable():
                return []
            records, spool_lines, prev_next_seq, reserved_next = self._reserve_durable_locked(
                instrument_id, events, ts, is_replay=is_replay
            )
        if spool_lines:
            persisted = await self._commit_durable_lines_async(spool_lines)
            if not persisted:
                with self._lock:
                    self._rollback_reservation_locked(instrument_id, prev_next_seq, reserved_next)
                return []
        with self._lock:
            return self._publish_durable_locked(instrument_id, records, ts)

    # ------------------------------------------------------------------
    # ACK & Resolved Watermarks
    # ------------------------------------------------------------------
    def ack(
        self,
        instrument_id: str,
        highest_contiguous_durable_seq: int,
        *,
        highest_delivered_seq: int | None = None,
        highest_resolved_seq: int | None = None,
    ) -> int:
        """Advance delivery ACK and resolved watermarks monotonically for `instrument_id`.

        - `highest_delivered_seq`: highest actually delivered sequence (defaults to `highest_contiguous_durable_seq`).
        - `highest_resolved_seq`: highest resolved sequence including declared unrecoverable gaps
          (defaults to `max(highest_contiguous_durable_seq, delivered)`).
        """
        deliv = int(highest_delivered_seq if highest_delivered_seq is not None else highest_contiguous_durable_seq)
        resolv = int(
            highest_resolved_seq
            if highest_resolved_seq is not None
            else max(int(highest_contiguous_durable_seq), deliv)
        )
        with self._lock:
            prev_ack = self._acked_seq.get(instrument_id, 0)
            if deliv > prev_ack:
                self._acked_seq[instrument_id] = deliv
            prev_res = self._resolved_seq.get(instrument_id, 0)
            if resolv > prev_res:
                self._resolved_seq[instrument_id] = resolv
            cur_res = self._resolved_seq.get(instrument_id, 0)
            if self._live_sent_seq.get(instrument_id, 0) < cur_res:
                self._live_sent_seq[instrument_id] = cur_res
            if self._replay_only_sent_seq.get(instrument_id, 0) < cur_res:
                self._replay_only_sent_seq[instrument_id] = cur_res
            self._prune_acked_ram_locked(instrument_id)
            self._recompute_inst_stats_locked(instrument_id)
            out_resolved = self._resolved_seq.get(instrument_id, 0)
        if (self.spool_disk_backpressure or self._pending_retry_lines) and out_resolved > prev_res:
            self._prune_fully_acked_segments()
            if not self.spool_disk_backpressure and self._pending_retry_lines:
                self._write_spool_lines_sync([])
        return out_resolved

    def mark_unrecoverable_gap_declared(self, instrument_id: str, from_seq: int, to_seq: int) -> None:
        """Record an explicitly verified unrecoverable missing range without advancing `acked_seq`."""
        with self._lock:
            self._record_missing_range_locked(instrument_id, from_seq, to_seq)

    def acked_seq(self, instrument_id: str) -> int:
        with self._lock:
            return self._acked_seq.get(instrument_id, 0)

    def resolved_seq(self, instrument_id: str) -> int:
        with self._lock:
            return self._resolved_seq.get(instrument_id, 0)

    def latest_seq(self, instrument_id: str) -> int:
        with self._lock:
            return max(0, self._next_seq.get(instrument_id, 1) - 1)

    def latest_global_acked_seq(self) -> int:
        with self._lock:
            if not self._acked_seq:
                return 0
            return max(self._acked_seq.values())

    # ------------------------------------------------------------------
    # Separated LIVE vs Replay Cursors (Zero Head-of-Line Blocking)
    # ------------------------------------------------------------------
    def live_events(self, instrument_id: str, *, max_items: int = 128) -> list[dict[str, Any]]:
        """Return strictly fresh non-replay events (`seq > max(live_sent_seq, resolved_seq)` and `not is_replay`).

        NEVER returns older unacked replay events or Recovery/RTX records, preventing HOL blocking
        and LIVE latency contamination.
        """
        with self._lock:
            floor = max(
                self._live_sent_seq.get(instrument_id, 0),
                self._resolved_seq.get(instrument_id, 0),
            )
            if self._live_pending_max_seq.get(instrument_id, 0) <= floor:
                return []
            buf = self._buffers.get(instrument_id)
            if not buf or buf[-1].seq <= floor:
                return []
            out: list[dict[str, Any]] = []
            for rec in buf:
                if rec.seq > floor and not rec.is_replay:
                    out.append(rec.event)
                    if len(out) >= max_items:
                        break
            return out

    def has_live_pending(self, instrument_id: str) -> bool:
        """O(1) check whether `instrument_id` has unsent LIVE (`is_replay=False`) events."""
        with self._lock:
            floor = max(
                self._live_sent_seq.get(instrument_id, 0),
                self._resolved_seq.get(instrument_id, 0),
            )
            return self._live_pending_max_seq.get(instrument_id, 0) > floor

    def mark_live_sent(self, instrument_id: str, seq: int) -> None:
        with self._lock:
            if seq > self._live_sent_seq.get(instrument_id, 0):
                self._live_sent_seq[instrument_id] = int(seq)

    def has_unsent_replay_only(self, instrument_id: str) -> bool:
        """O(1) check whether `instrument_id` has never-sent Recovery/RTX (`is_replay=True`) events."""
        with self._lock:
            floor = max(
                self._replay_only_sent_seq.get(instrument_id, 0),
                self._resolved_seq.get(instrument_id, 0),
            )
            return self._replay_only_max_seq.get(instrument_id, 0) > floor

    def replay_only_events(self, instrument_id: str, *, max_items: int = 128) -> list[dict[str, Any]]:
        """Return never-sent Recovery/RTX (`is_replay=True`) events for immediate Replay delivery."""
        with self._lock:
            floor = max(
                self._replay_only_sent_seq.get(instrument_id, 0),
                self._resolved_seq.get(instrument_id, 0),
            )
            if self._replay_only_max_seq.get(instrument_id, 0) <= floor:
                return []
            buf = self._buffers.get(instrument_id)
            if not buf or buf[-1].seq <= floor:
                return []
            out: list[dict[str, Any]] = []
            for rec in buf:
                if rec.is_replay and rec.seq > floor:
                    out.append(rec.event)
                    if len(out) >= max_items:
                        break
            return out

    def mark_replay_only_sent(self, instrument_id: str, seq: int) -> None:
        with self._lock:
            if seq > self._replay_only_sent_seq.get(instrument_id, 0):
                self._replay_only_sent_seq[instrument_id] = int(seq)

    def reset_live_cursors(self) -> None:
        """Reset LIVE cursors on reconnect so unacked events are cleanly handled by Replay lane."""
        with self._lock:
            # Keep live_sent_seq at latest_seq so only newly arriving ticks after reconnect go to LIVE lane,
            # while all pre-reconnect unacked events flow exclusively through Replay lane (no LIVE/Replay mix).
            for inst_id, next_s in self._next_seq.items():
                latest = max(0, next_s - 1)
                if latest > self._live_sent_seq.get(inst_id, 0):
                    self._live_sent_seq[inst_id] = latest
                resolved = self._resolved_seq.get(inst_id, 0)
                if latest > resolved:
                    buf = self._buffers.get(inst_id)
                    if buf:
                        self._buffers[inst_id] = deque(
                            JournalRecord(
                                seq=r.seq,
                                enqueued_utc_ms=r.enqueued_utc_ms,
                                event=r.event,
                                is_replay=(True if r.seq > resolved else r.is_replay),
                            )
                            for r in buf
                        )
                    if latest > self._replay_only_max_seq.get(inst_id, 0):
                        self._replay_only_max_seq[inst_id] = latest
            self._replay_only_sent_seq.clear()

    def instruments_with_live_pending(self) -> list[str]:
        with self._lock:
            out: list[str] = []
            for inst_id, live_max in self._live_pending_max_seq.items():
                floor = max(self._live_sent_seq.get(inst_id, 0), self._resolved_seq.get(inst_id, 0))
                if live_max > floor:
                    out.append(inst_id)
            return out

    def instruments_with_replay_pending(self) -> list[str]:
        with self._lock:
            out: list[str] = []
            for inst_id, published_latest in self._published_max_seq.items():
                resolved = self._resolved_seq.get(inst_id, 0)
                live_sent = self._live_sent_seq.get(inst_id, 0)
                replay_max = self._replay_only_max_seq.get(inst_id, 0)
                # Replay covers durably published unacked events already sent on LIVE (or pre-reconnect/pre-rotate_epoch)
                # AND any Recovery/RTX records marked is_replay=True; excludes in-flight durable reservations before fsync.
                if min(published_latest, live_sent) > resolved or replay_max > resolved:
                    out.append(inst_id)
            return out

    def replay_unacked_events(self, instrument_id: str, *, max_items: int = 128) -> ReplaySlice:
        """Return ordered unacked replay events (`resolved_seq < seq <= published_max_seq` and `(seq <= live_sent_seq or is_replay)`).

        If `resolved_seq + 1` was evicted from RAM, scans ALL disk spool segments FIRST while
        enforcing the exact same LIVE/Replay partition as RAM (never returning unsent LIVE events
        and never declaring false gaps for in-flight durable reservations prior to fsync publish).
        """
        with self._lock:
            resolved = self._resolved_seq.get(instrument_id, 0)
            live_sent = self._live_sent_seq.get(instrument_id, 0)
            published_latest = self._published_max_seq.get(instrument_id, 0)
            if published_latest <= resolved:
                return ReplaySlice(events=[])
            expected_next = resolved + 1
            buf = self._buffers.get(instrument_id)
            ram_events: list[dict[str, Any]] = []
            ram_first_unacked: int | None = None
            if buf:
                for rec in buf:
                    if rec.seq > resolved:
                        if ram_first_unacked is None:
                            ram_first_unacked = rec.seq
                        if rec.seq <= live_sent or rec.is_replay:
                            ram_events.append(rec.event)
                            if len(ram_events) >= max_items:
                                break

        # Happy path: next expected seq is in RAM
        if ram_first_unacked == expected_next:
            return ReplaySlice(events=ram_events, missing_range=None, from_disk=False)

        # Not in RAM: MUST check disk spool segments before declaring any gap.
        # Enforce the same LIVE/Replay partition and durable visibility barrier (`<= published_latest`).
        disk_records = [
            rec
            for rec in self._read_from_spool_records(instrument_id, resolved, max_items=None)
            if rec[0] <= published_latest
        ]
        if disk_records:
            first_disk_seq = disk_records[0][0]
            disk_events = [
                ev
                for seq, ev, rec_is_replay in disk_records
                if seq <= live_sent or rec_is_replay
            ][:max_items]
            if first_disk_seq == expected_next:
                return ReplaySlice(events=disk_events, missing_range=None, from_disk=True)
            # Disk has earlier events than RAM, or starts after a real hole
            first_avail = min(first_disk_seq, ram_first_unacked) if ram_first_unacked is not None else first_disk_seq
            if first_avail > expected_next:
                return ReplaySlice(
                    events=disk_events,
                    missing_range=(expected_next, first_avail - 1),
                    from_disk=True,
                )
            return ReplaySlice(events=disk_events, missing_range=None, from_disk=True)

        # Nothing on disk either: check RAM
        if ram_first_unacked is not None and ram_first_unacked > expected_next:
            return ReplaySlice(
                events=ram_events,
                missing_range=(expected_next, ram_first_unacked - 1),
                from_disk=False,
            )
        if published_latest >= expected_next:
            return ReplaySlice(
                events=[],
                missing_range=(expected_next, published_latest),
                from_disk=False,
            )
        return ReplaySlice(events=[])

    # ------------------------------------------------------------------
    # Backwards-compatible methods
    # ------------------------------------------------------------------
    def unacked_events(self, instrument_id: str, *, max_items: int = 256) -> list[dict[str, Any]]:
        """Return ordered events with seq > resolved_seq without mutating ACK state."""
        with self._lock:
            resolved = self._resolved_seq.get(instrument_id, 0)
            buf = self._buffers.get(instrument_id)
            if not buf:
                return []
            out: list[dict[str, Any]] = []
            for rec in buf:
                if rec.seq > resolved:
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

        Checks disk spool segments before declaring `expired=True`!
        """
        with self._lock:
            evicted_before = self._evicted_before_seq.get(instrument_id, 1)
            buf = self._buffers.get(instrument_id)
            ram_out: list[dict[str, Any]] = []
            if buf:
                for rec in buf:
                    if rec.seq > after_seq:
                        ram_out.append(rec.event)
                        if len(ram_out) >= max_items:
                            break
        ram_expired = (after_seq + 1) < evicted_before
        if not ram_expired:
            return ram_out, False

        # Check disk spool segments before declaring REPLAY_EXPIRED
        disk_out = self.read_from_spool(instrument_id, after_seq, max_items=max_items)
        if disk_out:
            first_disk = int(disk_out[0]["seq"])
            if first_disk <= after_seq + 1:
                return disk_out, False
            return disk_out, True
        return ram_out, True

    def queue_stats(self, *, now_utc_ms: int | None = None) -> tuple[int, int]:
        """Return `(unacked_count, oldest_unacked_age_ms)` across all instruments in O(instruments)."""
        now_ms = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        with self._lock:
            unacked = sum(self._unacked_count_by_inst.values())
            oldest_ts = min(self._oldest_unacked_ts_by_inst.values()) if self._oldest_unacked_ts_by_inst else None
        oldest_age = max(0, now_ms - oldest_ts) if oldest_ts is not None else 0
        return unacked, oldest_age

    def instruments_with_unacked(self) -> list[str]:
        with self._lock:
            return [iid for iid, cnt in self._unacked_count_by_inst.items() if cnt > 0]

    def diagnostic_snapshot(self, *, now_utc_ms: int | None = None) -> dict[str, Any]:
        """Return structured diagnostics for status API telemetry."""
        now_ms = int(now_utc_ms if now_utc_ms is not None else time.time() * 1000)
        with self._lock:
            pending_total = sum(self._unacked_count_by_inst.values())
            oldest_ts = min(self._oldest_unacked_ts_by_inst.values()) if self._oldest_unacked_ts_by_inst else None
            live_pending = 0
            replay_backlog = 0
            for iid, next_s in self._next_seq.items():
                latest = max(0, next_s - 1)
                resolved = self._resolved_seq.get(iid, 0)
                live_sent = self._live_sent_seq.get(iid, 0)
                live_max = self._live_pending_max_seq.get(iid, 0)
                replay_max = self._replay_only_max_seq.get(iid, 0)
                floor = max(live_sent, resolved)
                inst_live = max(0, live_max - floor)
                inst_unacked = max(0, latest - resolved)
                live_pending += inst_live
                inst_replay = max(0, min(latest, max(live_sent, replay_max)) - resolved)
                inst_replay = min(inst_replay, inst_unacked)
                replay_backlog += inst_replay
            ram_buffered = sum(len(b) for b in self._buffers.values())
            missing = {k: [list(r) for r in v] for k, v in self._missing_ranges.items() if v}
            ack_wm = dict(self._acked_seq)
            res_wm = dict(self._resolved_seq)
            latest_wm = {k: max(0, v - 1) for k, v in self._next_seq.items()}
        return {
            "stream_epoch": self.stream_epoch,
            "journal_pending_events": pending_total,
            "oldest_unacked_age_ms": max(0, now_ms - oldest_ts) if oldest_ts is not None else 0,
            "live_queue_depth": live_pending,
            "replay_queue_depth": replay_backlog,
            "replay_backlog": replay_backlog,
            "ram_buffered_events": ram_buffered,
            "spool_size_bytes": self._total_spool_bytes_approx,
            "spool_rotations": self.spool_rotations,
            "spool_corrupt_lines": self.spool_corrupt_lines,
            "spool_disk_reads": self.spool_disk_reads,
            "spool_disk_full_events": self.spool_disk_full_events,
            "spool_disk_backpressure": self.spool_disk_backpressure,
            "spool_retry_pending": len(self._pending_retry_lines),
            "spool_fsync_count": self.spool_fsync_count,
            "spool_fsync_duration_ms": {
                **_percentile_summary(list(self._fsync_duration_ms_samples)),
                "last": self.spool_fsync_duration_ms_last,
                "max_all_time": self.spool_fsync_duration_ms_max,
            },
            "spool_group_commits": self.spool_group_commits,
            "spool_gc_batch_size": {
                "commits": self.spool_group_commits,
                "requests_total": self.spool_gc_requests_total,
                "last": self.spool_gc_batch_size_last,
                "avg": round(
                    self.spool_gc_requests_total / self.spool_group_commits, 2
                )
                if self.spool_group_commits > 0
                else 0.0,
                "max": self.spool_gc_batch_size_max,
            },
            "durability_compromised": self.durability_compromised,
            "spool_dropped_writes": self.spool_dropped_writes,
            "spool_segments_pruned": self.spool_segments_pruned,
            "spool_segments_retained_unacked": self.spool_segments_retained_unacked,
            "missing_seq_ranges": missing,
            "ack_watermark_by_instrument": ack_wm,
            "resolved_watermark_by_instrument": res_wm,
            "latest_seq_by_instrument": latest_wm,
            "archived_epochs_count": len(self._archived_epochs),
        }
