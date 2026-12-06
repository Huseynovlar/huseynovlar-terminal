from __future__ import annotations

import asyncio
import contextlib
from datetime import UTC, datetime
from typing import Any

import httpx
import jwt
from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import market_data
from app.core.config import Settings, get_settings
from app.core.database import get_db, get_session_factory
from app.core.deps import get_current_user
from app.core.market_ws_hub import market_ws_hub
from app.core.money import account_amount_to_usd, sum_accounts_usd
from app.core.mt5_zones_store import get_zone_series
from app.core.robot_status import effective_robot_status
from app.core.security import decode_token
from app.core.symbols import canonical_asset_code, expand_symbol_variants, sql_symbol_match
from app.core.ws_hub import ws_hub
from app.db.models import (
    AssetHub,
    ChartState,
    Deal,
    EconomicEvent,
    MarketBar,
    MarketCache,
    OpenPositionLive,
    Robot,
    TradingAccount,
    User,
    UserSession,
)

router = APIRouter(tags=["charts"])

_YAHOO_SYMBOL_ALIASES: dict[str, str] = {
    "XAUUSD": "GC=F",
    "GOLD": "GC=F",
    "XAGUSD": "SI=F",
    "SILVER": "SI=F",
    "USTEC": "^NDX",
    "NAS100": "^NDX",
    "NASDAQ": "^NDX",
    "NDX": "^NDX",
    "US500": "^GSPC",
    "SPX": "^GSPC",
    "US30": "^DJI",
    "US2000": "^RUT",
    "DE40": "^GDAXI",
    "GER40": "^GDAXI",
    "DAX": "^GDAXI",
    "UK100": "^FTSE",
    "FR40": "^FCHI",
    "EU50": "^STOXX50E",
    "HK50": "^HSI",
    "JP225": "^N225",
    "DXY": "DX-Y.NYB",
    "US10Y": "^TNX",
    "VIX": "^VIX",
    "USOIL": "CL=F",
    "WTI": "CL=F",
    "UKOIL": "BZ=F",
    "NGAS": "NG=F",
    "EURUSD": "EURUSD=X",
    "GBPUSD": "GBPUSD=X",
    "USDJPY": "JPY=X",
    "USDCHF": "CHF=X",
    "AUDUSD": "AUDUSD=X",
    "USDCAD": "CAD=X",
    "NZDUSD": "NZDUSD=X",
    "EURGBP": "EURGBP=X",
    "EURJPY": "EURJPY=X",
    "GBPJPY": "GBPJPY=X",
    "AUDJPY": "AUDJPY=X",
    "EURAUD": "EURAUD=X",
    "EURCHF": "EURCHF=X",
    "BTCUSD": "BTC-USD",
    "ETHUSD": "ETH-USD",
    "SOLUSD": "SOL-USD",
    "BNBUSD": "BNB-USD",
    "XRPUSD": "XRP-USD",
    "ADAUSD": "ADA-USD",
    "DOGEUSD": "DOGE-USD",
    "TONUSD": "TON11419-USD",
    "LTCUSD": "LTC-USD",
    "AVAXUSD": "AVAX-USD",
    "LINKUSD": "LINK-USD",
    "DOTUSD": "DOT-USD",
    "UNIUSD": "UNI-USD",
    "ATOMUSD": "ATOM-USD",
    "NEARUSD": "NEAR-USD",
    "ARBUSD": "ARB-USD",
    "OPUSD": "OP-USD",
    "SUIUSD": "SUI-USD",
    "APTUSD": "APT-USD",
}

_TF_TO_YAHOO: dict[str, tuple[str, str]] = {
    "M1": ("1m", "5d"),
    "M5": ("5m", "1mo"),
    "M15": ("15m", "1mo"),
    "M30": ("30m", "1mo"),
    "H1": ("60m", "3mo"),
    "H4": ("60m", "6mo"),
    "D1": ("1d", "2y"),
    "W1": ("1wk", "5y"),
}

_YAHOO_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}


class ChartStateUpsert(BaseModel):
    timeframe: str = Field(default="M5", pattern="^(M1|M5|M15|M30|H1|H4|D1|W1)$")
    indicators_json: dict[str, Any] = Field(default_factory=dict)
    drawings_json: list[dict[str, Any]] = Field(default_factory=list)
    filters_json: dict[str, Any] = Field(default_factory=dict)


