"""Version-one Bridge history delivery. The account row serializes all writers."""

from datetime import UTC, datetime, timedelta
from secrets import token_hex
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import JSON, BigInteger, Column, DateTime, MetaData, String, Table, insert, select, update

from app.modules.balance_ledger import schema_v1 as ledger_schema
from app.modules.balance_ledger.domain import money
from app.modules.balance_ledger.flags import capture, capture_registered
from app.modules.balance_ledger.service import digest, lock_account, record

WINDOW = 31 * 86400 * 1000
metadata = MetaData()
history_events = ledger_schema.events.to_metadata(MetaData())
history_events.append_column(Column("last_history_pass", String(32)))
sync = Table(
    "ledger_history_sync",
    metadata,
    Column("ledger_account_id", String(36), primary_key=True),
    Column("state", String(24)),
    Column("lease_owner", String(80)),
    Column("lease_until", DateTime(timezone=True)),
    *(
        Column(key, BigInteger)
        for key in ("available_from_msc", "available_until_msc", "window_from_msc", "window_until_msc", "cursor_msc")
    ),
    Column("cursor_ticket", String(64)),
    Column("accepted_items", BigInteger, default=0),
    Column("last_synced_at", DateTime(timezone=True)),
    Column("diagnostic", JSON),
    Column("history_pass", String(32)),
    Column("delivered_ranges", JSON),
    Column("missing_ranges", JSON),
    Column("last_ack_at", DateTime(timezone=True)),
)
receipts = Table(
    "ledger_history_receipts",
    metadata,
    Column("ledger_account_id", String(36), primary_key=True),
    Column("batch_id", String(64), primary_key=True),
    Column("digest", String(64)),
    Column("ack", JSON),
    Column("committed_at", DateTime(timezone=True)),
)


