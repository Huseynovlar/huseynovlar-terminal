from datetime import UTC, datetime, timedelta

from app.core.money import account_amount_to_usd, usc_to_usd_decimal
from app.core.robot_telemetry import normalize_telemetry
from app.modules.ingest.router import _is_valid_ea_candidate


def test_usc_to_usd_truncation_toward_zero():
    assert str(usc_to_usd_decimal(4305)) == "43.05"
    assert str(usc_to_usd_decimal(4305.50)) == "43.05"
    assert str(usc_to_usd_decimal(4305.99)) == "43.05"
    assert str(usc_to_usd_decimal(-4305.99)) == "-43.05"
    assert account_amount_to_usd(4305.99, "USC", 100.0) == 43.05
    assert account_amount_to_usd(4305.00, "USC", 100.0) == 43.05
    assert account_amount_to_usd(4305.99, "USD", 1.0) == 4305.99

    state = normalize_telemetry(
        {"telemetry": {"balance": 4305.99, "work_balance": 4305.99, "day_pnl": 145.99}},
        "XAUUSDc",
        "USC",
    )
    assert state["money_display"]["balance"] == "¢4,305.99 ($43.05)"
    assert state["money_display"]["day_pnl"] == "+¢145.99 ($1.45)"


def test_is_valid_ea_candidate_ep_ipc_fallback():
    # Plain empty ea_name without ep_ipc telemetry is still rejected
    assert not _is_valid_ea_candidate(20269321, "", has_activity=True)
    # Real ep_ipc telemetry with empty ea_name is accepted via fallback name
    assert _is_valid_ea_candidate(
        20269321,
        "",
        has_activity=True,
        discovery_source="ep_ipc",
        symbol="USOILc",
        state_json={
            "source": "ep_ipc",
            "symbol": "USOILc",
            "zones": {"sell": 72.5, "mean": 71.2, "fair": 71.0, "buy": 70.1},
        },
    )


