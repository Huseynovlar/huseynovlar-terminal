"""Local WebSocket IPC Bridge (127.0.0.1) & Single-Active-Source Failover Controller for Native MQL5 Adapter.

Invariants:
- Loopback-only bind (`127.0.0.1` / `::1` / `localhost`); non-loopback hosts are strictly rejected.
- Constant-time local auth token verification (`X-Native-Bridge-Token`) via HTTP upgrade `process_request`.
- Strict Protocol V2 validation (`loads_strict` + `validate_message`) on every inbound MQ5 frame.
- Single Active Publisher: NEVER publishes the same tick from both Native MQ5 and Python Capture.
- Controlled failover (`Native MQ5 -> Python Capture`) and failback (`Python Capture -> Native MQ5`)
  with cursor reconciliation (same-ms identity tuple tracking), sequence continuity, and `stream_epoch` fencing.
- Zero trading operations (strictly read-only market data).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import socket
import time
import zlib
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from http import HTTPStatus
from pathlib import Path
from typing import Any

from .capture import TickCursorEngine, _tick_identity_tuple
from .protocol import (
    MAX_FRAME_BYTES,
    ProtocolValidationError,
    build_ack,
    build_resume,
    dumps_strict,
    loads_strict,
    validate_message,
    verify_api_key,
)

logger = logging.getLogger("mt5_feeder.native_bridge")

ALLOWED_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "::1", "localhost"})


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


@dataclass
class NativeBridgeConfig:
    host: str = "127.0.0.1"
    port: int = 18765
    path: str = "/native-ipc"
    auth_token: str = ""
    auth_header: str = "X-Native-Bridge-Token"
    stale_sec: float = 10.0
    failback_stable_sec: float = 5.0
    shadow_log_path: str = ""
    max_frame_bytes: int = MAX_FRAME_BYTES
    pipeline_workers: int = 32
    max_inflight_frames: int = 256
    max_inflight_bytes: int = 4 * 1024 * 1024
    drain_timeout_sec: float = 2.0

    def __post_init__(self) -> None:
        h = (self.host or "127.0.0.1").strip().lower()
        if h not in ALLOWED_LOOPBACK_HOSTS:
            raise ValueError(
                f"Native IPC bridge MUST bind strictly to loopback (127.0.0.1/::1/localhost), got {self.host!r}"
            )
        self.host = h
        if not (0 <= int(self.port) <= 65535):
            raise ValueError(f"Invalid Native IPC port: {self.port}")
        self.port = int(self.port)
        p = (self.path or "/native-ipc").strip()
        if not p.startswith("/"):
            p = "/" + p
        self.path = p
        self.stale_sec = max(0.2, float(self.stale_sec))
        self.failback_stable_sec = max(0.0, float(self.failback_stable_sec))
        self.pipeline_workers = max(1, min(64, int(self.pipeline_workers)))
        self.max_inflight_frames = max(1, int(self.max_inflight_frames))
        self.max_inflight_bytes = max(64 * 1024, int(self.max_inflight_bytes))
        self.drain_timeout_sec = max(0.05, float(self.drain_timeout_sec))


@dataclass
class InstrumentWatermark:
    """Last published tick watermark per instrument for zero-duplicate failover/failback."""

    last_time_msc: int | None = None
    last_ms_identities: list[tuple[Any, ...]] = field(default_factory=list)
    last_published_seq: int = 0
    pending_switch_reconcile: bool = False


def _event_identity_tuple(ev: dict[str, Any]) -> tuple[Any, ...]:
    """Build canonical same-ms identity tuple matching `capture._tick_identity_tuple`."""
    return _tick_identity_tuple(
        {
            "time_msc": ev.get("source_time_ms_raw", ev.get("source_time_utc_ms")),
            "bid": ev.get("bid"),
            "ask": ev.get("ask"),
            "last_raw": ev.get("last_raw", ev.get("last")),
            "last": ev.get("last"),
            "volume_integer": ev.get("volume_integer"),
            "volume_real": ev.get("volume_real"),
            "flags": ev.get("flags"),
        }
    )


class ActiveSourceController:
    """Coordinates exclusive active publisher ownership (`native` vs `python_fallback`) with reconciliation.

    Guarantees:
    - At any moment, exactly ONE source is authorized to publish to the backend WebSocket.
    - Every transition (`native -> python_fallback` or `python_fallback -> native`) rotates
      `stream_epoch`, reconciles per-instrument cursors, and filters already-published ticks
      so zero duplicate ticks are ever published.
    """

    _EPOCH_SUFFIX_RE = re.compile(r"^(?P<root>.+?)(?P<suffixes>(?:-(?:native|py)-\d+)+)$")
    _EPOCH_GEN_RE = re.compile(r"-(?:native|py)-(\d+)")

    @classmethod
    def _parse_epoch_root_and_gen(cls, epoch: str) -> tuple[str, int]:
        """Strip any trailing `-(native|py)-<N>` suffixes and return `(root_epoch, next_base_gen)`."""
        text = str(epoch or "").strip()
        if not text:
            return text, 0
        m = cls._EPOCH_SUFFIX_RE.match(text)
        if not m:
            return text, 0
        root = m.group("root")
        nums = [int(n) for n in cls._EPOCH_GEN_RE.findall(m.group("suffixes"))]
        # Ensure generation advances strictly beyond both the highest seen gen and the number of chained suffixes
        base_gen = max(max(nums, default=0), len(nums))
        return root, base_gen

    def __init__(
        self,
        *,
        mode: str,
        base_epoch: str,
        stale_sec: float = 10.0,
        failback_stable_sec: float = 5.0,
        min_switch_interval_sec: float = 0.0,
        max_unresolved_gaps_for_ready: int = 0,
    ) -> None:
        self.mode = mode
        root_epoch, base_gen = self._parse_epoch_root_and_gen(base_epoch)
        self._base_epoch = root_epoch
        self._stale_sec = max(0.1, float(stale_sec))
        self._failback_stable_sec = max(0.0, float(failback_stable_sec))
        self._min_switch_interval_sec = max(0.0, float(min_switch_interval_sec))
        self._max_unresolved_gaps = max(0, int(max_unresolved_gaps_for_ready))

        self._epoch_gen = base_gen
        self.current_epoch: str = base_epoch
        # Start in python_fallback until native actually connects and handshakes;
        # in native_shadow / python_v2, python is always the sole publisher.
        self.active_source: str = "python_fallback" if mode == "native" else "python_v2"
        self.failover_count: int = 0
        self.failback_count: int = 0
        self.anti_flap_suppressed_count: int = 0
        self.filtered_duplicates_on_switch: int = 0
        self._watermarks: dict[str, InstrumentWatermark] = {}
        self._epoch_changed_pending: bool = False
        self._last_switch_mono: float | None = None

    def watermark_for(self, instrument_id: str) -> InstrumentWatermark:
        wm = self._watermarks.get(instrument_id)
        if wm is None:
            wm = InstrumentWatermark()
            self._watermarks[instrument_id] = wm
        return wm

    def consume_epoch_changed(self) -> bool:
        if self._epoch_changed_pending:
            self._epoch_changed_pending = False
            return True
        return False

    def _rotate_epoch(self, tag: str) -> str:
        self._epoch_gen += 1
        candidate = f"{self._base_epoch}-{tag}-{self._epoch_gen}"
        if candidate == self.current_epoch:
            self._epoch_gen += 1
            candidate = f"{self._base_epoch}-{tag}-{self._epoch_gen}"
        self.current_epoch = candidate
        self._epoch_changed_pending = True
        return self.current_epoch

    def evaluate_transition(
        self,
        *,
        native_connected: bool,
        native_last_activity_mono: float | None,
        native_connected_since_mono: float | None,
        cursor_engine: TickCursorEngine,
        native_handshake_ready: bool = True,
        native_unresolved_gaps: int = 0,
        now_mono: float | None = None,
    ) -> str | None:
        """Evaluate whether to transition between `native` and `python_fallback`.

        Transition to `native` requires:
        - active fresh connection + completed `hello` + `catalog_snapshot` handshake (`native_handshake_ready=True`)
        - `native_unresolved_gaps <= max_unresolved_gaps_for_ready`
        - stability window (`failback_stable_sec`) and anti-flapping cooldown (`min_switch_interval_sec`).
        """
        if self.mode != "native":
            return None

        now = now_mono if now_mono is not None else time.monotonic()
        native_fresh = (
            native_connected
            and native_handshake_ready
            and native_last_activity_mono is not None
            and (now - native_last_activity_mono) <= self._stale_sec
        )

        if self.active_source == "native":
            if not native_fresh:
                # Failover: Native MQ5 -> Python Capture (immediate safety; never suppressed by anti-flap)
                self.reconcile_python_cursors(cursor_engine)
                for wm in self._watermarks.values():
                    wm.pending_switch_reconcile = False
                self.active_source = "python_fallback"
                self.failover_count += 1
                self._last_switch_mono = now
                self._rotate_epoch("py")
                logger.warning(
                    "native_bridge: failover Native MQ5 -> Python Capture (epoch=%s, failovers=%d)",
                    self.current_epoch,
                    self.failover_count,
                )
                return "failover_to_python"
        elif self.active_source == "python_fallback":
            stable_elapsed = (
                (now - native_connected_since_mono)
                if (native_connected and native_handshake_ready and native_connected_since_mono is not None)
                else -1.0
            )
            gaps_ok = int(native_unresolved_gaps) <= self._max_unresolved_gaps
            if native_fresh and gaps_ok and stable_elapsed >= self._failback_stable_sec:
                # Anti-flapping hysteresis cooldown before returning to Native
                if (
                    self._min_switch_interval_sec > 0.0
                    and self._last_switch_mono is not None
                    and (now - self._last_switch_mono) < self._min_switch_interval_sec
                ):
                    self.anti_flap_suppressed_count += 1
                    return None
                for wm in self._watermarks.values():
                    if wm.last_time_msc is not None:
                        wm.pending_switch_reconcile = True
                self.active_source = "native"
                self.failback_count += 1
                self._last_switch_mono = now
                self._rotate_epoch("native")
                logger.info(
                    "native_bridge: failback Python Capture -> Native MQ5 (epoch=%s, failbacks=%d)",
                    self.current_epoch,
                    self.failback_count,
                )
                return "failback_to_native"

        return None

    def reconcile_python_cursors(self, cursor_engine: TickCursorEngine) -> None:
        """Seed Python `TickCursorEngine` from last published native watermarks to prevent duplicates."""
        for inst_id, wm in self._watermarks.items():
            if wm.last_time_msc is None:
                continue
            cur = cursor_engine.get_cursor(inst_id)
            if cur.last_committed_time_msc is None or wm.last_time_msc > cur.last_committed_time_msc:
                cur.last_committed_time_msc = wm.last_time_msc
                cur.last_ms_records = list(wm.last_ms_identities)
            elif wm.last_time_msc == cur.last_committed_time_msc and len(wm.last_ms_identities) > len(
                cur.last_ms_records
            ):
                cur.last_ms_records = list(wm.last_ms_identities)

    def snapshot_watermark(self, instrument_id: str) -> tuple[int | None, list[tuple[Any, ...]], bool, int]:
        """Capture current watermark state for transactional rollback if durable journal append fails."""
        wm = self.watermark_for(instrument_id)
        return (
            wm.last_time_msc,
            list(wm.last_ms_identities),
            wm.pending_switch_reconcile,
            self.filtered_duplicates_on_switch,
        )

    def restore_watermark(
        self,
        instrument_id: str,
        snap: tuple[int | None, list[tuple[Any, ...]], bool, int],
    ) -> None:
        """Restore per-instrument watermark state after a rolled-back durable append without clobbering other instruments."""
        wm = self.watermark_for(instrument_id)
        wm.last_time_msc = snap[0]
        wm.last_ms_identities = list(snap[1])
        wm.pending_switch_reconcile = snap[2]

    def filter_and_record_events(
        self,
        instrument_id: str,
        events: list[dict[str, Any]],
        *,
        source: str,
    ) -> list[dict[str, Any]]:
        """Filter out any events already published by the previous source and advance watermarks.

        Preserves exact same-millisecond multiplicity:
        - During switch reconciliation (`pending_switch_reconcile=True`), consumes exact prefix
          matches of already-published identities at `wm.last_time_msc`, while accepting any
          genuinely additional identical ticks at that millisecond.
        - During steady state (`pending_switch_reconcile=False`), never drops genuine identical
          ticks arriving at the same millisecond across consecutive batches.
        """
        if self.mode == "native" and source != self.active_source:
            self.filtered_duplicates_on_switch += len(events)
            return []

        wm = self.watermark_for(instrument_id)
        accepted: list[dict[str, Any]] = []

        reconciling = wm.pending_switch_reconcile
        committed_same_ms = list(wm.last_ms_identities) if reconciling else []
        same_ms_matched = 0
        reached_watermark_ms = False

        for ev in events:
            raw_ts = ev.get("source_time_ms_raw", ev.get("source_time_utc_ms"))
            ts = int(raw_ts) if isinstance(raw_ts, int) and raw_ts > 0 else None
            ident = _event_identity_tuple(ev)

            if ts is not None and wm.last_time_msc is not None:
                if ts < wm.last_time_msc:
                    self.filtered_duplicates_on_switch += 1
                    continue
                if ts == wm.last_time_msc:
                    reached_watermark_ms = True
                    if (
                        reconciling
                        and same_ms_matched < len(committed_same_ms)
                        and ident == committed_same_ms[same_ms_matched]
                    ):
                        same_ms_matched += 1
                        self.filtered_duplicates_on_switch += 1
                        continue
                    # Genuinely new tick within the same millisecond
                    wm.last_ms_identities.append(ident)
                    accepted.append(ev)
                    continue
                # Strictly newer millisecond
                wm.last_time_msc = ts
                wm.last_ms_identities = [ident]
                wm.pending_switch_reconcile = False
                reconciling = False
                committed_same_ms = []
                same_ms_matched = 0
                accepted.append(ev)
            else:
                if ts is not None:
                    wm.last_time_msc = ts
                    wm.last_ms_identities = [ident]
                    wm.pending_switch_reconcile = False
                    reconciling = False
                accepted.append(ev)

        if reconciling and reached_watermark_ms:
            wm.pending_switch_reconcile = False

        return accepted

    def record_published_seq(self, instrument_id: str, seq: int) -> None:
        wm = self.watermark_for(instrument_id)
        wm.last_published_seq = max(wm.last_published_seq, seq)

    def filter_native_events(self, instrument_id: str, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Filter Native events that are NEW by seq-ledger (already de-duplicated by the caller).

        The time-based watermark must NOT drop older-timestamp events in steady state: a previously skipped
        (rejected / out-of-order) seq retransmitted later by MQ5 legitimately has `time < watermark` and is
        NOT a duplicate. The strict time filter applies only while reconciling after a source switch.
        """
        wm = self.watermark_for(instrument_id)
        if wm.pending_switch_reconcile:
            return self.filter_and_record_events(instrument_id, events, source="native")
        if self.mode == "native" and self.active_source != "native":
            self.filtered_duplicates_on_switch += len(events)
            return []
        for ev in events:
            raw_ts = ev.get("source_time_ms_raw", ev.get("source_time_utc_ms"))
            ts = int(raw_ts) if isinstance(raw_ts, int) and raw_ts > 0 else None
            if ts is None:
                continue
            ident = _event_identity_tuple(ev)
            if wm.last_time_msc is None or ts > wm.last_time_msc:
                wm.last_time_msc = ts
                wm.last_ms_identities = [ident]
            elif ts == wm.last_time_msc:
                wm.last_ms_identities.append(ident)
        return list(events)


