"""Symbol normalization, broker suffix auto-detection, and OHLCV sanitization for Read-Only MT5 Feeder."""

from __future__ import annotations

import math
import re
from collections.abc import Iterable
from typing import Any

# Default target symbols auto-selected in MT5 MarketWatch (no open charts required)
DEFAULT_TARGET_SYMBOLS: tuple[str, ...] = (
    # Indices
    "USTEC",
    "US500",
    "US30",
    "DE40",
    "UK100",
    "DXY",
    # Energy & Commodities
    "USOIL",
    "UKOIL",
    "NGAS",
    # Metals
    "XAUUSD",
    "XAGUSD",
    # Major & Cross Forex
    "EURUSD",
    "GBPUSD",
    "USDJPY",
    "USDCHF",
    "USDCAD",
    "AUDUSD",
    "NZDUSD",
    "EURJPY",
    "GBPJPY",
    "AUDJPY",
    "EURGBP",
    # Crypto (Broker CFDs)
    "BTCUSD",
    "ETHUSD",
    "SOLUSD",
    "BNBUSD",
    "XRPUSD",
    "ADAUSD",
    "DOGEUSD",
    "LTCUSD",
    "TONUSD",
    "AVAXUSD",
    "LINKUSD",
    "DOTUSD",
    "SUIUSD",
)

# Canonical alias map (broker raw names -> canonical Huseynovlar Terminal symbol)
CANONICAL_ALIAS_FAMILIES: dict[str, tuple[str, ...]] = {
    "USTEC": ("USTEC", "NAS100", "US100", "NDX", "USTECH", "USTECH100"),
    "US500": ("US500", "SPX500", "SP500", "SPX", "USA500"),
    "US30": ("US30", "DJ30", "WS30", "DJI", "USA30"),
    "DE40": ("DE40", "DE30", "GER40", "GER30", "DAX40", "DAX"),
    "UK100": ("UK100", "FTSE100", "FTSE"),
    "DXY": ("DXY", "USDX"),
    "USOIL": ("USOIL", "WTI", "XTIUSD", "USCRUDE", "CL"),
    "UKOIL": ("UKOIL", "BRENT", "XBRUSD", "UKBRENT"),
    "NGAS": ("NGAS", "XNGUSD", "NATGAS"),
    "XAUUSD": ("XAUUSD", "GOLD", "XAU"),
    "XAGUSD": ("XAGUSD", "SILVER", "XAG"),
    "BTCUSD": ("BTCUSD", "BTCUSDT", "BTCUSDC", "XBTUSD"),
    "ETHUSD": ("ETHUSD", "ETHUSDT", "ETHUSDC"),
    "SOLUSD": ("SOLUSD", "SOLUSDT", "SOLUSDC"),
    "BNBUSD": ("BNBUSD", "BNBUSDT"),
    "XRPUSD": ("XRPUSD", "XRPUSDT"),
    "ADAUSD": ("ADAUSD", "ADAUSDT"),
    "DOGEUSD": ("DOGEUSD", "DOGEUSDT"),
    "LTCUSD": ("LTCUSD", "LTCUSDT"),
    "TONUSD": ("TONUSD", "TONUSDT"),
    "AVAXUSD": ("AVAXUSD", "AVAXUSDT"),
    "LINKUSD": ("LINKUSD", "LINKUSDT"),
    "DOTUSD": ("DOTUSD", "DOTUSDT"),
    "SUIUSD": ("SUIUSD", "SUIUSDT"),
}

_ALIAS_TO_CANONICAL: dict[str, str] = {}
for _canon, _aliases in CANONICAL_ALIAS_FAMILIES.items():
    _ALIAS_TO_CANONICAL[_canon] = _canon
    for _alias in _aliases:
        _ALIAS_TO_CANONICAL[_alias.upper()] = _canon

_KNOWN_FOREX_SET: set[str] = {
    "EURUSD",
    "GBPUSD",
    "USDJPY",
    "USDCHF",
    "USDCAD",
    "AUDUSD",
    "NZDUSD",
    "EURJPY",
    "GBPJPY",
    "AUDJPY",
    "EURGBP",
    "EURAUD",
    "EURCHF",
    "CADJPY",
    "CHFJPY",
    "GBPAUD",
    "GBPCAD",
    "GBPCHF",
    "EURCAD",
    "EURNZD",
}

_KNOWN_BASES: set[str] = set(_ALIAS_TO_CANONICAL.keys()) | _KNOWN_FOREX_SET
_MULTI_SUFFIXES: tuple[str, ...] = ("MICRO", "ZERO", "CENT", "PRO", "RAW", "ECN")


def parse_strip_suffixes(raw: str | Iterable[str] | None) -> tuple[str, ...]:
    """Parse comma-separated or iterable broker suffixes (default: ('m', 'c'))."""
    if raw is None:
        return ("m", "c")
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.split(",") if p.strip()]
        return tuple(parts) if parts else ("m", "c")
    parts = [str(p).strip() for p in raw if str(p).strip()]
    return tuple(parts) if parts else ("m", "c")


