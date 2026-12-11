"""Preview or apply a stopped Stage 7 connection's gateway ownership transfer."""

import argparse
import asyncio
import getpass
import json
from uuid import UUID

from sqlalchemy import select, update

from app.core.config import get_settings
from app.core.database import get_session_factory
from app.db.models import AuditLog
from app.modules.mt5_monitor.ownership import native_server_modes
from app.modules.mt5_monitor.schema_v1 import connections

OWNERS = ("LEGACY", "NATIVE")


async def transfer(
    db, settings, connection_id, from_owner, to_owner, expected_epoch,
    *, release_record=None, apply=False,
):
    if {from_owner, to_owner} != set(OWNERS):
        raise ValueError("Select different current and target gateway owners")
    if apply and not isinstance(release_record, UUID):
        raise ValueError("Apply requires the verified release record for the current owner")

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
    if row["credential"] is None:
        raise ValueError("Configure an investor credential before transferring")

    mode = None
    if to_owner == "NATIVE":
        mode = native_server_modes(settings).get(row["server"])
        if not settings.mt5_monitor_enabled or mode is None:
            raise ValueError("Native gateway is not admitted for this server and account mode")

    epoch = row["epoch"] + 1
    report = {
        "connection_id": row["id"], "account_id": row["account_id"], "from_owner": from_owner,
        "to_owner": to_owner, "previous_epoch": expected_epoch, "epoch": epoch, "mode": mode,
        "state": "STOPPED", "applied": apply,
    }
    if apply:
        await db.execute(update(connections).where(key).values(
            gateway_owner=to_owner, native_account_mode=mode, epoch=epoch,
        ))
        db.add(AuditLog(
            user_name=getpass.getuser(), action="monitor.gateway.transfer", resource_type="monitor_connection",
            resource_id=row["id"], client_type="CLI", verification_method="Host operator",
            details={**report, "release_record": str(release_record)},
        ))
    return report


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--connection-id", type=UUID, required=True)
    parser.add_argument("--from-owner", choices=OWNERS, required=True)
    parser.add_argument("--to-owner", choices=OWNERS, required=True)
    parser.add_argument("--expected-epoch", type=int, required=True)
    parser.add_argument("--release-record", type=UUID, help="Operator record confirming previous worker drain")
    parser.add_argument("--apply", action="store_true", help="Commit the change and its audit entry")
    args = parser.parse_args()
    try:
        async with get_session_factory().begin() as db:
            report = await transfer(
                db, get_settings(), args.connection_id, args.from_owner, args.to_owner, args.expected_epoch,
                release_record=args.release_record, apply=args.apply,
            )
    except ValueError as exc:
        parser.error(str(exc))
    print(json.dumps(report))


if __name__ == "__main__":
    asyncio.run(main())
