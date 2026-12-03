"""Capital.com Public API adapter (REST + WebSocket, demo/live).

* Session: ``POST /api/v1/session`` -> ``CST`` + ``X-SECURITY-TOKEN`` kept in memory only (never logged),
  keep-alive ping every 5 minutes, automatic re-login on HTTP 401 / ``error.security.client-token-invalid``.
* Dynamic epic discovery (``GET /api/v1/markets?searchTerm=``) cached in memory + PostgreSQL ``capital_epic_map``.
* Live quotes over ``marketData.subscribe`` -> ``market_ws_hub`` (provider ``capital_com``, ``broker_cfd``).
* Historical candles ``GET /api/v1/prices/{epic}`` -> mid OHLCV -> PostgreSQL ``market_bars``.
* Empty credentials => adapter silently skipped with status ``unconfigured``.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import time
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx

logger = logging.getLogger(__name__)

PROVIDER_ID = "capital_com"
INSTRUMENT_TYPE = "broker_cfd"
PROVIDER_LABEL = "Capital.com API (WSS)"

REST_HOSTS: dict[str, str] = {
    "demo": "https://demo-api-capital.backend-capital.com",
    "live": "https://api-capital.backend-capital.com",
}
WS_URL = "wss://api-streaming-capital.backend-capital.com/connect"

PING_INTERVAL_SEC = 300.0
MAX_WS_EPICS = 40
MAX_REQ_PER_SEC = 8.0
BARS_TTL_SEC = 20.0
SEARCH_TTL_SEC = 3600.0

TF_TO_RESOLUTION: dict[str, str] = {
    "M1": "MINUTE",
    "M5": "MINUTE_5",
    "M15": "MINUTE_15",
    "M30": "MINUTE_30",
    "H1": "HOUR",
    "H4": "HOUR_4",
    "D1": "DAY",
    "W1": "WEEK",
}

INVALID_TOKEN_CODES = ("error.security.client-token-invalid", "error.invalid.session.token")

# canonical -> (name, asset_class, epic hints, search terms, required name keywords)
_Spec = tuple[str, str, tuple[str, ...], tuple[str, ...], tuple[str, ...]]
CATALOG: dict[str, _Spec] = {
    # Government bonds & rates (primary)
    "US10Y": ("US 10Y T-Note", "bonds", ("US10Y",), ("US T-Note", "US 10Y", "10-Year T-Note"), ("10",)),
    "US30Y": ("US 30Y T-Bond", "bonds", ("US30Y",), ("US T-Bond", "US 30Y"), ("30",)),
    "US2Y": ("US 2Y T-Note", "bonds", ("US2Y",), ("US 2Y", "2-Year T-Note"), ("2",)),
    "US5Y": ("US 5Y T-Note", "bonds", ("US5Y",), ("US 5Y", "5-Year T-Note"), ("5",)),
    "DE10Y": ("Euro Bund", "bonds", ("BUND", "DE10Y"), ("Euro Bund", "German Bund", "Bund"), ("bund",)),
    "FGBX": ("Euro Buxl", "bonds", ("BUXL", "FGBX"), ("Euro Buxl", "Buxl"), ("buxl",)),
    "FOAT": ("French OAT", "bonds", ("FOAT",), ("French OAT", "OAT", "Euro OAT"), ("oat",)),
    "UK10Y": ("UK Long Gilt", "bonds", ("GILT", "UK10Y"), ("Long Gilt", "UK Gilt", "Gilt"), ("gilt",)),
    "JP10Y": ("Japan 10Y JGB", "bonds", ("JGB", "JP10Y"), ("JGB", "Japan Government Bond"), ("jgb",)),
    # Softs, industrial metals & energy
    "COPPER": ("Copper", "commodities", ("COPPER",), ("Copper",), ("copper",)),
    "XPTUSD": ("Platinum", "metals", ("PLATINUM",), ("Platinum",), ("platinum",)),
    "XPDUSD": ("Palladium", "metals", ("PALLADIUM",), ("Palladium",), ("palladium",)),
    "COFFEE": ("Coffee", "commodities", ("COFFEE",), ("Coffee",), ("coffee",)),
    "COCOA": ("Cocoa", "commodities", ("COCOA",), ("Cocoa",), ("cocoa",)),
    "SUGAR": ("Sugar", "commodities", ("SUGAR",), ("Sugar",), ("sugar",)),
    "WHEAT": ("Wheat", "commodities", ("WHEAT",), ("Wheat",), ("wheat",)),
    "CORN": ("Corn", "commodities", ("CORN",), ("Corn",), ("corn",)),
    "SOYBEANS": ("Soybeans", "commodities", ("SOYBEANS",), ("Soybeans",), ("soy",)),
    "USOIL": ("WTI Crude Oil", "commodities", ("OIL_CRUDE", "USOIL"), ("Crude Oil", "US Crude"), ("oil",)),
    "UKOIL": ("Brent Crude Oil", "commodities", ("OIL_BRENT", "UKOIL"), ("Brent", "Brent Crude"), ("brent",)),
    "NGAS": ("Natural Gas", "commodities", ("NATURALGAS", "NGAS"), ("Natural Gas",), ("gas",)),
    # Global indices
    "USTEC": ("US Tech 100", "indices", ("US100", "USTEC"), ("US Tech 100", "US 100"), ("100",)),
    "US500": ("US 500", "indices", ("US500",), ("US 500", "S&P 500"), ("500",)),
    "US30": ("Wall Street 30", "indices", ("US30",), ("Wall Street", "US 30"), ("30",)),
    "DE40": ("Germany 40", "indices", ("DE40", "GER40"), ("Germany 40", "DAX"), ("germany",)),
    "UK100": ("UK 100", "indices", ("UK100",), ("UK 100", "FTSE 100"), ("100",)),
    "DXY": ("US Dollar Currency Index", "indices", ("DXY",), ("US Dollar Currency Index", "Dollar Index"), ("dollar",)),
    "JP225": ("Japan 225", "indices", ("J225", "JP225"), ("Japan 225", "Nikkei"), ("225",)),
    "HK50": ("Hong Kong 50", "indices", ("HK50",), ("Hong Kong 50", "Hang Seng"), ("hong kong",)),
    "FR40": ("France 40", "indices", ("FR40",), ("France 40", "CAC"), ("france",)),
    "EU50": ("EU Stocks 50", "indices", ("EU50",), ("EU Stocks 50", "Euro Stoxx"), ("50",)),
}

# Symbols for which Capital.com is the primary live source (nobody else covers them).
PRIMARY_SYMBOLS: frozenset[str] = frozenset(k for k, v in CATALOG.items() if v[1] == "bonds") | frozenset(
    {"COPPER", "COFFEE", "COCOA", "SUGAR", "WHEAT", "CORN", "SOYBEANS", "XPTUSD", "XPDUSD"}
)

# Extra input aliases -> canonical catalog symbol
ALIASES: dict[str, str] = {
    "US100": "USTEC",
    "J225": "JP225",
    "GER40": "DE40",
    "BUND": "DE10Y",
    "BUXL": "FGBX",
    "GILT": "UK10Y",
    "OAT": "FOAT",
    "PLATINUM": "XPTUSD",
    "PALLADIUM": "XPDUSD",
    "WTI": "USOIL",
    "BRENT": "UKOIL",
    "NATGAS": "NGAS",
    "^TNX": "US10Y",
}

# Symbols streamed on startup (cap MAX_WS_EPICS), highest priority first.
DEFAULT_STREAM_ORDER: tuple[str, ...] = tuple(CATALOG.keys())


def canonical_symbol(symbol: str) -> str:
    s = (symbol or "").strip().upper()
    return ALIASES.get(s, s)


def is_primary_symbol(symbol: str) -> bool:
    return canonical_symbol(symbol) in PRIMARY_SYMBOLS


def is_configured(settings: Any) -> bool:
    return bool(
        str(getattr(settings, "capitalcom_api_key", "") or "").strip()
        and str(getattr(settings, "capitalcom_identifier", "") or "").strip()
        and str(getattr(settings, "capitalcom_api_password", "") or "").strip()
    )


def rest_base_for(env_mode: str) -> str:
    return REST_HOSTS["live" if (env_mode or "").strip().lower() == "live" else "demo"]


def _f(v: Any) -> float | None:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _side_mid(node: Any) -> float | None:
    """Mid price from a Capital.com ``{"bid": x, "ask": y}`` node (falls back to one side)."""
    if isinstance(node, dict):
        b, a = _f(node.get("bid")), _f(node.get("ask"))
        if b is not None and a is not None:
            return (b + a) / 2.0
        return b if b is not None else a
    return _f(node)


def parse_snapshot_time(raw: Any) -> int | None:
    if not isinstance(raw, str) or not raw:
        return None
    txt = raw.strip().replace("/", "-")
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        with contextlib.suppress(ValueError):
            return int(datetime.strptime(txt, fmt).replace(tzinfo=UTC).timestamp())
    return None


def decode_candles(payload: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Convert Capital.com bid/ask candle objects into clean mid OHLCV bars (ascending, deduped, > 0)."""
    out: dict[int, dict[str, Any]] = {}
    for p in (payload or {}).get("prices") or []:
        if not isinstance(p, dict):
            continue
        ts = parse_snapshot_time(p.get("snapshotTimeUTC") or p.get("snapshotTime"))
        o, h = _side_mid(p.get("openPrice")), _side_mid(p.get("highPrice"))
        lo, c = _side_mid(p.get("lowPrice")), _side_mid(p.get("closePrice"))
        if ts is None or ts <= 0 or None in (o, h, lo, c):
            continue
        assert o is not None and h is not None and lo is not None and c is not None
        if min(o, h, lo, c) <= 0:
            continue
        vol = _f(p.get("lastTradedVolume")) or 0.0
        out[ts] = {
            "time": ts,
            "open": o,
            "high": max(h, o, c, lo),
            "low": min(lo, o, c, h),
            "close": c,
            "volume": max(0.0, vol),
        }
    return [out[k] for k in sorted(out)]


