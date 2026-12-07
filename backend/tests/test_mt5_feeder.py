"""Unit tests for Read-Only MT5 Market Data Feeder & /ws/mt5-feed backend bridge."""

from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path
from typing import Any

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

# Ensure repo root is importable for `mt5_feeder`
_REPO_ROOT = Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from mt5_feeder.feeder import FeederConfig, MT5MarketFeeder  # noqa: E402
from mt5_feeder.symbols import (  # noqa: E402
    normalize_broker_symbol,
    resolve_broker_symbols,
    sanitize_ohlcv_bars,
)

from app.core.config import Settings, get_settings  # noqa: E402
from app.core.market_data import list_chart_providers_for_symbol  # noqa: E402
from app.core.market_ws_hub import market_ws_hub  # noqa: E402
from app.main import create_app  # noqa: E402
from app.modules.mt5_feed.router import (  # noqa: E402
    INSTRUMENT_TYPE,
    PROVIDER_ID,
    mt5_feed_manager,
    request_mt5_bars,
    request_mt5_ticks,
)


class _FakeMT5Adapter:
    """In-memory read-only MT5 adapter stub for deterministic unit testing."""

    def __init__(self) -> None:
        self.available = [
            "USTECm",
            "US500m",
            "US30m",
            "DE30m",
            "UK100m",
            "DXYm",
            "USOILm",
            "UKOILm",
            "XNGUSDm",
            "XAUUSDm",
            "XAGUSDc",
            "EURUSDm",
            "GBPUSDm",
        ]
        self.selected: list[str] = []
        self.dom_added: set[str] = set()
        self.tick_counter = 0

    def list_available_symbols(self) -> list[str]:
        return list(self.available)

    def select_symbol(self, broker_symbol: str) -> bool:
        self.selected.append(broker_symbol)
        return True

    def get_tick(self, broker_symbol: str) -> dict[str, Any] | None:
        if broker_symbol != "USTECm":
            return None
        return {
            "bid": 21450.5 + self.tick_counter,
            "ask": 21451.2 + self.tick_counter,
            "last": 21450.8 + self.tick_counter,
            "volume": 3.0,
            "time_msc": 1_733_220_000_000 + self.tick_counter * 50,
        }

    def copy_rates(self, broker_symbol: str, timeframe: str, limit: int = 400) -> list[dict[str, Any]]:
        return sanitize_ohlcv_bars(
            [
                {
                    "time_utc_ms": 1_733_220_000_000,
                    "open": 21400.0,
                    "high": 21460.0,
                    "low": 21390.0,
                    "close": 21450.0,
                    "volume": 120.0,
                },
                {
                    "time_utc_ms": 1_733_220_900_000,
                    "open": 21450.0,
                    "high": 21480.0,
                    "low": 21440.0,
                    "close": 21475.0,
                    "volume": 95.0,
                },
            ]
        )

    def copy_ticks(self, broker_symbol: str, limit: int = 300) -> list[dict[str, Any]]:
        return [
            {"time_msc": 1_733_220_000_010, "bid": 21450.0, "ask": 21450.5, "last": 21450.2, "volume": 1.0},
            {"time_msc": 1_733_220_000_050, "bid": 21450.5, "ask": 21451.0, "last": 21450.7, "volume": 2.0},
        ]

    def market_book_add(self, broker_symbol: str) -> bool:
        self.dom_added.add(broker_symbol)
        return True

    def market_book_release(self, broker_symbol: str) -> bool:
        self.dom_added.discard(broker_symbol)
        return True

    def get_dom_snapshot(self, broker_symbol: str) -> dict[str, Any] | None:
        return {
            "depth_mode": "L1",
            "bids": [[21450.5, 3.0]],
            "asks": [[21451.2, 3.0]],
            "best_bid": 21450.5,
            "best_ask": 21451.2,
            "spread": 0.7,
            "ts_ms": 1_733_220_000_000,
        }


def test_symbol_normalization_and_auto_resolution() -> None:
    assert normalize_broker_symbol("USTECm") == "USTEC"
    assert normalize_broker_symbol("USOILm") == "USOIL"
    assert normalize_broker_symbol("XNGUSDm") == "NGAS"
    assert normalize_broker_symbol("DE30m") == "DE40"
    assert normalize_broker_symbol("XAUUSDc") == "XAUUSD"
    assert normalize_broker_symbol("EURUSDm") == "EURUSD"

    resolved = resolve_broker_symbols(
        ["USTECm", "USOILm", "XNGUSDm", "DE30m", "XAUUSDc", "EURUSDm"],
        targets=("USTEC", "USOIL", "NGAS", "DE40", "XAUUSD", "EURUSD"),
    )
    assert resolved == {
        "USTEC": "USTECm",
        "USOIL": "USOILm",
        "NGAS": "XNGUSDm",
        "DE40": "DE30m",
        "XAUUSD": "XAUUSDc",
        "EURUSD": "EURUSDm",
    }


def test_strict_read_only_no_order_send_in_mt5_feeder() -> None:
    feeder_dir = _REPO_ROOT / "mt5_feeder"
    for py_file in feeder_dir.rglob("*.py"):
        content = py_file.read_text(encoding="utf-8")
        assert "OrderSend" not in content
        assert "order_send" not in content


