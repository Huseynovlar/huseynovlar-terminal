"""FIX-15 regression & feature tests:
1. /pro/scanner?sort=change alias (zero HTTP 422)
2. Verified chart providers registry per asset class (Auto #1, MT5 Exness #2, no broken crypto providers)
3. Fast /intelligence/treemap?period=1M via local MarketBar D1 + bounded external fallback timeout
4. Honest bridge-only account Online/Offline status (<=90s TTL), ping_ms, and persisted balance preservation
5. Multi-node container GUI toggle (/ops/containers/{node}/{id}/ui-status & /ui-toggle) + Audit Log + EXEC=0 error
"""

from __future__ import annotations

import asyncio
import struct
import time
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.core import database as db_mod
from app.core.config import Settings
from app.core.market_data import list_chart_providers_for_symbol
from app.db.models import AuditLog, ExnessProfile, MarketBar, TradingAccount


def _docker_mux_frame(text: str, stream_type: int = 1) -> bytes:
    payload = text.encode("utf-8")
    return struct.pack(">BxxxI", stream_type, len(payload)) + payload


async def _bootstrap_headers(client: AsyncClient) -> dict[str, str]:
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "admin", "email": "admin@huseynovlar.org", "password": "StrongPassword!123"},
    )
    assert boot.status_code in (200, 201)
    token = boot.json().get("access_token")
    return {"Authorization": f"Bearer {token}"} if token else {}


