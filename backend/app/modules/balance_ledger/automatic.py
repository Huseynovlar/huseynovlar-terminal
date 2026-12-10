"""Compare delivered native postings with independently sampled account values.

Observations are second-resolution and do not certify the broker's lifetime history.
Statement verification remains the authority for event-level balances.
"""

import logging

from sqlalchemy import exists, func, insert, or_, select, text

from app.db.models import TradingAccount
from app.modules.balance_ledger import schema_v1 as s
from app.modules.balance_ledger.domain import add
from app.modules.balance_ledger.flags import effective_accounts
from app.modules.balance_ledger.history_sync import confirmed, sync
from app.modules.balance_ledger.service import digest, repair_symbol_conflict
from app.modules.balance_ledger.service import observation_anchors as anchors

AUTHORITY = "bridge-observation-v1"
logger = logging.getLogger(__name__)


def compare(rows, opening, closing):
    if any(row["conflict"] for row in rows):
        return "MISMATCH", None, "CONFLICTING_EVIDENCE"
    if len(rows) > 5000:
        return "UNVERIFIED", None, "INTERVAL_LIMIT"
    if any(row["time_msc"] < opening["broker_msc"] + 1000 or row["time_msc"] >= closing["broker_msc"] for row in rows):
        return "UNVERIFIED", None, "AMBIGUOUS_BOUNDARY"
    if any(row["balance_delta"] is None or row["components"]["precision"] != "WIRE_DECIMAL" for row in rows):
        return "UNVERIFIED", None, "UNRESOLVED_POSTING"
    expected = opening["balance"]
    for row in rows:
        expected = add(expected, row["balance_delta"])
    delta = add(closing["balance"], expected.copy_negate())
    if delta:
        return "MISMATCH", delta, "BALANCE_DIFFERENCE"
    if opening["credit"] is None or closing["credit"] is None:
        return "UNVERIFIED", delta, "MISSING_CREDIT"
    expected_credit = opening["credit"]
    for row in rows:
        if row["credit_delta"] is not None:
            expected_credit = add(expected_credit, row["credit_delta"])
        elif row["kind"] not in ("BALANCE", "TRADE_EXECUTION"):
            return "UNVERIFIED", delta, "UNRESOLVED_CREDIT"
    if closing["credit"] != expected_credit:
        return "MISMATCH", delta, "CREDIT_DIFFERENCE"
    return "UNVERIFIED", delta, "OBSERVATIONS_MATCH"


async def assess(db, ledger, delivery):
    owner = ledger["id"]
    ranges = confirmed(delivery)
    start, end = ranges[-1] if ranges else (delivery["window_from_msc"], delivery["window_from_msc"])
    eligible = select(anchors).where(
        anchors.c.ledger_account_id == owner,
        anchors.c.broker_msc >= start,
        anchors.c.broker_msc <= end - 1000,
        anchors.c.boundary.is_(False),
    )
    latest = (
        (await db.execute(eligible.order_by(anchors.c.broker_msc.desc(), anchors.c.id.desc()).limit(1)))
        .mappings()
        .first()
    )
    pair = []
    if latest:
        # Include earlier cash movements when the most recent observation follows a posting.
        earlier = eligible.where(anchors.c.broker_msc < latest["broker_msc"])
        previous = (
            (
                await db.execute(
                    earlier.order_by(
                        (anchors.c.broker_msc <= latest["broker_msc"] - 300_000).desc(),
                        anchors.c.broker_msc.desc(),
                        anchors.c.id.desc(),
                    ).limit(1)
                )
            )
            .mappings()
            .first()
        )
        pair = [latest, previous] if previous else [latest]
    await compare_and_record(db, ledger, start, end, pair)
    # Catch up after worker downtime and re-evaluate historical comparisons affected by late evidence.
    for left, right in ranges:
        pending = await pending_pairs(db, owner, left, right)
        if pending:
            ids = {value for pair_ids in pending for value in pair_ids}
            samples = (await db.execute(select(anchors).where(anchors.c.id.in_(ids)))).mappings()
            by_id = {sample["id"]: sample for sample in samples}
            for first, last in pending:
                await compare_and_record(db, ledger, left, right, [by_id[last], by_id[first]])
            break


