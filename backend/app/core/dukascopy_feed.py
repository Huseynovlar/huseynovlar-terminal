"""100% Free Dukascopy Bank SA Public Datafeed + Twelve Data + FRED Volatility + iTick Free OHLCV client.

Zero API key required for Dukascopy (`datafeed.dukascopy.com`).
Twelve Data (`api.twelvedata.com/time_series`), FRED (`api.stlouisfed.org/fred/series/observations`),
and iTick Free (`api-free.itick.org`) are optional env-configured feeds.
"""

from __future__ import annotations

import asyncio
import logging
import lzma
import struct
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

logger = logging.getLogger(__name__)

_DUKASCOPY_BASE = "https://datafeed.dukascopy.com/datafeed"
_DUKASCOPY_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "*/*",
}

# Canonical symbol / Yahoo alias -> (Dukascopy instrument, point_value divisor)
DUKASCOPY_INSTRUMENTS: dict[str, tuple[str, float]] = {
    # Commodities (real spot/CFD — NO ETF proxy!)
    "USOIL": ("LIGHTCMDUSD", 1000.0),
    "WTI": ("LIGHTCMDUSD", 1000.0),
    "CL=F": ("LIGHTCMDUSD", 1000.0),
    "UKOIL": ("BRENTCMDUSD", 1000.0),
    "BRENT": ("BRENTCMDUSD", 1000.0),
    "BZ=F": ("BRENTCMDUSD", 1000.0),
    "NGAS": ("GASCMDUSD", 1000.0),
    "NATGAS": ("GASCMDUSD", 1000.0),
    "NG=F": ("GASCMDUSD", 1000.0),
    "XAUUSD": ("XAUUSD", 1000.0),
    "GOLD": ("XAUUSD", 1000.0),
    "GC=F": ("XAUUSD", 1000.0),
    "XAGUSD": ("XAGUSD", 1000.0),
    "SILVER": ("XAGUSD", 1000.0),
    "SI=F": ("XAGUSD", 1000.0),
    "COPPER": ("COPPERCMDUSD", 1000.0),
    "HG=F": ("COPPERCMDUSD", 1000.0),
    # Real Indices (NO UUP / SPY / QQQ proxy!)
    "DXY": ("DOLLARIDXUSD", 1000.0),
    "DX-Y.NYB": ("DOLLARIDXUSD", 1000.0),
    "US500": ("USA500IDXUSD", 1000.0),
    "SPX": ("USA500IDXUSD", 1000.0),
    "^GSPC": ("USA500IDXUSD", 1000.0),
    "USTEC": ("USATECHIDXUSD", 1000.0),
    "NAS100": ("USATECHIDXUSD", 1000.0),
    "NASDAQ": ("USATECHIDXUSD", 1000.0),
    "NDX": ("USATECHIDXUSD", 1000.0),
    "^NDX": ("USATECHIDXUSD", 1000.0),
    "US30": ("USA30IDXUSD", 1000.0),
    "^DJI": ("USA30IDXUSD", 1000.0),
    "DE40": ("DEUIDXEUR", 1000.0),
    "GER40": ("DEUIDXEUR", 1000.0),
    "DAX": ("DEUIDXEUR", 1000.0),
    "^GDAXI": ("DEUIDXEUR", 1000.0),
    "UK100": ("GBRIDXGBP", 1000.0),
    "^FTSE": ("GBRIDXGBP", 1000.0),
    "JP225": ("JPNIDXJPY", 1000.0),
    "^N225": ("JPNIDXJPY", 1000.0),
    "FR40": ("FRAIDXEUR", 1000.0),
    "^FCHI": ("FRAIDXEUR", 1000.0),
    "EU50": ("EUSIDXEUR", 1000.0),
    "^STOXX50E": ("EUSIDXEUR", 1000.0),
    "HK50": ("HKGIDXHKD", 1000.0),
    "^HSI": ("HKGIDXHKD", 1000.0),
    # Forex majors & crosses
    "EURUSD": ("EURUSD", 100000.0),
    "EURUSD=X": ("EURUSD", 100000.0),
    "GBPUSD": ("GBPUSD", 100000.0),
    "GBPUSD=X": ("GBPUSD", 100000.0),
    "USDJPY": ("USDJPY", 1000.0),
    "JPY=X": ("USDJPY", 1000.0),
    "USDCHF": ("USDCHF", 100000.0),
    "CHF=X": ("USDCHF", 100000.0),
    "AUDUSD": ("AUDUSD", 100000.0),
    "AUDUSD=X": ("AUDUSD", 100000.0),
    "USDCAD": ("USDCAD", 100000.0),
    "CAD=X": ("USDCAD", 100000.0),
    "NZDUSD": ("NZDUSD", 100000.0),
    "NZDUSD=X": ("NZDUSD", 100000.0),
    "EURGBP": ("EURGBP", 100000.0),
    "EURGBP=X": ("EURGBP", 100000.0),
    "EURJPY": ("EURJPY", 1000.0),
    "EURJPY=X": ("EURJPY", 1000.0),
    "GBPJPY": ("GBPJPY", 1000.0),
    "GBPJPY=X": ("GBPJPY", 1000.0),
    "AUDJPY": ("AUDJPY", 1000.0),
    "AUDJPY=X": ("AUDJPY", 1000.0),
    "EURAUD": ("EURAUD", 100000.0),
    "EURAUD=X": ("EURAUD", 100000.0),
    "EURCHF": ("EURCHF", 100000.0),
    "EURCHF=X": ("EURCHF", 100000.0),
    # Liquid US ETFs on Dukascopy
    "SPY": ("SPYUSUSD", 1000.0),
    "QQQ": ("QQQUSUSD", 1000.0),
    "GLD": ("GLDUSUSD", 1000.0),
    "TLT": ("TLTUSUSD", 1000.0),
    "IWM": ("IWMUSUSD", 1000.0),
    "DIA": ("DIAUSUSD", 1000.0),
    "SLV": ("SLVUSUSD", 1000.0),
    "USO": ("USOUSUSD", 1000.0),
    "VOO": ("VOOUSUSD", 1000.0),
    "VTI": ("VTIUSUSD", 1000.0),
    "XLF": ("XLFUSUSD", 1000.0),
    "XLK": ("XLKUSUSD", 1000.0),
    "XLE": ("XLEUSUSD", 1000.0),
    "XLV": ("XLVUSUSD", 1000.0),
    "VNQ": ("VNQUSUSD", 1000.0),
    "EEM": ("EEMUSUSD", 1000.0),
    "IEF": ("IEFUSUSD", 1000.0),
    "HYG": ("HYGUSUSD", 1000.0),
    "SMH": ("SMHUSUSD", 1000.0),
}

