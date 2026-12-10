from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import get_current_user
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import historical_usd
from app.modules.balance_ledger.flags import effective_accounts, visible
from app.modules.balance_ledger.service import digest


def enabled():
    if not visible():
        raise HTTPException(404)


router = APIRouter(tags=["balance-ledger"], dependencies=[Depends(get_current_user), Depends(enabled)])
parent = "/accounts/{account_id}/balance-ledger"


async def state(db, account_id):
    if account_id not in await effective_accounts(db):
        raise HTTPException(404)
    obj = (
        (
            await db.execute(
                select(s.accounts).where(s.accounts.c.source_account_id == account_id).with_for_update(read=True)
            )
        )
        .mappings()
        .one_or_none()
    )
    if not obj:
        raise HTTPException(404, "Ledger unavailable for account")
    return obj


def exact(value):
    return format(value, "f") if value is not None else None


def serialize(row, ledger):
    delta = None if row["conflict"] else row["balance_delta"]
    return {
        "event_id": row["id"],
        "account_id": ledger.get("source_account_id") or ledger["account_id"],
        "currency": ledger["currency"],
        "source_event_id": row["ticket"],
        "source": row["source"],
        "kind": row["kind"],
        "revision": str(ledger["revision"]),
        "time_msc": row["time_msc"],
        "status": "MISMATCH" if row["conflict"] else row["status"],
        "segment": row["segment"],
        "balance_before": exact(row["balance_before"]),
        "balance_after": exact(row["balance_after"]),
        "balance_delta": exact(delta),
        **{
            field + "_usd": exact(historical_usd(row[field], ledger["currency"], row["time_msc"], row["fx"]))
            if row[field] is not None and not row["conflict"] else None
            for field in ("balance_before", "balance_after")
        },
        "historical_fx": row["fx"] if not row["conflict"] else None,
        "credit_delta": exact(row["credit_delta"]),
        "delta_usd": exact(historical_usd(delta, ledger["currency"], row["time_msc"], row["fx"]))
        if delta is not None
        else None,
        "components": row["components"]["components"],
        "precision": row["components"]["precision"],
    }


@router.get(parent)
@router.get(parent + "/history")
async def entries(
    account_id: str,
    db: AsyncSession = Depends(get_db),
    limit: int = Query(100, ge=1, le=500),
    cursor: str | None = None,
    kind: str | None = None,
    source: str | None = None,
    status: str | None = None,
    from_msc: int | None = None,
    to_msc: int | None = None,
):
    ledger = await state(db, account_id)
    e = s.events.c
    query = select(s.events).where(e.ledger_account_id == ledger["id"])
    for column, value in ((e.kind, kind), (e.source, source)):
        if value:
            query = query.where(column == value)
    if status:
        from sqlalchemy import case

        query = query.where(case((e.conflict, "MISMATCH"), else_=e.status) == status)
    if from_msc is not None:
        query = query.where(e.time_msc >= from_msc)
    if to_msc is not None:
        query = query.where(e.time_msc < to_msc)
    fence = digest(
        {"account": account_id, "kind": kind, "source": source, "status": status, "from": from_msc, "to": to_msc}
    )[:24]
    if cursor:
        try:
            scope, rev, time_text, last_id = cursor.split("/")
            if scope != fence:
                raise ValueError("Cursor scope changed")
            msc = int(time_text)
            if not 0 <= msc < 2**63:
                raise ValueError("Invalid cursor timestamp")
        except ValueError as exc:
            raise HTTPException(422, "Invalid cursor") from exc
        if rev != str(ledger["revision"]):
            raise HTTPException(409, "Ledger revision changed")
        query = query.where(or_(e.time_msc < msc, and_(e.time_msc == msc, e.id < last_id)))
    rows = (await db.execute(query.order_by(e.time_msc.desc(), e.id.desc()).limit(limit + 1))).mappings().all()
    page = [serialize(r, ledger) for r in rows[:limit]]
    last = page[-1] if page else None
    return {
        "schema_version": 1,
        "revision": str(ledger["revision"]),
        "items": page,
        "next_cursor": f"{fence}/{ledger['revision']}/{last['time_msc']}/{last['event_id']}"
        if len(rows) > limit
        else None,
    }


@router.get(parent + "/summary")
async def summary(account_id: str, db: AsyncSession = Depends(get_db)):
    ledger = await state(db, account_id)

    async def latest(table, order):
        return (
            (
                await db.execute(
                    select(table)
                    .where(table.c.ledger_account_id == ledger["id"])
                    .order_by(order.desc(), table.c.id.desc())
                    .limit(1)
                )
            )
            .mappings()
            .one_or_none()
        )

    anchor = await latest(s.anchors, s.anchors.c.time_msc)
    event = await latest(s.events, s.events.c.time_msc)
    # Automatic observation comparisons do not replace authoritative statement summaries.
    run = (
        (
            await db.execute(
                select(s.runs)
                .join(s.coverage)
                .where(
                    s.runs.c.ledger_account_id == ledger["id"],
                    s.coverage.c.authority != "bridge-observation-v1",
                )
                .order_by(s.runs.c.revision.desc())
                .limit(1)
            )
        )
        .mappings()
        .first()
    )
    current = run and run["revision"] == ledger["revision"]
    coverage = (
        (await db.execute(select(s.coverage).where(s.coverage.c.id == run["coverage_id"]))).mappings().one()
        if run
        else None
    )
    return {
        "revision": str(ledger["revision"]),
        "currency": ledger["currency"],
        "broker_balance": exact(anchor["balance"]) if anchor else None,
        "coverage": "COMPLETE" if current and coverage["complete"] else "UNKNOWN",
        "interval": [coverage["start_msc"], coverage["end_msc"]] if coverage else None,
        "anchor_msc": anchor["time_msc"] if anchor else None,
        "projected_balance": serialize(event, ledger)["balance_after"] if event else None,
        "difference": exact(run["difference"]) if current else None,
        "status": run["status"] if current else "UNVERIFIED",
        "last_reconciled": run["created_at"] if run else None,
    }