def test_ohlcv_sanitizer_enforces_positive_and_monotonic() -> None:
    raw = [
        {"time_utc_ms": 2000, "open": 100.0, "high": 95.0, "low": 105.0, "close": 102.0, "volume": -5},
        {"time_utc_ms": 1000, "open": 90.0, "high": 95.0, "low": 88.0, "close": 92.0, "volume": 10},
        {"time_utc_ms": 3000, "open": -1.0, "high": 10.0, "low": 5.0, "close": 8.0, "volume": 1},
        {"time_utc_ms": 1000, "open": 91.0, "high": 96.0, "low": 89.0, "close": 93.0, "volume": 12},
    ]
    cleaned = sanitize_ohlcv_bars(raw)
    assert len(cleaned) == 2
    assert cleaned[0]["time_utc_ms"] < cleaned[1]["time_utc_ms"]
    assert cleaned[0]["close"] == 93.0
    assert cleaned[1]["high"] == 105.0
    assert cleaned[1]["low"] == 95.0
    assert cleaned[1]["volume"] == 0.0


@pytest.mark.asyncio
async def test_feeder_change_detection_and_bidirectional_commands() -> None:
    adapter = _FakeMT5Adapter()
    feeder = MT5MarketFeeder(FeederConfig(), adapter)
    selected = feeder.init_symbols()
    assert selected["USTEC"] == "USTECm"
    assert selected["NGAS"] == "XNGUSDm"
    assert selected["DE40"] == "DE30m"

    sent: list[dict[str, Any]] = []

    async def _capture(payload: dict[str, Any]) -> None:
        sent.append(payload)

    # First poll pushes tick immediately; second poll with identical tick pushes 0
    assert await feeder.poll_once(_capture) == 1
    assert await feeder.poll_once(_capture) == 0
    assert sent[0]["type"] == "tick"
    assert sent[0]["symbol"] == "USTEC"
    assert sent[0]["provider"] == PROVIDER_ID
    assert sent[0]["instrument_type"] == INSTRUMENT_TYPE

    # When tick changes, pushes immediately
    adapter.tick_counter += 1
    assert await feeder.poll_once(_capture) == 1

    # Bidirectional get_bars command
    sent.clear()
    await feeder.handle_command(
        {"type": "get_bars", "req_id": "req-1", "symbol": "USTEC", "timeframe": "M15", "limit": 100},
        _capture,
    )
    assert len(sent) == 1
    assert sent[0]["type"] == "bars_response"
    assert sent[0]["req_id"] == "req-1"
    assert len(sent[0]["bars"]) == 2

    # Honest L1 DOM subscription
    sent.clear()
    await feeder.handle_command({"type": "subscribe_dom", "symbol": "USTEC"}, _capture)
    assert "USTECm" in adapter.dom_added
    await feeder.poll_once(_capture)
    dom_frames = [m for m in sent if m["type"] == "dom"]
    assert len(dom_frames) == 1
    assert dom_frames[0]["depth_mode"] == "L1"
    assert len(dom_frames[0]["bids"]) == 1


def test_ws_mt5_feed_auth_protection_and_tick_dom_ingest(monkeypatch: pytest.MonkeyPatch) -> None:
    mt5_feed_manager.reset_for_tests()
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("MT5_FEEDER_ENABLED", "true")
    monkeypatch.setenv("MT5_FEEDER_API_KEY", "super-secret-mt5-feeder-key")
    get_settings.cache_clear()
    settings = Settings(
        ENVIRONMENT="test",
        MT5_FEEDER_ENABLED=True,
        MT5_FEEDER_API_KEY="super-secret-mt5-feeder-key",
    )
    app = create_app()
    app.dependency_overrides[get_settings] = lambda: settings

    with TestClient(app) as tc:
        # 1. Missing or invalid key must be rejected (1008)
        with pytest.raises(WebSocketDisconnect) as exc_info, tc.websocket_connect("/ws/mt5-feed"):
            pass
        assert exc_info.value.code == 1008

        with (
            pytest.raises(WebSocketDisconnect) as exc_info2,
            tc.websocket_connect("/ws/mt5-feed", headers={"X-MT5-Feeder-Key": "wrong-key"}),
        ):
            pass
        assert exc_info2.value.code == 1008

        # 2. Valid key connects and ingests ticks + DOM into market_ws_hub
        now_ms = int(time.time() * 1000)
        with tc.websocket_connect(
            "/ws/mt5-feed",
            headers={"X-MT5-Feeder-Key": "super-secret-mt5-feeder-key"},
        ) as ws:
            ws.send_json({"type": "hello", "symbols": ["USTEC", "USOIL", "XAUUSD"]})
            ws.send_json(
                {
                    "type": "tick",
                    "symbol": "USTECm",
                    "bid": 21500.25,
                    "ask": 21500.75,
                    "last": 21500.5,
                    "volume": 5.0,
                    "time_msc": now_ms,
                }
            )
            ws.send_json(
                {
                    "type": "dom",
                    "symbol": "USTEC",
                    "depth_mode": "L1",
                    "bids": [[21500.25, 5.0]],
                    "asks": [[21500.75, 5.0]],
                    "best_bid": 21500.25,
                    "best_ask": 21500.75,
                    "spread": 0.5,
                    "ts_ms": now_ms,
                }
            )
            ws.send_json({"type": "ping"})
            pong = ws.receive_json()
            assert pong["type"] == "pong"

            status = mt5_feed_manager.get_status(settings)
            assert status["connected"] is True
            assert status["provider_status"] == "connected"
            assert status["active_symbols_count"] == 3
            assert status["dom_mode"] == "L1"

            ticks = market_ws_hub.get_recent_ticks("USTEC", limit=5)
            assert ticks
            last_tick = ticks[-1]
            assert last_tick["provider"] == PROVIDER_ID
            assert last_tick["instrument_type"] == INSTRUMENT_TYPE
            assert last_tick["is_delayed"] is False
            assert last_tick["bid"] == 21500.25

            ob = market_ws_hub.get_latest_orderbook("USTEC")
            assert ob is not None
            assert ob["provider"] == PROVIDER_ID
            assert ob["instrument_type"] == INSTRUMENT_TYPE
            assert ob["depth_mode"] == "L1"

    mt5_feed_manager.reset_for_tests()