_TWELVEDATA_ALIASES: dict[str, str] = {
    "USOIL": "WTI/USD",
    "WTI": "WTI/USD",
    "CL=F": "WTI/USD",
    "UKOIL": "XBR/USD",
    "BZ=F": "XBR/USD",
    "XAUUSD": "XAU/USD",
    "GC=F": "XAU/USD",
    "XAGUSD": "XAG/USD",
    "SI=F": "XAG/USD",
    "NGAS": "NG/USD",
    "NG=F": "NG/USD",
    "EURUSD": "EUR/USD",
    "EURUSD=X": "EUR/USD",
    "GBPUSD": "GBP/USD",
    "GBPUSD=X": "GBP/USD",
    "USDJPY": "USD/JPY",
    "JPY=X": "USD/JPY",
    "USDCHF": "USD/CHF",
    "CHF=X": "USD/CHF",
    "AUDUSD": "AUD/USD",
    "AUDUSD=X": "AUD/USD",
    "USDCAD": "USD/CAD",
    "CAD=X": "USD/CAD",
    "NZDUSD": "NZD/USD",
    "NZDUSD=X": "NZD/USD",
    "DXY": "DXY",
    "DX-Y.NYB": "DXY",
    "US500": "SPX",
    "^GSPC": "SPX",
    "USTEC": "NDX",
    "^NDX": "NDX",
    "US30": "DJI",
    "^DJI": "DJI",
}

_TF_TO_TWELVEDATA: dict[str, str] = {
    "M1": "1min",
    "M5": "5min",
    "M15": "15min",
    "M30": "30min",
    "H1": "1h",
    "H4": "4h",
    "D1": "1day",
    "W1": "1week",
}

