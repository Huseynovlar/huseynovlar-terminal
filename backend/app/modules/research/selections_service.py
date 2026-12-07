"""Unified selection_id, Market Explorer snapshot engine, and Watchlists/Workspaces service.

Guarantees that Table (/selections/{id}/members), Map (/maps/{selection_id}),
Breadth Matrix & Scatter (/breadth/{selection_id}) all share the exact same
`snapshot_id`, `counts: {expected, priced, advancing, declining, unchanged, missing}`,
`coverage`, and `quality_flags`.
"""

from __future__ import annotations

import hashlib
import json
import math
import statistics
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.market_ws_hub import market_ws_hub
from app.db.models import (
    AssetHub,
    EconomicEvent,
    MarketBar,
    MarketSelection,
    MarketTicker,
    UserWatchlist,
)

# Curated free public market universe with sector, country, asset class, and baseline weights
# (enriched dynamically from DB MarketTicker / AssetHub / MarketBar / live market_ws_hub ticks).
CURATED_UNIVERSE: list[dict[str, Any]] = [
    # US Equities — Technology
    {
        "symbol": "AAPL",
        "name": "Apple Inc.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 7.1,
        "beta": 1.18,
    },
    {
        "symbol": "MSFT",
        "name": "Microsoft Corp.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 6.6,
        "beta": 1.05,
    },
    {
        "symbol": "NVDA",
        "name": "NVIDIA Corp.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 6.5,
        "beta": 1.72,
    },
    {
        "symbol": "AVGO",
        "name": "Broadcom Inc.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 1.7,
        "beta": 1.35,
    },
    {
        "symbol": "ORCL",
        "name": "Oracle Corp.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.0,
        "beta": 1.08,
    },
    {
        "symbol": "AMD",
        "name": "Advanced Micro Devices",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 0.9,
        "beta": 1.65,
    },
    {
        "symbol": "CRM",
        "name": "Salesforce Inc.",
        "asset_class": "equities",
        "sector": "Technology",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.8,
        "beta": 1.24,
    },
    # Communication Services
    {
        "symbol": "META",
        "name": "Meta Platforms Inc.",
        "asset_class": "equities",
        "sector": "Communication Services",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 2.6,
        "beta": 1.32,
    },
    {
        "symbol": "GOOGL",
        "name": "Alphabet Inc.",
        "asset_class": "equities",
        "sector": "Communication Services",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 2.1,
        "beta": 1.09,
    },
    {
        "symbol": "NFLX",
        "name": "Netflix Inc.",
        "asset_class": "equities",
        "sector": "Communication Services",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 0.9,
        "beta": 1.28,
    },
    # Consumer Discretionary
    {
        "symbol": "AMZN",
        "name": "Amazon.com Inc.",
        "asset_class": "equities",
        "sector": "Consumer Discretionary",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 3.7,
        "beta": 1.22,
    },
    {
        "symbol": "TSLA",
        "name": "Tesla Inc.",
        "asset_class": "equities",
        "sector": "Consumer Discretionary",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 1.5,
        "beta": 1.95,
    },
    {
        "symbol": "HD",
        "name": "Home Depot Inc.",
        "asset_class": "equities",
        "sector": "Consumer Discretionary",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.9,
        "beta": 0.98,
    },
    # Financials
    {
        "symbol": "BRK.B",
        "name": "Berkshire Hathaway",
        "asset_class": "equities",
        "sector": "Financials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.7,
        "beta": 0.85,
    },
    {
        "symbol": "JPM",
        "name": "JPMorgan Chase & Co.",
        "asset_class": "equities",
        "sector": "Financials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.3,
        "beta": 1.06,
    },
    {
        "symbol": "V",
        "name": "Visa Inc.",
        "asset_class": "equities",
        "sector": "Financials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.1,
        "beta": 0.92,
    },
    {
        "symbol": "GS",
        "name": "Goldman Sachs Group",
        "asset_class": "equities",
        "sector": "Financials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.7,
        "beta": 1.21,
    },
    # Health Care
    {
        "symbol": "LLY",
        "name": "Eli Lilly and Co.",
        "asset_class": "equities",
        "sector": "Health Care",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.5,
        "beta": 0.68,
    },
    {
        "symbol": "UNH",
        "name": "UnitedHealth Group",
        "asset_class": "equities",
        "sector": "Health Care",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.1,
        "beta": 0.62,
    },
    {
        "symbol": "JNJ",
        "name": "Johnson & Johnson",
        "asset_class": "equities",
        "sector": "Health Care",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.9,
        "beta": 0.54,
    },
    # Energy
    {
        "symbol": "XOM",
        "name": "Exxon Mobil Corp.",
        "asset_class": "equities",
        "sector": "Energy",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.2,
        "beta": 0.91,
    },
    {
        "symbol": "CVX",
        "name": "Chevron Corp.",
        "asset_class": "equities",
        "sector": "Energy",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.8,
        "beta": 0.94,
    },
    {
        "symbol": "SLB",
        "name": "SLB (Schlumberger)",
        "asset_class": "equities",
        "sector": "Energy",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.5,
        "beta": 1.18,
    },
    # Industrials & Consumer Staples
    {
        "symbol": "CAT",
        "name": "Caterpillar Inc.",
        "asset_class": "equities",
        "sector": "Industrials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.8,
        "beta": 1.12,
    },
    {
        "symbol": "GE",
        "name": "GE Aerospace",
        "asset_class": "equities",
        "sector": "Industrials",
        "country": "US",
        "exchange": "NYSE",
        "weight": 0.8,
        "beta": 1.16,
    },
    {
        "symbol": "WMT",
        "name": "Walmart Inc.",
        "asset_class": "equities",
        "sector": "Consumer Staples",
        "country": "US",
        "exchange": "NYSE",
        "weight": 1.0,
        "beta": 0.58,
    },
    {
        "symbol": "COST",
        "name": "Costco Wholesale",
        "asset_class": "equities",
        "sector": "Consumer Staples",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 0.9,
        "beta": 0.77,
    },
    # ETFs
    {
        "symbol": "SPY",
        "name": "SPDR S&P 500 ETF",
        "asset_class": "etf",
        "sector": "Broad Market ETF",
        "country": "US",
        "exchange": "ARCA",
        "weight": 5.0,
        "beta": 1.00,
    },
    {
        "symbol": "QQQ",
        "name": "Invesco QQQ Trust",
        "asset_class": "etf",
        "sector": "Broad Market ETF",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 4.2,
        "beta": 1.18,
    },
    {
        "symbol": "GLD",
        "name": "SPDR Gold Shares",
        "asset_class": "etf",
        "sector": "Precious Metals ETF",
        "country": "US",
        "exchange": "ARCA",
        "weight": 2.4,
        "beta": 0.14,
    },
    {
        "symbol": "TLT",
        "name": "iShares 20+ Year Treasury",
        "asset_class": "etf",
        "sector": "Fixed Income ETF",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 2.0,
        "beta": -0.15,
    },
    {
        "symbol": "XLE",
        "name": "Energy Select Sector SPDR",
        "asset_class": "etf",
        "sector": "Sector ETF",
        "country": "US",
        "exchange": "ARCA",
        "weight": 1.6,
        "beta": 0.92,
    },
    {
        "symbol": "SMH",
        "name": "VanEck Semiconductor ETF",
        "asset_class": "etf",
        "sector": "Sector ETF",
        "country": "US",
        "exchange": "NASDAQ",
        "weight": 1.8,
        "beta": 1.54,
    },
    # Metals & Commodities (MT5 / Macro)
    {
        "symbol": "XAUUSD",
        "name": "Золото (Spot XAU/USD)",
        "asset_class": "metals",
        "sector": "Precious Metals",
        "country": "GLOBAL",
        "exchange": "MT5/OTC",
        "weight": 3.5,
        "beta": 0.12,
    },
    {
        "symbol": "XAGUSD",
        "name": "Серебро (Spot XAG/USD)",
        "asset_class": "metals",
        "sector": "Precious Metals",
        "country": "GLOBAL",
        "exchange": "MT5/OTC",
        "weight": 1.5,
        "beta": 0.35,
    },
    {
        "symbol": "USOIL",
        "name": "Нефть WTI (Crude Oil)",
        "asset_class": "commodities",
        "sector": "Energy",
        "country": "GLOBAL",
        "exchange": "MT5/OTC",
        "weight": 2.1,
        "beta": 0.45,
    },
    {
        "symbol": "UKOIL",
        "name": "Нефть Brent (ICE/OTC)",
        "asset_class": "commodities",
        "sector": "Energy",
        "country": "GLOBAL",
        "exchange": "MT5/OTC",
        "weight": 2.0,
        "beta": 0.44,
    },
    # Forex
    {
        "symbol": "EURUSD",
        "name": "EUR / USD",
        "asset_class": "forex",
        "sector": "FX Majors",
        "country": "EU",
        "exchange": "MT5/OTC",
        "weight": 3.0,
        "beta": 0.18,
    },
    {
        "symbol": "GBPUSD",
        "name": "GBP / USD",
        "asset_class": "forex",
        "sector": "FX Majors",
        "country": "GB",
        "exchange": "MT5/OTC",
        "weight": 2.0,
        "beta": 0.24,
    },
    {
        "symbol": "USDJPY",
        "name": "USD / JPY",
        "asset_class": "forex",
        "sector": "FX Majors",
        "country": "JP",
        "exchange": "MT5/OTC",
        "weight": 2.5,
        "beta": 0.22,
    },
    {
        "symbol": "USDCHF",
        "name": "USD / CHF",
        "asset_class": "forex",
        "sector": "FX Majors",
        "country": "CH",
        "exchange": "MT5/OTC",
        "weight": 1.4,
        "beta": -0.10,
    },
    # Crypto
    {
        "symbol": "BTCUSD",
        "name": "Bitcoin (BTC/USD)",
        "asset_class": "crypto",
        "sector": "Layer 1 Crypto",
        "country": "GLOBAL",
        "exchange": "BINANCE/MT5",
        "weight": 4.8,
        "beta": 1.68,
    },
    {
        "symbol": "ETHUSD",
        "name": "Ethereum (ETH/USD)",
        "asset_class": "crypto",
        "sector": "Layer 1 Crypto",
        "country": "GLOBAL",
        "exchange": "BINANCE/MT5",
        "weight": 3.1,
        "beta": 1.84,
    },
    {
        "symbol": "SOLUSD",
        "name": "Solana (SOL/USD)",
        "asset_class": "crypto",
        "sector": "Layer 1 Crypto",
        "country": "GLOBAL",
        "exchange": "BINANCE/MT5",
        "weight": 1.9,
        "beta": 2.15,
    },
]

