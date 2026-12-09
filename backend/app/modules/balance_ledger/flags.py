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
        and (bool(allowed_accounts()) if account_id is None else account_id in allowed_accounts())
    )
