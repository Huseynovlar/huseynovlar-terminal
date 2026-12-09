import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.db.models import ExnessProfile, TradingAccount
from app.modules.balance_ledger import history_sync as h
from app.modules.balance_ledger import schema_v1 as s


@pytest.mark.asyncio
async def test_atomic_delivery_and_takeover(monkeypatch):
    monkeypatch.setattr(h, "MIN_BROKER_MSC", 1)  # Synthetic relative-time fixture
    monkeypatch.setattr(h, "capture", lambda account_id: account_id == "a")
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        for metadata in (Base.metadata, s.metadata, h.metadata):
            await conn.run_sync(metadata.create_all)
        await conn.execute(text("ALTER TABLE ledger_events ADD COLUMN last_history_pass VARCHAR(32)"))
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory.begin() as db:
        db.add(ExnessProfile(id="p", name="p"))
        db.add(
            TradingAccount(
                id="a",
                name="a",
                profile_id="p",
                mt5_login="1",
                mt5_server="s",
                api_key_hash="h",
                api_key_prefix="p",
                currency="USD",
            )
        )
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        request = h.Handshake(available_from_msc=1, available_until_msc=h.WINDOW + 2)
        hello = await h.handshake(db, account, request)
        with pytest.raises(HTTPException, match="Active history lease"):
            await h.handshake(db, account, request)
        event = dict(
            mt5_deal_ticket=3,
            time_msc=2,
            deal_type=0,
            entry_type=1,
            symbol="X",
            order_ticket=1,
            position_id=1,
            magic_number=0,
            ledger_components=dict(profit="1.01", commission="0", swap="0", fee="0"),
        )
        batch = h.HistoryBatch(
            batch_id="first", lease=hello["lease"], start=1, end=h.WINDOW + 1, complete=False, events=[event]
        )
        with pytest.raises(HTTPException, match="checkpoint changed"):
            await h.ingest(db, account, batch.model_copy(update={"start": 2}))
        with pytest.raises(HTTPException, match="Repeated ticket"):
            await h.ingest(db, account, batch.model_copy(update={"events": batch.events * 2}))
        monkeypatch.setattr(h, "capture", lambda _: False)
        with pytest.raises(HTTPException) as denied:
            await h.state(db, account)
        assert denied.value.status_code == 403
        monkeypatch.setattr(h, "capture", lambda key: key == "a")
        original = db.commit

        async def fail_commit():
            raise RuntimeError("commit failed")

        monkeypatch.setattr(db, "commit", fail_commit)
        with pytest.raises(RuntimeError, match="commit failed"):
            await h.ingest(db, account, batch)
        await db.rollback()
        monkeypatch.setattr(db, "commit", original)
        account = await db.get(TradingAccount, "a")
        assert await db.scalar(select(func.count()).select_from(s.events)) == 0
        ack = await h.ingest(db, account, batch)
        assert ack == await h.ingest(db, account, batch)
        with pytest.raises(HTTPException, match="different content"):
            await h.ingest(db, account, batch.model_copy(update={"complete": True}))
        await db.execute(update(h.sync).values(lease_until=None))
        await db.commit()
        second = await h.handshake(db, account, request)
        close = batch.model_copy(update=dict(batch_id="close", after_msc=2, after_ticket="3", events=[], complete=True))
        with pytest.raises(HTTPException, match="lease lost"):
            await h.ingest(db, account, close)
        close.lease = second["lease"]
        ack = await h.ingest(db, account, close)
        assert ack["window_from_msc"] == h.WINDOW + 1
        last = close.model_copy(
            update=dict(batch_id="last", start=h.WINDOW + 1, end=h.WINDOW + 2, after_msc=None, after_ticket=None)
        )
        assert (await h.ingest(db, account, last))["state"] == "SYNCED"
        repair = await h.handshake(db, account, request.model_copy(update={"lease": second["lease"], "recheck": True}))
        assert repair["lease"] != second["lease"]
        assert repair["state"] == "GAP_REPAIR"
        assert repair["window_from_msc"] == 1
        assert repair["cursor_ticket"] is None
        late = batch.events[0].model_copy(update={"mt5_deal_ticket": 1})
        repaired = batch.model_copy(
            update={"batch_id": "review", "lease": repair["lease"], "events": [late, batch.events[0]], "complete": True}
        )
        assert (await h.ingest(db, account, repaired))["count"] == 2
        assert await db.scalar(select(func.count()).select_from(s.events)) == 2
        # A complete re-enumeration that omits a known ticket leaves an explicit gap.
        reviewed = await h.handshake(
            db, account, request.model_copy(update={"lease": repair["lease"], "recheck": True})
        )
        missing = repaired.model_copy(update={"batch_id": "omission", "lease": reviewed["lease"], "events": [late]})
        await h.ingest(db, account, missing)
        state = (await db.execute(select(h.sync))).mappings().one()
        assert state["missing_ranges"] == [[1, h.WINDOW + 1]]
        reviewed = await h.handshake(
            db, account, request.model_copy(update={"lease": reviewed["lease"], "recheck": True})
        )
        await h.ingest(db, account, repaired.model_copy(update={"batch_id": "restore", "lease": reviewed["lease"]}))
        assert (await db.execute(select(h.sync.c.missing_ranges))).scalar_one() == []
        # Reproduce the deployed checkpoint with receipts and evidence already present.
        monkeypatch.setattr(h, "MIN_BROKER_MSC", 946684800000)
        await db.execute(
            update(h.sync).values(
                state="SYNCED",
                available_from_msc=1970000,
                available_until_msc=1971000,
                window_from_msc=1971000,
                window_until_msc=1971000,
                delivered_ranges=[[1970000, 1971000]],
                lease_until=None,
            )
        )
        await db.commit()
        tables = (s.events, s.evidence, h.receipts)
        counts = [await db.scalar(select(func.count()).select_from(table)) for table in tables]
        assert (await h.state(db, account))["state"] == "DEGRADED"
        with pytest.raises(HTTPException) as invalid:
            await h.handshake(db, account, h.Handshake(available_from_msc=1970000, available_until_msc=1971000))
        assert invalid.value.status_code == 422
        start = 1700000000000
        restored = await h.handshake(
            db, account, h.Handshake(available_from_msc=start, available_until_msc=start + h.WINDOW + 1)
        )
        assert restored["state"] == "GAP_REPAIR" and restored["window_from_msc"] == start
        row = (await db.execute(select(h.sync))).mappings().one()
        assert (row["delivered_ranges"], row["missing_ranges"], row["cursor_ticket"]) == ([], [], None)
        assert [await db.scalar(select(func.count()).select_from(table)) for table in tables] == counts
    await engine.dispose()


