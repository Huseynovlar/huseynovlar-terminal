"""Unit & API tests for v2.2.0: Urgent Prod Fixes (Section 0), ETF Catalog (Section 1),
Options & Volatility / Black-Scholes (Section 2), and Portfolio/Accounts ETF & Options Support (Section 3).
"""

from __future__ import annotations

import math
from datetime import UTC, datetime, timedelta

import pytest

from app.core import dukascopy_feed
from app.core.config import normalize_itick_urls
from app.modules.options.black_scholes import (
    bs_price_and_greeks,
    compute_gex_and_pcr,
    compute_max_pain,
    compute_strategy_payoff,
    solve_implied_volatility,
)
from app.modules.options.providers import (
    parse_deribit_instrument_name,
    parse_occ_symbol,
)
from app.modules.pro_analytics.etf_catalog import ETF_CATALOG, ETF_CATEGORIES, compare_etfs

# ---------------------------------------------------------------------------
# Section 0: Prod Fixes (iTick URL normalization, Twelve Data / iTick / Dukascopy guards)
# ---------------------------------------------------------------------------


def test_normalize_itick_bare_hostnames() -> None:
    ws, rest = normalize_itick_urls("api-free.itick.org", "")
    assert ws == "wss://api-free.itick.org/forex"
    assert rest == "https://api-free.itick.org"

    ws2, rest2 = normalize_itick_urls("api-free", "api-free")
    assert ws2 == "wss://api-free.itick.org/forex"
    assert rest2 == "https://api-free.itick.org"

    ws3, rest3 = normalize_itick_urls("wss://api-free.itick.org/forex", "https://api-free.itick.org")
    assert ws3 == "wss://api-free.itick.org/forex"
    assert rest3 == "https://api-free.itick.org"


def test_twelvedata_and_itick_strict_rate_limiters_and_429_cb() -> None:
    dukascopy_feed.reset_provider_guards()
    try:
        # Twelve Data <= 6 req/min
        for _ in range(6):
            ok, reason = dukascopy_feed._acquire_twelvedata_slot()
            assert ok is True and reason == "ok"
        ok7, reason7 = dukascopy_feed._acquire_twelvedata_slot()
        assert ok7 is False and reason7 == "minute_cap"

        # 429 trips circuit breaker until 00:00 UTC
        dukascopy_feed._trip_twelvedata_429()
        ok_after, reason_after = dukascopy_feed._acquire_twelvedata_slot()
        assert ok_after is False
        assert "00:00 UTC" in reason_after
        rt = dukascopy_feed.get_provider_runtime_status()
        assert rt["twelvedata"]["status"] == "rate_limited"

        # iTick REST <= 4 req/min
        for _ in range(4):
            assert dukascopy_feed._acquire_itick_rest_slot() is True
        assert dukascopy_feed._acquire_itick_rest_slot() is False

        # Dukascopy circuit breaker
        assert dukascopy_feed._dukascopy_circuit_open() is False
        dukascopy_feed._trip_dukascopy_circuit("timeout (VPS blocked)")
        assert dukascopy_feed._dukascopy_circuit_open() is True
    finally:
        dukascopy_feed.reset_provider_guards()


# ---------------------------------------------------------------------------
# Section 1: Expanded ETF Catalog & Comparison
# ---------------------------------------------------------------------------


def test_etf_catalog_has_8_categories_and_80_plus_etfs() -> None:
    assert len(ETF_CATEGORIES) == 9  # "all" + 8 sub-categories
    assert len(ETF_CATALOG) >= 80
    for must_have in ("SPY", "VOO", "QQQ", "XLK", "TLT", "GLD", "IBIT", "SCHD", "VXUS", "TQQQ"):
        assert must_have in ETF_CATALOG
        assert ETF_CATALOG[must_have]["top_holdings"]
        assert ETF_CATALOG[must_have]["sectors"]

    comp = compare_etfs(["SPY", "QQQ", "SCHD"])
    assert comp["symbols"] == ["SPY", "QQQ", "SCHD"]
    assert len(comp["pairwise"]) == 3
    assert comp["correlation_matrix"]["SPY"]["SPY"] == 1.0
    assert comp["summary"]["lowest_ter_symbol"] == "SCHD"


# ---------------------------------------------------------------------------
# Section 2: Black-Scholes-Merton, IV Solver, Max Pain, GEX, Deribit/OCC Parsers
# ---------------------------------------------------------------------------