@pytest.mark.asyncio
async def test_pro_scanner_accepts_change_sort_alias(
    client: AsyncClient,
) -> None:
    """GET /pro/scanner?sort=change must return HTTP 200 and map sort to change_24h_pct."""
    admin_headers = await _bootstrap_headers(client)
    from app.modules.pro_tools import router as pro_router

    prev_cached = pro_router._SCANNER_CACHE.get("15m")
    pro_router._SCANNER_CACHE["15m"] = (
        time.monotonic(),
        {
            "window": "15m",
            "status": "live",
            "updated_at": datetime.now(UTC).isoformat(),
            "summary": {
                "total_scanned": 2,
                "rvol_spikes": 1,
                "extreme_funding": 0,
                "atr_expansions": 0,
                "top_movers": 1,
            },
            "items": [
                {
                    "symbol": "BTCUSD",
                    "exchange_symbol": "BTCUSDT",
                    "price": 95000.0,
                    "change_window_pct": 0.4,
                    "change_24h_pct": 1.2,
                    "quote_volume_24h": 5e9,
                    "rvol": 1.4,
                    "atr_expansion": 1.1,
                    "funding_rate_pct": 0.01,
                    "anomalies": [],
                    "anomaly_score": 3.0,
                },
                {
                    "symbol": "ETHUSD",
                    "exchange_symbol": "ETHUSDT",
                    "price": 3200.0,
                    "change_window_pct": 1.5,
                    "change_24h_pct": 4.8,
                    "quote_volume_24h": 2e9,
                    "rvol": 2.9,
                    "atr_expansion": 1.8,
                    "funding_rate_pct": 0.01,
                    "anomalies": ["RVOL"],
                    "anomaly_score": 6.1,
                },
            ],
        },
    )
    try:
        resp = await client.get(
            "/api/v1/pro/scanner?window=15m&filter=all&sort=change&dir=desc",
            headers=admin_headers,
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["sort"] == "change_24h_pct"
        assert [row["symbol"] for row in body["items"]] == ["ETHUSD", "BTCUSD"]
    finally:
        if prev_cached is None:
            pro_router._SCANNER_CACHE.pop("15m", None)
        else:
            pro_router._SCANNER_CACHE["15m"] = prev_cached


def test_verified_chart_providers_order_and_crypto_cleanup() -> None:
    """Auto must be #1, MT5 Exness #2, and broken crypto providers (Kraken/OKX/Bybit/Capital.com) excluded."""
    cfg = Settings(ENVIRONMENT="test", MT5_FEEDER_ENABLED=True, MT5_FEEDER_API_KEY="k")
    btc = list_chart_providers_for_symbol("BTCUSD", settings=cfg)
    btc_ids = [p["id"] for p in btc["providers"]]
    assert btc_ids == ["auto", "mt5_exness", "binance"]

    xau = list_chart_providers_for_symbol("XAUUSD", settings=cfg)
    xau_ids = [p["id"] for p in xau["providers"]]
    assert xau_ids[0] == "auto"
    assert xau_ids[1] == "mt5_exness"
    assert "tiingo" in xau_ids

    aapl = list_chart_providers_for_symbol("AAPL", settings=cfg)
    aapl_ids = [p["id"] for p in aapl["providers"]]
    assert aapl_ids[0] == "auto"
    assert aapl_ids[1] == "mt5_exness"
    assert "alpaca" in aapl_ids


@pytest.mark.asyncio
async def test_treemap_period_1m_fast_from_local_market_bars(
    client: AsyncClient,
) -> None:
    """GET /intelligence/treemap?universe=fx_metals&period=1M computes % change from local D1 MarketBar quickly."""
    admin_headers = await _bootstrap_headers(client)
    now = datetime.now(UTC)
    t_old = int((now - timedelta(days=29)).timestamp())
    t_new = int((now - timedelta(days=1)).timestamp())
    assert db_mod._session_factory is not None
    async with db_mod._session_factory() as db_session:
        db_session.add_all(
            [
                MarketBar(
                    symbol="XAUUSD", timeframe="D1", bar_time=t_old,
                    open=2500.0, high=2520.0, low=2490.0, close=2500.0, volume=1000.0,
                ),
                MarketBar(
                    symbol="XAUUSD", timeframe="D1", bar_time=t_new,
                    open=2600.0, high=2650.0, low=2590.0, close=2625.0, volume=1200.0,
                ),
                MarketBar(
                    symbol="EURUSD", timeframe="D1", bar_time=t_old,
                    open=1.08, high=1.09, low=1.07, close=1.08, volume=500.0,
                ),
                MarketBar(
                    symbol="EURUSD", timeframe="D1", bar_time=t_new,
                    open=1.09, high=1.10, low=1.08, close=1.0908, volume=600.0,
                ),
            ]
        )
        await db_session.commit()

    async def _slow_ext(*_args: Any, **_kwargs: Any) -> dict[str, Any]:
        await asyncio.sleep(0.05)
        return {}

    t0 = time.monotonic()
    with (
        patch("app.modules.intelligence.router.market_data.fetch_quotes", new=AsyncMock(side_effect=_slow_ext)),
        patch("app.modules.intelligence.router._fetch_binance_24h_map", new=AsyncMock(return_value={})),
    ):
        resp = await client.get(
            "/api/v1/intelligence/treemap?universe=fx_metals&period=1M",
            headers=admin_headers,
        )
    elapsed = time.monotonic() - t0
    assert resp.status_code == 200
    assert elapsed < 3.0
    data = resp.json()
    assert data["period"] == "1M"
    flat = [item for sec in data["sectors"] for item in sec["items"]]
    xau = next((x for x in flat if x.get("canonical_symbol") == "XAUUSD"), None)
    assert xau is not None
    assert xau["price"] == 2625.0
    assert xau["change_pct"] == 5.0


@pytest.mark.asyncio
async def test_account_honest_offline_status_and_persisted_balance(
    client: AsyncClient,
) -> None:
    """Offline bridge (>90s stale heartbeat) must report Offline, ping=None, and preserve real PostgreSQL balance."""
    admin_headers = await _bootstrap_headers(client)
    assert db_mod._session_factory is not None
    async with db_mod._session_factory() as db_session:
        profile = ExnessProfile(name="TestBroker", short_tag="TBK", color="#2563EB")
        db_session.add(profile)
        await db_session.flush()

        stale_time = datetime.now(UTC) - timedelta(minutes=15)
        fresh_time = datetime.now(UTC) - timedelta(seconds=10)

        offline_acc = TradingAccount(
            profile_id=profile.id,
            name="Offline Real Account",
            mt5_login="9001001",
            mt5_server="Exness-MT5Real",
            currency="USD",
            currency_divisor=1.0,
            api_key_hash="hash_offline_1",
            api_key_prefix="ht_off1",
            terminal_connected=True,  # stale DB flag from hours ago!
            last_ping_ms=42,
            last_heartbeat_at=stale_time,
            last_seen_at=stale_time,
            last_balance=1250.50,
            last_equity=1240.00,
        )
        online_acc = TradingAccount(
            profile_id=profile.id,
            name="Online Real Account",
            mt5_login="9001002",
            mt5_server="Exness-MT5Real",
            currency="USD",
            currency_divisor=1.0,
            api_key_hash="hash_online_2",
            api_key_prefix="ht_on2",
            terminal_connected=True,
            last_ping_ms=24,
            last_heartbeat_at=fresh_time,
            last_seen_at=fresh_time,
            last_balance=3400.00,
            last_equity=3425.00,
        )
        db_session.add_all([offline_acc, online_acc])
        await db_session.commit()

    resp = await client.get("/api/v1/accounts", headers=admin_headers)
    assert resp.status_code == 200
    raw = resp.json()
    items = raw["items"] if isinstance(raw, dict) else raw
    by_login = {x["mt5_login"]: x for x in items}

    off = by_login["9001001"]
    assert off["terminal_connected"] is False
    assert off["is_online"] is False
    assert off["last_ping_ms"] is None
    assert off["last_balance_usd"] == 1250.50
    assert off["has_balance"] is True
    assert off["balance_updated_at"] is not None

    on = by_login["9001002"]
    assert on["terminal_connected"] is True
    assert on["is_online"] is True
    assert on["last_ping_ms"] == 24
    assert on["last_balance_usd"] == 3400.00


@pytest.mark.asyncio
async def test_container_ui_status_toggle_and_proxy_exec_denied(
    client: AsyncClient,
) -> None:
    """Test GET/POST ui-status & ui-toggle for supported, unsupported, and EXEC=0 proxy containers."""
    admin_headers = await _bootstrap_headers(client)
    from app.modules.ops import router as ops_router

    class _FakeResp:
        def __init__(self, status_code: int, json_body: Any = None, content: bytes = b"") -> None:
            self.status_code = status_code
            self._json = json_body
            self.content = content

        def json(self) -> Any:
            return self._json

    # 1. Supported MT5 container with novnc: verify reverse stop order, idempotency, protected services & exec inspect
    svc_state: dict[str, str] = {
        "mt5": "RUNNING",
        "xvfb": "RUNNING",
        "wineserver": "RUNNING",
        "market-feeder": "RUNNING",
        "xfce": "RUNNING",
        "x11vnc": "RUNNING",
        "xrdp": "RUNNING",
        "novnc": "RUNNING",
    }
    recorded_cmds: list[list[str]] = []
    recorded_timeouts: list[float] = []
    exec_counter = {"n": 0}
    exec_exit_codes: dict[str, int] = {}

    class _FakeDockerClient:
        def __init__(self, fail_svc: str | None = None) -> None:
            self._fail_svc = fail_svc

        async def __aenter__(self) -> _FakeDockerClient:
            return self

        async def __aexit__(self, *_args: Any) -> None:
            return None

        async def post(self, path: str, json: dict[str, Any] | None = None) -> _FakeResp:
            if path.endswith("/exec"):
                cmd = list((json or {}).get("Cmd") or [])
                recorded_cmds.append(cmd)
                exec_counter["n"] += 1
                eid = f"exec-{exec_counter['n']}"
                if len(cmd) >= 3 and cmd[0] == "supervisorctl" and cmd[1] in ("start", "stop"):
                    target_svc = cmd[2]
                    if self._fail_svc and target_svc == self._fail_svc:
                        exec_exit_codes[eid] = 7
                    else:
                        exec_exit_codes[eid] = 0
                        svc_state[target_svc] = "RUNNING" if cmd[1] == "start" else "STOPPED"
                else:
                    exec_exit_codes[eid] = 0 if all(v == "RUNNING" for v in svc_state.values()) else 3
                return _FakeResp(201, {"Id": eid})
            if path.startswith("/exec/") and path.endswith("/start"):
                eid = path.split("/")[2]
                if exec_exit_codes.get(eid) == 7:
                    return _FakeResp(200, content=_docker_mux_frame("xrdp: ERROR (spawn error)\n"))
                lines = []
                for name, st in svc_state.items():
                    detail = "pid 42, uptime 0:10:00" if st == "RUNNING" else "Dec 06 12:00 PM"
                    lines.append(_docker_mux_frame(f"{name:<15} {st}   {detail}\n"))
                return _FakeResp(200, content=b"".join(lines))
            return _FakeResp(404)

        async def get(self, path: str) -> _FakeResp:
            if path.startswith("/exec/") and path.endswith("/json"):
                eid = path.split("/")[2]
                return _FakeResp(200, {"Running": False, "ExitCode": exec_exit_codes.get(eid, 0)})
            return _FakeResp(404)

    def _make_client(_node: Any, *, timeout_sec: float = 10.0) -> _FakeDockerClient:
        recorded_timeouts.append(timeout_sec)
        return _FakeDockerClient()

    with (
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "mt5-xau"))),
        patch.object(ops_router, "_build_docker_client", side_effect=_make_client),
    ):
        r_st = await client.get("/api/v1/ops/containers/main/mt5-xau/ui-status", headers=admin_headers)
        assert r_st.status_code == 200
        body = r_st.json()
        assert body["supported"] is True
        assert body["ui_enabled"] is True
        assert list(body["services"].keys()) == ["xfce", "x11vnc", "xrdp", "novnc"]

        # Toggle OFF -> must stop sequentially in reverse order: novnc -> xrdp -> x11vnc -> xfce
        recorded_cmds.clear()
        recorded_timeouts.clear()
        r_tog = await client.post(
            "/api/v1/ops/containers/main/mt5-xau/ui-toggle",
            json={"enabled": False},
            headers=admin_headers,
        )
        assert r_tog.status_code == 200
        t_body = r_tog.json()
        assert t_body["supported"] is True
        assert t_body["ui_enabled"] is False
        assert t_body["services"]["xrdp"] == "STOPPED"
        assert all(t == 60.0 for t in recorded_timeouts)
        stop_cmds = [c for c in recorded_cmds if len(c) >= 3 and c[1] == "stop"]
        assert stop_cmds == [
            ["supervisorctl", "stop", "novnc"],
            ["supervisorctl", "stop", "xrdp"],
            ["supervisorctl", "stop", "x11vnc"],
            ["supervisorctl", "stop", "xfce"],
        ]
        # Protected services untouched
        for prot in ("mt5", "xvfb", "wineserver", "market-feeder"):
            assert svc_state[prot] == "RUNNING"

        # Toggle OFF again -> idempotent (zero stop commands executed)
        recorded_cmds.clear()
        r_idem = await client.post(
            "/api/v1/ops/containers/main/mt5-xau/ui-toggle",
            json={"enabled": False},
            headers=admin_headers,
        )
        assert r_idem.status_code == 200
        assert [c for c in recorded_cmds if len(c) >= 3 and c[1] == "stop"] == []

        # Toggle ON without novnc -> must start sequentially xfce -> x11vnc -> xrdp
        svc_state.pop("novnc")
        recorded_cmds.clear()
        r_on = await client.post(
            "/api/v1/ops/containers/main/mt5-xau/ui-toggle",
            json={"enabled": True},
            headers=admin_headers,
        )
        assert r_on.status_code == 200
        assert r_on.json()["ui_enabled"] is True
        start_cmds = [c for c in recorded_cmds if len(c) >= 3 and c[1] == "start"]
        assert start_cmds == [
            ["supervisorctl", "start", "xfce"],
            ["supervisorctl", "start", "x11vnc"],
            ["supervisorctl", "start", "xrdp"],
        ]

    # Non-zero exec ExitCode -> HTTP 502 with Supervisor error (NOT false "Docker proxy error")
    svc_state["xrdp"] = "STOPPED"
    with (
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "mt5-xau"))),
        patch.object(ops_router, "_build_docker_client", return_value=_FakeDockerClient(fail_svc="xrdp")),
    ):
        r_fail = await client.post(
            "/api/v1/ops/containers/main/mt5-xau/ui-toggle",
            json={"enabled": True},
            headers=admin_headers,
        )
        assert r_fail.status_code == 502
        assert "exit=7" in r_fail.json()["detail"]
        assert "Docker proxy error" not in r_fail.json()["detail"]

    assert db_mod._session_factory is not None
    async with db_mod._session_factory() as db_session:
        audits = (
            await db_session.execute(select(AuditLog).where(AuditLog.action == "container.ui_toggle"))
        ).scalars().all()
    assert len(audits) >= 1

    # 2. Unsupported container (no supervisorctl) -> supported: False, HTTP 200 (zero 500)
    class _UnsupportedDockerClient(_FakeDockerClient):
        async def post(self, path: str, json: dict[str, Any] | None = None) -> _FakeResp:
            if path.endswith("/exec"):
                return _FakeResp(201, {"Id": "exec-nosup"})
            if path == "/exec/exec-nosup/start":
                return _FakeResp(200, content=_docker_mux_frame("OCI runtime exec failed: executable file not found"))
            return _FakeResp(404)

    with (
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "custom-alpine-bot"))),
        patch.object(ops_router, "_build_docker_client", return_value=_UnsupportedDockerClient()),
    ):
        r_unsup = await client.get("/api/v1/ops/containers/main/custom-alpine-bot/ui-status", headers=admin_headers)
        assert r_unsup.status_code == 200
        assert r_unsup.json()["supported"] is False

    # 3. Remote proxy with EXEC=0 (HTTP 403) -> HTTP 503 with clear error message
    class _DeniedExecClient(_FakeDockerClient):
        async def post(self, path: str, json: dict[str, Any] | None = None) -> _FakeResp:
            return _FakeResp(403)

    with (
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "mt5-xau"))),
        patch.object(ops_router, "_build_docker_client", return_value=_DeniedExecClient()),
    ):
        r_den = await client.post(
            "/api/v1/ops/containers/main/mt5-xau/ui-toggle",
            json={"enabled": False},
            headers=admin_headers,
        )
        assert r_den.status_code == 503
        assert "Docker proxy does not allow exec" in r_den.json()["detail"]