def test_coverage_retention_and_restore(monkeypatch):
    monkeypatch.setattr(h, "MIN_BROKER_MSC", 1)
    assert h.uncovered([[1, 20], [20, 50]], [[3, 9], [11, 29], [32, 55]]) == [[1, 3], [9, 11], [29, 32]]
    assert h.confirmed({"delivered_ranges": [[1, 20]], "available_from_msc": 19, "window_from_msc": 30}) == [[1, 20]]
    assert h.confirmed({"delivered_ranges": None, "available_from_msc": 6, "window_from_msc": 6}) == []


@pytest.mark.asyncio
async def test_history_backpressure_keeps_live_requests_independent():
    from app.modules.balance_ledger.ingress_limits import HistoryIngressLimits

    paths = []

    async def application(scope, receive, send):
        paths.append(scope["path"])

    async def send(message):
        if message["type"] == "http.response.start":
            assert message["status"] == 429

    limited = HistoryIngressLimits(application)
    scope = dict(type="http", client=("mt5", 1000), path="/api/v1/ingest/history-sync/state")
    for _ in range(60):
        await limited(scope, None, send)
    assert len(paths) < 60
    for path in ("/api/v1/ingest/snapshot", "/api/v1/ingest/trade-event", "/api/v1/ws/live"):
        await limited(dict(scope, path=path), None, send)
        assert paths[-1] == path


def test_stage_6d_offline_migration_and_evidence_retaining_rollback():
    import io
    import runpy
    from pathlib import Path

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    path = Path(__file__).parents[1] / "alembic" / "versions" / "0010_ledger_observation_clock.py"
    migration = runpy.run_path(str(path))
    sql = io.StringIO()
    context = MigrationContext.configure(dialect_name="postgresql", opts={"as_sql": True, "output_buffer": sql})
    with Operations.context(context):
        migration["upgrade"]()
        with pytest.raises(RuntimeError, match="retained"):
            migration["downgrade"]()
    assert "DROP " not in sql.getvalue()
    assert "FROM ledger_history_receipts" in sql.getvalue()
    assert "ADD COLUMN broker_msc BIGINT" in sql.getvalue()


@pytest.mark.asyncio
async def test_history_body_limit_applies_to_direct_ingest(client):
    response = await client.post(
        "/api/v1/ingest/history-sync/batch",
        content=b" " * (4 * 1024 * 1024 + 1),
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 413
    assert (await client.get("/api/v1/accounts/a/ledger-sync")).status_code == 401


def test_worker_template_transports_epoch_seconds():
    from pathlib import Path

    root = Path(__file__).resolve().parents[2] / "mql5"
    bridge = (root / "ExnessPanelBridge.mq5").read_text()
    worker = (root / "LedgerHistoryWorker.mqh").read_text()
    for name in ("From", "Until"):
        field = f"LedgerWorker{name}Sec"
        assert f"input long   {field} = 0;" in bridge
        assert f'{field}="+IntegerToString((long)LedgerHistory{name})' in worker
        assert f"TimeToString(LedgerHistory{name}" not in worker
    assert "HistorySelect((datetime)LedgerWorkerFromSec,until)" in worker
    assert "LedgerWorkerUntilSec>0 && until==LedgerWorkerUntilSec" in worker
