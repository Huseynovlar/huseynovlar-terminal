"""WP3 Backend, Redis, and PostgreSQL tests (Master Spec Section 11).

Covers:
- V2 feature flags defaulting to False (100% prod backwards compatibility)
- V2 handshake & explicit V1 fallback
- Provider epoch fencing (`test_provider_epoch_fencing`)
- Idempotent batch ingest & durable ACK (`test_duplicate_batch_idempotent`)
- Out-of-order replay monotonic latest guard (`test_out_of_order_replay_no_latest_rollback`)
- Invalid/stale timestamp never marked fresh (`test_invalid_timestamp_not_fresh`)
- Separate `quote_direction` vs confirmed `trade_side` and truthful symbol statuses
- Redis disconnect/reconnect & bounded replay resume (`test_redis_disconnect_resume`)
- Slow client isolation & analytical overflow disconnect/resume (`test_slow_client_isolation`)
- Multi-worker / provider-scoped subscription isolation (`test_multi_worker_subscription`)
- History & cache provider isolation (`test_history_provider_isolation`)
- Additive V2 schema migration, legacy preservation & reversibility (`test_bar_migration_legacy_unknown`)
- No synthetic `history_seed` ticks (`test_no_synthetic_history_ticks`)
- Malformed RPC limits, NaN/Inf & frame byte cap rejection (`test_rpc_malformed_limit`)
- Zero change vs missing distinction & ops latency percentiles
"""

from __future__ import annotations

import asyncio
import json
import time
from decimal import Decimal
from typing import Any

import pytest
from sqlalchemy import inspect, select
from sqlalchemy.ext.asyncio import create_async_engine

from app.core import market_data
from app.core.config import Settings, get_settings
from app.core.market_replay import BoundedReplayStore
from app.core.market_ws_hub import (
    SYMBOL_STATUS_CLOSED,
    SYMBOL_STATUS_IPC_DOWN,
    SYMBOL_STATUS_LIVE,
    SYMBOL_STATUS_STALE,
    SYMBOL_STATUS_TRANSPORT_DOWN,
    market_ws_hub,
)
from app.core.ws_hub import LiveWebSocketHub
from app.db.models import MarketBar, MarketBarV2, MarketInstrumentV2
from app.db.schema_sync import reconcile_schema
from app.modules.mt5_feed.router import (
    MAX_FRAME_BYTES,
    PROVIDER_ID,
    RPCValidationError,
    mt5_feed_manager,
    parse_ws_frame_strict,
    validate_rpc_limit,
)


class _DummyWS:
    """Minimal async WebSocket test double with optional artificial send delay."""

    def __init__(self, *, send_delay: float = 0.0) -> None:
        self.send_delay = send_delay
        self.accepted = False
        self.closed = False
        self.close_code: int | None = None
        self.close_reason: str | None = None
        self.sent_json: list[dict[str, Any]] = []
        self.sent_text: list[str] = []

    async def accept(self) -> None:
        self.accepted = True

    async def send_json(self, payload: dict[str, Any]) -> None:
        if self.send_delay > 0:
            await asyncio.sleep(self.send_delay)
        self.sent_json.append(payload)

    async def send_text(self, text: str) -> None:
        if self.send_delay > 0:
            await asyncio.sleep(self.send_delay)
        self.sent_text.append(text)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed = True
        self.close_code = code
        self.close_reason = reason


def test_v2_feature_flags_default_false() -> None:
    s = Settings(ENVIRONMENT="test")
    assert s.market_data_v2_enabled is False
    assert s.market_replay_enabled is False
    assert s.market_provider_storage_v2 is False


@pytest.mark.asyncio
async def test_v2_handshake_and_v1_fallback() -> None:
    mt5_feed_manager.reset_for_tests()
    ws = _DummyWS()
    await mt5_feed_manager.register(ws)

    # 1. V2 hello negotiates capabilities and returns hello_ack
    resp = await mt5_feed_manager.handle_message(
        {
            "type": "hello",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-1",
            "capabilities": ["tick_batch", "dom_snapshot", "bar_update", "replay", "rpc", "unknown_cap"],
            "catalog_revision": 3,
            "implementation_version": "test-sha",
        }
    )
    assert resp is not None
    assert resp["type"] == "hello_ack"
    assert resp["negotiated_version"] == 2
    assert "unknown_cap" not in resp["capabilities"]
    assert "tick_batch" in resp["capabilities"]
    assert mt5_feed_manager.get_status()["protocol_version"] == 2

    # 2. V1 hello explicitly falls back to protocol_version=1
    resp_v1 = await mt5_feed_manager.handle_message({"type": "hello", "symbols": ["XAUUSD", "USTEC"]})
    assert resp_v1 is not None
    assert resp_v1["negotiated_version"] == 1
    assert mt5_feed_manager.get_status()["protocol_version"] == 1


