"""Rotate stopped monitoring connections in one transaction with the gateway offline."""

import argparse
import asyncio
import hmac

from sqlalchemy import select, update

from app.core.config import get_settings
from app.core.database import get_session_factory
from app.modules.mt5_monitor.schema_v1 import connections
from app.modules.mt5_monitor.vault import load_key, seal, unseal


async def rotate(db, settings, new_key, new_id):
    old_id = settings.mt5_monitor_key_id
    old_key = load_key(settings.mt5_monitor_kek_file)
    if (
        settings.mt5_monitor_enabled
        or not settings.mt5_monitor_installation
        or not old_id
        or not new_id
        or new_id == old_id
        or hmac.compare_digest(old_key, new_key)
    ):
        raise ValueError("Rotation requires an offline gateway and distinct key identities")
    rows = (await db.execute(select(connections).order_by(connections.c.id).with_for_update())).mappings().all()
    count = 0
    for row in rows:
        if row["desired"] != "STOPPED":
            raise ValueError("Stop all assigned connections before rotation")
        envelope = row["credential"]
        if envelope is None:
            continue
        context = dict(
            installation=settings.mt5_monitor_installation, connection=row["id"], version=row["credential_version"]
        )
        if envelope["key_id"] == new_id:
            unseal(envelope, new_key, **context)
            continue
        if envelope["key_id"] != old_id:
            raise ValueError("Unknown envelope key identity")
        password = unseal(envelope, old_key, **context).decode()
        sealed = seal(password, new_key, key_id=new_id, **context)
        await db.execute(
            update(connections)
            .where(connections.c.id == row["id"])
            .values(
                credential=sealed,
                epoch=row["epoch"] + 1,
                live_session=None,
                stream_session=None,
                lease_owner=None,
                lease_expires=None,
            )
        )
        count += 1
    return count


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--new-key-file", required=True)
    parser.add_argument("--new-key-id", required=True)
    args = parser.parse_args()
    async with get_session_factory().begin() as db:
        count = await rotate(db, get_settings(), load_key(args.new_key_file), args.new_key_id)
    print(f"Rotated {count} monitoring credentials")


if __name__ == "__main__":
    asyncio.run(main())
