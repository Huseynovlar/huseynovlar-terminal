from datetime import UTC, datetime

from sqlalchemy import String, cast, exists, select

from app.db.models import Deal
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.flags import effective_accounts, visible
from app.modules.balance_ledger.router import enrich, serialize

FIELDS = ("event_id", "revision", "source", "status", "currency", "balance_before", "balance_delta", "balance_after")


async def export_rows(db, objects):
    if not visible():
        return {}
    account_ids = {r.account_id for r in objects if r.account_id}
    await db.execute(
        select(s.accounts.c.id)
        .where(s.accounts.c.account_id.in_(account_ids))
        .order_by(s.accounts.c.id)
        .with_for_update(read=True)
    )
    rows = await enrich(
        db,
        [
            {
                "id": r.id,
                "account_id": r.account_id,
                "mt5_deal_ticket": r.mt5_deal_ticket,
                "is_manual": getattr(r, "is_manual", False),
            }
            for r in objects
        ],
    )
    return {r["id"]: [(r["ledger"] or {}).get(k) for k in FIELDS] for r in rows}


def safe_text(value):
    if isinstance(value, str) and (
        value.startswith(("\t", "\r", "\n")) or value.lstrip().startswith(("=", "+", "-", "@"))
    ):
        return "'" + value
    return value


async def recovered_statement_rows(db, accounts):
    """Include MT5 postings absent from the legacy deal source without inventing execution fields."""
    if not visible():
        return
    e = s.events.c
    ledger = s.accounts.c
    legacy = exists(
        select(Deal.id).where(
            Deal.account_id == ledger.account_id,
            cast(Deal.mt5_deal_ticket, String) == e.ticket,
        )
    ).correlate(s.accounts, s.events)
    query = (
        select(s.events, ledger.account_id, ledger.currency, ledger.revision.label("account_revision"))
        .join(s.accounts, ledger.id == e.ledger_account_id)
        .where(ledger.account_id.in_(set(accounts) & await effective_accounts(db)), e.source == "MT5", ~legacy)
        .order_by(e.time_msc.desc(), e.id.desc())
    )
    for row in (await db.execute(query)).mappings():
        item = serialize(row, dict(row, revision=row["account_revision"]))
        parts = row["components"]
        yield [
            datetime.fromtimestamp(row["time_msc"] // 1000, UTC).strftime("%Y-%m-%d %H:%M:%S"),
            safe_text(accounts[row["account_id"]].name),
            row["currency"],
            row["ticket"],
            parts.get("position_id"),
            parts.get("magic_number"),
            safe_text(parts.get("symbol")),
            {0: "BUY", 1: "SELL"}.get(parts.get("deal_type"), row["kind"]),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            *(item.get(key) for key in FIELDS),
        ]