@pytest.mark.asyncio
async def test_request_mt5_bars_and_ticks_rpc_bridge() -> None:
    mt5_feed_manager.reset_for_tests()

    class _MockFeederSocket:
        async def send_json(self, payload: dict[str, Any]) -> None:
            if payload.get("type") == "get_bars":
                asyncio.create_task(
                    mt5_feed_manager.handle_message(
                        {
                            "type": "bars_response",
                            "req_id": payload["req_id"],
                            "symbol": payload["symbol"],
                            "timeframe": payload["timeframe"],
                            "bars": [
                                {
                                    "time_utc_ms": 1_733_220_000_000,
                                    "open": 70.1,
                                    "high": 70.8,
                                    "low": 69.9,
                                    "close": 70.5,
                                    "volume": 250,
                                },
                                {
                                    "time_utc_ms": 1_733_220_900_000,
                                    "open": 70.5,
                                    "high": 71.0,
                                    "low": 70.4,
                                    "close": 70.9,
                                    "volume": 310,
                                },
                            ],
                        }
                    )
                )
            elif payload.get("type") == "get_ticks":
                asyncio.create_task(
                    mt5_feed_manager.handle_message(
                        {
                            "type": "ticks_response",
                            "req_id": payload["req_id"],
                            "symbol": payload["symbol"],
                            "ticks": [
                                {"time_msc": 1_733_220_000_100, "bid": 70.5, "ask": 70.55, "volume": 2.0},
                                {"time_msc": 1_733_220_000_200, "bid": 70.52, "ask": 70.57, "volume": 1.0},
                            ],
                        }
                    )
                )

    sock = _MockFeederSocket()
    await mt5_feed_manager.register(sock)  # type: ignore[arg-type]
    try:
        bars = await request_mt5_bars("USOIL", timeframe="M15", limit=100, persist_db=False)
        assert bars is not None
        assert len(bars) == 2
        assert bars[0]["time"] == 1_733_220_000
        assert bars[1]["close"] == 70.9

        ticks = await request_mt5_ticks("USOIL", limit=50)
        assert ticks is not None
        assert len(ticks) == 2
        assert ticks[0]["provider"] == PROVIDER_ID
        assert ticks[0]["instrument_type"] == INSTRUMENT_TYPE
        assert ticks[0]["is_delayed"] is False
    finally:
        await mt5_feed_manager.unregister(sock)  # type: ignore[arg-type]
        mt5_feed_manager.reset_for_tests()


def test_chart_providers_list_includes_mt5_exness() -> None:
    cfg = Settings(ENVIRONMENT="test", MT5_FEEDER_ENABLED=True, MT5_FEEDER_API_KEY="key")
    for sym in ("USTEC", "XAUUSD", "BTCUSD", "AAPL"):
        res = list_chart_providers_for_symbol(sym, settings=cfg)
        ids = [p["id"] for p in res["providers"]]
        assert ids[0] == "auto"
        assert ids[1] == "mt5_exness"
        assert "auto" in ids

    assert normalize_broker_symbol("BTCUSDm") == "BTCUSD"
    assert normalize_broker_symbol("ETHUSDc") == "ETHUSD"
    assert normalize_broker_symbol("SOLUSDm") == "SOLUSD"
    assert market_ws_hub._source_priority("mt5_exness") == 0
    assert market_ws_hub._source_priority("mt5_exness") < market_ws_hub._source_priority("binance_vision")

    # Verify Single-Writer lock: once mt5_exness writes a tick, alpaca_iex & binance_vision cannot flicker over it
    assert market_ws_hub.record_tick("NVDA", 140.0, 140.1, source="mt5_exness", min_interval=0.0) is not None
    assert market_ws_hub.record_tick("NVDA", 140.2, 140.3, source="alpaca_iex", min_interval=0.0) is None
    assert market_ws_hub.is_mt5_primary_for("NVDA") is True
    assert market_ws_hub.record_tick("BTCUSD", 95000.0, 95010.0, source="mt5_exness", min_interval=0.0) is not None
    assert market_ws_hub.record_tick("BTCUSD", 95020.0, 95030.0, source="binance_vision", min_interval=0.0) is None


