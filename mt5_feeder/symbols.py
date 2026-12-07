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
    "BTCUSD": ("BTCUSD", "XBTUSD"),
    "BTCUSDT": ("BTCUSDT", "XBTUSDT"),
    "BTCUSDC": ("BTCUSDC", "XBTUSDC"),
    "ETHUSD": ("ETHUSD",),
    "ETHUSDT": ("ETHUSDT",),
    "ETHUSDC": ("ETHUSDC",),
    "SOLUSD": ("SOLUSD",),
    "SOLUSDT": ("SOLUSDT",),
    "SOLUSDC": ("SOLUSDC",),
    "BNBUSD": ("BNBUSD",),
    "BNBUSDT": ("BNBUSDT",),
    "BNBUSDC": ("BNBUSDC",),
    "XRPUSD": ("XRPUSD",),
    "XRPUSDT": ("XRPUSDT",),
    "XRPUSDC": ("XRPUSDC",),
    "ADAUSD": ("ADAUSD",),
    "ADAUSDT": ("ADAUSDT",),
    "ADAUSDC": ("ADAUSDC",),
    "DOGEUSD": ("DOGEUSD",),
    "DOGEUSDT": ("DOGEUSDT",),
    "DOGEUSDC": ("DOGEUSDC",),
    "LTCUSD": ("LTCUSD",),
    "LTCUSDT": ("LTCUSDT",),
    "LTCUSDC": ("LTCUSDC",),
    "TONUSD": ("TONUSD",),
    "TONUSDT": ("TONUSDT",),
    "TONUSDC": ("TONUSDC",),
    "AVAXUSD": ("AVAXUSD",),
    "AVAXUSDT": ("AVAXUSDT",),
    "AVAXUSDC": ("AVAXUSDC",),
    "LINKUSD": ("LINKUSD",),
    "LINKUSDT": ("LINKUSDT",),
    "LINKUSDC": ("LINKUSDC",),
    "DOTUSD": ("DOTUSD",),
    "DOTUSDT": ("DOTUSDT",),
    "DOTUSDC": ("DOTUSDC",),
    "SUIUSD": ("SUIUSD",),
    "SUIUSDT": ("SUIUSDT",),
    "SUIUSDC": ("SUIUSDC",),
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

    # Strip uppercase single-letter broker suffix ONLY when the stem is a known canonical/forex base.
    # Known crypto USDC pairs (BTCUSDC, SOLUSDC, ...) already matched _ALIAS_TO_CANONICAL above,
    # while FX/metal uppercase cent symbols (EURUSDC -> EURUSD, XAUUSDC -> XAUUSD) still normalize.
    if len(up) >= 4 and up[-1] in suffix_chars_upper:
        stem = up[:-1]
        if stem in _KNOWN_BASES:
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


# ---------------------------------------------------------------------------
# Protocol V2: Raw Instrument Registry, Deterministic Identity & Collisions
# ---------------------------------------------------------------------------

from dataclasses import dataclass, field


def make_instrument_id(
    provider_id: str,
    server_id: str,
    account_type: str,
    broker_symbol: str,
) -> str:
    """Build a deterministic, restart-stable instrument identity from exact raw broker metadata.

    Identity is keyed on (provider_id, server_id, account_type, exact raw broker_symbol),
    never on lossy canonical ticker aliases.
    """
    prov = (provider_id or "mt5_exness").strip()
    srv = (server_id or "default").strip()
    acct = (account_type or "standard").strip()
    sym = broker_symbol.strip()
    return f"{prov}:{srv}:{acct}:{sym}"


def _opt_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _opt_finite_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _opt_bool(val: Any) -> bool | None:
    if val is None:
        return None
    if isinstance(val, bool):
        return val
    return None


def _extract_chart_mode(raw_val: Any) -> str | None:
    """Map MT5 SYMBOL_CHART_MODE (0=BID, 1=LAST) or explicit string to 'BID'|'LAST'|None."""
    if raw_val is None:
        return None
    if isinstance(raw_val, str):
        up = raw_val.strip().upper()
        if up in ("BID", "LAST"):
            return up
        return None
    if isinstance(raw_val, int) and not isinstance(raw_val, bool):
        if raw_val == 0:
            return "BID"
        if raw_val == 1:
            return "LAST"
    return None


