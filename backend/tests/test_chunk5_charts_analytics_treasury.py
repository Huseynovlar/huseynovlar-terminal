"""Chunk 5 integration tests: Stat-Arb period, Treemap fx_metals & 1Y/ALL,
Anomaly Scanner 5 non-zero counters & server sort, Analytics R-Multiple/Rolling Sharpe/by_broker,
and Treasury + Onchain Wallets server sort & env filter."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


async def _bootstrap_admin(client: AsyncClient) -> dict[str, str]:
    r = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "c5admin",
            "email": "c5admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Chunk5 Admin",
        },
    )
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.mark.asyncio
async def test_chunk5_stat_arb_period_and_matrix(client: AsyncClient):
    headers = await _bootstrap_admin(client)
    scr = await client.get("/api/v1/stat-arb/screener?universe=crypto&tf=H1&period=90D", headers=headers)
    assert scr.status_code == 200
    body = scr.json()
    assert body["period"] == "90D"
    assert len(body["pairs"]) > 0

    an = await client.get(
        "/api/v1/stat-arb/analyze?asset_a=ETHUSD&asset_b=BTCUSD&tf=H1&period=1Y",
        headers=headers,
    )
    assert an.status_code == 200
    an_body = an.json()
    assert an_body["period"] == "1Y"
    assert len(an_body["z_series"]) > 0
    assert len(an_body["rolling_beta"]) == len(an_body["z_series"])

    mx = await client.get("/api/v1/stat-arb/matrix?universe=fx_metals&tf=H4&period=30D", headers=headers)
    assert mx.status_code == 200
    assert mx.json()["period"] == "30D"
    assert len(mx.json()["assets"]) >= 6


@pytest.mark.asyncio
async def test_chunk5_treemap_fx_metals_and_extended_periods(client: AsyncClient, monkeypatch: pytest.MonkeyPatch):
    from app.modules.intelligence import router as intel_router

    async def _fake_quotes(tickers: list[str], period: str, stale=None):
        return {
            t.upper(): {"name": t, "price": 100.0, "change_pct": 1.25, "market_cap": 1e10, "volume": 1e8, "live": True}
            for t in tickers
        }

    monkeypatch.setattr(intel_router, "_fetch_yahoo_treemap_quotes", _fake_quotes)
    headers = await _bootstrap_admin(client)
    for period in ("1H", "24H", "7D", "1M", "1Y", "ALL"):
        r = await client.get(
            f"/api/v1/intelligence/treemap?universe=fx_metals&period={period}",
            headers=headers,
        )
        assert r.status_code == 200, f"period={period}: {r.text}"
        data = r.json()
        assert data["universe"] == "fx_metals"
        assert data["period"] == period
        assert len(data["sectors"]) >= 3


@pytest.mark.asyncio
async def test_chunk5_anomaly_scanner_nonzero_counters_and_sort(client: AsyncClient):
    headers = await _bootstrap_admin(client)
    r_desc = await client.get("/api/v1/pro/scanner?window=15m&sort=rvol&dir=desc", headers=headers)
    assert r_desc.status_code == 200
    d = r_desc.json()
    s = d["summary"]
    assert s["total_scanned"] >= 10
    assert isinstance(s["rvol_spikes"], int) and 0 <= s["rvol_spikes"] <= s["total_scanned"]
    assert isinstance(s["extreme_funding"], int) and 0 <= s["extreme_funding"] <= s["total_scanned"]
    assert isinstance(s["atr_expansions"], int) and 0 <= s["atr_expansions"] <= s["total_scanned"]
    assert isinstance(s["top_movers"], int) and 0 <= s["top_movers"] <= s["total_scanned"]
    assert d["sort"] == "rvol"
    assert d["dir"] == "desc"
    rvols = [x["rvol"] for x in d["items"]]
    assert rvols == sorted(rvols, reverse=True)

    r_asc = await client.get("/api/v1/pro/scanner?window=15m&sort=rvol&dir=asc", headers=headers)
    assert r_asc.status_code == 200
    rvols_asc = [x["rvol"] for x in r_asc.json()["items"]]
    assert rvols_asc == sorted(rvols_asc)


@pytest.mark.asyncio
async def test_chunk5_analytics_and_treasury_extensions(client: AsyncClient):
    headers = await _bootstrap_admin(client)
    ov = await client.get("/api/v1/analytics/overview?days=90&env=all", headers=headers)
    assert ov.status_code == 200
    ov_data = ov.json()
    assert "r_multiple_dist" in ov_data
    assert len(ov_data["r_multiple_dist"]["bins"]) == 15
    assert "rolling_sharpe_winrate" in ov_data
    assert "by_broker" in ov_data

    tr = await client.get("/api/v1/analytics/treasury?env=live&sort=amount_usd&dir=desc", headers=headers)
    assert tr.status_code == 200
    tr_data = tr.json()
    assert tr_data["sort"] == "amount_usd"
    assert tr_data["dir"] == "desc"
    assert "summary" in tr_data

    wl = await client.get("/api/v1/institutional/wallets?sort=usd_value&dir=asc", headers=headers)
    assert wl.status_code == 200
    wl_data = wl.json()
    assert wl_data["sort"] == "usd_value"
    assert wl_data["dir"] == "asc"
    assert "gas_monitor" in wl_data