_CURATED_BY_SYMBOL = {row["symbol"].upper(): row for row in CURATED_UNIVERSE}

_ASSET_CLASS_MAP = {
    "equity": "equities",
    "equities": "equities",
    "stock": "equities",
    "stocks": "equities",
    "etf": "etf",
    "etfs": "etf",
    "metal": "metals",
    "metals": "metals",
    "commodity": "commodities",
    "commodities": "commodities",
    "forex": "forex",
    "fx": "forex",
    "crypto": "crypto",
    "index": "indices",
    "indices": "indices",
}


def _norm_asset_class(val: str | None) -> str:
    if not val:
        return "equities"
    return _ASSET_CLASS_MAP.get(val.strip().lower(), val.strip().lower())


def _canonical_symbol(sym: str) -> str:
    return sym.strip().upper().replace(" ", "")


async def _load_live_quote_map(db: AsyncSession, symbols: list[str]) -> dict[str, dict[str, Any]]:
    """Gather best available free prices (live WS hub ticks + latest D1/H1 MarketBar from PostgreSQL)."""
    quotes: dict[str, dict[str, Any]] = {}
    upper_syms = [_canonical_symbol(s) for s in symbols if s]

    # 1. Live in-memory ticks from market_ws_hub (Binance / Alpaca IEX / MT5 / Capital)
    try:
        latest_ticks = getattr(market_ws_hub, "_latest_ticks", None) or {}
        for raw_sym, tick in latest_ticks.items():
            sym_u = _canonical_symbol(str(raw_sym))
            if sym_u not in upper_syms and sym_u.removesuffix("USDT") + "USD" not in upper_syms:
                continue
            target_sym = sym_u if sym_u in upper_syms else sym_u.removesuffix("USDT") + "USD"
            if isinstance(tick, dict):
                price = float(tick.get("price") or tick.get("bid") or tick.get("last") or 0.0)
                chg = tick.get("change_pct")
                vol = float(tick.get("volume") or tick.get("volume_24h") or 0.0)
                if price > 0:
                    quotes[target_sym] = {
                        "price": price,
                        "change_pct": float(chg) if chg is not None else 0.0,
                        "volume": vol,
                        "volatility_pct": abs(float(chg or 0.0)) * 1.15 + 0.45,
                        "rvol": float(tick.get("rvol") or 1.0),
                        "source": str(tick.get("source") or "live_ws"),
                        "is_priced": True,
                    }
    except Exception:
        pass

    # 2. Fill remaining symbols from PostgreSQL MarketBar (latest two bars per symbol for real change_pct & rvol)
    missing_syms = [s for s in upper_syms if s not in quotes]
    if missing_syms:
        stmt = (
            select(MarketBar)
            .where(MarketBar.symbol.in_(missing_syms), MarketBar.timeframe.in_(["D1", "H1", "H4"]))
            .order_by(MarketBar.symbol.asc(), MarketBar.bar_time.desc())
            .limit(max(200, len(missing_syms) * 6))
        )
        rows = (await db.execute(stmt)).scalars().all()
        by_sym: dict[str, list[MarketBar]] = {}
        for bar in rows:
            by_sym.setdefault(bar.symbol.upper(), []).append(bar)

        for sym, bars in by_sym.items():
            if not bars:
                continue
            latest = bars[0]
            prev = bars[1] if len(bars) > 1 else None
            price = float(latest.close or 0.0)
            if price <= 0:
                continue
            prev_close = float(prev.close) if prev and prev.close else float(latest.open or price)
            chg_pct = ((price - prev_close) / prev_close * 100.0) if prev_close > 0 else 0.0
            vols = [float(b.volume or 0.0) for b in bars[1:11] if (b.volume or 0) > 0]
            avg_vol = statistics.mean(vols) if vols else float(latest.volume or 1.0)
            rvol = (float(latest.volume or 0.0) / avg_vol) if avg_vol > 0 else 1.0
            rng_pct = ((float(latest.high or price) - float(latest.low or price)) / price * 100.0) if price > 0 else 0.0
            quotes[sym] = {
                "price": round(price, 6),
                "change_pct": round(chg_pct, 3),
                "volume": float(latest.volume or 0.0),
                "volatility_pct": round(max(rng_pct, abs(chg_pct)), 3),
                "rvol": round(min(max(rvol, 0.1), 12.0), 2),
                "source": f"db_bars_{latest.timeframe}",
                "is_priced": True,
            }

    return quotes


