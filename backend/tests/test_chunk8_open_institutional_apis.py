"""Chunk 8 Open Institutional APIs tests (Sections 1–13 & Graceful Fallback)."""

from __future__ import annotations

import pytest
from httpx import AsyncClient

from app.core.watchdog import is_us_gb_bank_holiday


async def _auth_headers(client: AsyncClient) -> dict[str, str]:
    resp = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "c8admin",
            "email": "c8admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Chunk8 Admin",
        },
    )
    assert resp.status_code == 201, resp.text
    token = resp.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_chunk8_macro_open_desk_and_graceful_key_fallback(client: AsyncClient) -> None:
    headers = await _auth_headers(client)
    r = await client.get("/api/v1/institutional/macro/open-desk?us10y=4.42", headers=headers)
    assert r.status_code == 200
    data = r.json()

    # Section 1.1 BIS (40+ central banks)
    assert data["bis"]["total_central_banks"] >= 40
    assert len(data["bis"]["policy_rates"]) >= 40

    # Section 1.2 ECB AAA yield curve vs US
    assert len(data["ecb"]["yield_curve_comparison"]) >= 8
    assert len(data["ecb"]["hicp_breakdown"]) == 4

    # Section 1.3 EIA + 12.1 GIE + 12.5 BLS + 12.6 USDA graceful fallback when keys not set
    for section in ("eia", "gie", "bls", "usda"):
        assert section in data
        assert data[section]["status"] in ("ok", "key_not_configured")

    # Section 8–11 Treasury, FedWatch/GDPNow, COMEX, FRED Macro Regime, NY Fed, Cleveland Fed, Cboe, TIC, OECD
    assert data["treasury_fiscal"]["debt_to_penny_t"] > 30.0
    assert len(data["treasury_fiscal"]["auctions"]) >= 4
    assert data["fedwatch_gdpnow"]["gdpnow"]["estimate_pct"] is not None
    assert len(data["fedwatch_gdpnow"]["fedwatch"]["meetings"]) >= 4
    assert data["comex"]["gold"]["registered_oz"] > 0
    assert data["comex"]["silver"]["registered_oz"] > 0
    assert data["macro_regime"]["quadrant"] in ("Goldilocks", "Reflation", "Stagflation", "Risk-Off")
    assert data["nyfed"]["rates"]["sofr_pct"] > 0
    assert data["cleveland_fed"]["cpi_yoy_pct"] > 0
    assert "VIX" in data["cboe"]["indices"] and "GVZ" in data["cboe"]["indices"] and "OVX" in data["cboe"]["indices"]
    assert len(data["tic_oecd"]["tic_holders"]) >= 10
    assert len(data["tic_oecd"]["oecd_cli"]) >= 5


