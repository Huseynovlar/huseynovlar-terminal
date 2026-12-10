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
    monkeypatch.setattr(router, "effective_accounts", AsyncMock(return_value={"a", "b"}))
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

    from app.db.models import Deal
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
        monkeypatch.setattr(exports, "effective_accounts", AsyncMock(return_value={"a"}))
        recovered = [row async for row in exports.recovered_statement_rows(db, {"a": account})]
        assert len(recovered) == 1 and recovered[0][3] == str(obj.mt5_deal_ticket)
        assert recovered[0][-len(exports.FIELDS):] == exported
        db.add(Deal(id="legacy", account_id="a", symbol="", mt5_deal_ticket=obj.mt5_deal_ticket, time_msc=20))
        await db.flush()
        assert not [row async for row in exports.recovered_statement_rows(db, {"a": account})]
        assert exported == [item[field] for field in exports.FIELDS]
        assert item["balance_before"] is None and item["balance_delta"] == "-4.500000000000"
        assert safe_text(" =A1") == "' =A1"


@pytest.mark.asyncio
async def test_periodic_reconciliation_and_operator_status(factory, monkeypatch):
    from sqlalchemy import text

    from app.modules.balance_ledger import automatic, flags
    from app.modules.balance_ledger import history_sync as h

    monkeypatch.setattr(h, "MIN_BROKER_MSC", 1)  # Synthetic relative-time fixture
    monkeypatch.setattr(h, "capture", lambda key: key == "a")
    monkeypatch.setattr(flags, "capture", lambda key: key == "a")
    monkeypatch.setattr(flags, "visible", lambda key=None: False)
    monkeypatch.setattr(automatic, "effective_accounts", AsyncMock(return_value={"a", "b"}))
    async with factory.kw["bind"].begin() as conn:
        await conn.run_sync(h.metadata.create_all)
        await conn.execute(text("ALTER TABLE ledger_events ADD COLUMN last_history_pass VARCHAR(32)"))
        await conn.execute(text("ALTER TABLE ledger_anchors ADD COLUMN broker_msc BIGINT"))
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        account.currency = "USC"
        lease = await h.handshake(db, account, h.Handshake(available_from_msc=1, available_until_msc=9000))
        for msc, value in [(1000, "100"), (8000, "104.55")]:
            await record_anchor(
                db,
                account,
                SnapshotPayload(
                    balance=100,
                    equity=100,
                    terminal_connected=True,
                    ledger_snapshot={
                        "reference": str(msc),
                        "time_msc": msc + 3600000,
                        "broker_msc": msc,
                        "balance": value,
                        "credit": "0",
                        "equity": "101",
                    },
                ),
            )
        event = dict(
            mt5_deal_ticket=7,
            order_ticket=1,
            position_id=1,
            magic_number=0,
            symbol="X",
            time_msc=4300,
            deal_type=0,
            entry_type=1,
            ledger_components=dict(profit="4.55", commission="0", swap="0", fee="0"),
        )
        await h.ingest(
            db,
            account,
            h.HistoryBatch(batch_id="page", lease=lease["lease"], start=1, end=9000, events=[event], complete=True),
        )
    await automatic.reconcile_accounts(factory)
    await automatic.reconcile_accounts(factory)
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        state = await automatic.account_status(db, account)
        assert state["state"] == "SYNCED"
        assert state["confirmed"] == [[1, 9000]]
        assert state["financial_status"] == "UNVERIFIED"
        assert state["reason"] == "OBSERVATIONS_MATCH"
        assert state["difference"] is None
        assert await db.scalar(select(func.count()).select_from(s.runs)) == 1
        assert (await automatic.account_status(db, await db.get(TradingAccount, "b"))) == {"state": "DISABLED"}
        await record(db, account, raw("8", 5000, "-1.25"), origin="bridge", reference="8")
        await db.commit()
    await automatic.reconcile_accounts(factory)
    monkeypatch.setattr(flags, "visible", lambda key=None: True)
    async with factory() as db:
        state = await automatic.account_status(db, await db.get(TradingAccount, "a"))
        assert state["reason"] == "BALANCE_DIFFERENCE"
        assert state["financial_status"] == "MISMATCH"
        assert state["difference"] == "1.250000000000"
        assert state["difference_usd"] == "0.012500000000"

        # Later, matching observations cannot hide an unresolved earlier discrepancy.
        account = await db.get(TradingAccount, "a")
        for msc in (310000, 620000):
            await record_anchor(
                db,
                account,
                SnapshotPayload(
                    balance=104.55,
                    equity=103,
                    terminal_connected=True,
                    ledger_snapshot={
                        "reference": str(msc),
                        "time_msc": msc + 3600000,
                        "broker_msc": msc,
                        "balance": "104.55",
                        "credit": "0",
                        "equity": "103",
                    },
                ),
            )
        next_lease = await h.handshake(
            db, account, h.Handshake(available_from_msc=1, available_until_msc=621000, lease=lease["lease"])
        )
        await h.ingest(
            db,
            account,
            h.HistoryBatch(
                batch_id="extension", lease=next_lease["lease"], start=9000, end=621000, events=[], complete=True
            ),
        )
    await automatic.reconcile_accounts(factory)
    async with factory() as db:
        result = await automatic.account_status(db, await db.get(TradingAccount, "a"))
        assert result["financial_status"] == "MISMATCH" and result["financial_interval"] == [1000, 8999]


