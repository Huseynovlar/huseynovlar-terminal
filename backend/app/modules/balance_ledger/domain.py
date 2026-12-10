"""Exact native cash postings. A segment contains one account and one currency epoch."""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, localcontext
from itertools import groupby

DECIMAL_TEXT = re.compile(r"[+-]?[0-9]+(?:\.[0-9]+)?\Z")


def money(value: str | Decimal | int) -> Decimal:
    if type(value) not in (str, int, Decimal):
        raise ValueError("Provide an exact decimal")
    if isinstance(value, str) and (len(value) > 64 or not DECIMAL_TEXT.fullmatch(value)):
        raise ValueError("Invalid decimal text")
    amount = Decimal(value)
    if not amount.is_finite() or amount.as_tuple().exponent < -12 or amount.adjusted() >= 26:
        raise ValueError("Amount outside NUMERIC(38,12)")
    return amount


def add(left: Decimal, right: Decimal) -> Decimal:
    with localcontext() as ctx:
        ctx.prec = 80
        return money(left + right)


def usd(amount: Decimal, currency: str) -> Decimal | None:
    with localcontext() as ctx:
        ctx.prec = 80
        if currency == "USC":
            return amount / 100
        return amount if currency == "USD" else None


def classify(deal_type: int, entry_type: int, components: dict[str, Decimal | None]) -> tuple[str, Decimal | None]:
    if deal_type in (0, 1) and entry_type in (0, 1, 2, 3):
        total = Decimal(0)
        for key in ("profit", "commission", "swap", "fee"):
            value = components.get(key)
            if value is None:
                return "TRADE_EXECUTION", None
            total = add(total, value)
        return "TRADE_EXECUTION", total
    kind = {
        2: "BALANCE",
        3: "CREDIT",
        4: "CHARGE",
        5: "CORRECTION",
        6: "BONUS",
        7: "COMMISSION",
        8: "COMMISSION_DAILY",
        9: "COMMISSION_MONTHLY",
        10: "AGENT_DAILY",
        11: "AGENT_MONTHLY",
        12: "INTEREST",
        13: "BUY_CANCELED",
        14: "SELL_CANCELED",
        15: "DIVIDEND",
        16: "DIVIDEND_FRANKED",
        17: "TAX",
    }.get(deal_type, "UNKNOWN")
    if kind == "BALANCE" and all(components.get(k) == 0 for k in ("commission", "swap", "fee")):
        return kind, components.get("profit")
    # Semantics of credit, revisions and separate broker fees require corroboration.
    return kind, None


@dataclass(frozen=True)
class Posting:
    id: str
    time_msc: int
    delta: Decimal | None
    sequence: int | None = None


@dataclass(frozen=True)
class Boundary:
    event: Posting
    before: Decimal | None
    after: Decimal | None
    status: str


@dataclass(frozen=True)
class Projection:
    rows: list[Boundary]
    difference: Decimal | None
    status: str


def reconstruct(
    events: list[Posting], *, opening: Decimal | None, closing: Decimal | None, complete: bool
) -> Projection:
    """Anchors bound the entire segment strictly. Missing observations cannot verify interior points."""
    ordered = sorted(events, key=lambda e: (e.time_msc, e.sequence is None, e.sequence or 0, e.id))
    unknown = any(e.delta is None for e in ordered)
    total = Decimal(0)
    for e in ordered:
        if e.delta is not None:
            total = add(total, e.delta)
    difference = None
    if not unknown and opening is not None and closing is not None:
        difference = add(closing, add(opening, total).copy_negate())
    if difference:
        status = "MISMATCH"
    elif not complete or unknown:
        status = "UNVERIFIED"
    elif opening is None and closing is None:
        status = "UNAVAILABLE"
    elif difference == 0:
        status = "VERIFIED"
    else:
        status = "RECONSTRUCTED"
    if status not in ("VERIFIED", "RECONSTRUCTED"):
        return Projection([Boundary(e, None, None, status) for e in ordered], difference, status)
    balance = opening if opening is not None else add(closing, total.copy_negate())
    rows = []
    for _, group in groupby(ordered, key=lambda e: e.time_msc):
        items = list(group)
        sequences = {e.sequence for e in items}
        ambiguous = len(items) > 1 and (None in sequences or len(sequences) != len(items))
        for event in items:
            after = add(balance, event.delta)
            rows.append(
                Boundary(event, None, None, "UNVERIFIED") if ambiguous else Boundary(event, balance, after, status)
            )
            balance = after
    return Projection(rows, difference, status)


@dataclass(frozen=True)
class TransferLeg:
    account: str
    currency: str
    amount: Decimal
    counterparty: str | None
    confirmed_reference: str | None
    fee: Decimal | None = None


def external_flow(leg: TransferLeg, scope: set[str]) -> Decimal:
    if leg.account not in scope or (leg.confirmed_reference and leg.counterparty in scope):
        return Decimal(0)
    return leg.amount


def historical_usd(amount: Decimal, currency: str, event_msc: int, quote: dict | None) -> Decimal | None:
    native = usd(amount, currency)
    if native is not None or not quote:
        return native
    if (
        not quote.get("source")
        or quote.get("booked_for_msc") != event_msc
        or not isinstance(quote.get("as_of_msc"), int)
        or not isinstance(quote.get("valid_until_msc"), int)
        or not (0 < quote["as_of_msc"] <= event_msc <= quote["valid_until_msc"])
    ):
        return None
    try:
        rate = money(quote.get("rate"))
    except ValueError:
        return None
    if rate <= 0:
        return None
    if quote.get("base") == currency and quote.get("quote") == "USD":
        with localcontext() as ctx:
            ctx.prec = 80
            return amount * rate
    return None

def report_usd(native, currency, event_msc, quote=None):
    """Historical display value. The wire amount remains separately available."""
    converted = historical_usd(Decimal(str(native)), currency, event_msc, quote)
    return float(converted) if converted is not None else None


def event_usd(row, accounts, native):
    account = accounts.get(row.account_id)
    currency = getattr(row, "currency_snapshot", "") or (account.currency if account else "")
    return report_usd(native, currency, row.time_msc, getattr(row, "_statement_quote", None))


def total_usd(values):
    total = 0.0
    for value in values:
        if value is None:
            return None
        total += value
    return round(total, 2)


def deal_usd(deal, accounts):
    return event_usd(deal, accounts, deal.profit + deal.commission + deal.swap + deal.fee)
