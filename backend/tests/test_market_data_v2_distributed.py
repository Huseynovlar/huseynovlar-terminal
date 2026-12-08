"""Comprehensive Distributed Market Data V2 Regression & Integration Tests.

Covers:
1. Two independent hubs (Ingest with 0 local subscribers + Backend with WS clients) over a shared
   Redis Pub/Sub bus: ticks/orderbooks/bars flow Ingest -> Redis -> Backend WS clients + Backend
   `market_ws_hub` cache sync, with zero Redis publish loops.
2. Distributed Redis Control Plane (`terminal:market:control`):
   - Multi-instance active & DOM subscription refcounting.
   - Automatic cleanup on TTL lease expiration.
   - Ingest status mirroring to Backend (`via_redis_control_plane=True`).
   - Correlated `get_quotes` / `get_bars` RPC forwarding Backend -> Ingest -> Backend.
3. Replay/Recovery isolation from live latency histograms + signed negative clock skew preservation.
4. ShadowParityReporter post-warmup gating (pre-handshake ticks ignored, 0 false missing, interval
   vs cumulative post-warmup parity).
5. Native Primary mode skipping redundant Python capture (`native_primary_python_poll_skipped`).
6. Bounded Redis publish queue backpressure & explicit drop counter.
"""

from __future__ import annotations

import asyncio
import contextlib
import fnmatch
import sys
import time
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402
from mt5_feeder.shadow_report import ShadowParityReporter  # noqa: E402

from app.core.market_control_plane import MarketControlPlane  # noqa: E402
from app.core.market_ws_hub import market_ws_hub  # noqa: E402
from app.core.ws_hub import LiveWebSocketHub  # noqa: E402
from app.modules.mt5_feed.router import MT5FeedManager  # noqa: E402

# ---------------------------------------------------------------------------
# Deterministic In-Memory Async Redis Bus (supports Pub/Sub, KV+TTL, SCAN, Pipeline)
# ---------------------------------------------------------------------------


class _FakePubSub:
    def __init__(self, bus: _FakeRedisBus) -> None:
        self._bus = bus
        self._channels: set[str] = set()
        self._queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._closed = False

    async def subscribe(self, channel: str) -> None:
        self._channels.add(channel)
        self._bus._subscribers.setdefault(channel, set()).add(self)

    async def unsubscribe(self, channel: str) -> None:
        self._channels.discard(channel)
        subs = self._bus._subscribers.get(channel)
        if subs is not None:
            subs.discard(self)

    async def close(self) -> None:
        self._closed = True
        for ch in list(self._channels):
            await self.unsubscribe(ch)
        with contextlib.suppress(asyncio.QueueFull):
            self._queue.put_nowait(None)

    async def listen(self):
        while not self._closed:
            msg = await self._queue.get()
            if msg is None:
                break
            yield msg


class _FakePipeline:
    def __init__(self, bus: _FakeRedisBus) -> None:
        self._bus = bus
        self._ops: list[tuple[str, str]] = []

    async def __aenter__(self) -> _FakePipeline:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        return None

    def publish(self, channel: str, data: str) -> None:
        self._ops.append((channel, data))

    async def execute(self) -> list[int]:
        results: list[int] = []
        for ch, data in self._ops:
            results.append(await self._bus.publish(ch, data))
        self._ops.clear()
        return results


class _FakeRedisBus:
    def __init__(self) -> None:
        self._kv: dict[str, tuple[str, float | None]] = {}
        self._subscribers: dict[str, set[_FakePubSub]] = {}
        self.published_count: dict[str, int] = {}

    def _prune_expired(self, key: str) -> None:
        entry = self._kv.get(key)
        if entry is not None and entry[1] is not None and time.monotonic() >= entry[1]:
            self._kv.pop(key, None)

    async def ping(self) -> bool:
        return True

    def pubsub(self) -> _FakePubSub:
        return _FakePubSub(self)

    def pipeline(self, transaction: bool = False) -> _FakePipeline:  # noqa: ARG002
        return _FakePipeline(self)

    async def publish(self, channel: str, data: str) -> int:
        self.published_count[channel] = self.published_count.get(channel, 0) + 1
        subs = list(self._subscribers.get(channel, set()))
        for sub in subs:
            if not sub._closed:
                sub._queue.put_nowait({"type": "message", "channel": channel, "data": data})
        return len(subs)

    async def set(self, key: str, value: str, ex: int | None = None) -> bool:
        exp = (time.monotonic() + float(ex)) if ex is not None else None
        self._kv[key] = (value, exp)
        return True

    async def get(self, key: str) -> str | None:
        self._prune_expired(key)
        entry = self._kv.get(key)
        return entry[0] if entry is not None else None

    async def delete(self, key: str) -> int:
        return 1 if self._kv.pop(key, None) is not None else 0

    async def scan(self, cursor: int = 0, match: str = "*", count: int = 100) -> tuple[int, list[str]]:  # noqa: ARG002
        for k in list(self._kv.keys()):
            self._prune_expired(k)
        matched = [k for k in self._kv if fnmatch.fnmatch(k, match)]
        return 0, matched

    async def mget(self, keys: list[str]) -> list[str | None]:
        out: list[str | None] = []
        for k in keys:
            self._prune_expired(k)
            entry = self._kv.get(k)
            out.append(entry[0] if entry is not None else None)
        return out

    def expire_key_now(self, key: str) -> None:
        """Deterministically expire a lease key for TTL expiry tests."""
        self._kv.pop(key, None)


