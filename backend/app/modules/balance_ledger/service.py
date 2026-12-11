"""Mutation helpers run inside the caller's transaction, under the account lock."""

from __future__ import annotations

import hashlib
import json
from decimal import Decimal

from sqlalchemy import BigInteger, Column, MetaData, func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.symbols import broker_symbol_key
from app.db.models import Deal, TradingAccount
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import classify, money

# Keep the schema used by migration 0008 immutable.
observation_anchors = s.anchors.to_metadata(MetaData())
observation_anchors.append_column(Column("broker_msc", BigInteger))

COMPONENTS = ("profit", "commission", "swap", "fee")


def digest(data: dict) -> str:
    return hashlib.sha256(json.dumps(data, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


async def lock_account(db: AsyncSession, account: TradingAccount):
    # The source row also serializes creation of its first ledger identity.
    await db.execute(select(TradingAccount.id).where(TradingAccount.id == account.id).with_for_update())
    row = (
        (await db.execute(select(s.accounts).where(s.accounts.c.account_id == account.id).with_for_update()))
        .mappings()
        .one_or_none()
    )
    identity = {
        "account_uuid": account.id,
        "profile": account.profile_id,
        "platform": account.platform,
        "server": account.mt5_server,
        "login": account.mt5_login,
    }
    if row:
        if row["identity"] != identity or row["currency"] != account.currency:
            raise ValueError("Ledger account identity or currency epoch requires review")
        return row
    return (
        (
            await db.execute(
                insert(s.accounts)
                .values(
                    account_id=account.id, source_account_id=account.id, identity=identity, currency=account.currency
                )
                .returning(s.accounts)
            )
        )
        .mappings()
        .one()
    )


async def invalidate(db, ledger, time_msc, event_id, status):
    if event_id is not None and status in ("UNVERIFIED", "MISMATCH"):
        # Both forward and backward values depend on the whole proven segment.
        impacted = (
            select(s.runs.c.revision)
            .join(s.coverage)
            .where(
                s.runs.c.ledger_account_id == ledger["id"],
                s.coverage.c.authority != "bridge-observation-v1",
                s.coverage.c.start_msc <= time_msc,
                s.coverage.c.end_msc >= time_msc,
            )
        )
        await db.execute(
            update(s.events)
            .where(
                s.events.c.ledger_account_id == ledger["id"],
                s.events.c.revision.in_(impacted),
                s.events.c.conflict.is_(False),
            )
            .values(balance_before=None, balance_after=None, status="UNVERIFIED")
        )
        start = await db.scalar(
            select(func.min(s.coverage.c.start_msc)).where(
                s.coverage.c.ledger_account_id == ledger["id"],
                s.coverage.c.authority != "bridge-observation-v1",
                s.coverage.c.start_msc <= time_msc,
                s.coverage.c.end_msc >= time_msc,
            )
        )
        if start is not None:
            time_msc = start
    dirty = ledger["dirty_from"]
    revision = ledger["revision"] + 1
    await db.execute(
        update(s.accounts)
        .where(s.accounts.c.id == ledger["id"])
        .values(revision=revision, dirty_from=min(time_msc, dirty) if dirty is not None else time_msc)
    )
    await db.execute(
        insert(s.outbox).values(
            ledger_account_id=ledger["id"], revision=revision, event_id=event_id, affected_from=time_msc, status=status
        )
    )
    return revision


def conflicts(left, right):
    # Legacy BalanceOperation lacks raw MT5 type, entry and execution identifiers.
    for key in ("time_msc", "deal_type", "entry_type", "position_id", "order_ticket", "magic_number", "symbol"):
        a, b = left.get(key), right.get(key)
        if key == "symbol" and isinstance(a, str) and isinstance(b, str):
            a, b = broker_symbol_key(a), broker_symbol_key(b)
        if key == "deal_type" and -1 in (a, b):
            continue
        if a is not None and b is not None and a != b:
            return True
    for key in COMPONENTS:
        a, b = left["components"].get(key), right["components"].get(key)
        if a is not None and b is not None and money(a) != money(b):
            return True
    return False


def legacy_raw(row):
    deal = isinstance(row, Deal)
    return {
        "ticket": str(row.mt5_deal_ticket),
        "time_msc": row.time_msc,
        "deal_type": row.deal_type if deal else -1,
        "entry_type": row.entry_type if deal else None,
        "precision": "LEGACY_FLOAT",
        "symbol": row.symbol if deal else None,
        "order_ticket": str(row.order_ticket) if deal else None,
        "position_id": str(row.position_id) if deal else None,
        "magic_number": str(row.magic_number) if deal and row.magic_number is not None else None,
        "components": {
            k: format(Decimal(str(getattr(row, k))), "f")
            if deal
            else (format(Decimal(str(row.amount)), "f") if k == "profit" else None)
            for k in COMPONENTS
        },
    }


async def repair_symbol_conflict(db, account, row):
    """Under the account lock, require a complete wire witness for every supplied fact."""
    if row["source"] != "MT5" or not row["conflict"]:
        return False
    evidence = (await db.execute(select(s.evidence).where(s.evidence.c.event_id == row["id"]))).mappings().all()
    payloads = [item["payload"] for item in evidence]
    if row["components"] not in payloads or any(
        not isinstance(raw, dict)
        or raw.get("ticket") != row["ticket"]
        or not isinstance(raw.get("components"), dict)
        or digest(raw) != item["digest"]
        for item, raw in zip(evidence, payloads, strict=True)
    ):
        return False
    for item in evidence:
        wire = item["payload"]
        if item["origin"] != "bridge" or wire.get("precision") != "WIRE_DECIMAL" or not wire.get("symbol"):
            continue
        if any(
            wire.get(key) is None
            for key in ("time_msc", "deal_type", "entry_type", "position_id", "order_ticket", "magic_number")
        ):
            continue
        if wire["deal_type"] == -1 or any(wire["components"].get(key) is None for key in COMPONENTS):
            continue
        if not any(
            raw.get("precision") == "LEGACY_FLOAT" and raw.get("symbol") and raw["symbol"] != wire["symbol"]
            for raw in payloads
        ):
            continue
        if any(conflicts(wire, raw) for raw in payloads):
            return False
        amounts = {key: money(wire["components"][key]) for key in COMPONENTS}
        kind, delta = classify(wire["deal_type"], wire["entry_type"], amounts)
        if row["balance_delta"] is not None and delta is not None and row["balance_delta"] != delta:
            return False
        # The worker uses REPEATABLE READ. Concurrent account writes fence this
        # snapshot at lock acquisition and the next cycle retries serialization failures.
        ledger = await lock_account(db, account)
        if row["ledger_account_id"] != ledger["id"]:
            return False
        revision = await invalidate(db, ledger, row["time_msc"], row["id"], "UNVERIFIED")
        await db.execute(
            update(s.events)
            .where(s.events.c.id == row["id"])
            .values(
                components=wire,
                kind=kind if row["kind"] == "UNKNOWN" else row["kind"],
                balance_delta=delta if delta is not None else row["balance_delta"],
                conflict=False,
                balance_before=None,
                balance_after=None,
                status="UNVERIFIED",
                revision=revision,
            )
        )
        return True
    return False


async def record(db, account, raw, *, origin, reference, source="MT5"):
    ledger = await lock_account(db, account)
    ticket = str(raw["ticket"])
    row = (
        (
            await db.execute(
                select(s.events).where(
                    s.events.c.ledger_account_id == ledger["id"],
                    s.events.c.source == source,
                    s.events.c.ticket == ticket,
                )
            )
        )
        .mappings()
        .one_or_none()
    )
    checksum = digest(raw)
    if row and await db.scalar(
        select(s.evidence.c.id).where(
            s.evidence.c.event_id == row["id"],
            s.evidence.c.origin == origin,
            s.evidence.c.reference == reference,
            s.evidence.c.digest == checksum,
        )
    ):
        if row["conflict"]:
            await repair_symbol_conflict(db, account, row)
        return row["id"]
    components = {k: money(v) if v is not None else None for k, v in raw["components"].items()}
    kind, delta = classify(raw["deal_type"], raw["entry_type"], components)
    if source == "MANUAL":
        kind, delta = "MANUAL", None
    if not row:
        event_id = (
            await db.execute(
                insert(s.events)
                .values(
                    ledger_account_id=ledger["id"],
                    source=source,
                    ticket=ticket,
                    time_msc=raw["time_msc"],
                    kind=kind,
                    components=raw,
                    balance_delta=delta,
                    status="UNVERIFIED",
                    revision=ledger["revision"] + 1,
                )
                .returning(s.events.c.id)
            )
        ).scalar_one()
        await invalidate(db, ledger, raw["time_msc"], event_id, "UNVERIFIED")
    else:
        event_id = row["id"]
        if conflicts(raw, row["components"]) and not row["conflict"]:
            await db.execute(
                update(s.events)
                .where(s.events.c.id == event_id)
                .values(
                    conflict=True,
                    balance_before=None,
                    balance_after=None,
                    status="MISMATCH",
                    revision=ledger["revision"] + 1,
                )
            )
            await invalidate(db, ledger, min(raw["time_msc"], row["time_msc"]), event_id, "MISMATCH")
        elif (
            not row["conflict"]
            and delta is not None
            and (
                row["balance_delta"] is None
                or (raw.get("precision") == "WIRE_DECIMAL" and row["components"].get("precision") != "WIRE_DECIMAL")
            )
        ):
            await db.execute(
                update(s.events)
                .where(s.events.c.id == event_id)
                .values(
                    kind=kind,
                    components=raw,
                    balance_delta=delta,
                    status="UNVERIFIED",
                    balance_before=None,
                    balance_after=None,
                    revision=ledger["revision"] + 1,
                )
            )
            await invalidate(db, ledger, raw["time_msc"], event_id, "UNVERIFIED")
    await db.execute(
        insert(s.evidence).values(event_id=event_id, origin=origin, reference=reference, digest=checksum, payload=raw)
    )
    if row and row["conflict"]:
        await repair_symbol_conflict(db, account, row)
    return event_id


def event_payload(body):
    exact = body.ledger_components
    values = {}
    for k in COMPONENTS:
        if exact is None:
            values[k] = format(Decimal(str(getattr(body, k))), "f") if k in body.model_fields_set else None
        else:
            values[k] = getattr(exact, k)
    return {
        "ticket": str(body.mt5_deal_ticket),
        "order_ticket": str(body.order_ticket),
        "position_id": str(body.position_id),
        "magic_number": str(body.magic_number),
        "symbol": body.symbol,
        "deal_type": body.deal_type,
        "entry_type": body.entry_type,
        "time_msc": body.time_msc,
        "components": values,
        "precision": "WIRE_DECIMAL" if exact else "LEGACY_FLOAT",
    }


async def record_anchor(db, account, body):
    if not body.terminal_connected or "terminal_connected" not in body.model_fields_set or body.ledger_snapshot is None:
        return
    await record_observed_anchor(db, account, body.ledger_snapshot)


async def record_observed_anchor(db, account, snapshot):
    broker_msc = getattr(snapshot, "broker_msc", None)
    table = observation_anchors if broker_msc is not None else s.anchors
    ledger = await lock_account(db, account)
    values = {
        k: money(getattr(snapshot, k)) if getattr(snapshot, k) is not None else None
        for k in ("balance", "credit", "equity")
    }
    existing = (
        (
            await db.execute(
                select(table).where(table.c.ledger_account_id == ledger["id"], table.c.reference == snapshot.reference)
            )
        )
        .mappings()
        .one_or_none()
    )
    if existing:
        if (
            existing["time_msc"] != snapshot.time_msc
            or existing.get("broker_msc") != broker_msc
            or any(existing[k] != v for k, v in values.items())
        ):
            raise ValueError("Conflicting broker snapshot reference")
        return
    latest = (
        (
            await db.execute(
                select(table)
                .where(table.c.ledger_account_id == ledger["id"], table.c.boundary.is_(False))
                .order_by(table.c.time_msc.desc())
                .limit(1)
            )
        )
        .mappings()
        .one_or_none()
    )
    if (
        latest
        and snapshot.time_msc >= latest["time_msc"]
        and (
            broker_msc is None
            or (latest.get("broker_msc") is not None and 0 <= broker_msc - latest["broker_msc"] < 300_000)
        )
        and all(latest[k] == values[k] for k in ("balance", "credit"))
    ):
        return
    await db.execute(
        insert(table).values(
            **({"broker_msc": broker_msc} if broker_msc is not None else {}),
            ledger_account_id=ledger["id"],
            time_msc=snapshot.time_msc,
            reference=snapshot.reference,
            boundary=False,
            **values,
        )
    )
    await invalidate(db, ledger, snapshot.time_msc, None, "UNVERIFIED")


async def dispatch_outbox(factory, hub):
    from app.modules.balance_ledger.flags import effective_accounts

    async with factory.begin() as db:
        items = (
            (
                await db.execute(
                    select(s.outbox, s.accounts.c.account_id)
                    .join(s.accounts)
                    .where(s.outbox.c.sent.is_(False), s.accounts.c.account_id.in_(await effective_accounts(db)))
                    .order_by(s.outbox.c.created_at, s.outbox.c.revision)
                    .limit(100)
                    .with_for_update(of=s.outbox, skip_locked=True)
                )
            )
            .mappings()
            .all()
        )
        for row in items:
            if row["account_id"] is not None:
                await hub.publish_durable_notice(
                    "ledger.updated",
                    {
                        "account_id": row["account_id"],
                        "event_id": row["event_id"],
                        "notice_id": row["id"],
                        "revision": str(row["revision"]),
                        "from_msc": row["affected_from"],
                        "status": row["status"],
                    },
                )
            await db.execute(update(s.outbox).where(s.outbox.c.id == row["id"]).values(sent=True))


async def manual_revision(db, account, op, action):
    raw = {
        "ticket": str(op.mt5_deal_ticket),
        "time_msc": op.time_msc,
        "deal_type": -1,
        "entry_type": None,
        "components": {"profit": format(Decimal(str(op.amount)), "f")},
        "precision": "LEGACY_FLOAT",
        "classification": op.op_kind,
        "notes": op.notes,
        "comment": op.comment,
        "action": action,
    }
    event_id = await record(db, account, raw, origin="treasury", reference=op.id, source="MANUAL")
    ledger = await lock_account(db, account)
    rev = await invalidate(db, ledger, op.time_msc, event_id, "UNVERIFIED")
    await db.execute(
        update(s.events)
        .where(s.events.c.id == event_id)
        .values(
            kind="MANUAL_VOID" if action == "void" else "MANUAL",
            components=raw,
            revision=rev,
            balance_delta=None,
            credit_delta=None,
            status="UNVERIFIED",
            conflict=False,
        )
    )