async def pending_pairs(db, owner, start, end):
    ordered = (anchors.c.broker_msc, anchors.c.id)
    pairs = (
        select(
            func.lag(anchors.c.id).over(order_by=ordered).label("opening"),
            func.lag(anchors.c.broker_msc).over(order_by=ordered).label("start"),
            anchors.c.id.label("closing"),
            anchors.c.broker_msc.label("end"),
        )
        .where(
            anchors.c.ledger_account_id == owner,
            anchors.c.boundary.is_(False),
            anchors.c.broker_msc >= start,
            anchors.c.broker_msc <= end - 1000,
        )
        .subquery()
    )
    last_run = (
        select(func.max(s.runs.c.revision))
        .where(
            s.runs.c.ledger_account_id == owner,
            s.runs.c.opening_id == pairs.c.opening,
            s.runs.c.closing_id == pairs.c.closing,
        )
        .correlate(pairs)
        .scalar_subquery()
    )
    last_change = (
        select(func.max(s.events.c.revision))
        .where(
            s.events.c.ledger_account_id == owner,
            s.events.c.source == "MT5",
            s.events.c.time_msc.between(pairs.c.start, pairs.c.end + 999),
        )
        .correlate(pairs)
        .scalar_subquery()
    )
    return (
        await db.execute(
            select(pairs.c.opening, pairs.c.closing)
            .where(pairs.c.opening.is_not(None), func.coalesce(last_run, -1) < func.coalesce(last_change, 0))
            .order_by(pairs.c.end, pairs.c.closing)
            .limit(4)
        )
    ).all()


async def compare_and_record(db, ledger, start, end, pair):
    owner = ledger["id"]
    status, difference, reason = "UNVERIFIED", None, "MISSING_COVERED_ANCHORS"
    opening = closing = None
    rows = []
    if len(pair) == 2:
        closing, opening = pair
        start, end = opening["broker_msc"], closing["broker_msc"] + 1000
        elapsed = closing["time_msc"] - opening["time_msc"]
        if end <= start + 1000 or abs(elapsed - (end - start - 1000)) > 2000:
            reason = "AMBIGUOUS_CLOCK"
        else:
            rows = (
                (
                    await db.execute(
                        select(s.events)
                        .where(
                            s.events.c.ledger_account_id == owner,
                            s.events.c.source == "MT5",
                            s.events.c.time_msc >= start,
                            s.events.c.time_msc < end,
                        )
                        .limit(5001)
                    )
                )
                .mappings()
                .all()
            )
            status, difference, reason = compare(rows, opening, closing)
    # Keep observed equity as provenance. Floating P&L is independent of cash postings.
    manifest = {
        "reason": reason,
        "bounds": [start, end] if opening else None,
        "difference": str(difference) if difference is not None else None,
        "postings_digest": digest({"postings": sorted((r["ticket"], r["revision"]) for r in rows)}),
        "anchor_ids": [a["id"] for a in pair],
        "equity": [str(a["equity"]) if a["equity"] is not None else None for a in pair],
    }
    if opening and closing:
        for field in ("balance", "credit", "equity"):
            if opening[field] is not None and closing[field] is not None:
                manifest[f"observed_{field}_delta"] = str(add(closing[field], opening[field].copy_negate()))
        if reason == "CREDIT_DIFFERENCE":
            expected = opening["credit"]
            for posting in rows:
                if posting["credit_delta"] is not None:
                    expected = add(expected, posting["credit_delta"])
            manifest["credit_difference"] = str(add(closing["credit"], expected.copy_negate()))
    checksum = digest(manifest)
    previous = await db.scalar(
        select(s.runs.c.id)
        .join(s.coverage)
        .where(
            s.runs.c.ledger_account_id == owner,
            s.runs.c.revision == ledger["revision"],
            s.coverage.c.authority == AUTHORITY,
            s.coverage.c.digest == checksum,
        )
        .limit(1)
    )
    if previous:
        return
    if status == "MISMATCH":
        logger.warning('{"metric":"ledger_reconciliation_discrepancy"}')
    coverage_id = await db.scalar(
        insert(s.coverage)
        .values(
            ledger_account_id=owner,
            start_msc=start,
            end_msc=max(start, end - 1),
            count=len(rows),
            digest=checksum,
            manifest=manifest,
            complete=False,
            authority=AUTHORITY,
        )
        .returning(s.coverage.c.id)
    )
    await db.execute(
        insert(s.runs).values(
            ledger_account_id=owner,
            revision=ledger["revision"],
            coverage_id=coverage_id,
            opening_id=opening["id"] if opening else None,
            closing_id=closing["id"] if closing else None,
            status=status,
            difference=difference,
        )
    )