class _FakeClientWS:
    def __init__(self) -> None:
        self.accepted = False
        self.closed = False
        self.sent: list[str] = []
        self.sent_json: list[dict[str, Any]] = []

    async def accept(self) -> None:
        self.accepted = True

    async def send_text(self, text: str) -> None:
        self.sent.append(text)

    async def send_json(self, obj: dict[str, Any]) -> None:
        self.sent_json.append(obj)

    async def close(self, code: int = 1000, reason: str = "") -> None:  # noqa: ARG002
        self.closed = True


# ---------------------------------------------------------------------------
# 1. Two Independent Hubs (Ingest 0 local subs -> Redis -> Backend WS + Cache Sync)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ingest_publishes_with_zero_local_subs_and_backend_syncs_cache() -> None:
    bus = _FakeRedisBus()
    ingest_hub = LiveWebSocketHub(channel="terminal:live:test1")
    backend_hub = LiveWebSocketHub(channel="terminal:live:test1")

    await ingest_hub.start_redis_bridge("redis://inmemory", redis_client=bus)
    await backend_hub.start_redis_bridge("redis://inmemory", redis_client=bus)

    client_ws = _FakeClientWS()
    await backend_hub.connect(client_ws, send_welcome=False, channels={"market"})
    await backend_hub.handle_client_message(
        client_ws,
        '{"type":"subscribe","channel":"market","symbol":"XAUUSD","provider":"mt5_exness"}',
    )

    # Ingest has ZERO local subscribers!
    assert ingest_hub.connection_count == 0
    assert not ingest_hub.has_market_subscriber("XAUUSD")

    now_ms = int(time.time() * 1000)
    tick_payload = {
        "symbol": "XAUUSD",
        "bid": 2742.50,
        "ask": 2742.80,
        "price": 2742.65,
        "provider": "mt5_exness",
        "source": "mt5_exness",
        "instrument_id": "mt5_exness:default:standard:XAUUSDm",
        "ts_ms": now_ms,
        "source_time_utc_ms": now_ms,
        "received_time_utc_ms": now_ms,
        "seq": 101,
    }
    ob_payload = {
        "symbol": "XAUUSD",
        "bids": [[2742.50, 1.0]],
        "asks": [[2742.80, 1.0]],
        "best_bid": 2742.50,
        "best_ask": 2742.80,
        "spread": 0.30,
        "depth_mode": "L1",
        "provider": "mt5_exness",
        "source": "mt5_exness",
        "instrument_id": "mt5_exness:default:standard:XAUUSDm",
        "ts_ms": now_ms,
    }

    await ingest_hub.publish_market_event("tick", tick_payload, symbol="XAUUSD")
    await ingest_hub.publish_market_event("orderbook", ob_payload, symbol="XAUUSD")

    # Wait briefly for pipelined publisher -> bus -> backend listener -> client writer
    for _ in range(40):
        if len(client_ws.sent) >= 2:
            break
        await asyncio.sleep(0.01)

    try:
        assert len(client_ws.sent) >= 2
        assert ingest_hub.get_metrics()["redis_publish_sent"] >= 2
        assert ingest_hub.get_metrics()["redis_publish_dropped"] == 0
        # Zero Redis loop: backend did NOT re-publish back to Redis
        assert backend_hub.get_metrics()["redis_publish_sent"] == 0
        assert backend_hub.get_metrics()["redis_remote_cache_synced"] >= 2
        # Backend local market_ws_hub cache was updated!
        cached_ob = market_ws_hub._orderbook_cache.get("XAUUSD")
        assert cached_ob is not None
        assert cached_ob["best_bid"] == pytest.approx(2742.50)
    finally:
        await backend_hub.disconnect(client_ws)
        await ingest_hub.stop_redis_bridge()
        await backend_hub.stop_redis_bridge()