async def test_chart_discovery_auto_reconcile_and_discovered_fallback(client):
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "owner",
            "email": "owner@example.com",
            "password": "VeryStrongPassword!2026",
        },
    )
    auth = {"Authorization": f"Bearer {boot.json()['access_token']}"}
    broker = (await client.post("/api/v1/brokers", headers=auth, json={"name": "Reconcile Test"})).json()
    acc_resp = await client.post(
        "/api/v1/accounts",
        headers=auth,
        json={
            "profile_id": broker["id"],
            "name": "Cent Live",
            "currency": "USC",
            "mt5_login": "253752701",
            "mt5_server": "Exness-MT5Real",
        },
    )
    assert acc_resp.status_code == 201, acc_resp.text
    account = acc_resp.json()

    # 1. Create a chart_discovery placeholder for USOILc (synthetic hash magic 316078)
    placeholder = (
        await client.post(
            "/api/v1/robots",
            headers=auth,
            json={
                "account_id": account["id"],
                "magic_number": 316078,
                "name": "USOIL",
                "symbol": "USOILc",
                "timeframe": "M5",
            },
        )
    ).json()

    # Create an existing real-magic robot for XAUUSDc (#20268009) to ensure it is untouched
    gold_robot = (
        await client.post(
            "/api/v1/robots",
            headers=auth,
            json={
                "account_id": account["id"],
                "magic_number": 20268009,
                "name": "GOLDPULSE",
                "symbol": "XAUUSDc",
                "timeframe": "M5",
            },
        )
    ).json()

    now = datetime.now(UTC)

    # First, mark placeholder with chart_discovery source
    resp_cd = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": account["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 316078,
                    "ea_name": "USOIL",
                    "symbol": "USOILc",
                    "state_json": {
                        "source": "chart_discovery",
                        "symbol": "USOILc",
                        "updated_at_utc": (now - timedelta(seconds=5)).isoformat(),
                        "telemetry": {"hud": "STATE: WAIT"},
                    },
                }
            ],
        },
    )
    assert resp_cd.status_code == 200

    # 2. Now send real ep_ipc telemetry for USOILc with magic 20269321 and EMPTY ea_name
    resp_ipc = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": account["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 20269321,
                    "ea_name": "",
                    "symbol": "USOILc",
                    "state_json": {
                        "source": "ep_ipc",
                        "event_type": "robot_state",
                        "symbol": "USOILc",
                        "updated_at_utc": now.isoformat(),
                        "telemetry": {
                            "strategy": "USOILPulse",
                            "regime": "RANGE",
                            "zones": {"sell": 72.5, "mean": 71.2, "fair": 71.0, "buy": 70.1},
                        },
                    },
                }
            ],
        },
    )
    assert resp_ipc.status_code == 200
    assert resp_ipc.json()["robots_updated"] == 1

    # Verify placeholder was reconciled in-place to 20269321 with live zones, and XAUUSDc #20268009 is untouched
    robots_resp = (await client.get("/api/v1/robots", headers=auth)).json()
    robot_items = robots_resp.get("items", robots_resp) if isinstance(robots_resp, dict) else robots_resp
    reconciled = next(r for r in robot_items if r["id"] == placeholder["id"])
    assert reconciled["magic_number"] == 20269321
    assert reconciled["live_state_json"]["zones"]["sell"] == 72.5
    assert reconciled["live_state_json"]["zones"]["buy"] == 70.1

    gold = next(r for r in robot_items if r["id"] == gold_robot["id"])
    assert gold["magic_number"] == 20268009

    # Verify USC balance truncation in account serializer ($43.05, NOT $43.06)
    acc_list = (await client.get("/api/v1/accounts", headers=auth)).json()
    acc_items = acc_list.get("items", acc_list) if isinstance(acc_list, dict) else acc_list
    acc_row = next(a for a in acc_items if a["id"] == account["id"])
    assert acc_row["last_balance_usd"] == 43.05

    # 3. Unknown ep_ipc robot with empty ea_name & no placeholder -> staged into discovered_robots with fallback name
    resp_disc = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": account["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 20269999,
                    "ea_name": "",
                    "symbol": "USTECc",
                    "state_json": {
                        "source": "ep_ipc",
                        "event_type": "robot_state",
                        "symbol": "USTECc",
                        "updated_at_utc": (now + timedelta(seconds=1)).isoformat(),
                        "telemetry": {
                            "regime": "TREND",
                            "zones": {"sell": 21500.0, "buy": 21200.0},
                        },
                    },
                }
            ],
        },
    )
    assert resp_disc.status_code == 200
    disc_list = (await client.get("/api/v1/robots/discovered", headers=auth)).json()
    disc_items = disc_list.get("items", disc_list) if isinstance(disc_list, dict) else disc_list
    disc_row = next((d for d in disc_items if d["magic_number"] == 20269999), None)
    assert disc_row is not None
    assert disc_row["ea_name"] == "USTECc EA"

    # 4. Ignore the discovered robot -> verify ignored_robot_magics prevents re-staging
    ign_resp = await client.post(f"/api/v1/robots/discovered/{disc_row['id']}/ignore", headers=auth)
    assert ign_resp.status_code == 200
    resp_ign = await client.post(
        "/api/v1/ingest/snapshot",
        headers={"X-Account-Api-Key": account["api_key"]},
        json={
            "balance": 4305.99,
            "equity": 4305.99,
            "algo_trading_enabled": True,
            "robot_states": [
                {
                    "magic_number": 20269999,
                    "ea_name": "",
                    "symbol": "USTECc",
                    "state_json": {
                        "source": "ep_ipc",
                        "event_type": "robot_state",
                        "symbol": "USTECc",
                        "updated_at_utc": (now + timedelta(seconds=2)).isoformat(),
                        "telemetry": {"regime": "TREND", "zones": {"sell": 21500.0, "buy": 21200.0}},
                    },
                }
            ],
        },
    )
    assert resp_ign.status_code == 200
    disc_after = (await client.get("/api/v1/robots/discovered", headers=auth)).json()
    disc_after_items = disc_after.get("items", disc_after) if isinstance(disc_after, dict) else disc_after
    assert all(d["magic_number"] != 20269999 for d in disc_after_items)