@pytest.mark.asyncio
async def test_provider_epoch_fencing() -> None:
    mt5_feed_manager.reset_for_tests()
    market_ws_hub.reset_provider_state_for_tests()
    ws = _DummyWS()
    await mt5_feed_manager.register(ws)
    now_ms = int(time.time() * 1000)

    # Producer A activates epoch-1
    await mt5_feed_manager.handle_message(
        {
            "type": "hello",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-1",
            "capabilities": ["tick_batch"],
            "catalog_revision": 1,
            "implementation_version": "sha-1",
        }
    )
    # Failover: Producer B activates epoch-2 for the same feed_id
    await mt5_feed_manager.handle_message(
        {
            "type": "hello",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-2",
            "capabilities": ["tick_batch"],
            "catalog_revision": 1,
            "implementation_version": "sha-2",
        }
    )

    # Producer B (epoch-2) writes a live tick
    ack = await mt5_feed_manager.handle_message(
        {
            "type": "tick_batch",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-2",
            "instrument_id": "mt5_exness:exness:std:XAUUSDm",
            "provider_id": PROVIDER_ID,
            "broker_symbol": "XAUUSDm",
            "first_seq": 1,
            "events": [
                {
                    "seq": 1,
                    "source_time_ms_raw": now_ms - 5,
                    "source_time_utc_ms": now_ms - 5,
                    "capture_time_utc_ms": now_ms - 3,
                    "bid": 2650.10,
                    "ask": 2650.30,
                    "flags": 6,
                    "quality_flags": [],
                    "kind": "quote",
                }
            ],
        }
    )
    assert ack is not None
    assert ack["type"] == "ack"
    assert ack["highest_contiguous_durable_seq"] == 1

    # Stale Producer A (epoch-1) attempts to write an older price -> MUST be fenced!
    err = await mt5_feed_manager.handle_message(
        {
            "type": "tick_batch",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-1",
            "instrument_id": "mt5_exness:exness:std:XAUUSDm",
            "provider_id": PROVIDER_ID,
            "broker_symbol": "XAUUSDm",
            "first_seq": 2,
            "events": [
                {
                    "seq": 2,
                    "source_time_ms_raw": now_ms - 1,
                    "source_time_utc_ms": now_ms - 1,
                    "capture_time_utc_ms": now_ms - 1,
                    "bid": 2500.00,
                    "ask": 2500.50,
                    "flags": 6,
                    "quality_flags": [],
                    "kind": "quote",
                }
            ],
        }
    )
    assert err is not None
    assert err["error_code"] == "FENCED_EPOCH"
    assert mt5_feed_manager.get_status()["fenced_epoch_rejects"] == 1
    latest = market_ws_hub.get_latest_quote(PROVIDER_ID, "mt5_exness:exness:std:XAUUSDm")
    assert latest is not None
    assert latest["bid"] == 2650.10


