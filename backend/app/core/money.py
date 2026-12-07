"""Exact USC -> USD and live-only FX account currency conversion helpers."""

from __future__ import annotations

import logging
import time
from decimal import ROUND_DOWN, ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any

logger = logging.getLogger(__name__)

_CENT_QUANT = Decimal("0.01")
_HUNDRED = Decimal("100")
_DIRECT_USD_BASES = frozenset({"EUR", "GBP", "AUD", "NZD"})
_INVERSE_USD_QUOTES = frozenset({"JPY", "CHF", "CAD", "TRY", "AED", "SGD", "HKD", "PLN", "MXN", "ZAR"})
_CENT_CURRENCY_TO_BASE = {"USC": "USD", "EUC": "EUR", "GBC": "GBP"}
_FX_PROVIDERS = ("mt5", "tiingo", "twelvedata", "finnhub", "polygon", "yahoo")
_MISSING_FX_LOGGED_AT: dict[str, float] = {}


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
    ccy = (currency or "").strip().upper()
    if ccy == "USC":
        return True
    return ccy in ("", "USD") and divisor is not None and abs(float(divisor) - 100.0) < 1e-6


def _extract_quote_mid(quote: dict[str, Any] | None) -> float | None:
    if not isinstance(quote, dict):
        return None
    bid = quote.get("bid")
    ask = quote.get("ask")
    last = quote.get("last") or quote.get("price") or quote.get("mid")
    try:
        b = float(bid) if bid is not None else 0.0
        a = float(ask) if ask is not None else 0.0
        if b > 0 and a > 0:
            return (b + a) / 2.0
        if b > 0:
            return b
        if a > 0:
            return a
        if last is not None and float(last) > 0:
            return float(last)
    except (ValueError, TypeError):
        return None
    return None


def _lookup_live_pair_rate(pair: str) -> Decimal | None:
    """Query ONLY live in-memory market_ws_hub quotes for an FX pair. Never returns static fallbacks."""
    try:
        from app.core.market_ws_hub import market_ws_hub
    except Exception:
        return None

    prev_mid = getattr(market_ws_hub, "_prev_mid", None)
    if isinstance(prev_mid, dict):
        val = prev_mid.get(pair)
        if val is not None and float(val) > 0:
            return to_decimal(val)

    for prov in _FX_PROVIDERS:
        q = market_ws_hub.get_latest_quote(prov, pair)
        px = _extract_quote_mid(q)
        if px is not None and px > 0:
            return to_decimal(px)

    return None


def get_live_fx_rate_to_usd(currency: str | None) -> Decimal | None:
    """Return the live FX multiplier to convert 1 unit of base currency into USD.

    Strictly live-only: returns Decimal('1') for USD/USC/stablecoins, live feed rate
    for EUR/GBP/etc., and None if no live market quote is currently available.
    """
    ccy = (currency or "USD").strip().upper()
    base = _CENT_CURRENCY_TO_BASE.get(ccy, ccy)
    if base in ("", "USD", "USDT", "USDC"):
        return Decimal("1")

    if base in _DIRECT_USD_BASES:
        rate = _lookup_live_pair_rate(f"{base}USD")
        if rate is not None and rate > 0:
            return rate
    elif base in _INVERSE_USD_QUOTES:
        inv = _lookup_live_pair_rate(f"USD{base}")
        if inv is not None and inv > 0:
            return Decimal("1") / inv
    else:
        direct = _lookup_live_pair_rate(f"{base}USD")
        if direct is not None and direct > 0:
            return direct
        inv = _lookup_live_pair_rate(f"USD{base}")
        if inv is not None and inv > 0:
            return Decimal("1") / inv

    now = time.monotonic()
    last_warn = _MISSING_FX_LOGGED_AT.get(base, 0.0)
    if now - last_warn >= 300.0:
        _MISSING_FX_LOGGED_AT[base] = now
        logger.warning("Live FX quote unavailable for %s/USD; skipping static fallback", base)
    return None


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
    fx_rate: float | Decimal | None = None,
) -> float:
    """Convert raw account balance/equity/PnL to USD using exact cent truncation & live-only FX.

    For USC accounts: divide by exact Decimal('100') and truncate toward zero (ROUND_DOWN)
    so 4305.xx USC always equals $43.05.
    For non-USD currencies (EUR/GBP/etc.): apply live FX rate from market_ws_hub (no static fallback).
    """
    d = to_decimal(raw_amount)
    q = Decimal("1").scaleb(-decimals)
    if is_usc_account(currency, divisor):
        return float((d / _HUNDRED).quantize(q, rounding=ROUND_DOWN))

    ccy = (currency or "USD").strip().upper()
    is_cent = ccy in _CENT_CURRENCY_TO_BASE
    div = _HUNDRED if is_cent else to_decimal(divisor if divisor and float(divisor) > 0 else 1.0)
    base_amount = d / div

    rate = to_decimal(fx_rate) if fx_rate is not None else get_live_fx_rate_to_usd(ccy)
    if rate is not None and rate > 0:
        base_amount = base_amount * rate

    rounding = ROUND_DOWN if is_cent else ROUND_HALF_UP
    return float(base_amount.quantize(q, rounding=rounding))


def sum_accounts_usd(accounts: list[Any], attr: str) -> float:
    """Sum a monetary field across TradingAccount rows using exact USC truncation & live-only FX."""
    total = Decimal("0")
    for a in accounts:
        raw = getattr(a, attr, 0.0) or 0.0
        currency = getattr(a, "currency", None)
        divisor = getattr(a, "currency_divisor", None)
        if is_usc_account(currency, divisor):
            total += usc_to_usd_decimal(raw)
        else:
            ccy = (currency or "USD").strip().upper()
            is_cent = ccy in _CENT_CURRENCY_TO_BASE
            div = _HUNDRED if is_cent else to_decimal(divisor if divisor and float(divisor) > 0 else 1.0)
            amt = to_decimal(raw) / div
            rate = get_live_fx_rate_to_usd(ccy)
            if rate is not None and rate > 0:
                amt = amt * rate
            rounding = ROUND_DOWN if is_cent else ROUND_HALF_UP
            total += amt.quantize(_CENT_QUANT, rounding=rounding)
    return float(total.quantize(_CENT_QUANT, rounding=ROUND_DOWN))
