from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database import Base
from app.db.models import ExnessProfile, TradingAccount
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.reconcile import reconcile_statement
from app.modules.balance_ledger.router import entries, summary
from app.modules.balance_ledger.service import dispatch_outbox, event_payload, record, record_anchor
from app.modules.ingest.router import SnapshotPayload, TradeEventPayload


@pytest.fixture
async def factory(monkeypatch):
    from app.modules.balance_ledger import flags, router

    monkeypatch.setattr(flags, "allowed_accounts", lambda: {"a", "b"})
    monkeypatch.setattr(router, "allowed_accounts", lambda: {"a", "b"})
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await conn.run_sync(s.metadata.create_all)
    sf = async_sessionmaker(engine, expire_on_commit=False)
    async with sf.begin() as db:
        db.add(ExnessProfile(id="profile", name="Fixture"))
        for account_id in ("a", "b"):
            db.add(
                TradingAccount(
                    id=account_id,
                    name=account_id,
                    profile_id="profile",
                    mt5_login="12",
                    mt5_server=account_id,
                    api_key_prefix=account_id,
                    api_key_hash=account_id,
                    currency="USD",
                )
            )
    yield sf
    await engine.dispose()


def raw(ticket, msc, profit):
    return event_payload(
        TradeEventPayload(
            mt5_deal_ticket=int(ticket),
            time_msc=msc,
            ledger_components={"profit": profit, "commission": "0", "swap": "0", "fee": "0"},
        )
    )


@pytest.mark.asyncio
async def test_source_dedup_account_isolation_and_outbox_retry(factory):
    ticket = "9007199254740993123"
    async with factory.begin() as db:
        a, b = [await db.get(TradingAccount, k) for k in ("a", "b")]
        payload = raw(ticket, 1000, "0.01")
        event = await record(db, a, payload, origin="deals", reference="d")
        assert event == await record(db, a, payload, origin="deals", reference="d")
        assert event == await record(db, a, payload, origin="balance_operations", reference="op")
        assert event != await record(db, b, payload, origin="bridge", reference=ticket)
        assert event == await record(db, a, raw(ticket, 1000, "-9"), origin="bridge", reference=ticket)
        assert await db.scalar(select(func.count()).select_from(s.evidence)) == 4
        assert await db.scalar(select(func.count()).select_from(s.events)) == 2
        page = await entries("a", db, limit=2)
        assert page["items"][0]["status"] == "MISMATCH"
        assert page["items"][0]["source_event_id"] == ticket
        assert page["items"][0]["balance_delta"] is None
    hub = AsyncMock()
    hub.publish_durable_notice.side_effect = ConnectionError()
    with pytest.raises(ConnectionError):
        await dispatch_outbox(factory, hub)
    first = hub.publish_durable_notice.call_args.args[1]["notice_id"]
    hub.publish_durable_notice.side_effect = None
    await dispatch_outbox(factory, hub)
    assert first == hub.publish_durable_notice.call_args_list[1].args[1]["notice_id"]
    async with factory() as db:
        assert not await db.scalar(select(func.count()).select_from(s.outbox).where(s.outbox.c.sent.is_(False)))


@pytest.mark.asyncio
async def test_statement_projection_late_posting_and_revision_fence(factory):
    async with factory.begin() as db:
        a = await db.get(TradingAccount, "a")
        for ticket, msc, value in [("1", 1000, "-3.50"), ("2", 2000, "125")]:
            await record(db, a, raw(ticket, msc, value), origin="bridge", reference=ticket)
        statement = {
            "account_uuid": "a",
            "currency": "USD",
            "start_utc_msc": 1000,
            "end_utc_msc": 2000,
            "tickets": ["1", "2"],
            "postings": {"1": {"utc_msc": 1000}, "2": {"utc_msc": 2000}},
            "complete": True,
            "opening": "1000",
            "closing": "1121.50",
            "authority": "fixture",
        }
        assert (await reconcile_statement(db, a, statement))["status"] == "VERIFIED"
        page = await entries("a", db, limit=1, from_msc=2000)
        assert page["items"][0]["balance_before"] == "996.500000000000"
        cursor = (await entries("a", db, limit=1))["next_cursor"]
        await record(db, a, raw("3", 1500, "-1"), origin="bridge", reference="3")
        with pytest.raises(HTTPException) as error:
            await entries("a", db, limit=1, cursor=cursor)
        assert error.value.status_code == 409
        assert (await entries("a", db, limit=1))["items"][0]["balance_after"] is None
        statement["tickets"].append("3")
        statement["postings"]["3"] = {"utc_msc": 1500}
        statement["closing"] = "1120.50"
        assert (await reconcile_statement(db, a, statement))["difference"] == "0E-12"
        assert (await summary("a", db))["projected_balance"] == "1120.500000000000"


@pytest.mark.asyncio
async def test_verified_snapshot_zero_negative_and_disconnected_placeholder(factory):
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        for n, value, connected in [(1, "0", True), (2, "-15", True), (3, "0", False)]:
            body = SnapshotPayload(
                balance=float(value),
                equity=float(value),
                terminal_connected=connected,
                ledger_snapshot={"reference": str(n), "time_msc": n, "balance": value},
            )
            await record_anchor(db, account, body)
        assert await db.scalar(select(func.count()).select_from(s.anchors)) == 2
        assert (await summary("a", db))["broker_balance"] == "-15.000000000000"