async def refresh_statement(db, account, ledger):
    """Replay a saved independent statement when a posting changed inside its interval."""
    from app.modules.balance_ledger.reconcile import reconcile_statement

    cov = s.coverage.c
    newest = (
        select(func.max(s.runs.c.revision))
        .join(s.coverage)
        .where(cov.ledger_account_id == ledger["id"], cov.authority != AUTHORITY)
        .group_by(cov.start_msc, cov.end_msc)
        .subquery()
    )
    # A corrected statement supersedes earlier manifests for the same interval.
    revised = exists(
        select(s.events.c.id)
        .join(s.outbox, s.outbox.c.event_id == s.events.c.id)
        .where(
            s.events.c.ledger_account_id == ledger["id"],
            s.events.c.source == "MT5",
            s.events.c.time_msc.between(cov.start_msc, cov.end_msc),
            s.outbox.c.revision > s.runs.c.revision,
        )
    ).correlate(s.coverage, s.runs)
    manifest = await db.scalar(
        select(cov.manifest)
        .join_from(s.coverage, s.runs)
        .where(
            cov.ledger_account_id == ledger["id"],
            cov.authority != AUTHORITY,
            revised,
            s.runs.c.revision.in_(select(newest)),
        )
        .order_by(s.runs.c.revision.desc())
        .limit(1)
    )
    if manifest:
        await reconcile_statement(db, account, manifest)
        return True
    return False


async def reconcile_accounts(factory):
    async with factory() as db:
        scope = await effective_accounts(db)
    for account_id in sorted(scope):
        try:
            async with factory.begin() as db:
                if db.get_bind().dialect.name == "postgresql":
                    # Read one consistent snapshot without taking the LIVE writer's row lock during scans.
                    await db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"))
                    await db.execute(text("SET LOCAL lock_timeout = '100ms'"))
                    if not await db.scalar(
                        select(
                            func.pg_try_advisory_xact_lock(func.hashtextextended("ledger-reconcile/" + account_id, 0))
                        )
                    ):
                        continue
                ledger = (
                    (await db.execute(select(s.accounts).where(s.accounts.c.account_id == account_id)))
                    .mappings()
                    .first()
                )
                if not ledger:
                    continue
                candidates = (
                    (
                        await db.execute(
                            select(s.events)
                            .where(
                                s.events.c.ledger_account_id == ledger["id"],
                                s.events.c.source == "MT5",
                                s.events.c.conflict,
                            )
                            .order_by(s.events.c.id)
                        )
                    )
                    .mappings()
                    .all()
                )
                account = await db.get(TradingAccount, account_id)
                repaired = False
                for row in candidates:
                    repaired = await repair_symbol_conflict(db, account, row)
                    if repaired:
                        # Commit the invalidation before the following reconciliation cycle.
                        break
                if repaired:
                    continue
                delivery = (
                    (await db.execute(select(sync).where(sync.c.ledger_account_id == ledger["id"]))).mappings().first()
                )
                if not await refresh_statement(db, account, ledger) and delivery:
                    await assess(db, ledger, delivery)
        except Exception:
            logger.exception("Automatic ledger reconciliation failed for %s", account_id)