class NativeSeqLedger:
    """Bounded per-(native_epoch, instrument) set of DURABLY committed Native seqs (merged intervals).

    Makes Native frame handling idempotent BEFORE Journal renumbering: retransmitted originals are
    recognised by their original MQ5 seq, so recovery never republishes ticks nor drops skipped ones.
    """

    def __init__(self, max_intervals: int = 512, max_keys: int = 4096) -> None:
        self._iv: dict[tuple[str, str], list[list[int]]] = {}
        self._max_intervals = max(8, int(max_intervals))
        self._max_keys = max(16, int(max_keys))

    def is_committed(self, key: tuple[str, str], seq: int) -> bool:
        for lo, hi in self._iv.get(key, ()):
            if lo <= seq <= hi:
                return True
            if seq < lo:
                break
        return False

    def filter_new(self, key: tuple[str, str], events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        seen: set[int] = set()
        for ev in events:
            sq = ev.get("seq")
            if isinstance(sq, int) and sq >= 1:
                if self.is_committed(key, sq) or sq in seen:
                    continue
                seen.add(sq)
            out.append(ev)
        return out

    def commit(self, key: tuple[str, str], events: list[dict[str, Any]]) -> None:
        ivs = self._iv.setdefault(key, [])
        for sq in sorted({int(e["seq"]) for e in events if isinstance(e.get("seq"), int) and e["seq"] >= 1}):
            placed = False
            for i, iv in enumerate(ivs):
                if iv[0] <= sq <= iv[1]:
                    placed = True
                    break
                if sq == iv[1] + 1:
                    iv[1] = sq
                    if i + 1 < len(ivs) and ivs[i + 1][0] <= sq + 1:
                        iv[1] = max(iv[1], ivs.pop(i + 1)[1])
                    placed = True
                    break
                if sq == iv[0] - 1:
                    iv[0] = sq
                    placed = True
                    break
                if sq < iv[0]:
                    ivs.insert(i, [sq, sq])
                    placed = True
                    break
            if not placed:
                ivs.append([sq, sq])
        while len(ivs) > self._max_intervals:
            ivs.pop(0)  # forget oldest range: may allow a duplicate, never a loss
        if len(self._iv) > self._max_keys:
            for k in list(self._iv.keys())[: len(self._iv) - self._max_keys]:
                self._iv.pop(k, None)

    def prune_epochs(self, keep: set[str]) -> None:
        for k in [k for k in self._iv if k[0] not in keep]:
            self._iv.pop(k, None)


NativeFrameCallback = Callable[[dict[str, Any]], Awaitable[dict[str, Any] | None] | dict[str, Any] | None]


class NativeIpcBridge:
    """Loopback-only (`127.0.0.1`) WebSocket IPC server accepting Protocol V2 frames from MQL5."""

    def __init__(
        self,
        config: NativeBridgeConfig,
        *,
        on_frame: NativeFrameCallback | None = None,
    ) -> None:
        self.config = config
        self._on_frame = on_frame
        self._server: Any = None
        self._active_ws: Any = None
        self._active_conn_id: int = 0
        self._next_conn_id: int = 0
        self._active_drain_event: asyncio.Event | None = None
        self._send_lock = asyncio.Lock()
        self._bound_port: int = config.port

        # Connection & health state
        self.connected: bool = False
        self.connected_since_mono: float | None = None
        self.last_activity_mono: float | None = None
        self.hello_received: bool = False
        self.catalog_received: bool = False
        self.handshake_completed_since_mono: float | None = None
        self.native_feed_id: str | None = None
        self.native_stream_epoch: str | None = None
        self.last_heartbeat_metrics: dict[str, Any] = {}

        # Durable ACK tracking per (native_epoch, instrument_id) for resume on MQ5 reconnect
        self._native_acked_seq: dict[tuple[str, str], int] = {}
        self._native_ooo_intervals: dict[tuple[str, str], list[tuple[int, int]]] = {}
        self._max_native_ooo_intervals: int = 256
        # First-seen floor per (epoch, instrument): min(seq)-1 of the FIRST frame ever received for the key,
        # INCLUDING frames later rejected by backpressure. It is the only safe initial watermark: a first
        # frame that is not seq=1 must never be mistaken for contiguous durable progress.
        self._native_floor_seq: dict[tuple[str, str], int] = {}
        self._native_max_seen_seq: dict[tuple[str, str], int] = {}
        self.live_resumes_suppressed: int = 0
        self._seen_native_epochs: deque[str] = deque(maxlen=4)

        # Telemetry & bounded diagnostic ring (strictly capped to prevent RAM growth)
        self.frames_received: int = 0
        self.frames_rejected: int = 0
        self.auth_failures: int = 0
        self.acks_sent: int = 0
        self.resumes_sent: int = 0
        self.inflight_frames: int = 0
        self.inflight_frames_max: int = 0
        self.inflight_bytes: int = 0
        self.inflight_bytes_max: int = 0
        self.inflight_backpressure_rejects: int = 0
        self.live_resumes_sent: int = 0
        self.drain_timeout_rejects: int = 0
        self._durable_ack_wait_ms_samples: deque[float] = deque(maxlen=1024)
        self.durable_ack_wait_ms_last: float = 0.0
        self.durable_ack_wait_ms_max: float = 0.0
        self.disconnect_count: int = 0
        self.last_disconnect_code: int | None = None
        self.last_disconnect_reason: str | None = None
        self.disconnect_reasons: dict[str, int] = {}
        self._last_bp_log_mono: float = 0.0
        self.recent_frames: deque[dict[str, Any]] = deque(maxlen=64)

        self._shadow_path = Path(config.shadow_log_path) if config.shadow_log_path else None
        if self._shadow_path is not None:
            self._shadow_path.parent.mkdir(parents=True, exist_ok=True)

    @property
    def bound_port(self) -> int:
        return self._bound_port

    @property
    def handshake_ready(self) -> bool:
        """True only after active WS connection AND both `hello` and `catalog_snapshot` succeeded."""
        return bool(self.connected and self.hello_received and self.catalog_received)

    def is_healthy(self, stale_sec: float | None = None) -> bool:
        if not self.connected or self.last_activity_mono is None:
            return False
        limit = stale_sec if stale_sec is not None else self.config.stale_sec
        return (time.monotonic() - self.last_activity_mono) <= limit

    def diagnostic_snapshot(self) -> dict[str, Any]:
        """Return bounded telemetry for pipelining, durable ACK wait, and WebSocket disconnects."""
        return {
            "connected": self.connected,
            "handshake_ready": self.handshake_ready,
            "frames_received": self.frames_received,
            "frames_rejected": self.frames_rejected,
            "acks_sent": self.acks_sent,
            "resumes_sent": self.resumes_sent,
            "live_resumes_sent": self.live_resumes_sent,
            "live_resumes_suppressed": self.live_resumes_suppressed,
            "drain_timeout_rejects": self.drain_timeout_rejects,
            "inflight_frames": self.inflight_frames,
            "inflight_frames_max": self.inflight_frames_max,
            "inflight_bytes": self.inflight_bytes,
            "inflight_bytes_max": self.inflight_bytes_max,
            "inflight_backpressure_rejects": self.inflight_backpressure_rejects,
            "durable_ack_wait_ms": {
                **_percentile_summary(list(self._durable_ack_wait_ms_samples)),
                "last": self.durable_ack_wait_ms_last,
                "max_all_time": self.durable_ack_wait_ms_max,
            },
            "disconnect_count": self.disconnect_count,
            "last_disconnect_code": self.last_disconnect_code,
            "last_disconnect_reason": self.last_disconnect_reason,
            "disconnect_reasons": dict(self.disconnect_reasons),
        }

    def _process_request(self, connection: Any, request: Any) -> Any:
        """Authenticate local WebSocket upgrade in constant time and verify path."""
        req_path = str(getattr(request, "path", "") or "").split("?", 1)[0]
        if req_path != self.config.path:
            return connection.respond(HTTPStatus.NOT_FOUND, "Unknown IPC endpoint\n")

        if self.config.auth_token:
            headers = getattr(request, "headers", None)
            provided = ""
            if headers is not None:
                provided = str(headers.get(self.config.auth_header, "") or "").strip()
            if not verify_api_key(provided, self.config.auth_token):
                self.auth_failures += 1
                logger.warning("native_bridge: rejected unauthorized local IPC connection")
                return connection.respond(HTTPStatus.UNAUTHORIZED, "Unauthorized\n")
        return None

    async def start(self) -> None:
        """Start `websockets.serve` strictly on loopback (`127.0.0.1`)."""
        if self._server is not None:
            return
        from websockets.asyncio.server import serve

        self._server = await serve(
            self._handle_connection,
            host=self.config.host,
            port=self.config.port,
            compression=None,
            process_request=self._process_request,
            max_size=self.config.max_frame_bytes,
            max_queue=max(64, self.config.max_inflight_frames),
            ping_interval=20.0,
            ping_timeout=20.0,
        )
        # Capture actual ephemeral port when port=0 is used in tests
        sockets = getattr(self._server, "sockets", None) or ()
        if sockets:
            sockname = sockets[0].getsockname()
            if isinstance(sockname, tuple) and len(sockname) >= 2:
                self._bound_port = int(sockname[1])
        logger.info(
            "native_bridge: listening on ws://%s:%d%s",
            self.config.host,
            self._bound_port,
            self.config.path,
        )

    async def stop(self) -> None:
        """Stop the local WebSocket IPC server cleanly."""
        if self._active_ws is not None:
            with contextlib.suppress(Exception):
                await self._active_ws.close(code=1001, reason="bridge_shutdown")
            self._active_ws = None
        self.connected = False
        self.hello_received = False
        self.catalog_received = False
        self.handshake_completed_since_mono = None
        if self._server is not None:
            self._server.close()
            with contextlib.suppress(Exception):
                await self._server.wait_closed()
            self._server = None

    async def send_control(self, payload: dict[str, Any]) -> bool:
        """Send a Protocol V2 control message (`ack`, `resume`, `subscribe_dom`, etc.) to MQ5."""
        ws = self._active_ws
        if ws is None or not self.connected:
            return False
        raw = dumps_strict(payload)
        try:
            async with self._send_lock:
                await ws.send(raw)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.debug("native_bridge: failed sending control frame: %s", exc)
            return False

    def _append_shadow_log(self, frame: dict[str, Any]) -> None:
        if self._shadow_path is None:
            return
        with contextlib.suppress(OSError), self._shadow_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(frame, allow_nan=False, separators=(",", ":")) + "\n")

    def _advance_native_contiguous_ack(self, key: tuple[str, str], events: list[dict[str, Any]]) -> int:
        """Advance contiguous durable ACK for `(native_epoch, instrument_id)` using bounded intervals."""
        highest = self._native_acked_seq.get(key)
        intervals = self._native_ooo_intervals.setdefault(key, [])
        if highest is None:
            # Initial watermark = first-seen floor (never the first processed seq: that would falsely ACK
            # earlier frames that were rejected/failed and are still missing).
            floor = self._native_floor_seq.get(key)
            if floor is None:
                seqs = [int(e["seq"]) for e in events if isinstance(e.get("seq"), int) and e["seq"] >= 1]
                floor = (min(seqs) - 1) if seqs else 0
                self._native_floor_seq[key] = floor
            highest = floor
        for ev in events:
            seq_raw = ev.get("seq")
            if not isinstance(seq_raw, int) or seq_raw < 1:
                continue
            seq = int(seq_raw)
            if seq <= highest:
                continue
            if seq == highest + 1:
                highest = seq
                while intervals and intervals[0][0] <= highest + 1:
                    lo, hi = intervals.pop(0)
                    highest = max(highest, hi)
                continue
            # Out-of-order seq: merge into compact interval list
            inserted = False
            for idx, (lo, hi) in enumerate(intervals):
                if lo <= seq <= hi:
                    inserted = True
                    break
                if seq == lo - 1:
                    intervals[idx] = (seq, hi)
                    inserted = True
                    break
                if seq == hi + 1:
                    intervals[idx] = (lo, seq)
                    if idx + 1 < len(intervals) and intervals[idx + 1][0] <= seq + 1:
                        _, next_hi = intervals.pop(idx + 1)
                        intervals[idx] = (lo, max(seq, next_hi))
                    inserted = True
                    break
                if seq < lo:
                    if len(intervals) < self._max_native_ooo_intervals:
                        intervals.insert(idx, (seq, seq))
                    inserted = True
                    break
            if not inserted and len(intervals) < self._max_native_ooo_intervals:
                intervals.append((seq, seq))
        if highest is not None:
            self._native_acked_seq[key] = highest
        if not intervals:
            self._native_ooo_intervals.pop(key, None)
        return highest if highest is not None else 0

    def _note_native_seen(self, key: tuple[str, str], events: list[dict[str, Any]]) -> None:
        """Record first-seen floor / max seen seq for EVERY received tick_batch (even if later rejected)."""
        seqs = [int(e["seq"]) for e in events if isinstance(e.get("seq"), int) and e["seq"] >= 1]
        if not seqs:
            return
        lo, hi = min(seqs), max(seqs)
        if key not in self._native_floor_seq and key not in self._native_acked_seq:
            self._native_floor_seq[key] = lo - 1
        if hi > self._native_max_seen_seq.get(key, 0):
            self._native_max_seen_seq[key] = hi
        if len(self._native_max_seen_seq) > 4096:
            keep = set(self._seen_native_epochs)
            for d in (self._native_max_seen_seq, self._native_floor_seq):
                for k in [k for k in d if k[0] not in keep]:
                    d.pop(k, None)

    @staticmethod
    def _extract_close_info(websocket: Any, exc: Exception | None) -> tuple[int | None, str]:
        """Extract real RFC 6455 close code and reason from WebSocket exception or connection state."""
        code: int | None = None
        reason: str = ""
        if exc is not None:
            for attr in ("rcvd", "sent"):
                frame = getattr(exc, attr, None)
                if frame is not None:
                    c = getattr(frame, "code", None)
                    r = getattr(frame, "reason", None)
                    if isinstance(c, int):
                        code = c
                        reason = str(r or "")
                        break
            if code is None:
                c = getattr(exc, "code", None)
                if isinstance(c, int):
                    code = c
                    reason = str(getattr(exc, "reason", "") or "")
        if code is None:
            ws_code = getattr(websocket, "close_code", None)
            if isinstance(ws_code, int):
                code = ws_code
                reason = str(getattr(websocket, "close_reason", "") or "")
        if not reason and exc is not None:
            reason = f"{type(exc).__name__}: {exc}"
        return code, (reason or "normal_eof")

    async def _handle_connection(self, websocket: Any) -> None:
        # Close any superseded connection and STRICTLY wait for its in-flight durable commits to drain.
        # If drain exceeds `drain_timeout_sec`, reject the incoming connection with 1013 (Try Again Later)
        # so old durable commits can NEVER race with a new connection or epoch rotation.
        prev_ws = self._active_ws
        prev_drain = self._active_drain_event
        if prev_ws is not None and prev_ws is not websocket:
            with contextlib.suppress(Exception):
                await prev_ws.close(code=1000, reason="superseded")
        if prev_drain is not None and not prev_drain.is_set():
            try:
                await asyncio.wait_for(prev_drain.wait(), timeout=self.config.drain_timeout_sec)
            except asyncio.TimeoutError:
                self.drain_timeout_rejects += 1
                logger.warning(
                    "native_bridge: rejecting incoming connection (1013) because previous connection "
                    "durable commits are still draining after %.2fs",
                    self.config.drain_timeout_sec,
                )
                with contextlib.suppress(Exception):
                    await websocket.close(code=1013, reason="previous_connection_draining")
                return

        with contextlib.suppress(Exception):
            transport = getattr(websocket, "transport", None)
            sock = transport.get_extra_info("socket") if transport is not None else None
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        self._next_conn_id += 1
        conn_id = self._next_conn_id
        conn_closed = False
        drain_done = asyncio.Event()
        conn_send_lock = asyncio.Lock()

        self._active_ws = websocket
        self._active_conn_id = conn_id
        self._active_drain_event = drain_done
        self._send_lock = conn_send_lock
        self.connected = True
        self.hello_received = False
        self.catalog_received = False
        self.handshake_completed_since_mono = None
        now_mono = time.monotonic()
        self.connected_since_mono = now_mono
        self.last_activity_mono = now_mono
        logger.info("native_bridge: MQL5 native adapter connected (conn_id=%d, awaiting hello+catalog handshake)", conn_id)

        worker_count = self.config.pipeline_workers
        # Extra 64 slots per shard ensure per-instrument `gap` frames never fail put_nowait under tick backpressure
        shard_queues: list[asyncio.Queue[tuple[dict[str, Any], int, float] | None]] = [
            asyncio.Queue(maxsize=self.config.max_inflight_frames + 64) for _ in range(worker_count)
        ]
        # Instruments that had a tick_batch rejected/failed on THIS live connection and need an in-band `resume`
        # so MQ5 retransmits without requiring a WebSocket reconnect.
        pending_live_resumes: dict[tuple[str, str], str] = {}
        # Per-key dedup of recovery requests: (after_seq, max_seen_seq, last_sent_mono, attempts)
        sent_live_resumes: dict[tuple[str, str], tuple[int, int, float, int]] = {}
        queued_by_key: dict[tuple[str, str], int] = {}
        live_resume_cooldown_sec = 0.25  # min spacing when the requested range CHANGED
        live_resume_timeout_sec = 1.0  # controlled repeat of an identical range (doubles per attempt, capped)
        live_resume_timeout_cap_sec = 8.0

        def _resume_range(key: tuple[str, str]) -> tuple[int, int]:
            after = self._native_acked_seq.get(key)
            if after is None:
                after = self._native_floor_seq.get(key, 0)
            return after, self._native_max_seen_seq.get(key, after)

        async def _send_live_resume(feed_id: str, stream_epoch: str, inst_id: str) -> bool:
            if conn_closed or self._active_ws is not websocket or self._active_conn_id != conn_id:
                return False
            key = (stream_epoch, inst_id)
            after_seq, hi = _resume_range(key)
            if hi <= after_seq:
                pending_live_resumes.pop(key, None)  # nothing missing: recovery complete
                return False
            now_m = time.monotonic()
            prev = sent_live_resumes.get(key)
            attempts = 0
            if prev is not None:
                p_after, p_hi, p_mono, attempts = prev
                if p_after == after_seq and p_hi == hi:
                    timeout = min(live_resume_timeout_cap_sec, live_resume_timeout_sec * (2 ** min(attempts, 3)))
                    if (now_m - p_mono) < timeout:
                        self.live_resumes_suppressed += 1
                        return False
                elif (now_m - p_mono) < live_resume_cooldown_sec:
                    return False
                else:
                    attempts = 0
            resume_raw = dumps_strict(
                build_resume(
                    feed_id=feed_id,
                    stream_epoch=stream_epoch,
                    cursors=[{"instrument_id": inst_id, "after_seq": after_seq}],
                )
            )
            try:
                async with conn_send_lock:
                    if not conn_closed and self._active_ws is websocket and self._active_conn_id == conn_id:
                        await websocket.send(resume_raw)
                        self.resumes_sent += 1
                        self.live_resumes_sent += 1
                        sent_live_resumes[key] = (after_seq, hi, now_m, attempts + 1)
                        return True
            except Exception as exc:  # noqa: BLE001
                logger.debug("native_bridge: failed sending live resume (conn_id=%d): %s", conn_id, exc)
            return False

        async def _flush_pending_live_resumes() -> None:
            if not pending_live_resumes or conn_closed:
                return
            if self.inflight_frames >= self.config.max_inflight_frames:
                return
            # Bounded scan; entries stay pending until the range is durably ACKed (dedup throttles the wire).
            for (ep, iid), fid in list(pending_live_resumes.items())[:16]:
                if conn_closed:
                    break
                if queued_by_key.get((ep, iid), 0) > 0:
                    continue  # frames for this instrument still being committed: wait for their ACK first
                await _send_live_resume(fid, ep, iid)

        async def _resume_timer() -> None:
            # Controlled retry for keys whose recovery request was suppressed/lost, independent of traffic.
            while not conn_closed:
                await asyncio.sleep(0.25)
                await _flush_pending_live_resumes()

        async def _tick_worker(q: asyncio.Queue[tuple[dict[str, Any], int, float] | None]) -> None:
            while True:
                item = await q.get()
                if item is None:
                    q.task_done()
                    return
                frame, frame_bytes, enqueued_mono = item
                msg_t = frame.get("type")
                if msg_t == "gap":
                    # Strictly serialized after all preceding tick_batches for this instrument
                    try:
                        if self._on_frame is not None:
                            res = self._on_frame(frame)
                            if asyncio.iscoroutine(res) or isinstance(res, Awaitable):
                                await res
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("native_bridge: gap on_frame failed (%s)", exc)
                    finally:
                        q.task_done()
                    continue

                durable_accepted = True
                inst_id = frame["instrument_id"]
                stream_epoch = frame["stream_epoch"]
                feed_id = frame["feed_id"]
                key = (stream_epoch, inst_id)
                try:
                    if self._on_frame is not None:
                        try:
                            res = self._on_frame(frame)
                            if asyncio.iscoroutine(res) or isinstance(res, Awaitable):
                                res = await res
                            if res is False:
                                durable_accepted = False
                        except Exception as exc:  # noqa: BLE001
                            durable_accepted = False
                            logger.warning("native_bridge: on_frame failed; withholding native ACK (%s)", exc)

                    if durable_accepted:
                        highest = self._advance_native_contiguous_ack(key, frame["events"])
                        wait_ms = (time.monotonic() - enqueued_mono) * 1000.0
                        self.durable_ack_wait_ms_last = round(wait_ms, 3)
                        if wait_ms > self.durable_ack_wait_ms_max:
                            self.durable_ack_wait_ms_max = round(wait_ms, 3)
                        self._durable_ack_wait_ms_samples.append(wait_ms)
                        # Strictly guard ACK send to THIS connection only (zero cross-connection stale ACK)
                        if not conn_closed and self._active_ws is websocket and self._active_conn_id == conn_id:
                            ack_msg = build_ack(
                                feed_id=feed_id,
                                stream_epoch=stream_epoch,
                                instrument_id=inst_id,
                                highest_contiguous_durable_seq=highest,
                            )
                            ack_raw = dumps_strict(ack_msg)
                            try:
                                async with conn_send_lock:
                                    if not conn_closed and self._active_ws is websocket and self._active_conn_id == conn_id:
                                        await websocket.send(ack_raw)
                                        self.acks_sent += 1
                            except Exception as exc:  # noqa: BLE001
                                logger.debug("native_bridge: failed sending durable ACK (conn_id=%d): %s", conn_id, exc)
                            # Recovery for this key is complete once the watermark reached everything seen.
                            if highest >= self._native_max_seen_seq.get(key, 0) and not self._native_ooo_intervals.get(key):
                                pending_live_resumes.pop(key, None)
                                sent_live_resumes.pop(key, None)
                            elif self._native_ooo_intervals.get(key):
                                pending_live_resumes[key] = feed_id
                    else:
                        pending_live_resumes[key] = feed_id
                finally:
                    queued_by_key[key] = max(0, queued_by_key.get(key, 0) - 1)
                    if queued_by_key.get(key) == 0:
                        queued_by_key.pop(key, None)
                    self.inflight_frames = max(0, self.inflight_frames - 1)
                    self.inflight_bytes = max(0, self.inflight_bytes - frame_bytes)
                    q.task_done()
                await _flush_pending_live_resumes()

        worker_tasks = [asyncio.create_task(_tick_worker(q)) for q in shard_queues]
        resume_timer_task = asyncio.create_task(_resume_timer())
        close_exc: Exception | None = None

        try:
            async for raw in websocket:
                self.last_activity_mono = time.monotonic()
                try:
                    frame = loads_strict(raw, max_bytes=self.config.max_frame_bytes)
                    validate_message(frame)
                except ProtocolValidationError as exc:
                    self.frames_rejected += 1
                    logger.warning("native_bridge: rejected invalid MQ5 frame: %s", exc)
                    continue

                self.frames_received += 1
                self.recent_frames.append(frame)
                self._append_shadow_log(frame)

                msg_type = frame["type"]
                feed_id = frame["feed_id"]
                stream_epoch = frame["stream_epoch"]

                if msg_type == "tick_batch":
                    # Pipelined durable commit: never block WebSocket reader (Ping/Pong/control stay instant),
                    # while preserving strict per-instrument FIFO ordering and bounded frame+byte memory.
                    inst_id = str(frame["instrument_id"])
                    frame_bytes = len(raw.encode("utf-8")) if isinstance(raw, str) else len(raw)
                    rkey = (stream_epoch, inst_id)
                    self._note_native_seen(rkey, frame["events"])
                    if (
                        (self.inflight_frames + 1) > self.config.max_inflight_frames
                        or (self.inflight_bytes + frame_bytes) > self.config.max_inflight_bytes
                    ):
                        self.inflight_backpressure_rejects += 1
                        # Schedule in-band `resume` for this instrument so MQ5 retransmits without reconnect
                        pending_live_resumes[(stream_epoch, inst_id)] = feed_id
                        now_m = time.monotonic()
                        if (now_m - self._last_bp_log_mono) >= 10.0:
                            self._last_bp_log_mono = now_m
                            logger.warning(
                                "native_bridge: in-flight pipeline cap reached (frames=%d/%d, bytes=%d/%d); "
                                "withholding native ACK and scheduling live resume without blocking control plane",
                                self.inflight_frames,
                                self.config.max_inflight_frames,
                                self.inflight_bytes,
                                self.config.max_inflight_bytes,
                            )
                        continue
                    shard_idx = zlib.crc32(inst_id.encode("utf-8")) % worker_count
                    self.inflight_frames += 1
                    self.inflight_bytes += frame_bytes
                    queued_by_key[rkey] = queued_by_key.get(rkey, 0) + 1
                    if self.inflight_frames > self.inflight_frames_max:
                        self.inflight_frames_max = self.inflight_frames
                    if self.inflight_bytes > self.inflight_bytes_max:
                        self.inflight_bytes_max = self.inflight_bytes
                    shard_queues[shard_idx].put_nowait((frame, frame_bytes, time.monotonic()))
                    continue

                if msg_type == "gap":
                    # Route per-instrument `gap` through the SAME shard queue as `tick_batch` so a `gap`
                    # can NEVER overtake an earlier in-flight `tick_batch` for the same instrument.
                    inst_id = str(frame["instrument_id"])
                    shard_idx = zlib.crc32(inst_id.encode("utf-8")) % worker_count
                    try:
                        shard_queues[shard_idx].put_nowait((frame, 0, time.monotonic()))
                    except asyncio.QueueFull:
                        logger.warning("native_bridge: shard queue full for gap on %s; dropping gap notification", inst_id)
                    continue

                # Control messages (hello, catalog_snapshot, heartbeat, dom_snapshot) ALWAYS execute
                # immediately inline — never blocked behind tick_batch durable fsync queues.
                if msg_type == "hello":
                    self.native_feed_id = feed_id
                    self.native_stream_epoch = stream_epoch
                    if stream_epoch not in self._seen_native_epochs:
                        self._seen_native_epochs.append(stream_epoch)
                        keep_epochs = set(self._seen_native_epochs)
                        for k in list(self._native_acked_seq.keys()):
                            if k[0] not in keep_epochs:
                                self._native_acked_seq.pop(k, None)
                        for k in list(self._native_ooo_intervals.keys()):
                            if k[0] not in keep_epochs:
                                self._native_ooo_intervals.pop(k, None)
                    self.hello_received = True
                    if self.catalog_received and self.handshake_completed_since_mono is None:
                        self.handshake_completed_since_mono = time.monotonic()
                    resume_cursors = [
                        {"instrument_id": inst_id, "after_seq": seq}
                        for (ep, inst_id), seq in self._native_acked_seq.items()
                        if ep == stream_epoch
                    ]
                    hello_ack_raw = dumps_strict(
                        {
                            "type": "hello_ack",
                            "schema_version": 2,
                            "feed_id": feed_id,
                            "stream_epoch": stream_epoch,
                            "accepted": True,
                            "server_time_utc_ms": int(time.time() * 1000),
                        }
                    )
                    async with conn_send_lock:
                        await websocket.send(hello_ack_raw)
                    if resume_cursors:
                        resume_raw = dumps_strict(
                            build_resume(
                                feed_id=feed_id,
                                stream_epoch=stream_epoch,
                                cursors=resume_cursors,
                            )
                        )
                        async with conn_send_lock:
                            await websocket.send(resume_raw)
                        self.resumes_sent += 1

                elif msg_type == "catalog_snapshot":
                    self.catalog_received = True
                    if self.hello_received and self.handshake_completed_since_mono is None:
                        self.handshake_completed_since_mono = time.monotonic()
                        logger.info(
                            "native_bridge: MQL5 handshake complete (conn_id=%d, hello+catalog, entries=%d)",
                            conn_id,
                            len(frame.get("entries") or []),
                        )

                elif msg_type == "heartbeat" and isinstance(frame.get("metrics"), dict):
                    self.last_heartbeat_metrics = dict(frame["metrics"])

                if self._on_frame is not None:
                    try:
                        res = self._on_frame(frame)
                        if asyncio.iscoroutine(res) or isinstance(res, Awaitable):
                            await res
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("native_bridge: control on_frame failed (%s)", exc)
        except Exception as exc:  # noqa: BLE001
            close_exc = exc
        finally:
            conn_closed = True
            close_code, close_reason = self._extract_close_info(websocket, close_exc)
            self.disconnect_count += 1
            self.last_disconnect_code = close_code
            self.last_disconnect_reason = close_reason
            reason_key = f"{close_code if close_code is not None else 'none'}:{close_reason[:80]}"
            self.disconnect_reasons[reason_key] = self.disconnect_reasons.get(reason_key, 0) + 1

            # Drop unstarted items from the closed socket while allowing already-started durable commits
            # inside worker tasks to finish cleanly (zero abandoned fsync, zero leaked inflight counters).
            for q in shard_queues:
                while True:
                    try:
                        dropped = q.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if dropped is not None:
                        dropped_frame, dropped_bytes, _ = dropped
                        if dropped_frame.get("type") == "tick_batch":
                            self.inflight_frames = max(0, self.inflight_frames - 1)
                            self.inflight_bytes = max(0, self.inflight_bytes - dropped_bytes)
                    q.task_done()
                q.put_nowait(None)

            await asyncio.gather(*worker_tasks, return_exceptions=True)
            resume_timer_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await resume_timer_task

            if self._active_ws is websocket:
                self._active_ws = None
                self.connected = False
                self.connected_since_mono = None
                self.hello_received = False
                self.catalog_received = False
                self.handshake_completed_since_mono = None
            drain_done.set()

            log_fn = logger.info if close_code in (1000, 1001) else logger.warning
            log_fn(
                "native_bridge: MQL5 native adapter disconnected (conn_id=%d, code=%s, reason=%s, inflight=%d)",
                conn_id,
                close_code,
                close_reason,
                self.inflight_frames,
            )
