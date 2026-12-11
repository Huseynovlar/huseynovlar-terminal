"""Opt-in disposable PostgreSQL database. No fallback to the application DATABASE_URL."""

import os
from uuid import uuid4

import pytest
from sqlalchemy import event, inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from app.db.models import NewsSource
from app.db.schema_sync import reconcile_schema


@pytest.fixture
async def pg_engine():
    dsn = os.environ.get("LEDGER_DISPOSABLE_TEST_DSN")
    if not dsn:
        pytest.skip("Isolated PostgreSQL unavailable")
    url = make_url(dsn)
    assert url.drivername == "postgresql+asyncpg" and url.database.startswith("test_ledger_")
    schema = "test_" + uuid4().hex
    engine = create_async_engine(url, connect_args={"server_settings": {"search_path": schema}})
    try:
        async with engine.begin() as conn:
            await conn.execute(text(f"CREATE SCHEMA {schema}"))
        yield engine
    finally:
        async with engine.begin() as conn:
            await conn.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
        await engine.dispose()


@pytest.mark.asyncio
async def test_startup_preserves_rows_and_repeats_without_writes(pg_engine):
    engine = pg_engine
    await reconcile_schema(engine)
    async with engine.begin() as conn:
        await conn.execute(
            NewsSource.__table__.insert().values(
                id="test-dead", name="Kitco Gold News", url="https://example.invalid/feed", is_enabled=True
            )
        )
    statements = []

    def capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement.lstrip().split()[0].upper())

    event.listen(engine.sync_engine, "before_cursor_execute", capture)
    await reconcile_schema(engine)
    assert set(statements).isdisjoint({"CREATE", "ALTER", "DROP", "DELETE", "UPDATE", "INSERT", "DO", "TRUNCATE"})
    async with engine.connect() as conn:
        assert await conn.scalar(select(NewsSource.is_enabled).where(NewsSource.id == "test-dead"))
        assert not await conn.run_sync(lambda c: inspect(c).has_table("ledger_accounts"))


@pytest.mark.asyncio
async def test_migration_and_concurrent_ingress(pg_engine, monkeypatch):
    import asyncio

    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from sqlalchemy import func
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.db.models import ExnessProfile, TradingAccount
    from app.modules.balance_ledger import schema_v1 as s
    from app.modules.balance_ledger.service import event_payload, record
    from app.modules.ingest.router import TradeEventPayload

    await reconcile_schema(pg_engine)

    def upgrade(conn):
        import runpy
        from pathlib import Path

        with Operations.context(MigrationContext.configure(conn)):
            for filename in (
                "0007_history_constraints.py",
                "0008_balance_ledger.py",
                "0009_ledger_history_sync.py",
                "0010_ledger_observation_clock.py",
            ):
                revision = runpy.run_path(str(Path(__file__).parents[1] / "alembic" / "versions" / filename))
                revision["upgrade"]()

    async with pg_engine.begin() as conn:
        await conn.run_sync(upgrade)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    async with factory.begin() as db:
        db.add(ExnessProfile(id="profile", name="fixture"))
        await db.flush()
        db.add(
            TradingAccount(
                id="a",
                profile_id="profile",
                name="a",
                mt5_login="1",
                mt5_server="fixture",
                api_key_prefix="fixture",
                api_key_hash="fixture",
            )
        )

    async def ingest(origin):
        async with factory.begin() as db:
            account = await db.get(TradingAccount, "a")
            payload = event_payload(
                TradeEventPayload(
                    mt5_deal_ticket=9007199254740993,
                    time_msc=100,
                    ledger_components={
                        "profit": "12345678901234567890123456.123456789012",
                        "commission": "0",
                        "swap": "0",
                        "fee": "0",
                    },
                )
            )
            return await record(db, account, payload, origin=origin, reference="same")

    from app.modules.balance_ledger import history_sync as h

    monkeypatch.setattr(h, "MIN_BROKER_MSC", 1)  # Synthetic relative-time fixture
    monkeypatch.setattr(h, "capture", lambda key: key == "a")
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        hello = await h.handshake(db, account, h.Handshake(available_from_msc=1, available_until_msc=10))
    batch = h.HistoryBatch(batch_id="one", lease=hello["lease"], start=1, end=10, complete=True, events=[])

    async def commit_page():
        async with factory() as db:
            return await h.ingest(db, await db.get(TradingAccount, "a"), batch)

    ack, replay = await asyncio.gather(commit_page(), commit_page())
    assert ack == replay
    first, second = await asyncio.gather(ingest("http"), ingest("wss"))
    assert first == second
    async with factory.begin() as db:
        assert str(await db.scalar(select(s.events.c.balance_delta))) == "12345678901234567890123456.123456789012"
        assert await db.scalar(select(func.count()).select_from(s.outbox)) == 1
        await db.delete(await db.get(TradingAccount, "a"))
    async with factory() as db:
        assert await db.scalar(select(s.accounts.c.account_id)) is None
        assert await db.scalar(select(s.accounts.c.source_account_id)) == "a"
        assert await db.scalar(select(func.count()).select_from(s.evidence)) == 2