class Components(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    profit: str | None
    commission: str | None
    swap: str | None
    fee: str | None

    @field_validator("*")
    @classmethod
    def validate_decimal(cls, value):
        if value is not None:
            money(value)
        return value


class HistoryEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mt5_deal_ticket: int = Field(gt=0, lt=2**64)
    time_msc: int = Field(ge=0)
    deal_type: int
    entry_type: int
    order_ticket: int
    position_id: int
    magic_number: int
    symbol: str = Field(max_length=64)
    ledger_components: Components


class HistoryBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    batch_id: str = Field(min_length=1, max_length=64)
    lease: str = Field(min_length=1, max_length=80)
    start: int
    end: int
    after_msc: int | None = None
    after_ticket: str | None = Field(default=None, pattern=r"^[1-9][0-9]{0,19}$")
    complete: bool
    events: list[HistoryEvent] = Field(max_length=5000)


class Handshake(BaseModel):
    model_config = ConfigDict(extra="forbid")
    available_from_msc: int = Field(ge=0, le=2**63 - 1)
    available_until_msc: int = Field(gt=0, le=2**63 - 1)
    lease: str | None = Field(default=None, max_length=80)
    recheck: bool = False
    force_range: bool = False


async def authorize(db, account):
    if not capture(account.id) and not await capture_registered(db, account.id):
        raise HTTPException(403, "History capture disabled for account")


MIN_BROKER_MSC = 946684800000


def plausible(start, end):
    # Broker wall time can lead UTC by a timezone offset.
    return (
        start is not None
        and end is not None
        and MIN_BROKER_MSC <= start < end <= (int(datetime.now(UTC).timestamp()) + 86400) * 1000
    )


def public(row):
    fields = (
        "state",
        "lease_until",
        "available_from_msc",
        "available_until_msc",
        "window_from_msc",
        "window_until_msc",
        "cursor_msc",
        "cursor_ticket",
        "last_ack_at",
    )
    result = {field: row[field] for field in fields}
    if not plausible(row["available_from_msc"], row["available_until_msc"]):
        result["state"] = "DEGRADED"
    return result


async def state(db, account):
    await authorize(db, account)
    query = select(sync).join(ledger_schema.accounts, ledger_schema.accounts.c.id == sync.c.ledger_account_id)
    row = (await db.execute(query.where(ledger_schema.accounts.c.account_id == account.id))).mappings().first()
    return public(row) if row else {"state": "INITIALIZING"}


def live(row, now):
    return row and row["lease_until"] and row["lease_until"].replace(tzinfo=UTC) > now


def merge_ranges(ranges):
    merged = []
    for start, end in sorted(ranges):
        if end <= start:
            continue
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(end, merged[-1][1])
        else:
            merged.append([start, end])
    return merged


def uncovered(ranges, delivered):
    missing = []
    for start, end in merge_ranges(ranges):
        for left, right in delivered:
            if right <= start:
                continue
            if left >= end:
                break
            if left > start:
                missing.append([start, left])
            start = max(start, right)
        if start < end:
            missing.append([start, end])
    return missing


def confirmed(row):
    # 0009 rows have an implicit contiguous prefix of the current pass.
    if row["delivered_ranges"] is not None:
        return [pair for pair in row["delivered_ranges"] if plausible(*pair)]
    bounds = [row["available_from_msc"], row["window_from_msc"]]
    return [bounds] if plausible(*bounds) else []


async def handshake(db, account, body):
    await authorize(db, account)
    start, end = body.available_from_msc, body.available_until_msc
    if not plausible(start, end):
        raise HTTPException(422, "Expected half-open broker history range")
    owner = (await lock_account(db, account))["id"]
    key = sync.c.ledger_account_id == owner
    row = (await db.execute(select(sync).where(key))).mappings().first()
    now = datetime.now(UTC)
    if live(row, now) and row["lease_owner"] != body.lease:
        raise HTTPException(409, "Active history lease")
    token = row["lease_owner"] if live(row, now) else token_hex(32)
    values = dict(diagnostic=None, lease_owner=token, lease_until=now + timedelta(minutes=2))
    repair = row and not plausible(row["available_from_msc"], row["available_until_msc"])
    if repair:
        values.update(
            delivered_ranges=confirmed(row),
            missing_ranges=[pair for pair in (row["missing_ranges"] or []) if plausible(*pair)],
            last_ack_at=None,
            last_synced_at=None,
        )
    elif row:
        values["delivered_ranges"] = confirmed(row)
        if start > row["window_from_msc"] and not body.force_range:
            values["missing_ranges"] = uncovered(
                [*(row["missing_ranges"] or []), [row["window_from_msc"], min(start, row["available_until_msc"])]],
                values["delivered_ranges"],
            )
    if row and not repair and not body.force_range and end < row["available_until_msc"]:
        await db.execute(update(sync).where(key).values(diagnostic={"phase": "DEGRADED", "reason": "RANGE_REGRESSION"}))
        await db.commit()
        raise HTTPException(409, "Broker range no longer covers checkpoint")
    if (
        not row
        or repair
        or start < row["available_from_msc"]
        or start > row["window_from_msc"]
        or body.recheck
        or (body.force_range and (start != row["available_from_msc"] or end < row["available_until_msc"]))
    ):
        # An identical review page must not replay a receipt from an earlier pass.
        token = token_hex(32)
        values.update(
            lease_owner=token,
            history_pass=token_hex(16),
            state="GAP_REPAIR" if row else "BACKFILL",
            available_from_msc=start,
            available_until_msc=end,
            window_from_msc=start,
            window_until_msc=min(start + WINDOW, end),
            cursor_ticket=None,
            cursor_msc=None,
        )
    else:
        if row["history_pass"] is None and row["cursor_ticket"] is None:
            values["history_pass"] = token_hex(16)
        values["available_from_msc"] = start
        values["available_until_msc"] = end
        if row["state"] == "SYNCED" and end > row["window_from_msc"]:
            values.update(state="INCREMENTAL_SYNC", window_until_msc=min(end, row["window_from_msc"] + WINDOW))
    stmt = update(sync).where(key) if row else insert(sync).values(ledger_account_id=owner)
    result = (await db.execute(stmt.values(**values).returning(sync))).mappings().one()
    await db.commit()
    return {"version": 1, "lease": token, **public(result)}


class Diagnostic(BaseModel):
    lease: str = Field(min_length=1, max_length=80)
    phase: Literal["RETRYING", "DEGRADED", "ERROR"]
    reason: Literal["DELIVERY_RETRY", "BROKER_READ_FAILED", "INVALID_BATCH", "SERVER_BACKPRESSURE"]


async def report(db, account, body):
    await authorize(db, account)
    owner = (await lock_account(db, account))["id"]
    result = await db.execute(
        update(sync)
        .where(
            sync.c.ledger_account_id == owner,
            sync.c.lease_owner == body.lease,
            sync.c.lease_until > datetime.now(UTC),
        )
        .values(diagnostic=body.model_dump(exclude={"lease"}))
    )
    if not result.rowcount:
        raise HTTPException(409, "History lease lost")
    await db.commit()
    return {"accepted": True}


async def ingest(db, account, batch):
    from app.modules.balance_ledger.service import event_payload

    await authorize(db, account)
    owner = (await lock_account(db, account))["id"]
    key = sync.c.ledger_account_id == owner
    row = (await db.execute(select(sync).where(key))).mappings().first()
    now = datetime.now(UTC)
    if not plausible(batch.start, batch.end) or (
        row and not plausible(row["available_from_msc"], row["available_until_msc"])
    ):
        raise HTTPException(409, "Rediscover broker history range")
    checksum = digest(batch.model_dump(exclude={"lease", "batch_id"}))
    receipt = (
        (
            await db.execute(
                select(receipts).where(receipts.c.ledger_account_id == owner, receipts.c.batch_id == batch.batch_id)
            )
        )
        .mappings()
        .first()
    )
    if receipt:
        if receipt["digest"] != checksum:
            raise HTTPException(409, "Batch ID reused with different content")
        return receipt["ack"]
    if not live(row, now) or row["lease_owner"] != batch.lease:
        raise HTTPException(409, "History lease lost")
    if row["state"] == "SYNCED" or (batch.start, batch.end, batch.after_msc, batch.after_ticket) != (
        row["window_from_msc"],
        row["window_until_msc"],
        row["cursor_msc"],
        row["cursor_ticket"],
    ):
        raise HTTPException(409, "History checkpoint changed")
    previous = (batch.after_msc, int(batch.after_ticket)) if batch.after_ticket else (-1, 0)
    if not batch.events and not batch.complete:
        raise HTTPException(422, "Empty batch must close its interval")
    seen = set()
    for event in batch.events:
        if event.mt5_deal_ticket in seen:
            raise HTTPException(422, "Repeated ticket within batch")
        seen.add(event.mt5_deal_ticket)
        cursor = (event.time_msc, event.mt5_deal_ticket)
        if (
            not batch.start <= event.time_msc < batch.end
            or cursor <= previous
            or event.mt5_deal_ticket <= 0
            or event.ledger_components is None
            or not {"entry_type", "deal_type"} <= event.model_fields_set
        ):
            raise HTTPException(422, "Invalid historical event or cursor")
        previous = cursor
    for event in batch.events:
        await record(db, account, event_payload(event), origin="bridge", reference=str(event.mt5_deal_ticket))
    values = dict(diagnostic=None, last_ack_at=now, lease_until=now + timedelta(minutes=2))
    values["accepted_items"] = row["accepted_items"] + len(batch.events)
    events = history_events.c
    if row["history_pass"] and seen:
        await db.execute(
            update(history_events)
            .where(events.ledger_account_id == owner, events.source == "MT5", events.ticket.in_([str(t) for t in seen]))
            .values(last_history_pass=row["history_pass"])
        )
    if batch.complete:
        omitted = row["history_pass"] and await db.scalar(
            select(events.id)
            .where(
                events.ledger_account_id == owner,
                events.source == "MT5",
                events.time_msc >= batch.start,
                events.time_msc < batch.end,
                events.last_history_pass.is_distinct_from(row["history_pass"]),
            )
            .limit(1)
        )
        window = [[batch.start, batch.end]]
        if omitted:
            values["delivered_ranges"] = uncovered(confirmed(row), window)
            values["missing_ranges"] = merge_ranges([*(row["missing_ranges"] or []), *window])
        else:
            values["delivered_ranges"] = merge_ranges([*confirmed(row), *window])
            values["missing_ranges"] = uncovered(row["missing_ranges"] or [], values["delivered_ranges"])
        if not row["history_pass"]:
            values["history_pass"] = token_hex(16)
        end = min(batch.end + WINDOW, row["available_until_msc"])
        if end == batch.end:
            values["last_synced_at"] = now
        values.update(
            window_from_msc=batch.end,
            window_until_msc=end,
            cursor_msc=None,
            cursor_ticket=None,
            state="SYNCED" if end == batch.end else row["state"],
        )
    else:
        values.update(cursor_msc=previous[0], cursor_ticket=str(previous[1]))
    changed = (await db.execute(update(sync).where(key).values(**values).returning(sync))).mappings().one()
    ack = dict(batch_id=batch.batch_id, digest=checksum, count=len(batch.events), **public(changed))
    for field in ("last_ack_at", "lease_until"):
        ack[field] = ack[field].isoformat()
    await db.execute(
        insert(receipts).values(
            ledger_account_id=owner, batch_id=batch.batch_id, digest=checksum, ack=ack, committed_at=now
        )
    )
    await db.commit()
    return ack
