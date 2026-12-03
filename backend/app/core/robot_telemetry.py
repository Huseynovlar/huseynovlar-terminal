"""Canonical EA snapshots. Arrival time must never make cached EA data fresh."""

from __future__ import annotations

import math
from datetime import UTC, datetime
from typing import Any

from app.core.symbols import canonical_asset_code

ZONE_ALIASES = {
    "sell": ("sell", "sell_zone", "bb_upper", "upper_band"),
    "fair": ("fair", "fair_price", "vwap"),
    "mean": ("mean", "bb_mid", "vwap"),
    "buy": ("buy", "buy_zone", "bb_lower", "lower_band"),
    "buy_trig": ("buy_trig", "buy_trigger"),
    "sell_trig": ("sell_trig", "sell_trigger"),
}


def telemetry_time(state: dict[str, Any]) -> datetime | None:
    for key in ("updated_at_msc", "updated_at_utc"):
        value = state.get(key)
        if value in (None, "", 0):
            continue
        try:
            if key.endswith("msc"):
                return datetime.fromtimestamp(float(value) / 1000, UTC)
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
        except (ValueError, TypeError, OverflowError):
            continue
    return None


def finite_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool) or value == "":
        return None
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def normalize_telemetry(state: dict[str, Any], symbol: str, currency: str) -> dict[str, Any]:
    result = dict(state)
    nested = state.get("telemetry")
    fields = {**state, **(nested if isinstance(nested, dict) else {})}
    zones = fields.get("zones")
    sources = [zones if isinstance(zones, dict) else {}, fields]
    levels: dict[str, Any] = {}
    for target, aliases in ZONE_ALIASES.items():
        levels[target] = next(
            (n for source in sources for key in aliases if (n := finite_number(source.get(key))) is not None and n > 0),
            None,
        )
    if isinstance(zones, dict) and zones.get("bar_time"):
        levels["bar_time"] = zones["bar_time"]
    result["zones"] = levels
    result["broker_symbol"] = symbol
    result["canonical_symbol"] = canonical_asset_code(symbol)
    result["currency"] = currency
    # Formatting and USC -> USD happen once, on the server, for REST and WSS alike.
    money = {}
    for key in ("balance", "work_balance", "bank_balance", "day_pnl"):
        value = finite_number(fields.get(key))
        if value is None:
            money[key] = None
            continue
        signed = key == "day_pnl"
        sign = ("+" if value >= 0 else "-") if signed else ("-" if value < 0 else "")
        magnitude = abs(value)
        if currency.upper() == "USC":
            cents = f"{magnitude:,.2f}" if signed else f"{magnitude:,.2f}".rstrip("0").rstrip(".")
            money[key] = f"{sign}¢{cents} (${value / 100:,.2f})"
        elif currency.upper() == "USD":
            money[key] = f"{sign}${magnitude:,.2f}"
        else:
            money[key] = f"{sign}{magnitude:,.2f} {currency}"
    result["money_display"] = money
    return result