@pytest.mark.asyncio
async def test_autoheal_patch_remote_node_no_duplicates_and_watchdog_safety(
    client: AsyncClient,
) -> None:
    """Enabling AUTOHEAL on a remote container must not create hash-named duplicates; Watchdog enforces cooldown."""
    import json

    from app.core.watchdog import Mt5Watchdog
    from app.db.models import DockerContainer

    admin_headers = await _bootstrap_headers(client)
    remote_nodes_json = json.dumps(
        [
            {"id": "main", "name": "Main", "url": "http://docker-proxy:2375", "is_remote": False},
            {"id": "huseynovlar-xau", "name": "XAU VPS", "url": "http://100.104.183.220:2375", "is_remote": True},
        ]
    )
    cfg = Settings(ENVIRONMENT="test", DOCKER_NODES_JSON=remote_nodes_json)

    # 1. PATCH with container_name + node_id creates canonical 'huseynovlar-xau:mt5-xau' (no hash duplicate)
    remote_nodes = cfg.get_docker_nodes()
    with patch.object(Settings, "get_docker_nodes", return_value=remote_nodes):
        r_patch = await client.patch(
            "/api/v1/ops/containers/mt5-xau?node_id=huseynovlar-xau",
            json={"auto_heal_enabled": True, "host_label": "huseynovlar-xau"},
            headers=admin_headers,
        )
        assert r_patch.status_code == 200
        body = r_patch.json()
        assert body["container_name"] == "huseynovlar-xau:mt5-xau"
        assert body["node_id"] == "huseynovlar-xau"
        assert body["auto_heal_enabled"] is True

        # Second toggle updates the exact same DB row (no duplicate created)
        r_patch2 = await client.patch(
            f"/api/v1/ops/containers/{body['id']}?node_id=huseynovlar-xau",
            json={"auto_heal_enabled": False},
            headers=admin_headers,
        )
        assert r_patch2.status_code == 200
        assert r_patch2.json()["id"] == body["id"]

    assert db_mod._session_factory is not None
    async with db_mod._session_factory() as db_session:
        rows = (await db_session.execute(select(DockerContainer))).scalars().all()
        assert len(rows) == 1
        assert rows[0].container_name == "huseynovlar-xau:mt5-xau"

    # 2. Watchdog enforces 600s minimum cooldown between consecutive restarts
    wd = Mt5Watchdog()
    assert wd.can_restart("huseynovlar-xau:mt5-xau", max_per_hour=2, min_cooldown_sec=600.0) is True
    wd.record_restart("huseynovlar-xau:mt5-xau")
    assert wd.can_restart("huseynovlar-xau:mt5-xau", max_per_hour=2, min_cooldown_sec=600.0) is False


