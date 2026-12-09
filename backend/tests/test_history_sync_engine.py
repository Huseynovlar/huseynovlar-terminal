import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.db.models import ExnessProfile, TradingAccount
from app.modules.balance_ledger import history_sync as h
from app.modules.balance_ledger import schema_v1 as s


@pytest.mark.asyncio
async def test_atomic_delivery_and_takeover(monkeypatch):
    monkeypatch.setattr(h, "capture", lambda account_id: account_id == "a")
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        for metadata in (Base.metadata, s.metadata, h.metadata):
            await conn.run_sync(metadata.create_all)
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
            await h.ingest(db, account, batch.model_copy(update={"start": 0}))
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
        assert repair["state"] == "GAP_REPAIR"
        assert repair["window_from_msc"] == 1
        assert repair["cursor_ticket"] is None
        late = batch.events[0].model_copy(update={"mt5_deal_ticket": 1})
        repaired = batch.model_copy(
            update={"batch_id": "review", "lease": repair["lease"], "events": [late, batch.events[0]], "complete": True}
        )
        assert (await h.ingest(db, account, repaired))["count"] == 2
        assert await db.scalar(select(func.count()).select_from(s.events)) == 2
    await engine.dispose()
