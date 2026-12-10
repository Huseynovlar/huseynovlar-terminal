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


async def effective_accounts(db):
    """Extend the installation list only for a registered account created without a Bridge credential."""
    from sqlalchemy import case, select

    from app.db.models import TradingAccount
    from app.modules.mt5_monitor.schema_v1 import connections

    scope = allowed_accounts()
    settings = get_settings()
    if settings.mt5_monitor_enabled and settings.balance_ledger_enabled:
        profiles = settings.mt5_monitor_profile_by_server
        profile = (case(profiles, value=connections.c.server, else_=settings.mt5_monitor_profile_id)
                   if profiles else settings.mt5_monitor_profile_id)
        ids = await db.scalars(
            select(TradingAccount.id)
            .join(connections, connections.c.account_id == TradingAccount.id)
            .where(
                TradingAccount.api_key_prefix == "monitor-only",
                TradingAccount.mt5_login == connections.c.login,
                TradingAccount.mt5_server == connections.c.server,
                TradingAccount.profile_id == profile,
                TradingAccount.platform == "MT5",
            )
        )
        scope.update(ids)
    return scope


async def capture_registered(db, account_id):
    if capture(account_id):
        return True
    settings = get_settings()
    return (
        settings.balance_ledger_enabled and settings.mt5_monitor_enabled and account_id in await effective_accounts(db)
    )