def parse_quote_message(msg: dict[str, Any]) -> tuple[str, float, float, int | None] | None:
    """Return (epic, bid, ofr, ts_ms) for a WS ``quote`` event, else None."""
    if str(msg.get("destination") or "") != "quote":
        return None
    pl = msg.get("payload")
    if not isinstance(pl, dict):
        return None
    epic = str(pl.get("epic") or "")
    bid, ofr = _f(pl.get("bid")), _f(pl.get("ofr"))
    if not epic or bid is None or ofr is None or bid <= 0 or ofr <= 0:
        return None
    ts = pl.get("timestamp")
    ts_ms = int(ts) if isinstance(ts, (int, float)) and ts > 0 else None
    return epic, bid, ofr, ts_ms


def pick_epic(canon: str, markets: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Choose the best market for a canonical symbol from a ``/markets?searchTerm`` result list."""
    spec = CATALOG.get(canon)
    hints = tuple(h.upper() for h in spec[2]) if spec else ()
    keywords = spec[4] if spec else ()
    best: tuple[int, dict[str, Any]] | None = None
    for m in markets:
        if not isinstance(m, dict) or not m.get("epic"):
            continue
        epic = str(m["epic"]).upper()
        name = str(m.get("instrumentName") or "").lower()
        status = str(m.get("marketStatus") or "").upper()
        score = 0
        if epic in hints:
            score += 100 - hints.index(epic)
        elif epic == canon:
            score += 90
        elif spec and keywords and all(k.lower() in name for k in keywords):
            score += 40
        elif not spec:
            continue
        else:
            continue
        if status == "TRADEABLE":
            score += 5
        if m.get("expiry") in (None, "", "-"):
            score += 3  # prefer rolling CFD over dated futures
        if best is None or score > best[0]:
            best = (score, m)
    return best[1] if best else None


class CapitalComError(RuntimeError):
    pass


class CapitalComManager:
    """Owns the Capital.com session, REST calls, epic cache and the streaming WebSocket."""

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._transport = transport
        self._api_key = ""
        self._identifier = ""
        self._password = ""
        self._env = "demo"
        self._cst: str | None = None
        self._xst: str | None = None
        self._login_lock = asyncio.Lock()
        self._sem = asyncio.Semaphore(5)
        self._pace_lock = asyncio.Lock()
        self._last_req = 0.0
        self._epics: dict[str, str] = {}
        self._epic_to_canon: dict[str, str] = {}
        self._search_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._bars_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._subs: set[str] = set()
        self._pending_subs: set[str] = set()
        self._ws: Any = None
        self._tasks: list[asyncio.Task[None]] = []
        self._stop = asyncio.Event()
        self._status = "unconfigured"
        self._reason = "CAPITALCOM_API_KEY not set"
        self._last_message_at: int | None = None
        self._latency_ms: int | None = None
        self._reconnect_count = 0
        self._logins = 0

    # ------------------------------------------------------------------ config / status
    def configure(self, settings: Any) -> None:
        self._api_key = str(getattr(settings, "capitalcom_api_key", "") or "").strip()
        self._identifier = str(getattr(settings, "capitalcom_identifier", "") or "").strip()
        self._password = str(getattr(settings, "capitalcom_api_password", "") or "").strip()
        mode = str(getattr(settings, "capitalcom_env", "demo") or "demo").strip().lower()
        self._env = "live" if mode == "live" else "demo"
        if self.configured:
            if self._status == "unconfigured":
                self._status, self._reason = "configured", ""
        else:
            self._status, self._reason = "unconfigured", "CAPITALCOM_API_KEY not set"

    @property
    def configured(self) -> bool:
        return bool(self._api_key and self._identifier and self._password)

    @property
    def base_url(self) -> str:
        return rest_base_for(self._env)

    @property
    def has_session(self) -> bool:
        return bool(self._cst and self._xst)

    def is_connected(self) -> bool:
        return self._ws is not None and self._status == "connected"

    def get_status(self, settings: Any | None = None) -> dict[str, Any]:
        if settings is not None and not self.configured and is_configured(settings):
            self.configure(settings)
        return {
            "configured": self.configured,
            "connected": self.is_connected(),
            "provider_status": self._status if self.configured else "unconfigured",
            "reason": self._reason if self.configured else "CAPITALCOM_API_KEY not set",
            "environment": self._env,
            "last_message_at": self._last_message_at,
            "latency_ms": self._latency_ms,
            "reconnect_count": self._reconnect_count,
            "active_epics_count": len(self._subs),
            "resolved_epics_count": len(self._epics),
            "instrument_type": INSTRUMENT_TYPE,
        }

    def reset_for_tests(self) -> None:
        self._cst = self._xst = None
        self._epics.clear()
        self._epic_to_canon.clear()
        self._search_cache.clear()
        self._bars_cache.clear()
        self._subs.clear()
        self._pending_subs.clear()
        self._ws = None
        self._logins = 0

    # ------------------------------------------------------------------ session / REST
    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=self.base_url, timeout=12.0, transport=self._transport)

    def _auth_headers(self) -> dict[str, str]:
        return {
            "X-CAP-API-KEY": self._api_key,
            "CST": self._cst or "",
            "X-SECURITY-TOKEN": self._xst or "",
        }

    async def login(self) -> None:
        if not self.configured:
            raise CapitalComError("unconfigured")
        async with self._client() as http:
            resp = await http.post(
                "/api/v1/session",
                headers={"X-CAP-API-KEY": self._api_key, "Content-Type": "application/json"},
                json={"identifier": self._identifier, "password": self._password, "encryptedPassword": False},
            )
        if resp.status_code != 200:
            self._cst = self._xst = None
            self._status, self._reason = "error", f"login HTTP {resp.status_code}"
            raise CapitalComError(f"login failed: HTTP {resp.status_code}")
        cst, xst = resp.headers.get("CST"), resp.headers.get("X-SECURITY-TOKEN")
        if not cst or not xst:
            raise CapitalComError("login response missing session tokens")
        self._cst, self._xst = cst, xst
        self._logins += 1
        if self._status in ("configured", "error", "unconfigured"):
            self._status, self._reason = "session", ""
        logger.info("capital_com: session established (env=%s)", self._env)

    async def ensure_session(self) -> None:
        if self.has_session:
            return
        async with self._login_lock:
            if not self.has_session:
                await self.login()

    async def _relogin(self, stale_cst: str | None) -> None:
        async with self._login_lock:
            if self._cst != stale_cst and self.has_session:
                return  # another coroutine already refreshed
            await self.login()

    async def _pace(self) -> None:
        async with self._pace_lock:
            wait = (1.0 / MAX_REQ_PER_SEC) - (time.monotonic() - self._last_req)
            if wait > 0:
                await asyncio.sleep(wait)
            self._last_req = time.monotonic()

    async def request(
        self, method: str, path: str, *, params: dict[str, Any] | None = None, retries: int = 2
    ) -> httpx.Response:
        """Authenticated REST call with rate-limit hygiene and automatic re-login on 401."""
        await self.ensure_session()
        resp: httpx.Response | None = None
        for attempt in range(retries + 1):
            stale = self._cst
            async with self._sem:
                await self._pace()
                async with self._client() as http:
                    resp = await http.request(method, path, params=params, headers=self._auth_headers())
            invalid = resp.status_code == 401
            if not invalid and resp.status_code == 400:
                with contextlib.suppress(ValueError):
                    invalid = str((resp.json() or {}).get("errorCode") or "") in INVALID_TOKEN_CODES
            if invalid and attempt < retries:
                await self._relogin(stale)
                continue
            if resp.status_code == 429 and attempt < retries:
                await asyncio.sleep(min(8.0, 1.0 * (2**attempt)))
                continue
            return resp
        assert resp is not None
        return resp

    async def ping(self) -> bool:
        """Session keep-alive: WS ping when streaming, REST ``/api/v1/ping`` otherwise."""
        if not self.has_session:
            return False
        ws = self._ws
        if ws is not None:
            try:
                await ws.send(json.dumps(self._ws_envelope("ping")))
                return True
            except Exception as exc:  # noqa: BLE001
                logger.debug("capital_com: ws ping failed (%s); falling back to REST", exc)
        resp = await self.request("GET", "/api/v1/ping")
        return resp.status_code == 200

    # ------------------------------------------------------------------ epics
    async def _search(self, term: str) -> list[dict[str, Any]]:
        key = term.lower()
        hit = self._search_cache.get(key)
        if hit and time.monotonic() - hit[0] < SEARCH_TTL_SEC:
            return hit[1]
        resp = await self.request("GET", "/api/v1/markets", params={"searchTerm": term})
        markets: list[dict[str, Any]] = []
        if resp.status_code == 200:
            with contextlib.suppress(ValueError):
                markets = list((resp.json() or {}).get("markets") or [])
        self._search_cache[key] = (time.monotonic(), markets)
        return markets

    def _remember_epic(self, canon: str, epic: str) -> None:
        self._epics[canon] = epic
        self._epic_to_canon[epic] = canon

    async def _db_epic(self, canon: str) -> str | None:
        try:
            from sqlalchemy import select

            from app.core.database import get_session_factory
            from app.db.models import CapitalEpicMap

            async with get_session_factory()() as db:
                row = (
                    await db.execute(select(CapitalEpicMap).where(CapitalEpicMap.symbol == canon))
                ).scalar_one_or_none()
                return row.epic if row else None
        except Exception as exc:  # noqa: BLE001
            logger.debug("capital_com: epic db lookup skipped: %s", exc)
            return None

    async def _db_save_epic(self, canon: str, epic: str, name: str, itype: str) -> None:
        try:
            from sqlalchemy import select

            from app.core.database import get_session_factory
            from app.db.models import CapitalEpicMap

            async with get_session_factory()() as db:
                row = (
                    await db.execute(select(CapitalEpicMap).where(CapitalEpicMap.symbol == canon))
                ).scalar_one_or_none()
                if row is None:
                    db.add(CapitalEpicMap(symbol=canon, epic=epic, name=name[:160], instrument_type=itype[:32]))
                else:
                    row.epic, row.name, row.instrument_type = epic, name[:160], itype[:32]
                await db.commit()
        except Exception as exc:  # noqa: BLE001
            logger.debug("capital_com: epic db save skipped: %s", exc)

    async def resolve_epic(self, symbol: str) -> str | None:
        """Canonical symbol -> epic (memory -> PostgreSQL -> dynamic ``/markets?searchTerm=``)."""
        if not self.configured:
            return None
        canon = canonical_symbol(symbol)
        if not canon:
            return None
        if canon in self._epics:
            return self._epics[canon]
        cached = await self._db_epic(canon)
        if cached:
            self._remember_epic(canon, cached)
            return cached
        spec = CATALOG.get(canon)
        terms: list[str] = list(spec[3]) if spec else [canon]
        if spec:
            terms = [*spec[2], *terms]
        seen: set[str] = set()
        for term in terms:
            if term.lower() in seen:
                continue
            seen.add(term.lower())
            try:
                markets = await self._search(term)
            except (httpx.HTTPError, CapitalComError) as exc:
                logger.debug("capital_com: search %s failed: %s", term, exc)
                continue
            if not spec:  # stocks / arbitrary symbols: exact epic match only
                markets = [m for m in markets if str(m.get("epic") or "").upper() == canon]
            m = pick_epic(canon, markets)
            if m:
                epic = str(m["epic"])
                self._remember_epic(canon, epic)
                await self._db_save_epic(
                    canon, epic, str(m.get("instrumentName") or ""), str(m.get("instrumentType") or "")
                )
                return epic
        return None

    # ------------------------------------------------------------------ candles
    async def fetch_bars(
        self, symbol: str, timeframe: str, limit: int = 1000, before_ts: int | None = None
    ) -> list[dict[str, Any]]:
        """Historical mid OHLCV bars (REST), persisted to ``market_bars``; PostgreSQL cache on failure."""
        canon = canonical_symbol(symbol)
        res = TF_TO_RESOLUTION.get(timeframe)
        if not self.configured or not res:
            return []
        ck = f"{canon}:{timeframe}:{limit}:{before_ts or 0}"
        hit = self._bars_cache.get(ck)
        if hit and time.monotonic() - hit[0] < BARS_TTL_SEC:
            return hit[1]
        bars: list[dict[str, Any]] = []
        try:
            epic = await self.resolve_epic(canon)
            if epic:
                params: dict[str, Any] = {"resolution": res, "max": max(1, min(int(limit), 1000))}
                if before_ts:
                    params["to"] = datetime.fromtimestamp(int(before_ts), UTC).strftime("%Y-%m-%dT%H:%M:%S")
                resp = await self.request("GET", f"/api/v1/prices/{epic}", params=params)
                if resp.status_code == 200:
                    bars = decode_candles(resp.json())
                    if before_ts:
                        bars = [b for b in bars if b["time"] < int(before_ts)]
                    if bars:
                        await self._persist_bars(canon, timeframe, bars)
        except (httpx.HTTPError, CapitalComError, ValueError) as exc:
            logger.warning("capital_com: bars fetch failed for %s/%s: %s", canon, timeframe, type(exc).__name__)
        if not bars:
            bars = await self._load_cached_bars(canon, timeframe, limit, before_ts)
        if bars:
            self._bars_cache[ck] = (time.monotonic(), bars)
            if len(self._bars_cache) > 400:
                self._bars_cache.pop(next(iter(self._bars_cache)))
            await self.ensure_subscribed(canon)
        return bars

    async def _persist_bars(self, symbol: str, timeframe: str, bars: list[dict[str, Any]]) -> None:
        try:
            from sqlalchemy import select

            from app.core.database import get_session_factory
            from app.db.models import MarketBar

            async with get_session_factory()() as db:
                times = [int(b["time"]) for b in bars]
                rows = (
                    (
                        await db.execute(
                            select(MarketBar).where(
                                MarketBar.symbol == symbol,
                                MarketBar.timeframe == timeframe,
                                MarketBar.bar_time.in_(times),
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                existing = {int(r.bar_time): r for r in rows}
                for b in bars:
                    row = existing.get(int(b["time"]))
                    vals = {
                        "open": float(b["open"]),
                        "high": float(b["high"]),
                        "low": float(b["low"]),
                        "close": float(b["close"]),
                        "volume": int(float(b.get("volume") or 0)),
                    }
                    if row is not None:
                        for k, v in vals.items():
                            setattr(row, k, v)
                    else:
                        db.add(MarketBar(symbol=symbol, timeframe=timeframe, bar_time=int(b["time"]), **vals))
                await db.commit()
        except Exception as exc:  # noqa: BLE001
            logger.debug("capital_com: market_bars persistence skipped for %s/%s: %s", symbol, timeframe, exc)

    async def _load_cached_bars(
        self, symbol: str, timeframe: str, limit: int, before_ts: int | None
    ) -> list[dict[str, Any]]:
        try:
            from sqlalchemy import select

            from app.core.database import get_session_factory
            from app.db.models import MarketBar

            stmt = select(MarketBar).where(MarketBar.symbol == symbol, MarketBar.timeframe == timeframe)
            if before_ts:
                stmt = stmt.where(MarketBar.bar_time < int(before_ts))
            stmt = stmt.order_by(MarketBar.bar_time.desc()).limit(max(1, min(int(limit), 1000)))
            async with get_session_factory()() as db:
                rows = (await db.execute(stmt)).scalars().all()
            return [
                {
                    "time": int(r.bar_time),
                    "open": r.open,
                    "high": r.high,
                    "low": r.low,
                    "close": r.close,
                    "volume": r.volume,
                }
                for r in reversed(rows)
            ]
        except Exception as exc:  # noqa: BLE001
            logger.debug("capital_com: market_bars cache read skipped: %s", exc)
            return []

    # ------------------------------------------------------------------ websocket
    def _ws_envelope(self, destination: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        msg: dict[str, Any] = {
            "destination": destination,
            "correlationId": uuid.uuid4().hex[:12],
            "cst": self._cst,
            "securityToken": self._xst,
        }
        if payload is not None:
            msg["payload"] = payload
        return msg

    async def ensure_subscribed(self, symbol: str) -> None:
        """Queue a resolved symbol for live streaming (re-subscribed automatically after reconnect)."""
        canon = canonical_symbol(symbol)
        epic = self._epics.get(canon)
        if not epic or epic in self._subs or len(self._subs) >= MAX_WS_EPICS:
            return
        self._subs.add(epic)
        ws = self._ws
        if ws is not None:
            try:
                await ws.send(json.dumps(self._ws_envelope("marketData.subscribe", {"epics": [epic]})))
            except Exception as exc:  # noqa: BLE001
                logger.debug("capital_com: live subscribe deferred (%s)", exc)

    async def handle_ws_message(self, raw: str) -> bool:
        """Process one WS frame. Returns False when the session must be refreshed."""
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            return True
        if not isinstance(msg, dict):
            return True
        if (
            str(msg.get("status") or "OK").upper() == "ERROR"
            or str((msg.get("payload") or {}).get("errorCode") or "") in INVALID_TOKEN_CODES
        ):
            return False
        q = parse_quote_message(msg)
        if q is None:
            return True
        epic, bid, ofr, ts_ms = q
        canon = self._epic_to_canon.get(epic)
        if not canon:
            return True
        from app.core.market_ws_hub import market_ws_hub

        self._last_message_at = int(time.time() * 1000)
        entry = market_ws_hub.record_tick(
            canon,
            bid,
            ofr,
            source=PROVIDER_ID,
            min_interval=0.18,
            ts_ms=ts_ms,
            instrument_type=INSTRUMENT_TYPE,
        )
        if entry:
            if ts_ms:
                self._latency_ms = max(0, self._last_message_at - ts_ms)
            entry["is_delayed"] = False
            await market_ws_hub.publish_tick(entry)
        return True

    async def _ws_loop(self) -> None:
        import websockets

        backoff = 2.0
        while not self._stop.is_set():
            try:
                await self.ensure_session()
                self._status = "connecting"
                async with websockets.connect(WS_URL, ping_interval=None, open_timeout=15) as ws:
                    self._ws = ws
                    self._status, self._reason = "connected", ""
                    backoff = 2.0
                    if self._subs:
                        await ws.send(
                            json.dumps(self._ws_envelope("marketData.subscribe", {"epics": sorted(self._subs)}))
                        )
                    next_ping = time.monotonic() + PING_INTERVAL_SEC
                    while not self._stop.is_set():
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=max(1.0, next_ping - time.monotonic()))
                        except TimeoutError:
                            raw = None
                        if time.monotonic() >= next_ping:
                            await ws.send(json.dumps(self._ws_envelope("ping")))
                            next_ping = time.monotonic() + PING_INTERVAL_SEC
                        if isinstance(raw, str) and not await self.handle_ws_message(raw):
                            stale = self._cst
                            await self._relogin(stale)
                            break  # reconnect with fresh tokens + re-subscribe
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self._reconnect_count += 1
                self._status, self._reason = "reconnecting", type(exc).__name__
                logger.warning("capital_com: ws error (%s); reconnecting in %.0fs", type(exc).__name__, backoff)
                if isinstance(exc, CapitalComError):
                    self._cst = self._xst = None
            finally:
                self._ws = None
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop.wait(), timeout=backoff)
            backoff = min(60.0, backoff * 2.0)

    async def _keepalive_loop(self) -> None:
        """REST keep-alive when the WS is down (sessions expire after 10 min of inactivity)."""
        while not self._stop.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop.wait(), timeout=PING_INTERVAL_SEC)
            if self._stop.is_set():
                break
            try:
                await self.ping()
            except Exception as exc:  # noqa: BLE001
                logger.debug("capital_com: keepalive failed: %s", type(exc).__name__)

    async def discover_defaults(self) -> None:
        """Resolve core catalog epics, queue streaming and seed ``/markets`` directory."""
        resolved: list[str] = []
        for canon in DEFAULT_STREAM_ORDER:
            if self._stop.is_set():
                return
            try:
                if await self.resolve_epic(canon):
                    resolved.append(canon)
                    await self.ensure_subscribed(canon)
            except Exception as exc:  # noqa: BLE001
                logger.debug("capital_com: discovery %s failed: %s", canon, type(exc).__name__)
        with contextlib.suppress(Exception):
            await self.seed_markets(resolved)

    async def seed_markets(self, symbols: list[str]) -> int:
        """Insert discovered bonds/rates/softs into ``market_tickers`` without duplicating existing symbols."""
        from sqlalchemy import select

        from app.core.database import get_session_factory
        from app.db.models import MarketTicker

        added = 0
        async with get_session_factory()() as db:
            existing = set((await db.execute(select(MarketTicker.symbol))).scalars().all())
            for canon in symbols:
                spec = CATALOG.get(canon)
                if not spec or canon in existing or spec[1] not in ("bonds", "commodities", "metals"):
                    continue
                db.add(
                    MarketTicker(
                        symbol=canon,
                        name=f"{spec[0]} (Capital.com CFD)",
                        asset_class=spec[1],
                        exchange="CAPITAL.COM",
                        source=PROVIDER_ID,
                    )
                )
                existing.add(canon)
                added += 1
            if added:
                await db.commit()
        return added

    async def start(self, settings: Any) -> None:
        """Start background tasks; silently no-op when credentials are empty."""
        self.configure(settings)
        if not self.configured or self._tasks:
            return
        self._stop.clear()
        self._tasks = [
            asyncio.create_task(self._ws_loop()),
            asyncio.create_task(self._keepalive_loop()),
            asyncio.create_task(self.discover_defaults()),
        ]
        logger.info("capital_com: adapter started (env=%s)", self._env)

    async def stop(self) -> None:
        self._stop.set()
        tasks, self._tasks = list(self._tasks), []
        for t in tasks:
            t.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t
        self._ws = None


capitalcom_manager = CapitalComManager()
