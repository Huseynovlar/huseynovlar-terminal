"""Chunk 4 integration tests: TFF, Macro horizon/COT, Onchain period, News 90d/sort,
Calendars DESC + Nager.Date/OPEX, BMAP AIS + ADS-B/ADSBDB, and 7-Layer Capital Graph."""

from __future__ import annotations

import pytest
from httpx import AsyncClient


async def _bootstrap_admin(client: AsyncClient) -> dict[str, str]:
    r = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "c4admin",
            "email": "c4admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Chunk4 Admin",
        },
    )
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


@pytest.mark.asyncio
async def test_chunk4_tff_and_macro_horizon(client: AsyncClient):
    auth_headers = await _bootstrap_admin(client)
    # 1. CFTC TFF report must succeed cleanly with 5 categories
    tff_resp = await client.get(
        "/api/v1/institutional/cot?contract=USTEC&report_type=tff&period=1Y",
        headers=auth_headers,
    )
    assert tff_resp.status_code == 200
    tff = tff_resp.json()
    assert tff["report_type"] == "tff"
    assert len(tff["categories"]) == 5
    assert len(tff["series"]) > 0

    # 2. Macro accepts `horizon` and includes real_yields_summary + cot_summary
    macro_resp = await client.get("/api/v1/institutional/macro?horizon=1Y", headers=auth_headers)
    assert macro_resp.status_code == 200
    macro = macro_resp.json()
    assert macro["horizon"] == "1Y"
    assert "real_yields_summary" in macro
    assert "spread_10y_3m" in macro["real_yields_summary"]
    assert "breakeven_10y_inflation" in macro["real_yields_summary"]
    assert isinstance(macro.get("cot_summary"), list)


@pytest.mark.asyncio
async def test_chunk4_ownership_no_nvda_default_and_7_layer_graph(client: AsyncClient):
    auth_headers = await _bootstrap_admin(client)
    # Empty query must NOT default to NVDA — returns market-wide overview
    sec_resp = await client.get("/api/v1/institutional/sec", headers=auth_headers)
    assert sec_resp.status_code == 200
    sec = sec_resp.json()
    assert sec["query"] == ""
    assert sec["cik"] == "MARKET"
    assert len(sec["form4"]) > 0
    assert len(sec["holders_13f"]) > 0

    # Market summary endpoint
    sum_resp = await client.get("/api/v1/institutional/ownership/summary", headers=auth_headers)
    assert sum_resp.status_code == 200
    summary = sum_resp.json()
    assert "insider_buy_sell_ratio" in summary
    assert len(summary["top_qoq_buys"]) > 0
    assert len(summary["sector_breakdown"]) > 0
    assert len(summary["crypto_treasuries"]) > 0

    # 7-layer Capital Connections Graph + Ego-Network filtering
    graph_resp = await client.get("/api/v1/institutional/ownership/graph", headers=auth_headers)
    assert graph_resp.status_code == 200
    graph = graph_resp.json()
    assert len(graph["layers_meta"]) == 7
    assert len(graph["nodes"]) >= 15
    assert len(graph["edges"]) >= 15

    ego_resp = await client.get("/api/v1/institutional/ownership/graph?q=MSFT", headers=auth_headers)
    assert ego_resp.status_code == 200
    ego = ego_resp.json()
    assert ego["center_node_id"] == "MSFT"
    assert all(e["source"] == "MSFT" or e["target"] == "MSFT" for e in ego["edges"])


@pytest.mark.asyncio
async def test_chunk4_calendars_desc_and_holidays_opex(client: AsyncClient):
    auth_headers = await _bootstrap_admin(client)
    # Holidays & Expirations (Nager.Date + OPEX / Quadruple Witching / CME / Deribit) DESC default
    hol_resp = await client.get("/api/v1/pro/calendar/holidays?year=2026", headers=auth_headers)
    assert hol_resp.status_code == 200
    hol = hol_resp.json()
    assert hol["source"] == "nager_date_and_opex"
    items = hol["items"]
    assert len(items) >= 24
    # Verify DESC order by date
    dates = [x["date"] for x in items]
    assert dates == sorted(dates, reverse=True)
    # Verify OPEX / Deribit / Quadruple Witching included
    kinds = {x.get("kind") for x in items}
    assert "expiration" in kinds
    assert "holiday" in kinds

    # Unlocks & Earnings DESC default
    u_resp = await client.get("/api/v1/intelligence/calendar/unlocks", headers=auth_headers)
    assert u_resp.status_code == 200
    u_dates = [x["date"] for x in u_resp.json()["items"]]
    assert u_dates == sorted(u_dates, reverse=True)

    e_resp = await client.get("/api/v1/intelligence/calendar/earnings", headers=auth_headers)
    assert e_resp.status_code == 200
    e_dates = [x["date"] for x in e_resp.json()["items"]]
    assert e_dates == sorted(e_dates, reverse=True)


@pytest.mark.asyncio
async def test_chunk4_bmap_ais_adsb_and_adsbdb(client: AsyncClient):
    auth_headers = await _bootstrap_admin(client)
    bmap_resp = await client.get("/api/v1/institutional/bmap?include_aircraft=true", headers=auth_headers)
    assert bmap_resp.status_code == 200
    bmap = bmap_resp.json()
    assert len(bmap["vessels"]) > 0
    assert len(bmap["aircraft"]) > 0
    assert "alerts" in bmap

    first_v = bmap["vessels"][0]
    assert "track" in first_v
    assert "linked_commodities" in first_v

    # Category filter
    oil_resp = await client.get("/api/v1/institutional/bmap?category=oil", headers=auth_headers)
    assert oil_resp.status_code == 200
    assert all(v["cargo_category"] == "oil" for v in oil_resp.json()["vessels"])

    # ADSBDB enrichment endpoint (military aircraft -> route hidden fallback or live ADSBDB)
    ac_resp = await client.get("/api/v1/institutional/bmap/aircraft/ae1234?callsign=FORTE11", headers=auth_headers)
    assert ac_resp.status_code == 200
    ac = ac_resp.json()
    assert ac["icao24"] == "ae1234"
    assert "route_label" in ac