async def _build_universe_rows(db: AsyncSession, filters: dict[str, Any]) -> list[dict[str, Any]]:
    """Combine curated universe + DB MarketTicker + AssetHub and apply selection filters."""
    universe: dict[str, dict[str, Any]] = {row["symbol"]: dict(row) for row in CURATED_UNIVERSE}

    # Merge user's AssetHub symbols so personal MT5/portfolio assets are always discoverable
    hub_rows = (await db.execute(select(AssetHub).limit(200))).scalars().all()
    for hub in hub_rows:
        sym = _canonical_symbol(hub.code)
        if not sym:
            continue
        if sym not in universe:
            universe[sym] = {
                "symbol": sym,
                "name": hub.name or sym,
                "asset_class": _norm_asset_class(getattr(hub, "category", None) or "equities"),
                "sector": "Portfolio Assets",
                "country": "GLOBAL",
                "exchange": "MT5/HUB",
                "weight": 1.2,
                "beta": 1.0,
            }

    # Merge MarketTicker table entries (capped for crisp explorer performance)
    ticker_rows = (await db.execute(select(MarketTicker).limit(250))).scalars().all()
    for tk in ticker_rows:
        sym = _canonical_symbol(tk.symbol)
        if not sym or sym in universe:
            continue
        ac = _norm_asset_class(tk.asset_class)
        sector = {
            "crypto": "Digital Assets",
            "forex": "FX Pairs",
            "metals": "Precious Metals",
            "commodities": "Commodities",
            "etf": "ETF",
            "indices": "Global Indices",
        }.get(ac, "Equities")
        universe[sym] = {
            "symbol": sym,
            "name": tk.name or sym,
            "asset_class": ac,
            "sector": sector,
            "country": "US" if ac in {"equities", "etf"} else "GLOBAL",
            "exchange": tk.exchange or "GLOBAL",
            "weight": 0.7,
            "beta": 1.0,
        }

    # Explicit symbol list filter (e.g., from a Watchlist / Theme Basket)
    explicit_symbols = filters.get("symbols")
    if isinstance(explicit_symbols, list) and explicit_symbols:
        wanted = [_canonical_symbol(str(s)) for s in explicit_symbols if str(s).strip()]
        rows = []
        for sym in wanted:
            if sym in universe:
                rows.append(universe[sym])
            else:
                rows.append(
                    {
                        "symbol": sym,
                        "name": sym,
                        "asset_class": "equities",
                        "sector": "Custom",
                        "country": "GLOBAL",
                        "exchange": "CUSTOM",
                        "weight": 1.0,
                        "beta": 1.0,
                    }
                )
    else:
        rows = list(universe.values())

    # Apply metadata filters
    ac_filter = str(filters.get("asset_class") or "").strip().lower()
    if ac_filter and ac_filter != "all":
        ac_norm = _norm_asset_class(ac_filter)
        rows = [r for r in rows if _norm_asset_class(r.get("asset_class")) == ac_norm]

    sector_filter = str(filters.get("sector") or "").strip().lower()
    if sector_filter and sector_filter != "all":
        rows = [r for r in rows if str(r.get("sector") or "").lower() == sector_filter]

    country_filter = str(filters.get("country") or "").strip().lower()
    if country_filter and country_filter != "all":
        rows = [r for r in rows if str(r.get("country") or "").lower() == country_filter]

    query_filter = str(filters.get("query") or "").strip().lower()
    if query_filter:
        rows = [
            r
            for r in rows
            if query_filter in r["symbol"].lower()
            or query_filter in str(r.get("name") or "").lower()
            or query_filter in str(r.get("sector") or "").lower()
        ]

    # Cap to 120 members per selection snapshot for fast rendering
    rows = sorted(rows, key=lambda r: (-float(r.get("weight") or 0.0), r["symbol"]))[:120]
    return rows


