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

        # Live tick with broker UTC+3 offset (+10_800_000 ms) must normalize to current UTC ms
        import time as _time

        now_ms = int(_time.time() * 1000)
        await mt5_feed_manager.handle_message(
            {"type": "tick", "symbol": "XAUUSD", "bid": 2650.0, "ask": 2650.2, "time_msc": now_ms + 10_800_000}
        )
        recent = market_ws_hub.get_recent_ticks("XAUUSD", limit=5)
        assert recent
        assert abs(int(recent[-1]["ts_ms"]) - now_ms) < 5_000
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
        # XAUUSD has active mt5_exness -> mt5_live suppressed to prevent mixing
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "XAUUSD", "source": "mt5_live"}) is False  # type: ignore[arg-type]
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "XAUUSD", "source": "mt5_exness"}) is True  # type: ignore[arg-type]
        # ETHUSD has no active mt5_exness -> mt5_live delivered to explicit mt5_exness subscriber, blocked for Auto
        assert hub._should_deliver(ws_mt5, "tick", {"symbol": "ETHUSD", "source": "mt5_live"}) is True  # type: ignore[arg-type]
        assert hub._should_deliver(ws_auto, "tick", {"symbol": "ETHUSD", "source": "mt5_live"}) is False  # type: ignore[arg-type]
    finally:
        await mt5_feed_manager.unregister(sock)  # type: ignore[arg-type]
        mt5_feed_manager.reset_for_tests()

