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
        """Restore watermark state after a rejected/rolled-back durable append so retries are never misclassified."""
        wm = self.watermark_for(instrument_id)
        wm.last_time_msc = snap[0]
        wm.last_ms_identities = list(snap[1])
        wm.pending_switch_reconcile = snap[2]
        self.filtered_duplicates_on_switch = snap[3]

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
        self._seen_native_epochs: deque[str] = deque(maxlen=4)

        # Telemetry & bounded diagnostic ring (strictly capped to prevent RAM growth)
        self.frames_received: int = 0
        self.frames_rejected: int = 0
        self.auth_failures: int = 0
        self.acks_sent: int = 0
        self.resumes_sent: int = 0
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
        for ev in events:
            seq_raw = ev.get("seq")
            if not isinstance(seq_raw, int) or seq_raw < 1:
                continue
            seq = int(seq_raw)
            if highest is None:
                highest = seq
                continue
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

    async def _handle_connection(self, websocket: Any) -> None:
        # Close any superseded connection so only one MQ5 adapter session is active at a time
        if self._active_ws is not None and self._active_ws is not websocket:
            with contextlib.suppress(Exception):
                await self._active_ws.close(code=1000, reason="superseded")

        with contextlib.suppress(Exception):
            transport = getattr(websocket, "transport", None)
            sock = transport.get_extra_info("socket") if transport is not None else None
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        self._active_ws = websocket
        self.connected = True
        self.hello_received = False
        self.catalog_received = False
        self.handshake_completed_since_mono = None
        now_mono = time.monotonic()
        self.connected_since_mono = now_mono
        self.last_activity_mono = now_mono
        logger.info("native_bridge: MQL5 native adapter connected (awaiting hello+catalog handshake)")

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
                    async with self._send_lock:
                        await websocket.send(hello_ack_raw)
                    if resume_cursors:
                        resume_raw = dumps_strict(
                            build_resume(
                                feed_id=feed_id,
                                stream_epoch=stream_epoch,
                                cursors=resume_cursors,
                            )
                        )
                        async with self._send_lock:
                            await websocket.send(resume_raw)
                        self.resumes_sent += 1

                elif msg_type == "catalog_snapshot":
                    self.catalog_received = True
                    if self.hello_received and self.handshake_completed_since_mono is None:
                        self.handshake_completed_since_mono = time.monotonic()
                        logger.info(
                            "native_bridge: MQL5 handshake complete (hello+catalog, entries=%d)",
                            len(frame.get("entries") or []),
                        )

                elif msg_type == "heartbeat" and isinstance(frame.get("metrics"), dict):
                    self.last_heartbeat_metrics = dict(frame["metrics"])

                # Forward to feeder callback (active publish or shadow comparison).
                # Native IPC ACK is sent ONLY after guaranteed durable acceptance into the journal.
                durable_accepted = True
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

                # Send contiguous durable ACK back to MQ5 for tick_batch ONLY when durably accepted
                if msg_type == "tick_batch" and durable_accepted:
                    inst_id = frame["instrument_id"]
                    key = (stream_epoch, inst_id)
                    highest = self._advance_native_contiguous_ack(key, frame["events"])
                    ack_msg = build_ack(
                        feed_id=feed_id,
                        stream_epoch=stream_epoch,
                        instrument_id=inst_id,
                        highest_contiguous_durable_seq=highest,
                    )
                    ack_raw = dumps_strict(ack_msg)
                    async with self._send_lock:
                        await websocket.send(ack_raw)
                    self.acks_sent += 1
        except Exception as exc:  # noqa: BLE001
            logger.debug("native_bridge: connection closed (%s)", exc)
        finally:
            if self._active_ws is websocket:
                self._active_ws = None
                self.connected = False
                self.connected_since_mono = None
                self.hello_received = False
                self.catalog_received = False
                self.handshake_completed_since_mono = None
                logger.info("native_bridge: MQL5 native adapter disconnected")