@pytest.mark.asyncio
async def test_mt5_non_ticking_symbol_does_not_lock_out_other_feeds_and_ws_isolation() -> None:
    """Verify non-ticking MT5 symbols never block other feeds and mt5_live never mixes with active mt5_exness."""
    from app.core.ws_hub import LiveWebSocketHub

    mt5_feed_manager.reset_for_tests()
    market_ws_hub._writer_prio.pop("ETHUSD", None)  # type: ignore[attr-defined]
    market_ws_hub._writer_prio.pop("XAUUSD", None)  # type: ignore[attr-defined]

    class _DummySock:
        async def send_json(self, _payload: dict[str, Any]) -> None:
            return None

    sock = _DummySock()
    await mt5_feed_manager.register(sock)  # type: ignore[arg-type]
    try:
        # Feeder announces ETHUSD in hello, but never sends a live tick for ETHUSD
        await mt5_feed_manager.handle_message({"type": "hello", "symbols": ["ETHUSD", "XAUUSD"]})
        assert market_ws_hub.is_mt5_primary_for("ETHUSD") is False

        # Live tick with broker UTC+3 offset (+10_800_000 ms) must preserve broker ts_ms (no now() rewrite)
        # while recording separate received_time_utc_ms and flagging is_delayed=True.
        import time as _time

        now_ms = int(_time.time() * 1000)
        broker_ts_ms = now_ms + 10_800_000
        await mt5_feed_manager.handle_message(
            {"type": "tick", "symbol": "XAUUSD", "bid": 2650.0, "ask": 2650.2, "time_msc": broker_ts_ms}
        )
        recent = market_ws_hub.get_recent_ticks("XAUUSD", limit=5)
        assert recent
        assert int(recent[-1]["ts_ms"]) == broker_ts_ms
        assert int(recent[-1]["source_time_ms_raw"]) == broker_ts_ms
        assert abs(int(recent[-1]["received_time_utc_ms"]) - now_ms) < 5_000
        assert recent[-1]["is_delayed"] is True
        assert market_ws_hub.is_mt5_primary_for("XAUUSD") is True

        # ws_hub isolation: mt5_live allowed when mt5_exness is NOT primary, blocked when mt5_exness IS primary
        hub = LiveWebSocketHub()
        ws_mt5 = _DummySock()
        ws_auto = _DummySock()
        hub._conn_channels[ws_mt5] = {"market"}  # type: ignore[index]
        hub._conn_channels[ws_auto] = {"market"}  # type: ignore[index]
        hub._conn_market_symbols[ws_mt5] = {"XAUUSD", "ETHUSD"}  # type: ignore[index]
        hub._conn_market_symbols[ws_auto] = {"XAUUSD", "ETHUSD"}  # type: ignore[index]
        hub._conn_market_providers = {  # type: ignore[attr-defined]
            ws_mt5: {"XAUUSD": "mt5_exness", "ETHUSD": "mt5_exness"},
            ws_auto: {"XAUUSD": "auto", "ETHUSD": "auto"},
        }
        # mt5_live (trading bridge) is ALWAYS isolated from /ws/market regardless of provider
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "XAUUSD", "source": "mt5_live"}) is False  # type: ignore[arg-type]
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "XAUUSD", "source": "mt5_exness"}) is True  # type: ignore[arg-type]
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "ETHUSD", "source": "mt5_live"}) is False  # type: ignore[arg-type]
        assert hub._should_deliver(ws_auto, "tick", {"symbol": "ETHUSD", "source": "mt5_live"}) is False  # type: ignore[arg-type]
    finally:
        await mt5_feed_manager.unregister(sock)  # type: ignore[arg-type]
        mt5_feed_manager.reset_for_tests()


# ===========================================================================
# Stage 1 (WP1 & WP2) Tests — Master Spec Section 11
# ===========================================================================


def test_raw_tick_zero_missing_crossed_nan_preserved_or_flagged() -> None:
    """WP1: Preserve genuine zeros, represent missing/zero-sentinel last as null, flag crossed & NaN."""
    from mt5_feeder.protocol import (
        TICK_FLAG_ASK,
        TICK_FLAG_BID,
        ProtocolValidationError,
        dumps_strict,
        loads_strict,
        normalize_raw_tick,
    )

    # 1. Valid two-sided quote with genuine zero volume, zero-sentinel last, and >5 decimal precision
    ev = normalize_raw_tick(
        seq=1,
        capture_time_utc_ms=1_700_000_000_005,
        bid=1.08765432,
        ask=1.08766891,
        last=0.0,
        volume_integer=0,
        volume_real=0.0,
        flags=TICK_FLAG_BID | TICK_FLAG_ASK,
        source_time_ms_raw=1_700_000_000_000,
    )
    assert ev["bid"] == 1.08765432
    assert ev["ask"] == 1.08766891
    assert ev["last"] is None  # zero sentinel -> null, never Mid!
    assert ev["last_raw"] == 0.0
    assert ev["volume_integer"] == 0  # never substituted with 1.0!
    assert ev["volume_real"] == 0.0
    assert "last_unavailable" in ev["quality_flags"]
    assert ev["price_valid"] is True
    assert ev["mid"] == (1.08765432 + 1.08766891) / 2.0
    assert ev["spread"] == 1.08766891 - 1.08765432
    assert ev["trade_side"] is None

    # 2. Crossed quote (bid > ask): retained & flagged, NO fabricated valid mid/spread or ask=bid
    crossed = normalize_raw_tick(
        seq=2,
        capture_time_utc_ms=1_700_000_000_010,
        bid=2651.0,
        ask=2650.0,
        last=None,
        volume_integer=None,
        volume_real=None,
        flags=TICK_FLAG_BID | TICK_FLAG_ASK,
        source_time_ms_raw=1_700_000_000_008,
    )
    assert crossed["bid"] == 2651.0
    assert crossed["ask"] == 2650.0
    assert crossed["price_valid"] is False
    assert crossed["mid"] is None
    assert crossed["spread"] is None
    assert "crossed_quote" in crossed["quality_flags"]
    assert "volume_unavailable" in crossed["quality_flags"]

    # 3. Missing source timestamp & NaN/Infinity fields: never substitute now(), flag NaN
    bad = normalize_raw_tick(
        seq=3,
        capture_time_utc_ms=1_700_000_000_020,
        bid=float("nan"),
        ask=float("inf"),
        last=None,
        source_time_ms_raw=0,
    )
    assert bad["bid"] is None
    assert bad["ask"] is None
    assert bad["source_time_ms_raw"] is None
    assert bad["source_time_utc_ms"] is None
    assert "nan_or_inf_rejected" in bad["quality_flags"]
    assert "missing_source_time" in bad["quality_flags"]

    # 4. Strict JSON rejects NaN/Infinity on both encode and decode
    with pytest.raises(ProtocolValidationError):
        dumps_strict({"bad": float("nan")})
    with pytest.raises(ProtocolValidationError):
        loads_strict('{"bid": NaN}')
    with pytest.raises(ProtocolValidationError):
        loads_strict('{"ask": Infinity}')


