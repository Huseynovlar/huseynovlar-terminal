from sqlalchemy import select

from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.flags import visible
from app.modules.balance_ledger.router import enrich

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
