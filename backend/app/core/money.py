"""Exact USC -> USD and account currency conversion helpers."""

from __future__ import annotations

from decimal import ROUND_DOWN, ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any

_CENT_QUANT = Decimal("0.01")
_HUNDRED = Decimal("100")


def to_decimal(value: float | int | str | Decimal | None) -> Decimal:
    if value is None:
        return Decimal("0")
    if isinstance(value, Decimal):
        return value
    try:
        d = Decimal(str(value))
        return d if d.is_finite() else Decimal("0")
    except (InvalidOperation, ValueError, TypeError):
        return Decimal("0")


def is_usc_account(currency: str | None, divisor: float | None = None) -> bool:
    if (currency or "").strip().upper() == "USC":
        return True
    return divisor is not None and abs(float(divisor) - 100.0) < 1e-6


def usc_to_usd_decimal(raw_usc: float | int | str | Decimal | None) -> Decimal:
    """Exact USC -> USD conversion via Decimal('100') truncated toward zero to 2 dp.

    4305.00..4305.99 USC -> Decimal('43.05'), never $43.06.
    """
    return (to_decimal(raw_usc) / _HUNDRED).quantize(_CENT_QUANT, rounding=ROUND_DOWN)


def account_amount_to_usd(
    raw_amount: float | int | str | Decimal | None,
    currency: str | None = None,
    divisor: float | None = None,
    *,
    decimals: int = 2,
) -> float:
    """Convert raw account balance/equity/PnL to USD.

    For USC accounts: divide by exact Decimal('100') and truncate toward zero (ROUND_DOWN)
    so 4305.xx USC always equals $43.05.
    """
    d = to_decimal(raw_amount)
    q = Decimal("1").scaleb(-decimals)
    if is_usc_account(currency, divisor):
        return float((d / _HUNDRED).quantize(q, rounding=ROUND_DOWN))
    div = to_decimal(divisor if divisor and float(divisor) > 0 else 1.0)
    return float((d / div).quantize(q, rounding=ROUND_HALF_UP))


def sum_accounts_usd(accounts: list[Any], attr: str) -> float:
    """Sum a monetary field across TradingAccount rows using exact USC -> USD truncation."""
    total = Decimal("0")
    for a in accounts:
        raw = getattr(a, attr, 0.0) or 0.0
        currency = getattr(a, "currency", None)
        divisor = getattr(a, "currency_divisor", None)
        if is_usc_account(currency, divisor):
            total += usc_to_usd_decimal(raw)
        else:
            div = to_decimal(divisor if divisor and float(divisor) > 0 else 1.0)
            total += (to_decimal(raw) / div).quantize(_CENT_QUANT, rounding=ROUND_HALF_UP)
    return float(total.quantize(_CENT_QUANT, rounding=ROUND_DOWN))
