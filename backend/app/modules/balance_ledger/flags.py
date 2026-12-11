from app.core.config import get_settings


def allowed_accounts() -> set[str]:
    return {s.strip() for s in get_settings().balance_ledger_accounts.split(",") if s.strip()}


def capture(account_id: str | None) -> bool:
    return get_settings().balance_ledger_enabled and account_id in allowed_accounts()


def visible(account_id: str | None = None) -> bool:
    settings = get_settings()
    return (
        settings.balance_ledger_enabled
        and settings.balance_ledger_reads
        and (
            (bool(allowed_accounts()) or settings.mt5_monitor_enabled)
            if account_id is None
            else account_id in allowed_accounts()
        )
    )


async def effective_accounts(db, account_id=None):
    """Include canonical accounts enrolled by the Native or Legacy monitor."""
    from sqlalchemy import and_, func, or_, select

    from app.db.models import TradingAccount
    from app.modules.mt5_monitor.broker_directory import server_names
    from app.modules.mt5_monitor.schema_v1 import broker_directory, connections

    scope = allowed_accounts()
    settings = get_settings()
    if settings.mt5_monitor_enabled and settings.balance_ledger_enabled:
        statement = (
            select(TradingAccount.id, TradingAccount.profile_id, TradingAccount.mt5_server, TradingAccount.is_demo,
                   connections.c.server, connections.c.gateway_owner, connections.c.native_account_mode,
                   broker_directory.c.profile_id.label("directory_profile_id"), broker_directory.c.aliases)
            .join(connections, connections.c.account_id == TradingAccount.id)
            .outerjoin(broker_directory, and_(
                connections.c.gateway_owner == "NATIVE",
                broker_directory.c.server_key == func.lower(connections.c.server),
                broker_directory.c.server == connections.c.server,
                broker_directory.c.account_mode == connections.c.native_account_mode,
            ))
            .where(
                or_(TradingAccount.api_key_prefix == "monitor-only", connections.c.native_ledger_enrolled.is_(True)),
                func.ltrim(TradingAccount.mt5_login, "0") == func.ltrim(connections.c.login, "0"),
                TradingAccount.platform == "MT5",
            )
        )
        if account_id is not None:
            statement = statement.where(TradingAccount.id == account_id)
        rows = (await db.execute(statement)).mappings()
        for row in rows:
            profile = row["directory_profile_id"] or settings.mt5_monitor_profile_by_server.get(
                row["server"], settings.mt5_monitor_profile_id,
            )
            aliases = row["aliases"]
            if aliases is None:
                aliases = [alias for alias, target in settings.mt5_monitor_server_aliases.items()
                           if row["gateway_owner"] == "NATIVE" and target == row["server"]]
            if (row["profile_id"] == profile and row["mt5_server"].lower() in server_names(row["server"], aliases)
                    and (row["gateway_owner"] == "LEGACY" or row["is_demo"] == (row["native_account_mode"] == "DEMO"))):
                scope.add(row["id"])
    return scope


async def capture_registered(db, account_id):
    if capture(account_id):
        return True
    settings = get_settings()
    return (
        settings.balance_ledger_enabled and settings.mt5_monitor_enabled
        and account_id in await effective_accounts(db, account_id)
    )