@router.get("/balance-ledger/events/{event_id}")
async def detail(event_id: str, db: AsyncSession = Depends(get_db)):
    account_id = await db.scalar(select(s.accounts.c.source_account_id).join(s.events).where(s.events.c.id == event_id))
    if not account_id:
        raise HTTPException(404)
    ledger = await state(db, account_id)
    row = (await db.execute(select(s.events).where(s.events.c.id == event_id))).mappings().one()
    refs = (
        (
            await db.execute(
                select(s.evidence.c.origin, s.evidence.c.reference, s.evidence.c.digest).where(
                    s.evidence.c.event_id == event_id
                )
            )
        )
        .mappings()
        .all()
    )
    transfer = (
        (await db.execute(select(s.transfers).where(s.transfers.c.event_id == event_id))).mappings().one_or_none()
    )
    return {
        **serialize(row, ledger),
        "evidence": refs,
        "transfer": {
            "group_id": transfer["group_id"],
            "status": transfer["status"],
            "fx": transfer["fx"],
            "fee": exact(transfer["fee"]),
        }
        if transfer
        else None,
    }


async def attach_statement_quotes(db, objects, accounts):
    """Attach only independently booked FX evidence to this session's report rows."""
    from sqlalchemy import tuple_

    candidates = {}
    for obj in objects:
        account = accounts.get(obj.account_id)
        currency = obj.currency_snapshot or (account.currency if account else "")
        if currency in {"USD", "USC"}:
            continue
        obj._statement_quote = None
        key = (obj.account_id, "MANUAL" if getattr(obj, "is_manual", False) else "MT5", str(obj.mt5_deal_ticket))
        candidates[key] = obj
    if not candidates or not visible():
        return
    scope = await effective_accounts(db)
    keys = [key for key in candidates if key[0] in scope]
    a, e = s.accounts.c, s.events.c
    for offset in range(0, len(keys), 250):
        matches = await db.execute(select(a.account_id, e.source, e.ticket, e.fx)
                                   .select_from(s.events.join(s.accounts))
                                   .where(tuple_(a.account_id, e.source, e.ticket).in_(keys[offset:offset + 250]),
                                          e.conflict.is_(False), e.fx.is_not(None)))
        for account_id, source, ticket, quote in matches:
            candidates[account_id, source, ticket]._statement_quote = quote


async def enrich(db, rows):
    """Batch join each visible source ticket to the full-account projection."""
    if not visible() or not rows:
        return rows
    from sqlalchemy import tuple_

    scope = await effective_accounts(db)
    keys = {
        (r.get("account_id"), "MANUAL" if r.get("is_manual") else "MT5", str(r["mt5_deal_ticket"]))
        for r in rows
        if r.get("account_id") in scope and r.get("mt5_deal_ticket") is not None
    }
    e, a = s.events.c, s.accounts.c
    mapped = {}
    ordered = sorted(keys)
    for offset in range(0, len(ordered), 250):
        statement = (
            select(s.events, a.account_id, a.currency, a.dirty_from, a.revision.label("account_revision"))
            .select_from(s.events.join(s.accounts))
            .where(tuple_(a.account_id, e.source, e.ticket).in_(ordered[offset : offset + 250]))
        )
        for item in (await db.execute(statement)).mappings():
            ledger = dict(item, revision=item["account_revision"])
            mapped[item["account_id"], item["source"], item["ticket"]] = serialize(item, ledger)
    for row in rows:
        row["ledger"] = mapped.get(
            (row.get("account_id"), "MANUAL" if row.get("is_manual") else "MT5", str(row.get("mt5_deal_ticket")))
        )
    return rows


@router.get("/balance-ledger/portfolio/summary")
async def portfolio_summary(db: AsyncSession = Depends(get_db)):
    from decimal import Decimal, localcontext

    from sqlalchemy import func

    from app.modules.balance_ledger.domain import usd
    from app.modules.balance_ledger.transfers import portfolio_flows

    scope = await effective_accounts(db)
    ranked = select(
        s.anchors.c.ledger_account_id,
        s.anchors.c.balance,
        func.row_number()
        .over(
            partition_by=s.anchors.c.ledger_account_id,
            order_by=(s.anchors.c.time_msc.desc(), s.anchors.c.created_at.desc(), s.anchors.c.id.desc()),
        )
        .label("rank"),
    ).subquery()
    a = s.accounts.c
    rows = (
        await db.execute(
            select(a.currency, ranked.c.balance)
            .join_from(s.accounts, ranked, (ranked.c.ledger_account_id == a.id) & (ranked.c.rank == 1), isouter=True)
            .where(a.account_id.in_(scope))
        )
    ).all()
    values = [usd(v, ccy) if v is not None else None for ccy, v in rows]
    with localcontext() as ctx:
        ctx.prec = 80
        total = sum(values, Decimal(0)) if len(values) == len(scope) and scope and None not in values else None
    return {
        "broker_balance_usd": exact(total),
        "account_count": len(scope),
        "missing_valuations": len(scope) - sum(v is not None for v in values),
        **await portfolio_flows(db, scope),
    }
