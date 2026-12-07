"""Bidirectional Redis Control Plane between Backend (:8000) and Independent Market Ingest (:8001).

Separates control plane (`terminal:market:control`) from high-throughput data plane (`terminal:live`):
1. Distributed Active Subscription & DOM Registry:
   - Each Backend instance maintains a TTL lease key `ht:md:lease:<instance_id>` (EX=30s, heartbeat every 10s)
     containing its reference-counted active symbol subscriptions and DOM symbol subscriptions.
   - Ingest aggregates all live instance leases via non-blocking `SCAN`, computes distributed refcounts,
     and syncs active hot-lane + DOM subscriptions to the connected MT5 Feeder.
   - Automatic crash/restart recovery: expired leases are pruned on the next reconciliation tick.
2. Ingest Status & Catalog Mirror:
   - Ingest publishes live `mt5_feed_manager.get_status()` to `ht:md:ingest:status` (EX=15s) every 2s
     and on connect/disconnect, so Backend, Ops API, Watchdog, and UI see real Ingest state.
3. Correlated Distributed RPC Bridge (`get_history`, `get_quotes`):
   - Backend forwards MT5 history/quote RPCs to Ingest with correlation `req_id`, timeouts, and cancellation.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

from app.core.orjson_response import orjson_dumps_str

logger = logging.getLogger(__name__)

CONTROL_CHANNEL = "terminal:market:control"
LEASE_KEY_PREFIX = "ht:md:lease:"
INGEST_STATUS_KEY = "ht:md:ingest:status"
INGEST_CATALOG_KEY = "ht:md:ingest:catalog"

LEASE_TTL_SEC = 30
LEASE_HEARTBEAT_SEC = 10.0
STATUS_PUBLISH_SEC = 2.0
STATUS_TTL_SEC = 15
MAX_INFLIGHT_RPC = 128


class MarketControlPlane:
    """Distributed Redis Control Plane supporting both `backend` and `ingest` roles."""

    def __init__(self) -> None:
        self._instance_id: str = uuid.uuid4().hex[:12]
        self._role: str = "backend"  # "backend" | "ingest"
        self._redis: Any = None
        self._pubsub: Any = None
        self._redis_url: str = ""
        self._running: bool = False

        self._listener_task: asyncio.Task[None] | None = None
        self._heartbeat_task: asyncio.Task[None] | None = None

        # Local Backend subscription state (published to Redis lease)
        self._local_active: dict[str, dict[str, Any]] = {}
        self._local_dom: set[str] = set()

        # Distributed aggregated state (maintained on Ingest, mirrored on Backend)
        self._distributed_active: dict[str, dict[str, Any]] = {}
        self._distributed_active_refcounts: dict[str, int] = {}
        self._distributed_dom_refcounts: dict[str, int] = {}

        # Remote Ingest status cache (on Backend)
        self._remote_ingest_status: dict[str, Any] | None = None
        self._remote_ingest_status_ts: float = 0.0

        # Correlated RPC futures (Backend -> Ingest)
        self._pending_rpc: dict[str, asyncio.Future[dict[str, Any]]] = {}

        # Callbacks wired by mt5_feed_manager
        self._on_distributed_subs: Callable[
            [dict[str, dict[str, Any]], dict[str, int]], Awaitable[None]
        ] | None = None
        self._get_ingest_status: Callable[[], dict[str, Any]] | None = None
        self._handle_rpc: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None = None

        # Telemetry counters
        self.control_messages_sent: int = 0
        self.control_messages_received: int = 0
        self.rpc_requests_sent: int = 0
        self.rpc_requests_handled: int = 0
        self.rpc_timeouts: int = 0
        self.lease_reconciles: int = 0

    @property
    def instance_id(self) -> str:
        return self._instance_id

    @property
    def role(self) -> str:
        return self._role

    @property
    def is_connected(self) -> bool:
        return self._running and self._redis is not None

    def configure_callbacks(
        self,
        *,
        on_distributed_subs: Callable[[dict[str, dict[str, Any]], dict[str, int]], Awaitable[None]] | None = None,
        get_ingest_status: Callable[[], dict[str, Any]] | None = None,
        handle_rpc: Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
    ) -> None:
        if on_distributed_subs is not None:
            self._on_distributed_subs = on_distributed_subs
        if get_ingest_status is not None:
            self._get_ingest_status = get_ingest_status
        if handle_rpc is not None:
            self._handle_rpc = handle_rpc

    async def start(self, redis_url: str, *, role: str = "backend", redis_client: Any = None) -> None:
        """Start the control plane. Accepts an injected `redis_client` for deterministic testing."""
        if self._running:
            return
        self._role = role
        self._redis_url = redis_url
        try:
            if redis_client is not None:
                client = redis_client
            else:
                if not redis_url:
                    return
                import redis.asyncio as aioredis

                client = aioredis.from_url(redis_url, decode_responses=True, socket_connect_timeout=2.0)
                await client.ping()

            pubsub = client.pubsub()
            await pubsub.subscribe(CONTROL_CHANNEL)
            self._redis = client
            self._pubsub = pubsub
            self._running = True
            self._listener_task = asyncio.create_task(self._listen_control())
            self._heartbeat_task = asyncio.create_task(self._heartbeat_loop())

            if role == "ingest":
                await self.reconcile_distributed_subscriptions()
                await self.publish_ingest_status_now()
            else:
                await self.refresh_remote_ingest_status()
            logger.info("market_control_plane: started role=%s instance=%s", role, self._instance_id)
        except Exception as exc:  # noqa: BLE001
            self._running = False
            self._redis = None
            self._pubsub = None
            logger.warning("market_control_plane: Redis unavailable (%s); running in local mode", exc)

    async def stop(self) -> None:
        self._running = False
        for task in (self._heartbeat_task, self._listener_task):
            if task is not None:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        self._heartbeat_task = None
        self._listener_task = None

        # Clean up our lease key immediately on graceful shutdown so Ingest prunes promptly
        if self._redis is not None and self._role == "backend":
            with contextlib.suppress(Exception):
                await self._redis.delete(f"{LEASE_KEY_PREFIX}{self._instance_id}")
                await self._publish_control({"op": "subs_changed", "reason": "backend_shutdown"})

        for req_id, fut in list(self._pending_rpc.items()):
            if not fut.done():
                fut.set_result({"ok": False, "error": "control_plane_stopped"})
            self._pending_rpc.pop(req_id, None)

        if self._pubsub is not None:
            with contextlib.suppress(Exception):
                await self._pubsub.unsubscribe(CONTROL_CHANNEL)
                await self._pubsub.close()
            self._pubsub = None
        if self._redis is not None and self._redis_url:
            with contextlib.suppress(Exception):
                await self._redis.aclose()
        self._redis = None

    async def _publish_control(self, payload: dict[str, Any]) -> bool:
        if self._redis is None or not self._running:
            return False
        msg = {**payload, "_origin": self._instance_id, "ts_utc_ms": int(time.time() * 1000)}
        try:
            await self._redis.publish(CONTROL_CHANNEL, orjson_dumps_str(msg))
            self.control_messages_sent += 1
            return True
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_control_plane: publish failed: %s", exc)
            return False

    # ------------------------------------------------------------------
    # Backend -> Redis: Lease publication for Active & DOM subscriptions
    # ------------------------------------------------------------------

    async def sync_local_subscriptions(
        self,
        active_subs: dict[str, dict[str, Any]] | list[dict[str, Any]],
        dom_symbols: set[str],
    ) -> None:
        """Update this Backend instance's lease in Redis and notify Ingest."""
        if isinstance(active_subs, list):
            normalized: dict[str, dict[str, Any]] = {}
            for item in active_subs:
                if isinstance(item, dict):
                    k = str(item.get("instrument_id") or item.get("symbol") or "").strip()
                    if k:
                        normalized[k] = dict(item)
            self._local_active = normalized
        else:
            self._local_active = {k: dict(v) for k, v in active_subs.items()}
        self._local_dom = set(dom_symbols)
        if self._redis is None or not self._running:
            return
        lease_key = f"{LEASE_KEY_PREFIX}{self._instance_id}"
        lease_doc = {
            "instance_id": self._instance_id,
            "role": self._role,
            "updated_at_ms": int(time.time() * 1000),
            "active": self._local_active,
            "dom": sorted(self._local_dom),
        }
        try:
            await self._redis.set(lease_key, orjson_dumps_str(lease_doc), ex=LEASE_TTL_SEC)
            await self._publish_control({"op": "subs_changed"})
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_control_plane: lease write failed: %s", exc)

    # ------------------------------------------------------------------
    # Ingest: Aggregate all live leases -> distributed refcounts
    # ------------------------------------------------------------------

    async def _scan_lease_keys(self) -> list[str]:
        if self._redis is None:
            return []
        keys: list[str] = []
        cursor: Any = 0
        for _ in range(32):
            cursor, batch = await self._redis.scan(cursor=cursor, match=f"{LEASE_KEY_PREFIX}*", count=100)
            if batch:
                keys.extend(str(k) for k in batch)
            if not cursor or str(cursor) == "0":
                break
        return keys

    async def reconcile_distributed_subscriptions(self) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
        """Aggregate all live Backend leases into merged active subscriptions and DOM refcounts."""
        if self._redis is None or not self._running:
            return self._distributed_active, self._distributed_dom_refcounts
        try:
            keys = await self._scan_lease_keys()
            merged_active: dict[str, dict[str, Any]] = {}
            active_counts: dict[str, int] = {}
            dom_counts: dict[str, int] = {}

            if keys:
                raw_vals = await self._redis.mget(keys)
                for raw in raw_vals:
                    if not raw or not isinstance(raw, str):
                        continue
                    try:
                        doc = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(doc, dict):
                        continue
                    act = doc.get("active")
                    if isinstance(act, dict):
                        for k, entry in act.items():
                            if isinstance(entry, dict):
                                merged_active[k] = entry
                                active_counts[k] = active_counts.get(k, 0) + 1
                    dom_list = doc.get("dom")
                    if isinstance(dom_list, list):
                        for sym in dom_list:
                            s = str(sym or "").strip().upper()
                            if s:
                                dom_counts[s] = dom_counts.get(s, 0) + 1

            self._distributed_active = merged_active
            self._distributed_active_refcounts = active_counts
            self._distributed_dom_refcounts = dom_counts
            self.lease_reconciles += 1

            if self._on_distributed_subs is not None:
                await self._on_distributed_subs(merged_active, dom_counts)
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_control_plane: reconcile failed: %s", exc)
        return self._distributed_active, self._distributed_dom_refcounts

    def get_dom_refcount(self, symbol: str) -> int:
        return int(self._distributed_dom_refcounts.get(symbol.strip().upper(), 0))

    def get_active_refcount(self, key: str) -> int:
        return int(self._distributed_active_refcounts.get(key.strip(), 0))

    # ------------------------------------------------------------------
    # Ingest -> Redis -> Backend: Live Status & Catalog Mirror
    # ------------------------------------------------------------------

    async def publish_ingest_status_now(self) -> None:
        if self._role != "ingest" or self._redis is None or not self._running:
            return
        if self._get_ingest_status is None:
            return
        try:
            status_doc = self._get_ingest_status()
            status_doc["ingest_instance_id"] = self._instance_id
            status_doc["published_at_utc_ms"] = int(time.time() * 1000)
            raw = orjson_dumps_str(status_doc)
            await self._redis.set(INGEST_STATUS_KEY, raw, ex=STATUS_TTL_SEC)
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_control_plane: status publish failed: %s", exc)

    async def refresh_remote_ingest_status(self) -> dict[str, Any] | None:
        if self._redis is None or not self._running:
            return self._remote_ingest_status
        try:
            raw = await self._redis.get(INGEST_STATUS_KEY)
            if isinstance(raw, str) and raw:
                doc = json.loads(raw)
                if isinstance(doc, dict):
                    self._remote_ingest_status = doc
                    self._remote_ingest_status_ts = time.monotonic()
                    return doc
            else:
                self._remote_ingest_status = None
                self._remote_ingest_status_ts = time.monotonic()
        except Exception as exc:  # noqa: BLE001
            logger.debug("market_control_plane: status fetch failed: %s", exc)
        return self._remote_ingest_status

    def get_cached_remote_ingest_status(self, max_age_sec: float = 15.0) -> dict[str, Any] | None:
        if self._remote_ingest_status is None:
            return None
        if (time.monotonic() - self._remote_ingest_status_ts) > max_age_sec:
            return None
        return self._remote_ingest_status

    # ------------------------------------------------------------------
    # Backend -> Ingest: Correlated RPC (`get_history`, `get_quotes`)
    # ------------------------------------------------------------------

    async def rpc_call(self, method: str, params: dict[str, Any], *, timeout: float = 5.0) -> dict[str, Any]:
        """Execute a correlated RPC on Ingest via Redis Control Plane."""
        if self._redis is None or not self._running:
            return {"ok": False, "error": "control_plane_unavailable"}
        if len(self._pending_rpc) >= MAX_INFLIGHT_RPC:
            return {"ok": False, "error": "rpc_queue_full"}

        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpc[req_id] = fut
        self.rpc_requests_sent += 1

        try:
            sent = await self._publish_control(
                {
                    "op": "rpc_request",
                    "req_id": req_id,
                    "caller": self._instance_id,
                    "method": method,
                    "params": params,
                }
            )
            if not sent:
                return {"ok": False, "error": "control_publish_failed"}
            return await asyncio.wait_for(fut, timeout=timeout)
        except TimeoutError:
            self.rpc_timeouts += 1
            return {"ok": False, "error": "rpc_timeout"}
        except asyncio.CancelledError:
            raise
        finally:
            self._pending_rpc.pop(req_id, None)

    # ------------------------------------------------------------------
    # Control Plane Listener & Heartbeat Loops
    # ------------------------------------------------------------------

    async def _listen_control(self) -> None:
        while self._running:
            if self._pubsub is None:
                await asyncio.sleep(1.0)
                continue
            try:
                async for message in self._pubsub.listen():
                    if not self._running:
                        break
                    if message.get("type") != "message":
                        continue
                    raw = message.get("data")
                    if not isinstance(raw, str):
                        continue
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(msg, dict) or msg.get("_origin") == self._instance_id:
                        continue
                    self.control_messages_received += 1
                    await self._dispatch_control_msg(msg)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("market_control_plane: listener error (%s); retrying in 2s", exc)
                await asyncio.sleep(2.0)

    async def _dispatch_control_msg(self, msg: dict[str, Any]) -> None:
        op = str(msg.get("op") or "")
        if op == "subs_changed" and self._role == "ingest":
            await self.reconcile_distributed_subscriptions()
        elif op == "rpc_request" and self._role == "ingest" and self._handle_rpc is not None:
            req_id = str(msg.get("req_id") or "")
            caller = str(msg.get("caller") or "")
            method = str(msg.get("method") or "")
            params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
            if not req_id or not caller or not method:
                return
            self.rpc_requests_handled += 1
            asyncio.create_task(self._execute_and_reply_rpc(req_id, caller, method, params))
        elif op == "rpc_reply":
            if msg.get("target") != self._instance_id:
                return
            req_id = str(msg.get("req_id") or "")
            fut = self._pending_rpc.get(req_id)
            if fut is not None and not fut.done():
                fut.set_result(msg)

    async def _execute_and_reply_rpc(
        self, req_id: str, caller: str, method: str, params: dict[str, Any]
    ) -> None:
        assert self._handle_rpc is not None
        try:
            res = await self._handle_rpc(method, params)
            await self._publish_control(
                {
                    "op": "rpc_reply",
                    "req_id": req_id,
                    "target": caller,
                    "ok": True,
                    "result": res,
                }
            )
        except Exception as exc:  # noqa: BLE001
            await self._publish_control(
                {
                    "op": "rpc_reply",
                    "req_id": req_id,
                    "target": caller,
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                }
            )

    async def _heartbeat_loop(self) -> None:
        last_lease_at = 0.0
        last_status_at = 0.0
        while self._running:
            try:
                now = time.monotonic()
                if self._role == "ingest":
                    if now - last_status_at >= STATUS_PUBLISH_SEC:
                        await self.publish_ingest_status_now()
                        last_status_at = now
                    if now - last_lease_at >= LEASE_HEARTBEAT_SEC:
                        await self.reconcile_distributed_subscriptions()
                        last_lease_at = now
                else:
                    if now - last_lease_at >= LEASE_HEARTBEAT_SEC:
                        if self._local_active or self._local_dom:
                            await self.sync_local_subscriptions(self._local_active, self._local_dom)
                        last_lease_at = now
                    if now - last_status_at >= STATUS_PUBLISH_SEC:
                        await self.refresh_remote_ingest_status()
                        last_status_at = now
                await asyncio.sleep(1.0)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.debug("market_control_plane: heartbeat error: %s", exc)
                await asyncio.sleep(2.0)

    def get_distributed_active(self) -> dict[str, dict[str, Any]]:
        return {k: dict(v) for k, v in self._distributed_active.items()}

    def get_distributed_dom_refcounts(self) -> dict[str, int]:
        return dict(self._distributed_dom_refcounts)

    def get_diagnostics(self) -> dict[str, Any]:
        return {
            "role": self._role,
            "instance_id": self._instance_id,
            "connected": self.is_connected,
            "control_channel": CONTROL_CHANNEL,
            "local_active_count": len(self._local_active),
            "local_dom_count": len(self._local_dom),
            "distributed_active_count": len(self._distributed_active),
            "distributed_dom_count": len(self._distributed_dom_refcounts),
            "control_messages_sent": self.control_messages_sent,
            "control_messages_received": self.control_messages_received,
            "rpc_requests_sent": self.rpc_requests_sent,
            "rpc_requests_handled": self.rpc_requests_handled,
            "rpc_timeouts": self.rpc_timeouts,
            "lease_reconciles": self.lease_reconciles,
            "has_remote_ingest_status": self.get_cached_remote_ingest_status() is not None,
        }

    def get_metrics(self) -> dict[str, Any]:
        return self.get_diagnostics()


market_control_plane = MarketControlPlane()