async def resolve_selection_snapshot(
    db: AsyncSession,
    selection: MarketSelection,
) -> dict[str, Any]:
    """Resolve a unified snapshot for a MarketSelection.

    Every view (table, treemap, breadth matrix, scatter) calls this function so they share
    the exact same `snapshot_id`, `counts`, `coverage`, and `quality_flags`.
    """
    filters = dict(selection.filters_json or {})
    base_rows = await _build_universe_rows(db, filters)
    symbols = [r["symbol"] for r in base_rows]
    quotes = await _load_live_quote_map(db, symbols)

    min_chg = filters.get("min_chg_pct")
    max_chg = filters.get("max_chg_pct")

    members: list[dict[str, Any]] = []
    priced_count = 0
    advancing_count = 0
    declining_count = 0
    unchanged_count = 0
    missing_count = 0

    for row in base_rows:
        sym = row["symbol"]
        q = quotes.get(sym)
        is_priced = bool(q and q.get("is_priced") and float(q.get("price") or 0.0) > 0)
        price = float(q["price"]) if is_priced and q else None
        change_pct = float(q["change_pct"]) if is_priced and q else None
        volume = float(q["volume"]) if is_priced and q else None
        rvol = float(q["rvol"]) if is_priced and q else None
        volatility_pct = float(q["volatility_pct"]) if is_priced and q else None
        quote_source = str(q["source"]) if is_priced and q else "missing"

        # Apply numeric change filters only when priced (keep unpriced marked missing if no numeric filter)
        if min_chg is not None and change_pct is not None and change_pct < float(min_chg):
            continue
        if max_chg is not None and change_pct is not None and change_pct > float(max_chg):
            continue

        row_flags: list[str] = []
        if is_priced and change_pct is not None:
            priced_count += 1
            if change_pct > 0.05:
                advancing_count += 1
            elif change_pct < -0.05:
                declining_count += 1
            else:
                unchanged_count += 1
            if quote_source.startswith("db_bars_"):
                row_flags.append("historical_bar_quote")
        else:
            missing_count += 1
            row_flags.append("no_live_quote")

        members.append(
            {
                "symbol": sym,
                "name": row["name"],
                "asset_class": row["asset_class"],
                "sector": row["sector"],
                "country": row["country"],
                "exchange": row["exchange"],
                "weight": round(float(row.get("weight") or 1.0), 3),
                "beta": round(float(row.get("beta") or 1.0), 2),
                "price": price,
                "change_pct": change_pct,
                "volume": volume,
                "rvol": rvol,
                "volatility_pct": volatility_pct,
                "is_priced": is_priced,
                "quote_source": quote_source,
                "quality_flags": row_flags,
            }
        )

    expected = len(members)
    coverage_pct = round((priced_count / expected * 100.0), 2) if expected > 0 else 0.0

    quality_flags: list[str] = []
    if expected == 0:
        quality_flags.append("empty_selection")
    elif missing_count > 0:
        quality_flags.append("partial_quote_coverage")
    if priced_count > 0 and all(m["quote_source"].startswith("db_bars_") for m in members if m["is_priced"]):
        quality_flags.append("bars_fallback_only")
    if coverage_pct >= 95.0 and expected > 0:
        quality_flags.append("complete_coverage")

    # Deterministic snapshot_id over selection id + version + minute bucket + member symbols + priced count
    now_utc = datetime.now(UTC)
    minute_bucket = now_utc.strftime("%Y%m%dT%H%M")
    sig_payload = json.dumps(
        {
            "selection_id": selection.id,
            "version": selection.version,
            "bucket": minute_bucket,
            "expected": expected,
            "priced": priced_count,
            "advancing": advancing_count,
        },
        sort_keys=True,
    )
    snapshot_id = f"snap_{hashlib.sha256(sig_payload.encode()).hexdigest()[:16]}"

    counts = {
        "expected": expected,
        "priced": priced_count,
        "advancing": advancing_count,
        "declining": declining_count,
        "unchanged": unchanged_count,
        "missing": missing_count,
    }
    coverage = {
        "ratio": round(priced_count / expected, 4) if expected > 0 else 0.0,
        "pct": coverage_pct,
        "status": "complete"
        if coverage_pct >= 95.0 and expected > 0
        else ("partial" if priced_count > 0 else "unpriced"),
    }

    # Update persisted selection metadata cleanly
    selection.snapshot_id = snapshot_id
    selection.coverage_json = {**counts, "coverage_pct": coverage_pct, "quality_flags": quality_flags}
    if not selection.as_of:
        selection.as_of = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    await db.flush()

    return {
        "selection_id": selection.id,
        "name": selection.name,
        "version": selection.version,
        "parent_id": selection.parent_id,
        "snapshot_id": snapshot_id,
        "as_of": selection.as_of or now_utc.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": selection.source,
        "filters": filters,
        "counts": counts,
        "coverage": coverage,
        "quality_flags": quality_flags,
        "members": members,
    }


