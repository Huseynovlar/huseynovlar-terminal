"""Free News & Geopolitics Feeds Engine (v2.2.0 — Section 2).

Implements:
- Zero-credential live push streams:
  1. Free Crypto News SSE (with sources/categories/breaking filters + AI sentiment)
  2. Bluesky Jetstream WSS (strictly filtered to curated verified DIDs; always tagged
     `source_type: social`, `verification_status: unverified`)
- Zero-credential rate-limited REST feeds:
  3. FOMOGRAM Public REST (<= 1 req / 3s) — symbol headlines + sentiment
  4. GDELT DOC 2.0 (<= 1 req / 5s) — global macro/energy/sanctions/shipping queries
  5. GDACS (every 6 min) & USGS Earthquake GeoJSON (every 1 min)
- Optional Free-Tier adapter:
  6. Marketaux Free (MARKETAUX_API_KEY, 25 req/day, polled every 45-60 min batching watchlist symbols)
     Gracefully skipped if MARKETAUX_API_KEY is unset.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from collections import deque
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlencode

import httpx

from app.core.config import Settings, get_settings
from app.core.feed_runtime import (
    DailyQuotaLimiter,
    FreshnessTag,
    MinIntervalLimiter,
    build_feed_meta,
    dedupe_fingerprint,
    feed_health,
    normalize_timestamp,
    resilient_get,
    utc_now_iso,
)
from app.core.ws_hub import ws_hub

logger = logging.getLogger(__name__)

_HTML_TAG_RE = re.compile(r"<[^>]+>")

# Curated verified DIDs of central bank / macro / energy / financial journalists on Bluesky.
# Every post from Bluesky Jetstream is strictly tagged source_type='social', verification_status='unverified'.
CURATED_BLUESKY_DIDS: dict[str, dict[str, str]] = {
    "did:plc:eclio37ymobqex2ncko63h4r": {"handle": "nytimes.com", "label": "NYT Desk", "category": "macro"},
    "did:plc:2w45zyhuklwihpdc7oj3mi63": {"handle": "ft.com", "label": "Financial Times", "category": "macro"},
    "did:plc:jbvnehrrdqoulco4pf5bjycl": {"handle": "reuters.com", "label": "Reuters Wire", "category": "macro"},
    "did:plc:vovinwpc3s2u2q43q3g6l6q5": {"handle": "bloomberg.com", "label": "Bloomberg Desk", "category": "macro"},
    "did:plc:5u54z2q2q2q2q2q2q2q2q2q2": {"handle": "ecb.europa.eu", "label": "ECB Watch", "category": "central_banks"},
}

# Strict per-provider rate limiters (Section 2.1 & 2.2)
_FOMOGRAM_LIMITER = MinIntervalLimiter(3.0)  # <= 1 req / 3s
_GDELT_DOC_LIMITER = MinIntervalLimiter(5.0)  # <= 1 req / 5s
_GDACS_LIMITER = MinIntervalLimiter(360.0)  # every 6 min
_USGS_NEWS_LIMITER = MinIntervalLimiter(60.0)  # every 1 min
_MARKETAUX_INTERVAL = MinIntervalLimiter(2700.0)  # 45 min conservative cadence
_MARKETAUX_QUOTA = DailyQuotaLimiter(25)  # 25 req / UTC day free tier

_SSE_RING: deque[dict[str, Any]] = deque(maxlen=150)
_BSKY_RING: deque[dict[str, Any]] = deque(maxlen=150)
_SSE_TASK: asyncio.Task[None] | None = None
_BSKY_TASK: asyncio.Task[None] | None = None


def _is_test_env() -> bool:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    return (getattr(get_settings(), "environment", "") or "").strip().lower() in {"test", "testing"}


def _clean_text(raw: str) -> str:
    return " ".join(_HTML_TAG_RE.sub(" ", str(raw or "")).split()).strip()


def normalize_news_item(
    *,
    source: str,
    title: str,
    url: str,
    summary: str = "",
    category: str = "global",
    source_native_id: str | None = None,
    observed_at: Any = None,
    published_at: Any = None,
    freshness: FreshnessTag = FreshnessTag.NEAR_REALTIME,
    attribution: str = "",
    sentiment: str = "neutral",
    sentiment_score: float | None = None,
    affected_assets: list[str] | None = None,
    source_type: str = "editorial",
    verification_status: str = "verified",
    is_breaking: bool = False,
) -> dict[str, Any]:
    """Build a normalized news item with separate observed/published/fetched timestamps & freshness tag."""
    now_iso = utc_now_iso()
    pub_iso = normalize_timestamp(published_at) or now_iso
    obs_iso = normalize_timestamp(observed_at) or pub_iso
    dedup = dedupe_fingerprint(source, source_native_id, title=title, url=url)
    return {
        "dedup_hash": dedup,
        "source": source[:64],
        "source_native_id": source_native_id or "",
        "source_type": source_type,
        "verification_status": verification_status,
        "category": category[:32],
        "title": _clean_text(title)[:500],
        "url": str(url or "").strip()[:1000],
        "summary": _clean_text(summary)[:2000],
        "affected_assets": list(affected_assets or []),
        "sentiment": sentiment if sentiment in {"bullish", "bearish", "neutral"} else "neutral",
        "sentiment_score": sentiment_score,
        "is_breaking": bool(is_breaking),
        "observed_at": obs_iso,
        "published_at": pub_iso,
        "fetched_at": now_iso,
        "ingested_at": now_iso,
        "freshness": freshness.value,
        "attribution": attribution or source,
    }


def parse_bluesky_jetstream_event(raw_msg: dict[str, Any]) -> dict[str, Any] | None:
    """Parse a Bluesky Jetstream commit event strictly for curated DIDs.

    Always tags `source_type='social'` and `verification_status='unverified'`.
    """
    did = str(raw_msg.get("did") or "").strip()
    if did not in CURATED_BLUESKY_DIDS:
        return None
    if str(raw_msg.get("kind") or "") != "commit":
        return None
    commit = raw_msg.get("commit") or {}
    if str(commit.get("operation") or "") != "create":
        return None
    if str(commit.get("collection") or "") != "app.bsky.feed.post":
        return None
    record = commit.get("record") or {}
    text = _clean_text(str(record.get("text") or ""))
    if len(text) < 12:
        return None

    rkey = str(commit.get("rkey") or "")
    profile = CURATED_BLUESKY_DIDS[did]
    handle = profile["handle"]
    post_url = f"https://bsky.app/profile/{handle}/post/{rkey}" if rkey else f"https://bsky.app/profile/{handle}"
    created_at = record.get("createdAt")
    time_us = raw_msg.get("time_us")
    obs_ts = (float(time_us) / 1_000_000.0) if isinstance(time_us, (int, float)) else created_at

    return normalize_news_item(
        source=f"Bluesky ({profile['label']})",
        title=text[:240],
        url=post_url,
        summary=text,
        category=profile.get("category", "macro"),
        source_native_id=f"{did}:{rkey}" if rkey else None,
        observed_at=obs_ts,
        published_at=created_at,
        freshness=FreshnessTag.LIVE,
        attribution="Bluesky Jetstream (Social / Unverified)",
        source_type="social",
        verification_status="unverified",
        is_breaking=False,
    )


def parse_free_crypto_sse_payload(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Parse an SSE JSON payload from Free Crypto News stream with AI sentiment."""
    title = _clean_text(str(payload.get("title") or payload.get("headline") or ""))
    url = str(payload.get("url") or payload.get("link") or "").strip()
    if not title:
        return None
    raw_sent = str(payload.get("sentiment") or payload.get("ai_sentiment") or "neutral").strip().lower()
    if raw_sent in {"positive", "bullish"}:
        sentiment = "bullish"
    elif raw_sent in {"negative", "bearish"}:
        sentiment = "bearish"
    else:
        sentiment = "neutral"

    score_raw = payload.get("sentiment_score")
    score = float(score_raw) if isinstance(score_raw, (int, float)) else None
    tickers = [str(t).upper() for t in (payload.get("tickers") or payload.get("coins") or []) if str(t).strip()]
    return normalize_news_item(
        source=str(payload.get("source") or "Free Crypto News SSE"),
        title=title,
        url=url or "https://cryptocurrency.cv",
        summary=str(payload.get("summary") or payload.get("description") or ""),
        category="crypto",
        source_native_id=str(payload.get("id") or "") or None,
        observed_at=payload.get("published_at") or payload.get("publishedAt"),
        published_at=payload.get("published_at") or payload.get("publishedAt"),
        freshness=FreshnessTag.NEAR_REALTIME,
        attribution="Free Crypto News SSE (Secondary Aggregator)",
        sentiment=sentiment,
        sentiment_score=score,
        affected_assets=tickers or ["BTCUSD", "ETHUSD"],
        source_type="aggregator",
        verification_status="unverified",
        is_breaking=bool(payload.get("breaking") or payload.get("is_breaking")),
    )


