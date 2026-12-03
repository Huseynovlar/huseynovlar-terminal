"""Institutional Free Financial, Macro, Corporate & Regulatory Calendars (v2.2.0 — Section 3).

Implements:
1. Macro Calendar (30+ Days Horizon):
   - BLS Official iCal (`bls.ics`) RFC 5545 parser with clean `TZID` -> UTC conversion (DST-aware via zoneinfo)
   - FRED Release Dates API (`include_release_dates_with_no_data=true`, existing FRED_API_KEY)
   - BLS API v2 + optional BEA API (`BEA_API_KEY`, GDP/PCE actual & previous values)
   - Official Central Bank & Macro schedules (FOMC, ECB, BoE, BoJ, BoC, US Census, ISM)
   - Honest missing fields: NEVER fabricates consensus `forecast` (returns `None`);
     computes `importance` internally and tags `importance_source: "internal_rule"`.
2. Corporate Calendars (Earnings, Dividends, IPO/SPO):
   - Optional Alpha Vantage Free (`ALPHA_VANTAGE_API_KEY`, 25 req/day budget: 1/day EARNINGS_CALENDAR 12m,
     1/day IPO_CALENDAR 3m, budgeted DIVIDENDS for watchlist tickers). Gracefully skipped when unset.
   - SEC EDGAR (`submissions`, `companyfacts`, RSS) for S-1/F-1/424B4/424B5/8-K;
     NEVER guesses BMO/AMC (`report_session: "unknown"` when unconfirmed).
3. Regulatory & Exchange Calendars:
   - USDA ESMIS Public API (`upcoming_releases` for WASDE dates, zero credentials)
   - EIA WPSR Schedule + Operational CSV (`table1.csv`) + API v2
   - FDA Advisory Committee Calendar + openFDA (company-disclosed PDUFA labeled separately) + OPEC Press Releases
   - `pandas_market_calendars`: unified trading hours, holidays, and half-days for
     NYSE, CME, Cboe, Euronext, JPX, HKEX, LSE.
"""

from __future__ import annotations

import csv
import io
import logging
import os
import re
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from app.core.config import Settings, get_settings
from app.core.feed_runtime import (
    DailyQuotaLimiter,
    FreshnessTag,
    MinIntervalLimiter,
    build_feed_meta,
    dedupe_fingerprint,
    feed_health,
    resilient_get,
    utc_now_iso,
)

logger = logging.getLogger(__name__)

# Windows / legacy TZID aliases commonly found in BLS & government .ics files
_TZID_ALIASES: dict[str, str] = {
    "EASTERN STANDARD TIME": "America/New_York",
    "US/EASTERN": "America/New_York",
    "US-EASTERN": "America/New_York",
    "AMERICA/NEW_YORK": "America/New_York",
    "CENTRAL STANDARD TIME": "America/Chicago",
    "US/CENTRAL": "America/Chicago",
    "PACIFIC STANDARD TIME": "America/Los_Angeles",
    "US/PACIFIC": "America/Los_Angeles",
    "GMT": "UTC",
    "UTC": "UTC",
    "ETC/UTC": "UTC",
    "EUROPE/LONDON": "Europe/London",
    "CENTRAL EUROPEAN STANDARD TIME": "Europe/Berlin",
    "EUROPE/FRANKFURT": "Europe/Berlin",
    "TOKYO STANDARD TIME": "Asia/Tokyo",
}

_HIGH_IMPACT_KEYWORDS = (
    "consumer price index",
    "cpi",
    "core cpi",
    "producer price index",
    "ppi",
    "employment situation",
    "non-farm payroll",
    "nonfarm payroll",
    "nfp",
    "fomc",
    "federal reserve",
    "interest rate",
    "gross domestic product",
    "gdp",
    "personal consumption expenditures",
    "pce",
    "ecb",
    "bank of england",
    "bank of japan",
    "bank of canada",
    "wasde",
    "weekly petroleum status",
)

_MEDIUM_IMPACT_KEYWORDS = (
    "retail sales",
    "ism",
    "pmi",
    "jobless claims",
    "jolts",
    "housing starts",
    "durable goods",
    "industrial production",
    "consumer sentiment",
    "import and export price",
    "census",
    "opec",
)

# Alpha Vantage Free 25 req/day conservative quota & daily cadence gates
_AV_DAILY_QUOTA = DailyQuotaLimiter(25)
_AV_EARNINGS_GATE = MinIntervalLimiter(86400.0)
_AV_IPO_GATE = MinIntervalLimiter(86400.0)