# ---------------------------------------------------------------------------
# 2. Distributed Control Plane: Refcounting, TTL Lease Expiry, Status Mirror, RPC
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_distributed_control_plane_refcount_ttl_status_and_rpc() -> None:
    bus = _FakeRedisBus()
    ingest_cp = MarketControlPlane()
    backend1_cp = MarketControlPlane()
    backend2_cp = MarketControlPlane()

    applied_subs: list[tuple[dict[str, dict[str, Any]], dict[str, int]]] = []

    async def _on_subs(active: dict[str, dict[str, Any]], dom_refcounts: dict[str, int]) -> None:
        applied_subs.append((dict(active), dict(dom_refcounts)))

    async def _handle_rpc(method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "get_quotes":
            return {"quotes": {s: {"bid": 1.1050, "ask": 1.1052} for s in params.get("symbols", [])}}
        return {"error": "unknown"}

    ingest_cp.configure_callbacks(
        on_distributed_subs=_on_subs,
        get_ingest_status=lambda: {
            "provider": "mt5_exness",
            "connected": True,
            "fresh": True,
            "active_priority_count": len(ingest_cp.get_distributed_active()),
            "msg_per_sec": 42.5,
        },
        handle_rpc=_handle_rpc,
    )

    await ingest_cp.start("redis://inmemory", role="ingest", redis_client=bus)
    await backend1_cp.start("redis://inmemory", role="backend", redis_client=bus)
    await backend2_cp.start("redis://inmemory", role="backend", redis_client=bus)

    try:
        # Both backends subscribe to XAUUSD; only backend1 subscribes to EURUSD
        await backend1_cp.sync_local_subscriptions(
            [{"provider_id": "mt5_exness", "symbol": "XAUUSD", "instrument_id": "XAUUSD"}],
            {"XAUUSD", "EURUSD"},
        )
        await backend2_cp.sync_local_subscriptions(
            [{"provider_id": "mt5_exness", "symbol": "XAUUSD", "instrument_id": "XAUUSD"}],
            {"XAUUSD"},
        )
        await asyncio.sleep(0.05)

        assert ingest_cp.get_dom_refcount("XAUUSD") == 2
        assert ingest_cp.get_dom_refcount("EURUSD") == 1
        assert ingest_cp.get_active_refcount("XAUUSD") == 2

        # Backend 1 unsubscribes XAUUSD -> refcount drops to 1 (still kept!)
        await backend1_cp.sync_local_subscriptions([], {"EURUSD"})
        await asyncio.sleep(0.05)
        assert ingest_cp.get_dom_refcount("XAUUSD") == 1
        assert ingest_cp.get_active_refcount("XAUUSD") == 1

        # Simulate TTL lease expiration of Backend 2 crash -> reconcile cleans up XAUUSD to 0
        bus.expire_key_now(f"ht:md:lease:{backend2_cp.instance_id}")
        await ingest_cp.reconcile_distributed_subscriptions()
        assert ingest_cp.get_dom_refcount("XAUUSD") == 0
        assert ingest_cp.get_active_refcount("XAUUSD") == 0

        # Ingest status mirror -> Backend reads live connected=True
        await ingest_cp.publish_ingest_status_now()
        await asyncio.sleep(0.05)
        mirrored = backend1_cp.get_cached_remote_ingest_status()
        assert mirrored is not None
        assert mirrored["connected"] is True
        assert mirrored["msg_per_sec"] == pytest.approx(42.5)

        # Correlated RPC Backend -> Ingest -> Backend
        rpc_res = await backend1_cp.rpc_call("get_quotes", {"symbols": ["EURUSD"]}, timeout=2.0)
        assert rpc_res is not None
        assert rpc_res["ok"] is True
        assert rpc_res["result"]["quotes"]["EURUSD"]["bid"] == pytest.approx(1.1050)
    finally:
        await backend1_cp.stop()
        await backend2_cp.stop()
        await ingest_cp.stop()


# ---------------------------------------------------------------------------
# 3. Replay/Recovery Isolation & Signed Negative Clock Skew Preservation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_replay_isolated_from_live_latency_and_clock_skew_not_clamped() -> None:
    mgr = MT5FeedManager()
    now_ms = int(time.time() * 1000)

    # 1) Replay batch (capture_time 10s ago) must ONLY populate replay_ingest_latency
    replay_msg = {
        "type": "tick_batch",
        "schema_version": 2,
        "feed_id": "main-exness",
        "stream_epoch": "ep-test-1",
        "instrument_id": "mt5_exness:default:standard:XAUUSDm",
        "provider_id": "mt5_exness",
        "broker_symbol": "XAUUSDm",
        "first_seq": 1,
        "is_replay": True,
        "events": [
            {
                "seq": 1,
                "bid": 2740.0,
                "ask": 2740.3,
                "source_time_ms_raw": now_ms - 10_000,
                "source_time_utc_ms": now_ms - 10_000,
                "capture_time_utc_ms": now_ms - 9_500,
            }
        ],
    }
    await mgr._handle_v2_tick_batch(replay_msg, now_ms)
    st1 = mgr.get_status(local_only=True)
    assert st1["replay_ingest_latency"]["samples"] == 1
    assert st1["latency_samples"] == 0
    assert st1["active_ingest_latency"]["samples"] == 0
    assert st1["background_ingest_latency"]["samples"] == 0

    # 2) Live tick with negative clock skew (-45 ms) must NOT be clamped to 0.0
    live_skew_msg = {
        "type": "tick_batch",
        "schema_version": 2,
        "feed_id": "main-exness",
        "stream_epoch": "ep-test-1",
        "instrument_id": "mt5_exness:default:standard:XAUUSDm",
        "provider_id": "mt5_exness",
        "broker_symbol": "XAUUSDm",
        "first_seq": 2,
        "events": [
            {
                "seq": 2,
                "bid": 2741.0,
                "ask": 2741.3,
                "source_time_ms_raw": now_ms + 45,
                "source_time_utc_ms": now_ms + 45,
                "capture_time_utc_ms": now_ms + 45,
            }
        ],
    }
    await mgr._handle_v2_tick_batch(live_skew_msg, now_ms)
    st2 = mgr.get_status(local_only=True)
    assert st2["latency_samples"] == 1
    assert st2["latency_p50_ms"] == pytest.approx(-45.0)


# ---------------------------------------------------------------------------
# 4. Shadow Comparator Post-Warmup Parity (Eliminates Frozen Missing=1759)
# ---------------------------------------------------------------------------


def test_shadow_comparator_excludes_pre_handshake_ticks_and_reports_interval_parity() -> None:
    reporter = ShadowParityReporter(warmup_sec=2.0, edge_guard_ms=500)
    t0 = 1_700_000_000_000

    # 500 Python-only ticks BEFORE Native handshake completes (must be ignored, NOT frozen in missing)
    for i in range(500):
        reporter.record_python_frame(
            {
                "type": "tick_batch",
                "broker_symbol": "XAUUSDm",
                "instrument_id": "mt5_exness:default:standard:XAUUSDm",
                "events": [
                    {
                        "seq": i + 1,
                        "bid": 2700.0 + i * 0.01,
                        "ask": 2700.2 + i * 0.01,
                        "source_time_ms_raw": t0 + i * 10,
                        "source_time_utc_ms": t0 + i * 10,
                        "capture_time_utc_ms": t0 + i * 10 + 5,
                    }
                ],
            }
        )

    # Native handshake + catalog completes at t0 + 10_000ms; warmup ends at t0 + 12_000ms
    ready_ms = t0 + 10_000
    reporter.mark_native_ready(ready_ms)

    # 20 identical ticks on BOTH Python & Native after warmup (t0 + 12_500 .. t0 + 14_400)
    for i in range(20):
        ts = ready_ms + 2_500 + i * 100
        ev = {
            "seq": 600 + i,
            "bid": 2750.0 + i * 0.1,
            "ask": 2750.2 + i * 0.1,
            "source_time_ms_raw": ts,
            "source_time_utc_ms": ts,
            "capture_time_utc_ms": ts + 4,
        }
        frame = {
            "type": "tick_batch",
            "broker_symbol": "XAUUSDm",
            "instrument_id": "mt5_exness:default:standard:XAUUSDm",
            "events": [ev],
        }
        reporter.record_python_frame(frame)
        reporter.record_native_frame(frame)

    rep = reporter.build_structured_report(advance_interval=True)
    assert rep["warmup_complete"] is True
    assert rep["pre_warmup_ignored_python"] >= 500
    assert rep["missing_ticks"] == 0
    assert rep["extra_ticks"] == 0
    assert rep["matched_ticks"] > 0
    assert rep["interval_parity"]["missing_ticks"] == 0
    assert rep["interval_parity"]["parity_pct"] == pytest.approx(100.0)
    assert rep["cumulative_post_warmup_parity"]["missing_ticks"] == 0


# ---------------------------------------------------------------------------
# 5. Native Primary Mode Skips Redundant Python Capture
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_native_primary_mode_skips_python_capture_loop() -> None:
    class _SpyAdapter:
        def __init__(self) -> None:
            self.copy_calls = 0

        def copy_ticks_range_raw(self, *_args: Any, **_kwargs: Any) -> list[dict[str, Any]]:
            self.copy_calls += 1
            return []

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:8001/ws/mt5-feed",
        api_key="test-key",
        extra_symbols=["XAUUSDm"],
        capture_mode="native",
        market_data_v2_enabled=True,
        use_ipc_owner_thread=False,
    )
    adapter = _SpyAdapter()
    feeder = MT5MarketFeeder(cfg, adapter=adapter)
    assert feeder.source_controller is not None
    # Force active source to native
    feeder.source_controller.active_source = "native"
    feeder.native_bridge = None

    sent: list[dict[str, Any]] = []

    async def _send(msg: dict[str, Any]) -> None:
        sent.append(msg)

    await feeder.poll_once_v2(_send)
    assert adapter.copy_calls == 0
    assert feeder.metrics.snapshot()["counters"].get("native_primary_python_poll_skipped", 0) >= 1


