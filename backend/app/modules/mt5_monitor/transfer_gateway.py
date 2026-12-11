"""Preview or apply a stopped Stage 7 connection's gateway ownership transfer."""

import argparse
import asyncio
import getpass
import json
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap
from sqlalchemy import select, update

from app.core.config import get_settings
from app.core.database import get_session_factory
from app.db.models import AuditLog, TradingAccount
from app.modules.mt5_monitor.broker_directory import native_policy, serialize_updates
from app.modules.mt5_monitor.schema_v1 import connections, native_wss_admissions
from app.modules.mt5_monitor.vault import load_key, unseal

OWNERS = ("LEGACY", "NATIVE")


async def transfer(
    db, settings, connection_id, from_owner, to_owner, expected_epoch,
    *, release_record=None, account_mode=None, apply=False,
):
    if {from_owner, to_owner} != set(OWNERS):
        raise ValueError("Select different current and target gateway owners")
    if apply and not isinstance(release_record, UUID):
        raise ValueError("Apply requires the verified release record for the current owner")

    await serialize_updates(db)
    key = connections.c.id == str(connection_id)
    row = (await db.execute(select(connections).where(key).with_for_update())).mappings().one_or_none()
    if row is None or row["gateway_owner"] != from_owner or row["epoch"] != expected_epoch:
        raise ValueError("Connection, owner or expected epoch does not match the registry")
    if row["desired"] != "STOPPED" or row["actual"] != "STOPPED":
        raise ValueError("Stop the connection and drain the current gateway before transferring")
    if any(row[field] is not None for field in (
        "lease_owner", "lease_expires", "stream_session", "live_session",
        "native_session_binding", "native_credential_claim",
    )):
        raise ValueError("Assignment or session still reserved by the current owner")
    mode = None
    replacement_required = False
    if to_owner == "NATIVE":
        modes = [account_mode] if account_mode else ["DEMO", "REAL"]
        eligible = [mode for mode in modes if await native_policy(db, settings, row["server"], mode)]
        if not settings.mt5_monitor_enabled or len(eligible) != 1:
            raise ValueError("Native gateway is not admitted for this server and account mode")
        mode = eligible[0]
        account = await db.get(TradingAccount, row["account_id"]) if row["account_id"] else None
        if account is not None and account.is_demo != (mode == "DEMO"):
            raise ValueError("Native account mode differs from the linked account")
        replacement_required = not available_credential(row, settings)

    epoch = row["epoch"] + 1
    report = {
        "connection_id": row["id"], "account_id": row["account_id"], "from_owner": from_owner,
        "to_owner": to_owner, "previous_epoch": expected_epoch, "epoch": epoch, "mode": mode,
        "state": "STOPPED", "applied": apply, "replacement_required": replacement_required,
    }
    if apply:
        changes = dict(gateway_owner=to_owner, native_account_mode=mode, epoch=epoch)
        if (row["projection"] or {}).get("source") == "MT5_MONITORING":
            changes["published_cursor"] = row["projection_cursor"]
        if replacement_required:
            changes["credential"] = None
        await db.execute(update(connections).where(key).values(**changes))
        await db.execute(update(native_wss_admissions).where(
            native_wss_admissions.c.connection_id == row["id"], native_wss_admissions.c.revoked_reason.is_(None),
        ).values(revoked_reason="GATEWAY_OWNER_CHANGED"))
        db.add(AuditLog(
            user_name=getpass.getuser(), action="monitor.gateway.transfer", resource_type="monitor_connection",
            resource_id=row["id"], client_type="CLI", verification_method="Host operator",
            details={**report, "release_record": str(release_record)},
        ))
    return report


def available_credential(row, settings):
    if row["credential"] is None:
        return False
    if not settings.mt5_monitor_installation:
        raise ValueError("Credential Vault installation is unavailable. Restore Vault access before transfer.")
    try:
        key = load_key(settings.mt5_monitor_kek_file)
    except (OSError, ValueError):
        raise ValueError("Credential Vault key is unavailable. Restore Vault access before transfer.") from None
    try:
        unseal(row["credential"], key,
               installation=settings.mt5_monitor_installation, connection=row["id"], version=row["credential_version"])
    except (ValueError, KeyError, TypeError, InvalidTag, InvalidUnwrap):
        return False
    return True


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--connection-id", type=UUID, required=True)
    parser.add_argument("--from-owner", choices=OWNERS, required=True)
    parser.add_argument("--to-owner", choices=OWNERS, required=True)
    parser.add_argument("--expected-epoch", type=int, required=True)
    parser.add_argument("--account-mode", choices=("DEMO", "REAL"))
    parser.add_argument("--release-record", type=UUID, help="Operator record confirming previous worker drain")
    parser.add_argument("--apply", action="store_true", help="Commit the change and its audit entry")
    args = parser.parse_args()
    try:
        async with get_session_factory().begin() as db:
            report = await transfer(
                db, get_settings(), args.connection_id, args.from_owner, args.to_owner, args.expected_epoch,
                release_record=args.release_record, account_mode=args.account_mode, apply=args.apply,
            )
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(report))


if __name__ == "__main__":
    asyncio.run(main())