@pytest.mark.asyncio
async def test_large_history_indexed_keyset_plan(pg_engine, record_property):
    """Measure the real planner and bounded page buffering only on the disposable PostgreSQL fixture."""
    import json
    import time
    import tracemalloc

    from app.modules.balance_ledger import schema_v1 as s

    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(s.metadata.create_all)
        await conn.execute(
            s.accounts.insert().values(
                id="history", source_account_id="history", currency="USD", identity={"account_uuid": "history"}
            )
        )
        await conn.execute(
            text("""INSERT INTO ledger_events
            (id,ledger_account_id,source,ticket,time_msc,kind,components,status,revision,conflict,balance_delta)
            SELECT n::text,'history','MT5',n::text,n,'BALANCE','{}','UNVERIFIED',n,false,0.01
            FROM generate_series(1,100000) n""")
        )
        await conn.execute(text("ANALYZE ledger_events"))
        query = """SELECT id,time_msc,balance_delta FROM ledger_events WHERE ledger_account_id='history'
                   AND (time_msc,id) < (50000,'50000') ORDER BY time_msc DESC,id DESC LIMIT 101"""
        plan = await conn.scalar(text("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query))
        assert "ix_ledger_chronology" in str(plan)
        record_property("postgres_plan", json.dumps(plan))
        tracemalloc.start()
        try:
            start = time.perf_counter()
            for _ in range(20):
                assert len((await conn.execute(text(query))).all()) == 101
            record_property("rows_per_second", 2020 / (time.perf_counter() - start))
            record_property("page_peak_bytes", tracemalloc.get_traced_memory()[1])
        finally:
            tracemalloc.stop()


async def test_monitor_receipt_replay_and_bridge_dedup(pg_engine, monkeypatch):
    import hashlib
    import time
    from types import SimpleNamespace

    import jwt
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from fastapi import HTTPException
    from sqlalchemy import func, insert
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.db.models import BalanceOperation, Deal, ExnessProfile, TradingAccount
    from app.modules.balance_ledger import schema_v1 as ledger
    from app.modules.balance_ledger.service import event_payload, record
    from app.modules.mt5_monitor import ingress
    from app.modules.mt5_monitor import schema_v1 as monitor

    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(ledger.metadata.create_all)
        await conn.run_sync(monitor.metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    cid = uuid4()
    now = int(time.time())
    grant = ingress.Permit(
        sub=uuid4(),
        jti=uuid4(),
        connection_id=cid,
        epoch=1,
        iat=now,
        exp=now + 120,
        scope="investor-replay",
        company="Demo",
        login="123",
        server="fixture",
    )
    async with factory.begin() as db:
        db.add(ExnessProfile(id="profile", name="fixture"))
        await db.flush()
        db.add(
            TradingAccount(
                id="account",
                profile_id="profile",
                mt5_login="123",
                mt5_server="fixture",
                name="fixture",
                api_key_prefix="fixture",
                api_key_hash="fixture",
            )
        )
        await db.execute(
            insert(monitor.connections).values(
                id=str(cid),
                account_id="account",
                login="123",
                server="fixture",
                name="fixture",
                desired="RUNNING",
                actual="PROVISIONING",
                epoch=1,
                credential_version=1,
                credential={"fixture": True},
            )
        )
        await ingress.claim(db, grant)
    batch = ingress.Batch(
        schema_version=1,
        type="deals.batch",
        connection_id=cid,
        epoch=1,
        seq=1,
        event_id="d1",
        window_start=0,
        window_end=1,
        complete=True,
        orders=[dict(ticket=1, time_done_msc=100, details={"symbol": "XAUm"})],
        events=[
            dict(
                mt5_deal_ticket=42,
                time_msc=100,
                deal_type=0,
                entry_type=1,
                order_ticket=1,
                position_id=1,
                magic_number=0,
                symbol="XAUm",
                volume="0.1",
                price="1.25",
                ledger_components=dict(profit="1.25", commission="0", fee="0", swap="0"),
            ),
            dict(
                mt5_deal_ticket=43,
                time_msc=101,
                deal_type=2,
                entry_type=0,
                order_ticket=0,
                position_id=0,
                magic_number=0,
                symbol="",
                comment="deposit",
                ledger_components=dict(profit="50", commission="0", fee="0", swap="0"),
            ),
        ],
    )
    key = Ed25519PrivateKey.generate()
    settings = SimpleNamespace(
        mt5_monitor_profile_id="profile", mt5_monitor_profile_by_server={},
        mt5_monitor_verifier_key=key.public_key(), mt5_monitor_installation="fixture"
    )
    wire = batch.model_dump(mode="json")
    page = {k: wire[k] for k in ("events", "orders", "window_start", "window_end", "complete")}
    manifest = dict(format="history-pages-v1", captured_at_ms=now * 1000, pages=[ingress.digest(page)])
    token = jwt.encode(
        dict(
            grant.model_dump(mode="json"),
            scope="investor-history",
            iss="fixture",
            aud="mt5-monitor-worker",
            challenge="fixture",
            capture_digest=ingress.digest(manifest),
        ),
        key,
        algorithm="EdDSA",
    )
    wire.update(
        manifest=manifest, page_index=0, capture_proof=token, event_id=hashlib.sha256(f"{token}:0".encode()).hexdigest()
    )
    monkeypatch.setattr(ingress, "capture", lambda key: key == "account")
    async with factory.begin() as db:
        await record(
            db, await db.get(TradingAccount, "account"), event_payload(batch.events[0]), origin="bridge", reference="42"
        )
    async with factory() as db:
        with pytest.raises(HTTPException, match="Invalid history capture"):
            await ingress.accept_batch(db, grant, dict(wire, complete=False), settings)
        assert await db.scalar(select(func.count()).select_from(monitor.receipts)) == 0
        ack = await ingress.accept_batch(db, grant, wire, settings)
    async with factory() as db:
        assert await ingress.accept_batch(db, grant, wire, settings) == ack
        assert await db.scalar(select(func.count()).select_from(ledger.events)) == 2
        assert await db.scalar(select(func.count()).select_from(ledger.evidence)) == 3
        assert await db.scalar(select(func.count()).select_from(monitor.receipts)) == 1
        assert await db.scalar(select(monitor.historical_orders.c.details)) == {"symbol": "XAUm"}
        trade = (await db.scalars(select(Deal))).one()
        cash = (await db.scalars(select(BalanceOperation))).one()
        assert (trade.account_id, trade.magic_number, trade.symbol, trade.net_profit_usd) == (
            "account",
            0,
            "XAUm",
            1.25,
        )
        assert (cash.account_id, cash.mt5_deal_ticket, cash.amount_usd) == ("account", 43, 50)
        with pytest.raises(HTTPException, match="Sequence gap"):
            await ingress.accept_batch(db, grant, dict(wire, seq=3), settings)


@pytest.mark.asyncio
async def test_bridge_tick_waits_for_atomic_source_transfer(pg_engine, monkeypatch):
    import asyncio
    import time
    from types import SimpleNamespace

    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.modules.ingest import router as ingest
    from app.modules.mt5_monitor.schema_v1 import connections, metadata

    monkeypatch.setattr(ingest, "get_settings", lambda: SimpleNamespace(mt5_monitor_enabled=True))
    factory = async_sessionmaker(pg_engine)
    async with pg_engine.begin() as db:
        await db.run_sync(metadata.create_all)
        await db.execute(
            connections.insert().values(
                id=str(uuid4()),
                account_id="account",
                login="123",
                server="demo",
                name="demo",
                epoch=2,
                credential_version=1,
                desired="RUNNING",
                actual="LIVE",
                source_override="MT5_MONITORING",
                pending_source="TRADING_BRIDGE",
            )
        )
    bootstrap_account = SimpleNamespace(
        id="account",
        currency="USD",
        currency_divisor=1,
        last_balance=100,
        last_equity=101,
        last_synced_deal_ticket=42,
    )
    async with factory.begin() as db:
        reply = await ingest.ingest_bootstrap(
            ingest.BootstrapPayload(balance=900, equity=901, algo_trading_enabled=True), bootstrap_account, db
        )
        assert reply["last_synced_deal_ticket"] == 42
        assert (bootstrap_account.last_balance, bootstrap_account.last_equity) == (100, 101)
    full = ingest.SnapshotPayload(
        balance=100, equity=99, open_positions=[], terminal_connected=True, sent_at_msc=time.time_ns() // 1_000_000,
    )
    partial = ingest.SnapshotPayload(balance=100, equity=99)
    async with factory.begin() as publisher, factory.begin() as tick:
        assert not await ingest.bridge_can_project(publisher, "account", partial)
        assert await ingest.bridge_can_project(publisher, "account", full)
        waiting = asyncio.create_task(ingest.bridge_can_project(tick, "account"))
        assert not (await asyncio.wait({waiting}, timeout=0.1))[0]
        await publisher.rollback()
        assert not await asyncio.wait_for(waiting, 2)
    async with factory.begin() as publisher:
        assert await ingest.bridge_can_project(publisher, "account", full)
    async with factory.begin() as tick:
        assert await ingest.bridge_can_project(tick, "account")
        assert await tick.scalar(select(connections.c.pending_source)) is None


@pytest.mark.asyncio
async def test_financial_projection_cursor_survives_reconnect_and_rollback(pg_engine):
    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.db.models import ExnessProfile, TradingAccount
    from app.modules.mt5_monitor.router import financial_snapshot
    from app.modules.mt5_monitor.schema_v1 import connections, metadata, store_projection

    factory = async_sessionmaker(pg_engine)
    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as db:
        await db.run_sync(metadata.create_all)
        await db.execute(ExnessProfile.__table__.insert().values(id="profile", name="Demo profile"))
        await db.execute(TradingAccount.__table__.insert().values(
            id="account", profile_id="profile", name="Demo", mt5_login="123", mt5_server="demo",
            api_key_prefix="monitor-only", api_key_hash="fixture",
        ))
        await db.execute(
            connections.insert().values(
                id=str(uuid4()),
                account_id="account",
                login="123",
                server="demo",
                name="demo",
                epoch=1,
                credential_version=1,
                desired="RUNNING",
                actual="LIVE",
            )
        )
    async with factory.begin() as db:
        await store_projection(db, "account", {"account_id": "account", "balance_usd": 12})
    async with factory.begin() as writer, factory.begin() as reader:
        await store_projection(writer, "account", {"account_id": "account", "balance_usd": 14})
        snapshot = await financial_snapshot(db=reader)
        assert snapshot["accounts"] == [
            {"account_id": "account", "balance_usd": 12, "source_epoch": 0, "financial_cursor": 1}
        ]
        await writer.rollback()
    async with factory.begin() as writer:
        delta = {"account_id": "account", "balance_usd": 13}
        await store_projection(writer, "account", delta)
        assert delta["financial_cursor"] == 2
    async with factory.begin() as new_window:
        assert (await financial_snapshot(db=new_window))["accounts"] == [delta]
        account = await new_window.get(TradingAccount, "account")
        account.is_archived = True
        await new_window.flush()
        assert (await financial_snapshot(db=new_window))["accounts"] == []


async def test_automatic_fallback_and_retriable_publication(pg_engine, monkeypatch):
    import time
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.modules.ingest import router as bridge
    from app.modules.mt5_monitor import schema_v1 as monitor

    monkeypatch.setattr(bridge, "get_settings", lambda: SimpleNamespace(mt5_monitor_enabled=True))
    now = int(time.time() * 1000)
    factory = async_sessionmaker(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(monitor.metadata.create_all)
        await conn.execute(
            monitor.connections.insert().values(
                id=str(uuid4()),
                login="42",
                name="demo",
                server="demo",
                desired="RUNNING",
                actual="LIVE",
                epoch=1,
                source_epoch=2,
                credential_version=1,
                account_id="a",
                source_override="MT5_MONITORING",
                captured_at_ms=now,
            )
        )
    full = bridge.SnapshotPayload(balance=9, equity=10, open_positions=[], sent_at_msc=now)
    async with factory.begin() as db:
        assert not await bridge.bridge_can_project(db, "a", full)
        await db.execute(monitor.connections.update().values(captured_at_ms=now - 60000))
        assert not await bridge.bridge_can_project(db, "a", full.model_copy(update={"sent_at_msc": now - 61000}))
        assert not await bridge.bridge_can_project(db, "a", bridge.SnapshotPayload(balance=9, equity=10))
        assert await bridge.bridge_can_project(db, "a", full)
        await monitor.store_projection(db, "a", dict(account_id="a", balance_usd=9, bridge_capture_ms=now))
        assert not await bridge.bridge_can_project(db, "a", full)
    hub = SimpleNamespace(publish_durable_notice=AsyncMock(side_effect=ConnectionError))
    with pytest.raises(ConnectionError):
        await monitor.dispatch_projections(factory, hub)
    async with factory() as db:
        assert await db.scalar(select(monitor.connections.c.published_cursor)) == 0
    hub.publish_durable_notice = AsyncMock()
    await monitor.dispatch_projections(factory, hub)
    await monitor.dispatch_projections(factory, hub)
    hub.publish_durable_notice.assert_awaited_once()
    projected = hub.publish_durable_notice.await_args.args[1]
    assert (projected["source_epoch"], projected["financial_cursor"], projected["balance_usd"]) == (3, 1, 9)


async def test_monitor_lifecycle_concurrent_stop_start_revokes_lease(pg_engine):
    import asyncio
    from types import SimpleNamespace

    from sqlalchemy.ext.asyncio import async_sessionmaker

    from app.db.models import User
    from app.modules.mt5_monitor import router as control
    from app.modules.mt5_monitor.schema_v1 import connections, metadata

    await reconcile_schema(pg_engine)
    async with pg_engine.begin() as conn:
        await conn.run_sync(metadata.create_all)
    factory = async_sessionmaker(pg_engine, expire_on_commit=False)
    owner = SimpleNamespace(id=str(uuid4()))
    cid = uuid4()
    async with factory.begin() as db:
        db.add(User(id=owner.id, username="operator", email="operator@example.invalid", password_hash="fixture"))
        await db.execute(connections.insert().values(
            id=str(cid), name="fixture", login="123", server="fixture", desired="RUNNING", actual="LIVE",
            epoch=1, lease_owner=str(uuid4()), lease_expires=9999999999, stream_session=str(uuid4()),
            live_session=str(uuid4()), credential={"fixture": True}, credential_version=1,
        ))

    async def act(action, key):
        async with factory() as db:
            return await control.operate(cid, action, None, key, owner, db, None)

    key = uuid4()
    first, duplicate, _ = await asyncio.gather(act("stop", key), act("stop", key), act("start", uuid4()))
    assert first == duplicate
    async with factory() as db:
        result = (await db.execute(select(connections))).mappings().one()
        assert (result["desired"], result["epoch"]) in {("RUNNING", 3), ("STOPPED", 2)}
        assert all(result[k] is None for k in ("lease_owner", "lease_expires", "stream_session", "live_session"))
