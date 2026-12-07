"""Regression tests for Waves 1-4 institutional hardening (security, live FX, math, history preservation, worker)."""

from __future__ import annotations

import io
import zipfile
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.core.market_ws_hub import market_ws_hub
from app.core.money import account_amount_to_usd, get_live_fx_rate_to_usd
from app.db.models import BalanceOperation, Deal, TradingAccount
from app.modules.analytics.router import _compute_trade_stats
from app.modules.quant_lab.service import parse_exness_tick_bytes


async def _bootstrap_admin(client: AsyncClient) -> dict[str, str]:
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "hardening_admin", "email": "admin@huseynovlar.org", "password": "VeryStrongPassword!2026"},
    )
    assert boot.status_code == 201
    return {"Authorization": f"Bearer {boot.json()['access_token']}"}


def test_wave1_zip_bomb_rejected():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        # 105 MB of zeros compresses to ~100 KB but exceeds 100 MB uncompressed cap
        zf.writestr("bomb.csv", b"0" * (105 * 1024 * 1024))
    with pytest.raises(ValueError, match="100 МБ"):
        parse_exness_tick_bytes("bomb.zip", buf.getvalue(), fallback_symbol="XAUUSD")


async def test_wave1_dl_token_scope_ops_settings_and_honest_backup(client: AsyncClient):
    headers = await _bootstrap_admin(client)
    token = headers["Authorization"].split(" ", 1)[1]

    # Clear bootstrap cookies so only dl_token is sent: must NOT authenticate regular JSON API endpoints
    client.cookies.clear()
    r_blocked = await client.get(f"/api/v1/accounts?dl_token={token}")
    assert r_blocked.status_code in (401, 403)

    # PUT /ops/settings/ai & telegram must succeed (fixed record_audit user_id bug)
    r_ai = await client.put("/api/v1/ops/settings/ai", headers=headers, json={"timeout_sec": 45})
    assert r_ai.status_code == 200
    assert r_ai.json()["timeout_sec"] == 45

    r_tg = await client.put(
        "/api/v1/ops/settings/telegram",
        headers=headers,
        json={"internal_url": "http://huseynovlar-core:8080/internal/webhooks/trading"},
    )
    assert r_tg.status_code == 200

    # POST /ops/backup/run must return honest 501 when pg_dump/backup_dir is unavailable,
    # or 200 with a real dump file (never 500 or a fake OK without size_bytes)
    r_bak = await client.post("/api/v1/ops/backup/run", headers=headers, json={})
    assert r_bak.status_code in (200, 501)
    if r_bak.status_code == 200:
        assert r_bak.json().get("filename")
        assert int(r_bak.json().get("size_bytes") or 0) > 0


def test_wave2_live_only_fx_rates_never_use_static_fallback():
    prev_mid = getattr(market_ws_hub, "_prev_mid", None)
    if prev_mid is None:
        market_ws_hub._prev_mid = {}
        prev_mid = market_ws_hub._prev_mid

    old_eur = prev_mid.pop("EURUSD", None)
    try:
        # Without a live EURUSD quote, MUST return None (no invented static rate)
        assert get_live_fx_rate_to_usd("EUR") is None
        assert account_amount_to_usd(100.0, "EUR", 1.0) == 100.0

        # With a live EURUSD quote, MUST convert using the exact live quote
        prev_mid["EURUSD"] = 1.125
        assert get_live_fx_rate_to_usd("EUR") == Decimal("1.125")
        assert account_amount_to_usd(100.0, "EUR", 1.0) == 112.5
    finally:
        if old_eur is not None:
            prev_mid["EURUSD"] = old_eur
        else:
            prev_mid.pop("EURUSD", None)


def test_wave2_max_drawdown_pct_and_daily_sharpe():
    t0 = int(datetime(2026, 5, 1, 10, 0, tzinfo=UTC).timestamp() * 1000)
    day_ms = 86_400_000
    acc = SimpleNamespace(id="a1", currency="USD", currency_divisor=1.0)
    deals = [
        SimpleNamespace(
            account_id="a1",
            time_msc=t0,
            net_profit_usd=100.0,
            profit=100.0,
            commission=0.0,
            swap=0.0,
            fee=0.0,
            volume=1.0,
        ),
        SimpleNamespace(
            account_id="a1",
            time_msc=t0 + day_ms,
            net_profit_usd=-50.0,
            profit=-50.0,
            commission=0.0,
            swap=0.0,
            fee=0.0,
            volume=1.0,
        ),
        SimpleNamespace(
            account_id="a1",
            time_msc=t0 + 2 * day_ms,
            net_profit_usd=80.0,
            profit=80.0,
            commission=0.0,
            swap=0.0,
            fee=0.0,
            volume=1.0,
        ),
    ]
    stats = _compute_trade_stats(deals, {"a1": acc}, starting_capital=1000.0)
    # Peak equity = 1100, trough = 1050 -> 50 / 1100 = 4.55% (NOT 50%!)
    assert stats["max_drawdown_usd"] == 50.0
    assert stats["max_drawdown_pct"] == 4.55
    assert stats["sharpe_ratio"] > 0