def test_black_scholes_put_call_parity_and_five_greeks() -> None:
    s, k, t, r, sigma = 500.0, 500.0, 0.25, 0.045, 0.22
    call = bs_price_and_greeks(s, k, t, r, sigma, "call")
    put = bs_price_and_greeks(s, k, t, r, sigma, "put")

    # Put-Call Parity: C - P == S - K * exp(-r*T)
    lhs = call["price"] - put["price"]
    rhs = s - k * math.exp(-r * t)
    assert abs(lhs - rhs) < 1e-3

    # Delta call - Delta put == 1.0 (for q=0)
    assert abs((call["delta"] - put["delta"]) - 1.0) < 1e-3
    assert call["gamma"] > 0 and abs(call["gamma"] - put["gamma"]) < 1e-5
    assert call["vega"] > 0 and abs(call["vega"] - put["vega"]) < 1e-4
    assert call["theta"] < 0
    assert call["rho"] > 0 and put["rho"] < 0


def test_implied_volatility_newton_raphson_roundtrip() -> None:
    s, k, t, r, true_iv = 100.0, 105.0, 45 / 365.0, 0.04, 0.35
    mkt_px = bs_price_and_greeks(s, k, t, r, true_iv, "call")["price"]
    solved = solve_implied_volatility(mkt_px, s, k, t, r, "call")
    assert solved is not None
    assert abs(solved - true_iv) < 1e-3


def test_max_pain_and_gex_calculation() -> None:
    contracts = [
        {
            "strike": 90.0,
            "option_type": "call",
            "open_interest": 100,
            "volume": 50,
            "gamma": 0.01,
            "iv": 25.0,
            "multiplier": 100.0,
        },
        {
            "strike": 100.0,
            "option_type": "call",
            "open_interest": 500,
            "volume": 200,
            "gamma": 0.04,
            "iv": 22.0,
            "multiplier": 100.0,
        },
        {
            "strike": 100.0,
            "option_type": "put",
            "open_interest": 450,
            "volume": 180,
            "gamma": 0.04,
            "iv": 23.0,
            "multiplier": 100.0,
        },
        {
            "strike": 110.0,
            "option_type": "put",
            "open_interest": 100,
            "volume": 40,
            "gamma": 0.01,
            "iv": 26.0,
            "multiplier": 100.0,
        },
    ]
    mp = compute_max_pain(contracts)
    assert mp["max_pain_strike"] == 100.0
    gex = compute_gex_and_pcr(contracts, spot=100.0)
    assert gex["call_oi_total"] == 600.0
    assert gex["put_oi_total"] == 550.0
    assert abs(gex["pcr_oi"] - round(550.0 / 600.0, 3)) < 1e-6
    assert len(gex["gex_profile"]) == 3


def test_deribit_and_occ_parsers() -> None:
    d = parse_deribit_instrument_name("BTC-27DEC26-100000-C")
    assert d is not None
    assert d["underlying"] == "BTC"
    assert d["expiration_date"] == "2026-12-27"
    assert d["strike"] == 100000.0
    assert d["option_type"] == "call"

    b = parse_deribit_instrument_name("ETH-26DEC26-3500-P-USDT")
    assert b is not None
    assert b["underlying"] == "ETH"
    assert b["option_type"] == "put"

    o = parse_occ_symbol("SPY261218C00600000")
    assert o is not None
    assert o["underlying"] == "SPY"
    assert o["expiration_date"] == "2026-12-18"
    assert o["strike"] == 600.0
    assert o["option_type"] == "call"


def test_strategy_payoff_long_call_and_iron_condor() -> None:
    lc = compute_strategy_payoff(
        spot=100.0,
        legs=[
            {
                "option_type": "call",
                "side": "long",
                "strike": 100.0,
                "premium": 5.0,
                "qty": 1.0,
                "iv": 25.0,
                "dte_days": 30,
                "multiplier": 100.0,
            }
        ],
    )
    assert lc["breakevens"] and abs(lc["breakevens"][0] - 105.0) < 1.5
    assert lc["max_loss"] == pytest.approx(-500.0, abs=1.0)
    assert lc["net_greeks"]["delta"] > 0