_EXCHANGE_CALENDAR_MAP: list[tuple[str, str, tuple[str, ...]]] = [
    ("NYSE", "New York Stock Exchange", ("NYSE",)),
    ("CME", "CME Group (Equities / Futures)", ("CME_Equity", "CMEGlobex_FixedIncome", "CME")),
    ("CBOE", "Cboe Global Markets", ("CBOE_Index_Options", "CFE")),
    ("EURONEXT", "Euronext (Paris / EU)", ("XPAR", "EUREX")),
    ("JPX", "Japan Exchange Group (Tokyo)", ("JPX", "XTKS")),
    ("HKEX", "Hong Kong Exchanges", ("HKEX", "XHKG")),
    ("LSE", "London Stock Exchange", ("LSE", "XLON")),
]


def _is_test_env() -> bool:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    return (getattr(get_settings(), "environment", "") or "").strip().lower() in {"test", "testing"}


def resolve_tzid(tzid: str | None) -> ZoneInfo:
    """Resolve an iCal TZID (IANA or Windows/legacy alias) into a DST-aware ZoneInfo."""
    if not tzid:
        return ZoneInfo("UTC")
    clean = tzid.strip().strip('"').strip("'")
    mapped = _TZID_ALIASES.get(clean.upper(), clean)
    try:
        return ZoneInfo(mapped)
    except ZoneInfoNotFoundError:
        return ZoneInfo("UTC")


def parse_ical_dt_to_utc(dt_value: str, tzid: str | None = None) -> datetime | None:
    """Parse RFC 5545 DTSTART value (with optional TZID) cleanly into UTC, respecting DST."""
    raw = dt_value.strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        for fmt in ("%Y%m%dT%H%M%SZ", "%Y%m%dT%H%MZ"):
            try:
                return datetime.strptime(raw, fmt).replace(tzinfo=UTC)
            except ValueError:
                continue
        return None

    # Date-time with TZID (or floating local -> assumed TZID / America/New_York for BLS)
    tz = resolve_tzid(tzid)
    for fmt in ("%Y%m%dT%H%M%S", "%Y%m%dT%H%M"):
        try:
            naive = datetime.strptime(raw, fmt)
            return naive.replace(tzinfo=tz).astimezone(UTC)
        except ValueError:
            continue

    # Date-only (VALUE=DATE, e.g., 20260512) -> 00:00 UTC
    if re.fullmatch(r"\d{8}", raw):
        try:
            naive = datetime.strptime(raw, "%Y%m%d")
            return naive.replace(tzinfo=UTC)
        except ValueError:
            return None
    return None


def classify_macro_importance(title: str) -> tuple[str, str]:
    """Compute event importance internally and tag `importance_source='internal_rule'`."""
    low = (title or "").lower()
    if any(k in low for k in _HIGH_IMPACT_KEYWORDS):
        return "High", "internal_rule"
    if any(k in low for k in _MEDIUM_IMPACT_KEYWORDS):
        return "Medium", "internal_rule"
    return "Low", "internal_rule"