@pytest.mark.asyncio
async def test_treasury_reclassify_deal_and_override_allint_heuristic(
    client: AsyncClient,
) -> None:
    """PATCH /treasury/operations/deal-{id} must materialize BalanceOperation and preserve user op_kind."""
    from app.db.models import Deal

    admin_headers = await _bootstrap_headers(client)
    now_msc = int(datetime.now(UTC).timestamp() * 1000)

    assert db_mod._session_factory is not None
    async with db_mod._session_factory() as db_session:
        profile = ExnessProfile(name="ExnessTest", short_tag="EXN", color="#2563EB")
        db_session.add(profile)
        await db_session.flush()
        acc = TradingAccount(
            profile_id=profile.id,
            name="Main USD",
            mt5_login="8800111",
            mt5_server="Exness-MT5Real",
            currency="USD",
            currency_divisor=1.0,
            api_key_hash="hash_tr_1",
            api_key_prefix="ht_tr1",
        )
        db_session.add(acc)
        await db_session.flush()
        bd = Deal(
            account_id=acc.id,
            mt5_deal_ticket=555001,
            symbol="",
            deal_type=2,  # DEAL_TYPE_BALANCE
            entry_type=0,
            volume=0.0,
            price=0.0,
            profit=250.0,
            commission=0.0,
            swap=0.0,
            fee=0.0,
            comment="ALLINT internal transfer test",
            time_msc=now_msc,
        )
        db_session.add(bd)
        await db_session.commit()
        deal_id = bd.id

    # Before reclassification, ALLINT comment auto-classifies as INTERNAL_TRANSFER
    r_before = await client.get("/api/v1/analytics/treasury?env=all", headers=admin_headers)
    assert r_before.status_code == 200
    op_row = next((x for x in r_before.json()["operations"] if x["id"] == f"deal-{deal_id}"), None)
    assert op_row is not None
    assert op_row["effective_kind"] == "INTERNAL_TRANSFER"

    # Reclassify synthetic deal-{id} to DEPOSIT
    r_patch = await client.patch(
        f"/api/v1/treasury/operations/deal-{deal_id}",
        json={"op_kind": "DEPOSIT"},
        headers=admin_headers,
    )
    assert r_patch.status_code == 200
    assert r_patch.json()["op_kind"] == "DEPOSIT"

    # After reload, manual override must persist as DEPOSIT (not reverted by ALLINT heuristic)
    r_after = await client.get("/api/v1/analytics/treasury?env=all", headers=admin_headers)
    assert r_after.status_code == 200
    ops_after = r_after.json()["operations"]
    matched = [x for x in ops_after if x.get("mt5_deal_ticket") == 555001]
    assert len(matched) == 1
    assert matched[0]["effective_kind"] == "DEPOSIT"
    assert matched[0]["op_kind"] == "DEPOSIT"


