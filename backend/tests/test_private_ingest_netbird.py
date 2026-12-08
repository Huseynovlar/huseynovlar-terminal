from __future__ import annotations

import importlib.util
import logging
import urllib.error
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from starlette.testclient import TestClient

from app.core.crypto import hash_api_key
from app.core.database import Base, get_db
from app.db.models import DockerContainer, ExnessProfile, TradingAccount
from app.main import SecretQueryRedactionFilter, create_app, redact_sensitive_text
from app.modules.ingest import router as ingest_router_mod


def _load_watchdog_module() -> Any:
    watchdog_path = Path(__file__).resolve().parents[2] / "deploy" / "tools" / "mt5-watchdog.py"
    spec = importlib.util.spec_from_file_location("mt5_watchdog_standalone", watchdog_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_secret_query_redaction_filter_masks_uvicorn_access_args() -> None:
    flt = SecretQueryRedactionFilter()
    record = logging.LogRecord(
        name="uvicorn.access",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg='%s - "%s %s HTTP/%s" %d',
        args=(
            "100.104.183.220:51422",
            "GET",
            "/api/v1/ingest/ws?api_key=htk_super_secret_value_123&env=live",
            "1.1",
            101,
        ),
        exc_info=None,
    )
    assert flt.filter(record) is True
    formatted = record.getMessage()
    assert "htk_super_secret_value_123" not in formatted
    assert "api_key=***REDACTED***" in formatted
    assert "env=live" in formatted


def test_secret_query_redaction_masks_docker_drop_token_and_headers() -> None:
    ws_line = "GET /api/v1/ws/docker-drop?token=htd_secret_drop_token_999 HTTP/1.1"
    masked = redact_sensitive_text(ws_line)
    assert "htd_secret_drop_token_999" not in masked
    assert "token=***REDACTED***" in masked

    hdr_line = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret X-Account-Api-Key: htk_abc123"
    masked_hdr = redact_sensitive_text(hdr_line)
    assert "eyJhbGciOiJIUzI1NiJ9.secret" not in masked_hdr
    assert "htk_abc123" not in masked_hdr
    assert "***REDACTED***" in masked_hdr


def test_private_ingest_snapshot_and_ws_reconnect_without_duplicates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from app.core.config import get_settings

    monkeypatch.setenv("ENVIRONMENT", "test")
    get_settings.cache_clear()

    raw_api_key = "htk_test_netbird_ingest_key_001"
    raw_drop_token = "htd_test_netbird_drop_token_001"

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)

    async def _setup() -> tuple[str, str]:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        sf = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
        async with sf() as db:
            profile = ExnessProfile(name="Exness NetBird Profile")
            db.add(profile)
            await db.flush()
            acc = TradingAccount(
                profile_id=profile.id,
                name="XAU Live NetBird",
                mt5_login="100100",
                mt5_server="Exness-MT5Real",
                currency="USD",
                api_key_prefix=raw_api_key[:10],
                api_key_hash=hash_api_key(raw_api_key),
                is_active=True,
            )
            container = DockerContainer(
                container_name="mt5-xau",
                display_name="MT5 XAU",
                host_label="huseynovlar-xau",
                drop_token_hash=hash_api_key(raw_drop_token),
            )
            db.add(acc)
            db.add(container)
            await db.commit()
            await db.refresh(acc)
            await db.refresh(container)
            return acc.id, container.id

    acc_id, container_id = asyncio.run(_setup())
    sf = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    app = create_app()

    async def override_get_db():
        async with sf() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    try:
        with TestClient(app) as tc:
            # 1. Health check endpoint
            hz = tc.get("/healthz")
            assert hz.status_code == 200
            assert hz.json()["status"] == "ok"

            # 2. POST /api/v1/ingest/snapshot (balance, equity, P&L, open positions, heartbeat)
            snap_res = tc.post(
                "/api/v1/ingest/snapshot",
                headers={"X-Account-Api-Key": raw_api_key},
                json={
                    "balance": 10000.0,
                    "equity": 10125.5,
                    "margin": 250.0,
                    "free_margin": 9875.5,
                    "floating_pnl": 125.5,
                    "open_positions": [
                        {
                            "position_ticket": 90001,
                            "symbol": "XAUUSDm",
                            "side": "BUY",
                            "volume": 0.1,
                            "open_price": 2650.0,
                            "current_price": 2662.55,
                            "profit": 125.5,
                            "swap": 0.0,
                            "commission": -0.7,
                        }
                    ],
                },
            )
            assert snap_res.status_code == 200

            # 3. WS /api/v1/ingest/ws auth + heartbeat + reconnect without duplicates
            with tc.websocket_connect(f"/api/v1/ingest/ws?api_key={raw_api_key}") as ws1:
                welcome1 = ws1.receive_json()
                assert welcome1["type"] == "welcome"
                assert welcome1["account_id"] == acc_id
                ws1.send_json({"type": "ping"})
                assert ws1.receive_json() == {"type": "pong"}
                assert acc_id in ingest_router_mod._active_ingest_ws

                # Second connection for the same account supersedes the first cleanly
                with tc.websocket_connect(f"/api/v1/ingest/ws?api_key={raw_api_key}") as ws2:
                    welcome2 = ws2.receive_json()
                    assert welcome2["type"] == "welcome"
                    assert welcome2["account_id"] == acc_id
                    assert len([k for k in ingest_router_mod._active_ingest_ws if k == acc_id]) == 1
                    ws2.send_json({"type": "ping"})
                    assert ws2.receive_json() == {"type": "pong"}

            # 4. WS /api/v1/ws/docker-drop auth + ping/pong
            with tc.websocket_connect(f"/api/v1/ws/docker-drop?token={raw_drop_token}") as dws:
                dwelcome = dws.receive_json()
                assert dwelcome["type"] == "drop.welcome"
                assert dwelcome["container_id"] == container_id
                dws.send_json({"type": "ping", "ts": 12345})
                assert dws.receive_json() == {"type": "pong", "ts": 12345}
    finally:
        get_settings.cache_clear()
        asyncio.run(engine.dispose())


