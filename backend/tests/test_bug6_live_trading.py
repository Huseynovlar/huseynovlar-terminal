from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from httpx import AsyncClient

from app.core.robot_status import effective_robot_status
from app.core.robot_telemetry import normalize_telemetry, telemetry_time
from app.core.symbols import canonical_asset_code, symbol_matches_asset
from app.modules.analytics.router import _parse_iso_to_msc
from app.modules.ingest.router import TicksPayload, _position_tick_event, ws_hub


def test_utc_day_is_half_open_and_aliases_match():
    start = _parse_iso_to_msc("2026-12-03")
    end = _parse_iso_to_msc("2026-12-03", end_of_day=True)
    assert end - start == 86_400_000
    assert start <= _parse_iso_to_msc("2026-12-03T23:59:59.999Z") < end
    assert end == _parse_iso_to_msc("2026-12-04")
    assert canonical_asset_code("XAUUSDm") == canonical_asset_code("XAUUSDc") == "XAUUSD"
    assert symbol_matches_asset("USTECm", "USTEC")


def test_robot_status_requires_fresh_bridge_and_ea():
    now = datetime.now(UTC)
    account = SimpleNamespace(terminal_connected=True, last_heartbeat_at=now, algo_trading_enabled=True)
    robot = SimpleNamespace(
        is_active=True, live_state_json={"ea_active": True}, live_status="RUNNING", last_heartbeat_at=now
    )
    assert effective_robot_status(robot, account, now) == "RUNNING"
    robot.live_state_json = {"trade_allowed": False}
    assert effective_robot_status(robot, account, now) == "STOPPED"
    account.algo_trading_enabled = False
    assert effective_robot_status(robot, account, now, is_bridge=True) == "RUNNING"
    account.algo_trading_enabled = True
    robot.live_state_json = {}
    robot.last_heartbeat_at = now - timedelta(seconds=61)
    assert effective_robot_status(robot, account, now) == "STOPPED"
    account.last_heartbeat_at = now - timedelta(seconds=61)
    assert effective_robot_status(robot, account, now) == "OFFLINE"


def test_position_tick_uses_broker_pnl_and_single_server_usc_conversion():
    account = SimpleNamespace(id="cent", currency_divisor=100.0)
    body = TicksPayload.model_validate({
        "symbol": "XAUUSDc", "ticks": [{"bid": 3650.1, "ask": 3650.3}],
        "position_pnl": [{"position_ticket": 10, "current_price": 3650.1, "profit": 1234, "swap": -34}],
    })
    event = _position_tick_event(body, account)
    assert event["positions"] == [{
        "position_ticket": 10, "current_price": 3650.1, "profit": 1234,
        "swap": -34, "profit_usd": 12.0,
    }]


