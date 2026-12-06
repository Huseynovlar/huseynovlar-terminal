"""Canonical EA snapshots. Arrival time must never make cached EA data fresh."""

from __future__ import annotations

import math
from datetime import UTC, datetime
from typing import Any

from app.core.money import usc_to_usd_decimal
from app.core.symbols import canonical_asset_code

ZONE_ALIASES = {
    "sell": ("sell", "sell_zone", "bb_upper", "upper_band", "sellZone"),
    "fair": ("fair", "fair_price", "fairValue", "vwap"),
    "mean": ("mean", "vwap", "bb_mid", "meanPrice"),
    "buy": ("buy", "buy_zone", "bb_lower", "lower_band", "buyZone"),
    "buy_trig": ("buy_trig", "buy_trigger", "buyTrigger"),
    "sell_trig": ("sell_trig", "sell_trigger", "sellTrigger"),
}


def _parse_ts(value: Any, *, is_msc: bool = False) -> datetime | None:
    if value in (None, "", 0):
        return None
    try:
        if isinstance(value, (int, float)):
            num = float(value)
            if not math.isfinite(num) or num <= 0:
                return None
            if is_msc or num >= 10_000_000_000:
                return datetime.fromtimestamp(num / 1000.0, UTC)
            return datetime.fromtimestamp(num, UTC)
        s = str(value).strip()
        if not s:
            return None
        if s.isdigit():
            num = float(s)
            if num <= 0:
                return None
            return datetime.fromtimestamp(num / 1000.0 if (is_msc or num >= 10_000_000_000) else num, UTC)
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    except (ValueError, TypeError, OverflowError):
        return None


def telemetry_time(state: dict[str, Any]) -> datetime | None:
    for key in ("updated_at_msc", "updated_at_utc"):
        dt = _parse_ts(state.get(key), is_msc=key.endswith("msc"))
        if dt is not None:
            return dt
    return None


def ea_snapshot_time(state: dict[str, Any]) -> datetime | None:
    """Return the EA's own internal snapshot timestamp (never bridge arrival time)."""
    nested = state.get("telemetry")
    tel = nested if isinstance(nested, dict) else {}
    zones = state.get("zones") or tel.get("zones")
    zones_dict = zones if isinstance(zones, dict) else {}
    candidates = [
        (tel.get("ea_timestamp_msc"), True),
        (tel.get("ea_timestamp"), False),
        (tel.get("file_mtime"), False),
        (tel.get("updated_at_msc"), True),
        (tel.get("updated_at_utc"), False),
        (state.get("ea_timestamp_msc"), True),
        (state.get("ea_timestamp"), False),
        (state.get("file_mtime"), False),
        (zones_dict.get("bar_time"), False),
        (tel.get("bar_time"), False),
        (state.get("bar_time"), False),
        (state.get("updated_at_msc"), True),
        (state.get("updated_at_utc"), False),
    ]
    for raw, is_msc in candidates:
        dt = _parse_ts(raw, is_msc=is_msc)
        if dt is not None:
            return dt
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
    ea_dt = ea_snapshot_time(result)
    if ea_dt is not None:
        ea_msc = int(ea_dt.timestamp() * 1000)
        ea_dt_ms = datetime.fromtimestamp(ea_msc / 1000.0, UTC)
        result["ea_timestamp_utc"] = ea_dt_ms.isoformat()
        result["ea_timestamp_msc"] = ea_msc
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
            usd_dec = usc_to_usd_decimal(value)
            usd_str = f"-${abs(usd_dec):,.2f}" if usd_dec < 0 else f"${usd_dec:,.2f}"
            money[key] = f"{sign}¢{cents} ({usd_str})"
        elif currency.upper() == "USD":
            money[key] = f"{sign}${magnitude:,.2f}"
        else:
            money[key] = f"{sign}{magnitude:,.2f} {currency}"
    result["money_display"] = money
    return result
