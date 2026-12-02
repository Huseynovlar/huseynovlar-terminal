from __future__ import annotations

from datetime import UTC, datetime
from unittest.mock import AsyncMock, patch

import pytest

from app.core import dukascopy_feed, market_data
from app.core.config import Settings
from app.core.market_ws_hub import ServerMarketWsHub, classify_instrument_type
from app.modules.pro_analytics.dividends_engine import get_dividend_detail, is_dividend_eligible_symbol


def test_sanitize_ohlc_bars_rejects_zero_nan_outliers_and_dedups() -> None:
    raw = [
        {"time": 1000, "open": 0.0, "high": 25.0, "low": 0.0, "close": 25.0, "volume": 10},  # zero -> drop
        {"time": 1060, "open": 25.0, "high": 26.0, "low": 24.5, "close": 25.5, "volume": 10},
        {"time": 1120, "open": 25.5, "high": 26.2, "low": 25.1, "close": 25.8, "volume": 12},
        {"time": 1180, "open": 25.8, "high": 26.4, "low": 25.3, "close": 26.0, "volume": 15},
        {"time": 1240, "open": 1.0, "high": 1.2, "low": 0.9, "close": 1.0, "volume": 5},  # >40% outlier -> drop
        {"time": 1300, "open": 26.0, "high": 25.5, "low": 26.5, "close": 26.2, "volume": 8},  # inverted H/L -> fix
        {"time": 1300, "open": 26.1, "high": 26.8, "low": 25.9, "close": 26.4, "volume": 9},  # dup ts -> keep last
        {"time": 1360, "open": float("nan"), "high": 26.5, "low": 26.0, "close": 26.2, "volume": 1},  # NaN -> drop
    ]
    cleaned = market_data.sanitize_ohlc_bars(raw)
    assert [b["time"] for b in cleaned] == [1060, 1120, 1180, 1300]
    for b in cleaned:
        assert b["open"] > 0 and b["high"] > 0 and b["low"] > 0 and b["close"] > 0
        assert b["low"] <= min(b["open"], b["close"]) <= max(b["open"], b["close"]) <= b["high"]


def test_to_binance_symbol_supports_avaxusd_and_excludes_fx_metals() -> None:
    assert market_data.to_binance_symbol("AVAXUSD") == "AVAXUSDT"
    assert market_data.to_binance_symbol("AVAX-USD") == "AVAXUSDT"
    assert market_data.to_binance_symbol("ETHUSD") == "ETHUSDT"
    assert market_data.to_binance_symbol("XAUUSD") is None
    assert market_data.to_binance_symbol("EURUSD") is None


def test_dukascopy_weekend_safe_healthcheck_urls() -> None:
    # Saturday 2026-12-05 UTC -> last valid trading day must be Friday 2026-12-04
    sat = datetime(2026, 12, 5, 12, 0, tzinfo=UTC)
    td_sat = dukascopy_feed.last_valid_dukascopy_trading_day(sat)
    assert td_sat.weekday() == 4
    urls = dukascopy_feed.build_dukascopy_healthcheck_urls(sat)
    assert any("EURUSD/2026/11/04/BID_candles_min_1.bi5" in u for u in urls)

    # Sunday 2026-12-06 UTC -> last valid trading day must also be Friday 2026-12-04
    sun = datetime(2026, 12, 6, 18, 0, tzinfo=UTC)
    td_sun = dukascopy_feed.last_valid_dukascopy_trading_day(sun)
    assert td_sun.weekday() == 4


def test_config_provider_endpoints_exact_defaults() -> None:
    s = Settings(environment="test")
    assert s.alpaca_endpoint == "https://paper-api.alpaca.markets/v2"
    assert s.alpaca_iex_ws_url == "wss://stream.data.alpaca.markets/v2/iex"
    assert s.itick_rest_base == "https://api-free.itick.org"
    assert s.itick_fx_ws_url == "wss://api-free.itick.org/forex"
    assert s.tiingo_fx_ws_url == "wss://api.tiingo.com/fx"
    assert s.okx_public_ws_url == "wss://ws.okx.com/ws/v5/public"
    assert ":8443" not in s.okx_public_ws_url