# ---------------------------------------------------------------------------
# 6. Bounded Redis Publish Queue Backpressure
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_bounded_redis_publish_queue_counts_drops_explicitly() -> None:
    hub = LiveWebSocketHub(channel="terminal:live:bp")
    hub._redis = object()
    hub._redis_connected = True
    hub._redis_pub_queue = asyncio.Queue(maxsize=4)

    for i in range(6):
        hub._enqueue_redis_publish(f'{{"seq":{i}}}')

    metrics = hub.get_metrics()
    assert metrics["redis_publish_queue_depth"] == 4
    assert metrics["redis_publish_dropped"] == 2


# ---------------------------------------------------------------------------
# 7. Event-Driven Urgent Flush: Native Frame Pushes to WS in < 20ms
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_native_urgent_flush_event_pushes_under_20ms_despite_long_poll_ms() -> None:
    class _DummyAdapter:
        def list_available_symbols(self) -> list[str]:
            return ["XAUUSDm"]

        def select_symbol(self, _sym: str) -> bool:
            return True

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:8001/ws/mt5-feed",
        api_key="test-key",
        extra_symbols=["XAUUSDm"],
        poll_ms=5000,  # Intentionally huge poll_ms to prove _urgent_flusher bypasses streamer sleep
        capture_mode="native",
        market_data_v2_enabled=True,
        use_ipc_owner_thread=False,
    )
    feeder = MT5MarketFeeder(cfg, adapter=_DummyAdapter())
    feeder.init_symbols()
    assert feeder.source_controller is not None
    feeder.source_controller.active_source = "native"
    feeder.native_bridge = None

    sent: list[dict[str, Any]] = []
    sent_ev = asyncio.Event()

    async def _send(msg: dict[str, Any]) -> None:
        sent.append(msg)
        if msg.get("type") == "tick_batch":
            sent_ev.set()

    flusher_task = asyncio.create_task(feeder._run_urgent_flusher(_send))
    try:
        # Let flusher park on _urgent_flush_event.wait()
        await asyncio.sleep(0)
        from mt5_feeder.protocol import normalize_raw_tick

        inst_id = next(iter(feeder.catalog.entries.keys()))
        now_ms = int(time.time() * 1000)
        ev = normalize_raw_tick(
            seq=1,
            capture_time_utc_ms=now_ms,
            bid=2755.10,
            ask=2755.30,
            last=0.0,
            volume_integer=0,
            volume_real=0.0,
            flags=6,
            source_time_ms_raw=now_ms,
        )
        t0 = time.monotonic()
        await feeder._on_native_frame(
            {
                "type": "tick_batch",
                "schema_version": 2,
                "feed_id": cfg.feed_id,
                "stream_epoch": feeder.stream_epoch,
                "instrument_id": inst_id,
                "provider_id": "mt5_exness",
                "broker_symbol": "XAUUSDm",
                "events": [ev],
            }
        )
        await asyncio.wait_for(sent_ev.wait(), timeout=0.5)
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        assert elapsed_ms < 20.0
        assert any(m.get("type") == "tick_batch" for m in sent)
    finally:
        feeder.stop()
        flusher_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await flusher_task


