from __future__ import annotations

from datetime import UTC, datetime

import pyotp
import pytest
from fastapi.testclient import TestClient
from httpx import AsyncClient

from app.core.ai_service import sanitize_context, sanitize_text
from app.core.config import Settings
from app.core.telegram import DEFAULT_TELEGRAM_WEBHOOK_URL
from app.core.watchdog import Mt5Watchdog, is_weekend_market_closed


async def _bootstrap_admin(client: AsyncClient, headers: dict[str, str] | None = None) -> tuple[str, dict[str, str]]:
    r = await client.post(
        "/api/v1/auth/bootstrap",
        json={
            "username": "c3admin",
            "email": "c3admin@example.com",
            "password": "StrongPassword!123",
            "display_name": "Chunk3 Admin",
        },
        headers=headers or {},
    )
    assert r.status_code == 201, r.text
    tok = r.json()["access_token"]
    return tok, {"Authorization": f"Bearer {tok}"}


def test_chunk3_config_telegram_and_ai_sanitization():
    cfg = Settings(ENVIRONMENT="production", INTEGRATIONS_ENV_PATH="/nonexistent/path/config.env")
    assert cfg.alerts_bot_webhook_url == DEFAULT_TELEGRAM_WEBHOOK_URL
    assert cfg.freellmapi_url == "http://freellmapi:3001/v1"

    raw = (
        "login=123456789 password=MySecret123 key=htk_abcdefgh12345678 "
        "wallet 0x1234567890abcdef1234567890abcdef12345678"
    )
    cleaned = sanitize_text(raw)
    assert "123456789" not in cleaned
    assert "MySecret123" not in cleaned
    assert "htk_abcdefgh12345678" not in cleaned
    assert "0x1234567890abcdef" not in cleaned

    ctx = sanitize_context({"mt5_login": "99887766", "password": "secret", "symbol": "XAUUSD"})
    assert "mt5_login" not in ctx
    assert "password" not in ctx
    assert ctx["symbol"] == "XAUUSD"


@pytest.mark.asyncio
async def test_chunk3_client_platform_sessions_and_audit_enrichment(client: AsyncClient):
    _, auth = await _bootstrap_admin(
        client,
        headers={"X-Client-Platform": "tauri-desktop", "X-App-Version": "2.0.3"},
    )

    sessions = await client.get("/api/v1/auth/sessions", headers=auth)
    assert sessions.status_code == 200
    items = sessions.json()
    assert len(items) >= 1
    assert items[0]["client_type"] == "Приложение"
    assert items[0]["app_version"] == "2.0.3"

    audit = await client.get("/api/v1/audit", headers=auth)
    assert audit.status_code == 200
    rows = audit.json()
    assert len(rows) >= 1
    assert "verification_method" in rows[0]
    assert "status" in rows[0]
    assert "client_type" in rows[0]


@pytest.mark.asyncio
async def test_chunk3_unified_2fa_and_readonly_api_token(client: AsyncClient):
    _, auth = await _bootstrap_admin(client)

    # Enable 2FA TOTP
    setup = await client.post("/api/v1/auth/2fa/setup", headers=auth)
    assert setup.status_code == 200
    secret = setup.json()["secret"]
    code = pyotp.TOTP(secret).now()
    ver = await client.post("/api/v1/auth/2fa/verify", json={"code": code}, headers=auth)
    assert ver.status_code == 200

    # Login without totp_code -> HTTP 200 { status: "2fa_required", challenge_token }
    login_step1 = await client.post(
        "/api/v1/auth/login",
        json={"username": "c3admin", "password": "StrongPassword!123"},
    )
    assert login_step1.status_code == 200
    body1 = login_step1.json()
    assert body1["status"] == "2fa_required"
    assert body1["challenge_token"].startswith("2fa_")

    # Complete 2FA challenge
    login_step2 = await client.post(
        "/api/v1/auth/2fa/complete",
        json={"challenge_token": body1["challenge_token"], "totp_code": pyotp.TOTP(secret).now()},
    )
    assert login_step2.status_code == 200
    assert "access_token" in login_step2.json()

    # Issue Personal Read-Only API Token
    pat_res = await client.post(
        "/api/v1/auth/api-tokens",
        json={"name": "Python Script", "totp_code": pyotp.TOTP(secret).now()},
        headers=auth,
    )
    assert pat_res.status_code == 201
    pat_token = pat_res.json()["token"]
    assert pat_token.startswith("htro_")

    # Read-Only token works on GET
    ro_headers = {"Authorization": f"Bearer {pat_token}"}
    assert (await client.get("/api/v1/accounts", headers=ro_headers)).status_code == 200

    # Read-Only token is rejected on POST with 403
    write_attempt = await client.post("/api/v1/profiles", json={"name": "ShouldFail"}, headers=ro_headers)
    assert write_attempt.status_code == 403