async def fetch_yahoo_chart(
    symbol: str,
    timeframe: str = "H1",
    provider: str = "auto",
    before_ts: int | None = None,
    *,
    allow_twelvedata: bool = True,
) -> dict[str, Any]:
    """OHLC bars with 429-resistant caching, multi-provider routing, and backward pagination."""
    clean = canonical_asset_code(symbol) or symbol.strip().upper().replace(" ", "")
    yahoo_sym = _YAHOO_SYMBOL_ALIASES.get(clean, clean)
    interval, range_str = _TF_TO_YAHOO.get(timeframe, ("60m", "3mo"))

    res = await market_data.fetch_chart_with_fallback(
        yahoo_sym,
        timeframe,
        interval,
        range_str,
        provider=provider,
        before_ts=before_ts,
        allow_twelvedata=allow_twelvedata,
    )
    if not res:
        raise ValueError(f"Symbol '{clean}' unavailable: all market data providers failed or rate-limited")

    bars = market_data.sanitize_ohlc_bars(res["bars"])
    if timeframe == "H4" and interval == "60m" and bars and res.get("source") != "mt5_exness":
        # Aggregate 1-hour bars into genuine 4-hour UTC buckets
        buckets: dict[int, dict[str, Any]] = {}
        for b in bars:
            bt = (int(b["time"]) // 14400) * 14400
            if bt not in buckets:
                buckets[bt] = {
                    "time": bt,
                    "open": float(b["open"]),
                    "high": float(b["high"]),
                    "low": float(b["low"]),
                    "close": float(b["close"]),
                    "volume": float(b.get("volume") or 0),
                }
            else:
                cur = buckets[bt]
                cur["high"] = max(cur["high"], float(b["high"]))
                cur["low"] = min(cur["low"], float(b["low"]))
                cur["close"] = float(b["close"])
                cur["volume"] += float(b.get("volume") or 0)
        bars = market_data.sanitize_ohlc_bars([buckets[k] for k in sorted(buckets.keys())])

    reg_price = float(bars[-1]["close"]) if bars else float(res["price"])
    prev_close = float(res.get("prev_close") or (bars[-2]["close"] if len(bars) >= 2 else reg_price) or 1.0)
    change_pct = round(((reg_price - prev_close) / prev_close) * 100.0, 2) if prev_close else 0.0

    out: dict[str, Any] = {
        "asset_code": clean,
        "yahoo_symbol": yahoo_sym,
        "name": res.get("name") or clean,
        "currency": res.get("currency") or "USD",
        "price": reg_price,
        "change_pct": change_pct,
        "timeframe": timeframe if timeframe == "H4" else (res.get("timeframe") or timeframe),
        "requested_timeframe": timeframe,
        "source": res.get("source", "dukascopy"),
        "logo_url": f"/api/v1/assets/logo/{clean}",
        "bars": bars[-1500:],
    }
    if res.get("provider"):
        out["provider"] = res["provider"]
    if res.get("instrument_type"):
        out["instrument_type"] = res["instrument_type"]
    return out


async def refresh_macro_quotes(db: AsyncSession, settings: Settings) -> list[dict[str, Any]]:
    """Fetch live Yahoo Finance quotes for the macro ribbon symbols and store in MarketCache."""
    cfg = settings.load_yaml_config("news_sources.yaml")
    symbols_cfg = (cfg.get("macro_quotes") or {}).get("symbols") or [
        {"code": "DXY", "yahoo": "DX-Y.NYB", "label": "US Dollar Index"},
        {"code": "US10Y", "yahoo": "^TNX", "label": "US 10Y Yield"},
        {"code": "VIX", "yahoo": "^VIX", "label": "Volatility Index"},
        {"code": "SPX", "yahoo": "^GSPC", "label": "S&P 500"},
        {"code": "NDX", "yahoo": "^NDX", "label": "NASDAQ-100"},
        {"code": "XAUUSD", "yahoo": "GC=F", "label": "Gold Futures"},
        {"code": "BTCUSD", "yahoo": "BTC-USD", "label": "Bitcoin USD"},
    ]

    prev_row = await db.get(MarketCache, "macro:quotes")
    stale = (
        {
            str(q.get("yahoo_symbol", "")).upper(): q
            for q in ((prev_row.payload_json or {}).get("quotes") or [])
            if q.get("price") is not None
        }
        if prev_row
        else {}
    )
    live_quotes = await market_data.fetch_quotes(
        [str(i.get("yahoo", i.get("code", ""))) for i in symbols_cfg], "1D", stale=stale
    )

    quotes: list[dict[str, Any]] = []
    for item in symbols_cfg:
        code = str(item.get("code", "")).upper()
        yahoo_sym = str(item.get("yahoo", code))
        q = live_quotes.get(yahoo_sym.upper()) or {}
        quotes.append(
            {
                "code": code,
                "yahoo_symbol": yahoo_sym,
                "label": str(item.get("label", code)),
                "price": q.get("price"),
                "change_pct": q.get("change_pct") if q.get("change_pct") is not None else 0.0,
                "live": bool(q.get("live")),
                "source": q.get("source", "none"),
                "logo_url": f"/api/v1/assets/logo/{code}",
            }
        )

    now = datetime.now(UTC)
    cache_row = await db.get(MarketCache, "macro:quotes")
    payload = {"quotes": quotes, "updated_at": now.isoformat()}
    if cache_row is None:
        db.add(MarketCache(cache_key="macro:quotes", payload_json=payload, updated_at=now))
    else:
        cache_row.payload_json = payload
        cache_row.updated_at = now
    await db.commit()
    return quotes


@router.get("/charts/macro")
async def get_macro_ribbon(
    refresh: bool = False,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    cache_row = await db.get(MarketCache, "macro:quotes")
    if cache_row and not refresh:
        payload = cache_row.payload_json or {}
        if payload.get("quotes"):
            return {
                "quotes": payload["quotes"],
                "updated_at": payload.get("updated_at") or cache_row.updated_at.isoformat(),
                "cached": True,
            }

    quotes = await refresh_macro_quotes(db, settings)
    return {"quotes": quotes, "updated_at": datetime.now(UTC).isoformat(), "cached": False}


@router.get("/charts/search")
async def search_symbols(
    q: str = Query(min_length=1, max_length=40),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    query = q.strip()
    q_upper = query.upper()
    q_lower = query.lower()

    hubs = (await db.execute(select(AssetHub))).scalars().all()
    hub_codes = {h.code.upper() for h in hubs}

    results: list[dict[str, Any]] = []
    seen: set[str] = set()

    # 1. Local Asset Hubs matches first
    for h in hubs:
        if q_upper in h.code.upper() or q_lower in h.name.lower():
            seen.add(h.code.upper())
            results.append(
                {
                    "symbol": h.code.upper(),
                    "name": h.name,
                    "exchange": h.group.upper(),
                    "type": h.category or h.group,
                    "logo_url": h.logo_url or f"/api/v1/assets/logo/{h.code.upper()}",
                    "in_hubs": True,
                }
            )

    # 2. Known institutional aliases
    for alias, ysym in _YAHOO_SYMBOL_ALIASES.items():
        if alias not in seen and (q_upper in alias or q_upper in ysym.upper()):
            seen.add(alias)
            results.append(
                {
                    "symbol": alias,
                    "name": f"{alias} ({ysym})",
                    "exchange": "GLOBAL",
                    "type": "instrument",
                    "logo_url": f"/api/v1/assets/logo/{alias}",
                    "in_hubs": alias in hub_codes,
                }
            )

    # 3. Live Yahoo Finance global symbol search
    try:
        async with httpx.AsyncClient(timeout=5.0, follow_redirects=True) as http:
            resp = await http.get(
                "https://query1.finance.yahoo.com/v1/finance/search",
                params={"q": query, "quotesCount": 12, "newsCount": 0},
                headers=_YAHOO_HEADERS,
            )
            if resp.status_code == 200:
                for item in resp.json().get("quotes") or []:
                    sym = str(item.get("symbol") or "").upper()
                    if not sym or sym in seen:
                        continue
                    seen.add(sym)
                    results.append(
                        {
                            "symbol": sym,
                            "name": item.get("shortname") or item.get("longname") or sym,
                            "exchange": item.get("exchDisp") or item.get("exchange") or "",
                            "type": item.get("quoteType") or "EQUITY",
                            "logo_url": f"/api/v1/assets/logo/{sym}",
                            "in_hubs": sym in hub_codes,
                        }
                    )
    except Exception:
        pass

    return results[:20]


@router.get("/charts/explore")
async def explore_any_symbol_chart(
    symbol: str = Query(min_length=1, max_length=24),
    timeframe: str = Query(default="H1", pattern="^(M1|M5|M15|M30|H1|H4|D1|W1)$"),
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Search and chart ANY global market symbol (Forex, Gold, Indices, Crypto, Stocks) without adding it to DB."""
    try:
        data = await fetch_yahoo_chart(symbol, timeframe)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Market data lookup failed for {symbol.strip().upper()}: {exc}",
        ) from exc

    return {
        **data,
        "open_positions": [],
        "deals": [],
        "is_explorer": True,
    }


def _estimate_half_spread(canon: str, ref_price: float) -> float:
    if canon == "XAUUSD":
        return 0.08
    if canon == "XAGUSD":
        return 0.012
    if canon in ("USTEC", "US30"):
        return 0.65
    if canon == "US500":
        return 0.18
    if ref_price < 10:
        return round(max(ref_price * 0.00006, 0.00005), 6)
    return round(max(ref_price * 0.00012, 0.01), 4)


def _source_matches_provider(source: str, provider: str | None) -> bool:
    if not provider or provider.lower() == "auto":
        return True
    s = (source or "").strip().lower()
    p = provider.strip().lower()
    if p.startswith("mt5") or p == "exness":
        return s.startswith("mt5") or "exness" in s
    if p.startswith("capital"):
        return "capital" in s
    if p.startswith("binance"):
        return "binance" in s
    if p.startswith("tiingo"):
        return "tiingo" in s
    if p.startswith("dukascopy"):
        return "dukascopy" in s
    if p.startswith("alpaca"):
        return "alpaca" in s
    return p in s or s in p


@router.get("/charts/ticks/{symbol}")
async def get_symbol_recent_ticks(
    symbol: str,
    limit: int = Query(default=250, ge=10, le=500),
    market_only: bool = Query(default=False),
    provider: str | None = Query(default=None),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Return rolling live Bid/Ask ticks (up to 250) + latest L2 orderbook + server-computed spread.

    On closed markets / weekends, fills from mt5-market-feeder `get_ticks` (last session)
    or falls back to last session M1 bars so the tick chart is never empty.
    """
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    norm_provider = (provider or "").strip().lower()
    is_auto = not norm_provider or norm_provider == "auto"
    wants_mt5 = norm_provider.startswith("mt5") or norm_provider == "exness"
    live_ticks = market_ws_hub.get_recent_ticks(canon, limit=limit)
    if norm_provider and not is_auto:
        live_ticks = [t for t in live_ticks if _source_matches_provider(str(t.get("source") or ""), norm_provider)]
    elif market_only:
        live_ticks = [t for t in live_ticks if str(t.get("source") or "") != "mt5_live"]

    ob = market_ws_hub.get_latest_orderbook(canon)
    if (
        ob
        and norm_provider
        and not is_auto
        and not _source_matches_provider(str(ob.get("source") or ""), norm_provider)
    ):
        ob = None

    market_closed_session = False
    allow_mt5_fallback = wants_mt5 or is_auto
    if allow_mt5_fallback:
        with contextlib.suppress(Exception):
            from app.modules.mt5_feed.router import mt5_feed_manager, request_mt5_ticks

            if mt5_feed_manager.is_connected():
                await mt5_feed_manager.subscribe_dom(canon)
                if len(live_ticks) < limit:
                    mt5_ticks = await request_mt5_ticks(canon, limit=limit, timeout=3.5)
                    if mt5_ticks:
                        cutoff_ms = (
                            int(live_ticks[0]["ts_ms"])
                            if live_ticks
                            else int(datetime.now(UTC).timestamp() * 1000) + 1
                        )
                        older_mt5 = [t for t in mt5_ticks if int(t.get("ts_ms") or 0) < cutoff_ms]
                        live_ticks = (older_mt5 + live_ticks)[-limit:]
        if wants_mt5 and len(live_ticks) < limit:
            mt5_live_ticks = market_ws_hub.get_mt5_live_recent_ticks(canon, limit=limit)
            if mt5_live_ticks:
                if not live_ticks:
                    live_ticks = mt5_live_ticks[-limit:]
                else:
                    cutoff_ms = int(live_ticks[0]["ts_ms"])
                    older_live = [t for t in mt5_live_ticks if int(t.get("ts_ms") or 0) < cutoff_ms]
                    live_ticks = (older_live + live_ticks)[-limit:]

    if len(live_ticks) < min(limit, 60):
        seed_bars: list[dict[str, Any]] = []
        if is_auto or wants_mt5:
            bars_db = (
                (
                    await db.execute(
                        select(MarketBar)
                        .where(sql_symbol_match(MarketBar.symbol, canon), MarketBar.timeframe.in_(["M1", "M5"]))
                        .order_by(MarketBar.bar_time.desc())
                        .limit(80)
                    )
                )
                .scalars()
                .all()
            )
            seed_bars = [
                {
                    "time": int(b.bar_time),
                    "open": float(b.open),
                    "high": float(b.high),
                    "low": float(b.low),
                    "close": float(b.close),
                }
                for b in reversed(bars_db)
            ]
        if len(seed_bars) < 20:
            for tf_try in ("M1", "M5", "H1"):
                with contextlib.suppress(Exception):
                    y = await fetch_yahoo_chart(canon, tf_try, provider=provider or "auto")
                    cand = list(y.get("bars") or [])[-80:]
                    if len(cand) >= 12:
                        seed_bars = cand
                        break
        if len(seed_bars) < 12:
            bars_db_any = (
                (
                    await db.execute(
                        select(MarketBar)
                        .where(
                            sql_symbol_match(MarketBar.symbol, canon),
                            MarketBar.timeframe.in_(["M1", "M5", "M15", "H1"]),
                        )
                        .order_by(MarketBar.bar_time.desc())
                        .limit(80)
                    )
                )
                .scalars()
                .all()
            )
            if bars_db_any:
                seed_bars = [
                    {
                        "time": int(b.bar_time),
                        "open": float(b.open),
                        "high": float(b.high),
                        "low": float(b.low),
                        "close": float(b.close),
                    }
                    for b in reversed(bars_db_any)
                ]
        if len(seed_bars) < 12:
            for tf_try in ("M1", "M5", "M15", "H1"):
                cached_row = await db.get(MarketCache, f"chart_bars:{canon}:{tf_try}")
                if cached_row and isinstance(cached_row.payload_json, dict) and cached_row.payload_json.get("bars"):
                    seed_bars = list(cached_row.payload_json["bars"])[-80:]
                    break

        if seed_bars:
            cutoff_ms = (
                int(live_ticks[0]["ts_ms"]) if live_ticks else int(datetime.now(UTC).timestamp() * 1000) + 1
            )
            synth: list[dict[str, Any]] = []
            prev_p = float(seed_bars[0]["open"])
            for b in seed_bars:
                base_ms = int(b["time"]) * 1000
                if base_ms >= cutoff_ms:
                    continue
                o, h, lo, c = float(b["open"]), float(b["high"]), float(b["low"]), float(b["close"])
                seq = (o, lo, h, c) if c >= o else (o, h, lo, c)
                for idx, mid_p in enumerate(seq):
                    ts_ms = base_ms + idx * 12_000
                    if ts_ms >= cutoff_ms:
                        break
                    hs = _estimate_half_spread(canon, mid_p)
                    dec = 5 if mid_p < 10 else 3
                    synth.append(
                        {
                            "ts_ms": ts_ms,
                            "symbol": canon,
                            "bid": round(mid_p - hs, dec),
                            "ask": round(mid_p + hs, dec),
                            "price": round(mid_p, dec),
                            "side": "buy" if mid_p >= prev_p else "sell",
                            "source": "history_seed",
                        }
                    )
                    prev_p = mid_p
            if synth:
                live_ticks = (synth + live_ticks)[-limit:]
                market_closed_session = True

    now_ms = int(datetime.now(UTC).timestamp() * 1000)
    if live_ticks:
        last_ts = int(live_ticks[-1].get("ts_ms") or 0)
        if last_ts > 0 and (now_ms - last_ts) > 120_000:
            market_closed_session = True

    spread_usd = 0.0
    spread_bps = 0.0
    if ob and ob.get("bids") and ob.get("asks"):
        best_bid = float(ob["bids"][0][0])
        best_ask = float(ob["asks"][0][0])
        if best_bid > 0 and best_ask >= best_bid:
            spread_usd = round(best_ask - best_bid, 5)
            mid = (best_ask + best_bid) / 2.0
            spread_bps = round((spread_usd / mid) * 10_000.0, 2) if mid > 0 else 0.0
    elif live_ticks:
        last_t = live_ticks[-1]
        best_bid = float(last_t.get("bid") or 0.0)
        best_ask = float(last_t.get("ask") or best_bid)
        if best_bid > 0 and best_ask >= best_bid:
            spread_usd = round(best_ask - best_bid, 5)
            mid = (best_ask + best_bid) / 2.0
            spread_bps = round((spread_usd / mid) * 10_000.0, 2) if mid > 0 else 0.0

    return {
        "symbol": canon,
        "ticks": live_ticks,
        "orderbook": ob,
        "spread_usd": spread_usd,
        "spread_bps": spread_bps,
        "market_closed_session": market_closed_session,
    }


@router.get("/charts/state/{symbol}")
async def get_chart_state(
    symbol: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    sym = symbol.strip().upper()
    row = (
        await db.execute(select(ChartState).where(ChartState.user_id == user.id, ChartState.symbol == sym))
    ).scalar_one_or_none()
    if not row:
        return {
            "symbol": sym,
            "timeframe": "H1",
            "indicators_json": {},
            "drawings_json": [],
            "filters_json": {},
            "updated_at": None,
        }
    return {
        "symbol": row.symbol,
        "timeframe": row.timeframe,
        "indicators_json": row.indicators_json or {},
        "drawings_json": row.drawings_json or [],
        "filters_json": row.filters_json or {},
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


@router.put("/charts/state/{symbol}")
async def upsert_chart_state(
    symbol: str,
    body: ChartStateUpsert,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    sym = symbol.strip().upper()
    now = datetime.now(UTC)
    row = (
        await db.execute(select(ChartState).where(ChartState.user_id == user.id, ChartState.symbol == sym))
    ).scalar_one_or_none()
    if row is None:
        row = ChartState(
            user_id=user.id,
            symbol=sym,
            timeframe=body.timeframe,
            indicators_json=body.indicators_json,
            drawings_json=body.drawings_json,
            filters_json=body.filters_json,
            updated_at=now,
        )
        db.add(row)
    else:
        row.timeframe = body.timeframe
        row.indicators_json = body.indicators_json
        row.drawings_json = body.drawings_json
        row.filters_json = body.filters_json
        row.updated_at = now
    await db.commit()
    out = {
        "symbol": row.symbol,
        "timeframe": row.timeframe,
        "indicators_json": row.indicators_json or {},
        "drawings_json": row.drawings_json or [],
        "filters_json": row.filters_json or {},
        "updated_at": row.updated_at.isoformat(),
    }
    await ws_hub.broadcast_entity_changed("chart_state", "updated", sym, out)
    return out


def _ema(vals: list[float], period: int) -> list[float]:
    if not vals:
        return []
    k = 2.0 / (period + 1)
    out = [vals[0]]
    for v in vals[1:]:
        out.append(v * k + out[-1] * (1.0 - k))
    return out


def _rsi14(vals: list[float]) -> float:
    if len(vals) < 15:
        return 50.0
    gains = [max(0.0, vals[i] - vals[i - 1]) for i in range(1, len(vals))]
    losses = [max(0.0, vals[i - 1] - vals[i]) for i in range(1, len(vals))]
    avg_g = sum(gains[-14:]) / 14.0
    avg_l = sum(losses[-14:]) / 14.0
    if avg_l < 1e-12:
        return 100.0 if avg_g > 0 else 50.0
    rs = avg_g / avg_l
    return round(100.0 - (100.0 / (1.0 + rs)), 1)


def _adx14(highs: list[float], lows: list[float], closes: list[float]) -> float:
    n = min(len(highs), len(lows), len(closes))
    if n < 16:
        return 20.0
    trs, plus_dms, minus_dms = [], [], []
    for i in range(1, n):
        tr = max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
        up = highs[i] - highs[i - 1]
        dn = lows[i - 1] - lows[i]
        trs.append(tr)
        plus_dms.append(up if up > dn and up > 0 else 0.0)
        minus_dms.append(dn if dn > up and dn > 0 else 0.0)
    tr14 = sum(trs[-14:]) or 1e-9
    pdi = 100.0 * (sum(plus_dms[-14:]) / tr14)
    mdi = 100.0 * (sum(minus_dms[-14:]) / tr14)
    denom = pdi + mdi
    if denom < 1e-9:
        return 15.0
    return round(100.0 * abs(pdi - mdi) / denom, 1)


@router.get("/charts/mtf-confluence/{symbol}")
async def get_mtf_confluence(
    symbol: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Compute MTF Confluence strip (M5 | M15 | H1 | H4 | D1) using EMA20/50, RSI14, ADX14, Supertrend."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    tfs = ["M5", "M15", "H1", "H4", "D1"]
    results: list[dict[str, Any]] = []

    for tf in tfs:
        rows = (
            (
                await db.execute(
                    select(MarketBar)
                    .where(sql_symbol_match(MarketBar.symbol, canon), MarketBar.timeframe == tf)
                    .order_by(MarketBar.bar_time.desc())
                    .limit(120)
                )
            )
            .scalars()
            .all()
        )
        bars = list(reversed(rows))
        if len(bars) < 20:
            try:
                ext_bars = await market_data.fetch_public_klines(canon, tf, limit=80)
                closes = [float(b["close"]) for b in ext_bars]
                highs = [float(b["high"]) for b in ext_bars]
                lows = [float(b["low"]) for b in ext_bars]
            except Exception:  # noqa: BLE001
                closes, highs, lows = [], [], []
        else:
            closes = [float(b.close) for b in bars]
            highs = [float(b.high) for b in bars]
            lows = [float(b.low) for b in bars]

        if len(closes) < 15:
            results.append(
                {
                    "timeframe": tf,
                    "bias": "NEUTRAL",
                    "score": 0,
                    "ema_trend": "NEUTRAL",
                    "rsi": 50.0,
                    "adx": 0.0,
                    "supertrend": "NEUTRAL",
                }
            )
            continue

        ema20 = _ema(closes, 20)[-1]
        ema50 = _ema(closes, min(50, len(closes)))[-1]
        last_c = closes[-1]
        rsi = _rsi14(closes)
        adx = _adx14(highs, lows, closes)

        if ema20 > ema50 and last_c >= ema20:
            ema_trend = "BULL"
        elif ema20 < ema50 and last_c <= ema20:
            ema_trend = "BEAR"
        else:
            ema_trend = "NEUTRAL"
        atr = sum(max(hi - lo, 1e-9) for hi, lo in zip(highs[-14:], lows[-14:], strict=False)) / 14.0
        hl2 = (highs[-1] + lows[-1]) / 2.0
        if last_c > hl2 - 1.5 * atr and last_c >= ema20:
            supertrend = "BULL"
        elif last_c < hl2 + 1.5 * atr and last_c <= ema20:
            supertrend = "BEAR"
        else:
            supertrend = "NEUTRAL"

        score = 0
        if ema_trend == "BULL":
            score += 1
        elif ema_trend == "BEAR":
            score -= 1
        if supertrend == "BULL":
            score += 1
        elif supertrend == "BEAR":
            score -= 1
        if rsi >= 55:
            score += 1
        elif rsi <= 45:
            score -= 1

        bias = "BULL" if score >= 2 else "BEAR" if score <= -2 else "NEUTRAL"
        results.append(
            {
                "timeframe": tf,
                "bias": bias,
                "score": score,
                "ema_trend": ema_trend,
                "rsi": rsi,
                "adx": adx,
                "supertrend": supertrend,
            }
        )

    bulls = sum(1 for r in results if r["bias"] == "BULL")
    bears = sum(1 for r in results if r["bias"] == "BEAR")
    overall = "BULL" if bulls >= 3 else "BEAR" if bears >= 3 else "NEUTRAL"
    return {"symbol": canon, "overall": overall, "timeframes": results}


@router.get("/charts/markers/{symbol}")
async def get_chart_markers(
    symbol: str,
    account_id: str | None = None,
    magic_number: int | None = None,
    limit: int = Query(default=1000, ge=10, le=2000),
    from_ts: int | None = None,
    to_ts: int | None = None,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Return chart overlay markers: MT5 trade Entry->Exit pairs (PnL $) and macro/earnings/dividend events."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    acc_map = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}

    stmt = (
        select(Deal)
        .where(sql_symbol_match(Deal.symbol, canon), Deal.deal_type.in_([0, 1]))
        .order_by(Deal.time_msc.desc())
        .limit(limit * 4)
    )
    if from_ts is not None:
        stmt = stmt.where(Deal.time_msc >= from_ts)
    if to_ts is not None:
        stmt = stmt.where(Deal.time_msc < to_ts)
    if account_id:
        stmt = stmt.where(Deal.account_id == account_id)
    if magic_number is not None:
        stmt = stmt.where(Deal.magic_number == magic_number)
    deals = list(reversed((await db.execute(stmt)).scalars().all()))
    pos_keys = {(d.account_id, d.position_id) for d in deals if d.entry_type in (1, 2) and d.position_id}
    if pos_keys:
        older_entries = (await db.execute(select(Deal).where(
            sql_symbol_match(Deal.symbol, canon), Deal.entry_type == 0,
            Deal.position_id.in_({position_id for _, position_id in pos_keys}),
        ))).scalars().all()
        known = {d.id for d in deals}
        deals.extend(d for d in older_entries if d.id not in known and (d.account_id, d.position_id) in pos_keys)
        deals.sort(key=lambda d: (d.time_msc, d.mt5_deal_ticket))

    # Pair entry -> exit by (account_id, position_id)
    by_pos: dict[tuple[str, int], list[Deal]] = {}
    for d in deals:
        if d.position_id and d.position_id > 0:
            by_pos.setdefault((d.account_id, int(d.position_id)), []).append(d)

    trade_markers: list[dict[str, Any]] = []
    for (_, pos_id), grp in by_pos.items():
        ins = [x for x in grp if x.entry_type == 0]
        outs = [x for x in grp if x.entry_type in (1, 2)]
        entry_deals = ins if ins else [grp[0]]
        last_out = outs[-1] if outs else None
        acc = acc_map.get(entry_deals[0].account_id)
        div = acc.currency_divisor if acc and acc.currency_divisor else 1.0
        currency = (acc.currency or "USD").upper() if acc else "USD"
        total_pnl_raw = (
            sum(float(x.profit + x.commission + x.swap + x.fee) for x in outs)
            if outs
            else 0.0
        )
        total_pnl_usd = (
            round(
                sum(
                    float(x.net_profit_usd)
                    if x.net_profit_usd != 0.0
                    else account_amount_to_usd(x.profit + x.commission + x.swap + x.fee, currency, div)
                    for x in outs
                ),
                2,
            )
            if outs
            else 0.0
        )
        total_vol = sum(float(x.volume or 0.0) for x in entry_deals) or 1.0
        for idx, entry_deal in enumerate(entry_deals):
            side = "BUY" if entry_deal.deal_type == 0 else "SELL"
            share = (float(entry_deal.volume or 0.0) / total_vol) if len(entry_deals) > 1 else 1.0
            trade_markers.append(
                {
                    "position_id": pos_id,
                    "deal_ticket": entry_deal.mt5_deal_ticket,
                    "leg_index": idx,
                    "account_id": entry_deal.account_id,
                    "account_currency": currency,
                    "symbol": entry_deal.symbol,
                    "magic_number": entry_deal.magic_number,
                    "side": side,
                    "volume": entry_deal.volume,
                    "entry_time": entry_deal.time_msc // 1000,
                    "entry_time_msc": entry_deal.time_msc,
                    "entry_price": entry_deal.price,
                    "exit_time": (last_out.time_msc // 1000) if last_out else None,
                    "exit_time_msc": last_out.time_msc if last_out else None,
                    "exit_price": last_out.price if last_out else None,
                    "pnl_usd": round(total_pnl_usd * share, 2),
                    "pnl_raw": round(total_pnl_raw * share, 2),
                }
            )

    # High-impact macro events (CPI / FOMC / NFP / GDP / ECB / Earnings / Dividends)
    ev_rows = (
        (
            await db.execute(
                select(EconomicEvent)
                .where(EconomicEvent.impact.in_(["High", "HIGH", "Medium"]))
                .order_by(EconomicEvent.event_time.desc())
                .limit(60)
            )
        )
        .scalars()
        .all()
    )
    event_markers: list[dict[str, Any]] = []
    for ev in ev_rows:
        t_up = (ev.title or "").upper()
        kind = "MACRO"
        badge = "M"
        if any(k in t_up for k in ("EARNINGS", "EPS", "ОТЧЁТ")):
            kind = "EARNINGS"
            badge = "E"
        elif any(k in t_up for k in ("DIVIDEND", "EX-DIV", "ДИВИДЕНД")):
            kind = "DIVIDEND"
            badge = "D"
        elif any(k in t_up for k in ("CPI", "FOMC", "NFP", "PAYROLL", "FED", "ECB", "RATE")):
            kind = "MACRO"
            badge = (
                "CPI"
                if "CPI" in t_up
                else "FOMC"
                if "FOMC" in t_up or "FED" in t_up
                else "NFP"
                if "NFP" in t_up or "PAYROLL" in t_up
                else "!"
            )
        event_markers.append(
            {
                "id": ev.id,
                "kind": kind,
                "badge": badge,
                "title": ev.title,
                "currency": ev.currency,
                "impact": ev.impact,
                "time": int(ev.event_time.timestamp()),
            }
        )

    return {
        "symbol": canon,
        "trades": trade_markers[-limit:],
        "deals": [
            {"id": d.id, "position_id": d.position_id, "account_id": d.account_id,
             "mt5_deal_ticket": d.mt5_deal_ticket, "magic_number": d.magic_number,
             "side": "BUY" if d.deal_type == 0 else "SELL",
             "entry": "IN" if d.entry_type == 0 else "OUT",
             "volume": d.volume, "price": d.price, "time_msc": d.time_msc,
             "net_profit_usd": d.net_profit_usd}
            for d in deals
        ],
        "events": event_markers,
    }


@router.get("/charts/providers")
async def get_chart_providers(
    symbol: str = Query(default="BTCUSD", min_length=1, max_length=24),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Return active chart providers filtered by symbol asset class (1-to-1 with live backend cascade)."""
    return market_data.list_chart_providers_for_symbol(symbol, settings=settings)


@router.get("/charts/{asset_code}")
async def get_asset_chart_bundle(
    asset_code: str,
    timeframe: str = Query(default="M5", pattern="^(M1|M5|M15|M30|H1|H4|D1|W1)$"),
    account_id: str | None = None,
    magic_number: int | None = None,
    limit: int = Query(default=1000, ge=20, le=2000),
    market_only: bool = Query(default=False),
    provider: str = Query(default="auto"),
    before: int | None = Query(default=None),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Return multi-day OHLCV candles, server-computed 24h market stats, positions, deals, and chart state."""
    t0_ms = int(datetime.now(UTC).timestamp() * 1000)
    user_id = str(user.id)
    raw_code = asset_code.strip().upper()
    code = canonical_asset_code(raw_code) or raw_code
    asset = (await db.execute(select(AssetHub).where(AssetHub.code == code))).scalar_one_or_none()
    if asset is None and raw_code != code:
        asset = (await db.execute(select(AssetHub).where(AssetHub.code == raw_code))).scalar_one_or_none()
    broker_syms = list(asset.broker_symbols) if asset and asset.broker_symbols else [code]
    asset_logo_url = str(asset.logo_url) if asset and asset.logo_url else f"/api/v1/assets/logo/{code}"
    symbols = expand_symbol_variants(code, broker_syms)

    mt5_bars: list[dict[str, Any]] = []
    if not market_only and before is None:
        # 1. Candles from MT5 DB (legacy backward-compat mode when market_only=False)
        bars = (
            (
                await db.execute(
                    select(MarketBar)
                    .where(sql_symbol_match(MarketBar.symbol, code, broker_syms), MarketBar.timeframe == timeframe)
                    .order_by(MarketBar.bar_time.desc())
                    .limit(limit * 2)
                )
            )
            .scalars()
            .all()
        )
        mt5_by_time: dict[int, dict[str, Any]] = {}
        for b in reversed(bars):
            bt = int(b.bar_time)
            prev = mt5_by_time.get(bt)
            if prev is None or b.volume >= prev["volume"]:
                mt5_by_time[bt] = {
                    "time": bt,
                    "open": float(b.open),
                    "high": float(b.high),
                    "low": float(b.low),
                    "close": float(b.close),
                    "volume": int(b.volume or 0),
                }
        mt5_bars = [mt5_by_time[t] for t in sorted(mt5_by_time.keys())][-limit:]

    # 2. Direct market data history (when market_only=True, live MT5 feeder is active, or DB bars are stale)
    bars_out = mt5_bars
    source = "mt5_live" if mt5_bars else "market_history"
    ydata_meta: dict[str, Any] = {}
    min_history_bars = min(limit, 320)
    explicit_provider = (provider or "auto").strip().lower() not in ("", "auto")
    mt5_feeder_active = False
    with contextlib.suppress(Exception):
        from app.modules.mt5_feed.router import mt5_feed_manager

        mt5_feeder_active = mt5_feed_manager.is_connected()
    tf_sec_map = {"M1": 60, "M5": 300, "M15": 900, "M30": 1800, "H1": 3600, "H4": 14400, "D1": 86400, "W1": 604800}
    tf_sec = tf_sec_map.get(timeframe, 300)
    db_bars_stale = bool(
        mt5_bars and (int(datetime.now(UTC).timestamp()) - int(mt5_bars[-1]["time"])) > tf_sec * 2
    )
    if (
        market_only
        or before is not None
        or explicit_provider
        or mt5_feeder_active
        or db_bars_stale
        or len(mt5_bars) < min_history_bars
    ):
        try:
            ydata = await fetch_yahoo_chart(code, timeframe, provider=provider, before_ts=before)
            ydata_meta = ydata
            up_raw = [
                {
                    "time": int(ub["time"]),
                    "open": float(ub["open"]),
                    "high": float(ub["high"]),
                    "low": float(ub["low"]),
                    "close": float(ub["close"]),
                    "volume": float(ub.get("volume") or 0),
                }
                for ub in (ydata.get("bars") or [])
                if ub.get("time") and ub.get("close") and (before is None or int(ub["time"]) < int(before))
            ]
            ydata_source = str(ydata.get("source") or "market_history")
            wants_mt5_provider = (provider or "").strip().lower() in ("mt5_exness", "mt5", "exness")
            keep_fresh_mt5_db = bool(
                wants_mt5_provider
                and not market_only
                and before is None
                and mt5_bars
                and not db_bars_stale
                and not ydata_source.startswith("mt5")
            )
            prefer_upstream = (
                not keep_fresh_mt5_db
                and (
                    market_only
                    or before is not None
                    or explicit_provider
                    or not mt5_bars
                    or ydata_source.startswith("mt5")
                )
            )
            if prefer_upstream and up_raw:
                dedup_up: dict[int, dict[str, Any]] = {ub["time"]: ub for ub in up_raw}
                bars_out = [dedup_up[t] for t in sorted(dedup_up.keys())][-limit:]
                source = ydata_source
            elif up_raw:
                first_mt5 = mt5_bars[0]
                older = [ub for ub in up_raw if ub["time"] < first_mt5["time"]]
                if older:
                    seam_ref = older[-1]["close"]
                    delta = first_mt5["open"] - seam_ref
                    if seam_ref > 0 and abs(delta) / seam_ref < 0.05:
                        older = [
                            {
                                "time": ub["time"],
                                "open": round(ub["open"] + delta, 5),
                                "high": round(ub["high"] + delta, 5),
                                "low": round(ub["low"] + delta, 5),
                                "close": round(ub["close"] + delta, 5),
                                "volume": ub["volume"],
                            }
                            for ub in older
                        ]
                    merged_by_time: dict[int, dict[str, Any]] = {}
                    for ub in older:
                        merged_by_time[ub["time"]] = ub
                    for mb in mt5_bars:
                        merged_by_time[mb["time"]] = mb
                    bars_out = [merged_by_time[t] for t in sorted(merged_by_time.keys())][-limit:]
                    source = "mt5_merged"
            if bars_out and before is None:
                bars_out = market_data.sanitize_ohlc_bars(bars_out)[-limit:]
                cache_key = f"chart_bars:{code}:{timeframe}"
                try:
                    existing_cache = await db.get(MarketCache, cache_key)
                    payload_c = {"bars": bars_out[-600:], "source": source, "price": ydata_meta.get("price")}
                    if existing_cache is None:
                        db.add(MarketCache(cache_key=cache_key, payload_json=payload_c, updated_at=datetime.now(UTC)))
                    else:
                        existing_cache.payload_json = payload_c
                        existing_cache.updated_at = datetime.now(UTC)
                    await db.commit()
                except Exception:
                    await db.rollback()
        except Exception:
            if not bars_out and before is None:
                # Fallback to last known good cached bars in DB so chart never opens empty on F5
                for tf_try in (timeframe, "H1", "D1"):
                    cached_row = await db.get(MarketCache, f"chart_bars:{code}:{tf_try}")
                    if cached_row and isinstance(cached_row.payload_json, dict) and cached_row.payload_json.get("bars"):
                        bars_out = market_data.sanitize_ohlc_bars(list(cached_row.payload_json["bars"]))[-limit:]
                        source = f"{cached_row.payload_json.get('source', 'cache')}_cached"
                        break
            if not bars_out:
                source = "mt5_live" if mt5_bars else "unavailable"

    if before is not None and len(bars_out) < 20:
        db_older_rows = (
            (
                await db.execute(
                    select(MarketBar)
                    .where(
                        sql_symbol_match(MarketBar.symbol, code, broker_syms),
                        MarketBar.timeframe == timeframe,
                        MarketBar.bar_time < int(before),
                    )
                    .order_by(MarketBar.bar_time.desc())
                    .limit(limit)
                )
            )
            .scalars()
            .all()
        )
        if db_older_rows:
            merged_older: dict[int, dict[str, Any]] = {int(b["time"]): b for b in bars_out}
            for r in db_older_rows:
                t_sec = int(r.bar_time)
                if t_sec < int(before) and t_sec not in merged_older:
                    merged_older[t_sec] = {
                        "time": t_sec,
                        "open": float(r.open),
                        "high": float(r.high),
                        "low": float(r.low),
                        "close": float(r.close),
                        "volume": float(r.volume or 0),
                    }
            bars_out = [merged_older[t] for t in sorted(merged_older.keys())][-limit:]
            if source in ("unavailable", ""):
                source = "mt5_db"

    # Always enforce strict server-side OHLC sanitization before stats & response
    bars_out = market_data.sanitize_ohlc_bars(bars_out)[-limit:]

    # Server-side 24h market statistics
    latency_ms = max(1, int(datetime.now(UTC).timestamp() * 1000) - t0_ms)
    now_sec = int(datetime.now(UTC).timestamp())
    cutoff_24h = now_sec - 86400
    bars_24h = [b for b in bars_out if int(b["time"]) >= cutoff_24h] or bars_out[-24:]
    last_price = float(bars_out[-1]["close"]) if bars_out else float(ydata_meta.get("price") or 0.0)
    open_24h = float(bars_24h[0]["open"]) if bars_24h else last_price
    high_24h = max((float(b["high"]) for b in bars_24h), default=last_price)
    low_24h = min((float(b["low"]) for b in bars_24h), default=last_price)
    vol_24h = sum(float(b.get("volume") or 0.0) for b in bars_24h)
    change_24h_pct = (
        round(((last_price - open_24h) / open_24h) * 100.0, 2)
        if open_24h > 0
        else float(ydata_meta.get("change_pct") or 0.0)
    )
    ob = market_ws_hub.get_latest_orderbook(code)
    spread_usd = 0.0
    spread_bps = 0.0
    if ob and ob.get("bids") and ob.get("asks"):
        bb = float(ob["bids"][0][0])
        ba = float(ob["asks"][0][0])
        if bb > 0 and ba >= bb:
            spread_usd = round(ba - bb, 5)
            spread_bps = round((spread_usd / ((ba + bb) / 2.0)) * 10_000.0, 2)
    elif last_price > 0:
        hs = _estimate_half_spread(code, last_price)
        spread_usd = round(hs * 2.0, 5)
        spread_bps = round((spread_usd / last_price) * 10_000.0, 2)

    actual_provider = source if source and source not in ("unavailable", "market_history") else provider
    market_stats = {
        "price": round(last_price, 5),
        "change_pct": change_24h_pct,
        "high_24h": round(high_24h, 5),
        "low_24h": round(low_24h, 5),
        "volume_24h": round(vol_24h, 2),
        "spread_usd": spread_usd,
        "spread_bps": spread_bps,
        "provider": actual_provider,
        "latency_ms": latency_ms,
    }

    # 3. Accounts map
    accounts = (await db.execute(select(TradingAccount))).scalars().all()
    acc_map = {a.id: a for a in accounts}

    # 4. Live open positions across all broker symbol variants
    pos_stmt = select(OpenPositionLive).where(sql_symbol_match(OpenPositionLive.symbol, code, broker_syms))
    if account_id:
        pos_stmt = pos_stmt.where(OpenPositionLive.account_id == account_id)
    if magic_number is not None:
        pos_stmt = pos_stmt.where(OpenPositionLive.magic_number == magic_number)
    open_positions = (await db.execute(pos_stmt)).scalars().all()

    # Load exits in the actual candle window and their matching entries, even when
    # an entry precedes the first visible candle. Never cap at the old 300 deals.
    earliest_ms = int(bars_out[0]["time"] * 1000) if bars_out else 0
    latest_ms = int(bars_out[-1]["time"] * 1000) if bars_out else 0
    deals_stmt = select(Deal).where(sql_symbol_match(Deal.symbol, code, broker_syms), Deal.deal_type.in_([0, 1]))
    if earliest_ms:
        deals_stmt = deals_stmt.where(Deal.time_msc >= earliest_ms)
    if latest_ms:
        deals_stmt = deals_stmt.where(Deal.time_msc < latest_ms + 86_400_000)
    deals_stmt = deals_stmt.order_by(Deal.time_msc.desc()).limit(2000)
    if account_id:
        deals_stmt = deals_stmt.where(Deal.account_id == account_id)
    if magic_number is not None:
        deals_stmt = deals_stmt.where(Deal.magic_number == magic_number)
    deals = (await db.execute(deals_stmt)).scalars().all()
    closed_positions = {(d.account_id, d.position_id) for d in deals if d.entry_type in (1, 2) and d.position_id}
    if closed_positions:
        entries = (await db.execute(
            select(Deal).where(
                sql_symbol_match(Deal.symbol, code, broker_syms),
                Deal.position_id.in_({position_id for _, position_id in closed_positions}),
                Deal.entry_type == 0,
                Deal.deal_type.in_([0, 1]),
            )
        )).scalars().all()
        known = {d.id for d in deals}
        deals.extend(d for d in entries if d.id not in known and (d.account_id, d.position_id) in closed_positions)

    # 6. Saved chart state for current user
    saved_state = (
        await db.execute(select(ChartState).where(ChartState.user_id == user_id, ChartState.symbol == code))
    ).scalar_one_or_none()

    return {
        "asset_code": code,
        "timeframe": timeframe,
        "source": source,
        "logo_url": asset_logo_url,
        "symbols": symbols[:25],
        "bars": bars_out,
        "market_stats": market_stats,
        "chart_state": {
            "timeframe": saved_state.timeframe,
            "indicators_json": saved_state.indicators_json or {},
            "drawings_json": saved_state.drawings_json or [],
            "filters_json": saved_state.filters_json or {},
            "updated_at": saved_state.updated_at.isoformat() if saved_state.updated_at else None,
        }
        if saved_state
        else None,
        "open_positions": [
            {
                "position_ticket": p.position_ticket,
                "account_id": p.account_id,
                "account_name": acc_map[p.account_id].name if p.account_id in acc_map else "",
                "currency": acc_map[p.account_id].currency if p.account_id in acc_map else "USD",
                "magic_number": p.magic_number,
                "symbol": p.symbol,
                "side": p.side,
                "volume": p.volume,
                "open_price": p.open_price,
                "current_price": p.current_price,
                "sl": p.sl,
                "tp": p.tp,
                "profit_usd": p.profit_usd,
                "mae_usd": p.mae_usd,
                "mfe_usd": p.mfe_usd,
                "open_time": p.open_time,
            }
            for p in open_positions
        ],
        "deals": [
            {
                "id": d.id,
                "mt5_deal_ticket": d.mt5_deal_ticket,
                "account_id": d.account_id,
                "account_name": acc_map[d.account_id].name if d.account_id in acc_map else "",
                "currency": acc_map[d.account_id].currency if d.account_id in acc_map else "USD",
                "position_id": d.position_id,
                "magic_number": d.magic_number,
                "symbol": d.symbol,
                "side": "BUY" if d.deal_type == 0 else "SELL",
                "entry": "IN" if d.entry_type == 0 else "OUT" if d.entry_type == 1 else "INOUT",
                "volume": d.volume,
                "price": d.price,
                "net_profit_usd": d.net_profit_usd,
                "commission": d.commission,
                "swap": d.swap,
                "time_sec": d.time_msc // 1000,
                "time_msc": d.time_msc,
                "comment": d.comment,
            }
            for d in deals
        ],
        "has_more": len(bars_out) >= 20,
        "mt5_zones_series": await get_zone_series(code, timeframe, db=db) if before is None else [],
    }


async def _authenticate_ws_and_portfolio(
    ws: WebSocket,
    db: AsyncSession,
    settings: Settings,
) -> dict[str, Any] | None:
    token = ws.cookies.get("ht_access_token") or ws.query_params.get("token")
    if not token:
        return None
    try:
        payload = decode_token(token, settings, expected_type="access")
    except jwt.PyJWTError:
        return None

    user_id = payload.get("sub")
    if not user_id:
        return None

    sid = payload.get("sid")
    if sid:
        session = await db.get(UserSession, sid)
        if not session or session.user_id != user_id or session.revoked:
            return None
        exp = session.expires_at
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=UTC)
        if exp <= datetime.now(UTC):
            return None

    user = await db.get(User, user_id)
    if not user or not user.is_active:
        return None

    accounts = (await db.execute(select(TradingAccount).where(TradingAccount.is_demo.is_(False)))).scalars().all()
    live_acc_ids = [a.id for a in accounts]
    open_positions = (
        (await db.execute(select(OpenPositionLive).where(OpenPositionLive.account_id.in_(live_acc_ids))))
        .scalars()
        .all()
        if live_acc_ids
        else []
    )
    robots = (
        (await db.execute(select(Robot).where(Robot.is_active.is_(True), Robot.account_id.in_(live_acc_ids))))
        .scalars()
        .all()
        if live_acc_ids
        else []
    )

    now_utc = datetime.now(UTC)
    today_start = int(now_utc.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    realized_today = 0.0
    if live_acc_ids:
        from sqlalchemy import func as sa_func

        realized_today = float(
            (
                await db.execute(
                    select(sa_func.coalesce(sa_func.sum(Deal.net_profit_usd), 0)).where(
                        Deal.account_id.in_(live_acc_ids),
                        Deal.entry_type.in_([1, 2]),
                        Deal.deal_type.in_([0, 1]),
                        Deal.time_msc >= today_start,
                        Deal.time_msc < today_start + 86_400_000,
                    )
                )
            ).scalar_one()
            or 0.0
        )
    floating_usd = sum_accounts_usd(accounts, "last_floating_pnl")

    return {
        "user_id": user.id,
        "total_balance_usd": sum_accounts_usd(accounts, "last_balance"),
        "total_equity_usd": sum_accounts_usd(accounts, "last_equity"),
        "total_floating_pnl_usd": floating_usd,
        "pnl_today_usd": round(realized_today + floating_usd, 2),
        "accounts_count": len(accounts),
        "open_positions_count": len(open_positions),
        "active_robots_count": sum(
            effective_robot_status(robot, next((a for a in accounts if a.id == robot.account_id), None)) == "RUNNING"
            for robot in robots
        ),
    }


async def _safe_ws_close(ws: WebSocket, *, code: int, reason: str) -> None:
    """Close a WebSocket safely even if the client already disconnected before accept()."""
    with contextlib.suppress(WebSocketDisconnect, RuntimeError):
        await ws.close(code=code, reason=reason)


async def _run_ws_session(
    ws: WebSocket,
    settings: Settings,
    *,
    channels: set[str] | None = None,
) -> None:
    db_override = ws.app.dependency_overrides.get(get_db)
    portfolio: dict[str, Any] | None = None
    if db_override is not None:
        gen = db_override()
        db = await anext(gen)
        try:
            portfolio = await _authenticate_ws_and_portfolio(ws, db, settings)
        finally:
            with contextlib.suppress(StopAsyncIteration):
                await anext(gen)
    else:
        factory = get_session_factory()
        async with factory() as db:
            portfolio = await _authenticate_ws_and_portfolio(ws, db, settings)

    if portfolio is None:
        await _safe_ws_close(ws, code=status.WS_1008_POLICY_VIOLATION, reason="Authentication required")
        return

    accepted = await ws_hub.connect(ws, send_welcome=True, portfolio=portfolio, channels=channels)
    if not accepted:
        return
    heartbeat_task = asyncio.create_task(ws_hub.run_heartbeat_loop(ws, interval_sec=10.0))
    try:
        while True:
            raw = await ws.receive_text()
            await ws_hub.handle_client_message(ws, raw)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        heartbeat_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await heartbeat_task
        await ws_hub.disconnect(ws)


@router.websocket("/ws/live")
async def websocket_live(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Authenticated live WebSocket stream with welcome, 10s heartbeat, ping/pong RTT, and Redis Pub/Sub."""
    await _run_ws_session(ws, settings, channels=None)


@router.websocket("/ws/account")
async def websocket_account(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated account & MT5 robot telemetry WebSocket channel."""
    await _run_ws_session(ws, settings, channels={"account"})


@router.websocket("/ws/market")
async def websocket_market(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated subscription-based market data WebSocket channel (direct market WS only, no MT5 bridge)."""
    await _run_ws_session(ws, settings, channels={"market"})


@router.websocket("/ws/news")
async def websocket_news(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated real-time news & macro calendar WebSocket channel."""
    await _run_ws_session(ws, settings, channels={"news"})


@router.websocket("/ws/quant")
async def websocket_quant(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated quant analytics, stat-arb Z-Score, RVOL, GEX, and liquidations WebSocket channel."""
    await _run_ws_session(ws, settings, channels={"quant"})


@router.websocket("/ws/bmap")
async def websocket_bmap(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated global map (BMAP) AIS/ADS-B/satellites/geopolitics WebSocket channel."""
    await _run_ws_session(ws, settings, channels={"bmap"})


@router.websocket("/ws/ai")
async def websocket_ai(
    ws: WebSocket,
    settings: Settings = Depends(get_settings),
) -> None:
    """Dedicated streaming AI Inspector WebSocket channel (Section 4.2)."""
    from app.core.ai_service import collect_page_context, save_ai_interaction, stream_ai_response

    db_override = ws.app.dependency_overrides.get(get_db)

    async def _with_db(fn):
        if db_override is not None:
            gen = db_override()
            db = await anext(gen)
            try:
                return await fn(db)
            finally:
                with contextlib.suppress(StopAsyncIteration):
                    await anext(gen)
        factory = get_session_factory()
        async with factory() as db:
            return await fn(db)

    auth_info = await _with_db(lambda db: _authenticate_ws_and_portfolio(ws, db, settings))
    if not auth_info or not auth_info.get("user_id"):
        await _safe_ws_close(ws, code=status.WS_1008_POLICY_VIOLATION, reason="Authentication required")
        return

    user_id = str(auth_info["user_id"])
    try:
        await ws.accept()
        await ws.send_json({"type": "welcome", "channel": "ai", "server_time_utc": datetime.now(UTC).isoformat()})
    except (WebSocketDisconnect, RuntimeError):
        return
    try:
        while True:
            msg = await ws.receive_json()
            mtype = str(msg.get("type") or "")
            if mtype == "ping":
                await ws.send_json({"type": "pong", "ts": msg.get("ts")})
                continue
            if mtype in {"ai.ask", "ai.summary", "ask"}:
                from app.core.ai_service import build_price_forecast

                page_route = str(msg.get("page_route") or "/dashboard")
                entity_label = str(msg.get("entity_label") or "")
                symbol = str(msg.get("symbol") or "")
                prompt = str(msg.get("prompt") or "")
                language = str(msg.get("language") or "ru")
                env = str(msg.get("env") or "live")
                client_page_ctx = msg.get("page_context") if isinstance(msg.get("page_context"), dict) else None
                include_forecast = bool(msg.get("include_price_forecast")) or (
                    bool(symbol) and any(seg in page_route.lower() for seg in ("/markets/", "/portfolio/", "/hubs/"))
                )
                prompt_type = "user_question" if prompt.strip() else "auto_summary"

                await ws.send_json({"type": "ai.start", "page_route": page_route, "entity_label": entity_label})
                import functools as _ft

                ctx = await _with_db(
                    _ft.partial(
                        collect_page_context,
                        page_route=page_route,
                        entity_label=entity_label,
                        symbol=symbol,
                        env=env,
                        client_page_context=client_page_ctx,
                    )
                )
                if include_forecast:
                    forecast_obj = build_price_forecast(ctx)
                    if forecast_obj:
                        ctx["price_forecast"] = forecast_obj
                        await ws.send_json({"type": "ai.forecast", "forecast": forecast_obj})
                chunks: list[str] = []
                used_model = "freellmapi"
                try:
                    async for chunk, model_name in stream_ai_response(
                        settings, context=ctx, user_prompt=prompt, language=language
                    ):
                        chunks.append(chunk)
                        used_model = model_name
                        await ws.send_json({"type": "ai.chunk", "delta": chunk, "model": used_model})
                    full_text = "".join(chunks).strip()
                    saved = await _with_db(
                        _ft.partial(
                            save_ai_interaction,
                            user_id=user_id,
                            page_route=page_route,
                            entity_label=entity_label or symbol,
                            provider_model=used_model,
                            prompt_type=prompt_type,
                            user_prompt=prompt or f"AI Сводка: {page_route}",
                            ai_response=full_text,
                            context_snapshot=ctx,
                        )
                    )
                    await ws.send_json(
                        {
                            "type": "ai.done",
                            "interaction_id": saved.id,
                            "model": used_model,
                            "created_at_utc": saved.created_at_utc.isoformat(),
                        }
                    )
                except Exception as exc:
                    await ws.send_json({"type": "ai.error", "detail": str(exc)})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass


@router.get("/markets/rolling-windows")
async def get_market_rolling_windows(
    symbols: str = Query(..., description="Comma-separated canonical market symbols"),
    db: AsyncSession = Depends(get_db),
    _user: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Server-Owned Rolling Windows (fix-chunk-1 §11 & chunk-3 Part 0).

    Returns 24-trading-hour sparkline (`sparkline_24h`), `change_24h_pct`, and latest price
    from persisted `MarketBar` candles, falling back to cached live provider H1 candles
    (Binance / Yahoo / Tiingo / Alpaca via `fetch_yahoo_chart`) and `MarketCache` so
    `/portfolio`, `/markets`, and Ticker Tape always show real 24h % and live sparklines.
    """
    raw_list = [s.strip().upper() for s in symbols.split(",") if s.strip()][:40]
    items: dict[str, dict[str, Any]] = {}
    missing_syms: list[str] = []

    bars_by_sym: dict[str, list[tuple[float, float | None, float | None]]] = {}
    if raw_list:
        try:
            from sqlalchemy import func as sa_func

            ranked = (
                select(
                    MarketBar.symbol.label("symbol"),
                    MarketBar.bar_time.label("bar_time"),
                    MarketBar.close.label("close"),
                    MarketBar.high.label("high"),
                    MarketBar.low.label("low"),
                    sa_func.row_number()
                    .over(partition_by=MarketBar.symbol, order_by=MarketBar.bar_time.desc())
                    .label("rn"),
                )
                .where(MarketBar.symbol.in_(raw_list), MarketBar.timeframe == "H1")
                .subquery()
            )
            rows = (
                await db.execute(
                    select(ranked.c.symbol, ranked.c.close, ranked.c.high, ranked.c.low)
                    .where(ranked.c.rn <= 24)
                    .order_by(ranked.c.symbol.asc(), ranked.c.bar_time.asc())
                )
            ).all()
            for row_sym, row_close, row_high, row_low in rows:
                bars_by_sym.setdefault(str(row_sym), []).append((float(row_close or 0.0), row_high, row_low))
        except Exception:
            with contextlib.suppress(Exception):
                await db.rollback()
            bars_by_sym = {}

    for sym in raw_list:
        sym_bars = bars_by_sym.get(sym) or []
        if len(sym_bars) >= 2:
            closes = [c for c, _h, _l in sym_bars if c > 0]
            if len(closes) >= 2:
                first_px = closes[0]
                last_px = closes[-1]
                change_pct = ((last_px - first_px) / first_px * 100.0) if first_px > 0 else 0.0
                highs = [float(h) for _c, h, _l in sym_bars if h is not None] or closes
                lows = [float(lo) for _c, _h, lo in sym_bars if lo is not None] or closes
                items[sym] = {
                    "symbol": sym,
                    "price": round(last_px, 6),
                    "change_24h_pct": round(change_pct, 4),
                    "high_24h": round(max(highs), 6),
                    "low_24h": round(min(lows), 6),
                    "sparkline_24h": closes,
                    "source": "market_bars",
                }
                continue
        missing_syms.append(sym)

    # Fetch missing symbols from MarketCache or live providers in parallel (cached 120s)
    if missing_syms:
        sem = asyncio.Semaphore(6)

        async def _load_provider_window(sym: str) -> tuple[str, dict[str, Any] | None]:
            try:
                async with sem:

                    async def _fetch() -> dict[str, Any] | None:
                        try:
                            ydata = await fetch_yahoo_chart(sym, "H1", allow_twelvedata=False)
                        except Exception:
                            ydata = None
                        raw_bars = (ydata or {}).get("bars") or []
                        if len(raw_bars) < 2:
                            try:
                                ydata = await fetch_yahoo_chart(sym, "D1", allow_twelvedata=False)
                                raw_bars = (ydata or {}).get("bars") or []
                            except Exception:
                                raw_bars = []
                        tail = raw_bars[-24:]
                        closes: list[float] = []
                        highs: list[float] = []
                        lows: list[float] = []
                        for b in tail:
                            try:
                                c_val = float(b.get("close") or 0)
                                if c_val <= 0:
                                    continue
                                closes.append(c_val)
                                highs.append(float(b.get("high") or c_val))
                                lows.append(float(b.get("low") or c_val))
                            except Exception:
                                continue
                        if len(closes) < 2:
                            return None
                        first_px = closes[0]
                        last_px = closes[-1]
                        change_pct = ((last_px - first_px) / first_px * 100.0) if first_px > 0 else 0.0
                        return {
                            "symbol": sym,
                            "price": round(last_px, 6),
                            "change_24h_pct": round(change_pct, 4),
                            "high_24h": round(max(highs), 6),
                            "low_24h": round(min(lows), 6),
                            "sparkline_24h": closes,
                            "source": str((ydata or {}).get("source") or "provider_h1"),
                        }

                    res = await market_data.cached_call(f"rolling24h:{sym}", 120.0, _fetch)
                    return sym, res
            except Exception:
                return sym, None

        fetched = await asyncio.gather(*(_load_provider_window(s) for s in missing_syms), return_exceptions=True)
        for entry in fetched:
            if isinstance(entry, Exception):
                continue
            sym, payload = entry
            try:
                if payload:
                    items[sym] = payload
                    # Persist in MarketCache for resilient weekend/offline reads
                    cache_key = f"rolling_24h:{sym}"
                    existing_cache = await db.get(MarketCache, cache_key)
                    if existing_cache:
                        existing_cache.payload_json = payload
                    else:
                        db.add(MarketCache(cache_key=cache_key, payload_json=payload))
                else:
                    # Fallback to last persisted MarketCache snapshot
                    cached_row = await db.get(MarketCache, f"rolling_24h:{sym}")
                    if (
                        cached_row
                        and isinstance(cached_row.payload_json, dict)
                        and cached_row.payload_json.get("price")
                    ):
                        items[sym] = cached_row.payload_json
            except Exception:
                with contextlib.suppress(Exception):
                    await db.rollback()
                # Final safe fallback attempt from MarketCache without crashing the batch
                with contextlib.suppress(Exception):
                    cached_row = await db.get(MarketCache, f"rolling_24h:{sym}")
                    if (
                        cached_row
                        and isinstance(cached_row.payload_json, dict)
                        and cached_row.payload_json.get("price")
                    ):
                        items[sym] = cached_row.payload_json
        with contextlib.suppress(Exception):
            await db.commit()

    return {"items": items, "server_time_utc": datetime.now(UTC).isoformat()}