# ---------------------------------------------------------------------------
# 8. Active Fast-Lane Precheck Skips CopyTicksRange When Unchanged
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_active_fast_lane_skips_copyticks_when_tick_unchanged() -> None:
    now_ms = int(time.time() * 1000)

    class _PrecheckAdapter:
        supports_tick_change_precheck: bool = True

        def __init__(self) -> None:
            self.copy_calls = 0
            self.raw_calls = 0
            first_tick: dict[str, Any] = {
                "time_msc": now_ms,
                "bid": 2750.0,
                "ask": 2750.2,
                "last_raw": 0.0,
                "volume_integer": 0,
                "volume_real": 0.0,
                "flags": 6,
            }
            self.history: list[dict[str, Any]] = [first_tick]

        def list_available_symbols(self) -> list[str]:
            return ["XAUUSDm"]

        def select_symbol(self, _sym: str) -> bool:
            return True

        def get_tick_raw(self, _sym: str) -> dict[str, Any]:
            self.raw_calls += 1
            return dict(self.history[-1])

        def copy_ticks_range_raw(self, _sym: str, _start: Any, _end: Any) -> list[dict[str, Any]]:
            self.copy_calls += 1
            return [dict(r) for r in self.history]

    cfg = FeederConfig(
        ws_url="ws://127.0.0.1:8001/ws/mt5-feed",
        api_key="test-key",
        extra_symbols=["XAUUSDm"],
        capture_mode="python_v2",
        market_data_v2_enabled=True,
        use_ipc_owner_thread=False,
    )
    adapter = _PrecheckAdapter()
    feeder = MT5MarketFeeder(cfg, adapter=adapter)
    feeder.init_symbols()
    rec = next(iter(feeder.catalog.entries.values()))

    sent: list[dict[str, Any]] = []

    async def _send(msg: dict[str, Any]) -> None:
        sent.append(msg)

    # 1st poll: cursor not initialized yet -> must call CopyTicksRange to initialize cursor & journal
    await feeder._poll_single_active_record_v2(
        rec,
        _send,
        copy_range_fn=adapter.copy_ticks_range_raw,
        get_raw_fn=adapter.get_tick_raw,
        get_dom_raw_fn=None,
    )
    assert adapter.copy_calls == 1
    assert len(sent) == 1
    assert sent[0]["events"][0]["seq"] == 1

    # 2nd poll: tick unchanged -> precheck hits get_tick_raw and skips CopyTicksRange!
    await feeder._poll_single_active_record_v2(
        rec,
        _send,
        copy_range_fn=adapter.copy_ticks_range_raw,
        get_raw_fn=adapter.get_tick_raw,
        get_dom_raw_fn=None,
    )
    assert adapter.raw_calls == 1
    assert adapter.copy_calls == 1
    assert feeder.metrics.snapshot()["counters"].get("active_copyticks_skipped_unchanged") == 1

    # 3rd poll: bid/time_msc changes -> precheck detects change and runs CopyTicksRange, advancing seq to 2
    adapter.history.append(
        {
            "time_msc": now_ms + 15,
            "bid": 2750.5,
            "ask": 2750.7,
            "last_raw": 0.0,
            "volume_integer": 0,
            "volume_real": 0.0,
            "flags": 6,
        }
    )
    await feeder._poll_single_active_record_v2(
        rec,
        _send,
        copy_range_fn=adapter.copy_ticks_range_raw,
        get_raw_fn=adapter.get_tick_raw,
        get_dom_raw_fn=None,
    )
    assert adapter.raw_calls == 2
    assert adapter.copy_calls == 2
    assert len(sent) == 2
    assert sent[1]["events"][-1]["seq"] == 2