@pytest.mark.asyncio
async def test_websocket_news_premature_disconnect_no_runtime_error(monkeypatch):
    """websocket_news / _run_ws_session must never crash with 'Need to call accept first'."""
    from types import SimpleNamespace

    from app.core.config import get_settings
    from app.modules.charts import router as charts_router

    class FakeUnacceptedWS:
        def __init__(self, fail_accept: bool = False, fail_close: bool = False) -> None:
            self.app = SimpleNamespace(dependency_overrides={})
            self.fail_accept = fail_accept
            self.fail_close = fail_close
            self.accepted = False
            self.closed = False

        async def accept(self) -> None:
            if self.fail_accept:
                raise RuntimeError('WebSocket is not connected. Need to call "accept" first.')
            self.accepted = True

        async def send_json(self, _data: dict) -> None:
            pass

        async def receive_text(self) -> str:
            raise RuntimeError('WebSocket is not connected. Need to call "accept" first.')

        async def close(self, code: int = 1000, reason: str = "") -> None:
            if self.fail_close:
                raise RuntimeError('WebSocket is not connected. Need to call "accept" first.')
            self.closed = True

    settings = get_settings()

    # Case 1: unauthenticated + client already dropped before close()
    async def _auth_none(_ws, _db, _settings):
        return None

    monkeypatch.setattr(charts_router, "_authenticate_ws_and_portfolio", _auth_none)
    ws_unauth = FakeUnacceptedWS(fail_close=True)
    await charts_router.websocket_news(ws_unauth, settings)
    assert not ws_unauth.accepted

    # Case 2: authenticated, but client drops during accept()
    async def _auth_ok(_ws, _db, _settings):
        return {"user_id": "u1"}

    monkeypatch.setattr(charts_router, "_authenticate_ws_and_portfolio", _auth_ok)
    ws_drop_accept = FakeUnacceptedWS(fail_accept=True)
    await charts_router.websocket_news(ws_drop_accept, settings)
    assert not ws_drop_accept.accepted

    # Case 3: accepted, then receive_text raises RuntimeError on abrupt close
    ws_drop_recv = FakeUnacceptedWS(fail_accept=False)
    await charts_router.websocket_news(ws_drop_recv, settings)
    assert ws_drop_recv.accepted