@pytest.mark.asyncio
async def test_periodic_statement_rechecks_late_evidence(factory):
    from app.modules.balance_ledger.automatic import refresh_statement
    from app.modules.balance_ledger.service import lock_account

    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        manifest = dict(
            account_uuid="a",
            currency="USD",
            authority="broker",
            start_utc_msc=1,
            end_utc_msc=30,
            opening="1",
            closing="2",
            complete=True,
            tickets=["7"],
            postings={"7": {"utc_msc": 20}},
        )
        await reconcile_statement(db, account, manifest)
        await record(db, account, raw("7", 20, "1"), origin="bridge", reference="7")
        await refresh_statement(db, account, await lock_account(db, account))
        await refresh_statement(db, account, await lock_account(db, account))
        assert (await summary("a", db))["status"] == "VERIFIED"
        assert await db.scalar(select(func.count()).select_from(s.runs)) == 2


@pytest.mark.asyncio
async def test_dense_window_restart_and_account_isolation(factory, monkeypatch):
    from sqlalchemy import text

    from app.modules.balance_ledger import history_sync as h

    monkeypatch.setattr(h, "MIN_BROKER_MSC", 1)  # Synthetic relative-time fixture
    monkeypatch.setattr(h, "capture", lambda key: key in {"a", "b"})
    async with factory.kw["bind"].begin() as conn:
        await conn.run_sync(h.metadata.create_all)
        await conn.execute(text("ALTER TABLE ledger_events ADD COLUMN last_history_pass VARCHAR(32)"))
    request = h.Handshake(available_from_msc=1, available_until_msc=10)
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        lease = (await h.handshake(db, account, request))["lease"]
        other = await db.get(TradingAccount, "b")
        await h.handshake(db, other, request)
        template = dict(
            time_msc=5,
            deal_type=0,
            entry_type=1,
            order_ticket=1,
            position_id=1,
            magic_number=0,
            symbol="X",
            ledger_components=dict(profit="1", fee="0", commission="0", swap="0"),
        )
        batch = h.HistoryBatch(
            batch_id="page",
            lease=lease,
            start=1,
            end=10,
            complete=False,
            events=[dict(template, mt5_deal_ticket=i) for i in range(1, 5001)],
        )
        with pytest.raises(HTTPException, match="lease lost"):
            await h.ingest(db, other, batch)
        ack = await h.ingest(db, account, batch)
    async with factory() as db:
        account = await db.get(TradingAccount, "a")
        assert await h.ingest(db, account, batch) == ack
        last = h.HistoryBatch(
            batch_id="last",
            lease=lease,
            start=1,
            end=10,
            after_msc=5,
            after_ticket="5000",
            complete=True,
            events=[dict(template, mt5_deal_ticket=5001)],
        )
        assert (await h.ingest(db, account, last))["state"] == "SYNCED"
        assert await db.scalar(select(func.count()).select_from(s.events)) == 5001
        assert await db.scalar(select(func.count()).select_from(s.evidence)) == 5001
        assert (await h.state(db, await db.get(TradingAccount, "b")))["window_from_msc"] == 1


@pytest.mark.parametrize(
    "key,value",
    [
        ("symbol", "XAUUSD"),
        ("symbol", "XAUUSDm"),
        ("symbol", "GOLD"),
        ("symbol", "XAGUSDc"),
        ("position_id", "123"),
        ("order_ticket", "123"),
        ("magic_number", "123"),
        ("time_msc", 123),
        ("deal_type", 4),
        ("entry_type", 3),
    ],
)
def test_evidence_symbol_identity(key, value):
    from app.modules.balance_ledger.service import conflicts

    wire = dict(raw("1", 1000, "1.230000000000"), symbol="XAUUSDc")
    legacy = dict(wire, symbol="XAUUSDC", components=dict(wire["components"], profit="1.23"))
    assert not conflicts(wire, legacy)
    assert conflicts(wire, dict(legacy, **{key: value}))


