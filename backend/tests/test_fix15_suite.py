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

    # 1. Supported MT5 container: UI ON -> toggle OFF -> UI OFF + Audit Log
    state = {"running": True}

    class _FakeDockerClient:
        async def __aenter__(self) -> _FakeDockerClient:
            return self

        async def __aexit__(self, *_args: Any) -> None:
            return None

        async def post(self, path: str, json: dict[str, Any] | None = None) -> _FakeResp:
            if path.endswith("/exec"):
                cmd = (json or {}).get("Cmd") or []
                if "stop" in cmd:
                    state["running"] = False
                elif "start" in cmd:
                    state["running"] = True
                return _FakeResp(201, {"Id": "exec-123"})
            if path == "/exec/exec-123/start":
                st = "RUNNING pid 42, uptime 0:10:00" if state["running"] else "STOPPED Dec 06 12:00 PM"
                raw = (
                    _docker_mux_frame(f"xfce {st}\n")
                    + _docker_mux_frame(f"x11vnc {st}\n")
                    + _docker_mux_frame(f"xrdp {st}\n")
                )
                return _FakeResp(200, content=raw)
            return _FakeResp(404)

    with (
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "mt5-xau"))),
        patch.object(ops_router, "_build_docker_client", return_value=_FakeDockerClient()),
    ):
        r_st = await client.get("/api/v1/ops/containers/main/mt5-xau/ui-status", headers=admin_headers)
        assert r_st.status_code == 200
        body = r_st.json()
        assert body["supported"] is True
        assert body["ui_enabled"] is True
        assert body["services"]["xfce"] == "RUNNING"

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
        patch.object(ops_router, "_authorize_container", new=AsyncMock(return_value=(True, None, "postgres"))),
        patch.object(ops_router, "_build_docker_client", return_value=_UnsupportedDockerClient()),
    ):
        r_unsup = await client.get("/api/v1/ops/containers/main/postgres/ui-status", headers=admin_headers)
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