@pytest.mark.asyncio
async def test_chunk8_bmap_layers_satellites_weather_portwatch_countries_and_sanctions(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    # BMAP vessels screened by OpenSanctions Maritime (IMO/MMSI)
    r_bmap = await client.get("/api/v1/institutional/bmap", headers=headers)
    assert r_bmap.status_code == 200
    bmap_data = r_bmap.json()
    assert "sanctioned_vessels_count" in bmap_data
    assert bmap_data["sanctioned_vessels_count"] >= 1
    assert any(v.get("sanctioned") and v.get("shadow_fleet") for v in bmap_data["vessels"])

    # Section 2 layers: NASA FIRMS, USGS M>=4.5, Cloudflare Radar
    r_layers = await client.get("/api/v1/institutional/bmap/layers", headers=headers)
    assert r_layers.status_code == 200
    layers = r_layers.json()
    assert len(layers["firms"]["points"]) >= 1
    assert len(layers["earthquakes"]["items"]) >= 1
    assert len(layers["cloudflare_radar"]["anomalies"]) >= 1

    # Section 4: CelesTrak GP JSON
    r_sat = await client.get("/api/v1/institutional/bmap/satellites?group=stations", headers=headers)
    assert r_sat.status_code == 200
    assert r_sat.json()["count"] >= 1
    assert "OBJECT_NAME" in r_sat.json()["satellites"][0]

    # Section 7.3 + 12.2: Open-Meteo + NOAA NHC
    r_wx = await client.get("/api/v1/institutional/bmap/weather", headers=headers)
    assert r_wx.status_code == 200
    assert len(r_wx.json()["hubs"]) >= 4

    # Section 10.1: IMF PortWatch
    r_pw = await client.get("/api/v1/institutional/bmap/portwatch", headers=headers)
    assert r_pw.status_code == 200
    assert len(r_pw.json()["chokepoints"]) >= 5

    # Section 6: Country Choropleth & Dossier
    r_c = await client.get("/api/v1/institutional/bmap/countries?metric=oil_reserves_bb", headers=headers)
    assert r_c.status_code == 200
    assert len(r_c.json()["countries"]) >= 10

    r_aze = await client.get("/api/v1/institutional/bmap/countries/AZE", headers=headers)
    assert r_aze.status_code == 200
    assert r_aze.json()["iso3"] == "AZE"
    assert r_aze.json()["gold_reserves_t"] > 0


@pytest.mark.asyncio
async def test_chunk8_ownership_sanctions_ftd_xbrl_efts_lda_fx_onchain_fda_ai(client: AsyncClient) -> None:
    headers = await _auth_headers(client)

    # OpenSanctions Screener + Layer 8 in Capital Connections Graph
    r_sanc = await client.get("/api/v1/institutional/sanctions?q=0x8589", headers=headers)
    assert r_sanc.status_code == 200
    assert r_sanc.json()["total"] >= 1

    r_graph = await client.get("/api/v1/institutional/ownership/graph?layers=13f,opensanctions", headers=headers)
    assert r_graph.status_code == 200
    assert "opensanctions" in r_graph.json()["active_layers"]

    # FTD / Short Squeeze Monitor
    r_ftd = await client.get("/api/v1/institutional/ftd?sort_by=squeeze_score&sort_dir=desc", headers=headers)
    assert r_ftd.status_code == 200
    items = r_ftd.json()["items"]
    assert len(items) >= 5
    assert items[0]["squeeze_score"] >= items[-1]["squeeze_score"]

    # SEC XBRL DCF / Reverse-DCF & 10-K Risk Diff
    r_xbrl = await client.get("/api/v1/institutional/xbrl/NVDA?wacc=9.5&terminal_growth=3.0", headers=headers)
    assert r_xbrl.status_code == 200
    assert r_xbrl.json()["dcf"]["fair_value_usd"] > 0
    assert r_xbrl.json()["risk_diff_10k"]["new_risks_added"]

    # SEC EDGAR EFTS
    r_efts = await client.get("/api/v1/institutional/efts?preset=buyback", headers=headers)
    assert r_efts.status_code == 200
    assert len(r_efts.json()["hits"]) >= 1

    # US Senate LDA
    r_lda = await client.get("/api/v1/institutional/lobbying", headers=headers)
    assert r_lda.status_code == 200
    assert len(r_lda.json()["items"]) >= 3

    # Frankfurter FX Reference Rates (112 CBs)
    r_fx = await client.get("/api/v1/institutional/fx/frankfurter?base=USD", headers=headers)
    assert r_fx.status_code == 200
    assert r_fx.json()["central_banks_coverage"] == 112
    assert "EUR" in r_fx.json()["rates"] and "AZN" in r_fx.json()["rates"]

    # Onchain Fear & Greed + DEX Screener
    r_oc = await client.get("/api/v1/institutional/onchain/sentiment-dex?horizon=30D", headers=headers)
    assert r_oc.status_code == 200
    assert len(r_oc.json()["fear_greed"]["history"]) == 30
    assert len(r_oc.json()["dex_radar"]) >= 3

    # openFDA
    r_fda = await client.get("/api/v1/institutional/fda", headers=headers)
    assert r_fda.status_code == 200
    assert len(r_fda.json()["events"]) >= 2

    # AI / Dashboard Institutional Snapshot
    r_ai = await client.get("/api/v1/institutional/ai-snapshot", headers=headers)
    assert r_ai.status_code == 200
    assert r_ai.json()["macro_regime"]["quadrant"] in ("Goldilocks", "Reflation", "Stagflation", "Risk-Off")

    # Watchdog US/GB Bank Holiday helper
    from datetime import UTC, datetime

    assert is_us_gb_bank_holiday(datetime(2025, 12, 25, 12, 0, tzinfo=UTC)) is True
    assert is_us_gb_bank_holiday(datetime(2025, 2, 18, 12, 0, tzinfo=UTC)) is False