def test_effective_robot_status_90s_ttl_and_multinode_clock_skew():
    """Remote nodes (e.g. huseynovlar-xau) with 75s heartbeat or slight clock skew stay RUNNING, >90s -> OFFLINE."""
    from types import SimpleNamespace

    from app.core.robot_status import effective_robot_status

    now = datetime.now(UTC)

    def _make(age_sec: float):
        hb = now - timedelta(seconds=age_sec)
        acc = SimpleNamespace(
            terminal_connected=True,
            algo_trading_enabled=True,
            last_heartbeat_at=hb,
        )
        robot = SimpleNamespace(
            is_active=True,
            live_status="RUNNING",
            live_state_json={"trade_allowed": True, "ea_active": True},
            last_heartbeat_at=hb,
        )
        return robot, acc

    # Slight future timestamp from remote node clock skew (-5s) must NOT flap to OFFLINE
    r_skew, a_skew = _make(-5.0)
    assert effective_robot_status(r_skew, a_skew, now, is_bridge=True) == "RUNNING"
    assert effective_robot_status(r_skew, a_skew, now, is_bridge=False) == "RUNNING"

    # 75s old heartbeat (within 90s TTL) must stay RUNNING
    r_75, a_75 = _make(75.0)
    assert effective_robot_status(r_75, a_75, now, is_bridge=True) == "RUNNING"
    assert effective_robot_status(r_75, a_75, now, is_bridge=False) == "RUNNING"

    # 95s old heartbeat (beyond 90s TTL) must be OFFLINE
    r_95, a_95 = _make(95.0)
    assert effective_robot_status(r_95, a_95, now, is_bridge=True) == "OFFLINE"
    assert effective_robot_status(r_95, a_95, now, is_bridge=False) == "OFFLINE"


