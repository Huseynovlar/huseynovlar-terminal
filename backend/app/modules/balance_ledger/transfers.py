"""Record statement-confirmed transfer legs. Neither matching nor booking moves funds."""

from sqlalchemy import insert, select

from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import money
from app.modules.balance_ledger.service import digest, invalidate


async def link_transfer(db, statement):
    legs = statement["legs"]
    reference = statement["broker_reference"]
    if not reference or len(reference) > 128 or len(legs) not in (1, 2):
        raise ValueError("A broker transfer requires a reference and one or two legs")
    if len({leg["account_uuid"] for leg in legs}) != len(legs):
        raise ValueError("Transfer counterparties must be distinct accounts")
    group = digest({"authority": statement["authority"], "reference": reference})
    records = []
    for leg in sorted(legs, key=lambda x: x["account_uuid"]):
        ledger = (
            (
                await db.execute(
                    select(s.accounts).where(s.accounts.c.account_id == leg["account_uuid"]).with_for_update()
                )
            )
            .mappings()
            .one()
        )
        event = (
            (
                await db.execute(
                    select(s.events).where(
                        s.events.c.ledger_account_id == ledger["id"],
                        s.events.c.source == "MT5",
                        s.events.c.ticket == leg["ticket"],
                    )
                )
            )
            .mappings()
            .one()
        )
        if (
            event["conflict"]
            or event["balance_delta"] != money(leg["amount"])
            or ledger["currency"] != leg["currency"]
            or event["kind"] not in ("BALANCE", "TRANSFER")
        ):
            raise ValueError("Transfer leg differs from broker posting")
        records.append((ledger, event, leg))
    if len(records) == 2 and money(legs[0]["amount"]).is_signed() == money(legs[1]["amount"]).is_signed():
        raise ValueError("Transfer legs require opposite signs")
    status = "CONFIRMED" if len(records) == 2 else "UNMATCHED"
    for ledger, event, leg in records:
        values = dict(
            event_id=event["id"],
            group_id=group,
            reference=reference,
            status=status,
            fee=money(leg["fee"]) if leg.get("fee") is not None else None,
            fx=leg.get("fx"),
        )
        old = (
            (await db.execute(select(s.transfers).where(s.transfers.c.event_id == event["id"])))
            .mappings()
            .one_or_none()
        )
        if old:
            if all(old[k] == v for k, v in values.items()):
                continue
            if old["group_id"] != group or old["status"] != "UNMATCHED":
                raise ValueError("Transfer link conflict requires review")
            await db.execute(s.transfers.update().where(s.transfers.c.event_id == event["id"]).values(**values))
        else:
            await db.execute(insert(s.transfers).values(**values))
        await invalidate(db, ledger, event["time_msc"], event["id"], event["status"])
    return {"group": group, "status": status}


async def portfolio_flows(db, account_ids):
    from decimal import Decimal, localcontext

    from app.modules.balance_ledger.domain import historical_usd

    e, a, t = s.events.c, s.accounts.c, s.transfers.c
    query = (
        select(e.balance_delta, e.kind, e.conflict, e.fx, e.time_msc, a.currency, a.account_id, t.group_id, t.status)
        .select_from(s.events.join(s.accounts).outerjoin(s.transfers))
        .where(
            a.account_id.in_(account_ids),
            e.source == "MT5",
            e.kind.in_(["BALANCE", "DEPOSIT", "WITHDRAWAL", "TRANSFER", "UNKNOWN"]),
        )
    )
    groups = {}
    total = Decimal(0)
    incomplete = False
    count = 0
    with localcontext() as ctx:
        ctx.prec = 80
        async for row in (await db.stream(query)).mappings():
            count += 1
            delta = row["balance_delta"]
            value = historical_usd(delta, row["currency"], row["time_msc"], row["fx"]) if delta is not None else None
            if row["conflict"]:
                incomplete = True
            elif row["status"] == "CONFIRMED":
                groups.setdefault(row["group_id"], []).append(value)
            elif row["kind"] in ("DEPOSIT", "WITHDRAWAL") and value is not None:
                total += value
            else:
                incomplete = True
        for values in groups.values():
            if len(values) == 1 and values[0] is not None:
                total += values[0]
            elif len(values) != 2:
                incomplete = True
    return {
        "external_flow_usd": format(total, "f") if count and not incomplete else None,
        "incomplete_postings": incomplete,
        "coverage": "UNKNOWN",
    }