async def test_wave3_account_type_currency_validation_history_preservation_and_reconciliation(
    client: AsyncClient,
    test_settings,
):
    from app.core.database import get_session_factory

    headers = await _bootstrap_admin(client)

    prof = await client.post("/api/v1/profiles", headers=headers, json={"name": "Exness Wave3"})
    assert prof.status_code == 201
    pid = prof.json()["id"]

    # Cent account type with USD must be rejected (422)
    bad1 = await client.post(
        "/api/v1/accounts",
        headers=headers,
        json={
            "profile_id": pid,
            "name": "Bad Cent",
            "mt5_login": "999001",
            "mt5_server": "Exness-MT5Real",
            "account_type": "STANDARD_CENT",
            "currency": "USD",
        },
    )
    assert bad1.status_code == 422

    # Non-cent PRO account type with USC must be rejected (422)
    bad2 = await client.post(
        "/api/v1/accounts",
        headers=headers,
        json={
            "profile_id": pid,
            "name": "Bad Pro",
            "mt5_login": "999002",
            "mt5_server": "Exness-MT5Real",
            "account_type": "PRO",
            "currency": "USC",
        },
    )
    assert bad2.status_code == 422

    # Valid STANDARD_CENT + USC account
    good = await client.post(
        "/api/v1/accounts",
        headers=headers,
        json={
            "profile_id": pid,
            "name": "Gold Cent",
            "mt5_login": "999003",
            "mt5_server": "Exness-MT5Real",
            "account_type": "STANDARD_CENT",
            "currency": "USC",
        },
    )
    assert good.status_code == 201
    acc_id = good.json()["id"]

    # Deleting broker profile while account exists must return 409
    del_prof = await client.delete(f"/api/v1/profiles/{pid}", headers=headers)
    assert del_prof.status_code == 409

    # Seed a Deal + BalanceOperation on this account
    session_factory = get_session_factory()
    now_ms = int((datetime.now(UTC) - timedelta(hours=1)).timestamp() * 1000)
    async with session_factory() as db_session:
        db_session.add(
            Deal(
                account_id=acc_id,
                mt5_deal_ticket=1001,
                position_id=500,
                magic_number=77,
                symbol="XAUUSDc",
                deal_type=0,
                entry_type=1,
                volume=0.1,
                price=2500.0,
                profit=2500.0,
                net_profit=2500.0,
                net_profit_usd=25.0,
                time_msc=now_ms,
            )
        )
        db_session.add(
            BalanceOperation(
                account_id=acc_id,
                mt5_deal_ticket=1002,
                op_kind="DEPOSIT",
                amount=10000.0,
                amount_usd=100.0,
                comment="Initial deposit",
                time_msc=now_ms - 60_000,
            )
        )
        acc_row = await db_session.get(TradingAccount, acc_id)
        assert acc_row is not None
        acc_row.last_balance = 12500.0
        acc_row.last_equity = 12500.0
        await db_session.commit()

    # Check Treasury reconciliation & Journal by_symbol breakdown
    treasury = await client.get("/api/v1/analytics/treasury?env=live", headers=headers)
    assert treasury.status_code == 200
    recon = treasury.json()["balance_reconciliation"]
    assert recon["net_deposits_usd"] == 100.0
    assert recon["realized_trading_pnl_usd"] == 25.0
    assert recon["expected_balance_usd"] == 125.0
    assert recon["actual_balance_usd"] == 125.0
    assert recon["discrepancy_usd"] == 0.0

    journal = await client.get("/api/v1/journal/trades", headers=headers)
    assert journal.status_code == 200
    assert journal.json()["summary"]["symbols_count"] == 1
    assert journal.json()["summary"]["by_symbol"][0]["symbol"] == "XAUUSDc"

    # Delete account with preserve_history=true -> Deal & BalanceOperation MUST survive with snapshots!
    del_acc = await client.delete(f"/api/v1/accounts/{acc_id}?preserve_history=true", headers=headers)
    assert del_acc.status_code == 204

    async with session_factory() as db_session:
        surviving_deals = (await db_session.execute(select(Deal).where(Deal.mt5_deal_ticket == 1001))).scalars().all()
        assert len(surviving_deals) == 1
        assert surviving_deals[0].account_id is None
        assert surviving_deals[0].account_name_snapshot == "Gold Cent"
        assert surviving_deals[0].mt5_login_snapshot == "999003"
        assert surviving_deals[0].currency_snapshot == "USC"

        surviving_ops = (
            await db_session.execute(select(BalanceOperation).where(BalanceOperation.mt5_deal_ticket == 1002))
        ).scalars().all()
        assert len(surviving_ops) == 1
        assert surviving_ops[0].account_id is None
        assert surviving_ops[0].account_name_snapshot == "Gold Cent"