def test_normalized_market_tick_schema_and_telemetry() -> None:
    hub = ServerMarketWsHub()
    entry = hub.record_tick("XAUUSD", 2650.1, 2650.4, source="itick_free", min_interval=0.0, ts_ms=1_700_000_000_000)
    assert entry is not None
    assert entry["instrument_type"] == "commodity"
    assert entry["provider"] == "itick_free"
    assert entry["source_timestamp"] == 1_700_000_000_000
    assert isinstance(entry["received_timestamp"], int)
    assert entry["is_delayed"] is False
    assert classify_instrument_type("SPY") == "etf"
    assert classify_instrument_type("EURUSD") == "forex"
    assert classify_instrument_type("US500") == "cash_index"
    tel = hub.get_provider_telemetry()
    assert "itick_free" in tel
    assert tel["itick_free"]["provider_status"] == "connected"
    assert tel["itick_free"]["last_message_at"] is not None


@pytest.mark.asyncio
async def test_dividends_no_fake_xauusd_corp() -> None:
    assert is_dividend_eligible_symbol("XAUUSD") is False
    assert is_dividend_eligible_symbol("AVAXUSD") is False
    assert is_dividend_eligible_symbol("EURUSD") is False
    assert is_dividend_eligible_symbol("AAPL") is True
    assert is_dividend_eligible_symbol("SCHD") is True

    gold = await get_dividend_detail("XAUUSD")
    assert gold["applicable"] is False
    assert "Corp." not in gold["name"]
    assert gold["message"] == "Дивиденды применимы только к акциям и ETF"
    assert gold["history_15y"] == []

    aapl = await get_dividend_detail("AAPL")
    assert aapl["applicable"] is True
    assert aapl["symbol"] == "AAPL"


async def _auth_headers(client) -> dict[str, str]:
    resp = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "bug4admin",
            "email": "bug4admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Bug4 Admin",
        },
    )
    assert resp.status_code == 201, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


@pytest.mark.asyncio
async def test_charts_ethusd_m15_no_greenlet_spawn_500(client) -> None:
    auth_headers = await _auth_headers(client)
    # Ensure ETHUSD exists in AssetHub so asset.logo_url would have triggered MissingGreenlet after commit
    await client.post(
        "/api/v1/assets",
        headers=auth_headers,
        json={"code": "ETHUSD", "name": "Ethereum / USD", "group": "crypto", "category": "crypto"},
    )
    fake_chart = {
        "asset_code": "ETHUSD",
        "yahoo_symbol": "ETH-USD",
        "name": "ETHUSD",
        "currency": "USD",
        "price": 3250.5,
        "change_pct": 1.2,
        "timeframe": "M15",
        "requested_timeframe": "M15",
        "source": "binance_vision",
        "logo_url": "/api/v1/assets/logo/ETHUSD",
        "bars": [
            {
                "time": 1_700_000_000 + i * 900,
                "open": 3200.0 + i,
                "high": 3210.0 + i,
                "low": 3195.0 + i,
                "close": 3205.0 + i,
                "volume": 100.0,
            }
            for i in range(30)
        ],
    }
    with patch("app.modules.charts.router.fetch_yahoo_chart", new=AsyncMock(return_value=fake_chart)):
        resp = await client.get(
            "/api/v1/charts/ETHUSD?timeframe=M15&limit=1000&market_only=true&provider=auto",
            headers=auth_headers,
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["asset_code"] == "ETHUSD"
    assert len(body["bars"]) == 30


@pytest.mark.asyncio
async def test_ops_market_keys_excludes_cboe_and_exposes_telemetry(client) -> None:
    auth_headers = await _auth_headers(client)
    with patch("app.modules.ops.router._probe_public_provider", new=AsyncMock(return_value=(True, 42))):
        resp = await client.get("/api/v1/ops/settings/market-keys", headers=auth_headers)
    assert resp.status_code == 200
    items = resp.json()["items"]
    ids = {it["id"] for it in items}
    assert "cboe" not in ids
    assert {
        "dukascopy",
        "binance_vision",
        "okx_public",
        "bybit_public",
        "kraken_public",
        "deribit_public",
        "stooq_daily",
        "digitraffic",
        "gdelt",
        "bls",
        "itick",
        "tiingo",
        "alpaca",
        "finnhub",
        "siftingio",
        "twelvedata",
        "oanor",
        "fred",
        "eia",
        "openwaters",
        "coinmarketcal",
    } <= ids
    duka = next(it for it in items if it["id"] == "dukascopy")
    assert duka["status"] == "Доступен"
    assert duka["connected"] is True
    assert duka["category"] == "market_keys"
    assert "provider_status" in duka
    assert "reconnect_count" in duka
    assert duka["latency_ms"] == 42
