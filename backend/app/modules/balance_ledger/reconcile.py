"""Reconcile a bounded UTC interval against an independently obtained broker statement."""

from __future__ import annotations

from decimal import Decimal

from sqlalchemy import insert, select, update

from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import Posting, historical_usd, money, reconstruct
from app.modules.balance_ledger.service import digest, invalidate, lock_account


async def reconcile_statement(db, account, statement):
    ledger = await lock_account(db, account)
    if statement["account_uuid"] != account.id or statement["currency"] != ledger["currency"]:
        raise ValueError("Statement identity/currency mismatch")
    start, end = statement["start_utc_msc"], statement["end_utc_msc"]
    refs = statement["tickets"]
    if start > end or len(refs) > 5000 or len(set(refs)) != len(refs):
        raise ValueError("Invalid manifest interval or ticket list")
    rows = (
        (
            await db.execute(
                select(s.events)
                .where(
                    s.events.c.ledger_account_id == ledger["id"],
                    s.events.c.source == "MT5",
                    s.events.c.time_msc.between(start, end),
                )
                .order_by(s.events.c.time_msc, s.events.c.id)
                .limit(5001)
            )
        )
        .mappings()
        .all()
    )
    if len(rows) > 5000:
        raise ValueError("Split the statement into bounded intervals")
    checksum = digest(statement)
    previous = (
        (
            await db.execute(
                select(s.runs)
                .join(s.coverage)
                .where(
                    s.runs.c.ledger_account_id == ledger["id"],
                    s.runs.c.revision == ledger["revision"],
                    s.coverage.c.digest == checksum,
                )
            )
        )
        .mappings()
        .one_or_none()
    )
    if previous:
        return {
            "revision": previous["revision"],
            "status": previous["status"],
            "count": len(rows),
            "difference": str(previous["difference"]) if previous["difference"] is not None else None,
        }
    complete = set(refs) == {r["ticket"] for r in rows} and statement["complete"] is True
    values: dict[str, Decimal | None] = {
        k: money(statement[k]) if statement.get(k) is not None else None for k in ("opening", "closing")
    }
    postings = []
    claims = statement.get("postings", {})
    mismatch = False
    for row in rows:
        claim = claims.get(row["ticket"], {})
        delta = row["balance_delta"]
        if "balance_delta" in claim:
            reported = money(claim["balance_delta"])
            if delta is not None and reported != delta:
                mismatch = True
            else:
                delta = reported
        if row["components"]["precision"] == "LEGACY_FLOAT" and "balance_delta" not in claim:
            complete = False
        if claim.get("utc_msc") != row["time_msc"]:
            complete = False
        mismatch |= row["conflict"]
        fx = claim.get("fx")
        if fx and delta is not None and historical_usd(delta, account.currency, row["time_msc"], fx) is None:
            raise ValueError("Invalid historical FX evidence")
        fields = {"balance_delta": delta}
        if claim.get("kind") in ("DEPOSIT", "WITHDRAWAL", "TRANSFER") and row["kind"] == "BALANCE":
            fields["kind"] = claim["kind"]
        if fx:
            fields["fx"] = fx
        if "credit_delta" in claim:
            fields["credit_delta"] = money(claim["credit_delta"])
        if "sequence" in claim:
            fields["sequence"] = int(claim["sequence"])
        await db.execute(update(s.events).where(s.events.c.id == row["id"]).values(**fields))
        postings.append(Posting(row["id"], row["time_msc"], delta, fields.get("sequence", row["sequence"])))
    projected = reconstruct(postings, complete=complete and not mismatch, **values)
    status = "MISMATCH" if mismatch else projected.status
    cov_id = await db.scalar(
        insert(s.coverage)
        .values(
            ledger_account_id=ledger["id"],
            start_msc=start,
            end_msc=end,
            count=len(refs),
            digest=checksum,
            manifest=statement,
            complete=complete,
            authority=statement["authority"],
        )
        .returning(s.coverage.c.id)
    )
    ids = {}
    for key, effective in (("opening", start), ("closing", end)):
        if values[key] is None:
            ids[key] = None
            continue
        reference = f"{checksum}/{key}"
        existing = await db.scalar(
            select(s.anchors.c.id).where(
                s.anchors.c.ledger_account_id == ledger["id"], s.anchors.c.reference == reference
            )
        )
        ids[key] = existing or await db.scalar(
            insert(s.anchors)
            .values(
                ledger_account_id=ledger["id"],
                time_msc=effective,
                balance=values[key],
                reference=reference,
                boundary=True,
            )
            .returning(s.anchors.c.id)
        )
    revision = await invalidate(db, ledger, start, None, status)
    for row in projected.rows:
        await db.execute(
            update(s.events)
            .where(s.events.c.id == row.event.id)
            .values(
                segment=checksum,
                balance_before=row.before,
                balance_after=row.after,
                status="MISMATCH" if mismatch else row.status,
                revision=revision,
            )
        )
    await db.execute(
        insert(s.runs).values(
            ledger_account_id=ledger["id"],
            revision=revision,
            coverage_id=cov_id,
            opening_id=ids["opening"],
            closing_id=ids["closing"],
            difference=projected.difference,
            status=status,
        )
    )
    return {
        "revision": revision,
        "status": status,
        "count": len(rows),
        "difference": str(projected.difference) if projected.difference is not None else None,
    }