@pytest.mark.asyncio
async def test_chunk3_ws_ai_and_history_crud(client: AsyncClient):
    tok, auth = await _bootstrap_admin(client)
    asgi_app = client._transport.app  # type: ignore[attr-defined]

    sync_client = TestClient(asgi_app)
    with sync_client.websocket_connect(f"/api/v1/ws/ai?token={tok}") as ws:
        welcome = ws.receive_json()
        assert welcome["type"] == "welcome"
        assert welcome["channel"] == "ai"

        ws.send_json(
            {
                "type": "ai.ask",
                "page_route": "/dashboard",
                "entity_label": "Dashboard",
                "prompt": "Краткая сводка рисков",
                "language": "ru",
            }
        )
        got_start = False
        got_chunk = False
        interaction_id = None
        for _ in range(100):
            msg = ws.receive_json()
            if msg["type"] == "ai.start":
                got_start = True
            elif msg["type"] == "ai.chunk":
                got_chunk = True
            elif msg["type"] == "ai.done":
                interaction_id = msg["interaction_id"]
                break
        assert got_start and got_chunk and interaction_id

    # Verify persisted in ai_interactions & CRUD
    hist = await client.get("/api/v1/intelligence/ai/history?page_route=/dashboard", headers=auth)
    assert hist.status_code == 200
    items = hist.json()
    assert any(i["id"] == interaction_id for i in items)

    pin = await client.patch(f"/api/v1/intelligence/ai/history/{interaction_id}/pin", headers=auth)
    assert pin.status_code == 200
    assert pin.json()["is_pinned"] is True

    dl = await client.delete(f"/api/v1/intelligence/ai/history/{interaction_id}", headers=auth)
    assert dl.status_code == 204


@pytest.mark.asyncio
async def test_chunk3_watchdog_backup_tools_and_docker_drop(client: AsyncClient):
    _, auth = await _bootstrap_admin(client)
    asgi_app = client._transport.app  # type: ignore[attr-defined]

    # Watchdog weekend close & anti-flapping
    sat = datetime(2026, 12, 5, 12, 0, tzinfo=UTC)  # Saturday
    tue = datetime(2026, 12, 1, 12, 0, tzinfo=UTC)  # Tuesday
    assert is_weekend_market_closed(sat) is True
    assert is_weekend_market_closed(tue) is False

    wd = Mt5Watchdog()
    assert wd.can_restart("mt5-xau", max_per_hour=2) is True
    wd.record_restart("mt5-xau")
    wd.record_restart("mt5-xau")
    assert wd.can_restart("mt5-xau", max_per_hour=2) is False

    # Backup status & run + /downloads/tools/*
    assert (await client.get("/api/v1/ops/backup/status", headers=auth)).status_code == 200
    bak_res = await client.post("/api/v1/ops/backup/run", json={}, headers=auth)
    assert bak_res.status_code in (200, 501)
    assert (await client.get("/downloads/tools/install-mt5-watchdog.sh")).status_code == 200
    assert (await client.get("/downloads/tools/install-docker-drop.sh")).status_code == 200
    assert (await client.get("/downloads/tools/docker-drop.py")).status_code == 200

    # Register container & test Docker Drop token + validation
    reg = await client.post(
        "/api/v1/ops/containers",
        json={"container_name": "mt5-drop-test", "display_name": "MT5 Drop Test"},
        headers=auth,
    )
    assert reg.status_code == 201
    cid = reg.json()["id"]

    rot = await client.post(f"/api/v1/ops/containers/{cid}/drop-token/rotate", json={}, headers=auth)
    assert rot.status_code == 200
    drop_tok = rot.json()["drop_token"]
    assert drop_tok.startswith("htd_")

    # Forbidden executable .sh rejected
    bad_file = await client.post(
        f"/api/v1/ops/containers/{cid}/drop/file",
        files={"file": ("evil.sh", b"#!/bin/sh\necho hi", "text/plain")},
        headers=auth,
    )
    assert bad_file.status_code == 400

    # Valid .set accepted + delivered over /ws/docker-drop
    sync_client = TestClient(asgi_app)
    with sync_client.websocket_connect(f"/api/v1/ws/docker-drop?token={drop_tok}") as dws:
        wmsg = dws.receive_json()
        assert wmsg["type"] == "drop.welcome"
        assert wmsg["container_id"] == cid

        ok_file = sync_client.post(
            f"/api/v1/ops/containers/{cid}/drop/file",
            files={"file": ("GoldPulse.set", b"Lot=0.01\r\n", "text/plain")},
            headers=auth,
        )
        assert ok_file.status_code == 200
        assert ok_file.json()["status"] == "delivered"

        recv = dws.receive_json()
        assert recv["type"] == "drop.file"
        assert recv["data"]["filename"] == "GoldPulse.set"