def test_watchdog_api_unreachable_never_restarts_mt5(monkeypatch: pytest.MonkeyPatch) -> None:
    wd = _load_watchdog_module()
    wd._restarts.clear()
    wd._stale_strikes.clear()
    wd._stale_strikes["mt5-ustec"] = 1

    monkeypatch.setattr(wd, "TERMINAL_API", "http://100.104.165.77:8000/api/v1")
    monkeypatch.setattr(wd, "API_TOKEN", "htro_test_token")
    monkeypatch.setattr(wd, "is_weekend_closed", lambda: False)

    assert wd._healthz_url(wd.TERMINAL_API) == "http://100.104.165.77:8000/healthz"

    def _conn_refused() -> bool:
        raise urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))

    restarted: list[list[str]] = []
    monkeypatch.setattr(wd, "check_backend_health", _conn_refused)
    monkeypatch.setattr(wd.subprocess, "run", lambda cmd, **kw: restarted.append(cmd))

    wd.run_once()
    assert restarted == []
    assert wd._stale_strikes == {}


def test_watchdog_skips_remote_nodes_and_requires_consecutive_strikes(monkeypatch: pytest.MonkeyPatch) -> None:
    wd = _load_watchdog_module()
    wd._restarts.clear()
    wd._stale_strikes.clear()

    monkeypatch.setattr(wd, "TERMINAL_API", "http://100.104.165.77:8000/api/v1")
    monkeypatch.setattr(wd, "API_TOKEN", "htro_test_token")
    monkeypatch.setattr(wd, "STALE_STRIKES_REQUIRED", 2)
    monkeypatch.setattr(wd, "is_weekend_closed", lambda: False)
    monkeypatch.setattr(wd, "check_backend_health", lambda: True)
    monkeypatch.setattr(wd, "list_local_docker_containers", lambda: {"mt5-local"})

    stale_ts = (datetime.now(UTC) - timedelta(seconds=600)).isoformat()
    containers = [
        {
            "id": "c-remote-flag",
            "container_name": "mt5-xau",
            "is_remote": True,
            "node_id": "huseynovlar-xau",
            "state": "running",
            "auto_heal_enabled": True,
        },
        {
            "id": "c-remote-nodeid",
            "container_name": "mt5-local",  # even if name matches local, node_id != local must block restart
            "is_remote": False,
            "node_id": "huseynovlar-xau",
            "state": "running",
            "auto_heal_enabled": True,
        },
        {
            "id": "c-missing-local",
            "container_name": "mt5-not-on-this-host",
            "is_remote": False,
            "node_id": "local",
            "state": "running",
            "auto_heal_enabled": True,
        },
        {
            "id": "c-real-local",
            "container_name": "mt5-local",
            "is_remote": False,
            "node_id": "local",
            "state": "running",
            "auto_heal_enabled": True,
            "watchdog_threshold_sec": 180,
        },
    ]
    accounts = [
        {"container_id": c["id"], "last_heartbeat_at": stale_ts}
        for c in containers
    ]

    monkeypatch.setattr(wd, "fetch_json", lambda path: containers if "containers" in path else accounts)
    restarted: list[list[str]] = []
    monkeypatch.setattr(wd.subprocess, "run", lambda cmd, **kw: restarted.append(cmd))

    # First stale poll: must NOT restart (protects against normal backend deploy / brief blip)
    wd.run_once()
    assert restarted == []
    assert wd._stale_strikes == {"mt5-local": 1}

    # Second consecutive stale poll: restarts ONLY the confirmed local container
    wd.run_once()
    assert restarted == [["docker", "restart", "mt5-local"]]