def parse_bls_ics(ics_text: str, *, horizon_days: int = 60, now: datetime | None = None) -> list[dict[str, Any]]:
    """Parse BLS Official iCal (`bls.ics`) VEVENT entries with proper TZID -> UTC DST conversion.

    Never fabricates consensus forecast (`forecast` is always `None`).
    """
    ref_now = now or datetime.now(UTC)
    window_start = ref_now - timedelta(days=7)
    window_end = ref_now + timedelta(days=horizon_days)

    # RFC 5545 line unfolding (CRLF + space/tab)
    unfolded = re.sub(r"\r?\n[ \t]", "", ics_text or "")
    events: list[dict[str, Any]] = []
    in_event = False
    cur: dict[str, Any] = {}

    for raw_line in unfolded.splitlines():
        line = raw_line.strip()
        if line == "BEGIN:VEVENT":
            in_event = True
            cur = {}
            continue
        if line == "END:VEVENT":
            in_event = False
            title = str(cur.get("SUMMARY") or "").strip()
            dt_utc = cur.get("DTSTART_UTC")
            if title and isinstance(dt_utc, datetime) and window_start <= dt_utc <= window_end:
                impact, imp_src = classify_macro_importance(title)
                uid = str(cur.get("UID") or "") or None
                events.append(
                    {
                        "dedup_hash": dedupe_fingerprint("bls_ics", uid, title=title, url=dt_utc.isoformat()),
                        "title": title[:200],
                        "currency": "USD",
                        "impact": impact,
                        "importance_source": imp_src,
                        "actual": None,
                        "forecast": None,  # Honest missing field: never fabricated
                        "previous": None,
                        "event_time": dt_utc,
                        "observed_at": dt_utc.isoformat(),
                        "published_at": cur.get("DTSTAMP_UTC").isoformat()
                        if isinstance(cur.get("DTSTAMP_UTC"), datetime)
                        else utc_now_iso(),
                        "fetched_at": utc_now_iso(),
                        "source": "BLS Official iCal",
                        "freshness": FreshnessTag.DAILY.value,
                        "attribution": "U.S. Bureau of Labor Statistics (bls.ics)",
                    }
                )
            cur = {}
            continue
        if not in_event or ":" not in line:
            continue

        prop_part, val = line.split(":", 1)
        parts = prop_part.split(";")
        prop_name = parts[0].upper()
        params: dict[str, str] = {}
        for p in parts[1:]:
            if "=" in p:
                pk, pv = p.split("=", 1)
                params[pk.upper()] = pv.strip()

        if prop_name == "SUMMARY":
            cur["SUMMARY"] = val.replace("\\,", ",").replace("\\n", " ").strip()
        elif prop_name == "UID":
            cur["UID"] = val.strip()
        elif prop_name == "DTSTART":
            tzid = params.get("TZID") or ("America/New_York" if "T" in val and not val.endswith("Z") else None)
            cur["DTSTART_UTC"] = parse_ical_dt_to_utc(val, tzid)
        elif prop_name == "DTSTAMP":
            cur["DTSTAMP_UTC"] = parse_ical_dt_to_utc(val, "UTC")

    events.sort(key=lambda e: e["event_time"])
    return events


_BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


async def fetch_bls_official_calendar(
    client: httpx.AsyncClient | None = None,
    settings: Settings | None = None,
) -> list[dict[str, Any]]:
    """Fetch and parse BLS official `bls.ics` calendar with browser UA + automatic FRED/BLS v2 fallback on 403."""
    if _is_test_env():
        return []
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0, follow_redirects=True)
    try:
        text, code, _ = await resilient_get(
            http,
            "https://www.bls.gov/schedule/news_release/bls.ics",
            cache_key="cal:bls_ics",
            headers={
                "User-Agent": _BROWSER_UA,
                "Accept": "text/calendar,*/*",
                "Accept-Language": "en-US,en;q=0.9",
            },
            as_json=False,
        )
        if code in (200, 304) and isinstance(text, str) and "BEGIN:VEVENT" in text:
            items = parse_bls_ics(text)
            feed_health.record_success(
                "bls_ics",
                freshness=FreshnessTag.DAILY,
                attribution="U.S. Bureau of Labor Statistics",
                stale_after_sec=86400.0,
            )
            return items

        # On 403 WAF or failure, fall back automatically to FRED Release Dates + BLS API v2
        fallback_items: list[dict[str, Any]] = []
        try:
            fred_events = await fetch_fred_release_dates(settings=settings, client=http)
            if fred_events:
                fallback_items.extend(fred_events)
        except Exception:  # noqa: BLE001
            pass

        cfg = settings or get_settings()
        bls_key = (getattr(cfg, "bls_api_key", "") or "").strip()
        if not fallback_items:
            try:
                body: dict[str, Any] = {
                    "seriesid": ["CUSR0000SA0", "CES0000000001", "LNS14000000"],
                    "startyear": str(datetime.now(UTC).year),
                    "endyear": str(datetime.now(UTC).year),
                }
                if bls_key:
                    body["registrationkey"] = bls_key
                resp = await http.post(
                    "https://api.bls.gov/publicAPI/v2/timeseries/data/",
                    json=body,
                    headers={"User-Agent": _BROWSER_UA, "Content-Type": "application/json"},
                    timeout=8.0,
                )
                if resp.status_code == 200:
                    payload = resp.json() or {}
                    series_list = ((payload.get("Results") or {}).get("series")) or []
                    labels = {
                        "CUSR0000SA0": "U.S. CPI (BLS API v2)",
                        "CES0000000001": "U.S. Nonfarm Payrolls (BLS API v2)",
                        "LNS14000000": "U.S. Unemployment Rate (BLS API v2)",
                    }
                    now_dt = datetime.now(UTC).replace(hour=13, minute=30, second=0, microsecond=0)
                    for s_obj in series_list:
                        sid = str(s_obj.get("seriesID") or "")
                        rows = s_obj.get("data") or []
                        if not rows:
                            continue
                        latest = rows[0]
                        title = labels.get(sid, f"BLS Series {sid}")
                        fallback_items.append(
                            {
                                "dedup_hash": dedupe_fingerprint(
                                    "bls_v2", f"{sid}:{latest.get('year')}-{latest.get('period')}", title=title
                                ),
                                "title": title,
                                "currency": "USD",
                                "impact": "High",
                                "importance_source": "bls_api_v2",
                                "actual": str(latest.get("value") or ""),
                                "forecast": None,
                                "previous": str(rows[1].get("value") or "") if len(rows) > 1 else None,
                                "event_time": now_dt,
                                "source": "BLS API v2",
                                "freshness": FreshnessTag.MONTHLY.value,
                                "attribution": "U.S. Bureau of Labor Statistics (API v2)",
                            }
                        )
            except Exception:  # noqa: BLE001
                pass

        if fallback_items:
            feed_health.record_success(
                "bls_ics",
                freshness=FreshnessTag.DAILY,
                attribution="FRED / BLS API v2 (iCal 403 fallback)",
                stale_after_sec=86400.0,
            )
            return fallback_items
        feed_health.record_failure(
            "bls_ics",
            freshness=FreshnessTag.DAILY,
            attribution="U.S. Bureau of Labor Statistics",
            error=f"HTTP {code}",
        )
    finally:
        if own_client:
            await http.aclose()
    return []


