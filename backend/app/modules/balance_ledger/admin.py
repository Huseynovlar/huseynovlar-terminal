"""Offline operator commands. Default to read-only preview. Never invoked by service startup."""

from __future__ import annotations

import argparse
import asyncio
import getpass
import json
from pathlib import Path

from sqlalchemy import func, insert, select, update

from app.core.database import get_session_factory
from app.db.models import AuditLog, BalanceOperation, Deal, TradingAccount
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.flags import capture_registered, effective_accounts
from app.modules.balance_ledger.reconcile import reconcile_statement
from app.modules.balance_ledger.service import legacy_raw, lock_account, record


async def import_batch(db, account, model, limit):
    ledger = await lock_account(db, account)
    table = s.checkpoints
    key = (table.c.ledger_account_id == ledger["id"]) & (table.c.origin == model.__tablename__)
    last_id = await db.scalar(select(table.c.last_id).where(key))
    imported = (
        select(s.evidence.c.id)
        .join(s.events, s.events.c.id == s.evidence.c.event_id)
        .where(
            s.events.c.ledger_account_id == ledger["id"],
            s.evidence.c.origin == model.__tablename__,
            s.evidence.c.reference == model.id,
        )
        .exists()
    )
    rows = (
        await db.scalars(
            select(model)
            .where(model.account_id == account.id, ~imported)
            .order_by(model.id)
            .limit(limit)
        )
    ).all()
    for row in rows:
        raw = legacy_raw(row)
        if row.currency_snapshot and row.currency_snapshot != account.currency:
            raise ValueError("Unresolved historical currency epoch")
        source = "MANUAL" if isinstance(row, BalanceOperation) and row.is_manual else "MT5"
        await record(db, account, raw, origin=model.__tablename__, reference=row.id, source=source)
    if rows:
        if last_id:
            await db.execute(update(table).where(key).values(last_id=rows[-1].id))
        else:
            await db.execute(
                insert(table).values(ledger_account_id=ledger["id"], origin=model.__tablename__, last_id=rows[-1].id)
            )
    return len(rows)


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["import", "reconcile", "transfer"])
    parser.add_argument("--account", required=True)
    parser.add_argument("--statement", type=Path)
    parser.add_argument("--confirm", choices=["apply"])
    args = parser.parse_args()
    factory = get_session_factory()
    async with factory() as db:
        if args.confirm and not await capture_registered(db, args.account):
            parser.error("Enable ledger in this administrative process to apply")
        account = await db.get(TradingAccount, args.account)
        if not account:
            parser.error("Unknown account UUID")
        if not args.confirm:
            for model in (Deal, BalanceOperation):
                count = await db.scalar(select(func.count()).select_from(model).where(model.account_id == account.id))
                orphans = await db.scalar(select(func.count()).select_from(model).where(model.account_id.is_(None)))
                print(model.__tablename__, "account rows", count, "unassigned", orphans)
            return
        if args.operation == "import":
            for model in (Deal, BalanceOperation):
                while True:
                    count = await import_batch(db, account, model, 250)
                    db.add(
                        AuditLog(
                            action="ledger.import",
                            resource_id=account.id,
                            user_name=getpass.getuser(),
                            client_type="CLI",
                            details={"origin": model.__tablename__, "rows": count},
                        )
                    )
                    await db.commit()
                    if count < 250:
                        break
        else:
            if not args.statement:
                parser.error("--statement required")
            statement = json.loads(args.statement.read_text())
            if args.operation == "transfer":
                from app.modules.balance_ledger.transfers import link_transfer

                scope = await effective_accounts(db)
                if not all(leg["account_uuid"] in scope for leg in statement["legs"]) or args.account not in {
                    leg["account_uuid"] for leg in statement["legs"]
                }:
                    parser.error("Transfer does not include requested account")
                report = await link_transfer(db, statement)
            else:
                report = await reconcile_statement(db, account, statement)
            db.add(
                AuditLog(
                    action=f"ledger.{args.operation}",
                    resource_id=account.id,
                    user_name=getpass.getuser(),
                    client_type="CLI",
                    details=report,
                )
            )
            await db.commit()
            print(json.dumps(report))


if __name__ == "__main__":
    asyncio.run(main())
