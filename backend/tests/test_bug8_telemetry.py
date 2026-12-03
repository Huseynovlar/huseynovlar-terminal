from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

from app.core.robot_telemetry import normalize_telemetry
from app.core.ws_hub import ws_hub
from app.modules.ingest.router import RobotLiveStateItem


def test_currency_and_aliases_preserve_missing_data():
    state = normalize_telemetry(
        {
            "telemetry": {
                "balance": 4125,
                "work_balance": 4125,
                "bank_balance": 0,
                "day_pnl": 0,
                "upper_band": 3768.04,
                "bb_mid": 3757.1,
                "lower_band": 3746.16,
                "buy_trigger": 3743.33,
                "fair_price": None,
            }
        },
        "XAUUSDc",
        "USC",
    )
    assert state["canonical_symbol"] == "XAUUSD"
    assert state["broker_symbol"] == "XAUUSDc"
    assert state["money_display"]["balance"] == "¢4,125 ($41.25)"
    assert state["money_display"]["bank_balance"] == "¢0 ($0.00)"
    assert state["money_display"]["day_pnl"] == "+¢0.00 ($0.00)"
    assert state["zones"]["buy_trig"] == 3743.33
    assert state["zones"]["fair"] is None
    missing = normalize_telemetry({"balance": None}, "XAUUSD", "USD")
    assert missing["money_display"]["balance"] is None
    # Serializing the snapshot again must not divide normalized amounts twice.
    assert normalize_telemetry(state, "XAUUSDc", "USC")["money_display"] == state["money_display"]


def test_extended_nullable_telemetry():
    item = RobotLiveStateItem.model_validate(
        {
            "magic_number": 20268009,
            "ea_name": None,
            "state_json": None,
            "telemetry": {"rsi_m5": None, "new_v810_field": 42},
            "timeframe": "M5",
        }
    )
    assert item.state_json["telemetry"]["new_v810_field"] == 42
    assert item.state_json["timeframe"] == "M5"


async def test_snapshot_upsert_latest_alias_and_wss(client, monkeypatch):
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "owner",
            "email": "owner@example.com",
            "password": "VeryStrongPassword!2026",
        },
    )
    auth = {"Authorization": f"Bearer {boot.json()['access_token']}"}
    broker = (await client.post("/api/v1/brokers", headers=auth, json={"name": "Telemetry Test"})).json()
    response = await client.post(
        "/api/v1/accounts",
        headers=auth,
        json={
            "profile_id": broker["id"],
            "name": "Cent",
            "currency": "USC",
            "mt5_login": "253752700",
            "mt5_server": "Test-MT5",
        },
    )
    assert response.status_code == 201, response.text
    account = response.json()
    robot = (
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
    broadcast = AsyncMock()
    monkeypatch.setattr(ws_hub, "broadcast", broadcast)
    now = datetime.now(UTC)

    async def send(at, balance, **extra):
        return await client.post(
            "/api/v1/ingest/snapshot",
            headers={"X-Account-Api-Key": account["api_key"]},
            json={
                "balance": 4125,
                "equity": 4125,
                "algo_trading_enabled": True,
                "robot_states": [
                    {
                        "magic_number": 20268009,
                        "symbol": "XAUUSDc",
                        "state_json": {
                            "updated_at_utc": at.isoformat(),
                            "telemetry": {
                                "balance": balance,
                                "work_balance": balance,
                                "state": "OFF_SESSION",
                                "signal_bias": "H4+H1 BULL",
                                "bb_upper": balance,
                                "buy_trigger": 3743.33,
                                "ea_name": "GOLDPULSE",
                                "version": "8.10",
                                "timeframe": "M5",
                            },
                            **extra,
                        },
                    }
                ],
            },
        )

    assert (await send(now - timedelta(seconds=30), 2834.6)).status_code == 200
    assert (await send(now, 4125)).json()["robots_updated"] == 1
    assert (await send(now - timedelta(seconds=10), 999)).json()["robots_updated"] == 0
    assert (await send(now, 100)).json()["robots_updated"] == 0
    assert (await send(now + timedelta(seconds=1), 100, event_type="execution")).json()["robots_updated"] == 0
    hub = await client.get("/api/v1/assets/XAUUSD", headers=auth)
    assert hub.status_code == 200, hub.text
    stored = next(r for r in hub.json()["robots"] if r["id"] == robot["id"])
    assert stored["live_state_json"]["telemetry"]["balance"] == 4125
    assert stored["live_state_json"]["money_display"]["balance"] == "¢4,125 ($41.25)"
    assert stored["live_state_json"]["canonical_symbol"] == "XAUUSD"
    events = [call.args[1] for call in broadcast.call_args_list if call.args[0] == "robot_state"]
    assert len(events) == 2
    assert events[-1]["live_state_json"] == stored["live_state_json"]
    # A restart/sequence reset with a newer timestamp must still update the snapshot.
    assert (await send(now + timedelta(seconds=2), 4200, seq=1)).json()["robots_updated"] == 1
