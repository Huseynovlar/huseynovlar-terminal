"""Chunk 7 integration tests: all 17 Pro Analytical modules, ETF Overlap/Look-Through/PDF,
EOD Desk Briefs + Side-by-Side Diff + PDF, Research Notes, Screener Presets, Risk Budget/Kelly."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


async def _bootstrap_admin(client: AsyncClient) -> dict[str, str]:
    r = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "c7admin",
            "email": "c7admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Chunk7 Admin",
        },
    )
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.mark.asyncio
async def test_chunk7_market_quant_modules(client: AsyncClient):
    headers = await _bootstrap_admin(client)

    comp = await client.get("/api/v1/pro-analytics/comp?symbols=XAUUSD,SPY,BTCUSD&points=60", headers=headers)
    assert comp.status_code == 200
    assert len(comp.json()["series"]) == 3

    seas = await client.get("/api/v1/pro-analytics/seasonality?symbol=XAUUSD&years=8", headers=headers)
    assert seas.status_code == 200
    assert len(seas.json()["monthly_summary"]) == 12
    assert len(seas.json()["session_edge"]) == 24

    formula = await client.get("/api/v1/pro-analytics/formula?expr=XAUUSD/XAGUSD&tf=H1&bars=60", headers=headers)
    assert formula.status_code == 200
    assert len(formula.json()["bars"]) == 60

    fxc = await client.get("/api/v1/pro-analytics/fxc?tf=1h", headers=headers)
    assert fxc.status_code == 200
    assert len(fxc.json()["currencies"]) == 9
    assert len(fxc.json()["matrix"]) == 9

    rrg = await client.get("/api/v1/pro-analytics/rrg?universe=sp500&tail=5", headers=headers)
    assert rrg.status_code == 200
    assert len(rrg.json()["nodes"]) >= 10

    wei = await client.get("/api/v1/pro-analytics/wei-glco", headers=headers)
    assert wei.status_code == 200
    assert wei.json()["spreads"]["gold_silver_ratio"] > 0

    farv = await client.get("/api/v1/pro-analytics/fa-rv?symbol=AAPL", headers=headers)
    assert farv.status_code == 200
    assert len(farv.json()["quarters"]) >= 8
    assert len(farv.json()["peers"]) >= 4

    gex = await client.get("/api/v1/pro-analytics/options/gex?underlying=BTC", headers=headers)
    assert gex.status_code == 200
    gex_body = gex.json()
    assert gex_body["zero_gamma_usd"] > 0
    assert gex_body["call_wall_usd"] > 0
    assert gex_body["put_wall_usd"] > 0

    levels = await client.get("/api/v1/pro-analytics/market-levels?symbol=XAUUSD", headers=headers)
    assert levels.status_code == 200
    assert levels.json()["pdh"] >= levels.json()["pdl"]

    carry = await client.get("/api/v1/pro-analytics/fx-carry", headers=headers)
    assert carry.status_code == 200
    assert len(carry.json()["pairs"]) >= 10


@pytest.mark.asyncio
async def test_chunk7_diversification_etf_and_pdf(client: AsyncClient):
    headers = await _bootstrap_admin(client)

    ov = await client.get("/api/v1/pro-analytics/diversification/overlap?funds=SPY,QQQ,VTI", headers=headers)
    assert ov.status_code == 200
    ov_body = ov.json()
    assert ov_body["average_overlap_pct"] > 0
    assert len(ov_body["matrix"]) == 3

    imp = await client.post(
        "/api/v1/pro-analytics/diversification/import-csv",
        headers=headers,
        json={
            "symbol": "VWCE",
            "fund_name": "Vanguard FTSE All-World UCITS",
            "csv_text": (
                "ticker,name,weight,sector,country\n"
                "AAPL,Apple,4.2,Technology,US\nMSFT,Microsoft,3.8,Technology,US\n"
            ),
        },
    )
    assert imp.status_code == 201
    assert imp.json()["holdings_count"] == 2

    lt = await client.post(
        "/api/v1/pro-analytics/diversification/lookthrough",
        headers=headers,
        json={
            "total_capital_usd": 100000,
            "allocations": [
                {"symbol": "SPY", "weight_pct": 50},
                {"symbol": "TLT", "weight_pct": 25},
                {"symbol": "GLD", "weight_pct": 25},
            ],
        },
    )
    assert lt.status_code == 200
    lt_body = lt.json()
    assert 0 <= lt_body["scorecard"]["score"] <= 100
    assert len(lt_body["stress_tests"]) == 5
    assert len(lt_body["hedging_finder"]) > 0

    bt = await client.post(
        "/api/v1/pro-analytics/diversification/backtest",
        headers=headers,
        json={
            "allocations": [{"symbol": "SPY", "weight_pct": 60}, {"symbol": "BND", "weight_pct": 40}],
            "initial_capital": 10000,
            "monthly_dca": 500,
            "years": 5,
            "rebalance": "quarterly",
            "inflation_adjust": True,
        },
    )
    assert bt.status_code == 200
    assert len(bt.json()["portfolio"]["curve"]) == 60

    reb = await client.post(
        "/api/v1/pro-analytics/diversification/rebalance",
        headers=headers,
        json={
            "current_positions": [
                {"symbol": "SPY", "value_usd": 60000, "price_usd": 600},
                {"symbol": "TLT", "value_usd": 15000, "price_usd": 95},
            ],
            "target_weights": {"SPY": 60, "TLT": 40},
            "new_cash_usd": 5000,
            "buy_only": True,
        },
    )
    assert reb.status_code == 200
    assert all(t["action"] != "SELL" for t in reb.json()["trades"])

    pdf = await client.get("/api/v1/pro-analytics/diversification/pdf?funds=SPY,QQQ,GLD", headers=headers)
    assert pdf.status_code == 200
    assert pdf.headers["content-type"] == "application/pdf"
    assert pdf.content.startswith(b"%PDF-1.4")


@pytest.mark.asyncio
async def test_chunk7_briefs_screener_notes_and_risk_modules(client: AsyncClient):
    headers = await _bootstrap_admin(client)

    b1 = await client.post(
        "/api/v1/pro-analytics/briefs/generate",
        headers=headers,
        json={"period_type": "daily", "period_key": "2026-12-01", "env": "live"},
    )
    assert b1.status_code == 201
    b1_id = b1.json()["id"]

    b2 = await client.post(
        "/api/v1/pro-analytics/briefs/generate",
        headers=headers,
        json={"period_type": "daily", "period_key": "2026-12-02", "env": "live"},
    )
    assert b2.status_code == 201
    b2_id = b2.json()["id"]

    patched = await client.patch(
        f"/api/v1/pro-analytics/briefs/{b1_id}/notes",
        headers=headers,
        json={"trader_notes": "Дисциплина соблюдена, проскальзывание низкое."},
    )
    assert patched.status_code == 200
    assert "Дисциплина" in patched.json()["trader_notes"]

    diff = await client.get(f"/api/v1/pro-analytics/briefs/diff?left_id={b1_id}&right_id={b2_id}", headers=headers)
    assert diff.status_code == 200
    assert "delta" in diff.json()

    pdf = await client.get(f"/api/v1/pro-analytics/briefs/{b1_id}/pdf", headers=headers)
    assert pdf.status_code == 200
    assert pdf.content.startswith(b"%PDF-1.4")

    # Screener & presets
    scr = await client.get("/api/v1/pro-analytics/screener?above_ema200=true&rvol_min=1.0", headers=headers)
    assert scr.status_code == 200
    assert scr.json()["total"] > 0

    pr = await client.post(
        "/api/v1/pro-analytics/screener/presets",
        headers=headers,
        json={"name": "Momentum Squeeze", "filters": {"above_ema200": True, "bb_squeeze": True}, "auto_alert": True},
    )
    assert pr.status_code == 201
    pr_id = pr.json()["id"]
    assert (await client.delete(f"/api/v1/pro-analytics/screener/presets/{pr_id}", headers=headers)).status_code == 200

    # Research Notes
    note = await client.post(
        "/api/v1/pro-analytics/research-notes",
        headers=headers,
        json={
            "symbol": "XAUUSD",
            "title": "Пробой зоны PDH на Лондоне",
            "body_markdown": "Объём выше среднего, ждём ретест VWAP.",
            "tags": ["breakout", "london"],
            "timeframe": "M15",
            "price_ref": 2742.5,
        },
    )
    assert note.status_code == 201
    notes_list = await client.get("/api/v1/pro-analytics/research-notes?symbol=XAUUSD", headers=headers)
    assert notes_list.status_code == 200
    assert notes_list.json()["total"] == 1

    # Risk budget, Playbook, Multi-EA DD, Port Risk
    assert (await client.get("/api/v1/pro-analytics/risk-budget?env=live", headers=headers)).status_code == 200
    assert (await client.get("/api/v1/pro-analytics/playbook?env=live", headers=headers)).status_code == 200
    assert (await client.get("/api/v1/pro-analytics/multi-ea-drawdown?env=live", headers=headers)).status_code == 200
    assert (await client.get("/api/v1/pro-analytics/port-risk?env=live", headers=headers)).status_code == 200