def build_treemap_from_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Build ECharts treemap hierarchy from the unified selection snapshot."""
    sectors: dict[str, list[dict[str, Any]]] = {}
    for m in snapshot["members"]:
        sec = str(m.get("sector") or "Other")
        sectors.setdefault(sec, []).append(m)

    tree: list[dict[str, Any]] = []
    for sec_name, items in sorted(sectors.items(), key=lambda kv: -sum(float(i["weight"]) for i in kv[1])):
        priced_items = [i for i in items if i["is_priced"] and i["change_pct"] is not None]
        sec_weight = round(sum(float(i["weight"]) for i in items), 3)
        sec_avg_chg = (
            round(
                sum(float(i["change_pct"]) * float(i["weight"]) for i in priced_items)
                / sum(float(i["weight"]) for i in priced_items),
                3,
            )
            if priced_items and sum(float(i["weight"]) for i in priced_items) > 0
            else None
        )
        children = [
            {
                "name": i["symbol"],
                "full_name": i["name"],
                "symbol": i["symbol"],
                "sector": sec_name,
                "asset_class": i["asset_class"],
                "value": round(max(float(i["weight"]), 0.2), 3),
                "price": i["price"],
                "change_pct": i["change_pct"],
                "rvol": i["rvol"],
                "is_priced": i["is_priced"],
                "quote_source": i["quote_source"],
            }
            for i in items
        ]
        tree.append(
            {
                "name": sec_name,
                "value": sec_weight,
                "avg_change_pct": sec_avg_chg,
                "priced_count": len(priced_items),
                "total_count": len(items),
                "children": children,
            }
        )

    return {
        "selection_id": snapshot["selection_id"],
        "name": snapshot["name"],
        "version": snapshot["version"],
        "snapshot_id": snapshot["snapshot_id"],
        "as_of": snapshot["as_of"],
        "source": snapshot["source"],
        "counts": snapshot["counts"],
        "coverage": snapshot["coverage"],
        "quality_flags": snapshot["quality_flags"],
        "tree": tree,
    }


def build_breadth_and_scatter_from_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Build sector/class Breadth Matrix + Scatter plot points from the unified snapshot."""
    groups: dict[str, list[dict[str, Any]]] = {}
    for m in snapshot["members"]:
        key = str(m.get("sector") or "Other")
        groups.setdefault(key, []).append(m)

    matrix: list[dict[str, Any]] = []
    for group_name, items in sorted(groups.items(), key=lambda kv: -len(kv[1])):
        priced = [i for i in items if i["is_priced"] and i["change_pct"] is not None]
        adv = sum(1 for i in priced if float(i["change_pct"]) > 0.05)
        dec = sum(1 for i in priced if float(i["change_pct"]) < -0.05)
        unch = len(priced) - adv - dec
        miss = len(items) - len(priced)
        chgs = [float(i["change_pct"]) for i in priced]
        avg_chg = round(statistics.mean(chgs), 3) if chgs else None
        med_chg = round(statistics.median(chgs), 3) if chgs else None
        disp = round(statistics.pstdev(chgs), 3) if len(chgs) > 1 else (0.0 if chgs else None)
        adv_ratio = round(adv / len(priced) * 100.0, 1) if priced else None
        matrix.append(
            {
                "group": group_name,
                "expected": len(items),
                "priced": len(priced),
                "advancing": adv,
                "declining": dec,
                "unchanged": unch,
                "missing": miss,
                "adv_pct": adv_ratio,
                "avg_change_pct": avg_chg,
                "median_change_pct": med_chg,
                "dispersion_pct": disp,
                "coverage_pct": round(len(priced) / len(items) * 100.0, 1) if items else 0.0,
            }
        )

    scatter: list[dict[str, Any]] = []
    for m in snapshot["members"]:
        scatter.append(
            {
                "symbol": m["symbol"],
                "name": m["name"],
                "sector": m["sector"],
                "asset_class": m["asset_class"],
                "x_change_pct": m["change_pct"],
                "y_rvol": m["rvol"],
                "y_volatility_pct": m["volatility_pct"],
                "size_weight": round(math.sqrt(max(float(m["weight"]), 0.25)) * 12.0, 2),
                "beta": m["beta"],
                "price": m["price"],
                "is_priced": m["is_priced"],
                "quote_source": m["quote_source"],
            }
        )

    counts = snapshot["counts"]
    priced_total = counts["priced"]
    ad_line = counts["advancing"] - counts["declining"]
    ad_ratio = round(counts["advancing"] / max(counts["declining"], 1), 2) if priced_total > 0 else None

    return {
        "selection_id": snapshot["selection_id"],
        "name": snapshot["name"],
        "version": snapshot["version"],
        "snapshot_id": snapshot["snapshot_id"],
        "as_of": snapshot["as_of"],
        "source": snapshot["source"],
        "counts": counts,
        "coverage": snapshot["coverage"],
        "quality_flags": snapshot["quality_flags"],
        "summary": {
            "ad_line": ad_line,
            "ad_ratio": ad_ratio,
            "pct_advancing": round(counts["advancing"] / priced_total * 100.0, 1) if priced_total > 0 else None,
            "pct_declining": round(counts["declining"] / priced_total * 100.0, 1) if priced_total > 0 else None,
        },
        "matrix": matrix,
        "scatter": scatter,
    }