def test_protocol_v2_fixtures_and_strict_json() -> None:
    """WP1: Validate all golden fixtures in schemas/market-data-v2/fixtures.json and feature flag defaults."""
    import json

    from mt5_feeder.protocol import ProtocolValidationError, dumps_strict, loads_strict, validate_message

    fixtures_path = _REPO_ROOT / "schemas" / "market-data-v2" / "fixtures.json"
    schema_path = _REPO_ROOT / "schemas" / "market-data-v2" / "protocol-v2.schema.json"
    assert schema_path.exists()
    assert fixtures_path.exists()

    schema_doc = json.loads(schema_path.read_text(encoding="utf-8"))
    assert "$defs" in schema_doc
    for msg_type in (
        "hello",
        "tick_batch",
        "catalog_snapshot",
        "dom_snapshot",
        "bar_update",
        "heartbeat",
        "ack",
        "resume",
        "gap",
        "rpc_request",
        "rpc_response",
    ):
        assert msg_type in schema_doc["$defs"]

    fixtures = json.loads(fixtures_path.read_text(encoding="utf-8"))
    for case in fixtures["valid"]:
        validated = validate_message(case["payload"])
        encoded = dumps_strict(validated)
        decoded = loads_strict(encoded)
        assert decoded["type"] == case["payload"]["type"]

    for case in fixtures["invalid"]:
        with pytest.raises(ProtocolValidationError):
            validate_message(case["payload"])

    # Default feature flags preserve legacy mode
    default_cfg = FeederConfig()
    assert default_cfg.market_data_v2_enabled is False
    assert default_cfg.capture_mode == "legacy"
    assert default_cfg.is_v2_active is False


@pytest.mark.asyncio
async def test_volume_only_change() -> None:
    """WP2: Volume-only tick change (same bid/ask/last/time_msc, changed volume/flags) must NOT be dropped."""
    from mt5_feeder.protocol import TICK_FLAG_VOLUME

    class _VolAdapter(_FakeMT5Adapter):
        def __init__(self) -> None:
            super().__init__()
            self.vol = 1.0
            self.flags = TICK_FLAG_VOLUME

        def get_tick(self, broker_symbol: str) -> dict[str, Any] | None:
            if broker_symbol != "USTECm":
                return None
            return {
                "bid": 21450.5,
                "ask": 21451.2,
                "last": 21450.8,
                "volume": self.vol,
                "flags": self.flags,
                "time_msc": 1_733_220_000_000,
            }

    adapter = _VolAdapter()
    feeder = MT5MarketFeeder(FeederConfig(), adapter)
    feeder.init_symbols()
    sent: list[dict[str, Any]] = []

    async def _cap(p: dict[str, Any]) -> None:
        sent.append(p)

    assert await feeder.poll_once(_cap) == 1
    assert await feeder.poll_once(_cap) == 0

    # Only volume changes -> must emit!
    adapter.vol = 4.5
    assert await feeder.poll_once(_cap) == 1
    assert sent[-1]["volume"] == 4.5


def test_same_ms_identical_multiplicity() -> None:
    """WP2: Identical ticks occurring in the exact same millisecond preserve multiplicity (no hash dedup / ts+1)."""
    from mt5_feeder.capture import TickCursorEngine
    from mt5_feeder.journal import OrderedJournal

    inst_id = "mt5_exness:default:standard:XAUUSDm"
    journal = OrderedJournal(feed_id="main-exness", stream_epoch="ep-1")
    engine = TickCursorEngine()

    tick_a = {
        "time_msc": 1_700_000_001_000,
        "bid": 2650.10,
        "ask": 2650.20,
        "last_raw": 0.0,
        "volume_integer": 0,
        "volume_real": 0.0,
        "flags": 6,
    }

    # First batch: 2 identical ticks at t=1000
    r1 = engine.ingest_raw_ticks(inst_id, [tick_a, tick_a], seq_allocator=journal.allocate_seq)
    assert len(r1.accepted_events) == 2
    assert [e["seq"] for e in r1.accepted_events] == [1, 2]
    assert not r1.gaps

    # Overlapping second batch: returns the 2 already-committed ticks PLUS a 3rd identical tick in the SAME ms
    r2 = engine.ingest_raw_ticks(inst_id, [tick_a, tick_a, tick_a], seq_allocator=journal.allocate_seq)
    assert len(r2.accepted_events) == 1
    assert r2.accepted_events[0]["seq"] == 3
    assert r2.duplicates_filtered == 2
    assert not r2.gaps


def test_cursor_overlap_ambiguous_gap() -> None:
    """WP2: Divergent or missing overlap boundary emits explicit GapNotice with evidence (no silent loss)."""
    from mt5_feeder.capture import TickCursorEngine
    from mt5_feeder.journal import OrderedJournal

    inst_id = "mt5_exness:default:standard:XAUUSDm"
    journal = OrderedJournal(feed_id="main-exness", stream_epoch="ep-1")
    engine = TickCursorEngine()

    t1 = {
        "time_msc": 1_700_000_001_000,
        "bid": 2650.10,
        "ask": 2650.20,
        "last_raw": 0.0,
        "volume_integer": 0,
        "volume_real": 0.0,
        "flags": 6,
    }
    engine.ingest_raw_ticks(inst_id, [t1], seq_allocator=journal.allocate_seq)

    # Next range jumps past t=1000 without containing the committed boundary -> ambiguous_overlap gap!
    t2 = {
        "time_msc": 1_700_000_005_000,
        "bid": 2651.10,
        "ask": 2651.20,
        "last_raw": 0.0,
        "volume_integer": 0,
        "volume_real": 0.0,
        "flags": 6,
    }
    res = engine.ingest_raw_ticks(inst_id, [t2], seq_allocator=journal.allocate_seq)
    assert len(res.gaps) == 1
    assert res.gaps[0].reason == "ambiguous_overlap"
    assert res.gaps[0].from_source_time_ms == 1_700_000_001_000
    assert res.gaps[0].to_source_time_ms == 1_700_000_005_000
    assert len(res.accepted_events) == 1
    assert res.accepted_events[0]["bid"] == 2651.10


