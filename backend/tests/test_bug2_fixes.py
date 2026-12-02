"""Regression tests for bug-2.md backend fixes."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


async def _auth_headers(client: AsyncClient) -> dict[str, str]:
    resp = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "bug2admin",
            "email": "bug2admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Bug2 Admin",
        },
    )
    assert resp.status_code == 201, resp.text
    token = resp.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_bug2_bmap_satellites_all_and_multi_group(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    r_all = await client.get("/api/v1/institutional/bmap/satellites?group=all&limit=35", headers=headers)
    assert r_all.status_code == 200, r_all.text
    d_all = r_all.json()
    assert d_all["group"] == "all"
    assert d_all["count"] > 0
    assert len(d_all["satellites"]) == d_all["count"]

    r_multi = await client.get(
        "/api/v1/institutional/bmap/satellites?group=stations,gnss,weather&limit=20", headers=headers
    )
    assert r_multi.status_code == 200, r_multi.text
    d_multi = r_multi.json()
    assert d_multi["group"] == "stations,gnss,weather"
    assert d_multi["count"] > 0

    r_bad = await client.get("/api/v1/institutional/bmap/satellites?group=invalid_grp", headers=headers)
    assert r_bad.status_code == 422


@pytest.mark.asyncio
async def test_bug2_accounts_summary_not_shadowed(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    r = await client.get("/api/v1/accounts/summary?env=live", headers=headers)
    assert r.status_code == 200, r.text
    data = r.json()
    assert "total_balance_usd" in data
    assert "total_equity_usd" in data
    assert "pnl_today_usd" in data
    assert "daily_dd_pct" in data
    assert isinstance(data["accounts"], list)


@pytest.mark.asyncio
async def test_bug2_alerts_history_delete_not_shadowed(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    # Clear alert history must NOT be captured by DELETE /alerts/{alert_id} (which returned 404)
    r = await client.delete("/api/v1/pro/alerts/history", headers=headers)
    assert r.status_code == 200, r.text
    assert r.json() == {"cleared": True}


@pytest.mark.asyncio
async def test_bug2_rolling_windows_resilient_and_commodities_weather(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    r_rw = await client.get("/api/v1/markets/rolling-windows?symbols=XAUUSD,DXY,USOIL,VIX", headers=headers)
    assert r_rw.status_code == 200, r_rw.text
    assert "items" in r_rw.json()

    r_comm = await client.get("/api/v1/pro-analytics/commodities/desk", headers=headers)
    assert r_comm.status_code == 200, r_comm.text
    weather = r_comm.json()["weather_nhc"]
    assert isinstance(weather.get("storms"), list)
    assert len(weather["storms"]) > 0