async def serialize_watchlist(db: AsyncSession, wl: UserWatchlist) -> dict[str, Any]:
    """Serialize a UserWatchlist with entered/exited diff since last view and next upcoming event."""
    current_syms = [_canonical_symbol(s) for s in (wl.symbols_json or []) if str(s).strip()]
    prev_syms = [_canonical_symbol(s) for s in (wl.previous_symbols_json or []) if str(s).strip()]

    curr_set = set(current_syms)
    prev_set = set(prev_syms)
    entered = [s for s in current_syms if s not in prev_set]
    exited = [s for s in prev_syms if s not in curr_set]

    # Find nearest upcoming economic/calendar event relevant to currencies/tickers in this watchlist
    now_utc = datetime.now(UTC)
    next_event: dict[str, Any] | None = None
    try:
        ev_stmt = (
            select(EconomicEvent)
            .where(EconomicEvent.event_time >= now_utc)
            .order_by(EconomicEvent.event_time.asc())
            .limit(20)
        )
        events = (await db.execute(ev_stmt)).scalars().all()
        # Match event currency or title against watchlist symbols
        for ev in events:
            ccy = (ev.currency or "").upper()
            title_u = (ev.title or "").upper()
            if any(sym in title_u or (ccy and ccy in sym) for sym in current_syms) or not current_syms:
                next_event = {
                    "id": ev.id,
                    "title": ev.title,
                    "currency": ev.currency,
                    "impact": ev.impact,
                    "event_time": ev.event_time.isoformat() if ev.event_time else None,
                }
                break
        if next_event is None and events:
            ev = events[0]
            next_event = {
                "id": ev.id,
                "title": ev.title,
                "currency": ev.currency,
                "impact": ev.impact,
                "event_time": ev.event_time.isoformat() if ev.event_time else None,
            }
    except Exception:
        next_event = None

    return {
        "id": wl.id,
        "name": wl.name,
        "workspace_kind": wl.workspace_kind,
        "description": wl.description,
        "selection_id": wl.selection_id,
        "symbols": current_syms,
        "previous_symbols": prev_syms,
        "entered_since_last_view": entered,
        "exited_since_last_view": exited,
        "notes": wl.notes_json or {},
        "next_event": next_event,
        "last_viewed_at": wl.last_viewed_at.isoformat() if wl.last_viewed_at else None,
        "created_at": wl.created_at.isoformat() if wl.created_at else None,
        "updated_at": wl.updated_at.isoformat() if wl.updated_at else None,
    }


async def get_selection_symbols(db: AsyncSession, selection_id: str) -> list[str]:
    """Helper used by News and Calendar routers to filter by selection_id."""
    sel = (await db.execute(select(MarketSelection).where(MarketSelection.id == selection_id))).scalar_one_or_none()
    if sel is None:
        return []
    rows = await _build_universe_rows(db, dict(sel.filters_json or {}))
    return [r["symbol"] for r in rows]
