from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from fastapi import WebSocket

from app.core.config import get_settings
from app.core.market_replay import BoundedReplayStore
from app.core.orjson_response import orjson_dumps_str

logger = logging.getLogger(__name__)

REDIS_CHANNEL = "terminal:live"
_DEFAULT_SEND_TIMEOUT_SEC = 2.0


def _provider_matches(source: str, requested_provider: str) -> bool:
    """Return True if an event's source matches a client's explicit provider filter."""
    req = (requested_provider or "").strip().lower()
    if not req or req == "auto":
        return True
    src = (source or "").strip().lower()
    if not src:
        return False
    if req in ("mt5", "mt5_exness", "exness"):
        return src == "mt5_exness"
    if req in ("binance", "binance_vision", "binance_ws"):
        return src in ("binance", "binance_vision", "binance_ws")
    if req in ("okx", "okx_public"):
        return src in ("okx", "okx_public")
    if req in ("capital", "capital_com", "capitalcom"):
        return src == "capital_com"
    if req in ("tiingo", "tiingo_fx"):
        return src in ("tiingo", "tiingo_fx")
    if req in ("alpaca", "alpaca_iex"):
        return src in ("alpaca", "alpaca_iex")
    return src == req


@dataclass
class _ClientWriter:
    """Isolated per-WebSocket bounded writer queue and dedicated single-sender task."""

    ws: WebSocket
    max_items: int = 1024
    max_bytes: int = 4 * 1024 * 1024
    send_timeout_sec: float = _DEFAULT_SEND_TIMEOUT_SEC
    lane: str = "analytical"  # "analytical" (no silent drops; disconnect/resume on overflow) | "visual"
    queue: asyncio.Queue[tuple[str, dict[str, Any], int] | None] = field(init=False)
    queued_bytes: int = 0
    overflowed: bool = False
    closed: bool = False
    task: asyncio.Task[None] | None = None
    last_cursors: dict[str, int] = field(default_factory=dict)
    dropped_visual_count: int = 0

    def __post_init__(self) -> None:
        self.queue = asyncio.Queue(maxsize=max(1, int(self.max_items)))

    def enqueue(self, raw: str, payload: dict[str, Any]) -> bool:
        """Non-blocking O(1) enqueue. Returns False on analytical overflow (caller disconnects client)."""
        if self.closed or self.overflowed:
            return False
        raw_bytes = len(raw.encode("utf-8"))
        # Enforce both item-count and byte budget
        if self.queue.full() or (self.queued_bytes + raw_bytes) > self.max_bytes:
            if self.lane == "visual":
                # Latest-only coalescing permitted ONLY in explicitly declared visual lane
                while not self.queue.empty() and (
                    self.queue.full() or (self.queued_bytes + raw_bytes) > self.max_bytes
                ):
                    with contextlib.suppress(asyncio.QueueEmpty):
                        old = self.queue.get_nowait()
                        if old is not None:
                            self.queued_bytes = max(0, self.queued_bytes - old[2])
                            self.dropped_visual_count += 1
                if self.queue.full() or (self.queued_bytes + raw_bytes) > self.max_bytes:
                    self.dropped_visual_count += 1
                    return True
            else:
                # Analytical lane: NEVER silently drop; mark overflow for explicit disconnect/resume
                self.overflowed = True
                return False

        try:
            self.queue.put_nowait((raw, payload, raw_bytes))
            self.queued_bytes += raw_bytes
            return True
        except asyncio.QueueFull:
            self.overflowed = True
            return False

    def close_queue(self) -> None:
        self.closed = True
        with contextlib.suppress(asyncio.QueueFull):
            self.queue.put_nowait(None)