def test_production_secrets_fail_fast_and_accepts_strong_keys():
    """ENVIRONMENT=production must refuse dev-only or short secrets and accept >=32 char random keys."""
    from app.core.config import Settings

    weak = Settings(ENVIRONMENT="production", JWT_SECRET_KEY="dev-only-change-me-in-production-32bytes")
    with pytest.raises(RuntimeError, match="JWT_SECRET_KEY"):
        weak.validate_production_secrets()

    strong = Settings(
        ENVIRONMENT="production",
        JWT_SECRET_KEY="a" * 48,
        VAULT_MASTER_KEY="b" * 48,
    )
    strong.validate_production_secrets()


@pytest.mark.asyncio
async def test_docker_exec_blocks_infra_containers_and_path_traversal():
    """_docker_exec_command must reject infrastructure containers and invalid names before calling Docker API."""
    from fastapi import HTTPException

    from app.core.config import DockerNodeConfig
    from app.modules.ops.router import _docker_exec_command

    node = DockerNodeConfig(id="main", name="huseynovlar-main", url="http://docker-proxy:2375", is_remote=False)

    with pytest.raises(HTTPException) as exc_infra:
        await _docker_exec_command(node, "terminal-postgres", ["supervisorctl", "status"])
    assert exc_infra.value.status_code == 403

    with pytest.raises(HTTPException) as exc_bad:
        await _docker_exec_command(node, "../etc/passwd", ["supervisorctl", "status"])
    assert exc_bad.value.status_code == 400