def _infer_asset_class_from_path(raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    head = raw_path.split("\\")[0].split("/")[0].strip().lower()
    if not head:
        return None
    if "forex" in head or "fx" in head:
        return "forex"
    if "metal" in head:
        return "metal"
    if "crypto" in head:
        return "crypto"
    if "ind" in head or "indices" in head:
        return "index"
    if "energ" in head or "oil" in head or "commod" in head:
        return "commodity"
    if "stock" in head or "equit" in head or "share" in head:
        return "equity"
    return head


def _get_field(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


@dataclass(frozen=True)
class InstrumentRecord:
    """Immutable metadata entry for a single raw broker instrument."""

    instrument_id: str
    provider_id: str
    broker_symbol: str
    canonical_symbol: str
    server_id: str
    account_type: str
    asset_class: str | None = None
    digits: int | None = None
    point: float | None = None
    tick_size: float | None = None
    contract_size: float | None = None
    chart_mode: str | None = None
    depth_available: bool | None = None
    session_timezone: str | None = None
    subscription_delayed: bool | None = None
    selected: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "instrument_id": self.instrument_id,
            "provider_id": self.provider_id,
            "broker_symbol": self.broker_symbol,
            "canonical_symbol": self.canonical_symbol,
            "server_id": self.server_id,
            "account_type": self.account_type,
            "asset_class": self.asset_class,
            "digits": self.digits,
            "point": self.point,
            "tick_size": self.tick_size,
            "contract_size": self.contract_size,
            "chart_mode": self.chart_mode,
            "depth_available": self.depth_available,
            "session_timezone": self.session_timezone,
            "subscription_delayed": self.subscription_delayed,
            "selected": self.selected,
        }


@dataclass(frozen=True)
class CatalogCollision:
    """Explicit collision record when multiple distinct raw broker symbols map to one canonical alias."""

    canonical_symbol: str
    broker_symbols: tuple[str, ...]
    instrument_ids: tuple[str, ...]
    chosen_broker_symbol: str
    reason: str = "multiple_raw_symbols_same_canonical_alias"

    def to_dict(self) -> dict[str, Any]:
        return {
            "canonical_symbol": self.canonical_symbol,
            "broker_symbols": list(self.broker_symbols),
            "instrument_ids": list(self.instrument_ids),
            "chosen_broker_symbol": self.chosen_broker_symbol,
            "reason": self.reason,
        }


@dataclass
class InstrumentCatalog:
    """Raw broker instrument catalog preserving every symbol without silent collision loss."""

    provider_id: str = "mt5_exness"
    server_id: str = "default"
    account_type: str = "standard"
    revision: int = 1
    entries: dict[str, InstrumentRecord] = field(default_factory=dict)
    by_broker_symbol: dict[str, InstrumentRecord] = field(default_factory=dict)
    alias_map: dict[str, str] = field(default_factory=dict)
    collisions: list[CatalogCollision] = field(default_factory=list)
    subscription_failures: list[str] = field(default_factory=list)
    discovered_new_symbols: list[str] = field(default_factory=list)

    @property
    def raw_count(self) -> int:
        return len(self.entries)

    @property
    def selected_count(self) -> int:
        return sum(1 for rec in self.entries.values() if rec.selected)

    @property
    def collision_count(self) -> int:
        return len(self.collisions)

    def get_by_broker_symbol(self, broker_symbol: str) -> InstrumentRecord | None:
        return self.by_broker_symbol.get(broker_symbol)

    def get_by_canonical(self, canonical_symbol: str) -> InstrumentRecord | None:
        broker_sym = self.alias_map.get(canonical_symbol)
        if not broker_sym:
            return None
        return self.by_broker_symbol.get(broker_sym)

    def diff_against(self, previous: InstrumentCatalog | None) -> tuple[list[str], list[str]]:
        """Return (added_broker_symbols, removed_broker_symbols) relative to a prior catalog snapshot."""
        if previous is None:
            return sorted(self.by_broker_symbol.keys()), []
        prev_syms = set(previous.by_broker_symbol.keys())
        curr_syms = set(self.by_broker_symbol.keys())
        return sorted(curr_syms - prev_syms), sorted(prev_syms - curr_syms)

    @classmethod
    def build(
        cls,
        raw_symbols: Iterable[Any],
        *,
        provider_id: str = "mt5_exness",
        server_id: str = "default",
        account_type: str = "standard",
        strip_suffixes: tuple[str, ...] = ("m", "c"),
        selected_symbols: Iterable[str] | None = None,
        subscription_failures: Iterable[str] = (),
        revision: int = 1,
        previous: InstrumentCatalog | None = None,
    ) -> InstrumentCatalog:
        """Build a deterministic raw catalog from broker symbol names or MT5 SymbolInfo objects/dicts.

        Preserves all raw symbols (358+ without artificial cap), constructs a deterministic
        canonical alias map for legacy V1 consumers, and records every alias collision explicitly.
        """
        selected_set = set(selected_symbols) if selected_symbols is not None else None
        entries: dict[str, InstrumentRecord] = {}
        by_broker: dict[str, InstrumentRecord] = {}
        by_canonical: dict[str, list[InstrumentRecord]] = {}

        for item in raw_symbols:
            if isinstance(item, str):
                broker_sym = item.strip()
                if not broker_sym or broker_sym in by_broker:
                    continue
                canon = normalize_broker_symbol(broker_sym, strip_suffixes=strip_suffixes) or broker_sym.upper()
                inst_id = make_instrument_id(provider_id, server_id, account_type, broker_sym)
                rec = InstrumentRecord(
                    instrument_id=inst_id,
                    provider_id=provider_id,
                    broker_symbol=broker_sym,
                    canonical_symbol=canon,
                    server_id=server_id,
                    account_type=account_type,
                    selected=(broker_sym in selected_set) if selected_set is not None else False,
                )
            else:
                raw_name = _get_field(item, "name") or _get_field(item, "broker_symbol") or ""
                broker_sym = str(raw_name).strip()
                if not broker_sym or broker_sym in by_broker:
                    continue
                canon = normalize_broker_symbol(broker_sym, strip_suffixes=strip_suffixes) or broker_sym.upper()
                inst_id = make_instrument_id(provider_id, server_id, account_type, broker_sym)
                raw_path = _get_field(item, "path")
                explicit_asset_class = _get_field(item, "asset_class")
                asset_class = (
                    str(explicit_asset_class)
                    if explicit_asset_class
                    else _infer_asset_class_from_path(str(raw_path) if raw_path else None)
                )
                tick_size = _opt_finite_float(_get_field(item, "trade_tick_size"))
                if tick_size is None:
                    tick_size = _opt_finite_float(_get_field(item, "tick_size"))
                contract_size = _opt_finite_float(_get_field(item, "trade_contract_size"))
                if contract_size is None:
                    contract_size = _opt_finite_float(_get_field(item, "contract_size"))
                chart_mode = _extract_chart_mode(_get_field(item, "chart_mode"))
                depth_avail = _opt_bool(_get_field(item, "depth_available"))
                sub_delayed = _opt_bool(_get_field(item, "subscription_delayed"))
                session_tz = _get_field(item, "session_timezone")
                if selected_set is not None:
                    is_selected = broker_sym in selected_set
                else:
                    is_selected = bool(_get_field(item, "select", _get_field(item, "selected", False)))
                rec = InstrumentRecord(
                    instrument_id=inst_id,
                    provider_id=provider_id,
                    broker_symbol=broker_sym,
                    canonical_symbol=canon,
                    server_id=server_id,
                    account_type=account_type,
                    asset_class=asset_class,
                    digits=_opt_int(_get_field(item, "digits")),
                    point=_opt_finite_float(_get_field(item, "point")),
                    tick_size=tick_size,
                    contract_size=contract_size,
                    chart_mode=chart_mode,
                    depth_available=depth_avail,
                    session_timezone=str(session_tz) if session_tz else None,
                    subscription_delayed=sub_delayed,
                    selected=is_selected,
                )

            entries[rec.instrument_id] = rec
            by_broker[rec.broker_symbol] = rec
            by_canonical.setdefault(rec.canonical_symbol, []).append(rec)

        # Build deterministic alias map and collision report
        suffix_rank = {suf: idx + 1 for idx, suf in enumerate(strip_suffixes)}

        def _candidate_rank(rec: InstrumentRecord, canon: str) -> tuple[int, int, int, str]:
            sym = rec.broker_symbol
            if sym == canon:
                return (0, 0, len(sym), sym)
            if sym.upper() == canon:
                return (0, 1, len(sym), sym)
            # Preferred configured suffix directly on canonical or primary alias
            for suf, rank in suffix_rank.items():
                if sym == f"{canon}{suf}":
                    return (1, rank, len(sym), sym)
            aliases = CANONICAL_ALIAS_FAMILIES.get(canon, (canon,))
            for a_idx, alias in enumerate(aliases):
                if sym == alias or sym.upper() == alias:
                    return (2, a_idx, len(sym), sym)
                for suf, rank in suffix_rank.items():
                    if sym == f"{alias}{suf}":
                        return (3, a_idx * 10 + rank, len(sym), sym)
            return (4, 0, len(sym), sym)

        alias_map: dict[str, str] = {}
        collisions: list[CatalogCollision] = []
        for canon in sorted(by_canonical.keys()):
            group = sorted(by_canonical[canon], key=lambda r: _candidate_rank(r, canon))
            chosen = group[0]
            alias_map[canon] = chosen.broker_symbol
            if len(group) > 1:
                collisions.append(
                    CatalogCollision(
                        canonical_symbol=canon,
                        broker_symbols=tuple(r.broker_symbol for r in group),
                        instrument_ids=tuple(r.instrument_id for r in group),
                        chosen_broker_symbol=chosen.broker_symbol,
                    )
                )

        catalog = cls(
            provider_id=provider_id,
            server_id=server_id,
            account_type=account_type,
            revision=revision,
            entries=entries,
            by_broker_symbol=by_broker,
            alias_map=alias_map,
            collisions=collisions,
            subscription_failures=sorted(set(subscription_failures)),
        )
        if previous is not None:
            added, _ = catalog.diff_against(previous)
            catalog.discovered_new_symbols = added
        return catalog

    def to_snapshot_payload(self) -> dict[str, Any]:
        return {
            "catalog_revision": self.revision,
            "provider_id": self.provider_id,
            "server_id": self.server_id,
            "account_type": self.account_type,
            "raw_count": self.raw_count,
            "selected_count": self.selected_count,
            "collision_count": self.collision_count,
            "subscription_failures": list(self.subscription_failures),
            "discovered_new_symbols": list(self.discovered_new_symbols),
            "entries": [self.entries[k].to_dict() for k in sorted(self.entries.keys())],
            "collisions": [c.to_dict() for c in self.collisions],
        }