_FRED_VOL_SERIES: dict[str, str] = {
    "VIX": "VIXCLS",
    "^VIX": "VIXCLS",
    "GVZ": "GVZCLS",
    "OVX": "OVXCLS",
}

_ITICK_FX_SYMBOLS: dict[str, str] = {
    "XAUUSD": "XAUUSD",
    "GC=F": "XAUUSD",
    "XAGUSD": "XAGUSD",
    "SI=F": "XAGUSD",
    "USOIL": "USOIL",
    "WTI": "USOIL",
    "CL=F": "USOIL",
    "UKOIL": "UKOIL",
    "BRENT": "UKOIL",
    "BZ=F": "UKOIL",
    "NGAS": "NATGAS",
    "NATGAS": "NATGAS",
    "NG=F": "NATGAS",
    "EURUSD": "EURUSD",
    "EURUSD=X": "EURUSD",
    "GBPUSD": "GBPUSD",
    "GBPUSD=X": "GBPUSD",
    "USDJPY": "USDJPY",
    "JPY=X": "USDJPY",
    "USDCHF": "USDCHF",
    "CHF=X": "USDCHF",
    "AUDUSD": "AUDUSD",
    "AUDUSD=X": "AUDUSD",
    "USDCAD": "USDCAD",
    "CAD=X": "USDCAD",
    "NZDUSD": "NZDUSD",
    "NZDUSD=X": "NZDUSD",
}

_TF_TO_ITICK_KTYPE: dict[str, int] = {
    "M1": 1,
    "M5": 2,
    "M15": 3,
    "M30": 4,
    "H1": 5,
    "H4": 7,
    "D1": 8,
    "W1": 9,
}


def last_valid_dukascopy_trading_day(now_utc: datetime | None = None) -> date:
    """Return the most recent completed Mon-Fri trading date (never Saturday/Sunday or incomplete today)."""
    ref = (now_utc or datetime.now(UTC)).astimezone(UTC)
    candidate = ref.date() - timedelta(days=1)
    while candidate.weekday() >= 5:  # 5=Saturday, 6=Sunday
        candidate -= timedelta(days=1)
    return candidate


def build_dukascopy_healthcheck_urls(now_utc: datetime | None = None) -> list[str]:
    """Build valid non-weekend Dukascopy .bi5 probe URLs (last completed trading day & month)."""
    td = last_valid_dukascopy_trading_day(now_utc)
    mm = f"{td.month - 1:02d}"
    return [
        f"{_DUKASCOPY_BASE}/EURUSD/{td.year}/{mm}/{td.day:02d}/BID_candles_min_1.bi5",
        f"{_DUKASCOPY_BASE}/EURUSD/{td.year}/{mm}/BID_candles_hour_1.bi5",
        f"{_DUKASCOPY_BASE}/XAUUSD/{td.year}/{mm}/{td.day:02d}/14h_ticks.bi5",
    ]


async def probe_dukascopy_health(http: httpx.AsyncClient, now_utc: datetime | None = None) -> tuple[bool, int | None]:
    """Probe Dukascopy Public Datafeed using last valid market trading day/hour (weekend-safe)."""
    import time as _time

    t0 = _time.monotonic()
    for url in build_dukascopy_healthcheck_urls(now_utc):
        try:
            resp = await http.get(
                url,
                headers={**_DUKASCOPY_HEADERS, "Range": "bytes=0-127"},
                timeout=6.0,
            )
            if resp.status_code in (200, 206) and resp.content:
                return True, max(1, int((_time.monotonic() - t0) * 1000))
        except httpx.HTTPError:
            continue
    return False, None


def resolve_dukascopy_instrument(symbol: str) -> tuple[str, float] | None:
    key = symbol.strip().upper()
    if key in DUKASCOPY_INSTRUMENTS:
        return DUKASCOPY_INSTRUMENTS[key]
    if key.endswith("=X") and len(key) == 8:
        pair = key[:-2]
        return (pair, 1000.0 if pair.endswith("JPY") else 100000.0)
    if len(key) == 6 and key.isalpha():
        return (key, 1000.0 if key.endswith("JPY") else 100000.0)
    return None