@pytest.mark.asyncio
async def test_cross_currency_evidence_and_external_scope(factory):
    from app.modules.balance_ledger.transfers import link_transfer, portfolio_flows

    async with factory.begin() as db:
        a, b = [await db.get(TradingAccount, k) for k in ("a", "b")]
        b.currency = "EUR"
        legs = []
        for account, ticket, amount in ((a, "111", "-108"), (b, "112", "100")):
            data = raw(ticket, 100, amount)
            data["deal_type"] = 2
            await record(db, account, data, origin="statement", reference=ticket)
            legs.append({"account_uuid": account.id, "ticket": ticket, "currency": account.currency, "amount": amount})
        transfer = {"authority": "test-broker", "broker_reference": "pair", "legs": legs[:1]}
        assert (await link_transfer(db, transfer))["status"] == "UNMATCHED"
        assert (await portfolio_flows(db, ["a", "b"]))["incomplete_postings"]
        transfer["legs"] = legs
        assert (await link_transfer(db, transfer))["status"] == "CONFIRMED"
        assert (await portfolio_flows(db, ["a", "b"]))["external_flow_usd"] == "0"
        assert (await portfolio_flows(db, ["a"]))["external_flow_usd"] == "-108.000000000000"
        assert (await portfolio_flows(db, ["b"]))["external_flow_usd"] is None


@pytest.mark.asyncio
async def test_legacy_import_resumes_after_rollback_and_links_both_sources(factory):
    from app.db.models import BalanceOperation, Deal
    from app.modules.balance_ledger.admin import import_batch

    async with factory.begin() as db:
        for i in (1, 2):
            db.add(
                Deal(
                    id=f"d{i}",
                    account_id="a",
                    symbol="",
                    mt5_deal_ticket=i,
                    time_msc=i,
                    deal_type=2,
                    entry_type=0,
                    profit=10.0,
                )
            )
        db.add(BalanceOperation(id="op1", account_id="a", mt5_deal_ticket=1, op_kind="DEPOSIT", amount=10, time_msc=1))
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        await import_batch(db, account, Deal, 1)
        await db.rollback()
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        assert await import_batch(db, account, Deal, 1) == 1
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        assert await import_batch(db, account, Deal, 10) == 1
        assert await import_batch(db, account, Deal, 10) == 0
        assert await import_batch(db, account, BalanceOperation, 10) == 1
        assert await db.scalar(select(func.count()).select_from(s.events)) == 2
        assert await db.scalar(select(func.count()).select_from(s.evidence)) == 3
        assert not await db.scalar(select(func.count()).select_from(s.events).where(s.events.c.conflict))


@pytest.mark.asyncio
async def test_legacy_import_finds_late_row_before_uuid_checkpoint(factory):
    from app.db.models import Deal
    from app.modules.balance_ledger.admin import import_batch

    async with factory.begin() as db:
        db.add(Deal(id="z", account_id="a", symbol="", mt5_deal_ticket=2, time_msc=2, deal_type=2))
    async with factory.begin() as db:
        assert await import_batch(db, await db.get(TradingAccount, "a"), Deal, 10) == 1
    async with factory.begin() as db:
        db.add(Deal(id="a", account_id="a", symbol="", mt5_deal_ticket=1, time_msc=1, deal_type=2))
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        assert await import_batch(db, account, Deal, 10) == 1
        assert await import_batch(db, account, Deal, 10) == 0
        assert await db.scalar(select(func.count()).select_from(s.events)) == 2


@pytest.mark.asyncio
async def test_archived_account_allowed_and_manual_evidence_protected(factory):
    from app.db.models import BalanceOperation
    from app.modules.balance_ledger.service import manual_revision

    async with factory.begin() as db:
        a = await db.get(TradingAccount, "a")
        op = BalanceOperation(
            id="manual",
            mt5_deal_ticket=-18,
            account_id="a",
            op_kind="DEPOSIT",
            time_msc=10,
            is_manual=True,
            amount=9,
            notes="",
            comment="",
        )
        await manual_revision(db, a, op, "create")
        op.amount = 10
        await manual_revision(db, a, op, "edit")
        await manual_revision(db, a, op, "void")
        page = await entries("a", db, limit=2)
        assert page["items"][0]["kind"] == "MANUAL_VOID"
        assert page["items"][0]["balance_delta"] is None
        assert await db.scalar(select(func.count()).select_from(s.evidence)) == 3
        with pytest.raises(HTTPException) as denied:
            await entries("unapproved", db, limit=1)
        assert denied.value.status_code == 404


@pytest.mark.asyncio
async def test_cross_surface_export_mask_and_filtered_boundaries(factory, monkeypatch):
    from types import SimpleNamespace

    from app.modules.balance_ledger import exports, router
    from app.modules.balance_ledger.exports import safe_text

    monkeypatch.setattr(exports, "visible", lambda: True)
    monkeypatch.setattr(router, "visible", lambda: True)
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        await record(db, account, raw("9007199254740993", 20, "-4.50"), origin="bridge", reference="9007199254740993")
        obj = SimpleNamespace(id="d", account_id="a", mt5_deal_ticket=9007199254740993)
        exported = (await exports.export_rows(db, [obj]))["d"]
        page = await entries("a", db, limit=1, kind="TRADE_EXECUTION", from_msc=20, to_msc=21)
        item = page["items"][0]
        assert exported == [item[field] for field in exports.FIELDS]
        assert item["balance_before"] is None and item["balance_delta"] == "-4.500000000000"
        assert safe_text(" =A1") == "' =A1"