def test_recent_tail_closed_market() -> None:
    """WP2: Bounded backward search from last broker tick retrieves exact last N ticks on closed market."""
    from datetime import UTC, datetime

    from mt5_feeder.capture import fetch_recent_ticks_bounded

    # Last real broker tick was Friday 21:59:59 UTC (over 48h ago on Sunday!)
    friday_ms = int(datetime(2026, 12, 4, 21, 59, 59, 500000, tzinfo=UTC).timestamp() * 1000)

    def _row(ts_ms: int, bid: float, ask: float) -> dict[str, Any]:
        return {"time_msc": ts_ms, "bid": bid, "ask": ask, "last": 0.0, "volume": 0, "volume_real": 0.0, "flags": 6}

    historical_rows = [
        _row(friday_ms - 700_000, 2648.0, 2648.2),
        _row(friday_ms - 500, 2649.0, 2649.2),
        _row(friday_ms - 500, 2649.0, 2649.2),
        _row(friday_ms, 2650.0, 2650.2),
        # Future tick beyond anchor must be excluded
        _row(friday_ms + 200, 2699.0, 2699.2),
    ]

    def _range(start_dt: datetime, end_dt: datetime) -> list[dict[str, Any]]:
        s_ms = int(start_dt.timestamp() * 1000)
        e_ms = int(end_dt.timestamp() * 1000)
        return [r for r in historical_rows if s_ms <= r["time_msc"] <= e_ms]

    res = fetch_recent_ticks_bounded(
        get_latest_tick_fn=lambda: {"time_msc": friday_ms, "bid": 2650.0, "ask": 2650.2},
        copy_ticks_range_fn=_range,
        limit=3,
    )
    assert res.complete is True
    assert res.error_code is None
    assert len(res.ticks) == 3
    # Same-ms multiplicity preserved + exact tail ending at anchor
    assert [t["time_msc"] for t in res.ticks] == [friday_ms - 500, friday_ms - 500, friday_ms]


def test_history_deadline() -> None:
    """WP2: History fetch respects deadline budget and reports HISTORY_INCOMPLETE (never falsely complete)."""
    from mt5_feeder.capture import fetch_recent_ticks_bounded

    anchor_ms = 1_700_000_000_000
    calls = 0

    def _slow_range(_start: Any, _end: Any) -> list[dict[str, Any]]:
        nonlocal calls
        calls += 1
        time.sleep(0.06)
        return [
            {
                "time_msc": anchor_ms,
                "bid": 100.0,
                "ask": 100.1,
                "last": 0.0,
                "volume": 0,
                "volume_real": 0.0,
                "flags": 6,
            }
        ]

    res = fetch_recent_ticks_bounded(
        get_latest_tick_fn=lambda: {"time_msc": anchor_ms},
        copy_ticks_range_fn=_slow_range,
        limit=10,
        deadline_sec=0.05,
    )
    assert res.complete is False
    assert res.error_code == "HISTORY_INCOMPLETE"
    assert calls == 1


@pytest.mark.asyncio
async def test_reconnect_snapshot_and_ack() -> None:
    """WP2: Journal holds unacked events across reconnect, advances ACK only on receiver ack, and replays on resume."""
    from mt5_feeder.protocol import build_ack, build_resume

    class _V2RawAdapter(_FakeMT5Adapter):
        def get_tick_raw(self, broker_symbol: str) -> dict[str, Any] | None:
            if broker_symbol != "USTECm":
                return None
            return {
                "time_msc": 1_733_220_000_000 + self.tick_counter * 10,
                "bid": 21450.5 + self.tick_counter,
                "ask": 21451.2 + self.tick_counter,
                "last_raw": 0.0,
                "volume_integer": 0,
                "volume_real": 0.0,
                "flags": 6,
            }

    cfg = FeederConfig(market_data_v2_enabled=True, capture_mode="python_v2", select_all_broker_symbols=False)
    adapter = _V2RawAdapter()
    feeder = MT5MarketFeeder(cfg, adapter)
    feeder.init_symbols()

    sent: list[dict[str, Any]] = []

    async def _cap(p: dict[str, Any]) -> None:
        sent.append(p)

    # Emit seq 1 and seq 2 without ACK yet
    await feeder.poll_once(_cap)
    adapter.tick_counter += 1
    await feeder.poll_once(_cap)

    batches = [m for m in sent if m["type"] == "tick_batch"]
    assert batches
    inst_id = batches[0]["instrument_id"]
    assert feeder.journal.acked_seq(inst_id) == 0
    assert feeder.journal.latest_seq(inst_id) == 2

    # Receiver ACKs seq 1 -> ACK advances to 1, seq 2 still unacked
    await feeder.handle_command(
        build_ack(
            feed_id=cfg.feed_id,
            stream_epoch=feeder.stream_epoch,
            instrument_id=inst_id,
            highest_contiguous_durable_seq=1,
        ),
        _cap,
    )
    assert feeder.journal.acked_seq(inst_id) == 1

    # Receiver reconnects and sends resume(after_seq=1) -> feeder replays seq 2
    sent.clear()
    await feeder.handle_command(
        build_resume(
            feed_id=cfg.feed_id,
            stream_epoch=feeder.stream_epoch,
            cursors=[{"instrument_id": inst_id, "after_seq": 1}],
        ),
        _cap,
    )
    replayed = [m for m in sent if m["type"] == "tick_batch"]
    assert len(replayed) == 1
    assert [e["seq"] for e in replayed[0]["events"]] == [2]