def _decode_bi5_candles(raw_lzma: bytes, base_ts: int, point_value: float) -> list[dict[str, Any]]:
    if not raw_lzma:
        return []
    try:
        decompressed = lzma.decompress(raw_lzma)
    except lzma.LZMAError:
        return []
    rec_size = 24
    count = len(decompressed) // rec_size
    if count <= 0:
        return []
    bars: list[dict[str, Any]] = []
    for i in range(count):
        offset_sec, o_raw, c_raw, l_raw, h_raw, vol = struct.unpack_from(">IIIIIf", decompressed, i * rec_size)
        o = o_raw / point_value
        c = c_raw / point_value
        lo = l_raw / point_value
        hi = h_raw / point_value
        if o <= 0 or c <= 0 or lo <= 0 or hi <= 0:
            continue
        bars.append(
            {
                "time": base_ts + int(offset_sec),
                "open": o,
                "high": max(o, hi, lo, c),
                "low": min(o, hi, lo, c),
                "close": c,
                "volume": float(vol) if vol and vol == vol else 0.0,
            }
        )
    return bars


def _decode_bi5_ticks(raw_lzma: bytes, hour_base_ts: int, point_value: float, bucket_sec: int) -> list[dict[str, Any]]:
    """Decode Dukascopy hourly `{HH}h_ticks.bi5` (20 bytes/tick: >IIIff) into OHLCV bars."""
    if not raw_lzma:
        return []
    try:
        decompressed = lzma.decompress(raw_lzma)
    except lzma.LZMAError:
        return []
    rec_size = 20
    count = len(decompressed) // rec_size
    if count <= 0:
        return []
    bsec = max(60, int(bucket_sec))
    buckets: dict[int, dict[str, Any]] = {}
    for i in range(count):
        ms_off, _ask_raw, bid_raw, _ask_vol, bid_vol = struct.unpack_from(">IIIff", decompressed, i * rec_size)
        px = bid_raw / point_value
        if px <= 0:
            continue
        ts = hour_base_ts + int(ms_off // 1000)
        bt = (ts // bsec) * bsec
        vol = float(bid_vol) if bid_vol and bid_vol == bid_vol else 0.0
        if bt not in buckets:
            buckets[bt] = {"time": bt, "open": px, "high": px, "low": px, "close": px, "volume": vol}
        else:
            cur = buckets[bt]
            if px > cur["high"]:
                cur["high"] = px
            if px < cur["low"]:
                cur["low"] = px
            cur["close"] = px
            cur["volume"] += vol
    return [buckets[k] for k in sorted(buckets.keys())]


def _resample_bars(bars: list[dict[str, Any]], bucket_sec: int) -> list[dict[str, Any]]:
    if bucket_sec <= 60 or not bars:
        return bars
    buckets: dict[int, dict[str, Any]] = {}
    for b in sorted(bars, key=lambda x: x["time"]):
        bt = (int(b["time"]) // bucket_sec) * bucket_sec
        if bt not in buckets:
            buckets[bt] = {
                "time": bt,
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "volume": b["volume"],
            }
        else:
            cur = buckets[bt]
            cur["high"] = max(cur["high"], b["high"])
            cur["low"] = min(cur["low"], b["low"])
            cur["close"] = b["close"]
            cur["volume"] += b["volume"]
    return [buckets[k] for k in sorted(buckets.keys())]


async def _fetch_bi5(http: httpx.AsyncClient, url: str) -> bytes:
    try:
        resp = await http.get(url, headers=_DUKASCOPY_HEADERS, timeout=8.0)
        if resp.status_code == 200 and resp.content:
            return resp.content
    except httpx.HTTPError:
        return b""
    return b""


async def fetch_dukascopy_bars(
    http: httpx.AsyncClient,
    symbol: str,
    timeframe: str,
    limit: int = 800,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch real intraday (M1..H4) and daily/weekly (D1/W1) OHLCV bars from Dukascopy Public Datafeed."""
    resolved = resolve_dukascopy_instrument(symbol)
    if not resolved:
        return None
    inst, point_val = resolved

    anchor = (
        datetime.fromtimestamp(int(before_ts) - 1, tz=UTC)
        if before_ts is not None and before_ts > 0
        else datetime.now(UTC)
    )

    sem = asyncio.Semaphore(6)

    async def _bounded_fetch(url: str, base_ts: int) -> list[dict[str, Any]]:
        async with sem:
            raw = await _fetch_bi5(http, url)
            if not raw:
                return []
            return await asyncio.to_thread(_decode_bi5_candles, raw, base_ts, point_val)

    async def _bounded_fetch_ticks(url: str, hour_base_ts: int, bucket_sec: int) -> list[dict[str, Any]]:
        async with sem:
            raw = await _fetch_bi5(http, url)
            if not raw:
                return []
            return await asyncio.to_thread(_decode_bi5_ticks, raw, hour_base_ts, point_val, bucket_sec)

    async def _fetch_current_day_hours(bucket_sec: int) -> list[dict[str, Any]]:
        """Always fetch hourly tick .bi5 files for the current UTC day up to now_utc so bars never stop at 00:00."""
        if before_ts is not None and before_ts > 0:
            return []
        now_utc = datetime.now(UTC)
        if now_utc.weekday() == 5:  # Saturday closed
            return []
        hour_tasks = []
        # Fetch all elapsed hours of the current UTC day (00h..now_utc.hour)
        for hr in range(0, now_utc.hour + 1):
            h_dt = datetime(now_utc.year, now_utc.month, now_utc.day, hr, tzinfo=UTC)
            mm = f"{h_dt.month - 1:02d}"
            url = f"{_DUKASCOPY_BASE}/{inst}/{h_dt.year}/{mm}/{h_dt.day:02d}/{hr:02d}h_ticks.bi5"
            hour_tasks.append(_bounded_fetch_ticks(url, int(h_dt.timestamp()), bucket_sec))
        if not hour_tasks:
            return []
        hour_chunks = await asyncio.gather(*hour_tasks)
        out: list[dict[str, Any]] = []
        for ch in hour_chunks:
            out.extend(ch)
        return out

    all_bars: list[dict[str, Any]] = []

    if timeframe in ("M1", "M5", "M15", "M30"):
        days_back = {"M1": 4, "M5": 10, "M15": 18, "M30": 26}[timeframe]
        bucket = {"M1": 60, "M5": 300, "M15": 900, "M30": 1800}[timeframe]
        tasks = []
        for d_off in range(days_back):
            dt = (anchor - timedelta(days=d_off)).date()
            # Skip Saturday (Dukascopy forex/CFD markets closed)
            if dt.weekday() == 5:
                continue
            base_ts = int(datetime(dt.year, dt.month, dt.day, tzinfo=UTC).timestamp())
            mm = f"{dt.month - 1:02d}"
            url = f"{_DUKASCOPY_BASE}/{inst}/{dt.year}/{mm}/{dt.day:02d}/BID_candles_min_1.bi5"
            tasks.append(_bounded_fetch(url, base_ts))
        chunks = await asyncio.gather(*tasks)
        for chunk in chunks:
            all_bars.extend(chunk)
        all_bars = _resample_bars(all_bars, bucket)
        # Supplement with current UTC day hourly .bi5 files up to now_utc
        today_bars = await _fetch_current_day_hours(bucket)
        if today_bars:
            all_bars.extend(today_bars)

    elif timeframe in ("H1", "H4"):
        months_back = 4 if timeframe == "H1" else 8
        bucket = 3600 if timeframe == "H1" else 14400
        tasks = []
        y, m = anchor.year, anchor.month
        for _ in range(months_back):
            base_ts = int(datetime(y, m, 1, tzinfo=UTC).timestamp())
            url = f"{_DUKASCOPY_BASE}/{inst}/{y}/{m - 1:02d}/BID_candles_hour_1.bi5"
            tasks.append(_bounded_fetch(url, base_ts))
            m -= 1
            if m == 0:
                m = 12
                y -= 1
        chunks = await asyncio.gather(*tasks)
        for chunk in chunks:
            all_bars.extend(chunk)
        # Supplement with current UTC day hourly .bi5 files up to now_utc
        today_bars = await _fetch_current_day_hours(3600)
        if today_bars:
            all_bars.extend(today_bars)
        if timeframe == "H4":
            all_bars = _resample_bars(all_bars, bucket)
        else:
            all_bars.sort(key=lambda x: x["time"])

    else:  # D1 / W1
        years_back = 3 if timeframe == "D1" else 6
        tasks = []
        for y_off in range(years_back):
            y = anchor.year - y_off
            base_ts = int(datetime(y, 1, 1, tzinfo=UTC).timestamp())
            url = f"{_DUKASCOPY_BASE}/{inst}/{y}/BID_candles_day_1.bi5"
            tasks.append(_bounded_fetch(url, base_ts))
        chunks = await asyncio.gather(*tasks)
        for chunk in chunks:
            all_bars.extend(chunk)
        if timeframe == "W1":
            all_bars = _resample_bars(all_bars, 604800)
        else:
            all_bars.sort(key=lambda x: x["time"])

    if before_ts is not None and before_ts > 0:
        all_bars = [b for b in all_bars if b["time"] < int(before_ts)]

    # Deduplicate by timestamp while preserving latest
    dedup: dict[int, dict[str, Any]] = {}
    for b in all_bars:
        dedup[b["time"]] = b
    ordered = [dedup[k] for k in sorted(dedup.keys())]
    return ordered[-limit:] if ordered else None


async def fetch_twelvedata_bars(
    http: httpx.AsyncClient,
    symbol: str,
    timeframe: str,
    api_key: str,
    limit: int = 500,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Backup provider: Twelve Data REST API (`api.twelvedata.com/time_series`) when TWELVEDATA_API_KEY is set."""
    if not api_key:
        return None
    td_sym = _TWELVEDATA_ALIASES.get(symbol.strip().upper(), symbol.strip().upper())
    interval = _TF_TO_TWELVEDATA.get(timeframe, "1h")
    params: dict[str, Any] = {
        "symbol": td_sym,
        "interval": interval,
        "outputsize": min(5000, max(50, limit)),
        "apikey": api_key,
        "timezone": "UTC",
    }
    if before_ts is not None and before_ts > 0:
        params["end_date"] = datetime.fromtimestamp(int(before_ts) - 1, tz=UTC).strftime("%Y-%m-%d %H:%M:%S")
    try:
        resp = await http.get("https://api.twelvedata.com/time_series", params=params, timeout=8.0)
        if resp.status_code != 200:
            return None
        payload = resp.json()
        values = payload.get("values")
        if not isinstance(values, list) or not values:
            return None
        bars: list[dict[str, Any]] = []
        for row in reversed(values):
            dt_str = str(row.get("datetime") or "").strip()
            if not dt_str:
                continue
            try:
                if " " in dt_str:
                    dt = datetime.strptime(dt_str, "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
                else:
                    dt = datetime.strptime(dt_str, "%Y-%m-%d").replace(tzinfo=UTC)
                ts_sec = int(dt.timestamp())
                if before_ts is not None and ts_sec >= int(before_ts):
                    continue
                bars.append(
                    {
                        "time": ts_sec,
                        "open": float(row["open"]),
                        "high": float(row["high"]),
                        "low": float(row["low"]),
                        "close": float(row["close"]),
                        "volume": float(row.get("volume") or 0.0),
                    }
                )
            except (ValueError, KeyError, TypeError):
                continue
        return bars[-limit:] if bars else None
    except (httpx.HTTPError, ValueError):
        return None


async def fetch_fred_volatility_bars(
    http: httpx.AsyncClient,
    symbol: str,
    api_key: str,
    *,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """FRED API daily series for VIX (VIXCLS), GVZ (GVZCLS), and OVX (OVXCLS) — replaces Cboe CSV."""
    series_id = _FRED_VOL_SERIES.get(symbol.strip().upper())
    if not series_id:
        return None
    if api_key:
        params: dict[str, Any] = {
            "series_id": series_id,
            "api_key": api_key,
            "file_type": "json",
            "sort_order": "asc",
        }
        if before_ts is not None and before_ts > 0:
            params["observation_end"] = datetime.fromtimestamp(int(before_ts) - 1, tz=UTC).strftime("%Y-%m-%d")
        try:
            resp = await http.get(
                "https://api.stlouisfed.org/fred/series/observations",
                params=params,
                timeout=8.0,
            )
            if resp.status_code == 200:
                obs = (resp.json() or {}).get("observations") or []
                bars: list[dict[str, Any]] = []
                for row in obs:
                    raw_d = str(row.get("date") or "").strip()
                    raw_v = str(row.get("value") or "").strip()
                    if not raw_d or raw_v in ("", "."):
                        continue
                    try:
                        dt = date.fromisoformat(raw_d)
                        val = float(raw_v)
                        if val <= 0:
                            continue
                        ts_sec = int(datetime(dt.year, dt.month, dt.day, tzinfo=UTC).timestamp())
                        if before_ts is not None and ts_sec >= int(before_ts):
                            continue
                        bars.append(
                            {"time": ts_sec, "open": val, "high": val, "low": val, "close": val, "volume": 0.0}
                        )
                    except ValueError:
                        continue
                if bars:
                    return bars[-1000:]
        except (httpx.HTTPError, ValueError):
            pass

    # Keyless FRED public CSV graph endpoint fallback (no Cboe dependency)
    try:
        resp = await http.get(
            "https://fred.stlouisfed.org/graph/fredgraph.csv",
            params={"id": series_id},
            timeout=8.0,
        )
        if resp.status_code != 200:
            return None
        lines = resp.text.strip().splitlines()
        if len(lines) < 2:
            return None
        bars = []
        for line in lines[1:]:
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 2 or parts[1] in ("", "."):
                continue
            try:
                dt = date.fromisoformat(parts[0])
                val = float(parts[1])
                if val <= 0:
                    continue
                ts_sec = int(datetime(dt.year, dt.month, dt.day, tzinfo=UTC).timestamp())
                if before_ts is not None and ts_sec >= int(before_ts):
                    continue
                bars.append({"time": ts_sec, "open": val, "high": val, "low": val, "close": val, "volume": 0.0})
            except ValueError:
                continue
        return bars[-1000:] if bars else None
    except httpx.HTTPError:
        return None


async def fetch_itick_bars(
    http: httpx.AsyncClient,
    symbol: str,
    timeframe: str,
    api_key: str,
    *,
    rest_base: str = "https://api-free.itick.org",
    limit: int = 500,
    before_ts: int | None = None,
) -> list[dict[str, Any]] | None:
    """Fetch Gold/Silver/Forex/Commodity OHLCV bars from iTick Free REST API (`api-free.itick.org`)."""
    if not api_key:
        return None
    code = _ITICK_FX_SYMBOLS.get(symbol.strip().upper())
    if not code:
        return None
    ktype = _TF_TO_ITICK_KTYPE.get(timeframe, 5)
    base = (rest_base or "https://api-free.itick.org").rstrip("/")
    params: dict[str, Any] = {
        "region": "gb",
        "code": code,
        "kType": ktype,
        "limit": min(500, max(20, limit)),
    }
    if before_ts is not None and before_ts > 0:
        params["et"] = (int(before_ts) - 1) * 1000
    try:
        resp = await http.get(
            f"{base}/forex/kline",
            params=params,
            headers={"accept": "application/json", "token": api_key},
            timeout=6.0,
        )
        if resp.status_code != 200:
            return None
        payload = resp.json()
        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list) or not rows:
            return None
        bars: list[dict[str, Any]] = []
        for r in rows:
            if not isinstance(r, dict):
                continue
            try:
                raw_t = int(r.get("t") or 0)
                ts_sec = raw_t // 1000 if raw_t > 1_000_000_000_000 else raw_t
                if ts_sec <= 0 or (before_ts is not None and ts_sec >= int(before_ts)):
                    continue
                o = float(r.get("o") or 0.0)
                h = float(r.get("h") or 0.0)
                lo = float(r.get("l") or 0.0)
                c = float(r.get("c") or 0.0)
                if o <= 0 or h <= 0 or lo <= 0 or c <= 0:
                    continue
                bars.append(
                    {
                        "time": ts_sec,
                        "open": o,
                        "high": max(o, h, lo, c),
                        "low": min(o, h, lo, c),
                        "close": c,
                        "volume": float(r.get("v") or 0.0),
                    }
                )
            except (ValueError, TypeError):
                continue
        bars.sort(key=lambda x: x["time"])
        return bars[-limit:] if bars else None
    except (httpx.HTTPError, ValueError):
        return None