def normalize_broker_symbol(raw: str | None, strip_suffixes: tuple[str, ...] = ("m", "c")) -> str:
    """Normalize a broker symbol (e.g. USTECm -> USTEC, USOILm -> USOIL, XNGUSDm -> NGAS, DE30m -> DE40)."""
    if not raw:
        return ""
    s = raw.strip()
    if not s:
        return ""

    suffix_chars_lower = {suf.lower() for suf in strip_suffixes if len(suf) == 1}
    suffix_chars_upper = {c.upper() for c in suffix_chars_lower} | {"M", "C", "Z"}

    # Strip explicit trailing lowercase broker account-type suffix (e.g. USTECm, XAUUSDc, XNGUSDm, DE30m)
    if len(s) >= 5 and s[-1].lower() in suffix_chars_lower and s[-1].islower() and s[:-1].isalnum():
        s = s[:-1]

    up = s.upper().replace(" ", "")
    if up in _ALIAS_TO_CANONICAL:
        return _ALIAS_TO_CANONICAL[up]

    # Strip dot/underscore/hash broker suffixes (.m, .pro, _i, #)
    up = re.sub(r"(\.[A-Z0-9]{1,4}|_[A-Z0-9]{1,3}|#+)$", "", up)
    if up in _ALIAS_TO_CANONICAL:
        return _ALIAS_TO_CANONICAL[up]

    # Strip multi-letter suffixes (PRO, RAW, ECN, CENT, MICRO, ZERO)
    for suf in _MULTI_SUFFIXES:
        if up.endswith(suf) and len(up) - len(suf) >= 3:
            cand = up[: -len(suf)]
            return _ALIAS_TO_CANONICAL.get(cand, cand)

    # Strip uppercase single-letter broker suffix (e.g. USTECM, USOILM, XNGUSDM, EURUSDC)
    if len(up) >= 4 and up[-1] in suffix_chars_upper:
        stem = up[:-1]
        if stem in _KNOWN_BASES or len(stem) >= 6:
            return _ALIAS_TO_CANONICAL.get(stem, stem)

    return _ALIAS_TO_CANONICAL.get(up, up)


def resolve_broker_symbols(
    available_symbols: Iterable[str],
    targets: Iterable[str] = DEFAULT_TARGET_SYMBOLS,
    strip_suffixes: tuple[str, ...] = ("m", "c"),
    extra_symbols: Iterable[str] = (),
) -> dict[str, str]:
    """Match canonical target symbols to actual broker MT5 symbol names.

    Returns `{canonical_symbol: broker_symbol}` preferring exact match, then `m`/`c` suffix match,
    then canonical alias match.
    """
    avail_list = [s.strip() for s in available_symbols if s and s.strip()]
    avail_set = set(avail_list)
    avail_upper_map: dict[str, str] = {}
    for sym in avail_list:
        avail_upper_map.setdefault(sym.upper(), sym)

    # Index available symbols by their normalized canonical name
    by_canonical: dict[str, list[str]] = {}
    for sym in avail_list:
        canon = normalize_broker_symbol(sym, strip_suffixes=strip_suffixes)
        if canon:
            by_canonical.setdefault(canon, []).append(sym)

    target_list: list[str] = []
    seen_targets: set[str] = set()
    for t in (*targets, *extra_symbols):
        c = normalize_broker_symbol(t, strip_suffixes=strip_suffixes)
        if c and c not in seen_targets:
            seen_targets.add(c)
            target_list.append(c)

    resolved: dict[str, str] = {}
    suffix_order = ("", *strip_suffixes, "m", "c", "M", "C")

    for canon in target_list:
        aliases = CANONICAL_ALIAS_FAMILIES.get(canon, (canon,))
        matched: str | None = None

        # 1. Direct exact / preferred suffix lookup across aliases
        for alias in aliases:
            for suf in suffix_order:
                cand = f"{alias}{suf}"
                if cand in avail_set:
                    matched = cand
                    break
                cand_up = avail_upper_map.get(cand.upper())
                if cand_up:
                    matched = cand_up
                    break
            if matched:
                break

        # 2. Fallback to any broker symbol that normalizes to this canonical symbol
        if not matched:
            candidates = by_canonical.get(canon) or []
            if candidates:
                candidates_sorted = sorted(candidates, key=lambda x: (len(x), x))
                matched = candidates_sorted[0]

        if matched:
            resolved[canon] = matched

    return resolved


def sanitize_ohlcv_bars(raw_bars: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Sanitize OHLCV bars to strictly positive prices, consistent H/L, and monotonic ascending UTC ms timestamps."""
    by_ts: dict[int, dict[str, Any]] = {}
    for bar in raw_bars:
        if not isinstance(bar, dict):
            continue
        raw_ts = bar.get("time_utc_ms")
        if raw_ts is None:
            raw_sec = bar.get("time")
            if raw_sec is None:
                continue
            try:
                ts_val = int(raw_sec)
                ts_ms = ts_val * 1000 if ts_val < 10_000_000_000 else ts_val
            except (TypeError, ValueError):
                continue
        else:
            try:
                ts_ms = int(raw_ts)
                if ts_ms < 10_000_000_000:
                    ts_ms *= 1000
            except (TypeError, ValueError):
                continue

        if ts_ms <= 0:
            continue
        try:
            o = float(bar["open"])
            h = float(bar["high"])
            lo = float(bar["low"])
            c = float(bar["close"])
            vol = float(bar.get("volume", bar.get("tick_volume", 0.0)) or 0.0)
        except (KeyError, TypeError, ValueError):
            continue

        if not all(math.isfinite(x) and x > 0 for x in (o, h, lo, c)):
            continue
        if not math.isfinite(vol) or vol < 0:
            vol = 0.0

        eff_high = max(h, o, c, lo)
        eff_low = min(lo, o, c, h)
        if eff_low <= 0 or eff_high < eff_low:
            continue

        by_ts[ts_ms] = {
            "time_utc_ms": ts_ms,
            "open": o,
            "high": eff_high,
            "low": eff_low,
            "close": c,
            "volume": vol,
        }

    return [by_ts[ts] for ts in sorted(by_ts.keys())]