@pytest.mark.asyncio
async def test_failed_send_not_committed() -> None:
    """WP2: Failed WebSocket send must NOT commit tick/DOM dedup signatures or advance ACK."""
    adapter = _FakeMT5Adapter()
    feeder = MT5MarketFeeder(FeederConfig(), adapter)
    feeder.init_symbols()

    async def _failing_send(_payload: dict[str, Any]) -> None:
        raise ConnectionError("ws dropped mid-send")

    with pytest.raises(ConnectionError):
        await feeder.poll_once(_failing_send)

    # Dedup signature MUST NOT be committed after failed send
    assert "USTEC" not in feeder._last_tick_sig

    # Next successful send MUST deliver the tick
    delivered: list[dict[str, Any]] = []

    async def _ok_send(payload: dict[str, Any]) -> None:
        delivered.append(payload)

    assert await feeder.poll_once(_ok_send) == 1
    assert delivered[0]["symbol"] == "USTEC"


@pytest.mark.asyncio
async def test_ipc_reinitialize_no_duplicate_terminal() -> None:
    """WP2: IPC owner thread runs off event loop and recovers cleanly without duplicate terminals."""
    import threading

    from mt5_feeder.capture import MT5IpcOwner

    class _FlakyIpcAdapter:
        def __init__(self) -> None:
            self.shutdown_calls = 0
            self.connect_calls = 0
            self.active_sessions = 1
            self.max_concurrent_sessions = 1
            self.fail_next = True
            self.worker_threads: set[int] = set()

        def shutdown(self) -> None:
            self.shutdown_calls += 1
            self.active_sessions = max(0, self.active_sessions - 1)

        def connect(self) -> bool:
            self.connect_calls += 1
            self.active_sessions += 1
            self.max_concurrent_sessions = max(self.max_concurrent_sessions, self.active_sessions)
            self.fail_next = False
            return True

        def last_error(self) -> tuple[int, str]:
            return (-10004, "IPC connection lost") if self.fail_next else (1, "Success")

        def get_tick(self) -> dict[str, Any] | None:
            self.worker_threads.add(threading.get_ident())
            if self.fail_next:
                return None
            return {"bid": 100.0, "ask": 100.1, "time_msc": 1_700_000_000_000}

    recovered_callbacks = 0

    def _on_rec() -> None:
        nonlocal recovered_callbacks
        recovered_callbacks += 1

    adapter = _FlakyIpcAdapter()
    owner = MT5IpcOwner(
        adapter,
        recovery_backoff_base_sec=0.01,
        recovery_backoff_max_sec=0.02,
        on_recovered=_on_rec,
    )
    main_tid = threading.get_ident()
    try:
        # First call hits IPC failure -> triggers shutdown + single connect (no duplicate terminal) + 1 callback
        res1 = await owner.submit_live(adapter.get_tick)
        assert res1 is None
        assert adapter.shutdown_calls == 1
        assert adapter.connect_calls == 1
        assert adapter.max_concurrent_sessions == 1
        assert recovered_callbacks == 1
        assert owner.ipc_state == "CONNECTED"

        # Second call succeeds on the dedicated IPC worker thread (never main asyncio thread)
        res2 = await owner.submit_live(adapter.get_tick)
        assert res2 is not None
        assert len(adapter.worker_threads) == 1
        assert main_tid not in adapter.worker_threads
    finally:
        owner.stop()


@pytest.mark.asyncio
async def test_dom_level_10_change() -> None:
    """WP2: Change at DOM level 10 (index 9) must trigger publication (signature covers ALL transmitted levels)."""

    class _DeepDomAdapter(_FakeMT5Adapter):
        def __init__(self) -> None:
            super().__init__()
            self.level10_vol = 10.0

        def get_dom_snapshot(self, broker_symbol: str) -> dict[str, Any] | None:
            bids = [[21450.0 - i * 0.5, 5.0 if i < 9 else self.level10_vol] for i in range(10)]
            asks = [[21451.0 + i * 0.5, 5.0] for i in range(10)]
            return {
                "depth_mode": "L2",
                "bids": bids,
                "asks": asks,
                "best_bid": bids[0][0],
                "best_ask": asks[0][0],
                "spread": 1.0,
                "ts_ms": 1_733_220_000_000,
            }

    adapter = _DeepDomAdapter()
    feeder = MT5MarketFeeder(FeederConfig(), adapter)
    feeder.init_symbols()
    sent: list[dict[str, Any]] = []

    async def _cap(p: dict[str, Any]) -> None:
        sent.append(p)

    await feeder.handle_command({"type": "subscribe_dom", "symbol": "USTEC"}, _cap)
    await feeder.poll_once(_cap)
    doms_before = [m for m in sent if m["type"] == "dom"]
    assert len(doms_before) == 1

    # Unchanged poll -> 0 DOM frames
    sent.clear()
    await feeder.poll_once(_cap)
    assert [m for m in sent if m["type"] == "dom"] == []

    # Mutate ONLY level 10 (index 9) -> MUST publish updated DOM!
    adapter.level10_vol = 42.0
    await feeder.poll_once(_cap)
    doms_after = [m for m in sent if m["type"] == "dom"]
    assert len(doms_after) == 1
    assert doms_after[0]["bids"][9][1] == 42.0