@pytest.mark.asyncio
async def test_duplicate_batch_idempotent() -> None:
    mt5_feed_manager.reset_for_tests()
    market_ws_hub.reset_provider_state_for_tests()
    ws = _DummyWS()
    await mt5_feed_manager.register(ws)
    now_ms = int(time.time() * 1000)

    await mt5_feed_manager.handle_message(
        {
            "type": "hello",
            "schema_version": 2,
            "feed_id": "main-exness",
            "stream_epoch": "epoch-dup",
            "capabilities": ["tick_batch"],
            "catalog_revision": 1,
            "implementation_version": "sha-dup",
        }
    )

    batch = {
        "type": "tick_batch",
        "schema_version": 2,
        "feed_id": "main-exness",
        "stream_epoch": "epoch-dup",
        "instrument_id": "mt5_exness:exness:std:EURUSDm",
        "provider_id": PROVIDER_ID,
        "broker_symbol": "EURUSDm",
        "first_seq": 10,
        "events": [
            {
                "seq": 10,
                "source_time_ms_raw": now_ms - 10,
                "source_time_utc_ms": now_ms - 10,
                "capture_time_utc_ms": now_ms - 8,
                "bid": 1.08500,
                "ask": 1.08510,
                "flags": 6,
                "quality_flags": [],
                "kind": "quote",
            },
            {
                "seq": 11,
                "source_time_ms_raw": now_ms - 5,
                "source_time_utc_ms": now_ms - 5,
                "capture_time_utc_ms": now_ms - 3,
                "bid": 1.08505,
                "ask": 1.08515,
                "flags": 6,
                "quality_flags": [],
                "kind": "quote",
            },
        ],
    }

    ack1 = await mt5_feed_manager.handle_message(batch)
    ack2 = await mt5_feed_manager.handle_message(batch)
    assert ack1 is not None and ack1["highest_contiguous_durable_seq"] == 11
    assert ack2 is not None and ack2["highest_contiguous_durable_seq"] == 11
    assert mt5_feed_manager.get_status()["duplicate_events"] == 2
    ticks = market_ws_hub.get_recent_ticks(
        "EURUSD",
        limit=20,
        provider=PROVIDER_ID,
        instrument_id="mt5_exness:exness:std:EURUSDm",
    )
    assert len(ticks) == 2


def test_out_of_order_replay_no_latest_rollback() -> None:
    market_ws_hub.reset_provider_state_for_tests()
    now_ms = int(time.time() * 1000)
    inst_id = "mt5_exness:exness:std:XAUUSDm"

    # Live tick seq=10 arrives first
    market_ws_hub.record_tick(
        "XAUUSD",
        2660.0,
        2660.2,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 100,
        instrument_id=inst_id,
        stream_epoch="ep-1",
        seq=10,
        size_available=False,
    )
    # Out-of-order replay/backfill seq=5 arrives later with older price
    market_ws_hub.record_tick(
        "XAUUSD",
        2610.0,
        2610.2,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 5000,
        instrument_id=inst_id,
        stream_epoch="ep-1",
        seq=5,
        is_replay=True,
        size_available=False,
    )

    latest = market_ws_hub.get_latest_quote(PROVIDER_ID, inst_id)
    assert latest is not None
    assert latest["seq"] == 10
    assert latest["bid"] == 2660.0


def test_invalid_timestamp_not_fresh() -> None:
    market_ws_hub.reset_provider_state_for_tests()
    now_ms = int(time.time() * 1000)
    inst_id = "mt5_exness:exness:std:GBPUSDm"

    # 1. Ancient invalid timestamp (1970 / pre-2000) MUST NOT be rewritten to now() or marked LIVE
    entry = market_ws_hub.record_tick(
        "GBPUSD",
        1.2700,
        1.2702,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=12345,
        instrument_id=inst_id,
        size_available=False,
        received_time_utc_ms=now_ms,
    )
    assert entry is not None
    assert entry["source_time_ms_raw"] == 12345
    assert entry["received_time_utc_ms"] == now_ms
    assert entry["timestamp_valid"] is False
    assert entry["is_delayed"] is True
    assert "invalid_timestamp" in entry["quality_flags"]

    st = market_ws_hub.get_symbol_status(PROVIDER_ID, inst_id, transport_up=True, ipc_up=True, now_ms=now_ms)
    assert st["status"] == SYMBOL_STATUS_STALE
    assert st["timestamp_valid"] is False

    # 2. Stale (10 minutes old) valid timestamp is preserved and classified STALE (not LIVE)
    old_ms = now_ms - 600_000
    entry_old = market_ws_hub.record_tick(
        "USDJPY",
        150.10,
        150.12,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=old_ms,
        size_available=False,
        received_time_utc_ms=now_ms,
    )
    assert entry_old is not None
    assert entry_old["source_time_ms_raw"] == old_ms
    assert entry_old["is_stale"] is True
    st_old = market_ws_hub.get_symbol_status(PROVIDER_ID, "USDJPY", stale_sec=15, now_ms=now_ms)
    assert st_old["status"] == SYMBOL_STATUS_STALE

    # 3. Transport down / IPC down / Closed / Live states are distinct
    st_down = market_ws_hub.get_symbol_status(PROVIDER_ID, "USDJPY", transport_up=False, now_ms=now_ms)
    assert st_down["status"] == SYMBOL_STATUS_TRANSPORT_DOWN
    st_ipc = market_ws_hub.get_symbol_status(PROVIDER_ID, "USDJPY", transport_up=True, ipc_up=False, now_ms=now_ms)
    assert st_ipc["status"] == SYMBOL_STATUS_IPC_DOWN
    st_closed = market_ws_hub.get_symbol_status(PROVIDER_ID, "USDJPY", market_closed=True, now_ms=now_ms)
    assert st_closed["status"] == SYMBOL_STATUS_CLOSED

    market_ws_hub.record_tick(
        "AUDUSD",
        0.6500,
        0.6501,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 200,
        size_available=False,
        received_time_utc_ms=now_ms,
    )
    st_live = market_ws_hub.get_symbol_status(PROVIDER_ID, "AUDUSD", now_ms=now_ms)
    assert st_live["status"] == SYMBOL_STATUS_LIVE


