from fastapi import HTTPException
from sqlalchemy import func, select

from app.core.crypto import generate_account_api_key
from app.db.models import TradingAccount
from app.modules.mt5_monitor.broker_directory import configured_servers, directory_rows, server_names


async def resolve_account(db, id_or_login):
    account = await db.get(TradingAccount, id_or_login)
    if account is not None:
        return account
    matches = (await db.scalars(select(TradingAccount).where(
        TradingAccount.mt5_login == id_or_login.strip(),
    ).limit(2))).all()
    if len(matches) > 1:
        raise HTTPException(409, "MT5 login is ambiguous. Use the trading account ID.")
    return matches[0] if matches else None


async def mt5_server_identity(db, settings, server, mode):
    """Resolve reserved names even if their directory route is temporarily unavailable."""
    aliases_by_server = {}
    profiles = {}
    for row in await directory_rows(db):
        key = row["server"].lower()
        aliases_by_server.setdefault(key, set()).update(server_names(row["server"], row["aliases"]))
        if row["account_mode"] == mode:
            profiles[key] = row["profile_id"]
    for canonical in configured_servers(settings):
        key = canonical.lower()
        aliases = [name for name, target in settings.mt5_monitor_server_aliases.items() if target == canonical]
        aliases_by_server.setdefault(key, set()).update(server_names(canonical, aliases))
        if settings.mt5_monitor_native_server_modes.get(canonical) in (None, mode):
            profile = settings.mt5_monitor_profile_by_server.get(canonical, settings.mt5_monitor_profile_id)
            profiles.setdefault(key, profile)
    matches = [(names, profiles.get(key)) for key, names in aliases_by_server.items() if server.lower() in names]
    if len(matches) > 1:
        raise HTTPException(409, "Conflicting canonical MT5 server names")
    return matches[0] if matches else ({server.lower()}, None)


async def find_mt5_account(db, login, server_names, *, account_id=None, lock=True):
    query = select(TradingAccount).where(
        func.ltrim(TradingAccount.mt5_login, "0") == login.lstrip("0"),
        func.lower(TradingAccount.mt5_server).in_(server_names),
    ).order_by(TradingAccount.id).limit(2)
    matches = (await db.scalars(query.with_for_update() if lock else query)).all()
    if len(matches) > 1:
        raise HTTPException(409, "Conflicting canonical MT5 accounts")
    account = matches[0] if matches else None
    return account if account_id is None or (account and account.id == account_id) else None


def new_monitor_account(row, profile_id, currency, is_demo, *, account_id=None):
    _, _, digest_key = generate_account_api_key()
    return TradingAccount(
        id=account_id,
        profile_id=profile_id,
        platform="MT5",
        name=row["name"],
        mt5_login=row["login"],
        mt5_server=row["server"],
        currency=currency,
        is_demo=is_demo,
        currency_divisor=100 if currency == "USC" else 1,
        account_type="STANDARD_CENT" if currency == "USC" else "UNKNOWN",
        api_key_prefix="monitor-only",
        api_key_hash=digest_key,
    )
