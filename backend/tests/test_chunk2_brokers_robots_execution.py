from __future__ import annotations

from datetime import UTC, datetime

import pytest
from httpx import AsyncClient


@pytest.mark.asyncio
async def test_chunk2_brokers_anti_phantom_bridge_set_kill_switch_drift_execution_and_external_portfolio(
    client: AsyncClient,
) -> None:
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "owner", "email": "owner@huseynovlar.org", "password": "VeryStrongPassword!2026"},
    )
    assert boot.status_code == 201
    auth_h = {"Authorization": f"Bearer {boot.json()['access_token']}"}

    # 1. Universal Brokers CRUD
    b1 = await client.post(
        "/api/v1/brokers",
        headers=auth_h,
        json={"name": "IC Markets", "short_tag": "ICM", "color": "#10B981", "notes": "Raw Spread"},
    )
    assert b1.status_code == 201
    broker_id = b1.json()["id"]
    assert b1.json()["short_tag"] == "ICM"

    brokers_list = (await client.get("/api/v1/brokers", headers=auth_h)).json()
    assert any(b["id"] == broker_id for b in brokers_list)

    # Create USC account attached to broker
    acc = (
        await client.post(
            "/api/v1/accounts",
            headers=auth_h,
            json={
                "profile_id": broker_id,
                "name": "Gold Cent",
                "mt5_login": "458114324",
                "mt5_server": "ICMarketsSC-MT5",
                "account_type": "STANDARD_CENT",
                "currency": "USC",
            },
        )
    ).json()
    assert acc["display_label"] == "Gold Cent (IC Markets)"
    mt5_h = {"X-Account-Api-Key": acc["api_key"]}

    # Filter accounts by ?broker=
    filtered_accs = (await client.get(f"/api/v1/accounts?broker={broker_id}", headers=auth_h)).json()
    assert len(filtered_accs) == 1
    assert filtered_accs[0]["id"] == acc["id"]

    # 2. Strict anti-phantom gate on ingest + discovered_robots queue
    snap = await client.post(
        "/api/v1/ingest/snapshot",
        headers=mt5_h,
        json={
            "balance": 100000.0,
            "equity": 101500.0,
            "ping_ms": 14,
            "robot_states": [
                {"magic_number": 226086, "ea_name": "(null)", "version": "vauto", "symbol": "XAUUSDC"},
                {"magic_number": 999001, "ea_name": "MT5Bridge_v2", "symbol": "XAUUSD"},
                {
                    "magic_number": 20268009,
                    "ea_name": "GoldScalperPro",
                    "symbol": "XAUUSDC",
                    "execution_ms": 12,
                    "state_json": {"timeframe": "M5", "seq": 5},
                },
            ],
            "sibling_eas": [
                {"magic_number": 555111, "ea_name": "EmptyChart", "symbol": "XAUUSD", "timeframe": "PERIOD_CURRENT"},
            ],
        },
    )
    assert snap.status_code == 200
    # Zero auto-inserted robots in production `robots` table!
    robots_now = (await client.get("/api/v1/robots?include_bridges=true", headers=auth_h)).json()
    assert len(robots_now) == 0

    # Only the valid GoldScalperPro should appear in `discovered_robots`
    discovered = (await client.get("/api/v1/robots/discovered", headers=auth_h)).json()
    assert len(discovered) == 1
    assert discovered[0]["magic_number"] == 20268009
    assert discovered[0]["ea_name"] == "GoldScalperPro"

    # Reject phantom creation via Pydantic
    bad_robot = await client.post(
        "/api/v1/robots",
        headers=auth_h,
        json={"account_id": acc["id"], "magic_number": 111, "name": "(null)", "version": "vauto"},
    )
    assert bad_robot.status_code == 422

    # Create explicit BRIDGE and EA
    bridge = (
        await client.post(
            "/api/v1/robots",
            headers=auth_h,
            json={
                "account_id": acc["id"],
                "magic_number": 0,
                "name": "MT5 Bridge #458114324",
                "robot_type": "BRIDGE",
                "symbol": "XAUUSD",
            },
        )
    ).json()
    assert bridge["robot_type"] == "BRIDGE"
    assert bridge["is_bridge"] is True
    assert "bridge_api_key" in bridge

    ea = (
        await client.post(
            "/api/v1/robots",
            headers=auth_h,
            json={
                "account_id": acc["id"],
                "magic_number": 20268009,
                "name": "GoldScalperPro",
                "robot_type": "EA",
                "symbol": "XAUUSD",
                "timeframe": "M5",
            },
        )
    ).json()
    assert ea["robot_type"] == "EA"
    # Adding the EA automatically clears it from discovered_robots
    assert (await client.get("/api/v1/robots/discovered", headers=auth_h)).json() == []

    # 3. Reveal Bridge Key & Download UTF-16LE .set file
    rev = await client.post(f"/api/v1/accounts/{acc['id']}/reveal-key", headers=auth_h, json={})
    assert rev.status_code == 200
    assert rev.json()["api_key"] == acc["api_key"]
    assert rev.json()["expires_in_sec"] == 60

    set_resp = await client.post(f"/api/v1/accounts/{acc['id']}/bridge-set", headers=auth_h, json={})
    assert set_resp.status_code == 200
    raw_bytes = set_resp.content
    assert raw_bytes.startswith(b"\xff\xfe")  # UTF-16LE BOM
    decoded_set = raw_bytes.decode("utf-16")
    assert f"InpApiKey={acc['api_key']}" in decoded_set
    assert "InpAccountLogin=458114324" in decoded_set
    assert "InpMinTickPushMs=40" in decoded_set

    # 4. Trade events (USC -> USD) + Robot equity curve + Journal sorting + Execution Quality
    now_msc = int(datetime.now(UTC).timestamp() * 1000)
    await client.post(
        "/api/v1/ingest/trade-event",
        headers=mt5_h,
        json={
            "mt5_deal_ticket": 9001,
            "position_id": 500,
            "magic_number": 20268009,
            "symbol": "XAUUSDC",
            "deal_type": 0,
            "entry_type": 0,
            "volume": 0.1,
            "price": 2650.0,
            "slippage_pts": -1.5,
            "slippage_usd": -15.0,
            "spread_pts": 12.0,
            "exec_latency_ms": 48,
            "time_msc": now_msc - 60000,
        },
    )
    await client.post(
        "/api/v1/ingest/trade-event",
        headers=mt5_h,
        json={
            "mt5_deal_ticket": 9002,
            "position_id": 500,
            "magic_number": 20268009,
            "symbol": "XAUUSDC",
            "deal_type": 1,
            "entry_type": 1,
            "volume": 0.1,
            "price": 2662.0,
            "profit": 12000.0,  # 12000 USC = $120 USD
            "slippage_pts": 0.5,
            "slippage_usd": 5.0,
            "spread_pts": 11.0,
            "exec_latency_ms": 52,
            "time_msc": now_msc - 10000,
        },
    )

    robot_detail = (await client.get(f"/api/v1/robots/{ea['id']}", headers=auth_h)).json()
    assert len(robot_detail["equity_curve"]) == 1
    assert robot_detail["equity_curve"][0]["cum_pnl_usd"] == 120.0

    journal = (
        await client.get(
            f"/api/v1/journal/trades?broker={broker_id}&sort_by=net_pnl_usd&sort_dir=desc",
            headers=auth_h,
        )
    ).json()
    assert len(journal["trades"]) == 1
    assert journal["trades"][0]["account_display"] == "Gold Cent (IC Markets)"
    assert journal["trades"][0]["net_pnl_usd"] == 120.0

    eq_res = (await client.get(f"/api/v1/analytics/execution-quality?broker={broker_id}", headers=auth_h)).json()
    assert eq_res["summary"]["deals_count"] == 2
    assert eq_res["summary"]["exec_latency_median_ms"] >= 48

    # 5. Kill Switch (3 modes) + Resume
    ks = await client.post(
        "/api/v1/robots/kill-switch",
        headers=auth_h,
        json={"mode": "PAUSE_AND_BE", "scope": "account", "account_id": acc["id"], "reason": "High volatility"},
    )
    assert ks.status_code == 200
    assert ks.json()["mode"] == "PAUSE_AND_BE"
    assert len(ks.json()["dispatched"]) == 1

    res = await client.post(
        "/api/v1/robots/resume",
        headers=auth_h,
        json={"scope": "account", "account_id": acc["id"]},
    )
    assert res.status_code == 200
    assert res.json()["status"] == "resumed"

    # 6. Live vs Backtest Drift + Multi-Backtest Portfolio Combiner
    sample_html = (
        "<html><body><table>"
        "<tr><td>Symbol</td><td>XAUUSD</td></tr>"
        "<tr><td>Initial Deposit</td><td>10000.00</td></tr>"
        "<tr><td>Total Net Profit</td><td>2500.00</td></tr>"
        "<tr><td>Profit Factor</td><td>2.15</td></tr>"
        "<tr><td>Expected Payoff</td><td>25.00</td></tr>"
        "<tr><td>Balance Drawdown Maximal</td><td>450.00 (4.50%)</td></tr>"
        "<tr><td>Total Trades</td><td>100</td></tr>"
        "<tr><td>Profit Trades (% of total)</td><td>62 (62.00%)</td></tr>"
        "<tr><td>2026.01.05 10:00:00</td><td>1</td><td>XAUUSD</td><td>buy</td><td>out</td>"
        "<td>0.1</td><td>2650</td><td>0</td><td>0</td><td>150.00</td><td>10150.00</td><td></td></tr>"
        "<tr><td>2026.01.06 10:00:00</td><td>2</td><td>XAUUSD</td><td>sell</td><td>out</td>"
        "<td>0.1</td><td>2660</td><td>0</td><td>0</td><td>-50.00</td><td>10100.00</td><td></td></tr>"
        "</table></body></html>"
    ).encode("utf-16")
    bt_up = await client.post(
        f"/api/v1/robots/{ea['id']}/backtest",
        headers=auth_h,
        files={"file": ("GoldScalper.html", sample_html, "text/html")},
        data={"label": "GoldScalper Baseline"},
    )
    assert bt_up.status_code == 201
    assert bt_up.json()["metrics"]["profit_factor"] == 2.15

    drift = (await client.get(f"/api/v1/robots/{ea['id']}/drift", headers=auth_h)).json()
    assert drift["has_backtest"] is True
    assert len(drift["drift"]["rows"]) >= 6

    comb = await client.post(
        "/api/v1/robots/backtests/combine",
        headers=auth_h,
        files=[
            ("files", ("XAU.html", sample_html, "text/html")),
            ("files", ("USTEC.html", sample_html, "text/html")),
        ],
        data={"initial_capital_usd": "20000"},
    )
    assert comb.status_code == 200
    assert comb.json()["count"] == 2
    assert len(comb.json()["correlation_matrix"]) == 2
    assert len(comb.json()["weights"]) == 2

    # 7. External / Paper Portfolio (CRUD + CSV import + XIRR/TWR)
    ep = (
        await client.post(
            "/api/v1/portfolio/external",
            headers=auth_h,
            json={"name": "Long-Term IBKR", "kind": "IBKR", "initial_cash_usd": 5000.0},
        )
    ).json()
    csv_payload = (
        "Тикер,Количество,Средняя цена,Дата,Комиссия\n"
        "VOO,10,450.0,2025-01-15,1.5\n"
        "AAPL,20,180.0,2025-06-01,2.0"
    )
    imp = await client.post(
        f"/api/v1/portfolio/external/{ep['id']}/import-csv",
        headers=auth_h,
        json={"csv_text": csv_payload},
    )
    assert imp.status_code == 200
    assert imp.json()["imported"] == 2
    eps = (await client.get("/api/v1/portfolio/external", headers=auth_h)).json()
    assert len(eps) == 1
    assert eps[0]["positions_count"] == 2
    assert "xirr_pct" in eps[0] and "twr_pct" in eps[0]

    # 8. Chart Markers & MTF Confluence
    mk = (await client.get("/api/v1/charts/markers/XAUUSD", headers=auth_h)).json()
    assert len(mk["trades"]) == 1
    assert mk["trades"][0]["pnl_usd"] == 120.0