@pytest.mark.asyncio
async def test_repair_legacy_case_conflicts(factory, monkeypatch):
    from sqlalchemy import update

    from app.modules.balance_ledger import automatic
    from app.modules.balance_ledger import history_sync as h

    monkeypatch.setattr(automatic, "effective_accounts", AsyncMock(return_value={"a"}))
    async with factory.kw["bind"].begin() as conn:
        await conn.run_sync(h.metadata.create_all)
    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        for ticket in ("1984723349", "1985044431", "1994906504", "4", "5"):
            legacy = dict(raw(ticket, 1000, "1.25"), symbol="XAUUSDC", precision="LEGACY_FLOAT")
            wire = dict(raw(ticket, 1000, "1.250000000000"), symbol="XAUUSDc")
            event_id = await record(db, account, legacy, origin="deals", reference=ticket)
            if ticket != "5":
                await record(db, account, wire, origin="bridge", reference=ticket)
            if ticket == "4":
                disagree = dict(wire, components=dict(wire["components"], commission="-1"))
                await record(db, account, disagree, origin="bridge", reference=ticket)
            # Reproduce pre-fix canonical state, retaining every original payload.
            await db.execute(
                update(s.events)
                .where(s.events.c.id == event_id)
                .values(components=legacy, status="MISMATCH", conflict=True)
            )
        before = await db.scalar(select(s.accounts.c.revision))
        evidence = (await db.execute(select(s.evidence).order_by(s.evidence.c.id))).all()
    for _ in range(5):
        await automatic.reconcile_accounts(factory)
    async with factory.begin() as db:
        events = (await db.execute(select(s.events))).mappings().all()
        assert len(events) == 5
        assert {r["ticket"] for r in events if r["conflict"]} == {"4", "5"}
        repaired = [r for r in events if not r["conflict"]]
        assert all(
            r["status"] == "UNVERIFIED"
            and r["balance_before"] is None
            and r["balance_after"] is None
            and r["components"]["symbol"] == "XAUUSDc"
            for r in repaired
        )
        assert await db.scalar(select(s.accounts.c.revision)) == before + 3
        notices = (await db.execute(select(s.outbox).where(s.outbox.c.revision > before))).mappings().all()
        assert {n["event_id"] for n in notices} == {r["id"] for r in repaired}
        assert all(n["status"] == "UNVERIFIED" and not n["sent"] for n in notices)
        assert (await db.execute(select(s.evidence).order_by(s.evidence.c.id))).all() == evidence


@pytest.mark.asyncio
async def test_backend_replay_invalidates_segment_then_reconciles(factory):
    from sqlalchemy import update

    from app.modules.balance_ledger.automatic import refresh_statement
    from app.modules.balance_ledger.service import lock_account

    async with factory.begin() as db:
        account = await db.get(TradingAccount, "a")
        wire = dict(raw("1", 1000, "1.000000000000"), symbol="XAUUSDc")
        legacy = dict(raw("1", 1000, "1.0"), symbol="XAUUSDC", precision="LEGACY_FLOAT")
        first = await record(db, account, legacy, origin="deals", reference="d")
        await record(db, account, wire, origin="bridge", reference="1")
        await record(db, account, raw("2", 2000, "2"), origin="bridge", reference="2")
        assert not await db.scalar(select(s.events.c.conflict).where(s.events.c.id == first))
        statement = dict(account_uuid="a", currency="USD", start_utc_msc=1000, end_utc_msc=2000,
                         tickets=["1", "2"], postings={"1": {"utc_msc": 1000}, "2": {"utc_msc": 2000}},
                         complete=True, opening="10", closing="13", authority="fixture")
        assert (await reconcile_statement(db, account, statement))["status"] == "VERIFIED"
        await db.execute(update(s.events).where(s.events.c.id == first).values(conflict=True, status="MISMATCH"))
        await record(db, account, wire, origin="bridge", reference="1")
        rows = (await db.execute(select(s.events))).mappings().all()
        assert all(r["status"] == "UNVERIFIED" and r["balance_after"] is None for r in rows)
        assert await refresh_statement(db, account, await lock_account(db, account))
        assert (await summary("a", db))["status"] == "VERIFIED"


async def test_treasury_missing_historical_fx_preserves_native(monkeypatch):
    from unittest.mock import AsyncMock

    from app.modules.analytics import router as analytics

    monkeypatch.setattr(analytics, "enrich", AsyncMock())
    quote = {"source": "fixture", "booked_for_msc": 2, "as_of_msc": 1, "valid_until_msc": 3,
             "base": "EUR", "quote": "USD", "rate": "1.086"}
    rows = [
        {"currency": "EUR", "time_msc": 2, "amount": 125, "amount_usd": 125},
        {"currency": "EUR", "time_msc": 2, "amount": 125, "amount_usd": 125, "ledger": {"historical_fx": quote}},
        {"currency": "USC", "amount": 125, "amount_usd": 1.25},
    ]
    await analytics.treasury_values(None, rows)
    assert [row["amount_usd"] for row in rows] == [None, 135.75, 1.25]
    assert [row["amount"] for row in rows] == [125, 125, 125]