@pytest.mark.asyncio
async def test_dom_subscription_idempotent() -> None:
    """WP2: Repeated subscribe_dom/unsubscribe_dom calls market_book_add/release at most once each."""

    class _CountingDomAdapter(_FakeMT5Adapter):
        def __init__(self) -> None:
            super().__init__()
            self.add_calls = 0
            self.release_calls = 0

        def market_book_add(self, broker_symbol: str) -> bool:
            self.add_calls += 1
            return super().market_book_add(broker_symbol)

        def market_book_release(self, broker_symbol: str) -> bool:
            self.release_calls += 1
            return super().market_book_release(broker_symbol)

    adapter = _CountingDomAdapter()
    feeder = MT5MarketFeeder(FeederConfig(), adapter)
    feeder.init_symbols()

    async def _noop(_p: dict[str, Any]) -> None:
        return None

    await feeder.handle_command({"type": "subscribe_dom", "symbol": "USTEC"}, _noop)
    await feeder.handle_command({"type": "subscribe_dom", "symbol": "USTEC"}, _noop)
    await feeder.handle_command({"type": "subscribe_dom", "symbol": "USTECm"}, _noop)
    assert adapter.add_calls == 1

    await feeder.handle_command({"type": "unsubscribe_dom", "symbol": "USTEC"}, _noop)
    await feeder.handle_command({"type": "unsubscribe_dom", "symbol": "USTEC"}, _noop)
    assert adapter.release_calls == 1


def test_no_fake_l1_size() -> None:
    """WP2: L1 quote-only fallback never copies tick volume (null in V2, 0.0 + size_available=False in V1)."""
    from types import SimpleNamespace

    from mt5_feeder.feeder import MT5ReadOnlyAdapter

    class _FakeMT5Lib:
        def market_book_get(self, _sym: str) -> Any:
            return ()

        def symbol_info_tick(self, _sym: str) -> Any:
            return SimpleNamespace(
                bid=2650.25,
                ask=2650.50,
                last=0.0,
                volume=999,
                volume_real=999.0,
                flags=6,
                time_msc=1_700_000_000_000,
                time=1_700_000_000,
            )

    adapter = MT5ReadOnlyAdapter(FeederConfig())
    adapter._mt5 = _FakeMT5Lib()

    raw_dom = adapter.get_dom_snapshot_raw("XAUUSDm")
    assert raw_dom is not None
    assert raw_dom["depth_mode"] == "L1"
    assert raw_dom["bids"] == [{"price": 2650.25, "size": None, "book_type": "l1_quote"}]
    assert raw_dom["asks"] == [{"price": 2650.50, "size": None, "book_type": "l1_quote"}]
    assert "size_unavailable" in raw_dom["quality_flags"]

    v1_dom = adapter.get_dom_snapshot("XAUUSDm")
    assert v1_dom is not None
    assert v1_dom["bids"] == [[2650.25, 0.0]]
    assert v1_dom["asks"] == [[2650.50, 0.0]]
    assert v1_dom["size_available"] is False


def test_catalog_collision_report() -> None:
    """WP1: Raw catalog preserves 358+ symbols, reports alias collisions, and avoids destructive suffix chopping."""
    from mt5_feeder.symbols import InstrumentCatalog

    # No destructive uppercase suffix truncation on real tickers ending in M/C/Z
    assert normalize_broker_symbol("PLATINUM") == "PLATINUM"
    assert normalize_broker_symbol("QUALCOMM") == "QUALCOMM"
    assert normalize_broker_symbol("BROADCOM") == "BROADCOM"
    assert normalize_broker_symbol("ETHEREUM") == "ETHEREUM"
    # Known base with uppercase suffix still normalizes cleanly
    assert normalize_broker_symbol("USTECM") == "USTEC"
    assert normalize_broker_symbol("EURUSDC") == "EURUSD"

    # Build a 360-symbol catalog including explicit collisions (XAUUSDm + XAUUSDc + GOLD)
    raw_syms = ["XAUUSDm", "XAUUSDc", "GOLD", "PLATINUM", "QUALCOMM"] + [f"SYM{i:03d}m" for i in range(355)]
    assert len(raw_syms) == 360

    cat1 = InstrumentCatalog.build(
        raw_syms,
        provider_id="mt5_exness",
        server_id="Exness-MT5Real",
        account_type="standard",
        selected_symbols=raw_syms,
        revision=1,
    )
    assert cat1.raw_count == 360
    assert cat1.selected_count == 360
    assert cat1.collision_count == 1
    col = cat1.collisions[0]
    assert col.canonical_symbol == "XAUUSD"
    assert set(col.broker_symbols) == {"XAUUSDm", "XAUUSDc", "GOLD"}
    # Deterministic winner prefers configured suffix 'm' over 'c' and alias 'GOLD'
    assert col.chosen_broker_symbol == "XAUUSDm"
    assert cat1.alias_map["XAUUSD"] == "XAUUSDm"
    # All 3 colliding raw instruments remain preserved with distinct stable instrument_ids!
    assert len(col.instrument_ids) == 3
    assert len(set(col.instrument_ids)) == 3

    # Dynamic discovery of newly added instrument
    cat2 = InstrumentCatalog.build(
        [*raw_syms, "NEWCOINm"],
        provider_id="mt5_exness",
        server_id="Exness-MT5Real",
        account_type="standard",
        selected_symbols=[*raw_syms, "NEWCOINm"],
        revision=2,
        previous=cat1,
    )
    assert cat2.raw_count == 361
    assert cat2.discovered_new_symbols == ["NEWCOINm"]