# ---------------------------------------------------------------------------
# API Integration Tests (Sections 1, 2, 3)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_etf_options_and_portfolio_greeks_endpoints(client) -> None:
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "admin", "email": "admin@huseynovlar.org", "password": "StrongPassword!123"},
    )
    assert boot.status_code in (200, 201)
    token = boot.json().get("access_token")
    admin_headers = {"Authorization": f"Bearer {token}"} if token else {}

    # 1. ETF Catalog & Compare
    r_cat = await client.get("/api/v1/pro-analytics/etf/catalog?category=crypto_etf", headers=admin_headers)
    assert r_cat.status_code == 200
    body_cat = r_cat.json()
    assert body_cat["total"] >= 7
    assert any(it["symbol"] == "IBIT" for it in body_cat["items"])

    r_cmp = await client.get("/api/v1/pro-analytics/etf/compare?symbols=SPY,QQQ", headers=admin_headers)
    assert r_cmp.status_code == 200
    assert r_cmp.json()["symbols"] == ["SPY", "QQQ"]

    # 2. Options Underlyings, Chain, Payoff & Volatility Indices
    r_und = await client.get("/api/v1/options/underlyings", headers=admin_headers)
    assert r_und.status_code == 200
    assert len(r_und.json()["crypto"]) == 3

    r_chain = await client.get("/api/v1/options/chain/SPY?range=atm10", headers=admin_headers)
    assert r_chain.status_code == 200
    chain_data = r_chain.json()
    assert chain_data["symbol"] == "SPY"
    assert chain_data["rows"]
    assert "field_freshness" in chain_data
    assert chain_data["analytics"]["max_pain_strike"] is not None

    r_payoff = await client.post(
        "/api/v1/options/strategy/payoff",
        headers=admin_headers,
        json={
            "spot": 590.0,
            "legs": [
                {
                    "option_type": "call",
                    "side": "long",
                    "strike": 590.0,
                    "premium": 8.5,
                    "qty": 1,
                    "iv": 18,
                    "dte_days": 30,
                    "multiplier": 100,
                }
            ],
        },
    )
    assert r_payoff.status_code == 200
    assert len(r_payoff.json()["points"]) >= 21

    r_vol = await client.get("/api/v1/options/volatility-indices", headers=admin_headers)
    assert r_vol.status_code == 200
    assert len(r_vol.json()["items"]) >= 6

    # 3. Accounts / Portfolio ETF + Option position CRUD & Net Greeks
    r_pf = await client.post(
        "/api/v1/portfolio/external",
        headers=admin_headers,
        json={"name": "Options & ETF Desk", "kind": "IBKR", "currency": "USD", "initial_cash_usd": 50000.0},
    )
    assert r_pf.status_code == 201
    pf_id = r_pf.json()["id"]

    exp_soon = (datetime.now(UTC).date() + timedelta(days=5)).isoformat()
    r_pos = await client.post(
        f"/api/v1/portfolio/external/{pf_id}/positions",
        headers=admin_headers,
        json={
            "symbol": f"SPY{exp_soon.replace('-', '')[2:]}C00600000",
            "asset_class": "option",
            "quantity": 2.0,
            "avg_price": 4.2,
            "current_price": 4.8,
            "underlying_symbol": "SPY",
            "contract_symbol": f"SPY{exp_soon.replace('-', '')[2:]}C00600000",
            "option_type": "call",
            "side": "long",
            "strike": 600.0,
            "expiration_date": exp_soon,
            "multiplier": 100.0,
            "avg_premium": 4.2,
        },
    )
    assert r_pos.status_code == 201

    r_risk = await client.get("/api/v1/portfolio/options-risk", headers=admin_headers)
    assert r_risk.status_code == 200
    risk = r_risk.json()
    assert risk["options_count"] >= 1
    assert len(risk["expiring_soon"]) >= 1
    assert risk["net_delta"] != 0.0

    # 4. Dynamic class-filtered /charts/providers & zero-500 ?provider=... handling
    for sym, expected_ac, must_have, must_exclude in (
        (
            "BTCUSD",
            "crypto",
            {"mt5_exness", "auto", "binance"},
            {
                "okx", "bybit", "kraken", "capital_com", "dukascopy", "cboe",
                "alpaca", "tiingo", "twelvedata", "stooq", "itick", "siftingio",
            },
        ),
        (
            "XAUUSD",
            "forex_metals",
            {"mt5_exness", "auto", "tiingo", "capital_com"},
            {"dukascopy", "cboe", "alpaca", "itick", "siftingio", "twelvedata", "stooq"},
        ),
        (
            "SPY",
            "us_equity_etf",
            {"mt5_exness", "auto", "alpaca", "capital_com"},
            {"dukascopy", "cboe", "binance", "tiingo", "twelvedata", "stooq", "itick", "siftingio"},
        ),
    ):
        r_prov = await client.get(f"/api/v1/charts/providers?symbol={sym}", headers=admin_headers)
        assert r_prov.status_code == 200
        pdata = r_prov.json()
        assert pdata["asset_class"] == expected_ac
        ids = {p["id"] for p in pdata["providers"]}
        assert must_have.issubset(ids)
        assert ids.isdisjoint(must_exclude)

    for sym, prov in (("XAUUSD", "tiingo"), ("SPY", "alpaca"), ("BTCUSD", "okx"), ("XAUUSD", "unknown_xyz")):
        r_ch = await client.get(f"/api/v1/charts/{sym}?timeframe=H1&provider={prov}", headers=admin_headers)
        assert r_ch.status_code == 200
