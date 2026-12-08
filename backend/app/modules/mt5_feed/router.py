"""Protected WebSocket ingest & bidirectional RPC bridge for Read-Only MT5 Market Data Feeder.

WP3 Protocol V2 + V1 compatibility invariants (Master Spec Sections 4, 7, 8, 10):
- Constant-time API key verification (`hmac.compare_digest` over UTF-8 bytes).
- Strict frame byte cap (`MAX_FRAME_BYTES = 4 MiB`) and non-finite JSON rejection BEFORE allocation.
- Explicit V2 handshake (`hello` -> `hello_ack`) with negotiated capabilities & resume cursors,
  and explicit fallback to V1 mode when feeder speaks V1 (never silently claiming V2 quality).
- Per-`feed_id` epoch fencing guard: stale/retired `stream_epoch` producers are rejected.
- Idempotent batch ingest keyed by `(feed_id, stream_epoch, instrument_id, seq)` with durable `ack`.
- Strict separation of `source_time` and `received_time` (invalid/old timestamps never rewritten to `now()`).
- Bounded RPC limits (`bars <= 2000`, `ticks <= 1000`, `quotes <= 100`) with explicit `INVALID_REQUEST`.
- Accurate transport / IPC / quote telemetry and latency percentiles (p50/p95/p99/p99.9).
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import math
import time
import uuid
from collections import deque
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app.core.config import Settings, get_settings
from app.core.database import get_session_factory
from app.core.market_ws_hub import (
    SYMBOL_STATUS_IPC_DOWN,
    SYMBOL_STATUS_TRANSPORT_DOWN,
    market_ws_hub,
)
from app.core.symbols import canonical_asset_code
from app.core.ws_hub import ws_hub
from app.db.models import MarketBar, MarketBarV2, MarketInstrumentV2

logger = logging.getLogger(__name__)

router = APIRouter(tags=["mt5-feed"])

PROVIDER_ID = "mt5_exness"
INSTRUMENT_TYPE = "broker_cfd"
SUPPORTED_TIMEFRAMES = {"M1", "M5", "M15", "M30", "H1", "H4", "D1"}

MAX_FRAME_BYTES = 4 * 1024 * 1024  # 4 MiB
MAX_BATCH_EVENTS = 512
RPC_MAX_BARS = 2000
RPC_MAX_TICKS = 1000
RPC_MAX_QUOTES = 100

SUPPORTED_V2_CAPABILITIES: tuple[str, ...] = (
    "tick_batch",
    "catalog_snapshot",
    "dom_snapshot",
    "bar_update",
    "heartbeat",
    "ack",
    "resume",
    "gap",
    "replay",
    "rpc",
)

_MIN_VALID_EPOCH_MS = 946_684_800_000  # 2000-01-01T00:00:00Z
_MAX_FUTURE_SKEW_MS = 60_000  # 60s
_TICK_FLAG_BUY = 32
_TICK_FLAG_SELL = 64


class RPCValidationError(ValueError):
    """Raised when an RPC request violates strict typed bounds."""

    def __init__(self, message: str, *, error_code: str = "INVALID_REQUEST") -> None:
        super().__init__(message)
        self.error_code = error_code


def _reject_nonfinite_json(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant rejected: {token}")


def parse_ws_frame_strict(raw: str | bytes, *, max_bytes: int | None = None) -> dict[str, Any]:
    """Validate frame byte cap and reject NaN/Infinity before allocating parsed objects."""
    cap = max_bytes if max_bytes is not None else int(get_settings().market_max_frame_bytes or MAX_FRAME_BYTES)
    if isinstance(raw, bytes):
        if len(raw) > cap:
            raise RPCValidationError(f"Frame size {len(raw)} exceeds limit {cap}", error_code="OVERLOADED")
        text = raw.decode("utf-8")
    else:
        raw_len = len(raw.encode("utf-8"))
        if raw_len > cap:
            raise RPCValidationError(f"Frame size {raw_len} exceeds limit {cap}", error_code="OVERLOADED")
        text = raw
    data = json.loads(text, parse_constant=_reject_nonfinite_json)
    if not isinstance(data, dict):
        raise RPCValidationError("WebSocket frame root must be a JSON object")
    return data


def validate_rpc_limit(raw_limit: Any, *, maximum: int, field_name: str = "limit") -> int:
    """Strictly validate an RPC limit parameter; rejects bools, floats, non-numeric, <=0, or >maximum."""
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int):
        raise RPCValidationError(f"{field_name} must be an integer in 1..{maximum}", error_code="INVALID_REQUEST")
    if raw_limit < 1 or raw_limit > maximum:
        raise RPCValidationError(
            f"{field_name}={raw_limit} out of bounds (allowed 1..{maximum})",
            error_code="INVALID_REQUEST",
        )
    return raw_limit


def _compute_percentiles(samples: list[float]) -> dict[str, float | int | None]:
    if not samples:
        return {
            "p50_ms": None,
            "p95_ms": None,
            "p99_ms": None,
            "p99_9_ms": None,
            "max_ms": None,
            "samples": 0,
        }
    ordered = sorted(samples)
    n = len(ordered)

    def _pct(q: float) -> float:
        idx = min(n - 1, max(0, int(math.ceil(q * n)) - 1))
        return round(ordered[idx], 2)

    return {
        "p50_ms": _pct(0.50),
        "p95_ms": _pct(0.95),
        "p99_ms": _pct(0.99),
        "p99_9_ms": _pct(0.999),
        "max_ms": round(ordered[-1], 2),
        "samples": n,
    }


def _verify_feeder_auth(ws: WebSocket, settings: Settings) -> bool:
    """Validate internal feeder authentication via constant-time comparison."""
    expected = (settings.mt5_feeder_api_key or "").strip()
    if not expected:
        return False

    candidate = (ws.headers.get("x-mt5-feeder-key") or "").strip()
    if not candidate:
        auth_header = (ws.headers.get("authorization") or "").strip()
        if auth_header.lower().startswith("bearer "):
            candidate = auth_header[7:].strip()
    if not candidate:
        candidate = (ws.query_params.get("token") or "").strip()

    if not candidate:
        return False
    return hmac.compare_digest(candidate.encode("utf-8"), expected.encode("utf-8"))


def _normalize_bars_from_feeder(raw_bars: list[Any]) -> list[dict[str, Any]]:
    """Convert feeder OHLCV bars (`time_utc_ms`) into sanitized terminal bar dicts (`time` in epoch sec)."""
    from app.core.market_data import sanitize_ohlc_bars

    parsed: list[dict[str, Any]] = []
    for item in raw_bars:
        if not isinstance(item, dict):
            continue
        raw_ts = item.get("time_utc_ms")
        if raw_ts is None:
            raw_ts = item.get("open_time_utc_ms")
        if raw_ts is None:
            raw_ts = item.get("time")
        if raw_ts is None:
            continue
        try:
            ts_int = int(raw_ts)
            ts_sec = ts_int // 1000 if ts_int >= 10_000_000_000 else ts_int
            o = float(item["open"])
            h = float(item["high"])
            lo = float(item["low"])
            c = float(item["close"])
            vol = float(item.get("tick_volume") if item.get("tick_volume") is not None else (item.get("volume") or 0.0))
        except (KeyError, TypeError, ValueError):
            continue
        if ts_sec <= 0 or not all(math.isfinite(x) and x > 0 for x in (o, h, lo, c)):
            continue
        parsed.append(
            {
                "time": ts_sec,
                "open": o,
                "high": h,
                "low": lo,
                "close": c,
                "volume": max(0.0, vol) if math.isfinite(vol) else 0.0,
            }
        )
    return sanitize_ohlc_bars(parsed)


async def _persist_bars_to_db(symbol: str, timeframe: str, bars: list[dict[str, Any]]) -> None:
    """Upsert fetched MT5 feeder bars into PostgreSQL market_bars (no SPOF fallback cache)."""
    if not bars:
        return
    try:
        factory = get_session_factory()
        async with factory() as db:
            bar_times = [int(b["time"]) for b in bars]
            existing_rows = (
                (
                    await db.execute(
                        select(MarketBar).where(
                            MarketBar.symbol == symbol,
                            MarketBar.timeframe == timeframe,
                            MarketBar.bar_time.in_(bar_times),
                        )
                    )
                )
                .scalars()
                .all()
            )
            existing_map = {int(r.bar_time): r for r in existing_rows}
            for b in bars:
                bt = int(b["time"])
                row = existing_map.get(bt)
                if row is not None:
                    row.open = float(b["open"])
                    row.high = float(b["high"])
                    row.low = float(b["low"])
                    row.close = float(b["close"])
                    row.volume = int(float(b.get("volume") or 0))
                else:
                    db.add(
                        MarketBar(
                            symbol=symbol,
                            timeframe=timeframe,
                            bar_time=bt,
                            open=float(b["open"]),
                            high=float(b["high"]),
                            low=float(b["low"]),
                            close=float(b["close"]),
                            volume=int(float(b.get("volume") or 0)),
                        )
                    )
            await db.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("mt5_feed: skipped market_bars persistence for %s/%s: %s", symbol, timeframe, exc)


async def _persist_instrument_v2(entry: dict[str, Any]) -> None:
    """Upsert a provider-scoped instrument into `market_instrument_v2` when MARKET_PROVIDER_STORAGE_V2=true."""
    if not get_settings().market_provider_storage_v2:
        return
    try:
        factory = get_session_factory()
        async with factory() as db:
            iid = str(entry["instrument_id"])
            existing = await db.get(MarketInstrumentV2, iid)
            meta = {
                k: v
                for k, v in entry.items()
                if k not in ("instrument_id", "provider_id", "server_id", "account_type", "broker_symbol")
            }
            if existing is not None:
                existing.canonical_symbol = str(entry.get("canonical_symbol") or existing.canonical_symbol)
                existing.metadata_json = meta
            else:
                db.add(
                    MarketInstrumentV2(
                        instrument_id=iid,
                        provider_id=str(entry.get("provider_id") or PROVIDER_ID),
                        server_id=str(entry.get("server_id") or "default"),
                        account_type=str(entry.get("account_type") or "standard"),
                        broker_symbol=str(entry.get("broker_symbol") or ""),
                        canonical_symbol=str(entry.get("canonical_symbol") or ""),
                        metadata_json=meta,
                    )
                )
            await db.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("mt5_feed: skipped market_instrument_v2 upsert: %s", exc)


async def _persist_bar_v2(msg: dict[str, Any]) -> None:
    """Upsert an authoritative/provisional V2 bar into `market_bar_v2` when MARKET_PROVIDER_STORAGE_V2=true."""
    if not get_settings().market_provider_storage_v2:
        return
    try:
        factory = get_session_factory()
        async with factory() as db:
            iid = str(msg["instrument_id"])
            tf = str(msg["timeframe"]).upper()
            bar_open_ms = int(msg["open_time_utc_ms"])
            # Ensure parent instrument exists (preferring known catalog metadata)
            inst = await db.get(MarketInstrumentV2, iid)
            if inst is None:
                cat_entry = mt5_feed_manager._catalog_by_id.get(iid) or {}
                broker_sym = str(msg.get("broker_symbol") or cat_entry.get("broker_symbol") or iid)
                canon = str(cat_entry.get("canonical_symbol") or canonical_asset_code(broker_sym) or "")
                db.add(
                    MarketInstrumentV2(
                        instrument_id=iid,
                        provider_id=str(msg.get("provider_id") or cat_entry.get("provider_id") or PROVIDER_ID),
                        server_id=str(cat_entry.get("server_id") or "default"),
                        account_type=str(cat_entry.get("account_type") or "standard"),
                        broker_symbol=broker_sym,
                        canonical_symbol=canon,
                        metadata_json={"chart_mode": msg.get("chart_mode")},
                    )
                )
                await db.flush()
            existing = await db.get(MarketBarV2, (iid, tf, bar_open_ms))
            rev = int(msg.get("revision") or 0)
            in_final = bool(msg.get("final", False))
            in_auth = bool(msg.get("authoritative", False))
            if existing is not None:
                # Never downgrade a finalized authoritative bar back to forming/non-authoritative
                if existing.final and existing.authoritative and (not in_final or not in_auth):
                    return
                should_apply = (
                    rev >= int(existing.revision)
                    or (not existing.final and in_final)
                    or (not existing.authoritative and in_auth)
                )
                if should_apply:
                    existing.open = Decimal(str(msg["open"]))
                    existing.high = Decimal(str(msg["high"]))
                    existing.low = Decimal(str(msg["low"]))
                    existing.close = Decimal(str(msg["close"]))
                    existing.tick_volume = int(msg["tick_volume"]) if msg.get("tick_volume") is not None else None
                    existing.real_volume = (
                        Decimal(str(msg["real_volume"])) if msg.get("real_volume") is not None else None
                    )
                    existing.revision = max(int(existing.revision), rev)
                    existing.final = existing.final or in_final
                    existing.authoritative = existing.authoritative or in_auth
            else:
                db.add(
                    MarketBarV2(
                        instrument_id=iid,
                        timeframe=tf,
                        bar_open_ms=bar_open_ms,
                        open=Decimal(str(msg["open"])),
                        high=Decimal(str(msg["high"])),
                        low=Decimal(str(msg["low"])),
                        close=Decimal(str(msg["close"])),
                        tick_volume=int(msg["tick_volume"]) if msg.get("tick_volume") is not None else None,
                        real_volume=(
                            Decimal(str(msg["real_volume"])) if msg.get("real_volume") is not None else None
                        ),
                        revision=rev,
                        final=in_final,
                        authoritative=in_auth,
                    )
                )
            await db.commit()
    except Exception as exc:  # noqa: BLE001
        logger.debug("mt5_feed: skipped market_bar_v2 upsert: %s", exc)


class MT5FeedManager:
    """Manages the active Read-Only MT5 Feeder WebSocket session, V2 fencing/ACK, telemetry, and RPC futures."""

    def __init__(self) -> None:
        self._ws: WebSocket | None = None
        self._lock = asyncio.Lock()
        self._pending_rpc: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._connected_at: int | None = None
        self._last_message_at: int | None = None
        self._latency_ms: int | None = None
        self._active_symbols: set[str] = set()
        self._dom_modes_by_symbol: dict[str, str] = {}
        self._subscribed_dom: set[str] = set()
        self._reconnect_count: int = 0
        self._ever_connected: bool = False

        # WP3 Protocol V2 state: handshake, epoch fencing, idempotent ACK, catalog, telemetry
        self._protocol_version: int = 1
        self._negotiated_capabilities: list[str] = []
        self._active_feed_id: str | None = None
        self._active_stream_epoch: str | None = None
        self._active_epochs: dict[str, str] = {}  # feed_id -> current stream_epoch
        self._fenced_epochs: dict[str, set[str]] = {}  # feed_id -> retired stream_epochs
        self._durable_acked_seq: dict[tuple[str, str, str], int] = {}  # (feed_id, epoch, inst_id) -> resolved seq
        self._durable_delivered_seq: dict[tuple[str, str, str], int] = {}  # (feed_id, epoch, inst_id) -> delivered seq
        self._pending_ooo_intervals: dict[tuple[str, str, str], list[tuple[int, int]]] = {}
        self._resolved_gap_intervals: dict[tuple[str, str, str], list[tuple[int, int]]] = {}
        self._missing_seq_ranges: dict[tuple[str, str, str], list[tuple[int, int]]] = {}
        self._max_ooo_intervals: int = 512
        self._ooo_interval_overflow_count: int = 0
        self._catalog_by_id: dict[str, dict[str, Any]] = {}
        self._catalog_by_canon: dict[str, dict[str, Any]] = {}
        self._catalog_revision: int = 0

        # Heartbeat / IPC telemetry (strictly separated from per-symbol quote freshness)
        self._capture_state: str = "unknown"
        self._ipc_state: str = "unknown"
        self._last_successful_ipc_utc_ms: int | None = None
        self._feeder_queue_depth: int = 0
        self._feeder_queue_oldest_age_ms: int = 0

        # Metrics & latency histograms (bounded deque for p50/p95/p99/p99.9)
        self._fenced_epoch_rejects: int = 0
        self._duplicate_events_count: int = 0
        self._gaps_reported_count: int = 0
        self._ooo_buffered_count: int = 0
        self._ooo_max_seq: dict[tuple[str, str, str], int] = {}
        self._rejected_frames_count: int = 0
        self._ingest_latency_samples_ms: deque[float] = deque(maxlen=10_000)
        self._active_ingest_latency_samples_ms: deque[float] = deque(maxlen=10_000)
        self._active_ingest_latency_window_60s: deque[tuple[float, float]] = deque(maxlen=10_000)
        self._active_ingest_samples_since_connect: int = 0
        self._background_ingest_latency_samples_ms: deque[float] = deque(maxlen=10_000)
        self._history_rpc_latency_samples_ms: deque[float] = deque(maxlen=2_000)
        self._replay_ingest_latency_samples_ms: deque[float] = deque(maxlen=2_000)
        self._backend_dispatch_samples_ms: deque[float] = deque(maxlen=10_000)
        self._client_render_latency_samples_ms: deque[float] = deque(maxlen=4_000)
        self._source_age_samples_ms: deque[float] = deque(maxlen=10_000)
        self._msg_timestamps_mono: deque[float] = deque(maxlen=2000)
        self._live_event_timestamps_mono: deque[float] = deque(maxlen=4000)
        self._replay_event_timestamps_mono: deque[float] = deque(maxlen=4000)
        self._symbol_last_live_ms: dict[str, int] = {}  # canon -> last live received_utc_ms
        self._symbol_last_source_ms: dict[str, int] = {}  # canon -> last live source_time_utc_ms
        self._subscribed_active: dict[str, dict[str, Any]] = {}  # canon_or_id -> {provider_id, symbol, instrument_id}
        self._last_feeder_metrics: dict[str, Any] = {}

    def reset_for_tests(self) -> None:
        self._ws = None
        for fut in list(self._pending_rpc.values()):
            if not fut.done():
                fut.cancel()
        self._pending_rpc.clear()
        self._connected_at = None
        self._last_message_at = None
        self._latency_ms = None
        self._active_symbols.clear()
        self._dom_modes_by_symbol.clear()
        self._subscribed_dom.clear()
        self._subscribed_active.clear()
        self._last_feeder_metrics.clear()
        self._reconnect_count = 0
        self._ever_connected = False
        self._protocol_version = 1
        self._negotiated_capabilities.clear()
        self._active_feed_id = None
        self._active_stream_epoch = None
        self._active_epochs.clear()
        self._fenced_epochs.clear()
        self._durable_acked_seq.clear()
        self._durable_delivered_seq.clear()
        self._pending_ooo_intervals.clear()
        self._resolved_gap_intervals.clear()
        self._missing_seq_ranges.clear()
        self._ooo_interval_overflow_count = 0
        self._catalog_by_id.clear()
        self._catalog_by_canon.clear()
        self._catalog_revision = 0
        self._capture_state = "unknown"
        self._ipc_state = "unknown"
        self._last_successful_ipc_utc_ms = None
        self._feeder_queue_depth = 0
        self._feeder_queue_oldest_age_ms = 0
        self._fenced_epoch_rejects = 0
        self._duplicate_events_count = 0
        self._gaps_reported_count = 0
        self._ooo_buffered_count = 0
        self._ooo_max_seq = {}
        self._rejected_frames_count = 0
        self._ingest_latency_samples_ms.clear()
        self._active_ingest_latency_samples_ms.clear()
        self._active_ingest_latency_window_60s.clear()
        self._active_ingest_samples_since_connect = 0
        self._background_ingest_latency_samples_ms.clear()
        self._history_rpc_latency_samples_ms.clear()
        self._replay_ingest_latency_samples_ms.clear()
        self._backend_dispatch_samples_ms.clear()
        self._client_render_latency_samples_ms.clear()
        self._source_age_samples_ms.clear()
        self._msg_timestamps_mono.clear()
        self._live_event_timestamps_mono.clear()
        self._replay_event_timestamps_mono.clear()
        self._symbol_last_live_ms.clear()
        self._symbol_last_source_ms.clear()

    def record_history_rpc_latency(self, duration_ms: float) -> None:
        if math.isfinite(duration_ms) and 0.0 <= duration_ms <= 600_000.0:
            self._history_rpc_latency_samples_ms.append(float(duration_ms))

    def record_client_render_latency(self, duration_ms: float) -> None:
        if math.isfinite(duration_ms) and 0.0 <= duration_ms <= 60_000.0:
            self._client_render_latency_samples_ms.append(float(duration_ms))

    def is_connected(self, *, local_only: bool = False) -> bool:
        if self._ws is not None:
            return True
        if not local_only:
            from app.core.market_control_plane import market_control_plane

            remote = market_control_plane.get_cached_remote_ingest_status()
            if remote is not None and bool(remote.get("connected")):
                return True
        return False

    def is_fresh(self, stale_sec: int | None = None, *, local_only: bool = False) -> bool:
        if self._ws is None:
            if not local_only:
                from app.core.market_control_plane import market_control_plane

                remote = market_control_plane.get_cached_remote_ingest_status()
                if remote is not None:
                    return bool(remote.get("fresh"))
            return False
        limit_sec = stale_sec if stale_sec is not None else max(3, int(get_settings().mt5_feeder_stale_sec or 15))
        now_ms = int(time.time() * 1000)
        ref_ms = self._last_message_at or self._connected_at
        if ref_ms is None:
            return False
        return (now_ms - ref_ms) <= limit_sec * 1000

    def get_dom_mode(self) -> str:
        modes = set(self._dom_modes_by_symbol.values())
        if "L2" in modes:
            return "L2"
        if "L1" in modes:
            return "L1"
        return "L1" if self.is_connected() else "none"

    @staticmethod
    def _measured_rate(buf: deque[float]) -> float:
        now_mono = time.monotonic()
        cutoff = now_mono - 10.0
        while buf and buf[0] < cutoff:
            buf.popleft()
        if not buf:
            return 0.0
        span = max(1.0, min(10.0, now_mono - buf[0]))
        return round(len(buf) / span, 2)

    def _measured_msg_per_sec(self) -> float:
        return self._measured_rate(self._msg_timestamps_mono)

    def _per_symbol_freshness(self, now_ms: int, stale_ms: int) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        targets = set(self._symbol_last_live_ms.keys())
        for info in self._subscribed_active.values():
            sym = str(info.get("symbol") or "").strip().upper()
            if sym:
                targets.add(sym)
        for sym in sorted(targets):
            last_rx = self._symbol_last_live_ms.get(sym)
            last_src = self._symbol_last_source_ms.get(sym)
            rx_age = (now_ms - last_rx) if last_rx is not None else None
            src_age = (now_ms - last_src) if last_src is not None else None
            if rx_age is None:
                st = "NO_NEW_TICKS"
            elif rx_age > stale_ms:
                st = "STALE"
            elif src_age is not None and src_age > 2000:
                st = "DELAYED"
            else:
                st = "LIVE"
            out[sym] = {
                "status": st,
                "last_live_received_ms": last_rx,
                "last_source_utc_ms": last_src,
                "receive_age_ms": rx_age,
                "source_age_ms": src_age,
            }
        return out

    def _classify_diagnostic_state(self, *, connected: bool, fresh: bool) -> str:
        if not connected:
            return "RECONNECTING" if self._ever_connected else "IPC_DOWN"
        ipc_low = str(self._ipc_state or "").strip().lower()
        if ipc_low in ("ipc_down", "down", "error", "disconnected"):
            return "IPC_DOWN"
        if ipc_low == "recovering":
            return "RECOVERING"
        if not fresh:
            return "STALE"
        # Check active instrument freshness specifically when active subscriptions exist
        if self._subscribed_active:
            now_ms = int(time.time() * 1000)
            stale_ms = max(3, int(get_settings().mt5_feeder_stale_sec or 15)) * 1000
            active_syms = {
                str(info.get("symbol") or "").strip().upper()
                for info in self._subscribed_active.values()
                if info.get("symbol")
            }
            if active_syms:
                fresh_any = False
                delayed_any = False
                seen_any = False
                for sym in active_syms:
                    last_rx = self._symbol_last_live_ms.get(sym)
                    if last_rx is None:
                        continue
                    seen_any = True
                    if (now_ms - last_rx) <= stale_ms:
                        fresh_any = True
                        last_src = self._symbol_last_source_ms.get(sym)
                        if last_src is not None and (now_ms - last_src) > 2000:
                            delayed_any = True
                if seen_any and not fresh_any:
                    return "STALE"
                if delayed_any:
                    return "DELAYED"
        if self._latency_ms is not None and self._latency_ms > 2000:
            return "DELAYED"
        if self._measured_msg_per_sec() <= 0.0:
            return "NO_NEW_TICKS"
        return "LIVE"

    def get_status(self, settings: Settings | None = None, *, local_only: bool = False) -> dict[str, Any]:
        from app.core.market_control_plane import market_control_plane

        cfg = settings or get_settings()
        if not local_only and self._ws is None:
            remote = market_control_plane.get_cached_remote_ingest_status()
            if remote is not None:
                merged = dict(remote)
                merged["via_redis_control_plane"] = True
                merged["ws_hub_metrics"] = ws_hub.get_metrics()
                merged["control_plane"] = market_control_plane.get_metrics()
                return merged

        configured = bool((cfg.mt5_feeder_api_key or "").strip() or cfg.mt5_feeder_enabled)
        connected = self.is_connected(local_only=True)
        fresh = self.is_fresh(cfg.mt5_feeder_stale_sec, local_only=True)
        if connected:
            prov_status = "connected"
            transport_status = "UP"
        elif configured:
            prov_status = "waiting"
            transport_status = SYMBOL_STATUS_TRANSPORT_DOWN
        else:
            prov_status = "unconfigured"
            transport_status = SYMBOL_STATUS_TRANSPORT_DOWN

        ipc_up = connected and self._ipc_state not in ("down", "error", "disconnected", SYMBOL_STATUS_IPC_DOWN)
        ingest_pct = _compute_percentiles(list(self._ingest_latency_samples_ms))
        active_ingest_pct = _compute_percentiles(list(self._active_ingest_latency_samples_ms))
        cutoff_60s = time.monotonic() - 60.0
        while self._active_ingest_latency_window_60s and self._active_ingest_latency_window_60s[0][0] < cutoff_60s:
            self._active_ingest_latency_window_60s.popleft()
        active_ingest_60s_pct = _compute_percentiles([v for _, v in self._active_ingest_latency_window_60s])
        bg_ingest_pct = _compute_percentiles(list(self._background_ingest_latency_samples_ms))
        history_rpc_pct = _compute_percentiles(list(self._history_rpc_latency_samples_ms))
        replay_ingest_pct = _compute_percentiles(list(self._replay_ingest_latency_samples_ms))
        dispatch_pct = _compute_percentiles(list(self._backend_dispatch_samples_ms))
        client_render_pct = _compute_percentiles(list(self._client_render_latency_samples_ms))
        source_age_pct = _compute_percentiles(list(self._source_age_samples_ms))

        now_ms = int(time.time() * 1000)
        stale_ms = max(3, int(cfg.mt5_feeder_stale_sec or 15)) * 1000
        active_fid = self._active_feed_id
        active_ep = self._active_stream_epoch

        ack_wm_by_inst = {
            inst_id: seq
            for (fid, ep, inst_id), seq in self._durable_delivered_seq.items()
            if (active_fid is None or fid == active_fid) and (active_ep is None or ep == active_ep)
        }
        resolved_wm_by_inst = {
            inst_id: seq
            for (fid, ep, inst_id), seq in self._durable_acked_seq.items()
            if (active_fid is None or fid == active_fid) and (active_ep is None or ep == active_ep)
        }
        missing_ranges_out = {
            inst_id: [list(r) for r in ranges]
            for (fid, ep, inst_id), ranges in self._missing_seq_ranges.items()
            if ranges and (active_fid is None or fid == active_fid) and (active_ep is None or ep == active_ep)
        }
        ooo_intervals_total = sum(len(iv) for iv in self._pending_ooo_intervals.values())
        ooo_events_total = sum(
            sum((hi - lo + 1) for lo, hi in iv) for iv in self._pending_ooo_intervals.values()
        )

        feeder_jdiag = (
            self._last_feeder_metrics.get("journal_diagnostics")
            if isinstance(self._last_feeder_metrics, dict)
            else None
        ) or {}
        feeder_proc = (
            self._last_feeder_metrics.get("process")
            if isinstance(self._last_feeder_metrics, dict)
            else None
        ) or {}
        feeder_counters = (
            self._last_feeder_metrics.get("counters")
            if isinstance(self._last_feeder_metrics, dict)
            else None
        ) or {}

        ws_metrics = ws_hub.get_metrics()
        active_tasks_local = 0
        with contextlib.suppress(RuntimeError):
            active_tasks_local = len(asyncio.all_tasks())

        return {
            "provider": PROVIDER_ID,
            "instrument_type": INSTRUMENT_TYPE,
            "configured": configured,
            "connected": connected,
            "fresh": fresh,
            "diagnostic_state": self._classify_diagnostic_state(connected=connected, fresh=fresh),
            "provider_status": prov_status,
            "transport_status": transport_status,
            "ipc_state": self._ipc_state if connected else SYMBOL_STATUS_TRANSPORT_DOWN,
            "ipc_up": ipc_up,
            "capture_state": self._capture_state,
            "protocol_version": self._protocol_version,
            "negotiated_capabilities": list(self._negotiated_capabilities),
            "feed_id": self._active_feed_id,
            "stream_epoch": self._active_stream_epoch,
            "active_symbols_count": len(self._active_symbols),
            "active_symbols": sorted(self._active_symbols),
            "active_priority_count": len(self._subscribed_active),
            "active_priority_symbols": sorted(self._subscribed_active.keys()),
            "catalog_revision": self._catalog_revision,
            "dom_mode": self.get_dom_mode(),
            "latency_ms": self._latency_ms,
            "latency_p50_ms": ingest_pct["p50_ms"],
            "latency_p95_ms": ingest_pct["p95_ms"],
            "latency_p99_ms": ingest_pct["p99_ms"],
            "latency_p99_9_ms": ingest_pct["p99_9_ms"],
            "latency_max_ms": ingest_pct["max_ms"],
            "latency_samples": ingest_pct["samples"],
            "active_ingest_latency": active_ingest_pct,
            "active_ingest_latency_60s": active_ingest_60s_pct,
            "active_ingest_samples_since_connect": self._active_ingest_samples_since_connect,
            "background_ingest_latency": bg_ingest_pct,
            "history_rpc_latency": history_rpc_pct,
            "replay_ingest_latency": replay_ingest_pct,
            "backend_dispatch_latency": dispatch_pct,
            "client_render_latency": client_render_pct,
            "redis_hop_latency": ws_metrics.get("redis_hop_ms") or {},
            "feeder_metrics": dict(self._last_feeder_metrics),
            "source_age_p50_ms": source_age_pct["p50_ms"],
            "source_age_p95_ms": source_age_pct["p95_ms"],
            "source_age_p99_ms": source_age_pct["p99_ms"],
            "msg_per_sec": self._measured_msg_per_sec(),
            "live_events_per_sec": self._measured_rate(self._live_event_timestamps_mono),
            "replay_events_per_sec": self._measured_rate(self._replay_event_timestamps_mono),
            "last_message_at": self._last_message_at,
            "last_successful_ipc_utc_ms": self._last_successful_ipc_utc_ms,
            "queue_depth": self._feeder_queue_depth,
            "queue_oldest_age_ms": self._feeder_queue_oldest_age_ms,
            "journal_pending_events": feeder_jdiag.get("journal_pending_events", self._feeder_queue_depth),
            "oldest_unacked_age_ms": feeder_jdiag.get("oldest_unacked_age_ms", self._feeder_queue_oldest_age_ms),
            "live_queue_depth": feeder_jdiag.get("live_queue_depth", 0),
            "replay_queue_depth": feeder_jdiag.get("replay_queue_depth", 0),
            "replay_backlog": feeder_jdiag.get("replay_backlog", 0),
            "retry_batches_sent": feeder_counters.get("retry_batches_sent", 0),
            "ack_watermark_by_instrument": ack_wm_by_inst,
            "resolved_watermark_by_instrument": resolved_wm_by_inst,
            "latest_seq_by_instrument": feeder_jdiag.get("latest_seq_by_instrument", {}),
            "missing_seq_ranges": missing_ranges_out,
            "ooo_buffer_size": {
                "intervals": ooo_intervals_total,
                "events": ooo_events_total,
                "overflows": self._ooo_interval_overflow_count,
            },
            "symbol_freshness": self._per_symbol_freshness(now_ms, stale_ms),
            "active_asyncio_tasks": {
                "ingest": active_tasks_local,
                "feeder": feeder_proc.get("active_asyncio_tasks"),
            },
            "feeder_process": feeder_proc,
            "fenced_epoch_rejects": self._fenced_epoch_rejects,
            "duplicate_events": self._duplicate_events_count,
            "gaps_reported": self._gaps_reported_count,
            "ooo_buffered_events": self._ooo_buffered_count,
            "rejected_frames": self._rejected_frames_count,
            "connected_at": self._connected_at,
            "reconnect_count": self._reconnect_count,
            "via_redis_control_plane": False,
            "ws_hub_metrics": ws_metrics,
            "control_plane": market_control_plane.get_metrics(),
        }

    def render_prometheus_metrics(self, settings: Settings | None = None) -> str:
        """Export Active Hot Lane, per-lane latency, and IPC tier metrics in Prometheus exposition format."""
        st = self.get_status(settings)
        lines: list[str] = [
            "# HELP huseynovlar_market_feeder_connected 1 if MT5 feeder WebSocket is connected",
            "# TYPE huseynovlar_market_feeder_connected gauge",
            f"huseynovlar_market_feeder_connected {1 if st['connected'] else 0}",
            "# HELP huseynovlar_market_active_priority_count Number of active user-viewed priority instruments",
            "# TYPE huseynovlar_market_active_priority_count gauge",
            f"huseynovlar_market_active_priority_count {int(st['active_priority_count'])}",
            "# HELP huseynovlar_market_msg_per_sec Measured MT5 ingest throughput in messages/sec",
            "# TYPE huseynovlar_market_msg_per_sec gauge",
            f"huseynovlar_market_msg_per_sec {float(st['msg_per_sec'])}",
            "# HELP huseynovlar_market_queue_depth Feeder unacked journal queue depth",
            "# TYPE huseynovlar_market_queue_depth gauge",
            f"huseynovlar_market_queue_depth {int(st['queue_depth'])}",
            "# HELP huseynovlar_market_duplicate_events_total Total duplicate events filtered",
            "# TYPE huseynovlar_market_duplicate_events_total counter",
            f"huseynovlar_market_duplicate_events_total {int(st['duplicate_events'])}",
            "# HELP huseynovlar_market_gaps_reported_total Total sequence gaps reported",
            "# TYPE huseynovlar_market_gaps_reported_total counter",
            f"huseynovlar_market_gaps_reported_total {int(st['gaps_reported'])}",
        ]

        def _emit_quantiles(metric_name: str, summary: dict[str, Any], labels: str = "") -> None:
            prefix = f"{labels}," if labels else ""
            for q_label, key in (("0.5", "p50_ms"), ("0.95", "p95_ms"), ("0.99", "p99_ms"), ("0.999", "p99_9_ms")):
                val = summary.get(key)
                if val is not None:
                    lines.append(f'{metric_name}{{{prefix}quantile="{q_label}"}} {float(val)}')
            if summary.get("max_ms") is not None:
                lines.append(f'{metric_name}_max{{{labels}}} {float(summary["max_ms"])}')

        for lane_name, field_key in (
            ("active", "active_ingest_latency"),
            ("background", "background_ingest_latency"),
            ("history", "history_rpc_latency"),
            ("replay", "replay_ingest_latency"),
        ):
            _emit_quantiles("huseynovlar_market_lane_latency_ms", st[field_key], f'lane="{lane_name}"')

        _emit_quantiles("huseynovlar_market_backend_dispatch_ms", st["backend_dispatch_latency"])
        _emit_quantiles("huseynovlar_market_client_render_ms", st["client_render_latency"])

        fm = st.get("feeder_metrics") or {}
        counters = fm.get("counters") or {}
        if "active_deadline_misses" in counters:
            lines.append(
                f"huseynovlar_market_active_deadline_misses_total {int(counters.get('active_deadline_misses') or 0)}"
            )
        hist = fm.get("histograms") or {}
        for h_key, prom_name in (
            ("active_poll_interval_ms", "huseynovlar_market_active_poll_interval_ms"),
            ("active_capture_to_send_ms", "huseynovlar_market_active_capture_to_send_ms"),
            ("background_capture_to_send_ms", "huseynovlar_market_background_capture_to_send_ms"),
            ("ipc_queue_wait_ms", "huseynovlar_market_ipc_queue_wait_ms"),
            ("ipc_call_ms", "huseynovlar_market_ipc_exec_ms"),
        ):
            if isinstance(hist.get(h_key), dict):
                _emit_quantiles(prom_name, hist[h_key])

        ipc_by_tier = fm.get("ipc_by_tier") or {}
        for tier, tdata in ipc_by_tier.items():
            if isinstance(tdata, dict):
                if isinstance(tdata.get("queue_wait"), dict):
                    _emit_quantiles("huseynovlar_market_ipc_tier_wait_ms", tdata["queue_wait"], f'tier="{tier}"')
                if isinstance(tdata.get("exec"), dict):
                    _emit_quantiles("huseynovlar_market_ipc_tier_exec_ms", tdata["exec"], f'tier="{tier}"')

        wh = st.get("ws_hub_metrics") or {}
        if isinstance(wh, dict):
            synced = int(wh.get("redis_remote_cache_synced") or 0)
            lines.extend(
                [
                    f"huseynovlar_market_redis_connected {1 if wh.get('redis_connected') else 0}",
                    f"huseynovlar_market_redis_publish_sent_total {int(wh.get('redis_publish_sent') or 0)}",
                    f"huseynovlar_market_redis_publish_dropped_total {int(wh.get('redis_publish_dropped') or 0)}",
                    f"huseynovlar_market_redis_publish_errors_total {int(wh.get('redis_publish_errors') or 0)}",
                    f"huseynovlar_market_redis_publish_queue_depth {int(wh.get('redis_publish_queue_depth') or 0)}",
                    f"huseynovlar_market_redis_remote_cache_synced_total {synced}",
                ]
            )
        cp = st.get("control_plane") or {}
        if isinstance(cp, dict):
            dist_active = int(cp.get("distributed_active_count") or 0)
            lines.extend(
                [
                    f"huseynovlar_market_control_plane_connected {1 if cp.get('connected') else 0}",
                    f"huseynovlar_market_control_plane_distributed_active {dist_active}",
                    f"huseynovlar_market_control_plane_distributed_dom {int(cp.get('distributed_dom_count') or 0)}",
                    f"huseynovlar_market_control_plane_rpc_timeouts_total {int(cp.get('rpc_timeouts') or 0)}",
                ]
            )

        return "\n".join(lines) + "\n"

    def bind_control_plane(self) -> None:
        """Register Ingest/Backend callbacks on the Redis Control Plane."""
        from app.core.market_control_plane import market_control_plane

        market_control_plane.configure_callbacks(
            on_distributed_subs=self._on_distributed_subs,
            get_ingest_status=lambda: self.get_status(local_only=True),
            handle_rpc=self._handle_control_plane_rpc,
        )

    async def _on_distributed_subs(
        self,
        distributed_active: dict[str, dict[str, Any]],
        distributed_dom_refcounts: dict[str, int],
    ) -> None:
        """Apply aggregated distributed active & DOM subscriptions from Redis Control Plane to the MT5 Feeder."""
        # Merge local WS active subs + distributed Backend active subs
        merged_active: dict[str, dict[str, Any]] = {}
        for item in ws_hub.active_priority_subscriptions():
            key = item.get("instrument_id") or item.get("symbol") or ""
            if key:
                merged_active[key] = item
        for key, item in distributed_active.items():
            merged_active[key] = dict(item)
        await self.sync_active_subscriptions(list(merged_active.values()))

        # Reconcile DOM subscriptions with distributed refcounts
        desired_dom = ws_hub.active_market_symbols() | {
            sym for sym, cnt in distributed_dom_refcounts.items() if cnt > 0
        }
        to_add = desired_dom - self._subscribed_dom
        to_remove = self._subscribed_dom - desired_dom
        for sym in sorted(to_add):
            await self.subscribe_dom(sym)
        for sym in sorted(to_remove):
            if not ws_hub.has_market_subscriber(sym) and distributed_dom_refcounts.get(sym, 0) <= 0:
                self._subscribed_dom.discard(sym)
                if self._ws is not None:
                    await self._send_json({"type": "unsubscribe_dom", "symbol": sym})

    async def _handle_control_plane_rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        """Execute distributed RPCs forwarded from Backend (:8000) to Ingest (:8001)."""
        if self._ws is None:
            return {"error": "feeder_disconnected"}
        if method == "get_quotes":
            symbols = params.get("symbols") or []
            timeout = float(params.get("timeout") or 3.0)
            quotes = await self.request_quotes(list(symbols), timeout=timeout)
            return {"quotes": quotes}
        if method == "get_bars":
            symbol = str(params.get("symbol") or "")
            timeframe = str(params.get("timeframe") or "M15")
            limit = int(params.get("limit") or 500)
            timeout = float(params.get("timeout") or 5.0)
            before_ts = params.get("before_ts")
            bars = await self.request_bars(
                symbol,
                timeframe=timeframe,
                limit=limit,
                timeout=timeout,
                before_ts=int(before_ts) if isinstance(before_ts, int) else None,
                persist_db=False,
            )
            return {"bars": bars}
        if method == "get_ticks":
            symbol = str(params.get("symbol") or "")
            limit = int(params.get("limit") or 300)
            timeout = float(params.get("timeout") or 5.0)
            ticks = await self.request_ticks(symbol, limit=limit, timeout=timeout)
            return {"ticks": ticks}
        return {"error": f"unknown_rpc_method:{method}"}

    async def register(self, ws: WebSocket) -> None:
        from app.core.market_control_plane import market_control_plane

        async with self._lock:
            if self._ever_connected:
                self._reconnect_count += 1
            self._ever_connected = True
            self._ws = ws
            now_ms = int(time.time() * 1000)
            self._connected_at = now_ms
            self._last_message_at = now_ms
            self._active_ingest_samples_since_connect = 0
            market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="connected")

        # Re-subscribe all currently active /ws/market and DOM symbols (local + distributed) after reconnect
        dist_dom = {
            sym for sym, cnt in market_control_plane.get_distributed_dom_refcounts().items() if cnt > 0
        }
        targets = set(self._subscribed_dom) | ws_hub.active_market_symbols() | dist_dom
        self._subscribed_dom.update(targets)
        for sym in list(targets):
            await self._send_json({"type": "subscribe_dom", "symbol": sym})

        # Sync all explicit ACTIVE priority subscriptions (local + distributed) immediately on reconnect
        active_list = ws_hub.active_priority_subscriptions()
        for item in active_list:
            key = item.get("instrument_id") or item.get("symbol") or ""
            if key:
                self._subscribed_active[key] = item
        for key, item in market_control_plane.get_distributed_active().items():
            self._subscribed_active[key] = dict(item)
        if self._subscribed_active:
            await self._send_json(
                {
                    "type": "active_subscriptions_sync",
                    "subscriptions": list(self._subscribed_active.values()),
                }
            )
        if market_control_plane.is_connected and market_control_plane.role == "ingest":
            asyncio.create_task(market_control_plane.publish_ingest_status_now())

    async def unregister(self, ws: WebSocket) -> None:
        from app.core.market_control_plane import market_control_plane

        disconnected_active = False
        async with self._lock:
            if self._ws is ws:
                self._ws = None
                self._ipc_state = "disconnected"
                disconnected_active = True
                market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="waiting", inc_reconnect=True)
                for req_id, fut in list(self._pending_rpc.items()):
                    if not fut.done():
                        fut.set_result({"error": "feeder_disconnected"})
                    self._pending_rpc.pop(req_id, None)
        if disconnected_active and market_control_plane.is_connected and market_control_plane.role == "ingest":
            asyncio.create_task(market_control_plane.publish_ingest_status_now())

    async def _send_json(self, payload: dict[str, Any]) -> bool:
        ws = self._ws
        if ws is None:
            return False
        try:
            await ws.send_json(payload)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.debug("mt5_feed: send failed: %s", exc)
            return False

    async def subscribe_dom(self, symbol: str) -> None:
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return
        already = canon in self._subscribed_dom
        self._subscribed_dom.add(canon)
        if not already and self._ws is not None:
            await self._send_json({"type": "subscribe_dom", "symbol": canon})

    async def unsubscribe_dom(self, symbol: str) -> None:
        from app.core.market_control_plane import market_control_plane

        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return
        if ws_hub.has_market_subscriber(canon) or market_control_plane.get_dom_refcount(canon) > 0:
            return
        if canon not in self._subscribed_dom:
            return
        self._subscribed_dom.discard(canon)
        if self._ws is not None:
            await self._send_json({"type": "unsubscribe_dom", "symbol": canon})

    def is_mt5_symbol(self, symbol: str, instrument_id: str = "") -> bool:
        """Return True if symbol/instrument_id belongs to MT5 Exness catalog (or cold-start non-USDT fallback)."""
        iid = (instrument_id or "").strip()
        if iid.lower().startswith(f"{PROVIDER_ID}:"):
            return True
        if iid and iid in self._catalog_by_id:
            return True
        canon = canonical_asset_code(symbol) or (symbol or "").strip().upper()
        if canon and (canon in self._catalog_by_canon or canon in self._active_symbols):
            return True
        # Cold-start before catalog_snapshot arrives: allow non-stablecoin-quoted symbols (e.g. XAUUSD, EURUSD, USTEC)
        if not self._catalog_by_id and not self._active_symbols and canon:
            return not canon.endswith(("USDT", "USDC", "BUSD", "FDUSD"))
        return False

    def _resolve_mt5_instrument_id(self, canon: str, instrument_id: str) -> str:
        iid = (instrument_id or "").strip()
        if iid and iid in self._catalog_by_id:
            return iid
        if canon and canon in self._catalog_by_canon:
            cat_iid = str(self._catalog_by_canon[canon].get("instrument_id") or "").strip()
            if cat_iid:
                return cat_iid
        return iid or canon

    async def subscribe_active(
        self,
        symbol: str,
        *,
        provider_id: str = PROVIDER_ID,
        instrument_id: str = "",
        ttl_sec: float | None = None,
    ) -> None:
        prov = (provider_id or PROVIDER_ID).strip().lower()
        if prov and prov not in (PROVIDER_ID, "mt5", "mt5_exness", "exness", "auto", ""):
            return
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if prov in ("", "auto") and not self.is_mt5_symbol(canon, instrument_id):
            return
        key = self._resolve_mt5_instrument_id(canon, instrument_id)
        if not key:
            return
        entry: dict[str, Any] = {
            "provider_id": PROVIDER_ID,
            "symbol": canon or key,
            "instrument_id": key,
        }
        if ttl_sec is not None:
            entry["ttl_sec"] = float(ttl_sec)
        self._subscribed_active[key] = entry
        if self._ws is not None:
            await self._send_json({"type": "subscribe_active", **entry})

    async def unsubscribe_active(self, symbol: str, *, instrument_id: str = "") -> None:
        from app.core.market_control_plane import market_control_plane

        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        key = self._resolve_mt5_instrument_id(canon, instrument_id)
        if not key:
            return
        if (
            ws_hub.has_active_subscriber(key)
            or (canon and ws_hub.has_active_subscriber(canon))
            or market_control_plane.get_active_refcount(key) > 0
            or (canon and market_control_plane.get_active_refcount(canon) > 0)
        ):
            return
        removed = self._subscribed_active.pop(key, None)
        if canon and canon != key:
            removed = self._subscribed_active.pop(canon, None) or removed
        if removed is not None and self._ws is not None:
            await self._send_json({"type": "unsubscribe_active", "symbol": canon or key, "instrument_id": key})

    async def sync_active_subscriptions(self, subscriptions: list[dict[str, Any]]) -> None:
        new_map: dict[str, dict[str, Any]] = {}
        for item in subscriptions:
            prov = str(item.get("provider_id") or PROVIDER_ID).strip().lower()
            if prov and prov not in (PROVIDER_ID, "mt5", "mt5_exness", "exness", "auto", ""):
                continue
            raw_sym = str(item.get("symbol") or "").strip().upper()
            canon = canonical_asset_code(raw_sym) or raw_sym
            raw_iid = str(item.get("instrument_id") or canon).strip()
            if prov in ("", "auto") and not self.is_mt5_symbol(canon, raw_iid):
                continue
            iid = self._resolve_mt5_instrument_id(canon, raw_iid)
            if iid:
                new_map[iid] = {"provider_id": PROVIDER_ID, "symbol": canon or iid, "instrument_id": iid}
        self._subscribed_active = new_map
        if self._ws is not None:
            await self._send_json({"type": "active_subscriptions_sync", "subscriptions": list(new_map.values())})

    def _activate_epoch_lease(self, feed_id: str, stream_epoch: str) -> None:
        """Advance the active fencing epoch for `feed_id` and fence all prior epochs."""
        prev = self._active_epochs.get(feed_id)
        if prev is not None and prev != stream_epoch:
            fenced = self._fenced_epochs.setdefault(feed_id, set())
            fenced.add(prev)
            if len(fenced) > 256:
                fenced.pop()
        self._active_epochs[feed_id] = stream_epoch
        self._active_feed_id = feed_id
        self._active_stream_epoch = stream_epoch

    def _check_epoch_fence(self, feed_id: str, stream_epoch: str) -> bool:
        """Return True if `(feed_id, stream_epoch)` holds the active lease; False if fenced/stale."""
        if not feed_id or not stream_epoch:
            self._fenced_epoch_rejects += 1
            return False
        fenced = self._fenced_epochs.get(feed_id)
        if fenced and stream_epoch in fenced:
            self._fenced_epoch_rejects += 1
            return False
        active = self._active_epochs.get(feed_id)
        if active is None:
            self._activate_epoch_lease(feed_id, stream_epoch)
            return True
        if active != stream_epoch:
            self._fenced_epoch_rejects += 1
            return False
        return True

    @staticmethod
    def _interval_contains(intervals: list[tuple[int, int]], seq: int) -> bool:
        for lo, hi in intervals:
            if seq < lo:
                return False
            if lo <= seq <= hi:
                return True
        return False

    @staticmethod
    def _interval_insert(
        intervals: list[tuple[int, int]],
        from_seq: int,
        to_seq: int,
        *,
        max_intervals: int,
    ) -> bool:
        """Insert `[from_seq, to_seq]` into sorted disjoint intervals, merging adjacent/overlapping ranges.

        Returns False ONLY if `max_intervals` would be exceeded by a new disjoint interval.
        """
        if to_seq < from_seq:
            return True
        new_lo, new_hi = from_seq, to_seq
        out: list[tuple[int, int]] = []
        inserted = False
        for lo, hi in intervals:
            if hi < new_lo - 1:
                out.append((lo, hi))
            elif lo > new_hi + 1:
                if not inserted:
                    out.append((new_lo, new_hi))
                    inserted = True
                out.append((lo, hi))
            else:
                new_lo = min(new_lo, lo)
                new_hi = max(new_hi, hi)
        if not inserted:
            out.append((new_lo, new_hi))
        if len(out) > max_intervals:
            return False
        intervals[:] = out
        return True

    def _collapse_resolved_frontier(self, key: tuple[str, str, str]) -> tuple[int, int]:
        """Advance resolved watermark across contiguous OOO delivered intervals and declared gap intervals.

        Delivered watermark ONLY advances for actually received OOO intervals, NEVER for missing gaps!
        """
        if not hasattr(self, "_durable_delivered_seq"):
            self._durable_delivered_seq = {}
        if not hasattr(self, "_pending_ooo_intervals"):
            self._pending_ooo_intervals = {}
        if not hasattr(self, "_resolved_gap_intervals"):
            self._resolved_gap_intervals = {}

        resolved = self._durable_acked_seq.get(key, 0)
        delivered = self._durable_delivered_seq.get(key, 0)
        ooo = self._pending_ooo_intervals.get(key)
        gaps = self._resolved_gap_intervals.get(key)

        progressed = True
        while progressed:
            progressed = False
            if ooo:
                while ooo and ooo[0][0] <= resolved + 1:
                    lo, hi = ooo.pop(0)
                    if hi > resolved:
                        resolved = hi
                        progressed = True
                    if hi > delivered:
                        delivered = hi
            if gaps:
                while gaps and gaps[0][0] <= resolved + 1:
                    lo, hi = gaps.pop(0)
                    if hi > resolved:
                        resolved = hi
                        progressed = True
                    # NOTE: gaps NEVER advance `delivered`!

        self._durable_acked_seq[key] = resolved
        if delivered > 0 or key in self._durable_delivered_seq:
            self._durable_delivered_seq[key] = delivered
        if ooo is not None and not ooo:
            self._pending_ooo_intervals.pop(key, None)
            self._ooo_max_seq.pop(key, None)
        if gaps is not None and not gaps:
            self._resolved_gap_intervals.pop(key, None)
        return delivered, resolved

    def _advance_durable_ack(self, feed_id: str, stream_epoch: str, instrument_id: str, seq: int) -> tuple[bool, int]:
        """Track idempotent sequence ingestion and contiguous resolved/delivered watermarks.

        Uses compact disjoint intervals so >4096 contiguous OOO events take O(1) memory with zero
        silent drops and zero duplicate Redis publishes.
        Returns `(accepted_as_new, highest_contiguous_resolved_seq)`.
        """
        if not hasattr(self, "_durable_delivered_seq"):
            self._durable_delivered_seq = {}
        if not hasattr(self, "_pending_ooo_intervals"):
            self._pending_ooo_intervals = {}
        if not hasattr(self, "_resolved_gap_intervals"):
            self._resolved_gap_intervals = {}
        if not hasattr(self, "_max_ooo_intervals"):
            self._max_ooo_intervals = 512
        if not hasattr(self, "_ooo_interval_overflow_count"):
            self._ooo_interval_overflow_count = 0

        key = (feed_id, stream_epoch, instrument_id)
        highest = self._durable_acked_seq.get(key)
        if highest is not None and seq <= highest:
            self._duplicate_events_count += 1
            return False, highest

        ooo = self._pending_ooo_intervals.setdefault(key, [])
        if self._interval_contains(ooo, seq):
            self._duplicate_events_count += 1
            return False, highest if highest is not None else 0

        if highest is None:
            # First sequence observed for this (feed_id, epoch, instrument_id)
            self._durable_acked_seq[key] = seq
            self._durable_delivered_seq[key] = seq
            return True, seq

        if seq == highest + 1:
            self._durable_acked_seq[key] = seq
            prev_deliv = self._durable_delivered_seq.get(key, 0)
            if seq > prev_deliv:
                self._durable_delivered_seq[key] = seq
            _, resolved = self._collapse_resolved_frontier(key)
            return True, resolved

        # Out-of-order future seq (gap between highest and seq): merge into compact interval list.
        # Count a gap only when a NEW hole opens (first future seq, or a jump beyond the buffered run).
        self._ooo_buffered_count += 1
        ooo_max = self._ooo_max_seq.get(key)
        if not ooo or ooo_max is None or seq > ooo_max + 1:
            self._gaps_reported_count += 1
        if ooo_max is None or seq > ooo_max:
            self._ooo_max_seq[key] = seq
        ok = self._interval_insert(ooo, seq, seq, max_intervals=self._max_ooo_intervals)
        if not ok:
            self._ooo_interval_overflow_count += 1
            logger.warning(
                "mt5_feed: OOO interval cap (%d) reached for %s (seq=%d, highest=%d)",
                self._max_ooo_intervals,
                instrument_id,
                seq,
                highest,
            )
        return True, highest

    def _resolve_unrecoverable_gap(
        self,
        feed_id: str,
        stream_epoch: str,
        instrument_id: str,
        from_seq: int,
        to_seq: int,
    ) -> tuple[int, int]:
        """Idempotently register an explicitly declared unrecoverable gap `[from_seq, to_seq]`.

        NEVER marks missing sequences as delivered (`_durable_delivered_seq` is NOT advanced for the gap),
        while allowing the resolved sequence frontier (`_durable_acked_seq`) to step past the gap and
        collapse any buffered OOO delivered sequences above `to_seq`.
        Returns `(highest_delivered_seq, highest_resolved_seq)`.
        """
        key = (feed_id, stream_epoch, instrument_id)
        if to_seq < from_seq:
            return self._durable_delivered_seq.get(key, 0), self._durable_acked_seq.get(key, 0)

        missing = self._missing_seq_ranges.setdefault(key, [])
        self._interval_insert(missing, from_seq, to_seq, max_intervals=64)

        gaps = self._resolved_gap_intervals.setdefault(key, [])
        self._interval_insert(gaps, from_seq, to_seq, max_intervals=self._max_ooo_intervals)

        if key not in self._durable_acked_seq:
            self._durable_acked_seq[key] = 0
            self._durable_delivered_seq.setdefault(key, 0)
        return self._collapse_resolved_frontier(key)

    def get_durable_ack_seq(self, feed_id: str, stream_epoch: str, instrument_id: str) -> int | None:
        return self._durable_acked_seq.get((feed_id, stream_epoch, instrument_id))

    def get_durable_delivered_seq(self, feed_id: str, stream_epoch: str, instrument_id: str) -> int | None:
        return self._durable_delivered_seq.get((feed_id, stream_epoch, instrument_id))

    async def handle_message(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        now_ms = int(time.time() * 1000)
        self._last_message_at = now_ms
        self._msg_timestamps_mono.append(time.monotonic())
        msg_type = str(msg.get("type") or "").strip().lower()

        if msg_type == "hello":
            return await self._handle_hello(msg, now_ms)

        if msg_type == "ping":
            await self._send_json({"type": "pong", "ts_ms": now_ms})
            return None

        # --- Protocol V2 messages ---
        if msg_type == "tick_batch":
            return await self._handle_v2_tick_batch(msg, now_ms)

        if msg_type == "catalog_snapshot":
            return await self._handle_v2_catalog_snapshot(msg)

        if msg_type == "dom_snapshot":
            return await self._handle_v2_dom_snapshot(msg, now_ms)

        if msg_type == "bar_update":
            return await self._handle_v2_bar_update(msg)

        if msg_type == "heartbeat":
            return self._handle_v2_heartbeat(msg)

        if msg_type == "gap":
            return await self._handle_v2_gap(msg)

        if msg_type == "rpc_response":
            req_id = str(msg.get("req_id") or "")
            fut = self._pending_rpc.pop(req_id, None)
            if fut is not None and not fut.done():
                fut.set_result(msg)
            return None

        # --- Legacy Protocol V1 compatibility messages ---
        if msg_type == "tick":
            await self._handle_v1_tick(msg, now_ms)
            return None

        if msg_type == "dom":
            await self._handle_v1_dom(msg, now_ms)
            return None

        if msg_type in ("bars_response", "ticks_response", "quotes_response"):
            req_id = str(msg.get("req_id") or "")
            fut = self._pending_rpc.pop(req_id, None)
            if fut is not None and not fut.done():
                fut.set_result(msg)
            return None
        return None

    async def _handle_hello(self, msg: dict[str, Any], now_ms: int) -> dict[str, Any]:
        schema_ver = msg.get("schema_version")
        if schema_ver == 2:
            feed_id = str(msg.get("feed_id") or "").strip()
            stream_epoch = str(msg.get("stream_epoch") or "").strip()
            caps_raw = msg.get("capabilities")
            if not feed_id or not stream_epoch or not isinstance(caps_raw, list):
                self._rejected_frames_count += 1
                err = {"type": "error", "error_code": "INVALID_REQUEST", "detail": "invalid_v2_hello"}
                await self._send_json(err)
                return err

            self._activate_epoch_lease(feed_id, stream_epoch)
            self._protocol_version = 2
            self._negotiated_capabilities = [
                c for c in caps_raw if isinstance(c, str) and c in SUPPORTED_V2_CAPABILITIES
            ]
            with contextlib.suppress(TypeError, ValueError):
                self._catalog_revision = max(0, int(msg.get("catalog_revision") or 0))

            # Collect durable resume cursors for this (feed_id, stream_epoch)
            resume_cursors = [
                {"instrument_id": inst_id, "after_seq": seq}
                for (fid, ep, inst_id), seq in self._durable_acked_seq.items()
                if fid == feed_id and ep == stream_epoch
            ]
            market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="connected", got_message=True)
            ack = {
                "type": "hello_ack",
                "schema_version": 2,
                "negotiated_version": 2,
                "feed_id": feed_id,
                "stream_epoch": stream_epoch,
                "capabilities": self._negotiated_capabilities,
                "resume_cursors": resume_cursors,
                "durable_acked_seq": {c["instrument_id"]: c["after_seq"] for c in resume_cursors},
                "server_time_utc_ms": now_ms,
            }
            await self._send_json(ack)
            return ack

        # Explicit fallback to V1 compatibility mode (never claim V2 quality)
        self._protocol_version = 1
        self._negotiated_capabilities = []
        raw_syms = msg.get("symbols") or []
        if isinstance(raw_syms, list):
            self._active_symbols = {
                canonical_asset_code(str(s)) or str(s).strip().upper() for s in raw_syms if str(s).strip()
            }
        market_ws_hub._update_provider_telemetry(PROVIDER_ID, status="connected", got_message=True)
        return {"type": "hello_ack", "negotiated_version": 1, "mode": "v1_compat"}

    async def _handle_v2_tick_batch(self, msg: dict[str, Any], now_ms: int) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            err = {
                "type": "error",
                "error_code": "FENCED_EPOCH",
                "feed_id": feed_id,
                "stream_epoch": stream_epoch,
            }
            await self._send_json(err)
            return err

        instrument_id = str(msg.get("instrument_id") or "").strip()
        provider_id = str(msg.get("provider_id") or PROVIDER_ID).strip() or PROVIDER_ID
        broker_symbol = str(msg.get("broker_symbol") or "").strip()
        events = msg.get("events")
        if not instrument_id or not isinstance(events, list) or not events:
            self._rejected_frames_count += 1
            return None
        if len(events) > MAX_BATCH_EVENTS:
            self._rejected_frames_count += 1
            err = {"type": "error", "error_code": "OVERLOADED", "detail": f"batch exceeds {MAX_BATCH_EVENTS}"}
            await self._send_json(err)
            return err

        cat_entry = self._catalog_by_id.get(instrument_id)
        canon = (
            str(cat_entry.get("canonical_symbol") or "")
            if cat_entry
            else (canonical_asset_code(broker_symbol) or broker_symbol.upper())
        )
        if not canon:
            canon = instrument_id.split(":")[-1].upper()
        self._active_symbols.add(canon)

        cfg = get_settings()
        is_replay_batch = bool(msg.get("is_replay", False))
        highest_acked = self._durable_acked_seq.get((feed_id, stream_epoch, instrument_id), 0)

        for ev in events:
            if not isinstance(ev, dict):
                continue
            try:
                seq = int(ev["seq"])
            except (KeyError, TypeError, ValueError):
                continue
            accepted, highest_acked = self._advance_durable_ack(feed_id, stream_epoch, instrument_id, seq)
            if not accepted:
                # Duplicate seq: idempotent no-op (still ACK highest contiguous seq below)
                continue

            bid_raw = ev.get("bid")
            ask_raw = ev.get("ask")
            try:
                bid = float(bid_raw) if bid_raw is not None else 0.0
                ask = float(ask_raw) if ask_raw is not None else 0.0
            except (TypeError, ValueError):
                continue
            if not (math.isfinite(bid) and math.isfinite(ask) and bid > 0 and ask >= bid):
                continue

            raw_ts_ms = ev.get("source_time_ms_raw")
            src_utc_ms = ev.get("source_time_utc_ms")
            cap_ms = ev.get("capture_time_utc_ms")
            ts_for_record: int | None = None
            if raw_ts_ms is not None:
                with contextlib.suppress(TypeError, ValueError):
                    ts_for_record = int(raw_ts_ms)
            src_utc_int: int | None = None
            if src_utc_ms is not None:
                with contextlib.suppress(TypeError, ValueError):
                    src_utc_int = int(src_utc_ms)

            if cap_ms is not None:
                with contextlib.suppress(TypeError, ValueError):
                    # Preserve signed latency honestly (NEVER clamp negative clock skew to 0!)
                    ingest_delta = float(now_ms - int(cap_ms))
                    if -60_000.0 <= ingest_delta <= 600_000.0:
                        if is_replay_batch:
                            self._replay_ingest_latency_samples_ms.append(ingest_delta)
                        else:
                            self._ingest_latency_samples_ms.append(ingest_delta)
                            is_active_inst = (
                                instrument_id in self._subscribed_active
                                or canon in self._subscribed_active
                                or canon in self._subscribed_dom
                            )
                            if is_active_inst:
                                self._active_ingest_latency_samples_ms.append(ingest_delta)
                                now_m = time.monotonic()
                                self._active_ingest_latency_window_60s.append((now_m, ingest_delta))
                                cutoff_60s = now_m - 60.0
                                while (
                                    self._active_ingest_latency_window_60s
                                    and self._active_ingest_latency_window_60s[0][0] < cutoff_60s
                                ):
                                    self._active_ingest_latency_window_60s.popleft()
                                self._active_ingest_samples_since_connect += 1
                            else:
                                self._background_ingest_latency_samples_ms.append(ingest_delta)

            if src_utc_int is not None and _MIN_VALID_EPOCH_MS <= src_utc_int <= (now_ms + _MAX_FUTURE_SKEW_MS):
                age_ms = now_ms - src_utc_int
                if not is_replay_batch:
                    self._latency_ms = age_ms if -60_000 <= age_ms <= 600_000 else None
                    if -60_000 <= age_ms <= 600_000:
                        self._source_age_samples_ms.append(float(age_ms))
                    self._symbol_last_source_ms[canon] = src_utc_int

            if is_replay_batch:
                self._replay_event_timestamps_mono.append(time.monotonic())
            else:
                self._live_event_timestamps_mono.append(time.monotonic())
                self._symbol_last_live_ms[canon] = now_ms

            flags_int: int | None = None
            if ev.get("flags") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    flags_int = int(ev["flags"])

            vol_int: int | None = None
            if ev.get("volume_integer") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    vol_int = int(ev["volume_integer"])
            vol_real: float | None = None
            if ev.get("volume_real") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    vr = float(ev["volume_real"])
                    if math.isfinite(vr) and vr >= 0:
                        vol_real = vr

            last_val: float | None = None
            if ev.get("last") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    lv = float(ev["last"])
                    if math.isfinite(lv):
                        last_val = lv
            last_raw_val: float | None = None
            if ev.get("last_raw") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    lrv = float(ev["last_raw"])
                    if math.isfinite(lrv):
                        last_raw_val = lrv

            qflags = [str(f) for f in (ev.get("quality_flags") or []) if isinstance(f, str)]
            t_dispatch_start = time.monotonic()
            entry = market_ws_hub.record_tick(
                canon,
                bid,
                ask,
                bid_size=None,
                ask_size=None,
                source=provider_id,
                min_interval=0.0,
                ts_ms=ts_for_record,
                instrument_type=INSTRUMENT_TYPE,
                instrument_id=instrument_id,
                stream_epoch=stream_epoch,
                seq=seq,
                is_replay=is_replay_batch,
                trade_side=ev.get("trade_side"),
                flags=flags_int,
                last=last_val,
                last_raw=last_raw_val,
                volume_integer=vol_int,
                volume_real=vol_real,
                quality_flags=qflags,
                size_available=False,
                source_time_utc_ms=src_utc_int,
                received_time_utc_ms=now_ms,
            )
            if entry is not None:
                entry["broker_symbol"] = broker_symbol
                if is_replay_batch:
                    # Replay goes strictly to the historical channel and replay_store;
                    # NEVER floods the LIVE tick stream or overwrites live Bid/Ask/freshness.
                    await ws_hub.publish_market_event("tick_replay", entry, symbol=canon)
                else:
                    await ws_hub.publish_market_event("tick", entry, symbol=canon)
                    self._backend_dispatch_samples_ms.append(
                        max(0.0, (time.monotonic() - t_dispatch_start) * 1000.0)
                    )
                if cfg.market_replay_enabled:
                    await ws_hub.replay_store.append_event(
                        provider_id=provider_id,
                        instrument_id=instrument_id,
                        feed_id=feed_id,
                        stream_epoch=stream_epoch,
                        seq=seq,
                        event_type="tick",
                        payload=entry,
                    )

        key = (feed_id, stream_epoch, instrument_id)
        highest_delivered = self._durable_delivered_seq.get(key, 0)
        highest_resolved = self._durable_acked_seq.get(key, highest_acked)
        ack = {
            "type": "ack",
            "schema_version": 2,
            "feed_id": feed_id,
            "stream_epoch": stream_epoch,
            "instrument_id": instrument_id,
            "highest_contiguous_durable_seq": highest_resolved,
            "highest_delivered_seq": highest_delivered,
            "highest_resolved_seq": highest_resolved,
        }
        await self._send_json(ack)
        return ack

    async def _handle_v2_catalog_snapshot(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            return {"type": "error", "error_code": "FENCED_EPOCH"}
        entries = msg.get("entries")
        if not isinstance(entries, list):
            return None
        with contextlib.suppress(TypeError, ValueError):
            self._catalog_revision = max(0, int(msg.get("catalog_revision") or 0))
        new_by_id: dict[str, dict[str, Any]] = {}
        new_by_canon: dict[str, dict[str, Any]] = {}
        for item in entries:
            if not isinstance(item, dict) or not item.get("instrument_id"):
                continue
            iid = str(item["instrument_id"])
            canon = str(item.get("canonical_symbol") or "").strip().upper()
            new_by_id[iid] = item
            if canon:
                new_by_canon.setdefault(canon, item)
                self._active_symbols.add(canon)
            await _persist_instrument_v2(item)
        if new_by_id:
            self._catalog_by_id = new_by_id
            self._catalog_by_canon = new_by_canon
        return {"type": "catalog_ack", "catalog_revision": self._catalog_revision, "count": len(entries)}

    async def _handle_v2_dom_snapshot(self, msg: dict[str, Any], now_ms: int) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            return {"type": "error", "error_code": "FENCED_EPOCH"}
        instrument_id = str(msg.get("instrument_id") or "").strip()
        provider_id = str(msg.get("provider_id") or PROVIDER_ID).strip() or PROVIDER_ID
        broker_symbol = str(msg.get("broker_symbol") or "").strip()
        cat_entry = self._catalog_by_id.get(instrument_id)
        canon = (
            str(cat_entry.get("canonical_symbol") or "")
            if cat_entry
            else (canonical_asset_code(broker_symbol) or broker_symbol.upper())
        )
        if not canon:
            return None
        depth_mode = str(msg.get("depth_mode") or "L1").upper()
        if depth_mode not in ("L1", "L2"):
            depth_mode = "L1"
        raw_bids = msg.get("bids") or []
        raw_asks = msg.get("asks") or []
        bids_v2: list[dict[str, Any]] = []
        asks_v2: list[dict[str, Any]] = []
        bids_legacy: list[list[float | None]] = []
        asks_legacy: list[list[float | None]] = []
        for lvl in raw_bids:
            if isinstance(lvl, dict):
                p = lvl.get("price")
                sz = lvl.get("size")
                if isinstance(p, int | float) and math.isfinite(float(p)) and float(p) > 0:
                    clean_sz = (
                        float(sz)
                        if (isinstance(sz, int | float) and math.isfinite(float(sz)) and float(sz) >= 0)
                        else None
                    )
                    btype = str(lvl.get("book_type") or "unknown")
                    bids_v2.append({"price": float(p), "size": clean_sz, "book_type": btype})
                    bids_legacy.append([float(p), clean_sz])
        for lvl in raw_asks:
            if isinstance(lvl, dict):
                p = lvl.get("price")
                sz = lvl.get("size")
                if isinstance(p, int | float) and math.isfinite(float(p)) and float(p) > 0:
                    clean_sz = (
                        float(sz)
                        if (isinstance(sz, int | float) and math.isfinite(float(sz)) and float(sz) >= 0)
                        else None
                    )
                    btype = str(lvl.get("book_type") or "unknown")
                    asks_v2.append({"price": float(p), "size": clean_sz, "book_type": btype})
                    asks_legacy.append([float(p), clean_sz])
        if not bids_v2 and not asks_v2:
            return None

        best_bid = bids_v2[0]["price"] if bids_v2 else None
        best_ask = asks_v2[0]["price"] if asks_v2 else None
        spread = (
            (best_ask - best_bid)
            if (best_bid is not None and best_ask is not None and best_ask >= best_bid)
            else None
        )
        src_ts = msg.get("source_time_utc_ms") or msg.get("source_time_ms_raw")
        cap_ts = msg.get("capture_time_utc_ms") or now_ms
        self._dom_modes_by_symbol[canon] = depth_mode
        self._active_symbols.add(canon)

        ob_payload = {
            "symbol": canon,
            "instrument_id": instrument_id,
            "broker_symbol": broker_symbol,
            "seq": msg.get("seq"),
            "bids": bids_legacy,
            "asks": asks_legacy,
            "bids_v2": bids_v2,
            "asks_v2": asks_v2,
            "best_bid": best_bid,
            "best_ask": best_ask,
            "spread": spread,
            "depth_mode": depth_mode,
            "complete_snapshot": bool(msg.get("complete_snapshot", True)),
            "quality_flags": list(msg.get("quality_flags") or []),
            "source": provider_id,
            "provider": provider_id,
            "instrument_type": INSTRUMENT_TYPE,
            "source_time_ms_raw": msg.get("source_time_ms_raw"),
            "capture_time_utc_ms": cap_ts,
            "received_time_utc_ms": now_ms,
            "ts_ms": int(src_ts) if src_ts is not None else int(cap_ts),
        }
        market_ws_hub.set_orderbook(canon, ob_payload, provider=provider_id, instrument_id=instrument_id)
        market_ws_hub._update_provider_telemetry(provider_id, got_message=True, latency_ms=self._latency_ms)
        await ws_hub.publish_market_event("orderbook", ob_payload, symbol=canon)
        return ob_payload

    async def _handle_v2_bar_update(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            return {"type": "error", "error_code": "FENCED_EPOCH"}
        instrument_id = str(msg.get("instrument_id") or "").strip()
        broker_symbol = str(msg.get("broker_symbol") or "").strip()
        cat_entry = self._catalog_by_id.get(instrument_id)
        canon = (
            str(cat_entry.get("canonical_symbol") or "")
            if cat_entry
            else (canonical_asset_code(broker_symbol) or broker_symbol.upper())
        )
        if not canon:
            return None
        await _persist_bar_v2(msg)
        bar_payload = {
            **msg,
            "symbol": canon,
            "source": str(msg.get("provider_id") or PROVIDER_ID),
            "provider": str(msg.get("provider_id") or PROVIDER_ID),
        }
        await ws_hub.publish_market_event("bar_update", bar_payload, symbol=canon)
        return bar_payload

    def _handle_v2_heartbeat(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            return {"type": "error", "error_code": "FENCED_EPOCH"}
        self._capture_state = str(msg.get("capture_state") or "unknown")
        self._ipc_state = str(msg.get("ipc_state") or "unknown")
        if msg.get("last_successful_ipc_utc_ms") is not None:
            with contextlib.suppress(TypeError, ValueError):
                self._last_successful_ipc_utc_ms = int(msg["last_successful_ipc_utc_ms"])
        with contextlib.suppress(TypeError, ValueError):
            self._feeder_queue_depth = max(0, int(msg.get("queue_depth") or 0))
        with contextlib.suppress(TypeError, ValueError):
            self._feeder_queue_oldest_age_ms = max(0, int(msg.get("queue_oldest_age_ms") or 0))
        raw_metrics = msg.get("metrics")
        if isinstance(raw_metrics, dict):
            self._last_feeder_metrics = raw_metrics
        return None

    async def _handle_v2_gap(self, msg: dict[str, Any]) -> dict[str, Any] | None:
        feed_id = str(msg.get("feed_id") or "").strip()
        stream_epoch = str(msg.get("stream_epoch") or "").strip()
        if not self._check_epoch_fence(feed_id, stream_epoch):
            return {"type": "error", "error_code": "FENCED_EPOCH"}
        inst_id = str(msg.get("instrument_id") or "").strip()
        recoverable = bool(msg.get("recoverable", True))
        from_seq = msg.get("from_seq")
        to_seq = msg.get("to_seq")

        self._gaps_reported_count += 1
        logger.warning(
            "mt5_feed: gap reported inst=%s reason=%s recoverable=%s seq=%s..%s",
            inst_id,
            msg.get("reason"),
            recoverable,
            from_seq,
            to_seq,
        )

        if (
            not recoverable
            and inst_id
            and isinstance(from_seq, int)
            and isinstance(to_seq, int)
            and 1 <= from_seq <= to_seq
        ):
            delivered, resolved = self._resolve_unrecoverable_gap(
                feed_id,
                stream_epoch,
                inst_id,
                from_seq,
                to_seq,
            )
            ack = {
                "type": "ack",
                "schema_version": 2,
                "feed_id": feed_id,
                "stream_epoch": stream_epoch,
                "instrument_id": inst_id,
                "highest_contiguous_durable_seq": resolved,
                "highest_delivered_seq": delivered,
                "highest_resolved_seq": resolved,
            }
            await self._send_json(ack)
            return ack
        return None

    async def _handle_v1_tick(self, msg: dict[str, Any], now_ms: int) -> None:
        raw_sym = str(msg.get("symbol") or "").strip()
        canon = canonical_asset_code(raw_sym) or raw_sym.upper()
        if not canon:
            return
        try:
            bid = float(msg.get("bid") or 0.0)
            ask = float(msg.get("ask") or 0.0)
            vol = float(msg.get("volume") or 0.0)
            raw_ts_ms = int(msg.get("time_msc") or 0)
        except (TypeError, ValueError):
            return
        if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask and math.isfinite(vol)):
            return

        self._active_symbols.add(canon)
        # Preserve broker event time strictly; NEVER rewrite invalid/old timestamps to now()!
        ts_valid = _MIN_VALID_EPOCH_MS <= raw_ts_ms <= (now_ms + _MAX_FUTURE_SKEW_MS)
        age_ms = (now_ms - raw_ts_ms) if ts_valid else None
        if age_ms is not None and 0 <= age_ms <= 600_000:
            self._latency_ms = age_ms
            self._source_age_samples_ms.append(float(age_ms))
        else:
            self._latency_ms = None

        flags_int: int | None = None
        if msg.get("flags") is not None:
            with contextlib.suppress(TypeError, ValueError):
                flags_int = int(msg["flags"])

        last_val: float | None = None
        if msg.get("last") is not None:
            with contextlib.suppress(TypeError, ValueError):
                lv = float(msg["last"])
                if math.isfinite(lv) and lv > 0:
                    last_val = lv

        entry = market_ws_hub.record_tick(
            canon,
            bid,
            ask,
            bid_size=None,
            ask_size=None,
            source=PROVIDER_ID,
            min_interval=0.0,
            ts_ms=raw_ts_ms if raw_ts_ms > 0 else None,
            instrument_type=INSTRUMENT_TYPE,
            flags=flags_int,
            last=last_val,
            size_available=False,
            received_time_utc_ms=now_ms,
        )
        if entry is not None:
            entry["provider"] = PROVIDER_ID
            entry["instrument_type"] = INSTRUMENT_TYPE
            entry["source_time_ms_raw"] = raw_ts_ms if raw_ts_ms > 0 else None
            entry["received_time_utc_ms"] = now_ms
            entry["is_delayed"] = (not ts_valid) or (age_ms is None) or not (0 <= age_ms <= 15_000)
            entry["volume"] = max(0.0, vol)
            entry["size_available"] = False
            await ws_hub.publish_market_event("tick", entry, symbol=canon)

    async def _handle_v1_dom(self, msg: dict[str, Any], now_ms: int) -> None:
        raw_sym = str(msg.get("symbol") or "").strip()
        canon = canonical_asset_code(raw_sym) or raw_sym.upper()
        if not canon:
            return
        depth_mode = str(msg.get("depth_mode") or "L1").upper()
        if depth_mode not in ("L1", "L2"):
            depth_mode = "L1"
        raw_bids = msg.get("bids") or []
        raw_asks = msg.get("asks") or []
        bids: list[list[float | None]] = []
        asks: list[list[float | None]] = []
        for row in raw_bids[:20]:
            if isinstance(row, list | tuple) and len(row) >= 2:
                with contextlib.suppress(TypeError, ValueError):
                    p = float(row[0])
                    q = float(row[1]) if row[1] is not None else None
                    if math.isfinite(p) and p > 0 and (q is None or (math.isfinite(q) and q >= 0)):
                        bids.append([p, q])
        for row in raw_asks[:20]:
            if isinstance(row, list | tuple) and len(row) >= 2:
                with contextlib.suppress(TypeError, ValueError):
                    p = float(row[0])
                    q = float(row[1]) if row[1] is not None else None
                    if math.isfinite(p) and p > 0 and (q is None or (math.isfinite(q) and q >= 0)):
                        asks.append([p, q])
        if not bids and not asks:
            return

        best_bid = float(msg.get("best_bid") or (bids[0][0] if bids else 0.0))
        best_ask = float(msg.get("best_ask") or (asks[0][0] if asks else best_bid))
        spread = float(msg.get("spread") if msg.get("spread") is not None else max(0.0, best_ask - best_bid))
        raw_ts = msg.get("ts_ms")
        ts_ms = int(raw_ts) if isinstance(raw_ts, int) and raw_ts > 0 else now_ms
        self._dom_modes_by_symbol[canon] = depth_mode
        self._active_symbols.add(canon)

        ob_payload = {
            "symbol": canon,
            "bids": bids,
            "asks": asks,
            "best_bid": best_bid,
            "best_ask": best_ask,
            "spread": spread,
            "depth_mode": depth_mode,
            "source": PROVIDER_ID,
            "provider": PROVIDER_ID,
            "instrument_type": INSTRUMENT_TYPE,
            "is_delayed": False,
            "ts_ms": ts_ms,
            "received_time_utc_ms": now_ms,
        }
        market_ws_hub.set_orderbook(canon, ob_payload, provider=PROVIDER_ID)
        market_ws_hub._update_provider_telemetry(PROVIDER_ID, got_message=True, latency_ms=self._latency_ms)
        await ws_hub.publish_market_event("orderbook", ob_payload, symbol=canon)

    async def request_quotes(
        self,
        symbols: list[str],
        timeout: float = 3.0,
    ) -> dict[str, dict[str, Any]]:
        if not isinstance(symbols, list):
            raise RPCValidationError("symbols must be a list", error_code="INVALID_REQUEST")
        if len(symbols) > RPC_MAX_QUOTES:
            raise RPCValidationError(
                f"get_quotes supports at most {RPC_MAX_QUOTES} symbols",
                error_code="INVALID_REQUEST",
            )
        if not symbols:
            return {}
        if self._ws is None:
            from app.core.market_control_plane import market_control_plane

            if market_control_plane.is_connected and market_control_plane.role == "backend":
                res = await market_control_plane.rpc_call(
                    "get_quotes",
                    {"symbols": symbols, "timeout": timeout},
                    timeout=timeout,
                )
                payload = res.get("result") if isinstance(res, dict) and res.get("ok") else None
                quotes = payload.get("quotes") if isinstance(payload, dict) else None
                return quotes if isinstance(quotes, dict) else {}
            return {}
        canon_list = list(
            dict.fromkeys(
                (canonical_asset_code(s) or s.strip().upper()) for s in symbols if isinstance(s, str) and s.strip()
            )
        )
        if not canon_list:
            return {}

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        try:
            sent = await self._send_json({"type": "get_quotes", "req_id": req_id, "symbols": canon_list})
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return {}
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return {}

        raw_quotes = resp.get("quotes") if isinstance(resp, dict) else None
        if raw_quotes is None and isinstance(resp, dict) and isinstance(resp.get("data"), dict):
            raw_quotes = resp["data"].get("quotes")
        if not isinstance(raw_quotes, dict):
            return {}
        out: dict[str, dict[str, Any]] = {}
        now_ms = int(time.time() * 1000)
        for sym, q in raw_quotes.items():
            if not isinstance(q, dict):
                continue
            try:
                bid = float(q.get("bid") or 0.0)
                ask = float(q.get("ask") or 0.0)
            except (TypeError, ValueError):
                continue
            if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask):
                continue
            raw_ts = q.get("time_msc") or q.get("source_time_ms_raw")
            ts_int = int(raw_ts) if isinstance(raw_ts, int) and raw_ts > 0 else None
            ts_valid = bool(ts_int is not None and _MIN_VALID_EPOCH_MS <= ts_int <= (now_ms + _MAX_FUTURE_SKEW_MS))
            canon = canonical_asset_code(sym) or sym.strip().upper()
            out[canon] = {
                "symbol": canon,
                "bid": bid,
                "ask": ask,
                "price": float(q.get("price") or ((bid + ask) / 2.0)),
                "volume": float(q.get("volume") or 0.0),
                "ts_ms": ts_int,
                "source_time_ms_raw": ts_int,
                "received_time_utc_ms": now_ms,
                "timestamp_valid": ts_valid,
                "source": PROVIDER_ID,
                "provider": PROVIDER_ID,
                "instrument_type": INSTRUMENT_TYPE,
                "live": ts_valid and (now_ms - int(ts_int or 0)) <= 15_000,
            }
        return out

    async def request_bars(
        self,
        symbol: str,
        timeframe: str = "M15",
        limit: int = 500,
        timeout: float = 5.0,
        *,
        before_ts: int | None = None,
        persist_db: bool = True,
    ) -> list[dict[str, Any]] | None:
        validated_limit = validate_rpc_limit(limit, maximum=RPC_MAX_BARS, field_name="limit")
        if before_ts is not None and (isinstance(before_ts, bool) or not isinstance(before_ts, int) or before_ts <= 0):
            raise RPCValidationError("before_ts must be a positive integer", error_code="INVALID_REQUEST")
        if self._ws is None:
            from app.core.market_control_plane import market_control_plane

            if market_control_plane.is_connected and market_control_plane.role == "backend":
                res = await market_control_plane.rpc_call(
                    "get_bars",
                    {
                        "symbol": symbol,
                        "timeframe": timeframe,
                        "limit": validated_limit,
                        "timeout": timeout,
                        "before_ts": before_ts,
                    },
                    timeout=timeout,
                )
                payload = res.get("result") if isinstance(res, dict) and res.get("ok") else None
                bars = payload.get("bars") if isinstance(payload, dict) else None
                if isinstance(bars, list) and bars:
                    canon_db = canonical_asset_code(symbol) or symbol.strip().upper()
                    tf_db = timeframe.strip().upper()
                    if persist_db and canon_db and tf_db in SUPPORTED_TIMEFRAMES:
                        await _persist_bars_to_db(canon_db, tf_db, bars)
                    return bars
            return None
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        tf = timeframe.strip().upper()
        if not canon or tf not in SUPPORTED_TIMEFRAMES:
            return None

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        rpc_payload: dict[str, Any] = {
            "type": "get_bars",
            "req_id": req_id,
            "symbol": canon,
            "timeframe": tf,
            "limit": validated_limit,
        }
        if before_ts is not None:
            rpc_payload["before_ts"] = before_ts
        try:
            sent = await self._send_json(rpc_payload)
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return None
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return None

        if not isinstance(resp, dict) or resp.get("error") or resp.get("status") == "error":
            return None
        raw_bars = resp.get("bars")
        if raw_bars is None and isinstance(resp.get("data"), dict):
            raw_bars = resp["data"].get("bars")
        if not isinstance(raw_bars, list) or not raw_bars:
            return None
        bars = _normalize_bars_from_feeder(raw_bars)
        if before_ts is not None:
            bars = [b for b in bars if int(b["time"]) < before_ts]
        if not bars:
            return None
        if persist_db:
            await _persist_bars_to_db(canon, tf, bars)
        return bars

    async def request_ticks(
        self,
        symbol: str,
        limit: int = 300,
        timeout: float = 5.0,
    ) -> list[dict[str, Any]] | None:
        validated_limit = validate_rpc_limit(limit, maximum=RPC_MAX_TICKS, field_name="limit")
        if self._ws is None:
            from app.core.market_control_plane import market_control_plane

            if market_control_plane.is_connected and market_control_plane.role == "backend":
                res = await market_control_plane.rpc_call(
                    "get_ticks",
                    {"symbol": symbol, "limit": validated_limit, "timeout": timeout},
                    timeout=timeout,
                )
                payload = res.get("result") if isinstance(res, dict) and res.get("ok") else None
                ticks = payload.get("ticks") if isinstance(payload, dict) else None
                return ticks if isinstance(ticks, list) and ticks else None
            return None
        canon = canonical_asset_code(symbol) or symbol.strip().upper()
        if not canon:
            return None

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        try:
            sent = await self._send_json(
                {
                    "type": "get_ticks",
                    "req_id": req_id,
                    "symbol": canon,
                    "limit": validated_limit,
                }
            )
            if not sent:
                self._pending_rpc.pop(req_id, None)
                return None
            resp = await asyncio.wait_for(fut, timeout=timeout)
        except (TimeoutError, asyncio.CancelledError):
            self._pending_rpc.pop(req_id, None)
            return None

        if not isinstance(resp, dict) or resp.get("error") or resp.get("status") == "error":
            return None
        raw_ticks = resp.get("ticks")
        if raw_ticks is None and isinstance(resp.get("data"), dict):
            raw_ticks = resp["data"].get("ticks")
        if not isinstance(raw_ticks, list) or not raw_ticks:
            return None

        out: list[dict[str, Any]] = []
        prev_mid: float | None = None
        now_ms = int(time.time() * 1000)
        for item in raw_ticks[-validated_limit:]:
            if not isinstance(item, dict):
                continue
            try:
                bid = float(item.get("bid") or 0.0)
                ask = float(item.get("ask") or 0.0)
                ts_ms = int(item.get("time_msc") or item.get("source_time_ms_raw") or 0)
                vol = float(item.get("volume") or item.get("volume_real") or 0.0)
            except (TypeError, ValueError):
                continue
            if not (math.isfinite(bid) and math.isfinite(ask) and 0 < bid <= ask and ts_ms > 0 and math.isfinite(vol)):
                continue
            mid = (bid + ask) / 2.0
            if prev_mid is None:
                quote_dir: str | None = None
            elif mid > prev_mid:
                quote_dir = "up"
            elif mid < prev_mid:
                quote_dir = "down"
            else:
                quote_dir = "unchanged"
            prev_mid = mid

            flags_int: int | None = None
            if item.get("flags") is not None:
                with contextlib.suppress(TypeError, ValueError):
                    flags_int = int(item["flags"])
            trade_side: str | None = None
            if flags_int is not None:
                has_buy = bool(flags_int & _TICK_FLAG_BUY)
                has_sell = bool(flags_int & _TICK_FLAG_SELL)
                if has_buy and not has_sell:
                    trade_side = "buy"
                elif has_sell and not has_buy:
                    trade_side = "sell"

            ts_valid = _MIN_VALID_EPOCH_MS <= ts_ms <= (now_ms + _MAX_FUTURE_SKEW_MS)
            out.append(
                {
                    "ts_ms": ts_ms,
                    "source_time_ms_raw": ts_ms,
                    "received_time_utc_ms": now_ms,
                    "timestamp_valid": ts_valid,
                    "symbol": canon,
                    "bid": bid,
                    "ask": ask,
                    "price": mid,
                    "volume": max(0.0, vol),
                    "side": trade_side or ("sell" if quote_dir == "down" else "buy"),
                    "quote_direction": quote_dir,
                    "trade_side": trade_side,
                    "source": PROVIDER_ID,
                    "provider": PROVIDER_ID,
                    "instrument_type": INSTRUMENT_TYPE,
                    "is_delayed": not ts_valid,
                }
            )
        return out or None


mt5_feed_manager = MT5FeedManager()


async def request_mt5_bars(
    symbol: str,
    timeframe: str = "M15",
    limit: int = 500,
    timeout: float = 5.0,
    *,
    before_ts: int | None = None,
    persist_db: bool = True,
) -> list[dict[str, Any]] | None:
    """Request OHLCV candles from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_bars(
        symbol,
        timeframe=timeframe,
        limit=limit,
        timeout=timeout,
        before_ts=before_ts,
        persist_db=persist_db,
    )