def test_quote_direction_vs_confirmed_trade_side() -> None:
    market_ws_hub.reset_provider_state_for_tests()
    now_ms = int(time.time() * 1000)

    t1 = market_ws_hub.record_tick(
        "XAUUSD",
        2650.0,
        2650.2,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 20,
        flags=6,  # BID + ASK quote only, NO trade flags
        size_available=False,
    )
    t2 = market_ws_hub.record_tick(
        "XAUUSD",
        2650.5,
        2650.7,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 10,
        flags=6,  # Quote move UP, still NOT a confirmed trade
        size_available=False,
    )
    t3 = market_ws_hub.record_tick(
        "XAUUSD",
        2650.3,
        2650.5,
        source=PROVIDER_ID,
        min_interval=0.0,
        ts_ms=now_ms - 5,
        flags=64,  # TICK_FLAG_SELL confirmed aggressor
        size_available=False,
    )
    assert t1 is not None and t1["trade_side"] is None and t1["bid_size"] is None
    assert t2 is not None and t2["quote_direction"] == "up" and t2["trade_side"] is None
    assert t3 is not None and t3["quote_direction"] == "down" and t3["trade_side"] == "sell"


@pytest.mark.asyncio
async def test_redis_disconnect_resume(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MARKET_REPLAY_ENABLED", "true")
    get_settings.cache_clear()
    try:
        hub = LiveWebSocketHub(channel="test:live")
        hub.replay_store = BoundedReplayStore(max_events_per_stream=16, retention_sec=600)

        # Simulate events appended while Redis is disconnected (falls back to bounded local ring)
        for seq in range(1, 21):
            await hub.replay_store.append_event(
                provider_id="mt5_exness",
                instrument_id="mt5_exness:exness:std:XAUUSDm",
                feed_id="main-exness",
                stream_epoch="ep-r1",
                seq=seq,
                event_type="tick",
                payload={"seq": seq, "bid": 2650.0 + seq * 0.1},
            )

        ws = _DummyWS()
        await hub.connect(ws, send_welcome=False, channels={"market"})

        # Client resumes from seq=15 -> receives exact events 16..20, not expired
        await hub.handle_client_message(
            ws,
            json.dumps(
                {
                    "type": "resume",
                    "provider": "mt5_exness",
                    "instrument_id": "mt5_exness:exness:std:XAUUSDm",
                    "after_seq": 15,
                }
            ),
        )
        assert len(ws.sent_json) == 1
        resp = ws.sent_json[-1]
        assert resp["type"] == "resume_response"
        assert resp["status"] == "ok"
        assert resp["expired"] is False
        assert [e["seq"] for e in resp["events"]] == [16, 17, 18, 19, 20]

        # Client resumes from seq=1 (already evicted from max_events=16 ring: oldest is 5) -> explicit REPLAY_EXPIRED
        await hub.handle_client_message(
            ws,
            json.dumps(
                {
                    "type": "resume",
                    "provider": "mt5_exness",
                    "instrument_id": "mt5_exness:exness:std:XAUUSDm",
                    "after_seq": 1,
                }
            ),
        )
        resp_exp = ws.sent_json[-1]
        assert resp_exp["status"] == "expired"
        assert resp_exp["expired"] is True
        assert resp_exp["error_code"] == "REPLAY_EXPIRED"

        await hub.disconnect(ws)
    finally:
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_slow_client_isolation() -> None:
    hub = LiveWebSocketHub(channel="test:isolation")
    fast_ws = _DummyWS(send_delay=0.0)
    slow_ws = _DummyWS(send_delay=0.15)

    await hub.connect(fast_ws, send_welcome=False, channels={"market"}, lane="analytical", max_queue_items=64)
    await hub.connect(slow_ws, send_welcome=False, channels={"market"}, lane="analytical", max_queue_items=2)

    await hub.handle_client_message(fast_ws, json.dumps({"type": "subscribe", "symbol": "XAUUSD"}))
    await hub.handle_client_message(slow_ws, json.dumps({"type": "subscribe", "symbol": "XAUUSD"}))

    # Broadcast 10 ticks: broadcast() MUST return immediately without waiting for slow_ws (0.15s * 10 = 1.5s)
    t0 = time.perf_counter()
    for i in range(10):
        await hub.broadcast(
            "tick",
            {
                "symbol": "XAUUSD",
                "instrument_id": "XAUUSD",
                "provider": "mt5_exness",
                "source": "mt5_exness",
                "seq": i + 1,
                "bid": 2650.0 + i,
                "ask": 2650.2 + i,
            },
        )
    elapsed = time.perf_counter() - t0
    assert elapsed < 0.2, f"Slow client blocked broadcast ({elapsed:.3f}s)"

    # Let fast writer drain & slow overflow disconnect complete
    await asyncio.sleep(0.25)
    assert len(fast_ws.sent_text) == 10
    assert slow_ws.closed is True
    assert slow_ws.close_code == 1013
    assert any(m.get("type") == "overload" and m.get("action") == "disconnect_resume" for m in slow_ws.sent_json)
    assert hub.get_metrics()["overflow_disconnects"] >= 1

    await hub.disconnect(fast_ws)
    await hub.disconnect(slow_ws)


@pytest.mark.asyncio
async def test_multi_worker_subscription() -> None:
    hub = LiveWebSocketHub(channel="test:sub")
    ws_mt5 = _DummyWS()
    ws_bin = _DummyWS()
    await hub.connect(ws_mt5, send_welcome=False, channels={"market"})
    await hub.connect(ws_bin, send_welcome=False, channels={"market"})

    await hub.handle_client_message(
        ws_mt5, json.dumps({"type": "subscribe", "symbol": "BTCUSD", "provider": "mt5_exness"})
    )
    await hub.handle_client_message(
        ws_bin, json.dumps({"type": "subscribe", "symbol": "BTCUSD", "provider": "binance"})
    )

    await hub.broadcast("tick", {"symbol": "BTCUSD", "source": "mt5_exness", "provider": "mt5_exness", "bid": 95000.0})
    await hub.broadcast(
        "tick", {"symbol": "BTCUSD", "source": "binance_vision", "provider": "binance_vision", "bid": 95010.0}
    )
    # Trading bridge `mt5_live` MUST remain isolated from /ws/market subscribers
    await hub.broadcast("tick", {"symbol": "BTCUSD", "source": "mt5_live", "provider": "mt5_live", "bid": 94999.0})

    await asyncio.sleep(0.05)
    mt5_msgs = [json.loads(t)["data"] for t in ws_mt5.sent_text]
    bin_msgs = [json.loads(t)["data"] for t in ws_bin.sent_text]
    assert len(mt5_msgs) == 1 and mt5_msgs[0]["provider"] == "mt5_exness"
    assert len(bin_msgs) == 1 and bin_msgs[0]["provider"] == "binance_vision"

    await hub.disconnect(ws_mt5)
    await hub.disconnect(ws_bin)


@pytest.mark.asyncio
async def test_history_provider_isolation(monkeypatch: pytest.MonkeyPatch) -> None:
    mt5_feed_manager.reset_for_tests()
    market_ws_hub.reset_provider_state_for_tests()
    now_ms = int(time.time() * 1000)

    # 1. Provider-first tick rings never mix providers
    market_ws_hub.record_tick("BTCUSD", 95000.0, 95001.0, source="mt5_exness", min_interval=0.0, ts_ms=now_ms - 50)
    market_ws_hub.record_tick("BTCUSD", 95100.0, 95101.0, source="binance_vision", min_interval=0.0, ts_ms=now_ms - 10)

    mt5_ticks = market_ws_hub.get_recent_ticks("BTCUSD", limit=10, provider="mt5_exness")
    bin_ticks = market_ws_hub.get_recent_ticks("BTCUSD", limit=10, provider="binance")
    assert len(mt5_ticks) == 1 and mt5_ticks[0]["source"] == "mt5_exness" and mt5_ticks[0]["bid"] == 95000.0
    assert len(bin_ticks) == 1 and bin_ticks[0]["source"] == "binance_vision" and bin_ticks[0]["bid"] == 95100.0

    # 2. Explicit provider="mt5_exness" MUST NOT silently fall back to Binance when MT5 is disconnected
    binance_called = False

    async def _fake_binance_bars(*_args: Any, **_kwargs: Any) -> list[dict[str, Any]]:
        nonlocal binance_called
        binance_called = True
        return [
            {
                "time": 1_733_220_000,
                "open": 95000.0,
                "high": 95100.0,
                "low": 94900.0,
                "close": 95050.0,
                "volume": 5,
            }
        ]

    monkeypatch.setattr(market_data, "binance_bars", _fake_binance_bars)
    res_mt5 = await market_data.fetch_chart_with_fallback(
        "BTCUSD", "M15", "15m", "5d", provider="mt5_exness"
    )
    assert res_mt5 is None
    assert binance_called is False

    # Auto mode CAN fall back to Binance
    res_auto = await market_data.fetch_chart_with_fallback("BTCUSD", "M15", "15m", "5d", provider="auto")
    assert res_auto is not None
    assert res_auto["source"] == "binance_vision"
    assert binance_called is True


@pytest.mark.asyncio
async def test_bar_migration_legacy_unknown() -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        await reconcile_schema(engine)

        # Verify additive tables created alongside legacy market_bars
        async with engine.connect() as conn:
            tables = await conn.run_sync(lambda sync_conn: set(inspect(sync_conn).get_table_names()))
        assert "market_bars" in tables
        assert "market_instrument_v2" in tables
        assert "market_bar_v2" in tables

        from sqlalchemy.ext.asyncio import async_sessionmaker

        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        async with session_factory() as db:
            # Legacy row with unknown provenance stays intact
            db.add(
                MarketBar(
                    symbol="XAUUSD",
                    timeframe="M15",
                    bar_time=1_733_220_000,
                    open=2650.0,
                    high=2655.0,
                    low=2648.0,
                    close=2652.0,
                    volume=120,
                )
            )
            # Additive V2 provider-isolated instrument & high-precision bar
            inst = MarketInstrumentV2(
                instrument_id="mt5_exness:exness-mt5real:standard:XAUUSDm",
                provider_id="mt5_exness",
                server_id="exness-mt5real",
                account_type="standard",
                broker_symbol="XAUUSDm",
                canonical_symbol="XAUUSD",
                metadata_json={"digits": 3, "chart_mode": "BID"},
            )
            db.add(inst)
            await db.flush()
            db.add(
                MarketBarV2(
                    instrument_id=inst.instrument_id,
                    timeframe="M15",
                    bar_open_ms=1_733_220_000_000,
                    open=Decimal("2650.12345"),
                    high=Decimal("2655.67890"),
                    low=Decimal("2648.00001"),
                    close=Decimal("2652.50000"),
                    tick_volume=420,
                    real_volume=Decimal("12.5000"),
                    revision=1,
                    final=True,
                    authoritative=True,
                )
            )
            await db.commit()

            legacy_rows = (await db.execute(select(MarketBar))).scalars().all()
            v2_rows = (await db.execute(select(MarketBarV2))).scalars().all()
            assert len(legacy_rows) == 1
            assert len(v2_rows) == 1
            assert v2_rows[0].open == Decimal("2650.1234500000")
            assert v2_rows[0].authoritative is True
            assert v2_rows[0].final is True
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_no_synthetic_history_ticks() -> None:
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.modules.charts.router import get_symbol_recent_ticks

    mt5_feed_manager.reset_for_tests()
    market_ws_hub.reset_provider_state_for_tests()

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        await reconcile_schema(engine)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        async with session_factory() as db:
            # Seed M1 bars in legacy MarketBar table — previously this triggered synthetic `history_seed` ticks!
            for i in range(30):
                db.add(
                    MarketBar(
                        symbol="XAUUSD",
                        timeframe="M1",
                        bar_time=1_733_220_000 + i * 60,
                        open=2650.0 + i * 0.1,
                        high=2651.0 + i * 0.1,
                        low=2649.5 + i * 0.1,
                        close=2650.5 + i * 0.1,
                        volume=50,
                    )
                )
            await db.commit()

            body = await get_symbol_recent_ticks(
                "XAUUSD",
                limit=250,
                market_only=False,
                provider="mt5_exness",
                _=None,  # type: ignore[arg-type]
                db=db,
            )
            assert body["ticks"] == []
            assert all(t.get("source") != "history_seed" for t in body["ticks"])
            assert body["data_status"] == "UNAVAILABLE"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_zero_change_not_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.modules.intelligence import router as intel_router

    async def _fake_fetch_quotes(_tickers: list[str], _period: str, stale: Any = None) -> dict[str, dict[str, Any]]:
        return {
            "XAUUSD": {"name": "Gold", "price": 2650.0, "change_pct": 0.0, "live": True, "source": "mt5_exness"},
            "EURUSD": {"name": "EUR/USD", "price": 1.085, "change_pct": None, "live": True, "source": "mt5_exness"},
        }

    async def _fake_binance_24h() -> dict[str, dict[str, Any]]:
        return {
            "XAUUSD": {"price": 2699.0, "change_pct": 4.25, "volume": 100.0},
            "EURUSD": {"price": 1.085, "change_pct": 0.35, "volume": 50.0},
        }

    monkeypatch.setattr(market_data, "fetch_quotes", _fake_fetch_quotes)
    monkeypatch.setattr(intel_router, "_fetch_binance_24h_map", _fake_binance_24h)

    quotes = await intel_router._fetch_yahoo_treemap_quotes(["XAUUSD", "EURUSD"], period="1D", stale={})
    # Genuine 0.0% change MUST NOT be treated as missing and overwritten by Binance!
    assert quotes["XAUUSD"]["change_pct"] == 0.0
    assert quotes["XAUUSD"]["price"] == 2650.0
    # Missing (None) change_pct CAN be enriched
    assert quotes["EURUSD"]["change_pct"] == 0.35


@pytest.mark.asyncio
async def test_rpc_malformed_limit() -> None:
    # 1. Strict RPC limit validation
    assert validate_rpc_limit(500, maximum=2000) == 500
    for bad in (0, -5, 2001, True, False, 1.5, "500", None):
        with pytest.raises(RPCValidationError) as exc_info:
            validate_rpc_limit(bad, maximum=2000)
        assert exc_info.value.error_code == "INVALID_REQUEST"

    # 2. request_bars / request_ticks / request_quotes enforce bounds
    with pytest.raises(RPCValidationError):
        await mt5_feed_manager.request_bars("XAUUSD", timeframe="M15", limit=5000)
    with pytest.raises(RPCValidationError):
        await mt5_feed_manager.request_ticks("XAUUSD", limit=2000)
    with pytest.raises(RPCValidationError):
        await mt5_feed_manager.request_quotes([f"SYM{i}" for i in range(101)])

    # 3. Strict frame parser rejects NaN/Infinity and >MAX_FRAME_BYTES
    with pytest.raises(ValueError):
        parse_ws_frame_strict('{"type":"tick","bid":NaN}')
    with pytest.raises(ValueError):
        parse_ws_frame_strict('{"type":"tick","bid":Infinity}')
    with pytest.raises(RPCValidationError) as exc_over:
        parse_ws_frame_strict("x" * (MAX_FRAME_BYTES + 1))
    assert exc_over.value.error_code == "OVERLOADED"


def test_ops_latency_percentiles_and_telemetry() -> None:
    mt5_feed_manager.reset_for_tests()
    for val in (1.0, 2.0, 3.0, 4.0, 5.0, 10.0, 20.0, 50.0, 100.0, 250.0):
        mt5_feed_manager._ingest_latency_samples_ms.append(val)
    st = mt5_feed_manager.get_status()
    assert st["latency_samples"] == 10
    assert st["latency_p50_ms"] == 5.0
    assert st["latency_p95_ms"] == 250.0
    assert st["latency_p99_ms"] == 250.0
    assert st["latency_p99_9_ms"] == 250.0
    assert st["latency_max_ms"] == 250.0
    assert st["transport_status"] == SYMBOL_STATUS_TRANSPORT_DOWN