# ---------------------------------------------------------------------------
# 9. Redis E2E Hop Latency Metric in ws_hub.get_metrics()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ws_hub_exports_redis_e2e_hop_ms_metric() -> None:
    bus = _FakeRedisBus()
    ingest_hub = LiveWebSocketHub(channel="terminal:live:hop")
    backend_hub = LiveWebSocketHub(channel="terminal:live:hop")

    await ingest_hub.start_redis_bridge("redis://inmemory", redis_client=bus)
    await backend_hub.start_redis_bridge("redis://inmemory", redis_client=bus)

    try:
        now_ms = int(time.time() * 1000)
        await ingest_hub.publish_market_event(
            "tick",
            {
                "symbol": "XAUUSD",
                "bid": 2760.0,
                "ask": 2760.2,
                "provider": "mt5_exness",
                "source": "mt5_exness",
                "ts_ms": now_ms,
                "seq": 1,
            },
            symbol="XAUUSD",
        )

        for _ in range(40):
            if backend_hub.get_metrics()["redis_e2e_hop_ms"]["samples"] >= 1:
                break
            await asyncio.sleep(0.01)

        hop = backend_hub.get_metrics()["redis_e2e_hop_ms"]
        assert hop["samples"] >= 1
        assert hop["last"] is not None and hop["last"] >= 0.0
        assert hop["p50"] is not None and hop["p50"] >= 0.0
        assert hop["p95"] is not None and hop["p95"] >= 0.0
        assert hop["p99"] is not None and hop["p99"] >= 0.0
        assert hop["p99_9"] is not None and hop["p99_9"] >= 0.0
    finally:
        await ingest_hub.stop_redis_bridge()
        await backend_hub.stop_redis_bridge()