async def request_mt5_ticks(
    symbol: str,
    limit: int = 300,
    timeout: float = 5.0,
) -> list[dict[str, Any]] | None:
    """Request recent tick history from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_ticks(symbol, limit=limit, timeout=timeout)


async def request_mt5_quotes(
    symbols: list[str],
    timeout: float = 3.0,
) -> dict[str, dict[str, Any]]:
    """Request batch live Bid/Ask quotes from the active Read-Only MT5 Market Data Feeder."""
    return await mt5_feed_manager.request_quotes(symbols, timeout=timeout)


@router.websocket("/ws/mt5-feed")
async def websocket_mt5_feed(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Authenticated bidirectional WebSocket endpoint for Read-Only MT5 Market Data Feeder."""
    if not _verify_feeder_auth(ws, settings):
        with contextlib.suppress(WebSocketDisconnect, RuntimeError):
            await ws.close(code=1008, reason="unauthorized_mt5_feeder")
        return

    try:
        await ws.accept()
    except (WebSocketDisconnect, RuntimeError):
        return
    await mt5_feed_manager.register(ws)
    logger.info("mt5_feed: Read-Only MT5 Market Data Feeder connected")
    max_frame_bytes = int(settings.market_max_frame_bytes or MAX_FRAME_BYTES)
    try:
        while True:
            raw = await ws.receive_text()
            try:
                data = parse_ws_frame_strict(raw, max_bytes=max_frame_bytes)
            except RPCValidationError as exc:
                mt5_feed_manager._rejected_frames_count += 1
                with contextlib.suppress(Exception):
                    await ws.send_json({"type": "error", "error_code": exc.error_code, "detail": str(exc)})
                continue
            except (ValueError, json.JSONDecodeError):
                mt5_feed_manager._rejected_frames_count += 1
                continue
            await mt5_feed_manager.handle_message(data)
    except WebSocketDisconnect:
        logger.info("mt5_feed: Read-Only MT5 Market Data Feeder disconnected")
    except Exception as exc:  # noqa: BLE001
        logger.warning("mt5_feed: WebSocket error: %s", exc)
    finally:
        await mt5_feed_manager.unregister(ws)
