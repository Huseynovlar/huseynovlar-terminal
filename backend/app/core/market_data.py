"""Resilient multi-provider market data (Yahoo Finance + Stooq/Binance/Frankfurter fallbacks).

Fixes Yahoo ``429 Too Many Requests`` on ``query1.finance.yahoo.com/v8/finance/chart/*`` by:
  * browser-like headers + cookie/crumb session reused across requests,
  * in-process TTL cache and in-flight de-duplication of identical requests,
  * a global cooldown (exponential back-off) after a 429 so we stop hammering Yahoo,
  * provider fallbacks: Binance (crypto), Frankfurter (FX), Stooq (equities/indices/futures),
  * finally caller-supplied *stale* quotes (last cached worker quotes from ``MarketCache``).
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

_HTTPX_ASYNC_CLIENT_TYPE = httpx.AsyncClient

logger = logging.getLogger(__name__)

YAHOO_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json,text/plain,*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://finance.yahoo.com/",
}

QUOTE_TTL_SEC = 120.0
CHART_TTL_SEC = 45.0
COOLDOWN_BASE_SEC = 60.0
COOLDOWN_MAX_SEC = 900.0

PERIOD_TO_YAHOO_RANGE: dict[str, str] = {
    "1H": "5d",
    "1D": "5d",
    "24H": "5d",
    "1W": "1mo",
    "7D": "1mo",
    "1M": "3mo",
    "3M": "6mo",
    "1Y": "1y",
    "YTD": "ytd",
    "ALL": "5y",
}

_STOOQ_SPECIAL: dict[str, str] = {
    "^GSPC": "^spx",
    "^NDX": "^ndx",
    "^DJI": "^dji",
    "^VIX": "vi.f",
    "^TNX": "10usy.b",
    "GC=F": "gc.f",
    "SI=F": "si.f",
    "PL=F": "pl.f",
    "PA=F": "pa.f",
    "CL=F": "cl.f",
    "BZ=F": "cb.f",
    "NG=F": "ng.f",
    "HG=F": "hg.f",
    "DX-Y.NYB": "dx.f",
}

_cache: dict[str, tuple[float, float, Any]] = {}
_inflight: dict[str, asyncio.Future[Any]] = {}
_bg_refresh_tasks: set[asyncio.Task[Any]] = set()
_CACHE_MAX_SIZE = 2048
_state: dict[str, Any] = {"cooldown_until": 0.0, "strikes": 0, "crumb": None, "cookies": None}


def reset_state() -> None:
    """Clear caches / cooldown (used by tests)."""
    _cache.clear()
    _inflight.clear()
    _state.update({"cooldown_until": 0.0, "strikes": 0, "crumb": None, "cookies": None})


def yahoo_in_cooldown() -> bool:
    return time.monotonic() < float(_state["cooldown_until"])


def _register_429() -> None:
    _state["strikes"] = int(_state["strikes"]) + 1
    wait = min(COOLDOWN_MAX_SEC, COOLDOWN_BASE_SEC * (2 ** (int(_state["strikes"]) - 1)))
    _state["cooldown_until"] = time.monotonic() + wait
    logger.warning("yahoo: 429 received; cooling down for %.0fs", wait)


def _register_ok() -> None:
    _state["strikes"] = 0


def _cache_store(key: str, ttl: float, value: Any) -> None:
    if len(_cache) >= _CACHE_MAX_SIZE and key not in _cache:
        # Evict oldest inserted key
        oldest = next(iter(_cache), None)
        if oldest is not None:
            _cache.pop(oldest, None)
    _cache[key] = (time.monotonic(), max(1.0, float(ttl)), value)


def _schedule_swr(key: str, ttl: float, factory: Callable[[], Awaitable[Any]]) -> None:
    if key in _inflight:
        return

    async def _bg() -> None:
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        _inflight[key] = fut
        try:
            val = await factory()
            if val is not None:
                _cache_store(key, ttl, val)
            if not fut.done():
                fut.set_result(val)
        except Exception as exc:  # noqa: BLE001
            if not fut.done():
                fut.set_exception(exc)
                fut.exception()
        finally:
            _inflight.pop(key, None)

    task = asyncio.create_task(_bg())
    _bg_refresh_tasks.add(task)
    task.add_done_callback(_bg_refresh_tasks.discard)


async def cached_call(key: str, ttl: float, factory: Callable[[], Awaitable[Any]]) -> Any:
    """Bounded TTL cache + single-flight + stale-while-revalidate."""
    now = time.monotonic()
    hit = _cache.get(key)
    if hit is not None:
        stored_at, stored_ttl, value = hit
        age = now - stored_at
        if age < ttl:
            # Near expiry (last 20% of TTL) -> refresh asynchronously in background
            if ttl >= 15.0 and age >= ttl * 0.8:
                _schedule_swr(key, ttl, factory)
            return value
        # Within 45s stale grace -> serve immediately and refresh in background
        if ttl >= 15.0 and age < ttl + 45.0:
            _schedule_swr(key, ttl, factory)
            return value

    pending = _inflight.get(key)
    if pending is not None:
        return await pending
    fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
    _inflight[key] = fut
    try:
        value = await factory()
    except BaseException as exc:
        fut.set_exception(exc)
        fut.exception()  # mark retrieved
        if hit is not None:
            return hit[2]
        raise
    else:
        if value is not None:
            _cache_store(key, ttl, value)
        fut.set_result(value)
        return value
    finally:
        _inflight.pop(key, None)


def new_client(timeout: float = 8.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(connect=5.0, read=timeout, write=timeout, pool=5.0),
        limits=httpx.Limits(max_connections=80, max_keepalive_connections=25, keepalive_expiry=30.0),
        follow_redirects=True,
        headers=YAHOO_HEADERS,
    )


# ---------------------------------------------------------------------------
# Symbol helpers
# ---------------------------------------------------------------------------


_NON_CRYPTO_USD_PAIRS: set[str] = {
    "XAUUSD",
    "XAGUSD",
    "XPTUSD",
    "XPDUSD",
    "EURUSD",
    "GBPUSD",
    "AUDUSD",
    "NZDUSD",
    "CADUSD",
    "CHFUSD",
    "JPYUSD",
    "USOIL",
    "UKOIL",
}


def to_binance_symbol(sym: str) -> str | None:
    s = sym.strip().upper()
    if s.endswith("-USD") and len(s) > 4:
        return f"{s[:-4]}USDT"
    if s.endswith("USDT") and len(s) > 5 and s.isalpha():
        return s
    if s.endswith("USD") and len(s) > 4 and s.isalpha() and s not in _NON_CRYPTO_USD_PAIRS:
        return f"{s[:-3]}USDT"
    return None


def to_fx_pair(sym: str) -> tuple[str, str] | None:
    s = sym.upper()
    if not s.endswith("=X"):
        return None
    core = s[:-2]
    if len(core) == 6 and core.isalpha():
        return core[:3], core[3:]
    if len(core) == 3 and core.isalpha():
        return "USD", core
    return None


def to_stooq_symbol(sym: str) -> str | None:
    s = sym.strip()
    if not s:
        return None
    if s.upper() in _STOOQ_SPECIAL:
        return _STOOQ_SPECIAL[s.upper()]
    if s.endswith("=X") or s.upper().endswith("-USD"):
        return None
    if s.startswith("^"):
        return s.lower()
    return f"{s.lower()}.us"


# ---------------------------------------------------------------------------
# Series math
# ---------------------------------------------------------------------------


def change_from_series(series: list[tuple[int, float]], period: str, live_price: float | None = None) -> dict[str, Any]:
    """Compute price & % change over ``period`` from an ascending [(epoch_sec, close)] daily series."""
    pts = [(int(t), float(c)) for t, c in series if c is not None]
    if not pts:
        return {"price": live_price, "change_pct": None}
    price = float(live_price) if live_price else pts[-1][1]
    base: float | None = None
    now = datetime.fromtimestamp(pts[-1][0], tz=UTC)
    if period in ("1D", "24H", "1H"):
        if len(pts) >= 2:
            base = pts[-2][1]
    elif period == "ALL":
        base = pts[0][1]
    else:
        if period == "YTD":
            target = datetime(now.year, 1, 1, tzinfo=UTC)
        else:
            days = {"1W": 7, "7D": 7, "1M": 30, "3M": 91, "1Y": 365}.get(period, 7)
            target = now - timedelta(days=days)
        before = [c for t, c in pts if t <= target.timestamp()]
        base = before[-1] if before else pts[0][1]
        if period == "YTD" and not before:
            base = pts[0][1]
    chg = round((price - base) / base * 100.0, 2) if base else None
    return {"price": price, "change_pct": chg}


# ---------------------------------------------------------------------------
# Yahoo
# ---------------------------------------------------------------------------


async def _yahoo_crumb(http: httpx.AsyncClient) -> str | None:
    if _state["crumb"]:
        # Tests and adapters may pass AsyncMock instead of a real httpx client.
        if _state["cookies"] and isinstance(http, _HTTPX_ASYNC_CLIENT_TYPE):
            http.cookies.update(_state["cookies"])
        return str(_state["crumb"])
    try:
        await http.get("https://fc.yahoo.com", headers=YAHOO_HEADERS)  # sets A3 consent cookie (404 is fine)
        resp = await http.get("https://query1.finance.yahoo.com/v1/test/getcrumb", headers=YAHOO_HEADERS)
        if resp.status_code == 429:
            _register_429()
            return None
        text = resp.text.strip()
        if resp.status_code == 200 and text and "<" not in text and len(text) < 64:
            _state["crumb"] = text
            # Only inspect cookies on a real httpx client. AsyncMock exposes
            # coroutine-like attributes that can emit un-awaited coroutine warnings.
            _state["cookies"] = dict(http.cookies) if isinstance(http, _HTTPX_ASYNC_CLIENT_TYPE) else {}
            return text
    except httpx.HTTPError:
        return None
    return None


async def yahoo_get_json(
    http: httpx.AsyncClient, url: str, params: dict[str, Any], *, crumb: bool = False
) -> dict[str, Any] | None:
    """GET JSON from Yahoo honoring cooldown; returns None on 429/any failure."""
    if yahoo_in_cooldown():
        return None
    query = dict(params)
    if crumb:
        value = await _yahoo_crumb(http)
        if not value:
            return None
        query["crumb"] = value
    try:
        resp = await http.get(url, params=query, headers=YAHOO_HEADERS)
    except httpx.HTTPError:
        return None
    if resp.status_code == 429:
        _register_429()
        return None
    if resp.status_code in (401, 403):
        _state["crumb"] = None
        return None
    if resp.status_code != 200:
        return None
    _register_ok()
    try:
        data = resp.json()
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _parse_yahoo_chart(data: dict[str, Any]) -> dict[str, Any] | None:
    results = ((data.get("chart") or {}).get("result")) or []
    if not results:
        return None
    res = results[0]
    meta = res.get("meta") or {}
    quote = ((res.get("indicators") or {}).get("quote") or [{}])[0]
    stamps = res.get("timestamp") or []
    return {
        "meta": meta,
        "timestamps": stamps,
        "open": quote.get("open") or [],
        "high": quote.get("high") or [],
        "low": quote.get("low") or [],
        "close": quote.get("close") or [],
        "volume": quote.get("volume") or [],
    }


_YAHOO_WINDOW_SEC: dict[str, int] = {
    "1m": 5 * 86400,
    "5m": 25 * 86400,
    "15m": 45 * 86400,
    "30m": 45 * 86400,
    "60m": 180 * 86400,
    "1d": 365 * 86400,
    "1wk": 3 * 365 * 86400,
}


async def yahoo_chart(
    http: httpx.AsyncClient,
    sym: str,
    interval: str,
    rng: str,
    *,
    before_ts: int | None = None,
) -> dict[str, Any] | None:
    async def _go() -> dict[str, Any] | None:
        if before_ts is not None and before_ts > 0:
            win = _YAHOO_WINDOW_SEC.get(interval, 90 * 86400)
            params: dict[str, Any] = {
                "interval": interval,
                "period1": max(0, int(before_ts) - win),
                "period2": max(1, int(before_ts) - 1),
            }
        else:
            params = {"interval": interval, "range": rng}
        for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
            data = await yahoo_get_json(
                http,
                f"https://{host}/v8/finance/chart/{sym}",
                params,
            )
            parsed = _parse_yahoo_chart(data) if data else None
            if parsed and parsed.get("timestamps"):
                return parsed
        return None

    ttl = CHART_TTL_SEC if interval not in ("1d", "1wk") else QUOTE_TTL_SEC
    cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
    return await cached_call(f"y:chart:{sym}:{interval}:{rng}{cursor_tag}", ttl, _go)


async def _yahoo_quote_via_chart(http: httpx.AsyncClient, sym: str, period: str) -> dict[str, Any] | None:
    parsed = await yahoo_chart(http, sym, "1d", PERIOD_TO_YAHOO_RANGE.get(period, "5d"))
    if not parsed:
        return None
    series = [(int(t), float(c)) for t, c in zip(parsed["timestamps"], parsed["close"], strict=False) if c is not None]
    meta = parsed["meta"]
    live = meta.get("regularMarketPrice")
    out = change_from_series(series, period, float(live) if live is not None else None)
    if out["price"] is None:
        return None
    return {
        "name": meta.get("shortName") or meta.get("longName") or sym,
        "price": out["price"],
        "change_pct": out["change_pct"],
        "market_cap": None,
        "volume": meta.get("regularMarketVolume"),
        "live": True,
        "source": "yahoo",
    }


async def _yahoo_batch_quotes(http: httpx.AsyncClient, tickers: list[str]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for i in range(0, len(tickers), 50):
        chunk = tickers[i : i + 50]
        key = "y:v7:" + ",".join(chunk)

        async def _go(chunk: list[str] = chunk) -> dict[str, Any] | None:
            return await yahoo_get_json(
                http, "https://query1.finance.yahoo.com/v7/finance/quote", {"symbols": ",".join(chunk)}, crumb=True
            )

        data = await cached_call(key, QUOTE_TTL_SEC, _go)
        for q in ((data or {}).get("quoteResponse") or {}).get("result") or []:
            sym = str(q.get("symbol") or "").upper()
            if not sym or q.get("regularMarketPrice") is None:
                continue
            chg = q.get("regularMarketChangePercent")
            out[sym] = {
                "name": q.get("shortName") or q.get("longName") or sym,
                "price": round(float(q["regularMarketPrice"]), 4),
                "change_pct": round(float(chg), 2) if chg is not None else None,
                "market_cap": float(q["marketCap"]) if q.get("marketCap") else None,
                "volume": float(q["regularMarketVolume"]) if q.get("regularMarketVolume") else None,
                "live": True,
                "source": "yahoo",
            }
    return out


# ---------------------------------------------------------------------------
# Fallback providers (daily series: [(epoch_sec, close)])
# ---------------------------------------------------------------------------


async def binance_daily_series(http: httpx.AsyncClient, sym: str, limit: int = 400) -> list[tuple[int, float]] | None:
    pair = to_binance_symbol(sym)
    if not pair:
        return None

    async def _go() -> list[tuple[int, float]] | None:
        try:
            resp = await http.get(
                "https://api.binance.com/api/v3/klines", params={"symbol": pair, "interval": "1d", "limit": limit}
            )
            if resp.status_code != 200:
                return None
            rows = resp.json()
            return [(int(r[0]) // 1000, float(r[4])) for r in rows] or None
        except (httpx.HTTPError, ValueError, IndexError, TypeError):
            return None

    return await cached_call(f"b:d:{pair}:{limit}", QUOTE_TTL_SEC, _go)


async def frankfurter_daily_series(http: httpx.AsyncClient, sym: str) -> list[tuple[int, float]] | None:
    pair = to_fx_pair(sym)
    if not pair:
        return None
    base, quote = pair
    start = (datetime.now(UTC).date() - timedelta(days=400)).isoformat()

    async def _go() -> list[tuple[int, float]] | None:
        try:
            resp = await http.get(f"https://api.frankfurter.app/{start}..", params={"from": base, "to": quote})
            if resp.status_code != 200:
                return None
            rates = (resp.json() or {}).get("rates") or {}
            series = [
                (int(datetime.fromisoformat(d).replace(tzinfo=UTC).timestamp()), float(v[quote]))
                for d, v in sorted(rates.items())
                if quote in v
            ]
            return series or None
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None

    return await cached_call(f"f:d:{base}{quote}", QUOTE_TTL_SEC * 5, _go)


async def stooq_daily_bars(http: httpx.AsyncClient, sym: str, days: int = 400) -> list[dict[str, Any]] | None:
    stq = to_stooq_symbol(sym)
    if not stq:
        return None
    d2 = datetime.now(UTC).date()
    d1 = d2 - timedelta(days=days)

    async def _go() -> list[dict[str, Any]] | None:
        try:
            resp = await http.get(
                "https://stooq.com/q/d/l/",
                params={"s": stq, "i": "d", "d1": d1.strftime("%Y%m%d"), "d2": d2.strftime("%Y%m%d")},
            )
            if resp.status_code != 200:
                return None
            lines = resp.text.strip().splitlines()
            if len(lines) < 2 or not lines[0].lower().startswith("date"):
                return None
            bars: list[dict[str, Any]] = []
            for line in lines[1:]:
                parts = line.split(",")
                if len(parts) < 5:
                    continue
                try:
                    day = date.fromisoformat(parts[0])
                    bars.append(
                        {
                            "time": int(datetime(day.year, day.month, day.day, tzinfo=UTC).timestamp()),
                            "open": float(parts[1]),
                            "high": float(parts[2]),
                            "low": float(parts[3]),
                            "close": float(parts[4]),
                            "volume": float(parts[5]) if len(parts) > 5 and parts[5] else 0.0,
                        }
                    )
                except ValueError:
                    continue
            return bars or None
        except httpx.HTTPError:
            return None

    return await cached_call(f"s:d:{stq}:{days}", QUOTE_TTL_SEC * 5, _go)


async def fallback_quote(http: httpx.AsyncClient, sym: str, period: str) -> dict[str, Any] | None:
    """Try Binance (crypto) -> Frankfurter (FX) -> Stooq (everything else)."""
    series: list[tuple[int, float]] | None = None
    source = ""
    if to_binance_symbol(sym):
        series = await binance_daily_series(http, sym)
        source = "binance"
    if not series and to_fx_pair(sym):
        series = await frankfurter_daily_series(http, sym)
        source = "frankfurter"
    if not series:
        bars = await stooq_daily_bars(http, sym)
        if bars:
            series = [(b["time"], b["close"]) for b in bars]
            source = "stooq"
    if not series:
        return None
    out = change_from_series(series, period)
    if out["price"] is None:
        return None
    return {
        "name": sym,
        "price": out["price"],
        "change_pct": out["change_pct"],
        "market_cap": None,
        "volume": None,
        "live": True,
        "source": source,
    }


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


async def fetch_quotes(
    tickers: list[str],
    period: str = "1D",
    *,
    stale: dict[str, dict[str, Any]] | None = None,
    http: httpx.AsyncClient | None = None,
    concurrency: int = 6,
) -> dict[str, dict[str, Any]]:
    """Return {TICKER: quote} with real price & period % change; never raises.

    Resolution order per ticker: Yahoo batch (1D) -> Yahoo chart -> Binance/Frankfurter/Stooq -> stale cache.
    """
    uniq = list(dict.fromkeys(t.strip().upper() for t in tickers if t and t.strip()))
    result: dict[str, dict[str, Any]] = {}
    if not uniq:
        return result
    from app.core.http_pool import get_shared_http_client

    owns = False
    client = http or get_shared_http_client()
    try:
        if period == "1D":
            try:
                from app.core.symbols import canonical_asset_code
                from app.modules.mt5_feed.router import mt5_feed_manager, request_mt5_quotes

                if mt5_feed_manager.is_connected():
                    canon_to_orig: dict[str, list[str]] = {}
                    for sym in uniq:
                        c = canonical_asset_code(sym) or sym
                        canon_to_orig.setdefault(c, []).append(sym)
                    mt5_q = await request_mt5_quotes(list(canon_to_orig.keys()), timeout=2.5)
                    for canon, q in mt5_q.items():
                        for orig in canon_to_orig.get(canon, []):
                            result[orig] = {
                                "price": q["price"],
                                "change_pct": 0.0,
                                "name": canon,
                                "live": True,
                                "source": "mt5_exness",
                                "provider": "mt5_exness",
                                "instrument_type": "broker_cfd",
                            }
            except Exception:  # noqa: BLE001
                pass
            remaining_1d = [s for s in uniq if s not in result]
            if remaining_1d:
                result.update(await _yahoo_batch_quotes(client, remaining_1d))

        sem = asyncio.Semaphore(concurrency)

        async def _resolve(sym: str) -> None:
            async with sem:
                q = None
                if not yahoo_in_cooldown():
                    q = await _yahoo_quote_via_chart(client, sym, period)
                if q is None or q.get("change_pct") is None:
                    fb = await fallback_quote(client, sym, period)
                    if fb:
                        if q:
                            fb["name"] = q.get("name") or fb["name"]
                        q = fb
                if q:
                    existing = result.get(sym) or {}
                    if existing.get("name") and q.get("name") in (None, sym):
                        q["name"] = existing["name"]
                    for k in ("market_cap", "volume"):
                        if q.get(k) is None and existing.get(k) is not None:
                            q[k] = existing[k]
                    result[sym] = q

        missing = [s for s in uniq if s not in result or result[s].get("change_pct") is None]
        await asyncio.gather(*[_resolve(s) for s in missing])
    finally:
        if owns:
            await client.aclose()

    for sym in uniq:
        if sym not in result and stale and stale.get(sym) and stale[sym].get("price") is not None:
            cached = dict(stale[sym])
            cached["live"] = False
            cached["source"] = "cache"
            result[sym] = cached
    return result


_TF_TO_BINANCE: dict[str, str] = {
    "M1": "1m",
    "M5": "5m",
    "M15": "15m",
    "M30": "30m",
    "H1": "1h",
    "H4": "4h",
    "D1": "1d",
    "W1": "1w",
}

_TF_TO_ALPACA: dict[str, tuple[str, int]] = {
    "M1": ("1Min", 7),
    "M5": ("5Min", 21),
    "M15": ("15Min", 45),
    "M30": ("30Min", 60),
    "H1": ("1Hour", 120),
    "H4": ("4Hour", 240),
    "D1": ("1Day", 730),
    "W1": ("1Week", 1825),
}

_TF_TO_TIINGO_FX: dict[str, tuple[str, int]] = {
    "M1": ("1min", 3),
    "M5": ("5min", 10),
    "M15": ("15min", 21),
    "M30": ("30min", 30),
    "H1": ("1hour", 60),
    "H4": ("4hour", 120),
    "D1": ("1day", 365),
    "W1": ("1day", 730),
}

_YAHOO_TO_TIINGO_FX: dict[str, str] = {
    "GC=F": "xauusd",
    "XAUUSD": "xauusd",
    "GOLD": "xauusd",
    "SI=F": "xagusd",
    "XAGUSD": "xagusd",
    "SILVER": "xagusd",
    "EURUSD=X": "eurusd",
    "EURUSD": "eurusd",
    "GBPUSD=X": "gbpusd",
    "GBPUSD": "gbpusd",
    "JPY=X": "usdjpy",
    "USDJPY": "usdjpy",
    "CHF=X": "usdchf",
    "USDCHF": "usdchf",
    "AUDUSD=X": "audusd",
    "AUDUSD": "audusd",
    "CAD=X": "usdcad",
    "USDCAD": "usdcad",
    "NZDUSD=X": "nzdusd",
    "NZDUSD": "nzdusd",
    "EURGBP=X": "eurgbp",
    "EURGBP": "eurgbp",
    "EURJPY=X": "eurjpy",
    "EURJPY": "eurjpy",
    "GBPJPY=X": "gbpjpy",
    "GBPJPY": "gbpjpy",
    "AUDJPY=X": "audjpy",
    "AUDJPY": "audjpy",
    "EURAUD=X": "euraud",
    "EURAUD": "euraud",
    "EURCHF=X": "eurchf",
    "EURCHF": "eurchf",
}

_STOOQ_INDEX_MAP: dict[str, str] = {
    "^NDX": "^ndq",
    "^GSPC": "^spx",
    "^DJI": "^dji",
    "^GDAXI": "^dax",
    "^FTSE": "^ukx",
    "^N225": "^nkx",
    "^FCHI": "^cac",
    "^HSI": "^hsi",
    "^STOXX50E": "^sx5e",
    "^TNX": "10usy.b",
}


def sanitize_ohlc_bars(
    bars: list[dict[str, Any]],
    *,
    max_deviation_ratio: float = 0.40,
) -> list[dict[str, Any]]:
    """Strict server-side OHLCV sanitizer before returning candles to clients.

    - Rejects/drops any candle with open/high/low/close <= 0, NaN, Inf, or None.
    - Enforces low <= min(open, close) <= max(open, close) <= high.
    - Deduplicates by UTC timestamp and sorts strictly ascending.
    - Rejects corrupt outlier candles whose price deviates by > 40% from the rolling median of neighbors.
    """
    import math
    from statistics import median

    dedup: dict[int, dict[str, Any]] = {}
    for raw in bars or []:
        if not isinstance(raw, dict):
            continue
        try:
            ts = int(raw.get("time") or 0)
            o_raw = raw.get("open")
            h_raw = raw.get("high")
            l_raw = raw.get("low")
            c_raw = raw.get("close")
            if ts <= 0 or o_raw is None or h_raw is None or l_raw is None or c_raw is None:
                continue
            o = float(o_raw)
            h = float(h_raw)
            lo = float(l_raw)
            c = float(c_raw)
            v_raw = raw.get("volume", 0.0)
            vol = float(v_raw) if v_raw is not None else 0.0
        except (ValueError, TypeError):
            continue

        if not (math.isfinite(o) and math.isfinite(h) and math.isfinite(lo) and math.isfinite(c)):
            continue
        if o <= 0.0 or h <= 0.0 or lo <= 0.0 or c <= 0.0:
            continue
        if not math.isfinite(vol) or vol < 0.0:
            vol = 0.0

        hi_fixed = max(h, o, c, lo)
        lo_fixed = min(lo, o, c, h)
        if lo_fixed <= 0.0 or hi_fixed < lo_fixed:
            continue

        dedup[ts] = {
            "time": ts,
            "open": o,
            "high": hi_fixed,
            "low": lo_fixed,
            "close": c,
            "volume": vol,
        }

    ordered = [dedup[k] for k in sorted(dedup.keys())]
    n = len(ordered)
    if n < 3:
        return ordered

    closes = [b["close"] for b in ordered]
    cleaned: list[dict[str, Any]] = []
    half_win = 5
    for idx, bar in enumerate(ordered):
        lo_i = max(0, idx - half_win)
        hi_i = min(n, idx + half_win + 1)
        neighbors = [closes[j] for j in range(lo_i, hi_i) if j != idx]
        if not neighbors:
            cleaned.append(bar)
            continue
        med = median(neighbors)
        if med <= 0:
            continue
        # Reject candle if close, open, high, or low deviates > 40% from rolling neighbor median
        if (
            abs(bar["close"] - med) / med > max_deviation_ratio
            or abs(bar["open"] - med) / med > max_deviation_ratio
            or abs(bar["high"] - med) / med > max_deviation_ratio
            or abs(bar["low"] - med) / med > max_deviation_ratio
        ):
            continue
        cleaned.append(bar)
    return cleaned


async def binance_bars(
    http: httpx.AsyncClient,
    sym: str,
    timeframe: str,
    limit: int = 1000,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    pair = to_binance_symbol(sym)
    interval = _TF_TO_BINANCE.get(timeframe)
    if not pair or not interval:
        return None

    async def _go() -> list[dict[str, Any]] | None:
        params: dict[str, Any] = {"symbol": pair, "interval": interval, "limit": min(1000, max(50, limit))}
        if before_ts is not None and before_ts > 0:
            params["endTime"] = (int(before_ts) - 1) * 1000
        for base in ("https://data-api.binance.vision/api/v3/klines", "https://api.binance.com/api/v3/klines"):
            try:
                resp = await http.get(base, params=params)
                if resp.status_code != 200:
                    continue
                rows = [
                    {
                        "time": int(r[0]) // 1000,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[5]),
                    }
                    for r in resp.json()
                    if before_ts is None or (int(r[0]) // 1000) < int(before_ts)
                ]
                if rows:
                    return rows
            except (httpx.HTTPError, ValueError, IndexError, TypeError):
                continue
        return None

    cursor_tag = f":b{int(before_ts)}" if before_ts else ""
    return await cached_call(f"b:bars:{pair}:{interval}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


_TF_TO_OKX: dict[str, str] = {
    "M1": "1m",
    "M5": "5m",
    "M15": "15m",
    "M30": "30m",
    "H1": "1H",
    "H4": "4H",
    "D1": "1D",
    "W1": "1W",
}

_TF_TO_BYBIT: dict[str, str] = {
    "M1": "1",
    "M5": "5",
    "M15": "15",
    "M30": "30",
    "H1": "60",
    "H4": "240",
    "D1": "D",
    "W1": "W",
}

_TF_TO_KRAKEN: dict[str, int] = {
    "M1": 1,
    "M5": 5,
    "M15": 15,
    "M30": 30,
    "H1": 60,
    "H4": 240,
    "D1": 1440,
    "W1": 10080,
}


async def okx_bars(
    http: httpx.AsyncClient,
    sym: str,
    timeframe: str,
    limit: int = 300,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch public crypto OHLCV candles from OKX v5 REST (:443, zero credentials)."""
    pair = to_binance_symbol(sym)
    bar = _TF_TO_OKX.get(timeframe)
    if not pair or not bar:
        return None
    inst_id = f"{pair[:-4]}-USDT" if pair.endswith("USDT") else pair

    async def _go() -> list[dict[str, Any]] | None:
        params: dict[str, Any] = {"instId": inst_id, "bar": bar, "limit": str(min(300, max(50, limit)))}
        if before_ts is not None and before_ts > 0:
            params["after"] = str(int(before_ts) * 1000)
        try:
            resp = await http.get("https://www.okx.com/api/v5/market/candles", params=params, timeout=6.0)
            if resp.status_code != 200:
                return None
            rows_raw = (resp.json() or {}).get("data") or []
            out: list[dict[str, Any]] = []
            for r in reversed(rows_raw):
                ts = int(r[0]) // 1000
                if before_ts is not None and ts >= int(before_ts):
                    continue
                out.append(
                    {
                        "time": ts,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[5]),
                    }
                )
            return out or None
        except (httpx.HTTPError, ValueError, IndexError, TypeError):
            return None

    cursor_tag = f":b{int(before_ts)}" if before_ts else ""
    return await cached_call(f"okx:bars:{inst_id}:{bar}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


async def bybit_bars(
    http: httpx.AsyncClient,
    sym: str,
    timeframe: str,
    limit: int = 500,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch public crypto OHLCV candles from Bybit v5 REST (zero credentials)."""
    pair = to_binance_symbol(sym)
    interval = _TF_TO_BYBIT.get(timeframe)
    if not pair or not interval:
        return None

    async def _go() -> list[dict[str, Any]] | None:
        params: dict[str, Any] = {
            "category": "spot",
            "symbol": pair,
            "interval": interval,
            "limit": min(1000, max(50, limit)),
        }
        if before_ts is not None and before_ts > 0:
            params["end"] = (int(before_ts) - 1) * 1000
        try:
            resp = await http.get("https://api.bybit.com/v5/market/kline", params=params, timeout=6.0)
            if resp.status_code != 200:
                return None
            rows_raw = ((resp.json() or {}).get("result") or {}).get("list") or []
            out: list[dict[str, Any]] = []
            for r in reversed(rows_raw):
                ts = int(r[0]) // 1000
                if before_ts is not None and ts >= int(before_ts):
                    continue
                out.append(
                    {
                        "time": ts,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[5]),
                    }
                )
            return out or None
        except (httpx.HTTPError, ValueError, IndexError, TypeError):
            return None

    cursor_tag = f":b{int(before_ts)}" if before_ts else ""
    return await cached_call(f"bybit:bars:{pair}:{interval}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


async def kraken_bars(
    http: httpx.AsyncClient,
    sym: str,
    timeframe: str,
    limit: int = 500,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch public crypto OHLCV candles from Kraken REST (zero credentials)."""
    pair = to_binance_symbol(sym)
    interval = _TF_TO_KRAKEN.get(timeframe)
    if not pair or not interval:
        return None
    base = pair[:-4] if pair.endswith("USDT") else pair
    kr_base = "XBT" if base == "BTC" else base
    kr_pair = f"{kr_base}USD"

    async def _go() -> list[dict[str, Any]] | None:
        try:
            resp = await http.get(
                "https://api.kraken.com/0/public/OHLC",
                params={"pair": kr_pair, "interval": interval},
                timeout=6.0,
            )
            if resp.status_code != 200:
                return None
            result = (resp.json() or {}).get("result") or {}
            rows_raw = next((v for k, v in result.items() if k != "last" and isinstance(v, list)), None)
            if not rows_raw:
                return None
            out: list[dict[str, Any]] = []
            for r in rows_raw:
                ts = int(r[0])
                if before_ts is not None and ts >= int(before_ts):
                    continue
                out.append(
                    {
                        "time": ts,
                        "open": float(r[1]),
                        "high": float(r[2]),
                        "low": float(r[3]),
                        "close": float(r[4]),
                        "volume": float(r[6]),
                    }
                )
            return out[-limit:] or None
        except (httpx.HTTPError, ValueError, IndexError, TypeError):
            return None

    cursor_tag = f":b{int(before_ts)}" if before_ts else ""
    return await cached_call(f"kraken:bars:{kr_pair}:{interval}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


async def alpaca_stock_bars(
    http: httpx.AsyncClient,
    sym: str,
    timeframe: str,
    limit: int = 1000,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch historical US Equity / ETF OHLCV bars via Alpaca Market Data v2 (works 24/7 even on weekends)."""
    from app.core.config import get_settings

    clean = sym.strip().upper()
    if not clean or not clean.isalpha() or len(clean) > 5:
        return None
    settings = get_settings()
    if not settings.alpaca_api_key or not settings.alpaca_api_secret:
        return None
    alp_tf, lookback_days = _TF_TO_ALPACA.get(timeframe, ("1Hour", 180))

    async def _go() -> list[dict[str, Any]] | None:
        end_dt = (
            datetime.fromtimestamp(int(before_ts) - 1, tz=UTC)
            if before_ts is not None and before_ts > 0
            else datetime.now(UTC)
        )
        start_dt = end_dt - timedelta(days=lookback_days)
        params: dict[str, Any] = {
            "timeframe": alp_tf,
            "start": start_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "limit": min(1000, max(50, limit)),
            "feed": "iex",
            "sort": "desc",
        }
        if before_ts is not None and before_ts > 0:
            params["end"] = end_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            resp = await http.get(
                f"https://data.alpaca.markets/v2/stocks/{clean}/bars",
                params=params,
                headers={
                    "APCA-API-KEY-ID": settings.alpaca_api_key,
                    "APCA-API-SECRET-KEY": settings.alpaca_api_secret,
                },
            )
            if resp.status_code != 200:
                return None
            raw_bars = resp.json().get("bars") or []
            out: list[dict[str, Any]] = []
            for b in reversed(raw_bars):
                ts_str = str(b.get("t") or "")
                if not ts_str:
                    continue
                dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                ts_sec = int(dt.timestamp())
                if before_ts is not None and ts_sec >= int(before_ts):
                    continue
                out.append(
                    {
                        "time": ts_sec,
                        "open": float(b["o"]),
                        "high": float(b["h"]),
                        "low": float(b["l"]),
                        "close": float(b["c"]),
                        "volume": float(b.get("v") or 0.0),
                    }
                )
            return out or None
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None

    cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
    return await cached_call(f"alpaca:bars:{clean}:{alp_tf}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


async def tiingo_fx_bars(
    http: httpx.AsyncClient,
    yahoo_sym: str,
    timeframe: str,
    limit: int = 1000,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch historical intraday Metals (XAUUSD, XAGUSD) & Forex OHLC bars via Tiingo FX API."""
    from app.core.config import get_settings

    tk = _YAHOO_TO_TIINGO_FX.get(yahoo_sym.strip().upper())
    if not tk:
        return None
    settings = get_settings()
    if not settings.tiingo_api_key:
        return None
    freq, lookback_days = _TF_TO_TIINGO_FX.get(timeframe, ("1hour", 90))

    async def _go() -> list[dict[str, Any]] | None:
        end_dt = (
            datetime.fromtimestamp(int(before_ts) - 1, tz=UTC)
            if before_ts is not None and before_ts > 0
            else datetime.now(UTC)
        )
        start_dt = end_dt - timedelta(days=lookback_days)
        params: dict[str, Any] = {
            "startDate": start_dt.strftime("%Y-%m-%d"),
            "resampleFreq": freq,
            "token": settings.tiingo_api_key,
        }
        if before_ts is not None and before_ts > 0:
            params["endDate"] = end_dt.strftime("%Y-%m-%d")
        try:
            resp = await http.get(f"https://api.tiingo.com/tiingo/fx/{tk}/prices", params=params)
            if resp.status_code != 200:
                return None
            rows = resp.json()
            if not isinstance(rows, list):
                return None
            out: list[dict[str, Any]] = []
            for r in rows:
                ts_str = str(r.get("date") or "")
                if not ts_str:
                    continue
                dt = datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                ts_sec = int(dt.timestamp())
                if before_ts is not None and ts_sec >= int(before_ts):
                    continue
                out.append(
                    {
                        "time": ts_sec,
                        "open": float(r["open"]),
                        "high": float(r["high"]),
                        "low": float(r["low"]),
                        "close": float(r["close"]),
                        "volume": 0.0,
                    }
                )
            return out[-limit:] or None
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None

    cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
    return await cached_call(f"tiingo:fx:{tk}:{freq}:{limit}{cursor_tag}", CHART_TTL_SEC, _go)


async def fetch_chart_with_fallback(
    yahoo_sym: str,
    timeframe: str,
    interval: str,
    rng: str,
    *,
    provider: str = "auto",
    before_ts: int | None = None,
    http: httpx.AsyncClient | None = None,
    allow_twelvedata: bool = True,
) -> dict[str, Any] | None:
    """Return {"bars","price","prev_close","name","currency","source","timeframe"} or None if all providers fail.

    VPS-Verified Cascade (NO MT5 Bridge, NO Yahoo v8, NO Alpaca IEX ETF proxies for indices/commodities,
    Dukascopy disabled from default cascade due to VPS IP timeout):
      - Crypto: Binance Vision -> Twelve Data (if allowed & under quota)
      - Volatility (VIX/VIX3M/GVZ/OVX/VXN/RVX): FRED -> Stooq
      - Forex & Metals (XAU/XAG/FX): Tiingo FX -> Finnhub -> iTick Free (<=4/min) -> Twelve Data -> Frankfurter/Stooq
      - US Stocks & ETFs: Alpaca IEX -> Finnhub -> Twelve Data (if allowed) -> Stooq
      - Commodities & Real Indices: iTick Free (<=4/min) -> Finnhub -> Twelve Data (if allowed) -> Stooq
    """
    from app.core import dukascopy_feed
    from app.core.config import get_settings
    from app.core.http_pool import get_shared_http_client

    owns = False
    client = http or get_shared_http_client()
    pref = (provider or "auto").strip().lower()
    _ = (interval, rng)  # retained in signature for backwards compatibility

    async def _try_dukascopy() -> dict[str, Any] | None:
        if not dukascopy_feed.resolve_dukascopy_instrument(yahoo_sym):
            return None
        cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
        ttl = 60.0 if timeframe not in ("D1", "W1") else QUOTE_TTL_SEC

        async def _go() -> list[dict[str, Any]] | None:
            return await dukascopy_feed.fetch_dukascopy_bars(
                client, yahoo_sym, timeframe, limit=1000, before_ts=before_ts
            )

        d_bars = await cached_call(f"duka:bars:{yahoo_sym.upper()}:{timeframe}{cursor_tag}", ttl, _go)
        if not d_bars:
            return None
        prev = d_bars[-2]["close"] if len(d_bars) >= 2 else None
        return {
            "bars": d_bars[-1000:],
            "price": d_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "dukascopy",
            "timeframe": timeframe,
        }

    async def _try_twelvedata() -> dict[str, Any] | None:
        if not allow_twelvedata:
            return None
        settings = get_settings()
        if not settings.twelvedata_api_key:
            return None
        cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
        ttl = 90.0 if timeframe not in ("D1", "W1") else QUOTE_TTL_SEC * 2

        async def _go() -> list[dict[str, Any]] | None:
            return await dukascopy_feed.fetch_twelvedata_bars(
                client, yahoo_sym, timeframe, settings.twelvedata_api_key, limit=500, before_ts=before_ts
            )

        td_bars = await cached_call(f"td:bars:{yahoo_sym.upper()}:{timeframe}{cursor_tag}", ttl, _go)
        if not td_bars:
            return None
        prev = td_bars[-2]["close"] if len(td_bars) >= 2 else None
        return {
            "bars": td_bars[-1000:],
            "price": td_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "twelvedata",
            "timeframe": timeframe,
        }

    async def _try_binance() -> dict[str, Any] | None:
        sym = "PAXG-USD" if yahoo_sym.upper() in ("GC=F", "XAUUSD") else yahoo_sym
        if not to_binance_symbol(sym):
            return None
        b_bars = await binance_bars(client, sym, timeframe, limit=1000, before_ts=before_ts)
        if not b_bars:
            return None
        prev = b_bars[-2]["close"] if len(b_bars) >= 2 else None
        return {
            "bars": b_bars[-1000:],
            "price": b_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "binance_paxg" if yahoo_sym.upper() in ("GC=F", "XAUUSD") else "binance_vision",
            "timeframe": timeframe,
        }

    async def _try_tiingo() -> dict[str, Any] | None:
        t_bars = await tiingo_fx_bars(client, yahoo_sym, timeframe, limit=1000, before_ts=before_ts)
        if not t_bars:
            return None
        prev = t_bars[-2]["close"] if len(t_bars) >= 2 else None
        return {
            "bars": t_bars[-1000:],
            "price": t_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "tiingo_fx",
            "timeframe": timeframe,
        }

    async def _try_capital() -> dict[str, Any] | None:
        from app.core.capitalcom_feed import INSTRUMENT_TYPE as CAP_ITYPE
        from app.core.capitalcom_feed import PROVIDER_ID as CAP_PID
        from app.core.capitalcom_feed import capitalcom_manager

        if not capitalcom_manager.configured:
            return None
        cap_bars = await capitalcom_manager.fetch_bars(yahoo_sym, timeframe, limit=1000, before_ts=before_ts)
        if not cap_bars:
            return None
        return {
            "bars": cap_bars,
            "price": cap_bars[-1]["close"],
            "prev_close": cap_bars[-2]["close"] if len(cap_bars) >= 2 else None,
            "name": None,
            "currency": "USD",
            "source": CAP_PID,
            "provider": CAP_PID,
            "instrument_type": CAP_ITYPE,
            "timeframe": timeframe,
        }

    async def _try_alpaca() -> dict[str, Any] | None:
        # STRICT: Only fetch genuine US stocks/ETFs directly — NEVER substitute indices/commodities with UUP/USO/UNG.
        a_bars = await alpaca_stock_bars(client, yahoo_sym, timeframe, limit=1000, before_ts=before_ts)
        if not a_bars:
            return None
        prev = a_bars[-2]["close"] if len(a_bars) >= 2 else None
        return {
            "bars": a_bars[-1000:],
            "price": a_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "alpaca_iex",
            "timeframe": timeframe,
        }

    async def _try_finnhub() -> dict[str, Any] | None:
        settings = get_settings()
        if not settings.finnhub_api_key:
            return None
        cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
        ttl = 60.0 if timeframe not in ("D1", "W1") else QUOTE_TTL_SEC

        async def _go() -> list[dict[str, Any]] | None:
            return await dukascopy_feed.fetch_finnhub_bars(
                client, yahoo_sym, timeframe, settings.finnhub_api_key, limit=500, before_ts=before_ts
            )

        fh_bars = await cached_call(f"fh:bars:{yahoo_sym.upper()}:{timeframe}{cursor_tag}", ttl, _go)
        if not fh_bars:
            return None
        prev = fh_bars[-2]["close"] if len(fh_bars) >= 2 else None
        return {
            "bars": fh_bars[-1000:],
            "price": fh_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "finnhub",
            "timeframe": timeframe,
        }

    async def _try_fred_vol() -> dict[str, Any] | None:
        settings = get_settings()
        f_bars = await cached_call(
            f"fred:vol:{yahoo_sym.upper()}",
            QUOTE_TTL_SEC * 5,
            lambda: dukascopy_feed.fetch_fred_volatility_bars(
                client, yahoo_sym, settings.fred_api_key, before_ts=before_ts
            ),
        )
        if not f_bars:
            return None
        clean_bars = sanitize_ohlc_bars(f_bars)[-1000:]
        if not clean_bars:
            return None
        prev = clean_bars[-2]["close"] if len(clean_bars) >= 2 else None
        return {
            "bars": clean_bars,
            "price": clean_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "fred",
            "timeframe": "D1",
        }

    async def _try_itick() -> dict[str, Any] | None:
        settings = get_settings()
        if not settings.itick_api_key:
            return None
        cursor_tag = f":b{int(before_ts) // 300}" if before_ts else ""
        ttl = 60.0 if timeframe not in ("D1", "W1") else QUOTE_TTL_SEC

        async def _go() -> list[dict[str, Any]] | None:
            return await dukascopy_feed.fetch_itick_bars(
                client,
                yahoo_sym,
                timeframe,
                settings.itick_api_key,
                rest_base=settings.itick_rest_base,
                limit=500,
                before_ts=before_ts,
            )

        i_bars = await cached_call(f"itick:bars:{yahoo_sym.upper()}:{timeframe}{cursor_tag}", ttl, _go)
        if not i_bars:
            return None
        clean_bars = sanitize_ohlc_bars(i_bars)[-1000:]
        if not clean_bars:
            return None
        prev = clean_bars[-2]["close"] if len(clean_bars) >= 2 else None
        return {
            "bars": clean_bars,
            "price": clean_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "itick_free",
            "timeframe": timeframe,
        }

    async def _try_stooq() -> dict[str, Any] | None:
        stooq_sym = _STOOQ_INDEX_MAP.get(yahoo_sym.upper(), yahoo_sym)
        bars_fb = await stooq_daily_bars(client, stooq_sym, days=650)
        if not bars_fb:
            return None
        if before_ts is not None:
            bars_fb = [b for b in bars_fb if b["time"] < int(before_ts)]
        if not bars_fb:
            return None
        prev = bars_fb[-2]["close"] if len(bars_fb) >= 2 else None
        return {
            "bars": bars_fb[-1000:],
            "price": bars_fb[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "stooq",
            "timeframe": "D1",
        }

    async def _try_frankfurter() -> dict[str, Any] | None:
        fx = await frankfurter_daily_series(client, yahoo_sym)
        if not fx:
            return None
        bars_fb = [
            {"time": t, "open": c, "high": c, "low": c, "close": c, "volume": 0.0}
            for t, c in fx
            if before_ts is None or t < int(before_ts)
        ]
        if not bars_fb:
            return None
        prev = bars_fb[-2]["close"] if len(bars_fb) >= 2 else None
        return {
            "bars": bars_fb[-1000:],
            "price": bars_fb[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": None,
            "source": "frankfurter",
            "timeframe": "D1",
        }

    async def _try_okx() -> dict[str, Any] | None:
        if not to_binance_symbol(yahoo_sym):
            return None
        o_bars = await okx_bars(client, yahoo_sym, timeframe, limit=300, before_ts=before_ts)
        if not o_bars:
            return None
        prev = o_bars[-2]["close"] if len(o_bars) >= 2 else None
        return {
            "bars": o_bars[-1000:],
            "price": o_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "okx_public",
            "timeframe": timeframe,
        }

    async def _try_bybit() -> dict[str, Any] | None:
        if not to_binance_symbol(yahoo_sym):
            return None
        by_bars = await bybit_bars(client, yahoo_sym, timeframe, limit=500, before_ts=before_ts)
        if not by_bars:
            return None
        prev = by_bars[-2]["close"] if len(by_bars) >= 2 else None
        return {
            "bars": by_bars[-1000:],
            "price": by_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "bybit",
            "timeframe": timeframe,
        }

    async def _try_kraken() -> dict[str, Any] | None:
        if not to_binance_symbol(yahoo_sym):
            return None
        kr_bars = await kraken_bars(client, yahoo_sym, timeframe, limit=500, before_ts=before_ts)
        if not kr_bars:
            return None
        prev = kr_bars[-2]["close"] if len(kr_bars) >= 2 else None
        return {
            "bars": kr_bars[-1000:],
            "price": kr_bars[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "kraken",
            "timeframe": timeframe,
        }

    async def _try_siftingio() -> dict[str, Any] | None:
        # SiftingIO is a live WSS tick stream (5-symbol LRU pool); synthesize recent bars if live ticks exist
        from app.core.market_ws_hub import market_ws_hub

        ticks = market_ws_hub.get_recent_ticks(yahoo_sym, limit=250)
        s_ticks = [t for t in ticks if str(t.get("source") or "") == "siftingio"]
        if len(s_ticks) < 2:
            return None
        bucket_sec = {"M1": 60, "M5": 300, "M15": 900, "M30": 1800, "H1": 3600, "H4": 14400, "D1": 86400}.get(
            timeframe, 300
        )
        buckets: dict[int, dict[str, Any]] = {}
        for t in s_ticks:
            ts = int(t.get("ts_ms") or 0) // 1000
            px = float(t.get("price") or t.get("bid") or 0.0)
            if ts <= 0 or px <= 0:
                continue
            bt = (ts // bucket_sec) * bucket_sec
            if bt not in buckets:
                buckets[bt] = {"time": bt, "open": px, "high": px, "low": px, "close": px, "volume": 1.0}
            else:
                cur = buckets[bt]
                cur["high"] = max(cur["high"], px)
                cur["low"] = min(cur["low"], px)
                cur["close"] = px
                cur["volume"] += 1.0
        bars_s = [buckets[k] for k in sorted(buckets.keys())]
        if not bars_s:
            return None
        prev = bars_s[-2]["close"] if len(bars_s) >= 2 else None
        return {
            "bars": bars_s,
            "price": bars_s[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": "siftingio",
            "timeframe": timeframe,
        }

    async def _try_mt5_exness() -> dict[str, Any] | None:
        from app.core.symbols import canonical_asset_code
        from app.modules.mt5_feed.router import INSTRUMENT_TYPE, PROVIDER_ID, mt5_feed_manager, request_mt5_bars

        if not mt5_feed_manager.is_connected():
            return None
        canon = canonical_asset_code(yahoo_sym) or yahoo_sym.strip().upper()
        bars_mt5 = await request_mt5_bars(canon, timeframe=timeframe, limit=500, before_ts=before_ts, timeout=5.0)
        if not bars_mt5:
            return None
        if before_ts is not None:
            bars_mt5 = [b for b in bars_mt5 if int(b["time"]) < int(before_ts)]
            if not bars_mt5:
                return None
        prev = bars_mt5[-2]["close"] if len(bars_mt5) >= 2 else None
        return {
            "bars": bars_mt5,
            "price": bars_mt5[-1]["close"],
            "prev_close": prev,
            "name": None,
            "currency": "USD",
            "source": PROVIDER_ID,
            "provider": PROVIDER_ID,
            "instrument_type": INSTRUMENT_TYPE,
            "timeframe": timeframe,
        }

    try:
        sym_up = yahoo_sym.upper()
        is_crypto = to_binance_symbol(sym_up) is not None
        is_vol = sym_up in ("VIX", "^VIX", "VIX3M", "VXV", "GVZ", "OVX", "VXN", "RVX")
        is_fx_or_metal = sym_up in _YAHOO_TO_TIINGO_FX or to_fx_pair(sym_up) is not None
        is_us_stock_or_etf = (
            not is_crypto and not is_vol and not is_fx_or_metal and sym_up.isalpha() and 1 <= len(sym_up) <= 5
        )

        from app.core.capitalcom_feed import is_primary_symbol as _cap_primary

        if _cap_primary(sym_up):
            # Bonds, Rates & Soft/Rare Commodities: Capital.com (WSS) primary -> PostgreSQL cache (inside adapter)
            default_chain = [_try_capital]
        elif is_crypto:
            default_chain = [_try_mt5_exness, _try_binance, _try_okx, _try_bybit, _try_kraken]
        elif is_vol:
            default_chain = [_try_mt5_exness, _try_fred_vol]
        elif is_fx_or_metal:
            # Metals & Forex: MT5 Exness Feed first -> Tiingo FX -> Finnhub -> Frankfurter -> Binance
            default_chain = [
                _try_mt5_exness,
                _try_tiingo,
                _try_capital,
                _try_finnhub,
                _try_frankfurter,
                _try_binance,
            ]
        elif is_us_stock_or_etf:
            # US Stocks & ETFs: MT5 Exness Feed first -> Alpaca IEX -> Finnhub
            default_chain = [
                _try_mt5_exness,
                _try_alpaca,
                _try_finnhub,
                _try_capital,
            ]
        else:
            # Indices & Energy: MT5 Exness Feed first -> Finnhub -> Frankfurter
            default_chain = [
                _try_mt5_exness,
                _try_capital,
                _try_finnhub,
                _try_frankfurter,
            ]

        preferred_map = {
            "capital_com": _try_capital,
            "capital": _try_capital,
            "capitalcom": _try_capital,
            "mt5_exness": _try_mt5_exness,
            "mt5": _try_mt5_exness,
            "tiingo": _try_tiingo,
            "tiingo_fx": _try_tiingo,
            "alpaca": _try_alpaca,
            "alpaca_iex": _try_alpaca,
            "finnhub": _try_finnhub,
            "binance": _try_binance,
            "binance_ws": _try_binance,
            "binance_vision": _try_binance,
            "okx": _try_okx,
            "okx_public": _try_okx,
            "bybit": _try_bybit,
            "kraken": _try_kraken,
            "fred": _try_fred_vol,
            "frankfurter": _try_frankfurter,
        }
        first_fn = preferred_map.get(pref)
        explicit_provider = bool(pref and pref != "auto")
        if explicit_provider:
            # Strict provider isolation (WP3 / A06): explicit provider MUST NOT silently fall back to another source.
            chain = [first_fn] if first_fn is not None else []
        else:
            chain = [first_fn, *[fn for fn in default_chain if fn is not first_fn]] if first_fn else default_chain

        for fn in chain:
            try:
                res = await fn()
            except Exception as exc:  # noqa: BLE001
                logger.debug("market_data provider %s failed for %s: %s", fn.__name__, yahoo_sym, exc)
                continue
            if res and res.get("bars"):
                cleaned = sanitize_ohlc_bars(res["bars"])
                if before_ts is not None:
                    cleaned = [b for b in cleaned if int(b["time"]) < int(before_ts)]
                cleaned = cleaned[-1000:]
                if cleaned:
                    res["bars"] = cleaned
                    res["price"] = cleaned[-1]["close"]
                    res["prev_close"] = cleaned[-2]["close"] if len(cleaned) >= 2 else res.get("prev_close")
                    return res
        return None
    finally:
        if owns:
            await client.aclose()


_COMMODITY_INDEX_SET = {
    "USOIL",
    "WTI",
    "CL=F",
    "UKOIL",
    "BRENT",
    "BZ=F",
    "NGAS",
    "NATGAS",
    "NG=F",
    "COPPER",
    "HG=F",
    "DXY",
    "DX-Y.NYB",
    "US500",
    "SPX",
    "^GSPC",
    "USTEC",
    "NAS100",
    "NASDAQ",
    "NDX",
    "^NDX",
    "US30",
    "^DJI",
    "DE40",
    "GER40",
    "DAX",
    "^GDAXI",
    "UK100",
    "^FTSE",
    "JP225",
    "^N225",
    "FR40",
    "^FCHI",
    "EU50",
    "^STOXX50E",
    "HK50",
    "^HSI",
    "US10Y",
    "^TNX",
}


def list_chart_providers_for_symbol(symbol: str, settings: Any | None = None) -> dict[str, Any]:
    """Return strictly verified working chart providers for a symbol, ordered Auto -> MT5 Exness -> others.

    - Crypto (BTCUSD, ETHUSD, SOLUSD, ...): Auto, MT5 Exness, Binance (no broken Kraken/OKX/Bybit/Capital.com).
    - Forex / Metals (XAUUSD, EURUSD, ...): Auto, MT5 Exness, Capital.com (if mapped), Tiingo FX.
    - Commodities / Indices / Bonds (USOIL, USTEC, ...): Auto, MT5 Exness, Capital.com (if mapped).
    - US Equities & ETFs (AAPL, SPY, ...): Auto, MT5 Exness, Alpaca IEX, Capital.com.
    """
    from app.core import dukascopy_feed
    from app.core.capitalcom_feed import (
        CATALOG as CAP_CATALOG,
    )
    from app.core.capitalcom_feed import (
        canonical_symbol as cap_canonical_symbol,
    )
    from app.core.capitalcom_feed import (
        capitalcom_manager,
        is_primary_symbol,
    )
    from app.core.config import get_settings
    from app.core.symbols import canonical_asset_code
    from app.modules.mt5_feed.router import mt5_feed_manager

    cfg = settings or get_settings()
    raw = (symbol or "").strip().upper()
    canon = canonical_asset_code(raw) or raw
    rt = dukascopy_feed.get_provider_runtime_status()
    mt5_st = mt5_feed_manager.get_status(cfg)

    is_crypto = to_binance_symbol(canon) is not None or to_binance_symbol(raw) is not None
    is_vol = canon in ("VIX", "^VIX", "VIX3M", "VXV", "GVZ", "OVX", "VXN", "RVX")
    is_fx_metal = canon in _YAHOO_TO_TIINGO_FX or raw in _YAHOO_TO_TIINGO_FX or to_fx_pair(raw) is not None
    is_comm_idx = canon in _COMMODITY_INDEX_SET or raw in _COMMODITY_INDEX_SET
    is_us_eq = (
        not is_crypto and not is_vol and not is_fx_metal and not is_comm_idx and canon.isalpha() and len(canon) <= 5
    )

    def _entry(pid: str, label: str, configured: bool = True, rt_key: str | None = None) -> dict[str, Any]:
        st = rt.get(rt_key or pid) or {}
        return {
            "id": pid,
            "label": label,
            "configured": configured,
            "status": str(st.get("status") or ("ready" if configured else "unconfigured")),
            "reason": str(st.get("reason") or ""),
        }

    mt5_active_syms = set(mt5_st.get("active_symbols") or [])
    mt5_feeder_connected = bool(mt5_st["connected"])
    mt5_feeder_has_symbol = mt5_feeder_connected and (not mt5_active_syms or canon in mt5_active_syms)
    if mt5_feeder_has_symbol:
        mt5_status = "connected"
        mt5_reason = f"{mt5_st['active_symbols_count']} симв. · DOM {mt5_st['dom_mode']}"
    elif mt5_feeder_connected:
        mt5_status = "unavailable"
        mt5_reason = f"Нет {canon} в MT5 фидере"
    else:
        mt5_status = str(mt5_st["provider_status"])
        mt5_reason = "Read-Only MT5 фидер (/ws/mt5-feed) не подключён"

    mt5_entry = {
        "id": "mt5_exness",
        "label": "MT5 Exness (Live)",
        "configured": bool(mt5_st["configured"] or mt5_feeder_connected),
        "status": mt5_status,
        "reason": mt5_reason,
        "instrument_type": "broker_cfd",
        "transport_status": mt5_st.get("transport_status"),
        "ipc_state": mt5_st.get("ipc_state"),
        "fresh": bool(mt5_st.get("fresh", False)),
        "protocol_version": int(mt5_st.get("protocol_version") or 1),
    }

    # Always keep Auto first, MT5 Exness second
    providers: list[dict[str, Any]] = [_entry("auto", "Auto", True), mt5_entry]
    cap_st = capitalcom_manager.get_status(cfg)
    cap_canon = cap_canonical_symbol(canon)
    cap_supported = (
        cap_canon in CAP_CATALOG
        or is_primary_symbol(canon)
        or is_fx_metal
        or is_us_eq
    )
    cap_entry = {
        "id": "capital_com",
        "label": "Capital.com (Live)",
        "configured": bool(cap_st["configured"]),
        "status": str(cap_st["provider_status"]),
        "reason": f"{cap_st['active_epics_count']} epic" if cap_st["connected"] else str(cap_st["reason"]),
        "instrument_type": "broker_cfd",
    }

    if is_crypto:
        asset_class = "crypto"
        providers.append(_entry("binance", "Binance (:443)", True, "binance_vision"))
    elif is_vol:
        asset_class = "volatility"
        providers.append(_entry("fred", "FRED Volatility", True))
    elif is_fx_metal:
        asset_class = "forex_metals"
        if cap_supported:
            providers.append(cap_entry)
        providers.append(_entry("tiingo", "Tiingo FX", bool(getattr(cfg, "tiingo_api_key", "")), "tiingo_fx"))
    elif is_us_eq:
        asset_class = "us_equity_etf"
        providers.append(
            _entry(
                "alpaca",
                "Alpaca IEX",
                bool(getattr(cfg, "alpaca_api_key", "") and getattr(cfg, "alpaca_api_secret", "")),
                "alpaca_iex",
            )
        )
        if cap_supported:
            providers.append(cap_entry)
    else:
        asset_class = "commodities_indices"
        if cap_supported:
            providers.append(cap_entry)

    return {
        "symbol": canon,
        "asset_class": asset_class,
        "providers": providers,
    }
