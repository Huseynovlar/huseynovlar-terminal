from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import Settings
from app.core.database import Base
from app.db.maintenance import DEAD_RSS_URLS, maintain
from app.db.models import ExnessProfile, NewsSource, Robot, TradingAccount
from app.db.schema_sync import reconcile_schema


@pytest.mark.asyncio
async def test_bug11_dead_404_rss_removed_from_yaml_and_deactivated_in_db() -> None:
    """Only explicit maintenance may deactivate the removed RSS sources."""
    settings = Settings(ENVIRONMENT="test")
    cfg = settings.load_yaml_config("news_sources.yaml")
    urls = {str(f.get("url") or "").strip() for f in cfg.get("rss_feeds", [])}
    names = {str(f.get("name") or "").strip().lower() for f in cfg.get("rss_feeds", [])}
    for dead_url in DEAD_RSS_URLS:
        assert dead_url not in urls
    assert "kitco gold news" not in names
    assert "yahoo finance global" not in names

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    sf = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
    async with sf() as db:
        db.add(
            NewsSource(
                id="kitco_gold",
                name="Kitco Gold News",
                url="https://www.kitco.com/rss/category/commodities/gold",
                is_enabled=True,
            )
        )
        db.add(
            NewsSource(
                id="yahoo_finance_top",
                name="Yahoo Finance Global",
                url="https://finance.yahoo.com/news/rssindex",
                is_enabled=True,
            )
        )
        db.add(
            NewsSource(
                id="fed_press",
                name="Federal Reserve Press Releases",
                url="https://www.federalreserve.gov/feeds/press_all.xml",
                is_enabled=True,
            )
        )
        await db.commit()

    await reconcile_schema(engine)
    assert await maintain(engine) == {"robots": 0, "news_sources": 2}
    assert await maintain(engine, confirm="apply-legacy-cleanup") == {"robots": 0, "news_sources": 2}

    async with sf() as db:
        rows = (await db.execute(select(NewsSource))).scalars().all()
        by_id = {r.id: r for r in rows}
        assert by_id["kitco_gold"].is_enabled is False
        assert by_id["yahoo_finance_top"].is_enabled is False
        assert by_id["fed_press"].is_enabled is True
    await engine.dispose()