@pytest.mark.asyncio
async def test_chunk3_demo_zero_mixing_isolation_and_heartbeat(client: AsyncClient):
    _, auth = await _bootstrap_admin(client)

    broker = await client.post("/api/v1/profiles", json={"name": "Exness LiveDemo"}, headers=auth)
    assert broker.status_code == 201
    pid = broker.json()["id"]

    live_acc = await client.post(
        "/api/v1/accounts",
        json={
            "profile_id": pid,
            "name": "Real USD",
            "mt5_login": "100001",
            "mt5_server": "Exness-MT5Real",
            "currency": "USD",
            "is_demo": False,
        },
        headers=auth,
    )
    assert live_acc.status_code == 201
    live_key = live_acc.json()["api_key"]

    demo_acc = await client.post(
        "/api/v1/accounts",
        json={
            "profile_id": pid,
            "name": "Demo USD",
            "mt5_login": "200002",
            "mt5_server": "Exness-MT5Trial",
            "currency": "USD",
            "is_demo": True,
        },
        headers=auth,
    )
    assert demo_acc.status_code == 201
    demo_key = demo_acc.json()["api_key"]

    # Ingest balances to both (also verifies last_heartbeat_at update without AttributeError)
    assert (
        await client.post(
            "/api/v1/ingest/snapshot",
            json={"balance": 1000.0, "equity": 1050.0, "floating_pnl": 50.0, "margin_level": 500.0},
            headers={"X-Account-Api-Key": live_key},
        )
    ).status_code == 200
    assert (
        await client.post(
            "/api/v1/ingest/snapshot",
            json={"balance": 50000.0, "equity": 51000.0, "floating_pnl": 1000.0, "margin_level": 900.0},
            headers={"X-Account-Api-Key": demo_key},
        )
    ).status_code == 200

    # /ops/infrastructure/overview must work with last_heartbeat_at
    infra = await client.get("/api/v1/ops/infrastructure/overview", headers=auth)
    assert infra.status_code == 200

    # Zero Mixing: default home-summary (?env=live) shows ONLY $1000 real balance, never $50,000 demo!
    summary_live = await client.get("/api/v1/analytics/home-summary", headers=auth)
    assert summary_live.status_code == 200
    live_body = summary_live.json()
    bal_live = (live_body.get("portfolio") or live_body.get("kpis") or live_body).get("total_balance_usd")
    assert bal_live == 1000.0

    summary_demo = await client.get("/api/v1/analytics/home-summary?env=demo", headers=auth)
    assert summary_demo.status_code == 200
    demo_body = summary_demo.json()
    bal_demo = (demo_body.get("portfolio") or demo_body.get("kpis") or demo_body).get("total_balance_usd")
    assert bal_demo == 50000.0

    # External portfolios DEMO vs REAL isolation
    p_real = await client.post(
        "/api/v1/portfolio/external",
        json={"name": "Real Stocks", "kind": "MANUAL", "initial_cash_usd": 5000.0},
        headers=auth,
    )
    assert p_real.status_code == 201
    p_demo = await client.post(
        "/api/v1/portfolio/external",
        json={"name": "Paper 60/40", "kind": "PAPER", "initial_cash_usd": 100000.0},
        headers=auth,
    )
    assert p_demo.status_code == 201

    live_ports = (await client.get("/api/v1/portfolio/external?env=live", headers=auth)).json()
    demo_ports = (await client.get("/api/v1/portfolio/external?env=demo", headers=auth)).json()
    assert len(live_ports) == 1 and live_ports[0]["name"] == "Real Stocks"
    assert len(demo_ports) == 1 and demo_ports[0]["name"] == "Paper 60/40"