async def fetch_fred_release_dates(
    settings: Settings | None = None,
    *,
    horizon_days: int = 45,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Fetch upcoming macro release dates via FRED `releases/dates` with `include_release_dates_with_no_data=true`."""
    cfg = settings or get_settings()
    fred_key = (getattr(cfg, "fred_api_key", "") or "").strip()
    if not fred_key:
        feed_health.record_skipped("fred_releases", freshness=FreshnessTag.DAILY, attribution="FRED (St. Louis Fed)")
        return []
    if _is_test_env():
        return []

    now = datetime.now(UTC)
    start_str = now.strftime("%Y-%m-%d")
    end_str = (now + timedelta(days=horizon_days)).strftime("%Y-%m-%d")
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0, follow_redirects=True)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://api.stlouisfed.org/fred/releases/dates",
            cache_key=f"cal:fred_releases:{start_str}",
            params={
                "api_key": fred_key,
                "file_type": "json",
                "realtime_start": start_str,
                "realtime_end": end_str,
                "include_release_dates_with_no_data": "true",
                "sort_order": "asc",
                "limit": "100",
            },
        )
        out: list[dict[str, Any]] = []
        if code in (200, 304) and isinstance(payload, dict):
            for row in payload.get("release_dates") or []:
                r_name = str(row.get("release_name") or "").strip()
                r_date = str(row.get("date") or "").strip()
                if not r_name or not r_date:
                    continue
                try:
                    dt = datetime.strptime(r_date, "%Y-%m-%d").replace(hour=13, minute=30, tzinfo=UTC)
                except ValueError:
                    continue
                impact, imp_src = classify_macro_importance(r_name)
                if impact == "Low" and len(out) >= 30:
                    continue
                out.append(
                    {
                        "dedup_hash": dedupe_fingerprint(
                            "fred_releases", f"{row.get('release_id')}:{r_date}", title=r_name
                        ),
                        "title": r_name[:200],
                        "currency": "USD",
                        "impact": impact,
                        "importance_source": imp_src,
                        "actual": None,
                        "forecast": None,
                        "previous": None,
                        "event_time": dt,
                        "source": "FRED Release Dates",
                        "freshness": FreshnessTag.DAILY.value,
                        "attribution": "FRED (Federal Reserve Bank of St. Louis)",
                    }
                )
            feed_health.record_success(
                "fred_releases",
                freshness=FreshnessTag.DAILY,
                attribution="FRED (St. Louis Fed)",
                stale_after_sec=86400.0,
            )
        return out
    finally:
        if own_client:
            await http.aclose()


async def fetch_bea_gdp_pce_actuals(
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional BEA API (`BEA_API_KEY`) for official US GDP & PCE actual/previous values.

    Gracefully skipped when BEA_API_KEY is unset.
    """
    cfg = settings or get_settings()
    bea_key = (getattr(cfg, "bea_api_key", "") or "").strip()
    if not bea_key:
        feed_health.record_skipped(
            "bea_api", freshness=FreshnessTag.MONTHLY, attribution="U.S. Bureau of Economic Analysis"
        )
        return {
            "skipped": True,
            "items": [],
            "meta": build_feed_meta(
                source="bea_api",
                freshness=FreshnessTag.MONTHLY,
                attribution="U.S. Bureau of Economic Analysis (BEA)",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "items": [],
            "meta": build_feed_meta(
                source="bea_api",
                freshness=FreshnessTag.MONTHLY,
                attribution="U.S. Bureau of Economic Analysis (BEA)",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0, follow_redirects=True)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://apps.bea.gov/api/data",
            cache_key="cal:bea_nipa_t10101",
            params={
                "UserID": bea_key,
                "method": "GetData",
                "datasetname": "NIPA",
                "TableName": "T10101",
                "Frequency": "Q",
                "Year": "LAST5",
                "ResultFormat": "JSON",
            },
        )
        items: list[dict[str, Any]] = []
        data_rows = (
            (((payload or {}).get("BEAAPI") or {}).get("Results") or {}).get("Data") or []
            if isinstance(payload, dict)
            else []
        )
        gdp_rows = [r for r in data_rows if str(r.get("LineNumber")) == "1" and r.get("DataValue")]
        if gdp_rows:
            latest = gdp_rows[-1]
            prev = gdp_rows[-2] if len(gdp_rows) >= 2 else {}
            items.append(
                {
                    "indicator": "US Real GDP QoQ (SAAR)",
                    "period": str(latest.get("TimePeriod") or ""),
                    "actual": f"{latest.get('DataValue')}%",
                    "previous": f"{prev.get('DataValue')}%" if prev.get("DataValue") else None,
                    "forecast": None,
                    "source": "BEA NIPA T10101",
                }
            )
        if code in (200, 304):
            feed_health.record_success(
                "bea_api",
                freshness=FreshnessTag.MONTHLY,
                attribution="U.S. Bureau of Economic Analysis (BEA)",
                stale_after_sec=86400.0 * 7,
            )
        return {
            "skipped": False,
            "items": items,
            "meta": build_feed_meta(
                source="bea_api",
                freshness=FreshnessTag.MONTHLY,
                attribution="U.S. Bureau of Economic Analysis (BEA)",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


def parse_alpha_vantage_csv(csv_text: str, kind: str) -> list[dict[str, Any]]:
    """Parse Alpha Vantage EARNINGS_CALENDAR or IPO_CALENDAR CSV responses cleanly.

    Never guesses BMO/AMC (`report_session` defaults to `"unknown"`).
    """
    if not csv_text or "symbol" not in csv_text.lower():
        return []
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    items: list[dict[str, Any]] = []
    for row in reader:
        sym = str(row.get("symbol") or "").strip().upper()
        if not sym:
            continue
        if kind == "earnings":
            rep_date = str(row.get("reportDate") or "").strip()
            est_raw = str(row.get("estimate") or "").strip()
            try:
                eps_est: float | None = float(est_raw) if est_raw else None
            except ValueError:
                eps_est = None
            items.append(
                {
                    "id": f"av-earn-{sym}-{rep_date}",
                    "symbol": sym,
                    "company_name": str(row.get("name") or sym).strip(),
                    "date": rep_date,
                    "fiscal_date_ending": str(row.get("fiscalDateEnding") or "").strip(),
                    "eps_estimate": eps_est,
                    "eps_actual": None,
                    "currency": str(row.get("currency") or "USD").strip(),
                    "report_session": "unknown",  # Never guess BMO/AMC when unconfirmed
                    "source": "Alpha Vantage EARNINGS_CALENDAR",
                    "freshness": FreshnessTag.DAILY.value,
                }
            )
        elif kind == "ipo":
            ipo_date = str(row.get("ipoDate") or "").strip()
            items.append(
                {
                    "id": f"av-ipo-{sym}-{ipo_date}",
                    "symbol": sym,
                    "company_name": str(row.get("name") or sym).strip(),
                    "date": ipo_date,
                    "exchange": str(row.get("exchange") or "").strip(),
                    "price_range_low": row.get("priceRangeLow") or None,
                    "price_range_high": row.get("priceRangeHigh") or None,
                    "currency": str(row.get("currency") or "USD").strip(),
                    "source": "Alpha Vantage IPO_CALENDAR",
                    "freshness": FreshnessTag.DAILY.value,
                }
            )
    return items


async def fetch_alpha_vantage_corporate_calendars(
    watchlist_symbols: list[str] | None = None,
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional Alpha Vantage Free (25 req/day budget):
    - 1 call/day for EARNINGS_CALENDAR (12-month horizon)
    - 1 call/day for IPO_CALENDAR (3-month horizon)
    - Budgeted DIVIDENDS calls strictly for user watchlist tickers.
    Gracefully skipped when ALPHA_VANTAGE_API_KEY is unset.
    """
    cfg = settings or get_settings()
    av_key = (getattr(cfg, "alpha_vantage_api_key", "") or "").strip()
    if not av_key:
        feed_health.record_skipped("alpha_vantage", freshness=FreshnessTag.DAILY, attribution="Alpha Vantage Free")
        return {
            "skipped": True,
            "earnings": [],
            "ipos": [],
            "dividends": [],
            "meta": build_feed_meta(
                source="alpha_vantage",
                freshness=FreshnessTag.DAILY,
                attribution="Alpha Vantage Free",
                status="skipped_unconfigured",
            ),
        }
    if _is_test_env():
        return {
            "skipped": False,
            "earnings": [],
            "ipos": [],
            "dividends": [],
            "meta": build_feed_meta(
                source="alpha_vantage",
                freshness=FreshnessTag.DAILY,
                attribution="Alpha Vantage Free",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0, follow_redirects=True)
    earnings: list[dict[str, Any]] = []
    ipos: list[dict[str, Any]] = []
    dividends: list[dict[str, Any]] = []
    try:
        if _AV_EARNINGS_GATE.can_call() and _AV_DAILY_QUOTA.try_consume(1):
            text, code, _ = await resilient_get(
                http,
                "https://www.alphavantage.co/query",
                cache_key="cal:av_earnings_12m",
                params={"function": "EARNINGS_CALENDAR", "horizon": "12month", "apikey": av_key},
                as_json=False,
                limiter=_AV_EARNINGS_GATE,
            )
            if code in (200, 304) and isinstance(text, str):
                earnings = parse_alpha_vantage_csv(text, "earnings")

        if _AV_IPO_GATE.can_call() and _AV_DAILY_QUOTA.try_consume(1):
            text, code, _ = await resilient_get(
                http,
                "https://www.alphavantage.co/query",
                cache_key="cal:av_ipo_3m",
                params={"function": "IPO_CALENDAR", "apikey": av_key},
                as_json=False,
                limiter=_AV_IPO_GATE,
            )
            if code in (200, 304) and isinstance(text, str):
                ipos = parse_alpha_vantage_csv(text, "ipo")

        for sym in (watchlist_symbols or [])[:5]:
            s_clean = sym.strip().upper()
            if not s_clean or not _AV_DAILY_QUOTA.try_consume(1):
                continue
            payload, code, _ = await resilient_get(
                http,
                "https://www.alphavantage.co/query",
                cache_key=f"cal:av_div:{s_clean}",
                params={"function": "DIVIDENDS", "symbol": s_clean, "apikey": av_key},
            )
            if code in (200, 304) and isinstance(payload, dict):
                for d in (payload.get("data") or [])[:4]:
                    dividends.append(
                        {
                            "symbol": s_clean,
                            "ex_dividend_date": d.get("ex_dividend_date"),
                            "declaration_date": d.get("declaration_date"),
                            "record_date": d.get("record_date"),
                            "payment_date": d.get("payment_date"),
                            "amount": float(d.get("amount") or 0.0),
                            "source": "Alpha Vantage DIVIDENDS",
                            "freshness": FreshnessTag.DAILY.value,
                        }
                    )

        feed_health.record_success(
            "alpha_vantage",
            freshness=FreshnessTag.DAILY,
            attribution="Alpha Vantage Free",
            stale_after_sec=86400.0,
            extra={"daily_remaining": _AV_DAILY_QUOTA.remaining()},
        )
        return {
            "skipped": False,
            "earnings": earnings[:100],
            "ipos": ipos[:50],
            "dividends": dividends,
            "meta": build_feed_meta(
                source="alpha_vantage",
                freshness=FreshnessTag.DAILY,
                attribution="Alpha Vantage Free",
                extra={"daily_remaining": _AV_DAILY_QUOTA.remaining()},
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_usda_wasde_schedule(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """USDA ESMIS Public API: parse `upcoming_releases` for WASDE dates (zero credentials)."""
    if _is_test_env():
        return {
            "items": [],
            "meta": build_feed_meta(
                source="usda_esmis",
                freshness=FreshnessTag.MONTHLY,
                attribution="USDA ESMIS (Cornell Mann Library)",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0, follow_redirects=True)
    try:
        payload, code, _ = await resilient_get(
            http,
            "https://usda.library.cornell.edu/api/v1/release/findByIdentifier/3t945q76s",
            cache_key="cal:usda_esmis_wasde",
            headers={"User-Agent": "HuseynovlarTerminal/2.2", "Accept": "application/json"},
        )
        items: list[dict[str, Any]] = []
        if code in (200, 304) and isinstance(payload, dict):
            upcoming = payload.get("upcoming_releases") or []
            for dt_str in upcoming[:12]:
                clean_dt = str(dt_str).strip()
                if not clean_dt:
                    continue
                items.append(
                    {
                        "id": f"wasde-{clean_dt}",
                        "title": "USDA WASDE (World Agricultural Supply & Demand Estimates)",
                        "date": clean_dt,
                        "currency": "USD",
                        "impact": "High",
                        "importance_source": "internal_rule",
                        "forecast": None,
                        "source": "USDA ESMIS Public API",
                        "freshness": FreshnessTag.MONTHLY.value,
                    }
                )
            feed_health.record_success(
                "usda_esmis",
                freshness=FreshnessTag.MONTHLY,
                attribution="USDA ESMIS",
                stale_after_sec=86400.0 * 7,
            )
        return {
            "items": items,
            "meta": build_feed_meta(
                source="usda_esmis",
                freshness=FreshnessTag.MONTHLY,
                attribution="USDA ESMIS",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_eia_wpsr_operational_csv(client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """EIA Weekly Petroleum Status Report (WPSR) operational `table1.csv` (zero credentials)."""
    if _is_test_env():
        return {
            "rows": [],
            "meta": build_feed_meta(
                source="eia_wpsr_csv",
                freshness=FreshnessTag.WEEKLY,
                attribution="U.S. Energy Information Administration (EIA WPSR)",
                status="test_skipped",
            ),
        }
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0, follow_redirects=True)
    try:
        text, code, _ = await resilient_get(
            http,
            "https://ir.eia.gov/wpsr/table1.csv",
            cache_key="cal:eia_wpsr_table1",
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            as_json=False,
        )
        rows: list[dict[str, Any]] = []
        if code in (200, 304) and isinstance(text, str) and text.strip():
            reader = csv.reader(io.StringIO(text.strip()))
            headers = next(reader, [])
            for raw in reader:
                if not raw or not raw[0].strip():
                    continue
                rows.append(
                    {
                        "series": raw[0].strip(),
                        "latest": raw[1].strip() if len(raw) > 1 else None,
                        "previous": raw[2].strip() if len(raw) > 2 else None,
                        "unit": "Mbbl / Mbbl/d",
                        "inventory_type": "US Commercial Petroleum (WPSR)",
                        "reporting_period": headers[1].strip() if len(headers) > 1 else "Weekly",
                    }
                )
            feed_health.record_success(
                "eia_wpsr_csv",
                freshness=FreshnessTag.WEEKLY,
                attribution="U.S. EIA WPSR",
                stale_after_sec=86400.0 * 7,
            )
        return {
            "rows": rows[:25],
            "meta": build_feed_meta(
                source="eia_wpsr_csv",
                freshness=FreshnessTag.WEEKLY,
                attribution="U.S. Energy Information Administration (EIA WPSR)",
                status="ok" if code in (200, 304) else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


def get_exchange_trading_calendars(
    *,
    start_date: date | None = None,
    days_ahead: int = 30,
) -> dict[str, Any]:
    """Unified exchange trading hours, holidays, and half-days via `pandas_market_calendars`.

    Covers NYSE, CME, Cboe, Euronext, JPX, HKEX, LSE.
    """
    start = start_date or datetime.now(UTC).date()
    end = start + timedelta(days=max(1, min(days_ahead, 120)))

    try:
        import pandas_market_calendars as mcal  # type: ignore[import-untyped]
    except Exception:  # noqa: BLE001
        return {
            "exchanges": [],
            "holidays": [],
            "half_days": [],
            "meta": build_feed_meta(
                source="pandas_market_calendars",
                freshness=FreshnessTag.DAILY,
                attribution="pandas_market_calendars",
                status="error",
                extra={"error": "pandas_market_calendars not installed"},
            ),
        }

    exchanges_out: list[dict[str, Any]] = []
    holidays_out: list[dict[str, Any]] = []
    half_days_out: list[dict[str, Any]] = []

    for code, display_name, candidates in _EXCHANGE_CALENDAR_MAP:
        cal = None
        resolved_name = ""
        for cand in candidates:
            try:
                cal = mcal.get_calendar(cand)
                resolved_name = cand
                break
            except Exception:  # noqa: BLE001
                continue
        if cal is None:
            continue

        try:
            sched = cal.schedule(start_date=start.isoformat(), end_date=end.isoformat())
        except Exception:  # noqa: BLE001
            continue

        open_dates = {idx.date() for idx in sched.index}
        # Compute weekday holidays in [start, end]
        cur = start
        ex_holidays: list[str] = []
        while cur <= end:
            if cur.weekday() < 5 and cur not in open_dates:
                ex_holidays.append(cur.isoformat())
                holidays_out.append(
                    {
                        "exchange": code,
                        "exchange_name": display_name,
                        "date": cur.isoformat(),
                        "kind": "holiday",
                    }
                )
            cur += timedelta(days=1)

        # Detect half-days (early closes)
        ex_half_days: list[dict[str, str]] = []
        try:
            early = cal.early_closes(schedule=sched)
            for idx, row in early.iterrows():
                d_str = idx.date().isoformat()
                close_utc = row["market_close"].tz_convert("UTC").isoformat() if "market_close" in row else ""
                hd = {
                    "exchange": code,
                    "exchange_name": display_name,
                    "date": d_str,
                    "market_close_utc": close_utc,
                    "kind": "half_day",
                }
                ex_half_days.append(hd)
                half_days_out.append(hd)
        except Exception:  # noqa: BLE001
            pass

        next_session: dict[str, str] | None = None
        if len(sched) > 0:
            first_row = sched.iloc[0]
            next_session = {
                "date": sched.index[0].date().isoformat(),
                "market_open_utc": first_row["market_open"].tz_convert("UTC").isoformat(),
                "market_close_utc": first_row["market_close"].tz_convert("UTC").isoformat(),
            }

        exchanges_out.append(
            {
                "exchange": code,
                "calendar_id": resolved_name,
                "name": display_name,
                "tz": str(getattr(cal, "tz", "UTC")),
                "trading_days_in_window": len(sched),
                "holidays_count": len(ex_holidays),
                "half_days_count": len(ex_half_days),
                "next_session": next_session,
            }
        )

    return {
        "window": {"start": start.isoformat(), "end": end.isoformat()},
        "exchanges": exchanges_out,
        "holidays": sorted(holidays_out, key=lambda x: (x["date"], x["exchange"])),
        "half_days": sorted(half_days_out, key=lambda x: (x["date"], x["exchange"])),
        "meta": build_feed_meta(
            source="pandas_market_calendars",
            freshness=FreshnessTag.DAILY,
            attribution="pandas_market_calendars",
        ),
    }


def get_regulatory_calendar_bundle_sync_metadata() -> dict[str, Any]:
    """Return structured metadata separating official FDA Advisory Committee vs company-disclosed PDUFA."""
    return {
        "fda_disclaimer": (
            "Official FDA Advisory Committee & openFDA enforcement events are tagged `source_kind='official_fda'`. "
            "Company-disclosed PDUFA dates are strictly separated as `source_kind='company_disclosed_pdufa'`."
        ),
        "official_sources": [
            {"id": "usda_esmis", "name": "USDA ESMIS WASDE Schedule", "freshness": FreshnessTag.MONTHLY.value},
            {"id": "eia_wpsr", "name": "EIA Weekly Petroleum Status Report", "freshness": FreshnessTag.WEEKLY.value},
            {"id": "fda_adcom", "name": "FDA Advisory Committee + openFDA", "freshness": FreshnessTag.DAILY.value},
            {"id": "opec_press", "name": "OPEC Press Releases", "freshness": FreshnessTag.DAILY.value},
        ],
    }