@pytest.mark.asyncio
async def test_bug11_universal_archive_accounts_robots_containers_external(
    client: AsyncClient,
) -> None:
    """Task 3: Archive/restore endpoints work and exclude archived entities from active lists & balances."""
    boot = await client.post(
        "/api/v1/auth/bootstrap",
        json={"username": "owner", "email": "owner@huseynovlar.org", "password": "VeryStrongPassword!2026"},
    )
    assert boot.status_code == 201
    admin_headers = {"Authorization": f"Bearer {boot.json()['access_token']}"}

    # Create broker + account
    prof = await client.post("/api/v1/profiles", headers=admin_headers, json={"name": "ArchiveBroker"})
    assert prof.status_code == 201
    prof_id = prof.json()["id"]

    acc = await client.post(
        "/api/v1/accounts",
        headers=admin_headers,
        json={
            "profile_id": prof_id,
            "name": "ArchiveTestAcc",
            "mt5_login": "88001122",
            "mt5_server": "Exness-MT5Real9",
            "currency": "USD",
            "is_demo": False,
        },
    )
    assert acc.status_code == 201
    acc_id = acc.json()["id"]

    # Create robot (EA) and bridge
    ea = await client.post(
        "/api/v1/robots",
        headers=admin_headers,
        json={
            "account_id": acc_id,
            "magic_number": 4201,
            "name": "ArchiveEA",
            "robot_type": "EA",
            "symbol": "XAUUSD",
            "timeframe": "M5",
        },
    )
    assert ea.status_code == 201
    ea_id = ea.json()["id"]

    # Archive robot -> hidden from default /robots, visible with include_archived=true
    r_arch = await client.patch(f"/api/v1/robots/{ea_id}/archive", headers=admin_headers, json={"is_archived": True})
    assert r_arch.status_code == 200
    assert r_arch.json()["is_archived"] is True

    default_robots = (await client.get("/api/v1/robots", headers=admin_headers)).json()
    assert all(r["id"] != ea_id for r in default_robots)

    all_robots = (await client.get("/api/v1/robots?include_archived=true", headers=admin_headers)).json()
    assert any(r["id"] == ea_id and r["is_archived"] is True for r in all_robots)

    # Restore robot
    r_rest = await client.patch(f"/api/v1/robots/{ea_id}/archive", headers=admin_headers, json={"is_archived": False})
    assert r_rest.status_code == 200
    assert r_rest.json()["is_archived"] is False

    # Archive account -> hidden from default /accounts and /accounts/summary
    a_arch = await client.patch(f"/api/v1/accounts/{acc_id}/archive", headers=admin_headers, json={"is_archived": True})
    assert a_arch.status_code == 200
    assert a_arch.json()["is_archived"] is True

    default_accs = (await client.get("/api/v1/accounts", headers=admin_headers)).json()
    assert all(a["id"] != acc_id for a in default_accs)

    summary = (await client.get("/api/v1/accounts/summary?env=all", headers=admin_headers)).json()
    assert all(a["id"] != acc_id for a in summary["accounts"])

    # External portfolio archive
    ext = await client.post(
        "/api/v1/portfolio/external",
        headers=admin_headers,
        json={"name": "ArchiveExtPort", "kind": "MANUAL", "currency": "USD", "initial_cash_usd": 1000.0},
    )
    assert ext.status_code == 201
    ext_id = ext.json()["id"]

    e_arch = await client.patch(
        f"/api/v1/portfolio/external/{ext_id}/archive", headers=admin_headers, json={"is_archived": True}
    )
    assert e_arch.status_code == 200
    assert e_arch.json()["is_archived"] is True

    default_exts = (await client.get("/api/v1/portfolio/external", headers=admin_headers)).json()
    assert all(p["id"] != ext_id for p in default_exts)