class LiveWebSocketHub:
    """Broadcasts live ticks, equity updates, trades, and alerts via Redis Pub/Sub with local fallback.

    WP3 Architecture (Master Spec Section 7):
    - Single isolated bounded writer task/queue per WebSocket client (slow client never blocks
      ingress, Redis publish, or other recipients).
    - Analytical lane overflow triggers explicit disconnect/resume with cursor (no silent drops).
    - Redis Pub/Sub remains ephemeral latest channel; optional bounded Replay store (Redis Streams +
      in-memory ring fallback) behind `MARKET_REPLAY_ENABLED=false` by default.
    - Full backwards compatibility for `/ws/account`, `entity.changed`, and multiplexed WS RPC.
    """

    def __init__(self, channel: str = REDIS_CHANNEL) -> None:
        self._channel = channel
        self._instance_id = uuid.uuid4().hex[:12]
        self._connections: set[WebSocket] = set()
        self._writers: dict[WebSocket, _ClientWriter] = {}
        self._conn_channels: dict[WebSocket, set[str]] = {}
        self._conn_market_symbols: dict[WebSocket, set[str]] = {}
        self._conn_market_providers: dict[WebSocket, dict[str, str]] = {}
        # Per-WS explicit ACTIVE priority subscriptions: ws -> {(provider_id, symbol_or_id): expiry_mono}
        self._conn_active_subs: dict[WebSocket, dict[tuple[str, str], float]] = {}
        self._lock = asyncio.Lock()
        self._redis: Any = None
        self._redis_injected: bool = False
        self._redis_url: str = ""
        self._pubsub: Any = None
        self._listener_task: asyncio.Task[None] | None = None
        self._publisher_task: asyncio.Task[None] | None = None
        self._redis_pub_queue: asyncio.Queue[str | None] = asyncio.Queue(maxsize=4096)
        self._redis_connected = False
        self._stop_redis = False
        self.replay_store = BoundedReplayStore()
        # Telemetry counters
        self._overflow_disconnects: int = 0
        self._send_timeouts: int = 0
        self._total_enqueued: int = 0
        self._redis_reconnects: int = 0
        self._max_queue_depth_seen: int = 0
        self._redis_publish_sent: int = 0
        self._redis_publish_dropped: int = 0
        self._redis_publish_errors: int = 0
        self._redis_publish_batches: int = 0
        self._redis_publish_peak_depth: int = 0
        self._redis_publish_latency_ms: deque[float] = deque(maxlen=1024)
        self._redis_e2e_hop_ms: deque[float] = deque(maxlen=1024)
        self._redis_remote_cache_synced: int = 0

    @property
    def connection_count(self) -> int:
        return len(self._connections)

    @property
    def redis_connected(self) -> bool:
        return self._redis_connected

    def active_priority_subscriptions(self, *, now_mono: float | None = None) -> list[dict[str, str]]:
        """Return deduplicated non-expired active subscriptions across all connected clients."""
        now = now_mono if now_mono is not None else time.monotonic()
        seen: set[tuple[str, str]] = set()
        out: list[dict[str, str]] = []
        for sub_map in list(self._conn_active_subs.values()):
            for (prov, sym), exp in list(sub_map.items()):
                if exp <= now:
                    sub_map.pop((prov, sym), None)
                    continue
                if (prov, sym) not in seen:
                    seen.add((prov, sym))
                    out.append({"provider_id": prov, "symbol": sym, "instrument_id": sym})
        return out

    def has_active_subscriber(self, symbol_or_id: str, *, provider_id: str = "") -> bool:
        now = time.monotonic()
        norm_prov = provider_id.strip().lower()
        target = symbol_or_id.strip()
        for sub_map in list(self._conn_active_subs.values()):
            for (prov, sym), exp in list(sub_map.items()):
                if exp <= now:
                    sub_map.pop((prov, sym), None)
                    continue
                if sym == target and (not norm_prov or not prov or prov == norm_prov):
                    return True
        return False

    def _notify_control_plane_subs(self) -> None:
        """Push local active + DOM subscription snapshot to the Redis Control Plane (non-blocking)."""
        with contextlib.suppress(Exception):
            from app.core.market_control_plane import market_control_plane

            if not market_control_plane.is_connected:
                return
            active_list = self.active_priority_subscriptions()
            dom_syms = self.active_market_symbols()
            asyncio.create_task(
                market_control_plane.sync_local_subscriptions(
                    active_subs=active_list,
                    dom_symbols=dom_syms,
                )
            )

    def _resolve_active_provider(self, raw_provider: str, symbol: str, instrument_id: str) -> str:
        """Resolve `provider_id='auto'` (or empty) to the actual instrument provider."""
        prov = (raw_provider or "").strip().lower()
        if prov and prov != "auto":
            if prov in ("mt5", "exness", "mt5_exness"):
                return "mt5_exness"
            return prov

        # 1. Explicit protocol V2 instrument_id prefix (e.g. mt5_exness:default:standard:XAUUSDm)
        if ":" in instrument_id:
            prefix = instrument_id.split(":", 1)[0].strip().lower()
            if prefix:
                return "mt5_exness" if prefix in ("mt5", "exness", "mt5_exness") else prefix

        # 2. Check live/cached quote source in market_ws_hub
        if symbol:
            with contextlib.suppress(Exception):
                from app.core.market_ws_hub import market_ws_hub

                q = market_ws_hub.get_latest_quote(symbol)
                if isinstance(q, dict):
                    q_src = str(q.get("provider") or q.get("source") or "").strip().lower()
                    if q_src:
                        if q_src in ("mt5", "exness", "mt5_exness"):
                            return "mt5_exness"
                        if q_src in ("binance", "binance_vision", "binance_ws"):
                            return "binance"
                        if q_src in ("okx", "okx_public"):
                            return "okx"
                        return q_src

        # 3. Check MT5 catalog (local or mirrored)
        with contextlib.suppress(Exception):
            from app.modules.mt5_feed.router import mt5_feed_manager

            if mt5_feed_manager.is_mt5_symbol(symbol, instrument_id):
                return "mt5_exness"

        # 4. Keep 'auto' so Ingest (:8001) can resolve against its authoritative MT5 catalog
        return "auto"

    def get_metrics(self) -> dict[str, Any]:
        max_depth = 0
        total_queued_bytes = 0
        for writer in list(self._writers.values()):
            qsize = writer.queue.qsize()
            if qsize > max_depth:
                max_depth = qsize
            total_queued_bytes += writer.queued_bytes
        pub_lat = sorted(self._redis_publish_latency_ms)
        pub_p50 = round(pub_lat[len(pub_lat) // 2], 3) if pub_lat else None
        pub_p95 = round(pub_lat[min(len(pub_lat) - 1, int(len(pub_lat) * 0.95))], 3) if pub_lat else None
        pub_p99 = round(pub_lat[min(len(pub_lat) - 1, int(len(pub_lat) * 0.99))], 3) if pub_lat else None
        pub_p99_9 = round(pub_lat[min(len(pub_lat) - 1, int(len(pub_lat) * 0.999))], 3) if pub_lat else None
        hop_lat = sorted(self._redis_e2e_hop_ms)
        hop_p50 = round(hop_lat[len(hop_lat) // 2], 3) if hop_lat else None
        hop_p95 = round(hop_lat[min(len(hop_lat) - 1, int(len(hop_lat) * 0.95))], 3) if hop_lat else None
        hop_p99 = round(hop_lat[min(len(hop_lat) - 1, int(len(hop_lat) * 0.99))], 3) if hop_lat else None
        hop_p99_9 = round(hop_lat[min(len(hop_lat) - 1, int(len(hop_lat) * 0.999))], 3) if hop_lat else None
        hop_last = round(self._redis_e2e_hop_ms[-1], 3) if self._redis_e2e_hop_ms else None
        return {
            "connections": len(self._connections),
            "active_writers": len(self._writers),
            "active_priority_subscriptions": len(self.active_priority_subscriptions()),
            "redis_connected": self._redis_connected,
            "redis_reconnects": self._redis_reconnects,
            "redis_publish_sent": self._redis_publish_sent,
            "redis_publish_dropped": self._redis_publish_dropped,
            "redis_publish_errors": self._redis_publish_errors,
            "redis_publish_batches": self._redis_publish_batches,
            "redis_publish_queue_depth": self._redis_pub_queue.qsize(),
            "redis_publish_peak_depth": max(self._redis_publish_peak_depth, self._redis_pub_queue.qsize()),
            "redis_publish_p50_ms": pub_p50,
            "redis_publish_p95_ms": pub_p95,
            "redis_publish_p99_ms": pub_p99,
            "redis_publish_p99_9_ms": pub_p99_9,
            "redis_e2e_hop_ms": {
                "samples": len(hop_lat),
                "last": hop_last,
                "p50": hop_p50,
                "p95": hop_p95,
                "p99": hop_p99,
                "p99_9": hop_p99_9,
            },
            "redis_remote_cache_synced": self._redis_remote_cache_synced,
            "current_max_queue_depth": max_depth,
            "peak_queue_depth": max(self._max_queue_depth_seen, max_depth),
            "total_queued_bytes": total_queued_bytes,
            "overflow_disconnects": self._overflow_disconnects,
            "send_timeouts": self._send_timeouts,
            "total_enqueued": self._total_enqueued,
            "replay": self.replay_store.get_metrics(),
        }

    async def start_redis_bridge(self, redis_url: str, *, redis_client: Any = None) -> None:
        """Connect to Redis Pub/Sub channel `terminal:live` for multi-worker & ingest->backend fanout."""
        if (not redis_url and redis_client is None) or self._listener_task is not None:
            return
        self._redis_url = redis_url
        self._redis_injected = redis_client is not None
        self._stop_redis = False
        self._redis_pub_queue = asyncio.Queue(maxsize=4096)
        cfg = get_settings()
        self.replay_store = BoundedReplayStore(
            max_events_per_stream=cfg.market_replay_stream_maxlen,
            retention_sec=cfg.market_replay_retention_sec,
        )
        try:
            if redis_client is not None:
                client = redis_client
            else:
                import redis.asyncio as aioredis

                client = aioredis.from_url(redis_url, decode_responses=True, socket_connect_timeout=2.0)
                await client.ping()
            pubsub = client.pubsub()
            await pubsub.subscribe(self._channel)
            self._redis = client
            self._pubsub = pubsub
            self._redis_connected = True
            if cfg.market_replay_enabled:
                self.replay_store.attach_redis(client)
            self._listener_task = asyncio.create_task(self._listen_redis())
            self._publisher_task = asyncio.create_task(self._run_redis_publisher())
            logger.info("ws_hub: connected to Redis Pub/Sub channel %s (pipelined publisher active)", self._channel)
        except Exception as exc:
            self._redis_connected = False
            logger.warning("ws_hub: Redis unavailable (%s); falling back to local broadcast", exc)

    async def stop_redis_bridge(self) -> None:
        self._stop_redis = True
        self._redis_connected = False
        self.replay_store.attach_redis(None)

        pub_task = self._publisher_task
        self._publisher_task = None
        if pub_task is not None:
            with contextlib.suppress(asyncio.QueueFull):
                self._redis_pub_queue.put_nowait(None)
            pub_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await pub_task

        task = self._listener_task
        self._listener_task = None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        if self._pubsub is not None:
            with contextlib.suppress(Exception):
                await self._pubsub.unsubscribe(self._channel)
                await self._pubsub.close()
            self._pubsub = None
        if self._redis is not None:
            if not self._redis_injected:
                with contextlib.suppress(Exception):
                    await self._redis.aclose()
            self._redis = None
        self._redis_injected = False

    def _enqueue_redis_publish(self, raw_envelope: str) -> bool:
        """Enqueue a serialized envelope into the bounded pipelined Redis publisher queue."""
        if self._redis is None or not self._redis_connected:
            return False
        q = self._redis_pub_queue
        try:
            q.put_nowait(raw_envelope)
            qsize = q.qsize()
            if qsize > self._redis_publish_peak_depth:
                self._redis_publish_peak_depth = qsize
            return True
        except asyncio.QueueFull:
            self._redis_publish_dropped += 1
            if self._redis_publish_dropped == 1 or self._redis_publish_dropped % 100 == 0:
                logger.warning(
                    "ws_hub: Redis publish queue full (maxsize=%d); dropped=%d",
                    q.maxsize,
                    self._redis_publish_dropped,
                )
            return False

    async def _run_redis_publisher(self) -> None:
        """Drain `_redis_pub_queue` in pipelined batches (up to 64 frames) so ingress never blocks on Redis RTT."""
        max_batch = 64
        while not self._stop_redis:
            try:
                first = await self._redis_pub_queue.get()
                if first is None:
                    break
                batch: list[str] = [first]
                while len(batch) < max_batch:
                    try:
                        nxt = self._redis_pub_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if nxt is None:
                        self._stop_redis = True
                        break
                    batch.append(nxt)

                client = self._redis
                if client is None or not self._redis_connected:
                    self._redis_publish_dropped += len(batch)
                    continue

                t0 = time.monotonic()
                try:
                    pipe_fn = getattr(client, "pipeline", None)
                    if len(batch) > 1 and callable(pipe_fn):
                        async with pipe_fn(transaction=False) as pipe:
                            for raw_env in batch:
                                pipe.publish(self._channel, raw_env)
                            await pipe.execute()
                    else:
                        for raw_env in batch:
                            await client.publish(self._channel, raw_env)
                    elapsed_ms = (time.monotonic() - t0) * 1000.0
                    self._redis_publish_sent += len(batch)
                    self._redis_publish_batches += 1
                    self._redis_publish_latency_ms.append(elapsed_ms)
                except Exception as exc:  # noqa: BLE001
                    self._redis_publish_errors += 1
                    logger.warning("ws_hub: Redis pipelined publish failed (%s)", exc)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self._redis_publish_errors += 1
                logger.warning("ws_hub: Redis publisher loop error (%s)", exc)
                await asyncio.sleep(0.05)

    def _sync_remote_market_cache(self, event_type: str, data: dict[str, Any]) -> None:
        """Keep Backend's local `market_ws_hub` cache synchronized with events published by Ingest over Redis."""
        if event_type not in ("tick", "orderbook"):
            return
        with contextlib.suppress(Exception):
            from app.core.market_ws_hub import market_ws_hub

            sym = str(data.get("symbol") or data.get("asset_code") or "").strip().upper()
            if not sym:
                return
            prov = str(data.get("provider") or data.get("source") or "mt5_exness").strip()
            inst_id = str(data.get("instrument_id") or "").strip() or None

            if event_type == "tick":
                bid = float(data.get("bid") or 0.0)
                ask = float(data.get("ask") or 0.0)
                if bid <= 0:
                    return
                eff_ask = ask if ask >= bid else bid
                ts_raw = data.get("ts_ms") or data.get("source_time_utc_ms")
                ts_ms = int(ts_raw) if isinstance(ts_raw, (int, float)) and ts_raw > 0 else None
                src_utc = data.get("source_time_utc_ms")
                rec_utc = data.get("received_time_utc_ms")
                seq_raw = data.get("seq")
                flags_raw = data.get("flags")
                market_ws_hub.record_tick(
                    sym,
                    bid,
                    eff_ask,
                    bid_size=data.get("bid_size"),
                    ask_size=data.get("ask_size"),
                    source=prov,
                    min_interval=0.0,
                    ts_ms=ts_ms,
                    instrument_type=data.get("instrument_type"),
                    instrument_id=inst_id,
                    stream_epoch=str(data.get("stream_epoch") or ""),
                    seq=int(seq_raw) if isinstance(seq_raw, int) else None,
                    is_replay=bool(data.get("is_replay")),
                    trade_side=data.get("trade_side"),
                    flags=int(flags_raw) if isinstance(flags_raw, int) else None,
                    last=data.get("last"),
                    last_raw=data.get("last_raw"),
                    volume_integer=data.get("volume_integer"),
                    volume_real=data.get("volume_real"),
                    quality_flags=data.get("quality_flags") if isinstance(data.get("quality_flags"), list) else None,
                    size_available=data.get("size_available"),
                    source_time_utc_ms=int(src_utc) if isinstance(src_utc, int) else None,
                    received_time_utc_ms=int(rec_utc) if isinstance(rec_utc, int) else None,
                )
                market_ws_hub._update_provider_telemetry(prov, status="connected", got_message=True)
                self._redis_remote_cache_synced += 1
            elif event_type == "orderbook":
                market_ws_hub.set_orderbook(sym, data, provider=prov, instrument_id=inst_id)
                market_ws_hub._update_provider_telemetry(prov, status="connected", got_message=True)
                self._redis_remote_cache_synced += 1

    async def _reconnect_redis_once(self) -> bool:
        """Attempt a single Redis Pub/Sub reconnect after a dropped connection."""
        if not self._redis_url or self._stop_redis or self._redis_injected:
            return False
        import redis.asyncio as aioredis

        if self._pubsub is not None:
            with contextlib.suppress(Exception):
                await self._pubsub.close()
            self._pubsub = None
        if self._redis is not None:
            with contextlib.suppress(Exception):
                await self._redis.aclose()
            self._redis = None

        client = aioredis.from_url(self._redis_url, decode_responses=True, socket_connect_timeout=2.0)
        await client.ping()
        pubsub = client.pubsub()
        await pubsub.subscribe(self._channel)
        self._redis = client
        self._pubsub = pubsub
        self._redis_connected = True
        self._redis_reconnects += 1
        if get_settings().market_replay_enabled:
            self.replay_store.attach_redis(client)
        logger.info("ws_hub: reconnected to Redis Pub/Sub channel %s", self._channel)
        return True

    async def _listen_redis(self) -> None:
        backoff = 1.0
        while not self._stop_redis:
            if self._pubsub is None:
                try:
                    await asyncio.sleep(backoff)
                    await self._reconnect_redis_once()
                    backoff = 1.0
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    self._redis_connected = False
                    backoff = min(15.0, backoff * 2.0)
                    logger.debug("ws_hub: Redis reconnect attempt failed (%s)", exc)
                    continue
            try:
                async for message in self._pubsub.listen():
                    if message.get("type") != "message":
                        continue
                    raw = message.get("data")
                    if not isinstance(raw, str):
                        continue
                    try:
                        envelope = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if envelope.get("_origin") == self._instance_id:
                        continue
                    pub_ts_ms = envelope.get("pub_ts_ms")
                    if isinstance(pub_ts_ms, (int, float)) and pub_ts_ms > 0:
                        hop_ms = max(0.0, (time.time() * 1000.0) - float(pub_ts_ms))
                        self._redis_e2e_hop_ms.append(hop_ms)
                    event_type = envelope.get("type")
                    data = envelope.get("data")
                    if isinstance(event_type, str) and isinstance(data, dict):
                        self._sync_remote_market_cache(event_type, data)
                        await self._fanout_local({"type": event_type, "data": data})
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self._redis_connected = False
                self._pubsub = None
                logger.warning("ws_hub: Redis listener disconnected (%s); will attempt reconnect", exc)
                if not self._redis_url or self._redis_injected:
                    break

    async def _run_client_writer(self, writer: _ClientWriter) -> None:
        """Dedicated single writer loop for one WebSocket connection."""
        ws = writer.ws
        try:
            while not writer.closed:
                item = await writer.queue.get()
                if item is None:
                    break
                raw, payload, raw_bytes = item
                writer.queued_bytes = max(0, writer.queued_bytes - raw_bytes)
                try:
                    send_text = getattr(ws, "send_text", None)
                    if callable(send_text):
                        await asyncio.wait_for(send_text(raw), timeout=writer.send_timeout_sec)
                    else:
                        await asyncio.wait_for(ws.send_json(payload), timeout=writer.send_timeout_sec)
                    # Record delivered cursor for analytical resume if present
                    data = payload.get("data")
                    if isinstance(data, dict) and data.get("seq") is not None:
                        prov = str(data.get("provider") or data.get("source") or "")
                        inst = str(data.get("instrument_id") or data.get("symbol") or "")
                        if prov and inst:
                            with contextlib.suppress(TypeError, ValueError):
                                ckey = f"{prov}:{inst}"
                                if ckey not in writer.last_cursors and len(writer.last_cursors) >= 512:
                                    writer.last_cursors.pop(next(iter(writer.last_cursors)))
                                writer.last_cursors[ckey] = int(data["seq"])
                except TimeoutError:
                    self._send_timeouts += 1
                    writer.closed = True
                    with contextlib.suppress(Exception):
                        await ws.close(code=1001, reason="slow_consumer_timeout")
                    await self.disconnect(ws)
                    break
                except Exception:  # noqa: BLE001
                    writer.closed = True
                    with contextlib.suppress(Exception):
                        await ws.close(code=1001)
                    await self.disconnect(ws)
                    break
        except asyncio.CancelledError:
            raise

    async def _disconnect_overflowed_client(self, writer: _ClientWriter) -> None:
        """Explicitly notify and close an analytical client whose bounded queue overflowed."""
        ws = writer.ws
        self._overflow_disconnects += 1
        overload_msg = {
            "type": "overload",
            "reason": "slow_consumer_queue_overflow",
            "action": "disconnect_resume",
            "cursors": dict(writer.last_cursors),
        }
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ws.send_json(overload_msg), timeout=0.5)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ws.close(code=1013, reason="slow_consumer_overflow"), timeout=0.5)
        await self.disconnect(ws)

    def _ensure_writer_locked(
        self,
        ws: WebSocket,
        *,
        max_items: int | None = None,
        max_bytes: int | None = None,
        lane: str = "analytical",
        send_timeout_sec: float = _DEFAULT_SEND_TIMEOUT_SEC,
    ) -> _ClientWriter:
        writer = self._writers.get(ws)
        if writer is not None and not writer.closed:
            return writer
        cfg = get_settings()
        writer = _ClientWriter(
            ws=ws,
            max_items=max_items if max_items is not None else cfg.market_ws_client_queue_max_items,
            max_bytes=max_bytes if max_bytes is not None else cfg.market_ws_client_queue_max_bytes,
            send_timeout_sec=send_timeout_sec,
            lane=lane,
        )
        writer.task = asyncio.create_task(self._run_client_writer(writer))
        self._writers[ws] = writer
        return writer

    async def connect(
        self,
        ws: WebSocket,
        *,
        send_welcome: bool = True,
        portfolio: dict[str, Any] | None = None,
        channels: set[str] | None = None,
        lane: str = "analytical",
        max_queue_items: int | None = None,
        max_queue_bytes: int | None = None,
        send_timeout_sec: float = _DEFAULT_SEND_TIMEOUT_SEC,
    ) -> bool:
        try:
            await ws.accept()
        except Exception:
            return False
        async with self._lock:
            self._connections.add(ws)
            self._ensure_writer_locked(
                ws,
                max_items=max_queue_items,
                max_bytes=max_queue_bytes,
                lane=lane,
                send_timeout_sec=send_timeout_sec,
            )
            if channels is not None:
                self._conn_channels[ws] = set(channels)
                if "market" in channels:
                    self._conn_market_symbols[ws] = set()
        if send_welcome:
            now = datetime.now(UTC)
            welcome: dict[str, Any] = {
                "type": "welcome",
                "ts": now.isoformat(),
                "server_time_msc": int(time.time() * 1000),
                "redis_bridge": self._redis_connected,
            }
            if portfolio is not None:
                welcome["portfolio"] = portfolio
            with contextlib.suppress(Exception):
                await ws.send_json(welcome)
        return True

    async def disconnect(self, ws: WebSocket) -> None:
        writer: _ClientWriter | None = None
        removed_syms: set[str] = set()
        removed_active: list[tuple[str, str]] = []
        async with self._lock:
            self._connections.discard(ws)
            self._conn_channels.pop(ws, None)
            removed_syms = self._conn_market_symbols.pop(ws, None) or set()
            self._conn_market_providers.pop(ws, None)
            old_active = self._conn_active_subs.pop(ws, None) or {}
            removed_active = list(old_active.keys())
            writer = self._writers.pop(ws, None)
            remaining_syms = {s for syms in self._conn_market_symbols.values() for s in syms}
        if writer is not None:
            writer.close_queue()
            task = writer.task
            if task is not None and task is not asyncio.current_task() and not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        if removed_syms or removed_active:
            with contextlib.suppress(Exception):
                from app.modules.mt5_feed.router import mt5_feed_manager

                for sym in removed_syms:
                    if sym not in remaining_syms:
                        asyncio.create_task(mt5_feed_manager.unsubscribe_dom(sym))
                for _prov, key in removed_active:
                    if not self.has_active_subscriber(key):
                        asyncio.create_task(mt5_feed_manager.unsubscribe_active(key, instrument_id=key))
            self._notify_control_plane_subs()

    async def send_heartbeat(self, ws: WebSocket) -> bool:
        now = datetime.now(UTC)
        payload = {
            "type": "heartbeat",
            "ts": now.isoformat(),
            "server_time_msc": int(time.time() * 1000),
        }
        try:
            await ws.send_json(payload)
            return True
        except Exception:
            await self.disconnect(ws)
            return False

    async def _dispatch_rpc(self, ws: WebSocket, parsed: dict[str, Any]) -> None:
        """Execute an internal API call over WebSocket (zero HTTP fetch from browser) via in-memory ASGI."""
        req_id = str(parsed.get("id") or "")
        if not req_id:
            return
        method = str(parsed.get("method") or "GET").upper()
        raw_path = str(parsed.get("path") or "/")
        if not raw_path.startswith("/api/"):
            raw_path = f"/api/v1{raw_path if raw_path.startswith('/') else '/' + raw_path}"

        req_headers: dict[str, str] = {}
        client_headers = parsed.get("headers")
        if isinstance(client_headers, dict):
            for k, v in client_headers.items():
                if isinstance(k, str) and isinstance(v, str):
                    req_headers[k] = v

        # Forward cookies & Bearer token from the authenticated WebSocket if not overridden
        cookie_header = ws.headers.get("cookie")
        if cookie_header and "cookie" not in {k.lower() for k in req_headers}:
            req_headers["cookie"] = cookie_header
        if "authorization" not in {k.lower() for k in req_headers}:
            ws_token = ws.cookies.get("ht_access_token") or ws.query_params.get("token")
            if ws_token:
                req_headers["Authorization"] = f"Bearer {ws_token}"

        body_raw = parsed.get("body")
        content_bytes: bytes | None = None
        if isinstance(body_raw, str):
            content_bytes = body_raw.encode("utf-8")
            if "content-type" not in {k.lower() for k in req_headers}:
                req_headers["Content-Type"] = "application/json"
        elif body_raw is not None:
            content_bytes = json.dumps(body_raw, ensure_ascii=False).encode("utf-8")
            req_headers["Content-Type"] = "application/json"

        try:
            import httpx

            client_host = ws.client.host if ws.client else "127.0.0.1"
            rpc_key = (id(ws.app), client_host)
            rpc_clients = getattr(self, "_rpc_clients", None)
            if rpc_clients is None:
                rpc_clients = {}
                self._rpc_clients = rpc_clients
            client = rpc_clients.get(rpc_key)
            if client is None or getattr(client, "is_closed", False):
                if len(rpc_clients) >= 32:
                    old_key = next(iter(rpc_clients))
                    old_client = rpc_clients.pop(old_key, None)
                    if old_client is not None:
                        with contextlib.suppress(Exception):
                            await old_client.aclose()
                transport = httpx.ASGITransport(app=ws.app, client=(client_host, 0))
                client = httpx.AsyncClient(transport=transport, base_url="http://ws.internal")
                rpc_clients[rpc_key] = client
            resp = await client.request(
                method=method,
                url=raw_path,
                headers=req_headers,
                content=content_bytes,
            )

            out_headers = {
                k.lower(): v
                for k, v in resp.headers.items()
                if k.lower() in ("x-total-count", "content-type", "retry-after")
            }
            data: Any = None
            if resp.status_code != 204 and resp.content:
                try:
                    data = resp.json()
                except Exception:
                    data = resp.text

            reply = {
                "type": "rpc_response",
                "id": req_id,
                "status": resp.status_code,
                "ok": 200 <= resp.status_code < 300,
                "headers": out_headers,
                "data": data,
            }
        except Exception as exc:
            reply = {
                "type": "rpc_response",
                "id": req_id,
                "status": 500,
                "ok": False,
                "headers": {},
                "data": {"detail": str(exc)},
            }

        with contextlib.suppress(Exception):
            await ws.send_json(reply)

    async def handle_client_message(self, ws: WebSocket, raw_text: str) -> None:
        """Handle client ping frames, subscriptions, replay resume, and multiplexed RPC requests."""
        text = raw_text.strip()
        if not text:
            return
        client_ts: Any = None
        msg_type = text.lower()
        parsed: dict[str, Any] | None = None
        if text.startswith("{"):
            try:
                obj = json.loads(text)
                if isinstance(obj, dict):
                    parsed = obj
                    msg_type = str(obj.get("type") or obj.get("action") or "").lower()
                    client_ts = obj.get("ts") or obj.get("client_ts")
            except json.JSONDecodeError:
                return
        if msg_type == "ping":
            now = datetime.now(UTC)
            pong: dict[str, Any] = {
                "type": "pong",
                "ts": now.isoformat(),
                "server_time_msc": int(time.time() * 1000),
            }
            if client_ts is not None:
                pong["client_ts"] = client_ts
            with contextlib.suppress(Exception):
                await ws.send_json(pong)
        elif msg_type == "rpc" and parsed is not None:
            asyncio.create_task(self._dispatch_rpc(ws, parsed))
        elif msg_type == "resume" and parsed is not None:
            cfg = get_settings()
            if not cfg.market_replay_enabled:
                with contextlib.suppress(Exception):
                    await ws.send_json(
                        {
                            "type": "resume_response",
                            "status": "disabled",
                            "events": [],
                            "expired": False,
                        }
                    )
                return
            provider_id = str(parsed.get("provider") or parsed.get("provider_id") or "mt5_exness").strip().lower()
            raw_symbol = str(parsed.get("symbol") or "").strip().upper()
            instrument_id = str(parsed.get("instrument_id") or raw_symbol or "").strip()
            if instrument_id and ":" not in instrument_id and provider_id == "mt5_exness":
                with contextlib.suppress(Exception):
                    from app.core.symbols import canonical_asset_code
                    from app.modules.mt5_feed.router import mt5_feed_manager

                    canon_lookup = canonical_asset_code(instrument_id) or instrument_id.upper()
                    cat_entry = mt5_feed_manager._catalog_by_canon.get(canon_lookup)
                    if cat_entry and cat_entry.get("instrument_id"):
                        instrument_id = str(cat_entry["instrument_id"])
            try:
                after_seq = int(parsed.get("after_seq", 0))
                limit = max(1, min(int(parsed.get("limit", 500)), 2000))
            except (TypeError, ValueError):
                with contextlib.suppress(Exception):
                    await ws.send_json(
                        {
                            "type": "resume_response",
                            "status": "error",
                            "error_code": "INVALID_REQUEST",
                            "events": [],
                        }
                    )
                return
            epoch = str(parsed.get("stream_epoch") or "").strip() or None
            res = await self.replay_store.read_since(
                provider_id=provider_id,
                instrument_id=instrument_id,
                after_seq=after_seq,
                stream_epoch=epoch,
                limit=limit,
            )
            with contextlib.suppress(Exception):
                await ws.send_json(
                    {
                        "type": "resume_response",
                        "status": "expired" if res.expired else "ok",
                        "error_code": res.error_code,
                        "provider_id": provider_id,
                        "symbol": raw_symbol or None,
                        "instrument_id": instrument_id,
                        "stream_epoch": epoch,
                        "expired": res.expired,
                        "has_more": res.has_more,
                        "has_gap": res.has_gap,
                        "gap_ranges": [list(g) for g in res.gap_ranges],
                        "oldest_seq": res.oldest_seq,
                        "highest_seq": res.highest_seq,
                        "events": res.events,
                    }
                )
        elif msg_type == "subscribe" and parsed is not None:
            from app.core.symbols import canonical_asset_code

            ch = str(parsed.get("channel") or "").strip().lower()
            channels_list = parsed.get("channels") if isinstance(parsed.get("channels"), list) else []
            raw_sym = str(parsed.get("symbol") or "").strip().upper()
            sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
            has_provider_field = "provider" in parsed
            req_provider = str(parsed.get("provider") or "").strip().lower() if has_provider_field else ""
            req_lane = str(parsed.get("lane") or "").strip().lower()
            async with self._lock:
                if req_lane in ("analytical", "visual"):
                    writer = self._writers.get(ws)
                    if writer is not None:
                        writer.lane = req_lane
                if ch:
                    self._conn_channels.setdefault(ws, set()).add(ch)
                for item in channels_list:
                    c = str(item or "").strip().lower()
                    if c:
                        self._conn_channels.setdefault(ws, set()).add(c)
                if sym:
                    self._conn_market_symbols.setdefault(ws, set()).add(sym)
                    ws_provs = self._conn_market_providers.setdefault(ws, {})
                    if has_provider_field:
                        ws_provs[sym] = req_provider
                    else:
                        ws_provs.setdefault(sym, "")
            if sym:
                with contextlib.suppress(Exception):
                    from app.modules.mt5_feed.router import mt5_feed_manager

                    asyncio.create_task(mt5_feed_manager.subscribe_dom(sym))
                self._notify_control_plane_subs()
            with contextlib.suppress(Exception):
                await ws.send_json({"type": "subscribed", "channel": ch or "all", "symbol": sym or None})
        elif msg_type == "unsubscribe" and parsed is not None:
            from app.core.symbols import canonical_asset_code

            ch = str(parsed.get("channel") or "").strip().lower()
            channels_list = parsed.get("channels") if isinstance(parsed.get("channels"), list) else []
            raw_sym = str(parsed.get("symbol") or "").strip().upper()
            sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
            still_subscribed = False
            async with self._lock:
                if sym and ws in self._conn_market_symbols:
                    self._conn_market_symbols[ws].discard(sym)
                    if ws in self._conn_market_providers:
                        self._conn_market_providers[ws].pop(sym, None)
                    still_subscribed = any(sym in syms for syms in self._conn_market_symbols.values())
                if not sym and ch and ws in self._conn_channels:
                    self._conn_channels[ws].discard(ch)
                if not sym and channels_list and ws in self._conn_channels:
                    for item in channels_list:
                        c = str(item or "").strip().lower()
                        if c:
                            self._conn_channels[ws].discard(c)
            if sym and not still_subscribed:
                with contextlib.suppress(Exception):
                    from app.modules.mt5_feed.router import mt5_feed_manager

                    asyncio.create_task(mt5_feed_manager.unsubscribe_dom(sym))
            if sym:
                self._notify_control_plane_subs()
            with contextlib.suppress(Exception):
                await ws.send_json({"type": "unsubscribed", "channel": ch or "all", "symbol": sym or None})
        elif msg_type == "subscribe_active" and parsed is not None:
            from app.core.symbols import canonical_asset_code

            raw_prov = str(parsed.get("provider_id") or parsed.get("provider") or "").strip().lower()
            raw_sym = str(parsed.get("symbol") or "").strip().upper()
            sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
            inst_id = str(parsed.get("instrument_id") or sym).strip()
            prov = self._resolve_active_provider(raw_prov, sym, inst_id)
            ttl_raw = parsed.get("ttl_sec")
            ttl_sec = max(10.0, min(600.0, float(ttl_raw))) if isinstance(ttl_raw, (int, float)) else 90.0
            if inst_id:
                async with self._lock:
                    self._conn_active_subs.setdefault(ws, {})[(prov, inst_id)] = time.monotonic() + ttl_sec
                    if sym:
                        self._conn_market_symbols.setdefault(ws, set()).add(sym)
                if prov in ("", "auto", "mt5", "mt5_exness"):
                    with contextlib.suppress(Exception):
                        from app.modules.mt5_feed.router import mt5_feed_manager

                        asyncio.create_task(
                            mt5_feed_manager.subscribe_active(
                                sym or inst_id,
                                provider_id=prov or "auto",
                                instrument_id=inst_id,
                                ttl_sec=ttl_sec,
                            )
                        )
                self._notify_control_plane_subs()
            with contextlib.suppress(Exception):
                await ws.send_json(
                    {
                        "type": "active_subscribed",
                        "provider_id": prov or None,
                        "symbol": sym or None,
                        "instrument_id": inst_id or None,
                        "ttl_sec": ttl_sec,
                    }
                )
        elif msg_type == "unsubscribe_active" and parsed is not None:
            from app.core.symbols import canonical_asset_code

            raw_prov = str(parsed.get("provider_id") or parsed.get("provider") or "").strip().lower()
            raw_sym = str(parsed.get("symbol") or "").strip().upper()
            sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
            inst_id = str(parsed.get("instrument_id") or sym).strip()
            prov = self._resolve_active_provider(raw_prov, sym, inst_id)
            if inst_id:
                async with self._lock:
                    ws_map = self._conn_active_subs.get(ws)
                    if ws_map is not None:
                        for p_cand in (prov, raw_prov, "", "auto", "mt5_exness"):
                            ws_map.pop((p_cand, inst_id), None)
                            if sym and sym != inst_id:
                                ws_map.pop((p_cand, sym), None)
                        if not raw_prov or raw_prov == "auto":
                            for k in [key for key in ws_map if key[1] in (inst_id, sym)]:
                                ws_map.pop(k, None)
                if not self.has_active_subscriber(inst_id):
                    with contextlib.suppress(Exception):
                        from app.modules.mt5_feed.router import mt5_feed_manager

                        asyncio.create_task(mt5_feed_manager.unsubscribe_active(sym or inst_id, instrument_id=inst_id))
                self._notify_control_plane_subs()
            with contextlib.suppress(Exception):
                await ws.send_json(
                    {
                        "type": "active_unsubscribed",
                        "provider_id": prov or None,
                        "symbol": sym or None,
                        "instrument_id": inst_id or None,
                    }
                )
        elif msg_type == "active_subscriptions_sync" and parsed is not None:
            from app.core.symbols import canonical_asset_code

            raw_items = parsed.get("subscriptions")
            if not isinstance(raw_items, list):
                raw_items = parsed.get("symbols") or []
            ttl_raw = parsed.get("ttl_sec")
            default_ttl = max(10.0, min(600.0, float(ttl_raw))) if isinstance(ttl_raw, (int, float)) else 90.0
            now_m = time.monotonic()
            new_ws_map: dict[tuple[str, str], float] = {}
            for item in raw_items[:64]:
                if isinstance(item, dict):
                    raw_prov = str(item.get("provider_id") or item.get("provider") or "").strip().lower()
                    raw_sym = str(item.get("symbol") or "").strip().upper()
                    sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
                    inst_id = str(item.get("instrument_id") or sym).strip()
                    it_ttl = item.get("ttl_sec")
                    eff_ttl = max(10.0, min(600.0, float(it_ttl))) if isinstance(it_ttl, (int, float)) else default_ttl
                else:
                    raw_prov = ""
                    raw_sym = str(item or "").strip().upper()
                    sym = (canonical_asset_code(raw_sym) or raw_sym) if raw_sym else ""
                    inst_id = sym
                    eff_ttl = default_ttl
                if inst_id:
                    eff_prov = self._resolve_active_provider(raw_prov, sym, inst_id)
                    new_ws_map[(eff_prov, inst_id)] = now_m + eff_ttl
            async with self._lock:
                self._conn_active_subs[ws] = new_ws_map
                for _prov, key in new_ws_map:
                    canon_k = canonical_asset_code(key) or key
                    if canon_k:
                        self._conn_market_symbols.setdefault(ws, set()).add(canon_k)
            all_active = self.active_priority_subscriptions(now_mono=now_m)
            with contextlib.suppress(Exception):
                from app.modules.mt5_feed.router import mt5_feed_manager

                asyncio.create_task(mt5_feed_manager.sync_active_subscriptions(all_active))
            self._notify_control_plane_subs()
            with contextlib.suppress(Exception):
                await ws.send_json(
                    {
                        "type": "active_subscriptions_synced",
                        "count": len(new_ws_map),
                    }
                )

    async def broadcast_entity_changed(
        self,
        domain: str,
        action: str,
        payload: dict[str, Any],
        version: int = 1,
    ) -> None:
        """Broadcast Zero-Reload entity.changed event to all /ws/account subscribers."""
        await self.broadcast(
            "entity.changed",
            {
                "domain": domain,
                "action": action,
                "payload": payload,
                "version": version,
            },
        )

    async def run_heartbeat_loop(self, ws: WebSocket, interval_sec: float = 15.0) -> None:
        while True:
            await asyncio.sleep(interval_sec)
            ok = await self.send_heartbeat(ws)
            if not ok:
                break

    def active_market_symbols(self) -> set[str]:
        out: set[str] = set()
        for syms in self._conn_market_symbols.values():
            out.update(syms)
        return out

    def has_market_subscriber(self, symbol: str) -> bool:
        from app.core.symbols import canonical_asset_code

        raw = symbol.strip().upper()
        sym = (canonical_asset_code(raw) or raw) if raw else ""
        if not sym:
            return False
        return any(sym in syms for syms in self._conn_market_symbols.values())

    def has_provider_subscriber(self, symbol: str, provider_prefix: str) -> bool:
        from app.core.symbols import canonical_asset_code

        raw = symbol.strip().upper()
        sym = (canonical_asset_code(raw) or raw) if raw else ""
        pref = provider_prefix.strip().lower()
        if not sym or not pref:
            return False
        for ws, syms in self._conn_market_symbols.items():
            if sym not in syms:
                continue
            req = str((self._conn_market_providers.get(ws) or {}).get(sym) or "").strip().lower()
            if req.startswith(pref):
                return True
        return False

    @staticmethod
    def _event_channel(event_type: str) -> str:
        if event_type in ("tick", "tick_batch", "orderbook", "bar_update", "liquidation", "macro_quotes"):
            return "market"
        if event_type in ("breaking_news", "calendar_alert"):
            return "news"
        if event_type in ("quant_signal", "stat_arb_update", "gex_update", "rvol_alert"):
            return "quant"
        if event_type in ("bmap_vessel", "bmap_aircraft", "bmap_event", "bmap_snapshot"):
            return "bmap"
        if event_type in ("ai_chunk", "ai_done", "ai_error"):
            return "ai"
        return "account"

    def _should_deliver(self, ws: WebSocket, event_type: str, data: dict[str, Any]) -> bool:
        channels = self._conn_channels.get(ws)
        evt_ch = self._event_channel(event_type)
        if channels is not None and evt_ch not in channels:
            return False
        if event_type in ("tick", "tick_batch", "orderbook", "bar_update", "liquidation"):
            # Strictly deliver ONLY to clients explicitly subscribed to this symbol (zero all-market flood on /ws/live)
            syms = self._conn_market_symbols.get(ws)
            if not syms:
                return False
            ev_sym = str(data.get("symbol") or data.get("asset_code") or "").strip().upper()
            if not ev_sym or ev_sym not in syms:
                return False
            ev_src = str(data.get("provider") or data.get("source") or "")
            # Strictly isolate MT5 trading bridge ticks (`mt5_live`) from /ws/market views
            # (charts/DOM/ticks must use only Read-Only mt5_exness feeder or direct market WS)
            if channels is not None and ev_src == "mt5_live":
                return False
            # Explicit provider isolation: if client pinned a specific provider for this symbol,
            # never deliver unrelated provider events.
            req_provider = (self._conn_market_providers.get(ws) or {}).get(ev_sym, "")
            if req_provider and req_provider != "auto" and not _provider_matches(ev_src, req_provider):
                return False
        return True

    async def _fanout_local(self, payload: dict[str, Any]) -> None:
        event_type = str(payload.get("type") or "")
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        overflowed_writers: list[_ClientWriter] = []
        legacy_targets: list[WebSocket] = []

        async with self._lock:
            targets = [ws for ws in self._connections if self._should_deliver(ws, event_type, data)]
            if not targets:
                return
            # Serialize payload ONCE via orjson for all recipients
            raw = orjson_dumps_str(payload)
            for ws in targets:
                writer = self._writers.get(ws)
                if writer is not None:
                    ok = writer.enqueue(raw, payload)
                    self._total_enqueued += 1
                    qsize = writer.queue.qsize()
                    if qsize > self._max_queue_depth_seen:
                        self._max_queue_depth_seen = qsize
                    if not ok:
                        overflowed_writers.append(writer)
                else:
                    # Compatibility path for tests inserting mock sockets directly into `_connections`
                    legacy_targets.append(ws)

        # Disconnect overflowed analytical clients asynchronously (never block ingress)
        for writer in overflowed_writers:
            asyncio.create_task(self._disconnect_overflowed_client(writer))

        # Yield one event-loop turn so ready fast writers drain immediately without ever awaiting slow clients
        if targets and not legacy_targets:
            await asyncio.sleep(0)

        if legacy_targets:
            dead: list[WebSocket] = []

            async def _send_legacy(ws: WebSocket) -> None:
                try:
                    send_text = getattr(ws, "send_text", None)
                    if callable(send_text):
                        await asyncio.wait_for(send_text(raw), timeout=_DEFAULT_SEND_TIMEOUT_SEC)
                    else:
                        await asyncio.wait_for(ws.send_json(payload), timeout=_DEFAULT_SEND_TIMEOUT_SEC)
                except Exception:
                    dead.append(ws)
                    with contextlib.suppress(Exception):
                        await ws.close(code=1001)

            await asyncio.gather(*(_send_legacy(ws) for ws in legacy_targets), return_exceptions=True)
            if dead:
                async with self._lock:
                    for ws in dead:
                        self._connections.discard(ws)
                        self._conn_channels.pop(ws, None)
                        self._conn_market_symbols.pop(ws, None)
                        self._conn_market_providers.pop(ws, None)

    async def publish_market_event(
        self,
        event_type: str,
        data: dict[str, Any],
        *,
        symbol: str | None = None,
    ) -> None:
        """Publish a market data event to Redis Data Plane (always when connected) and local WS clients (when present).

        Critical separation of concerns:
        - Independent Market Ingest (:8001) has ZERO local browser WS subscribers. It MUST still publish
          ticks/orderbooks/bars into Redis Pub/Sub via the bounded pipelined queue so Backend (:8000)
          can update its local cache and fan out to browser/Tauri clients.
        - Local WS fanout is skipped when no local subscriber exists, avoiding unnecessary serialization.
        """
        if self._redis is not None and self._redis_connected:
            envelope = {
                "type": event_type,
                "data": data,
                "_origin": self._instance_id,
                "pub_ts_ms": int(time.time() * 1000),
            }
            self._enqueue_redis_publish(orjson_dumps_str(envelope))

        if self._connections and (not symbol or self.has_market_subscriber(symbol)):
            await self._fanout_local({"type": event_type, "data": data})

    async def publish_durable_notice(self, event_type: str, data: dict[str, Any]) -> None:
        """Return only after Redis accepts the notice. Outbox caller retries on failure."""
        if self._redis is None or not self._redis_connected:
            raise ConnectionError("Live notice transport unavailable")
        receivers = await self._redis.publish(self._channel, orjson_dumps_str({
            "type": event_type, "data": data, "_origin": self._instance_id, "pub_ts_ms": int(time.time() * 1000),
        }))
        if not receivers:
            raise ConnectionError("No live notice subscriber")

    async def broadcast(self, event_type: str, data: dict[str, Any]) -> None:
        payload = {"type": event_type, "data": data}
        # Local fanout is non-blocking (bounded per-client queue enqueue) so slow clients
        # NEVER delay Redis publish or ingress!
        if self._connections:
            await self._fanout_local(payload)

        if self._redis is not None and self._redis_connected:
            envelope = {
                "type": event_type,
                "data": data,
                "_origin": self._instance_id,
                "pub_ts_ms": int(time.time() * 1000),
            }
            raw_envelope = orjson_dumps_str(envelope)
            if event_type in ("tick", "tick_batch", "orderbook", "bar_update"):
                # Bounded pipelined publisher queue: zero unbounded task spawning, zero silent drops
                self._enqueue_redis_publish(raw_envelope)
            else:
                try:
                    await self._redis.publish(self._channel, raw_envelope)
                    self._redis_publish_sent += 1
                except Exception as exc:
                    self._redis_publish_errors += 1
                    logger.warning("ws_hub: Redis publish failed (%s)", exc)


ws_hub = LiveWebSocketHub()