# ---------------------------------------------------------------------------
# 10. Active Hot Lane: provider_id="auto" Resolution & Multi-Window Refcount
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_active_hot_lane_provider_auto_resolution_and_multi_window_refcount() -> None:
    mgr = MT5FeedManager()
    # Seed MT5 catalog with XAUUSDm, USTECm, BTCUSDm, USOILm (no PEPEUSDT)
    await mgr._handle_v2_catalog_snapshot(
        {
            "type": "catalog_snapshot",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "ep-auto-1",
            "catalog_revision": 1,
            "entries": [
                {
                    "instrument_id": "mt5_exness:default:standard:XAUUSDm",
                    "provider_id": "mt5_exness",
                    "broker_symbol": "XAUUSDm",
                    "canonical_symbol": "XAUUSD",
                },
                {
                    "instrument_id": "mt5_exness:default:standard:USTECm",
                    "provider_id": "mt5_exness",
                    "broker_symbol": "USTECm",
                    "canonical_symbol": "USTEC",
                },
                {
                    "instrument_id": "mt5_exness:default:standard:USTEC_x100m",
                    "provider_id": "mt5_exness",
                    "broker_symbol": "USTEC_x100m",
                    "canonical_symbol": "USTEC_X100M",
                },
            ],
        }
    )

    # provider_id="auto" MUST activate MT5 symbols and MUST NOT pollute MT5 with pure Binance pairs
    await mgr.sync_active_subscriptions(
        [
            {"provider_id": "auto", "symbol": "XAUUSD", "instrument_id": "XAUUSD"},
            {"provider_id": "auto", "symbol": "USTEC", "instrument_id": "USTEC"},
            {"provider_id": "auto", "symbol": "PEPEUSDT", "instrument_id": "PEPEUSDT"},
        ]
    )
    assert "mt5_exness:default:standard:XAUUSDm" in mgr._subscribed_active
    assert "mt5_exness:default:standard:USTECm" in mgr._subscribed_active
    assert "PEPEUSDT" not in mgr._subscribed_active
    assert mgr._subscribed_active["mt5_exness:default:standard:XAUUSDm"]["provider_id"] == "mt5_exness"

    # Multi-window refcounting on LiveWebSocketHub with provider_id="auto"
    hub = LiveWebSocketHub(channel="terminal:live:auto-ref")
    ws1 = _FakeClientWS()
    ws2 = _FakeClientWS()
    await hub.connect(ws1, send_welcome=False, channels={"market"})
    await hub.connect(ws2, send_welcome=False, channels={"market"})
    try:
        await hub.handle_client_message(
            ws1, '{"type":"subscribe_active","symbol":"XAUUSD","provider_id":"auto"}'
        )
        await hub.handle_client_message(
            ws2, '{"type":"subscribe_active","symbol":"XAUUSD","provider_id":"auto"}'
        )
        assert hub.has_active_subscriber("XAUUSD")
        # Window 1 closes/unsubscribes -> Window 2 STILL keeps XAUUSD active!
        await hub.handle_client_message(
            ws1, '{"type":"unsubscribe_active","symbol":"XAUUSD","provider_id":"auto"}'
        )
        assert hub.has_active_subscriber("XAUUSD")
        # Window 2 unsubscribes -> now active drops to False
        await hub.handle_client_message(
            ws2, '{"type":"unsubscribe_active","symbol":"XAUUSD","provider_id":"auto"}'
        )
        assert not hub.has_active_subscriber("XAUUSD")
    finally:
        await hub.disconnect(ws1)
        await hub.disconnect(ws2)