async def test_snapshot_broadcasts_portfolio_and_atomic_positions(client: AsyncClient, monkeypatch):
    boot = await client.post("/api/v1/auth/bootstrap", json={
        "username": "owner", "email": "owner@huseynovlar.org", "password": "VeryStrongPassword!2026",
    })
    auth = {"Authorization": f"Bearer {boot.json()['access_token']}"}
    profile = (await client.post("/api/v1/profiles", headers=auth, json={"name": "Broker"})).json()
    account = (await client.post("/api/v1/accounts", headers=auth, json={
        "profile_id": profile["id"], "name": "Cent account", "mt5_login": "900101",
        "mt5_server": "Test", "currency": "USC",
    })).json()
    events = []

    async def capture(kind, data):
        events.append((kind, data))

    monkeypatch.setattr(ws_hub, "broadcast", capture)
    key = {"X-Account-Api-Key": account["api_key"]}
    response = await client.post("/api/v1/ingest/snapshot", headers=key, json={
        "balance": 50_000, "equity": 50_120, "floating_pnl": 120,
        "margin": 200, "free_margin": 49_920,
        "open_positions": [{"position_ticket": 101, "symbol": "XAUUSDm", "side": "BUY",
                            "volume": 0.1, "open_price": 3650, "current_price": 3651, "profit": 120}],
    })
    assert response.status_code == 200, response.text
    snapshot = next(data for kind, data in events if kind == "snapshot")
    assert snapshot["portfolio"]["total_equity_usd"] == 501.2
    assert snapshot["margin_usd"] == 2
    assert snapshot["positions"][0]["profit_usd"] == 1.2
    assert next(data for kind, data in events if kind == "positions_update")["positions"][0]["ticket"] == 101
    assert any(kind == "account_update" for kind, _ in events)
    events.clear()
    await client.post("/api/v1/ingest/snapshot", headers=key, json={
        "balance": 50_000, "equity": 50_000, "open_positions": [],
    })
    assert next(data for kind, data in events if kind == "positions_update")["positions"] == []

    robot = await client.post("/api/v1/robots", headers=auth, json={
        "account_id": account["id"], "name": "Gold EA", "magic_number": 777, "symbol": "XAUUSDm",
    })
    assert robot.status_code == 201, robot.text
    events.clear()
    ea_now = datetime.now(UTC)
    bar_time = int(ea_now.timestamp() // 300) * 300
    response = await client.post("/api/v1/ingest/snapshot", headers=key, json={
        "balance": 50_000, "equity": 50_000, "algo_trading_enabled": True,
        "robot_states": [{"magic_number": 777, "symbol": "XAUUSDm", "status": "RUNNING",
                          "state_json": {"telemetry": {"timestamp": ea_now.isoformat(), "zones": {
                              "bar_time": bar_time, "sell": 3660, "mean": 3650,
                              "fair": 3651, "buy": 3640,
                          }}}}],
    })
    assert response.status_code == 200, response.text
    zone = next(data for kind, data in events if kind == "mt5_zones.update")
    assert zone["sell"] == 3660 and zone["buy"] == 3640

    # Replaying an older file with a newer bridge sequence must not replace live zones.
    events.clear()
    old = ea_now - timedelta(days=2)
    replay = await client.post("/api/v1/ingest/snapshot", headers=key, json={
        "balance": 50_000, "equity": 50_000, "algo_trading_enabled": True,
        "seq": 999, "updated_at_utc": datetime.now(UTC).isoformat(),
        "robot_states": [{"magic_number": 777, "symbol": "XAUUSDm", "status": "RUNNING",
                          "updated_at_utc": datetime.now(UTC).isoformat(),
                          "state_json": {"telemetry": {"timestamp": old.isoformat(), "zones": {
                              "bar_time": int(old.timestamp()), "sell": 1000, "buy": 900,
                          }}}}],
    })
    assert replay.status_code == 200, replay.text
    assert not any(kind == "mt5_zones.update" for kind, _ in events)
    robots = (await client.get("/api/v1/robots", headers=auth)).json()
    saved = next(row for row in robots if row["magic_number"] == 777)
    assert saved["live_state_json"]["zones"]["sell"] == 3660
    assert telemetry_time(saved["live_state_json"]) == ea_now


def test_ea_snapshot_timestamp_is_not_bridge_receipt():
    now = datetime.now(UTC)
    old = now - timedelta(days=2)
    state = {
        "updated_at_utc": now.isoformat(),
        "bridge_received_at": now.isoformat(),
        "seq": 123,
        "telemetry": {"timestamp": old.isoformat()},
    }
    normalized = normalize_telemetry(state, "XAUUSDc", "USC")
    assert telemetry_time(normalized) == old
    assert normalized["canonical_symbol"] == "XAUUSD"
    assert telemetry_time({"bridge_received_at": now.isoformat(), "seq": 124}) is None
    assert telemetry_time({"source": "chart_discovery", "updated_at_utc": now.isoformat()}) is None
    assert telemetry_time({"telemetry": {"zones": {"bar_time": int(old.timestamp())}}}) == old.replace(
        microsecond=0
    )
    assert telemetry_time(normalize_telemetry({"bridge_received_at": now.isoformat()}, "XAUUSDc", "USD")) is None


async def test_all_same_candle_deals_survive_marker_loading(client: AsyncClient):
    boot = await client.post("/api/v1/auth/bootstrap", json={
        "username": "owner", "email": "owner@huseynovlar.org", "password": "VeryStrongPassword!2026",
    })
    auth = {"Authorization": f"Bearer {boot.json()['access_token']}"}
    profile = (await client.post("/api/v1/profiles", headers=auth, json={"name": "Broker"})).json()
    account = (await client.post("/api/v1/accounts", headers=auth, json={
        "profile_id": profile["id"], "name": "Trade account", "mt5_login": "900102", "mt5_server": "Test",
    })).json()
    key = {"X-Account-Api-Key": account["api_key"]}
    base = int(datetime.now(UTC).replace(second=0, microsecond=0).timestamp() * 1000)
    for ticket in range(1, 72):
        response = await client.post("/api/v1/ingest/trade-event", headers=key, json={
            "mt5_deal_ticket": ticket, "position_id": (ticket + 1) // 2,
            "symbol": "XAUUSDm" if ticket % 2 else "XAUUSDc", "deal_type": 0 if ticket % 2 else 1,
            "entry_type": 0 if ticket % 2 else 1,
            "price": 3600 + ticket / 100, "volume": 0.1, "time_msc": base + ticket,
        })
        assert response.status_code == 200
    result = await client.get(
        "/api/v1/charts/markers/XAUUSD",
        params={"from_ts": base, "to_ts": base + 300_000, "limit": 1000}, headers=auth,
    )
    assert result.status_code == 200, result.text
    deals = result.json()["deals"]
    assert len(deals) == 71
    assert len({d["id"] for d in deals}) == 71
    assert len({d["time_msc"] for d in deals}) == 71