@pytest.mark.asyncio
async def test_bug11_telegram_offline_state_transition_cooldown_recovery_weekend_and_archive() -> None:
    """Task 4: 120s grace, 1 alert per transition, 6h cooldown, recovery, weekend & archive suppression."""
    from worker.main import evaluate_alert_rules

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sf = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    settings = Settings(
        ENVIRONMENT="test",
        ALERTS_BOT_WEBHOOK_URL="http://huseynovlar-core:8080/internal/webhooks/trading",
        ALERTS_BOT_WEBHOOK_SECRET="test-secret",
    )

    weekday_t0 = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)  # Wednesday 12:00 UTC

    async with sf() as db:
        prof = ExnessProfile(name="AlertBroker")
        db.add(prof)
        await db.flush()

        acc = TradingAccount(
            profile_id=prof.id,
            name="GoldAcc",
            mt5_login="700001",
            mt5_server="Exness-MT5Real",
            currency="USD",
            currency_divisor=1.0,
            api_key_prefix="htk_a",
            api_key_hash="hash_alert_acc_1",
            last_seen_at=weekday_t0 - timedelta(seconds=10),
            last_heartbeat_at=weekday_t0 - timedelta(seconds=10),
            is_active=True,
            is_archived=False,
        )
        archived_acc = TradingAccount(
            profile_id=prof.id,
            name="ArchivedAcc",
            mt5_login="700002",
            mt5_server="Exness-MT5Real",
            currency="USD",
            currency_divisor=1.0,
            api_key_prefix="htk_b",
            api_key_hash="hash_alert_acc_2",
            last_seen_at=weekday_t0 - timedelta(seconds=900),
            last_heartbeat_at=weekday_t0 - timedelta(seconds=900),
            is_active=True,
            is_archived=True,
        )
        db.add_all([acc, archived_acc])
        await db.flush()

        gold_bot = Robot(
            account_id=acc.id,
            magic_number=101,
            name="GoldEA",
            symbol="XAUUSD",
            last_heartbeat_at=weekday_t0 - timedelta(seconds=60),  # within 120s grace -> NO alert
            is_active=True,
            is_archived=False,
        )
        archived_bot = Robot(
            account_id=acc.id,
            magic_number=102,
            name="ArchivedEA",
            symbol="XAUUSD",
            last_heartbeat_at=weekday_t0 - timedelta(seconds=600),
            is_active=True,
            is_archived=True,
        )
        crypto_bot = Robot(
            account_id=acc.id,
            magic_number=103,
            name="BtcEA",
            symbol="BTCUSD",
            last_heartbeat_at=weekday_t0 - timedelta(seconds=10),
            is_active=True,
            is_archived=False,
        )
        db.add_all([gold_bot, archived_bot, crypto_bot])
        await db.commit()

        mock_post = AsyncMock()
        mock_post.return_value = MagicMock(status_code=200, raise_for_status=MagicMock())
        cooldowns: dict[str, float] = {}

        with patch("httpx.AsyncClient.post", new=mock_post):
            # 1. Within 120s grace -> 0 alerts (archived entities also completely ignored)
            fired0 = await evaluate_alert_rules(db, settings, cooldowns, now_utc=weekday_t0)
            assert fired0 == []

            # 2. GoldEA crosses 120s grace -> strictly 1 OFFLINE alert
            t1 = weekday_t0 + timedelta(seconds=120)  # gold_bot now 180s stale
            acc.last_heartbeat_at = t1 - timedelta(seconds=5)
            crypto_bot.last_heartbeat_at = t1 - timedelta(seconds=5)
            await db.commit()

            fired1 = await evaluate_alert_rules(db, settings, cooldowns, now_utc=t1)
            assert len(fired1) == 1
            assert fired1[0]["rule"] == "heartbeat_offline"
            assert fired1[0]["symbol"] == "XAUUSD"

            # 3. 1 hour later (still < 6h cooldown) -> 0 duplicate alerts!
            t2 = t1 + timedelta(hours=1)
            acc.last_heartbeat_at = t2 - timedelta(seconds=5)
            crypto_bot.last_heartbeat_at = t2 - timedelta(seconds=5)
            await db.commit()

            fired2 = await evaluate_alert_rules(db, settings, cooldowns, now_utc=t2)
            assert fired2 == []

            # 4. 6 hours later (>= 21600s cooldown) -> 1 reminder alert
            t3 = t1 + timedelta(hours=6, seconds=5)
            acc.last_heartbeat_at = t3 - timedelta(seconds=5)
            crypto_bot.last_heartbeat_at = t3 - timedelta(seconds=5)
            await db.commit()

            fired3 = await evaluate_alert_rules(db, settings, cooldowns, now_utc=t3)
            assert len(fired3) == 1
            assert fired3[0]["rule"] == "heartbeat_offline"

            # 5. GoldEA recovers -> 1 compact recovery alert
            t4 = t3 + timedelta(minutes=5)
            acc.last_heartbeat_at = t4 - timedelta(seconds=5)
            gold_bot.last_heartbeat_at = t4 - timedelta(seconds=5)
            crypto_bot.last_heartbeat_at = t4 - timedelta(seconds=5)
            await db.commit()

            fired4 = await evaluate_alert_rules(db, settings, cooldowns, now_utc=t4)
            assert len(fired4) == 1
            assert fired4[0]["rule"] == "heartbeat_recovered"

            # 6. Weekend suppression (Saturday 12:00 UTC): XAUUSD suppressed, BTCUSD still alerts!
            sat = datetime(2026, 12, 12, 12, 0, tzinfo=UTC)
            acc.last_heartbeat_at = sat - timedelta(seconds=5)
            gold_bot.last_heartbeat_at = sat - timedelta(seconds=600)
            crypto_bot.last_heartbeat_at = sat - timedelta(seconds=600)
            await db.commit()

            fired_wknd = await evaluate_alert_rules(db, settings, cooldowns, now_utc=sat)
            assert len(fired_wknd) == 1
            assert fired_wknd[0]["symbol"] == "BTCUSD"

    await engine.dispose()