# ---------------------------------------------------------------------------
# 11. USTECm vs USTEC_x100m Isolation & Same-ms Multiplicity Parity
# ---------------------------------------------------------------------------


def test_ustec_and_ustec_x100_distinct_ids_and_zero_cross_contamination() -> None:
    from mt5_feeder.symbols import InstrumentCatalog

    cat = InstrumentCatalog.build(
        ["USTECm", "USTEC_x100m", "XAUUSDm", "BTCUSDm", "USOILm"],
        provider_id="mt5_exness",
        server_id="default",
        account_type="standard",
        strip_suffixes=("m", "c"),
        selected_symbols=["USTECm", "USTEC_x100m", "XAUUSDm", "BTCUSDm", "USOILm"],
        revision=1,
    )
    id_ustec = cat.by_broker_symbol["USTECm"].instrument_id
    id_x100 = cat.by_broker_symbol["USTEC_x100m"].instrument_id
    assert id_ustec != id_x100
    assert cat.by_broker_symbol["USTECm"].canonical_symbol == "USTEC"
    assert cat.by_broker_symbol["USTEC_x100m"].canonical_symbol == "USTEC_X100M"

    # Verify ShadowParityReporter isolates both instruments with 100% parity & 0 cross-talk
    from mt5_feeder.protocol import normalize_raw_tick

    reporter = ShadowParityReporter(warmup_sec=0.0, edge_guard_ms=200)
    t0 = 1_700_000_000_000
    reporter.mark_native_ready(t0 - 1_000)

    for sym, iid, base_px in (("USTECm", id_ustec, 21000.0), ("USTEC_x100m", id_x100, 210.0)):
        events = [
            normalize_raw_tick(
                seq=i + 1,
                capture_time_utc_ms=t0 + (i // 4) * 500 + 3,
                bid=base_px + i * 0.25,
                ask=base_px + i * 0.25 + 0.5,
                last=0.0,
                volume_integer=1,
                volume_real=1.0,
                flags=6,
                source_time_ms_raw=t0 + (i // 4) * 500,
            )
            for i in range(16)
        ]
        frame = {
            "type": "tick_batch",
            "broker_symbol": sym,
            "instrument_id": iid,
            "events": events,
        }
        reporter.record_python_frame(frame)
        reporter.record_native_frame(frame)

    rep = reporter.build_structured_report(advance_interval=True)
    assert rep["missing_ticks"] == 0
    assert rep["extra_ticks"] == 0
    assert rep["matched_ticks"] >= 24


# ---------------------------------------------------------------------------
# 12. 358-Instrument Stress Test: Active Hot Lane Zero Starvation & SLOs
# ---------------------------------------------------------------------------


def test_358_instruments_active_hot_lane_zero_starvation() -> None:
    from mt5_feeder.capture import ActiveInstrumentScheduler, AdaptiveSymbolScheduler

    active_syms = ["XAUUSDm", "BTCUSDm", "USTECm", "USOILm"]
    bg_syms = [f"SYM{i:03d}m" for i in range(354)]
    all_ids = [f"mt5_exness:default:standard:{s}" for s in (*active_syms, *bg_syms)]
    active_ids = set(all_ids[:4])

    active_sched = ActiveInstrumentScheduler(target_interval_ms=10.0)
    bg_sched = AdaptiveSymbolScheduler(
        hot_interval_ms=20.0,
        warm_interval_ms=80.0,
        cold_interval_ms=250.0,
        idle_interval_ms=550.0,
        max_poll_age_ms=750.0,
        max_batch_per_cycle=64,
    )

    now = 1000.0
    active_sched.sync_active(active_ids, now_mono=now)
    active_polls: dict[str, int] = dict.fromkeys(active_ids, 0)
    bg_polls: dict[str, int] = dict.fromkeys(all_ids[4:], 0)

    # Simulate 200 cycles at 10ms cadence (2.0s total) across all 358 instruments
    for _ in range(200):
        for iid in active_sched.due_now(now_mono=now):
            active_sched.record_poll(iid, now_mono=now)
            active_polls[iid] += 1
        for iid in bg_sched.select_due(all_ids, now_mono=now, exclude_ids=active_ids):
            bg_sched.record_poll(iid, 0, now_mono=now)
            bg_polls[iid] += 1
        now += 0.010

    # Active instruments hit ~10ms cadence with zero starvation; all 354 background instruments visited
    assert min(active_polls.values()) >= 190
    assert min(bg_polls.values()) >= 2
    assert bg_sched.starvation_count == 0