async def account_status(db, account):
    from datetime import UTC, datetime

    from app.modules.balance_ledger.domain import usd
    from app.modules.balance_ledger.flags import capture_registered, visible
    from app.modules.balance_ledger.history_sync import live, plausible, receipts

    if not await capture_registered(db, account.id):
        return {"state": "DISABLED"}
    ledger = (await db.execute(select(s.accounts).where(s.accounts.c.account_id == account.id))).mappings().first()
    if not ledger:
        return {"state": "INITIALIZING"}
    owner = ledger["id"]
    row = (await db.execute(select(sync).where(sync.c.ledger_account_id == owner))).mappings().first()
    monitor = None
    if not row:
        from app.core.config import get_settings
        from app.modules.mt5_monitor.schema_v1 import connections

        if get_settings().mt5_monitor_enabled:
            monitor = (await db.execute(select(
                connections.c.actual, connections.c.history_from, connections.c.history_until,
                connections.c.history_paused
            ).where(connections.c.account_id == account.id))).mappings().first()
        if not monitor:
            return {"state": "INITIALIZING"}
    ranges = confirmed(row) if row else []
    if monitor and monitor["history_from"] is not None and monitor["history_until"] is not None:
        ranges = [[monitor["history_from"] * 1000, monitor["history_until"] * 1000]]
    gaps = (row["missing_ranges"] or []) if row else None
    r = receipts.c
    last_ack = await db.scalar(
        select(r.ack).where(r.ledger_account_id == owner).order_by(r.committed_at.desc()).limit(1)
    )
    if not row or row["last_ack_at"] is None:
        last_ack = None
    e = s.events.c
    counts = (
        await db.execute(
            select(func.count(), func.count().filter(e.status == "VERIFIED"), func.count().filter(e.conflict))
            .select_from(s.events)
            .where(e.ledger_account_id == owner, e.source == "MT5")
        )
    ).one()
    c, run = s.coverage.c, s.runs.c
    base = (
        select(s.runs, c.manifest, c.authority, c.start_msc, c.end_msc)
        .join(s.coverage)
        .where(run.ledger_account_id == owner)
    )
    assessment = (
        (
            await db.execute(
                base.order_by(
                    run.revision.desc(),
                    (c.authority != AUTHORITY).desc(),
                    c.end_msc.desc(),
                    run.created_at.desc(),
                    run.id.desc(),
                ).limit(1)
            )
        )
        .mappings()
        .first()
    )
    last_checked = await db.scalar(select(func.max(run.created_at)).where(run.ledger_account_id == owner))
    current = assessment and assessment["revision"] == await db.scalar(
        select(s.accounts.c.revision).where(s.accounts.c.id == owner)
    )
    if current and assessment["authority"] == AUTHORITY and assessment["opening_id"]:
        current = any(left <= assessment["start_msc"] and assessment["end_msc"] < right for left, right in ranges)
    # A later clean interval must not hide a discrepancy in a different covered interval.
    if ranges:
        later = s.runs.alias()
        superseded = exists(
            select(later.c.id).where(
                later.c.ledger_account_id == owner,
                later.c.opening_id == run.opening_id,
                later.c.closing_id == run.closing_id,
                later.c.revision > run.revision,
            )
        ).correlate(s.runs)
        changed = exists(
            select(e.id).where(
                e.ledger_account_id == owner,
                e.source == "MT5",
                e.time_msc.between(c.start_msc, c.end_msc),
                e.revision > run.revision,
            )
        ).correlate(s.runs, s.coverage)
        unresolved = (
            (
                await db.execute(
                    base.where(
                        run.status == "MISMATCH",
                        c.authority == AUTHORITY,
                        ~superseded,
                        ~changed,
                        or_(*[(c.start_msc >= left) & (c.end_msc < right) for left, right in ranges]),
                    )
                    .order_by(c.end_msc.desc(), run.revision.desc())
                    .limit(1)
                )
            )
            .mappings()
            .first()
        )
        if unresolved:
            assessment, current = unresolved, True
    difference = assessment["difference"] if current and visible() else None
    status = assessment["status"] if current else "UNVERIFIED"
    reason = assessment["manifest"].get("reason", "STATEMENT") if current else "AWAITING_RECONCILIATION"
    if counts[2]:
        difference = None
        status, reason = "MISMATCH", "CONFLICTING_EVIDENCE"
    reconciling = False
    if db.get_bind().dialect.name == "postgresql":
        # Observe the worker's transaction-scoped lock without contending for it.
        reconciling = await db.scalar(
            text("""
            SELECT EXISTS (
                SELECT 1 FROM pg_locks, (SELECT hashtextextended(:key, 0) AS job) AS worker
                WHERE locktype = 'advisory' AND granted AND objsubid = 1
                    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                    AND classid::bigint = ((job >> 32) & 4294967295)
                    AND objid::bigint = (job & 4294967295)
            )
        """),
            {"key": "ledger-reconcile/" + account.id},
        )
    if monitor:
        return {
            "state": "PAUSED" if monitor["history_paused"] else monitor["actual"],
            "source": "MT5_MONITORING", "confirmed": ranges, "operations": counts[0],
            "verified_operations": counts[1], "currency": ledger["currency"], "financial_status": status,
            "last_reconciliation": last_checked, "reason": reason,
            "financial_interval": [assessment["start_msc"], assessment["end_msc"]] if current else None,
            "difference": format(difference, "f") if difference is not None else None,
        }
    expired = not live(row, datetime.now(UTC))
    diagnostic = row["diagnostic"] or {}
    phase = diagnostic.get("phase", row["state"])
    delivery_reason = diagnostic.get("reason")
    if gaps and not delivery_reason:
        phase, delivery_reason = "GAP_REPAIR", "COVERAGE_GAP"
    if not plausible(row["available_from_msc"], row["available_until_msc"]):
        phase, delivery_reason = "DEGRADED", "RANGE_REGRESSION"
    elif expired:
        phase, delivery_reason = "DEGRADED", "LEASE_EXPIRED"
    return {
        "state": phase,
        "delivery_reason": delivery_reason,
        "available": [row["available_from_msc"], row["available_until_msc"]],
        "confirmed": ranges,
        "gaps": gaps,
        "window_start": row["window_from_msc"],
        "cursor_msc": (last_ack["cursor_msc"] if last_ack["cursor_msc"] is not None else last_ack["window_from_msc"])
        if last_ack
        else None,
        "cursor_ticket": last_ack["cursor_ticket"] if last_ack else None,
        "processed": row["accepted_items"],
        "operations": counts[0],
        "verified_operations": counts[1],
        "last_ack": row["last_ack_at"],
        "last_sync": row["last_synced_at"],
        "last_reconciliation": last_checked,
        "reconciliation_phase": "RECONCILING" if reconciling else "IDLE",
        "financial_status": status,
        "reason": reason,
        "financial_interval": [assessment["start_msc"], assessment["end_msc"]]
        if current and (assessment["opening_id"] or assessment["authority"] != AUTHORITY)
        else None,
        "currency": ledger["currency"],
        "difference": format(difference, "f") if difference is not None else None,
        "difference_usd": str(usd(difference, ledger["currency"]))
        if difference is not None and ledger["currency"] in ("USD", "USC")
        else None,
    }