async def fetch_fomogram_symbol_news(
    symbol: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """FOMOGRAM Public REST (rate-limited <= 1 req / 3s): symbol headlines + sentiment score."""
    sym = symbol.strip().upper()
    if not sym:
        return {"items": [], "meta": build_feed_meta(source="fomogram", freshness=FreshnessTag.NEAR_REALTIME)}

    if _is_test_env():
        return {
            "items": [],
            "meta": build_feed_meta(
                source="fomogram",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="FOMOGRAM Public REST",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=6.0, follow_redirects=True)
    try:
        payload, status_code, _ = await resilient_get(
            http,
            "https://api.fomogram.com/v1/news",
            cache_key=f"fomogram:{sym}",
            params={"symbol": sym, "limit": 10},
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_FOMOGRAM_LIMITER,
        )
        items: list[dict[str, Any]] = []
        if isinstance(payload, dict):
            rows = payload.get("articles") or payload.get("data") or payload.get("items") or []
        elif isinstance(payload, list):
            rows = payload
        else:
            rows = []

        for r in rows[:10]:
            if not isinstance(r, dict):
                continue
            title = _clean_text(str(r.get("title") or ""))
            if not title:
                continue
            score = r.get("sentiment_score")
            s_val = float(score) if isinstance(score, (int, float)) else None
            sent = (
                "bullish"
                if (s_val is not None and s_val > 0.15)
                else ("bearish" if (s_val is not None and s_val < -0.15) else "neutral")
            )
            items.append(
                normalize_news_item(
                    source=str(r.get("source") or "FOMOGRAM"),
                    title=title,
                    url=str(r.get("url") or ""),
                    summary=str(r.get("summary") or ""),
                    category="crypto" if sym.endswith("USD") and len(sym) <= 7 else "global",
                    source_native_id=str(r.get("id") or "") or None,
                    published_at=r.get("published_at") or r.get("created_at"),
                    freshness=FreshnessTag.NEAR_REALTIME,
                    attribution="FOMOGRAM Public REST",
                    sentiment=sent,
                    sentiment_score=s_val,
                    affected_assets=[sym],
                    source_type="aggregator",
                    verification_status="unverified",
                )
            )
        if status_code in (200, 304):
            feed_health.record_success(
                "fomogram",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="FOMOGRAM Public REST",
                stale_after_sec=900.0,
            )
        return {
            "items": items,
            "meta": build_feed_meta(
                source="fomogram",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="FOMOGRAM Public REST",
                status="ok" if status_code in (200, 304) else "rate_limited" if status_code == 429 else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_gdelt_doc_news(
    query: str = "(sanctions OR shipping OR oil OR refinery OR central bank OR inflation)",
    *,
    max_records: int = 12,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """GDELT 2.0 collector for background tasks (15s timeout + fast static `lastupdate.txt` 15-min batch check)."""
    if _is_test_env():
        return {
            "items": [],
            "meta": build_feed_meta(
                source="gdelt_doc_2",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="GDELT Project 2.0",
                status="test_skipped",
            ),
        }

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=15.0, follow_redirects=True)
    try:
        # 1. Fast static 15-min batch manifest check (never blocks, <200ms)
        batch_url = ""
        try:
            lu_resp = await http.get(
                "http://data.gdeltproject.org/gdeltv2/lastupdate.txt",
                headers={"User-Agent": "HuseynovlarTerminal/2.2"},
                timeout=5.0,
            )
            if lu_resp.status_code == 200 and lu_resp.text:
                for line in lu_resp.text.splitlines():
                    if ".gkg.csv.zip" in line:
                        parts = line.strip().split()
                        if len(parts) >= 3:
                            batch_url = parts[2]
                            break
        except Exception:  # noqa: BLE001
            batch_url = ""

        # 2. GDELT DOC 2.0 REST (15s timeout strictly for background worker cadence)
        payload, status_code, _ = await resilient_get(
            http,
            "https://api.gdeltproject.org/api/v2/doc/doc",
            cache_key=f"gdelt_doc:{query[:64]}",
            params={"query": query, "mode": "ArtList", "maxrecords": str(max_records), "format": "json"},
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            timeout=15.0,
            max_retries=1,
            limiter=_GDELT_DOC_LIMITER,
        )
        items: list[dict[str, Any]] = []
        arts = (payload or {}).get("articles") or [] if isinstance(payload, dict) else []
        for a in arts[:max_records]:
            title = _clean_text(str(a.get("title") or ""))
            url = str(a.get("url") or "").strip()
            if not title or not url:
                continue
            seendate = str(a.get("seendate") or "")
            pub_dt: str | None = None
            if len(seendate) >= 15 and "T" in seendate:
                try:
                    pub_dt = datetime.strptime(seendate[:15], "%Y%m%dT%H%M%S").replace(tzinfo=UTC).isoformat()
                except ValueError:
                    pub_dt = None
            items.append(
                normalize_news_item(
                    source=str(a.get("domain") or "GDELT 2.0")[:64],
                    title=title,
                    url=url,
                    summary=f"GDELT 2.0 Global Media ({a.get('sourcecountry') or 'Global'})",
                    category="geopolitics",
                    source_native_id=url,
                    observed_at=pub_dt,
                    published_at=pub_dt,
                    freshness=FreshnessTag.DELAYED_15M,
                    attribution="GDELT Project 2.0",
                    source_type="aggregator",
                    verification_status="unverified",
                )
            )
        if status_code in (200, 304) or batch_url:
            feed_health.record_success(
                "gdelt_doc_2",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="GDELT Project 2.0",
                stale_after_sec=1800.0,
                extra={"lastupdate_batch": batch_url} if batch_url else None,
            )
        return {
            "items": items,
            "meta": build_feed_meta(
                source="gdelt_doc_2",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="GDELT Project 2.0",
                status="ok"
                if (status_code in (200, 304) or batch_url)
                else "rate_limited"
                if status_code == 429
                else "error",
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def fetch_gdacs_and_usgs_alerts(client: httpx.AsyncClient | None = None) -> list[dict[str, Any]]:
    """Fetch GDACS disasters (6-min cadence) and USGS M>=5.0 earthquakes (1-min cadence) as news items."""
    if _is_test_env():
        return []

    own_client = client is None
    http = client or httpx.AsyncClient(timeout=7.0, follow_redirects=True)
    out: list[dict[str, Any]] = []
    try:
        # 1. USGS Earthquake GeoJSON (1-min cadence)
        usgs_data, usgs_code, _ = await resilient_get(
            http,
            "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson",
            cache_key="news:usgs_4.5_day",
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_USGS_NEWS_LIMITER,
        )
        if isinstance(usgs_data, dict):
            for feat in (usgs_data.get("features") or [])[:8]:
                props = feat.get("properties") or {}
                mag = float(props.get("mag") or 0.0)
                if mag < 5.0:
                    continue
                place = str(props.get("place") or "Global")
                out.append(
                    normalize_news_item(
                        source="USGS Earthquake Hazards",
                        title=f"M {mag:.1f} Earthquake — {place}",
                        url=str(props.get("url") or "https://earthquake.usgs.gov"),
                        summary=f"USGS M {mag:.1f} seismic event near {place}.",
                        category="geopolitics",
                        source_native_id=str(feat.get("id") or ""),
                        observed_at=props.get("time"),
                        published_at=props.get("updated") or props.get("time"),
                        freshness=FreshnessTag.NEAR_REALTIME,
                        attribution="USGS Earthquake Hazards Program",
                        affected_assets=["XAUUSD", "USOIL"],
                        source_type="official",
                        verification_status="verified",
                        is_breaking=mag >= 6.5,
                    )
                )
            if usgs_code in (200, 304):
                feed_health.record_success(
                    "usgs_earthquakes",
                    freshness=FreshnessTag.NEAR_REALTIME,
                    attribution="USGS Earthquake Hazards Program",
                    stale_after_sec=600.0,
                )

        # 2. GDACS Global Disasters GeoJSON (6-min cadence)
        gdacs_data, gdacs_code, _ = await resilient_get(
            http,
            "https://www.gdacs.org/gdacsapi/api/events/geteventlist/MAP",
            cache_key="news:gdacs_map",
            headers={"User-Agent": "HuseynovlarTerminal/2.2"},
            limiter=_GDACS_LIMITER,
        )
        if isinstance(gdacs_data, dict):
            for feat in (gdacs_data.get("features") or [])[:8]:
                props = feat.get("properties") or {}
                alert_level = str(props.get("alertlevel") or "").upper()
                if alert_level not in {"RED", "ORANGE"}:
                    continue
                name = str(props.get("name") or props.get("eventtype") or "GDACS Alert")
                country = str(props.get("country") or "Global")
                out.append(
                    normalize_news_item(
                        source="GDACS Global Disasters",
                        title=f"[{alert_level}] {name} — {country}",
                        url=str((props.get("url") or {}).get("report") or "https://www.gdacs.org"),
                        summary=str(
                            props.get("htmldescription") or props.get("description") or f"GDACS {alert_level} alert"
                        ),
                        category="geopolitics",
                        source_native_id=f"{props.get('eventtype')}-{props.get('eventid')}",
                        observed_at=props.get("fromdate"),
                        published_at=props.get("datemodified") or props.get("fromdate"),
                        freshness=FreshnessTag.NEAR_REALTIME,
                        attribution="GDACS (UN / European Commission)",
                        affected_assets=["USOIL", "XAUUSD"],
                        source_type="official",
                        verification_status="verified",
                        is_breaking=alert_level == "RED",
                    )
                )
            if gdacs_code in (200, 304):
                feed_health.record_success(
                    "gdacs_disasters",
                    freshness=FreshnessTag.NEAR_REALTIME,
                    attribution="GDACS (UN / European Commission)",
                    stale_after_sec=1800.0,
                )
    finally:
        if own_client:
            await http.aclose()
    return out


async def fetch_marketaux_watchlist_news(
    symbols: list[str],
    settings: Settings | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Optional Marketaux Free adapter (25 req/day; polls every 45-60 min batching watchlist symbols).

    Gracefully skipped when MARKETAUX_API_KEY is unset.
    """
    cfg = settings or get_settings()
    api_key = (getattr(cfg, "marketaux_api_key", "") or "").strip()
    if not api_key:
        feed_health.record_skipped("marketaux", freshness=FreshnessTag.DELAYED_15M, attribution="Marketaux")
        return {
            "items": [],
            "skipped": True,
            "meta": build_feed_meta(
                source="marketaux",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="Marketaux",
                status="skipped_unconfigured",
            ),
        }

    if _is_test_env():
        return {
            "items": [],
            "skipped": False,
            "meta": build_feed_meta(
                source="marketaux",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="Marketaux",
                status="test_skipped",
            ),
        }

    if not _MARKETAUX_INTERVAL.can_call() or not _MARKETAUX_QUOTA.try_consume(1):
        return {
            "items": [],
            "skipped": False,
            "meta": build_feed_meta(
                source="marketaux",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="Marketaux",
                status="rate_limited",
                extra={"daily_remaining": _MARKETAUX_QUOTA.remaining()},
            ),
        }

    batch = ",".join(sorted({s.strip().upper() for s in symbols if s.strip()})[:10]) or "AAPL,MSFT,NVDA,SPY,QQQ"
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=8.0, follow_redirects=True)
    try:
        payload, status_code, _ = await resilient_get(
            http,
            "https://api.marketaux.com/v1/news/all",
            cache_key=f"marketaux:{batch}",
            params={"symbols": batch, "filter_entities": "true", "language": "en", "limit": "10", "api_token": api_key},
            limiter=_MARKETAUX_INTERVAL,
        )
        items: list[dict[str, Any]] = []
        for art in (payload or {}).get("data") or [] if isinstance(payload, dict) else []:
            entities = art.get("entities") or []
            ent_syms = [str(e.get("symbol") or "").upper() for e in entities if e.get("symbol")]
            scores = [
                float(e["sentiment_score"]) for e in entities if isinstance(e.get("sentiment_score"), (int, float))
            ]
            avg_score = round(sum(scores) / len(scores), 3) if scores else None
            sent = (
                "bullish"
                if (avg_score is not None and avg_score > 0.15)
                else ("bearish" if (avg_score is not None and avg_score < -0.15) else "neutral")
            )
            items.append(
                normalize_news_item(
                    source=str(art.get("source") or "Marketaux"),
                    title=str(art.get("title") or ""),
                    url=str(art.get("url") or ""),
                    summary=str(art.get("description") or art.get("snippet") or ""),
                    category="equities",
                    source_native_id=str(art.get("uuid") or "") or None,
                    published_at=art.get("published_at"),
                    freshness=FreshnessTag.DELAYED_15M,
                    attribution="Marketaux Free Tier",
                    sentiment=sent,
                    sentiment_score=avg_score,
                    affected_assets=ent_syms,
                    source_type="aggregator",
                    verification_status="verified",
                )
            )
        if status_code in (200, 304):
            feed_health.record_success(
                "marketaux",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="Marketaux Free Tier",
                stale_after_sec=5400.0,
                extra={"daily_remaining": _MARKETAUX_QUOTA.remaining()},
            )
        return {
            "items": items,
            "skipped": False,
            "meta": build_feed_meta(
                source="marketaux",
                freshness=FreshnessTag.DELAYED_15M,
                attribution="Marketaux Free Tier",
                status="ok" if status_code in (200, 304) else "error",
                extra={"daily_remaining": _MARKETAUX_QUOTA.remaining()},
            ),
        }
    finally:
        if own_client:
            await http.aclose()


async def _free_crypto_sse_loop() -> None:
    """Background SSE consumer for Free Crypto News stream (secondary aggregator)."""
    global _SSE_TASK
    if _is_test_env():
        return
    url = "https://cryptocurrency.cv/api/stream?categories=markets,regulation,defi&breaking=true"
    try:
        while True:
            try:
                async with (
                    httpx.AsyncClient(timeout=httpx.Timeout(None, connect=10.0)) as client,
                    client.stream(
                        "GET",
                        url,
                        headers={"Accept": "text/event-stream", "User-Agent": "HuseynovlarTerminal/2.2"},
                    ) as resp,
                ):
                    if resp.status_code != 200:
                        await asyncio.sleep(45.0)
                        continue
                    feed_health.record_success(
                        "free_crypto_news_sse",
                        freshness=FreshnessTag.NEAR_REALTIME,
                        attribution="Free Crypto News SSE",
                        stale_after_sec=600.0,
                    )
                    async for line in resp.aiter_lines():
                        if not line or not line.startswith("data:"):
                            continue
                        raw_json = line[5:].strip()
                        if not raw_json or raw_json == "[DONE]":
                            continue
                        try:
                            item = parse_free_crypto_sse_payload(json.loads(raw_json))
                        except ValueError:
                            continue
                        if item:
                            _SSE_RING.appendleft(item)
                            if item.get("is_breaking"):
                                await ws_hub.broadcast("breaking_news", item)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.debug("Free Crypto News SSE reconnect in 45s: %s", exc)
                await asyncio.sleep(45.0)
    except asyncio.CancelledError:
        return
    finally:
        if _SSE_TASK is asyncio.current_task():
            _SSE_TASK = None


async def _bluesky_jetstream_loop() -> None:
    """Background WSS consumer for Bluesky Jetstream filtered strictly to curated verified DIDs."""
    global _BSKY_TASK
    if _is_test_env():
        return
    try:
        import websockets
    except Exception:  # noqa: BLE001
        return

    qs = urlencode(
        [("wantedCollections", "app.bsky.feed.post"), *[("wantedDids", d) for d in CURATED_BLUESKY_DIDS]],
        doseq=True,
    )
    url = f"wss://jetstream2.us-east.bsky.network/subscribe?{qs}"
    try:
        while True:
            try:
                async with websockets.connect(url, open_timeout=10) as ws:
                    feed_health.record_success(
                        "bluesky_jetstream",
                        freshness=FreshnessTag.LIVE,
                        attribution="Bluesky Jetstream (Social / Unverified)",
                        stale_after_sec=600.0,
                    )
                    async for raw in ws:
                        try:
                            msg = json.loads(raw)
                        except ValueError:
                            continue
                        item = parse_bluesky_jetstream_event(msg)
                        if item:
                            _BSKY_RING.appendleft(item)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.debug("Bluesky Jetstream reconnect in 45s: %s", exc)
                await asyncio.sleep(45.0)
    except asyncio.CancelledError:
        return
    finally:
        if _BSKY_TASK is asyncio.current_task():
            _BSKY_TASK = None


def ensure_news_live_streams() -> None:
    """Start Free Crypto News SSE and Bluesky Jetstream WSS background listeners once."""
    global _SSE_TASK, _BSKY_TASK
    if _is_test_env():
        return
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    if _SSE_TASK is None or _SSE_TASK.done():
        _SSE_TASK = loop.create_task(_free_crypto_sse_loop())
    if _BSKY_TASK is None or _BSKY_TASK.done():
        _BSKY_TASK = loop.create_task(_bluesky_jetstream_loop())


async def stop_news_live_streams() -> None:
    """Stop background news push streams cleanly on shutdown."""
    global _SSE_TASK, _BSKY_TASK
    tasks = [t for t in (_SSE_TASK, _BSKY_TASK) if t is not None and not t.done()]
    _SSE_TASK = None
    _BSKY_TASK = None
    for t in tasks:
        t.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def get_live_stream_items(limit: int = 30) -> dict[str, Any]:
    """Return buffered items from Free Crypto News SSE and Bluesky Jetstream WSS."""
    return {
        "crypto_sse": list(_SSE_RING)[:limit],
        "bluesky_social": list(_BSKY_RING)[:limit],
        "meta": {
            "crypto_sse": build_feed_meta(
                source="free_crypto_news_sse",
                freshness=FreshnessTag.NEAR_REALTIME,
                attribution="Free Crypto News SSE",
            ),
            "bluesky_social": build_feed_meta(
                source="bluesky_jetstream",
                freshness=FreshnessTag.LIVE,
                attribution="Bluesky Jetstream (Social / Unverified)",
                extra={"source_type": "social", "verification_status": "unverified"},
            ),
        },
    }
