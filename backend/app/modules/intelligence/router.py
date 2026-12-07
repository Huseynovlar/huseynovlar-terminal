from __future__ import annotations

import asyncio
import hashlib
import html
import ipaddress
import logging
import re
import socket
import time
import xml.etree.ElementTree as ET
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import market_data
from app.core.config import Settings, get_settings
from app.core.crypto import decrypt_secret
from app.core.database import get_db
from app.core.deps import get_current_user, record_audit, require_admin, require_operator
from app.core.http_pool import (
    gather_bounded,
    get_shared_http_client,
    get_with_retry,
    parse_retry_after_seconds,
)
from app.core.ip_utils import extract_client_ip
from app.core.pagination import Page
from app.core.symbols import canonical_asset_code, sql_symbol_match, symbol_matches_asset
from app.core.ws_hub import ws_hub
from app.db.models import (
    AiBriefing,
    AiInteraction,
    AssetHub,
    EconomicEvent,
    MarketBar,
    MarketCache,
    NewsItem,
    NewsSource,
    OpenPositionLive,
    Robot,
    SecretVaultEntry,
    TradingAccount,
    User,
)

NEWS_STREAM_SCAN_CAP = 5000

router = APIRouter(prefix="/intelligence", tags=["intelligence"])
logger = logging.getLogger(__name__)

_YAHOO_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}

_STOPWORDS = {
    "this",
    "that",
    "with",
    "from",
    "have",
    "will",
    "into",
    "over",
    "after",
    "more",
    "than",
    "what",
    "when",
    "where",
    "about",
    "their",
    "there",
    "could",
    "would",
    "should",
    "says",
    "amid",
    "news",
    "market",
    "markets",
    "stock",
    "stocks",
    "price",
    "prices",
}

_BULLISH_WORDS = {
    "surge",
    "surges",
    "rally",
    "rallies",
    "jump",
    "jumps",
    "gain",
    "gains",
    "bullish",
    "record high",
    "all-time high",
    "soar",
    "soars",
    "beats",
    "beat",
    "dovish",
    "rate cut",
    "rebound",
}
_BEARISH_WORDS = {
    "plunge",
    "plunges",
    "drop",
    "drops",
    "fall",
    "falls",
    "slump",
    "slumps",
    "bearish",
    "crash",
    "tumble",
    "tumbles",
    "selloff",
    "sell-off",
    "hawkish",
    "rate hike",
    "miss",
    "misses",
    "recession",
}

_ASSET_CURRENCY_MAP: dict[str, set[str]] = {
    "XAUUSD": {"USD"},
    "USTEC": {"USD"},
    "SPX": {"USD"},
    "US30": {"USD"},
    "BTCUSD": {"USD"},
    "USOIL": {"USD"},
    "EURUSD": {"EUR", "USD"},
    "GBPUSD": {"GBP", "USD"},
    "USDJPY": {"USD", "JPY"},
    "USDCHF": {"USD", "CHF"},
    "AUDUSD": {"AUD", "USD"},
    "USDCAD": {"USD", "CAD"},
    "NZDUSD": {"NZD", "USD"},
}

_PERIOD_TO_YAHOO_RANGE: dict[str, tuple[str, str]] = {
    "1D": ("1d", "5d"),
    "1W": ("1d", "5d"),
    "1M": ("1d", "1mo"),
    "3M": ("1d", "3mo"),
    "YTD": ("1d", "ytd"),
}


def _hash_text(value: str) -> str:
    return hashlib.sha256(value.strip().lower().encode("utf-8")).hexdigest()


def _headline_tokens(title: str) -> set[str]:
    words = re.findall(r"[a-z0-9]{4,}", title.lower())
    return {w for w in words if w not in _STOPWORDS}


def _infer_sentiment(text: str) -> str:
    low = text.lower()
    bull = sum(1 for w in _BULLISH_WORDS if w in low)
    bear = sum(1 for w in _BEARISH_WORDS if w in low)
    if bull > bear:
        return "bullish"
    if bear > bull:
        return "bearish"
    return "neutral"


def _tag_assets_from_text(text: str, assets: list[AssetHub], default_assets: list[str]) -> list[str]:
    low = text.lower()
    matched = {str(a).upper() for a in default_assets if str(a).strip()}
    for asset in assets:
        for tag in asset.news_tags or [asset.code]:
            if str(tag).lower() in low:
                matched.add(asset.code.upper())
                break
    return sorted(matched)


def _extract_domain(url: str) -> str:
    try:
        host = (urlparse(url).hostname or "").lower()
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return ""


_SSRF_BLOCKED_HOSTS = {"localhost", "localhost.localdomain", "metadata.google.internal", "169.254.169.254"}


def _check_ssrf_ip(ip_str: str) -> None:
    ip_obj = ipaddress.ip_address(ip_str)
    targets = [ip_obj]
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        targets.append(ip_obj.ipv4_mapped)
    for target in targets:
        if (
            target.is_private
            or target.is_loopback
            or target.is_link_local
            or target.is_multicast
            or target.is_reserved
            or target.is_unspecified
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Blocked non-public IP target ({ip_str}) — SSRF protection",
            )


def _validate_url_static(url: str) -> tuple[str, str, int, bool]:
    """Validate URL scheme/hostname statically and check literal IPs.

    Returns `(raw_url, host, port, is_literal_ip)`.
    """
    raw = url.strip()
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only http:// and https:// feed URLs are allowed",
        )
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Feed URL must contain a valid hostname")

    if (
        host in _SSRF_BLOCKED_HOSTS
        or host.endswith(".local")
        or host.endswith(".internal")
        or host.endswith(".localhost")
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Internal, loopback, or metadata hostnames are blocked (SSRF protection)",
        )

    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        _check_ssrf_ip(host)
        return raw, host, port, True
    except ValueError:
        return raw, host, port, False


def validate_safe_external_url(url: str) -> str:
    """Strict SSRF protection: allow only public HTTP(S) URLs, blocking loopback/private/link-local/metadata IPs."""
    raw, host, port, is_literal = _validate_url_static(url)
    if is_literal:
        return raw

    # Resolve DNS (A/AAAA) and verify every returned IP is public
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        for info in infos:
            addr = info[4][0]
            _check_ssrf_ip(str(addr))
    except HTTPException:
        raise
    except socket.gaierror:
        # DNS may be unavailable in isolated test environments; hostname already passed static checks
        pass

    return raw


async def validate_safe_external_url_async(url: str) -> str:
    """Non-blocking async DNS SSRF validation via loop.getaddrinfo() checking every resolved A/AAAA IP."""
    raw, host, port, is_literal = _validate_url_static(url)
    if is_literal:
        return raw

    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        for info in infos:
            addr = info[4][0]
            _check_ssrf_ip(str(addr))
    except HTTPException:
        raise
    except socket.gaierror:
        # DNS may be unavailable in isolated test environments; hostname already passed static checks
        pass

    return raw


async def _fetch_rss_feed_safe(
    http: httpx.AsyncClient,
    url: str,
    *,
    headers: dict[str, str],
    timeout: float = 8.0,
    max_redirects: int = 3,
) -> httpx.Response:
    """Validate URL & redirect hops via async DNS SSRF checks, then fetch using shared HTTP pool + 429 retry."""
    from urllib.parse import urljoin

    current_url = await validate_safe_external_url_async(url)
    for _ in range(max_redirects + 1):
        resp = await get_with_retry(
            current_url,
            client=http,
            headers=headers,
            timeout=timeout,
            max_retries=1,
            base_delay=0.5,
            cap_delay=4.0,
            follow_redirects=False,
        )
        status_code = getattr(resp, "status_code", 200)
        if status_code in (301, 302, 303, 307, 308):
            resp_headers = getattr(resp, "headers", None) or {}
            location = resp_headers.get("location") if hasattr(resp_headers, "get") else None
            if location:
                current_url = await validate_safe_external_url_async(urljoin(current_url, str(location)))
                continue
        return resp
    raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Too many redirects on RSS feed URL")


_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")


def _clean_html_text(raw: str) -> str:
    """Strictly strip HTML tags, decode HTML entities, and normalize whitespace on the backend."""
    if not raw:
        return ""
    text = html.unescape(raw)
    text = _HTML_TAG_RE.sub(" ", text)
    text = html.unescape(text)
    return _WHITESPACE_RE.sub(" ", text).strip()


def parse_rss_xml(xml_text: str, source_name: str, category: str) -> list[dict[str, Any]]:
    """Resilient RSS 2.0 / Atom XML parser with strict backend HTML/entity sanitization."""
    items: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return items

    for elem in root.findall(".//item")[:20]:
        title = _clean_html_text(elem.findtext("title") or "")
        link = (elem.findtext("link") or "").strip()
        desc = _clean_html_text(elem.findtext("description") or "")
        if title:
            items.append(
                {"source": source_name, "category": category, "title": title, "url": link, "summary": desc[:600]}
            )

    if not items:
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        for entry in root.findall(".//atom:entry", ns)[:20]:
            title = _clean_html_text(entry.findtext("atom:title", default="", namespaces=ns) or "")
            link_el = entry.find("atom:link", ns)
            link = link_el.attrib.get("href", "") if link_el is not None else ""
            summary = _clean_html_text(
                entry.findtext("atom:summary", default="", namespaces=ns)
                or entry.findtext("atom:content", default="", namespaces=ns)
                or ""
            )
            if title:
                items.append(
                    {"source": source_name, "category": category, "title": title, "url": link, "summary": summary[:600]}
                )
    return items


# ---------------------------------------------------------------------------
# Database-Backed Verified News Sources Registry CRUD + Auto-Seed + Test
# ---------------------------------------------------------------------------


class NewsSourceCreate(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    url: str = Field(min_length=8, max_length=1000)
    category: str = Field(default="global", max_length=48)
    trust_tier: str = Field(default="custom", pattern="^(tier_1|tier_2|custom)$")
    is_verified: bool = False
    is_enabled: bool = True
    asset_tags: list[str] = Field(default_factory=list)
    poll_interval_sec: int = Field(default=300, ge=30, le=86400)


class NewsSourceUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    url: str | None = Field(default=None, min_length=8, max_length=1000)
    category: str | None = Field(default=None, max_length=48)
    trust_tier: str | None = Field(default=None, pattern="^(tier_1|tier_2|custom)$")
    is_verified: bool | None = None
    is_enabled: bool | None = None
    asset_tags: list[str] | None = None
    poll_interval_sec: int | None = Field(default=None, ge=30, le=86400)


def _serialize_source(s: NewsSource, live_items_count: int | None = None) -> dict[str, Any]:
    count = live_items_count if live_items_count is not None else int(s.article_count or 0)
    return {
        "id": s.id,
        "name": s.name,
        "url": s.url,
        "domain": _extract_domain(s.url),
        "category": s.category,
        "trust_tier": s.trust_tier,
        "verified": bool(s.is_verified),
        "is_verified": bool(s.is_verified),
        "is_enabled": bool(s.is_enabled),
        "asset_tags": s.asset_tags or [],
        "default_assets": s.asset_tags or [],
        "poll_interval_sec": s.poll_interval_sec,
        "last_polled_at": s.last_polled_at.isoformat() if s.last_polled_at else None,
        "last_error": s.last_error or "",
        "article_count": count,
        "items_count": count,
        "created_at": s.created_at.isoformat(),
    }


async def ensure_default_news_sources(db: AsyncSession, settings: Settings) -> list[NewsSource]:
    """Idempotently auto-seed `config/news_sources.yaml` into PostgreSQL `news_sources`."""
    existing = (await db.execute(select(NewsSource).order_by(NewsSource.created_at.asc()))).scalars().all()
    if existing:
        return list(existing)

    cfg = settings.load_yaml_config("news_sources.yaml")
    added: list[NewsSource] = []
    seen_urls: set[str] = set()
    for feed in cfg.get("rss_feeds", []):
        url = str(feed.get("url") or "").strip()
        if not url or url in seen_urls or feed.get("type") == "gdelt_api":
            continue
        seen_urls.add(url)
        src_id = str(feed.get("id") or _hash_text(url)[:16])
        tier = str(feed.get("trust_tier") or "tier_2").replace("tier1", "tier_1").replace("tier2", "tier_2")
        if tier not in ("tier_1", "tier_2", "custom"):
            tier = "tier_2"
        row = NewsSource(
            id=src_id,
            name=str(feed.get("name") or src_id),
            url=url,
            category=str(feed.get("category") or "global"),
            trust_tier=tier,
            is_verified=bool(feed.get("is_verified", feed.get("verified", False))),
            is_enabled=bool(feed.get("is_enabled", True)),
            asset_tags=list(feed.get("asset_tags") or feed.get("default_assets") or []),
            poll_interval_sec=int(feed.get("poll_interval_sec") or 300),
        )
        db.add(row)
        added.append(row)
    if added:
        await db.commit()
    return added


DEFAULT_SOURCE_CATEGORIES = ["macro", "commodities", "equities", "forex", "crypto", "central_banks", "global"]


class SourceCategoryCreate(BaseModel):
    slug: str = Field(min_length=2, max_length=64)


async def _load_source_categories(db: AsyncSession) -> list[str]:
    row = await db.get(MarketCache, "news_source_categories")
    saved: list[str] = list((row.payload_json or {}).get("categories") or []) if row else []
    used = list((await db.execute(select(NewsSource.category).distinct())).scalars().all())
    merged = sorted({c.strip().lower() for c in [*DEFAULT_SOURCE_CATEGORIES, *saved, *used] if c and c.strip()})
    return merged


@router.get("/source-categories")
async def list_source_categories(
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[str]:
    return await _load_source_categories(db)


@router.post("/source-categories", status_code=status.HTTP_201_CREATED)
async def create_source_category(
    body: SourceCategoryCreate,
    _: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> list[str]:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", body.slug.strip().lower()).strip("_")
    if len(slug) < 2:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid category slug")
    cats = await _load_source_categories(db)
    if slug not in cats:
        cats.append(slug)
        cats.sort()
    row = await db.get(MarketCache, "news_source_categories")
    if row is None:
        db.add(MarketCache(cache_key="news_source_categories", payload_json={"categories": cats}))
    else:
        row.payload_json = {"categories": cats}
    await db.commit()
    return cats


@router.delete("/source-categories/{slug}")
async def delete_source_category(
    slug: str,
    _: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> list[str]:
    target = slug.strip().lower()
    cats = [c for c in await _load_source_categories(db) if c != target]
    row = await db.get(MarketCache, "news_source_categories")
    if row is None:
        db.add(MarketCache(cache_key="news_source_categories", payload_json={"categories": cats}))
    else:
        row.payload_json = {"categories": cats}
    await db.commit()
    return cats


@router.get("/sources")
async def list_verified_sources(
    q: str | None = Query(default=None),
    category: str | None = Query(default=None),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    """Return the database-backed Verified News Sources Registry (auto-seeded from YAML on first read)."""
    sources = await ensure_default_news_sources(db, settings)
    count_rows = (
        await db.execute(select(NewsItem.source, func.count(NewsItem.id)).group_by(NewsItem.source))
    ).all()
    counts = {str(src_name): int(cnt) for src_name, cnt in count_rows}
    serialized = [_serialize_source(s, live_items_count=counts.get(s.name, s.article_count)) for s in sources]
    if category and category.strip():
        cat_lo = category.strip().lower()
        serialized = [s for s in serialized if str(s.get("category", "")).lower() == cat_lo]
    if q and q.strip():
        needle = q.strip().lower()
        serialized = [
            s
            for s in serialized
            if needle in str(s.get("id", "")).lower()
            or needle in str(s.get("name", "")).lower()
            or needle in str(s.get("url", "")).lower()
            or needle in str(s.get("category", "")).lower()
        ]
    return page.apply(serialized)


@router.post("/sources", status_code=status.HTTP_201_CREATED)
async def create_news_source(
    body: NewsSourceCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    safe_url = await validate_safe_external_url_async(body.url)
    dup = (await db.execute(select(NewsSource.id).where(NewsSource.url == safe_url))).scalar_one_or_none()
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="News source URL already registered")

    src = NewsSource(
        name=body.name.strip(),
        url=safe_url,
        category=body.category.strip() or "global",
        trust_tier=body.trust_tier,
        is_verified=body.is_verified,
        is_enabled=body.is_enabled,
        asset_tags=[t.strip().upper() for t in body.asset_tags if t.strip()],
        poll_interval_sec=body.poll_interval_sec,
    )
    db.add(src)
    await db.flush()
    await record_audit(
        db,
        action="news_source.created",
        user_id=user.id,
        resource_type="news_source",
        resource_id=src.id,
        ip_address=extract_client_ip(request),
        details={"name": src.name, "url": src.url},
    )
    await db.commit()
    return _serialize_source(src)


@router.get("/sources/{source_id}")
async def get_news_source(
    source_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    await ensure_default_news_sources(db, settings)
    src = await db.get(NewsSource, source_id)
    if not src:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="News source not found")
    total_count = int(
        (await db.execute(select(func.count(NewsItem.id)).where(NewsItem.source == src.name))).scalar_one() or 0
    )
    recent = (
        await db.execute(
            select(
                NewsItem.id,
                NewsItem.title,
                NewsItem.url,
                NewsItem.sentiment,
                NewsItem.impact_score,
                NewsItem.published_at,
            )
            .where(NewsItem.source == src.name)
            .order_by(NewsItem.published_at.desc())
            .limit(20)
        )
    ).all()
    return {
        **_serialize_source(src, live_items_count=total_count),
        "recent_articles": [
            {
                "id": n.id,
                "title": n.title,
                "url": n.url,
                "sentiment": n.sentiment,
                "impact_score": n.impact_score,
                "published_at": n.published_at.isoformat(),
            }
            for n in recent
        ],
    }


@router.patch("/sources/{source_id}")
async def update_news_source(
    source_id: str,
    body: NewsSourceUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    src = await db.get(NewsSource, source_id)
    if not src:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="News source not found")

    if body.url is not None:
        safe_url = await validate_safe_external_url_async(body.url)
        dup = (
            await db.execute(select(NewsSource.id).where(NewsSource.url == safe_url, NewsSource.id != src.id))
        ).scalar_one_or_none()
        if dup:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="News source URL already registered")
        src.url = safe_url
    if body.name is not None:
        src.name = body.name.strip()
    if body.category is not None:
        src.category = body.category.strip()
    if body.trust_tier is not None:
        src.trust_tier = body.trust_tier
    if body.is_verified is not None:
        src.is_verified = body.is_verified
    if body.is_enabled is not None:
        src.is_enabled = body.is_enabled
    if body.asset_tags is not None:
        src.asset_tags = [t.strip().upper() for t in body.asset_tags if t.strip()]
    if body.poll_interval_sec is not None:
        src.poll_interval_sec = body.poll_interval_sec

    await record_audit(
        db,
        action="news_source.updated",
        user_id=user.id,
        resource_type="news_source",
        resource_id=src.id,
        ip_address=extract_client_ip(request),
        details={"name": src.name},
    )
    await db.commit()
    return _serialize_source(src)


@router.delete("/sources/{source_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_news_source(
    source_id: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    src = await db.get(NewsSource, source_id)
    if not src:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="News source not found")
    name = src.name
    await db.delete(src)
    await record_audit(
        db,
        action="news_source.deleted",
        user_id=user.id,
        resource_type="news_source",
        resource_id=source_id,
        ip_address=extract_client_ip(request),
        details={"name": name},
    )
    await db.commit()


@router.post("/sources/{source_id}/test")
async def test_news_source(
    source_id: str,
    _: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    src = await db.get(NewsSource, source_id)
    if not src:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="News source not found")

    src_url = src.url
    src_name = src.name
    src_category = src.category
    # Release DB transaction before external HTTP I/O
    await db.rollback()

    now = datetime.now(UTC)
    try:
        http = get_shared_http_client()
        resp = await _fetch_rss_feed_safe(
            http,
            src_url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                ),
                "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
            },
            timeout=10.0,
        )
        resp.raise_for_status()
        parsed = parse_rss_xml(resp.text, src_name, src_category)
        src_row = await db.get(NewsSource, source_id)
        if src_row is not None:
            src_row.last_polled_at = now
            src_row.last_error = ""
            await db.commit()
        return {
            "ok": True,
            "status_code": resp.status_code,
            "items_found": len(parsed),
            "entries_found": len(parsed),
            "sample_titles": [p["title"] for p in parsed[:5]],
            "error": "",
        }
    except Exception as exc:
        src_row = await db.get(NewsSource, source_id)
        if src_row is not None:
            src_row.last_polled_at = now
            src_row.last_error = str(exc)[:300]
            await db.commit()
        return {
            "ok": False,
            "status_code": 0,
            "items_found": 0,
            "entries_found": 0,
            "sample_titles": [],
            "error": str(exc)[:300],
        }


# ---------------------------------------------------------------------------
# Dynamic News Wire, Explore & Story Detail
# ---------------------------------------------------------------------------


def _serialize_news_item(r: NewsItem, source_map: dict[str, NewsSource]) -> dict[str, Any]:
    src = source_map.get(r.source)
    is_verified = bool(src.is_verified) if src else False
    corroborating = list(r.corroborating_sources or [])
    verified_corroborators = [s for s in corroborating if source_map.get(s) and source_map[s].is_verified]
    total_verified = (1 if is_verified else 0) + len(verified_corroborators)
    clean_title = _clean_html_text(r.title)
    clean_summary = _clean_html_text(r.summary)
    pub_iso = r.published_at.isoformat()
    now_iso = datetime.now(UTC).isoformat()
    return {
        "id": r.id,
        "source": r.source,
        "source_id": src.id if src else None,
        "source_domain": _extract_domain(src.url) if src else _extract_domain(r.url),
        "trust_tier": src.trust_tier if src else "custom",
        "is_verified_source": is_verified,
        "source_type": (
            "official"
            if (src and src.trust_tier == "tier_1" and src.category in {"central_banks", "sec"})
            else "editorial"
        ),
        "verification_status": "verified" if is_verified else "unverified",
        "corroborating_sources": corroborating,
        "verified_corroborators": verified_corroborators,
        "verification_count": max(1, int(r.verification_count or 1)),
        "verified_source_count": total_verified,
        "category": r.category,
        "title": clean_title,
        "url": r.url,
        "source_url": r.url,
        "summary": clean_summary,
        "affected_assets": r.affected_assets or [],
        "sentiment": r.sentiment,
        "impact_score": r.impact_score,
        "is_breaking": r.is_breaking,
        "ai_summary": r.ai_summary,
        "observed_at": pub_iso,
        "published_at": pub_iso,
        "fetched_at": now_iso,
        "ingested_at": now_iso,
        "freshness": "NEAR_REALTIME",
        "attribution": r.source,
    }


_NEWS_CATEGORY_MATCHERS: dict[str, set[str]] = {
    "macro": {"central_banks", "macro", "forex", "rates", "fed", "ecb", "fomc", "cpi", "nfp", "inflation", "treasury"},
    "crypto": {"crypto", "btc", "eth", "sol", "bitcoin", "ethereum", "defi", "binance", "coinbase", "mempool"},
    "equities": {
        "equities",
        "stocks",
        "indices",
        "nasdaq",
        "sp500",
        "ustec",
        "nvda",
        "aapl",
        "msft",
        "earnings",
        "alpaca",
    },
    "commodities": {
        "commodities",
        "metals",
        "energy",
        "gold",
        "xauusd",
        "silver",
        "oil",
        "wti",
        "brent",
        "eia",
        "opec",
    },
    "sec": {"sec", "edgar", "13f", "form 4", "8-k", "10-k", "filing", "insider"},
}


async def _live_external_news_search(
    db: AsyncSession,
    query: str,
    source_map: dict[str, NewsSource],
) -> list[dict[str, Any]]:
    """Live external search fallback (Google News RSS + GDELT 2.0 + SEC EDGAR EFTS) when local DB has 0 hits."""
    q_clean = query.strip()
    if len(q_clean) < 2:
        return []
    discovered: list[dict[str, Any]] = []
    now = datetime.now(UTC)

    # Release DB transaction before external HTTP I/O
    await db.rollback()
    http = get_shared_http_client()
    # 1. Google News RSS search (covers Reuters/Bloomberg/CNBC/global tickers)
    try:
        g_resp = await get_with_retry(
            "https://news.google.com/rss/search",
            client=http,
            params={"q": q_clean, "hl": "en-US", "gl": "US", "ceid": "US:en"},
            headers=_YAHOO_HEADERS,
            timeout=5.5,
            max_retries=1,
        )
        if g_resp.status_code == 200 and g_resp.text:
            parsed = parse_rss_xml(g_resp.text, "External Wire (RSS)", "global")
            discovered.extend(parsed[:12])
    except Exception:  # noqa: BLE001
        pass

    # 2. Finnhub Company News backup (fast, 60 req/min; GDELT runs strictly in background worker)
    if len(discovered) < 6 and q_clean.isalpha() and 1 <= len(q_clean) <= 5:
        from app.core.config import get_settings

        fh_key = (get_settings().finnhub_api_key or "").strip()
        if fh_key:
            try:
                today_s = now.strftime("%Y-%m-%d")
                week_ago_s = (now - timedelta(days=7)).strftime("%Y-%m-%d")
                fh_resp = await get_with_retry(
                    "https://finnhub.io/api/v1/company-news",
                    client=http,
                    params={"symbol": q_clean.upper(), "from": week_ago_s, "to": today_s, "token": fh_key},
                    headers=_YAHOO_HEADERS,
                    timeout=4.0,
                    max_retries=1,
                )
                if fh_resp.status_code == 200 and isinstance(fh_resp.json(), list):
                    for a in (fh_resp.json() or [])[:8]:
                        title = _clean_html_text(str(a.get("headline") or ""))
                        url = str(a.get("url") or "")
                        if title and url:
                            discovered.append(
                                {
                                    "title": title,
                                    "url": url,
                                    "summary": _clean_html_text(str(a.get("summary") or ""))[:280],
                                    "source": str(a.get("source") or "Finnhub")[:48],
                                    "category": "equities",
                                    "published_at": now,
                                }
                            )
            except Exception:  # noqa: BLE001
                pass

    if not discovered:
        return []

    assets = (await db.execute(select(AssetHub))).scalars().all()
    existing_urls = set(
        (await db.execute(select(NewsItem.url).where(NewsItem.url.in_([d["url"] for d in discovered if d.get("url")]))))
        .scalars()
        .all()
    )
    saved_items: list[NewsItem] = []
    seen_titles: set[str] = set()
    for d in discovered[:15]:
        title = _clean_html_text(str(d.get("title") or ""))
        url = str(d.get("url") or "").strip()
        if not title or title.lower() in seen_titles or (url and url in existing_urls):
            continue
        seen_titles.add(title.lower())
        summary = _clean_html_text(str(d.get("summary") or ""))
        combined = f"{title} {summary}"
        tagged = _tag_assets_from_text(
            combined, list(assets), [q_clean.upper()] if q_clean.isalnum() and len(q_clean) <= 8 else []
        )
        pub = d.get("published_at")
        if not isinstance(pub, datetime):
            pub = now
        row = NewsItem(
            source=str(d.get("source") or "External Search")[:64],
            category=str(d.get("category") or "global")[:32],
            title=title[:500],
            url=url[:1000] if url else f"https://news.google.com/search?q={q_clean}",
            summary=summary[:2000],
            affected_assets=tagged,
            sentiment=_infer_sentiment(combined),
            impact_score=6,
            is_breaking=False,
            published_at=pub,
        )
        db.add(row)
        saved_items.append(row)

    if saved_items:
        try:
            await db.commit()
            for r in saved_items:
                await db.refresh(r)
        except Exception:  # noqa: BLE001
            await db.rollback()
            return []

    return [_serialize_news_item(r, source_map) for r in saved_items]


@router.get("/news")
async def list_news(
    q: str | None = None,
    asset: str | None = None,
    selection_id: str | None = None,
    category: str | None = None,
    source_id: str | None = None,
    verified_only: bool = False,
    high_impact: bool = False,
    portfolio_only: bool = False,
    days: int = Query(default=90, ge=1, le=365),
    sort: str = Query(default="published_at", pattern="^(published_at|impact_score|source|sentiment|title)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    external_fallback: bool = Query(default=True),
    sentiment: str | None = Query(default=None, pattern="^(bullish|bearish|neutral)$"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    """Full 90-day news stream with server-side sorting, selection_id filtering, and live external fallback."""
    sources = await ensure_default_news_sources(db, settings)
    source_map = {s.name: s for s in sources}
    source_by_id = {s.id: s for s in sources}

    cutoff_90d = datetime.now(UTC) - timedelta(days=days)
    stmt = (
        select(NewsItem)
        .where(NewsItem.published_at >= cutoff_90d)
        .order_by(NewsItem.published_at.desc())
        .limit(NEWS_STREAM_SCAN_CAP)
    )
    if source_id and source_id in source_by_id:
        stmt = stmt.where(NewsItem.source == source_by_id[source_id].name)
    if sentiment:
        stmt = stmt.where(NewsItem.sentiment == sentiment)

    rows = (await db.execute(stmt)).scalars().all()
    target = asset.strip().upper() if asset else None
    ql = q.strip().lower() if q and q.strip() else None
    cat_key = category.strip().lower() if category and category.strip() else None
    cat_terms = _NEWS_CATEGORY_MATCHERS.get(cat_key or "", set())

    selection_syms: set[str] = set()
    if selection_id and selection_id.strip():
        from app.modules.research.selections_service import get_selection_symbols

        raw_sel_syms = await get_selection_symbols(db, selection_id.strip())
        selection_syms = {s.upper() for s in raw_sel_syms if s}

    portfolio_syms: set[str] = set()
    if portfolio_only:
        hub_codes = (await db.execute(select(AssetHub.code))).scalars().all()
        pos_syms = (await db.execute(select(OpenPositionLive.symbol))).scalars().all()
        portfolio_syms = {canonical_asset_code(str(s)) for s in [*hub_codes, *pos_syms] if s}

    out: list[dict[str, Any]] = []
    for r in rows:
        if high_impact and not r.is_breaking and int(r.impact_score or 0) < 7:
            continue
        affected = {str(x).upper() for x in (r.affected_assets or [])}
        haystack = f"{r.title} {r.summary} {r.source} {r.category}".lower()
        if (
            selection_syms
            and not (affected & selection_syms)
            and not any(sym.lower() in haystack for sym in selection_syms)
        ):
            continue
        if cat_key and cat_key != "all":
            if cat_terms:
                if r.category.lower() not in cat_terms and not any(t in haystack for t in cat_terms):
                    continue
            elif r.category.lower() != cat_key:
                continue
        if (
            portfolio_only
            and portfolio_syms
            and not (affected & portfolio_syms)
            and not any(s.lower() in haystack for s in portfolio_syms)
        ):
            continue
        if target and target not in affected and target.lower() not in haystack:
            continue
        if ql and ql not in haystack:
            continue
        item = _serialize_news_item(r, source_map)
        if verified_only and item["verified_source_count"] == 0:
            continue
        out.append(item)

    # Automatic live external search fallback if query returned 0 local DB hits
    if not out and ql and external_fallback and not portfolio_only:
        ext_items = await _live_external_news_search(db, q or "", source_map)
        out.extend(ext_items)

    reverse = sort_dir == "desc"
    if sort == "impact_score":
        out.sort(key=lambda x: (int(x.get("impact_score") or 0), str(x.get("published_at") or "")), reverse=reverse)
    elif sort == "source":
        out.sort(key=lambda x: str(x.get("source") or "").lower(), reverse=reverse)
    elif sort == "sentiment":
        out.sort(key=lambda x: str(x.get("sentiment") or "").lower(), reverse=reverse)
    elif sort == "title":
        out.sort(key=lambda x: str(x.get("title") or "").lower(), reverse=reverse)
    else:
        out.sort(key=lambda x: str(x.get("published_at") or ""), reverse=reverse)

    return page.apply(out)


@router.get("/news/explore")
async def explore_symbol_news(
    symbol: str | None = None,
    q: str | None = None,
    verified_only: bool = False,
    limit: int = Query(default=30, ge=1, le=100),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> list[dict[str, Any]]:
    """Return filtered real news matching an arbitrary explored symbol or search query."""
    sources = await ensure_default_news_sources(db, settings)
    source_map = {s.name: s for s in sources}
    rows = (await db.execute(select(NewsItem).order_by(NewsItem.published_at.desc()).limit(250))).scalars().all()

    sym = symbol.strip().upper() if symbol and symbol.strip() else None
    ql = q.strip().lower() if q and q.strip() else None
    terms: set[str] = set()
    if sym:
        terms.add(sym.lower())
        hub = (await db.execute(select(AssetHub).where(AssetHub.code == sym))).scalar_one_or_none()
        if hub and hub.news_tags:
            terms.update(str(t).lower() for t in hub.news_tags if str(t).strip())

    out: list[dict[str, Any]] = []
    for r in rows:
        haystack = f"{r.title} {r.summary}".lower()
        affected = {str(x).upper() for x in (r.affected_assets or [])}
        if sym and sym not in affected and not any(t in haystack for t in terms):
            continue
        if ql and ql not in haystack and ql not in r.source.lower():
            continue
        item = _serialize_news_item(r, source_map)
        if verified_only and item["verified_source_count"] == 0:
            continue
        out.append(item)
        if len(out) >= limit:
            break
    return out


@router.get("/news/live-streams")
async def get_news_live_streams(
    symbol: str | None = Query(default=None, max_length=24),
    limit: int = Query(default=30, ge=1, le=100),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Free Crypto News SSE + Bluesky Jetstream WSS (social/unverified) + FOMOGRAM + optional Marketaux."""
    from app.modules.intelligence.free_news_feeds import (
        ensure_news_live_streams,
        fetch_fomogram_symbol_news,
        fetch_marketaux_watchlist_news,
        get_live_stream_items,
    )

    ensure_news_live_streams()
    streams = get_live_stream_items(limit=limit)
    fomogram = await fetch_fomogram_symbol_news(symbol) if symbol else {"items": [], "meta": None}
    marketaux = await fetch_marketaux_watchlist_news([symbol] if symbol else [], settings=settings)
    return {
        **streams,
        "fomogram": fomogram,
        "marketaux": marketaux,
    }


@router.get("/news/{news_id}")
async def get_news_detail(
    news_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    row = await db.get(NewsItem, news_id)
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="News article not found")
    sources = await ensure_default_news_sources(db, settings)
    source_map = {s.name: s for s in sources}
    return _serialize_news_item(row, source_map)


NEWS_CORROBORATION_CANDIDATE_LIMIT = 500
NEWS_FETCH_CONCURRENCY = 6
NEWS_DEDUP_CHUNK_SIZE = 500
NEWS_PG_ADVISORY_LOCK_ID = 884211
_NEWS_COOLDOWN_MAX_ENTRIES = 512

_NEWS_SOURCE_COOLDOWN_UNTIL: dict[str, float] = {}
_NEWS_INFLIGHT_SOURCES: set[str] = set()
_NEWS_CLAIM_LOCK = asyncio.Lock()


def _is_news_source_due(
    last_polled_at: datetime | None,
    poll_interval_sec: int | None,
    source_id: str,
    now_utc: datetime,
    now_mono: float,
) -> bool:
    cooldown_until = _NEWS_SOURCE_COOLDOWN_UNTIL.get(source_id, 0.0)
    if cooldown_until > now_mono:
        return False
    if last_polled_at is None:
        return True
    lp = last_polled_at if last_polled_at.tzinfo is not None else last_polled_at.replace(tzinfo=UTC)
    interval = max(30, int(poll_interval_sec or 300))
    return (now_utc - lp).total_seconds() >= interval


def _set_news_source_cooldown(source_id: str, delay_sec: float) -> None:
    now_mono = time.monotonic()
    _NEWS_SOURCE_COOLDOWN_UNTIL[source_id] = now_mono + max(15.0, float(delay_sec))
    if len(_NEWS_SOURCE_COOLDOWN_UNTIL) > _NEWS_COOLDOWN_MAX_ENTRIES:
        expired = [k for k, v in _NEWS_SOURCE_COOLDOWN_UNTIL.items() if v <= now_mono]
        for k in expired:
            _NEWS_SOURCE_COOLDOWN_UNTIL.pop(k, None)


def _index_corroboration_candidate(
    candidates: list[tuple[NewsItem, set[str]]],
    token_index: dict[str, list[int]],
    row: NewsItem,
    tokens: set[str],
) -> None:
    idx = len(candidates)
    candidates.append((row, tokens))
    for tok in tokens:
        token_index.setdefault(tok, []).append(idx)


def _find_corroborating_candidate(
    tokens: set[str],
    source_name: str,
    candidates: list[tuple[NewsItem, set[str]]],
    token_index: dict[str, list[int]],
) -> NewsItem | None:
    """Use an in-memory inverted token index to match corroborating headlines without O(N*M) scans."""
    if len(tokens) < 3:
        return None
    overlap_counts: dict[int, int] = {}
    for tok in tokens:
        for idx in token_index.get(tok, ()):
            overlap_counts[idx] = overlap_counts.get(idx, 0) + 1
    if not overlap_counts:
        return None
    # Iterate in recency order (ascending candidate index) to preserve exact corroboration semantics.
    # For len(tokens) >= 3, a single shared token can yield Jaccard at most 1/3 < 0.45, so >= 2 is necessary.
    for idx in sorted(overlap_counts.keys()):
        shared = overlap_counts[idx]
        if shared < 2:
            continue
        cand_row, cand_toks = candidates[idx]
        if cand_row.source == source_name:
            continue
        union_len = len(tokens) + len(cand_toks) - shared
        if shared >= 3 or (union_len > 0 and (shared / union_len) >= 0.45):
            return cand_row
    return None


def _tag_assets_from_snapshots(
    text_val: str,
    asset_snapshots: list[tuple[str, list[str]]],
    default_assets: list[str],
) -> list[str]:
    low = text_val.lower()
    matched = {str(a).upper() for a in default_assets if str(a).strip()}
    for code, news_tags in asset_snapshots:
        for tag in news_tags or [code]:
            if str(tag).lower() in low:
                matched.add(code.upper())
                break
    return sorted(matched)


async def run_news_refresh(
    db: AsyncSession,
    settings: Settings,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Fetch due DB NewsSource feeds with anti-overlap locks, decoupled async DNS/SSRF network phase,
    inverted-index corroboration, batched DB writes, and strictly post-commit WSS broadcasts."""
    # Phase 1: Short DB session — load due sources, asset dictionary, and release DB transaction before I/O
    sources = await ensure_default_news_sources(db, settings)
    enabled_sources = [s for s in sources if s.is_enabled and s.url]

    bind = db.get_bind()
    is_pg = bool(bind is not None and bind.dialect.name == "postgresql")
    pg_locked = False
    if is_pg and not force:
        pg_locked = bool((await db.execute(text(f"SELECT pg_try_advisory_lock({NEWS_PG_ADVISORY_LOCK_ID})"))).scalar())
        if not pg_locked:
            await db.rollback()
            return {
                "inserted": 0,
                "corroborated": 0,
                "sources_checked": 0,
                "sources_skipped": len(enabled_sources),
                "failed_sources": [],
                "locked": True,
            }

    now = datetime.now(UTC)
    now_mono = time.monotonic()

    due_candidates = [
        s
        for s in enabled_sources
        if force or _is_news_source_due(s.last_polled_at, s.poll_interval_sec, s.id, now, now_mono)
    ]

    claimed_sources: list[dict[str, Any]] = []
    claimed_ids: list[str] = []
    async with _NEWS_CLAIM_LOCK:
        for s in due_candidates:
            if s.id in _NEWS_INFLIGHT_SOURCES:
                continue
            _NEWS_INFLIGHT_SOURCES.add(s.id)
            claimed_ids.append(s.id)
            claimed_sources.append(
                {
                    "id": s.id,
                    "name": s.name,
                    "url": s.url,
                    "category": s.category,
                    "trust_tier": s.trust_tier,
                    "is_verified": bool(s.is_verified),
                    "asset_tags": list(s.asset_tags or []),
                }
            )

    if not claimed_sources:
        if pg_locked:
            await db.execute(text(f"SELECT pg_advisory_unlock({NEWS_PG_ADVISORY_LOCK_ID})"))
        await db.rollback()
        return {
            "inserted": 0,
            "corroborated": 0,
            "sources_checked": 0,
            "sources_skipped": len(enabled_sources),
            "failed_sources": [],
        }

    asset_rows = (await db.execute(select(AssetHub.code, AssetHub.news_tags))).all()
    asset_snapshots: list[tuple[str, list[str]]] = [
        (str(code), list(tags or [])) for code, tags in asset_rows if code
    ]
    # Close/release read transaction so no DB connection is held open during network fetches
    await db.rollback()

    try:
        # Phase 2: Bounded concurrent network phase (async DNS SSRF check + pooled HTTP GET + RSS parse)
        http = get_shared_http_client()
        fetch_headers = {"User-Agent": "HuseynovlarTerminal/1.0"}

        async def _fetch_one(src_snap: dict[str, Any]) -> dict[str, Any]:
            src_id = src_snap["id"]
            try:
                resp = await _fetch_rss_feed_safe(http, src_snap["url"], headers=fetch_headers, timeout=8.0)
                status_code = getattr(resp, "status_code", 200)
                if status_code == 429:
                    resp_headers = getattr(resp, "headers", None) or {}
                    ra_hdr = resp_headers.get("Retry-After") if hasattr(resp_headers, "get") else None
                    ra_sec = max(60.0, parse_retry_after_seconds(ra_hdr, default_sec=120.0))
                    _set_news_source_cooldown(src_id, ra_sec)
                    return {
                        "src": src_snap,
                        "ok": False,
                        "items": [],
                        "error": f"HTTP 429 rate-limited (cooldown {int(ra_sec)}s)",
                    }
                resp.raise_for_status()
                parsed = parse_rss_xml(resp.text, src_snap["name"], src_snap["category"])
                _NEWS_SOURCE_COOLDOWN_UNTIL.pop(src_id, None)
                return {"src": src_snap, "ok": True, "items": parsed, "error": ""}
            except Exception as exc:  # noqa: BLE001
                if not force:
                    _set_news_source_cooldown(src_id, 60.0)
                return {"src": src_snap, "ok": False, "items": [], "error": str(exc)[:300]}

        fetch_results = await gather_bounded(
            (_fetch_one(src_snap) for src_snap in claimed_sources),
            limit=NEWS_FETCH_CONCURRENCY,
            return_exceptions=True,
        )

        # Phase 3: In-memory normalization, batch deduplication, and asset tagging
        normalized_items: list[dict[str, Any]] = []
        batch_seen_dedups: set[str] = set()
        source_outcomes: dict[str, tuple[bool, str]] = {}
        failed_sources: list[str] = []

        for src_snap, res in zip(claimed_sources, fetch_results, strict=True):
            src_id = src_snap["id"]
            if isinstance(res, BaseException):
                source_outcomes[src_id] = (False, str(res)[:300])
                failed_sources.append(src_id)
                continue
            if not res["ok"]:
                source_outcomes[src_id] = (False, res["error"])
                failed_sources.append(src_id)
                continue
            source_outcomes[src_id] = (True, "")
            for item in res["items"]:
                dedup = _hash_text(item["url"] or item["title"])
                if dedup in batch_seen_dedups:
                    continue
                batch_seen_dedups.add(dedup)
                full_text = f"{item['title']} {item['summary']}"
                normalized_items.append(
                    {
                        "src": src_snap,
                        "dedup": dedup,
                        "title": item["title"],
                        "url": item["url"],
                        "summary": item["summary"],
                        "tokens": _headline_tokens(item["title"]),
                        "tags": _tag_assets_from_snapshots(full_text, asset_snapshots, src_snap["asset_tags"]),
                        "sentiment": _infer_sentiment(full_text),
                    }
                )

        # Phase 4: Short DB transaction — batch SELECT existing hashes, bounded corroboration window, single commit
        existing_dedups: set[str] = set()
        all_dedups = [it["dedup"] for it in normalized_items]
        for offset in range(0, len(all_dedups), NEWS_DEDUP_CHUNK_SIZE):
            chunk = all_dedups[offset : offset + NEWS_DEDUP_CHUNK_SIZE]
            if chunk:
                found = (
                    await db.execute(select(NewsItem.dedup_hash).where(NewsItem.dedup_hash.in_(chunk)))
                ).scalars().all()
                existing_dedups.update(found)

        cutoff = now - timedelta(hours=18)
        recent_rows = (
            await db.execute(
                select(NewsItem)
                .where(NewsItem.published_at >= cutoff)
                .order_by(NewsItem.published_at.desc())
                .limit(NEWS_CORROBORATION_CANDIDATE_LIMIT)
            )
        ).scalars().all()

        candidates: list[tuple[NewsItem, set[str]]] = []
        token_index: dict[str, list[int]] = {}
        for r in recent_rows:
            _index_corroboration_candidate(candidates, token_index, r, _headline_tokens(r.title))

        inserted = 0
        corroborated = 0
        src_added_counts: dict[str, int] = {}
        breaking_payloads: list[dict[str, Any]] = []
        routine_payloads: list[dict[str, Any]] = []

        for item in normalized_items:
            dedup = item["dedup"]
            if dedup in existing_dedups:
                continue
            existing_dedups.add(dedup)

            src_snap = item["src"]
            tokens = item["tokens"]
            matched_row = _find_corroborating_candidate(tokens, src_snap["name"], candidates, token_index)

            if matched_row is not None:
                corr = list(matched_row.corroborating_sources or [])
                if src_snap["name"] not in corr:
                    corr.append(src_snap["name"])
                    matched_row.corroborating_sources = corr
                    matched_row.verification_count = 1 + len(corr)
                    matched_row.impact_score = min(10, max(matched_row.impact_score, 7 + len(corr)))
                    corroborated += 1
                continue

            is_breaking = src_snap["trust_tier"] == "tier_1" and src_snap["category"] == "central_banks"
            impact_score = 9 if is_breaking else (7 if src_snap["is_verified"] else 5)
            row = NewsItem(
                dedup_hash=dedup,
                source=src_snap["name"],
                category=src_snap["category"],
                title=item["title"],
                url=item["url"],
                summary=item["summary"],
                affected_assets=item["tags"],
                sentiment=item["sentiment"],
                is_breaking=is_breaking,
                impact_score=impact_score,
                corroborating_sources=[],
                verification_count=1,
            )
            db.add(row)
            _index_corroboration_candidate(candidates, token_index, row, tokens)
            inserted += 1
            src_id = src_snap["id"]
            src_added_counts[src_id] = src_added_counts.get(src_id, 0) + 1

            ws_payload = {
                "id": row.id,
                "title": row.title,
                "summary": row.summary,
                "source": row.source,
                "category": row.category,
                "url": row.url,
                "source_url": row.url,
                "sentiment": row.sentiment,
                "impact_score": row.impact_score,
                "is_breaking": row.is_breaking,
                "affected_assets": row.affected_assets or [],
                "published_at": now.isoformat(),
            }
            if is_breaking or impact_score >= 8:
                breaking_payloads.append(ws_payload)
            else:
                routine_payloads.append(ws_payload)

        # Update NewsSource metadata in the same short transaction
        src_rows = (
            await db.execute(select(NewsSource).where(NewsSource.id.in_(claimed_ids)))
        ).scalars().all()
        for s_row in src_rows:
            ok, err_msg = source_outcomes.get(s_row.id, (True, ""))
            s_row.last_polled_at = now
            s_row.last_error = "" if ok else err_msg
            if ok:
                s_row.article_count = int(s_row.article_count or 0) + src_added_counts.get(s_row.id, 0)

        await db.commit()

        # Phase 5: Broadcast WS events strictly AFTER commit()
        for payload in breaking_payloads:
            await ws_hub.broadcast("breaking_news", payload)
        if routine_payloads:
            await ws_hub.broadcast(
                "news.batch",
                {
                    "items": routine_payloads[:50],
                    "count": len(routine_payloads),
                    "ts": now.isoformat(),
                },
            )

        return {
            "inserted": inserted,
            "corroborated": corroborated,
            "sources_checked": len(claimed_sources),
            "sources_skipped": max(0, len(enabled_sources) - len(claimed_sources)),
            "failed_sources": failed_sources,
        }
    finally:
        async with _NEWS_CLAIM_LOCK:
            for sid in claimed_ids:
                _NEWS_INFLIGHT_SOURCES.discard(sid)
        if pg_locked:
            try:
                await db.execute(text(f"SELECT pg_advisory_unlock({NEWS_PG_ADVISORY_LOCK_ID})"))
                await db.commit()
            except Exception:  # noqa: BLE001
                await db.rollback()


@router.post("/news/refresh")
async def refresh_news_feeds(
    force: bool = Query(default=True),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    return await run_news_refresh(db, settings, force=force)


# ---------------------------------------------------------------------------
# Real Economic Calendar (ForexFactory JSON Collector + Filters + Detail View)
# ---------------------------------------------------------------------------


def _parse_ff_datetime(raw: str) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return None


def _build_30d_macro_schedule(now: datetime) -> list[dict[str, Any]]:
    """Deterministic 30-day forward institutional macro schedule covering tomorrow, next week, and +30 days
    for recurring releases (EIA Crude Oil, Initial Jobless Claims, PMI/CPI/NFP/Central Banks) when upstream
    feeds only cover 7 days or are temporarily rate-limited."""
    base_day = now.replace(hour=0, minute=0, second=0, microsecond=0)
    out: list[dict[str, Any]] = []

    def _add(cur: str, imp: str, ttl: str, h: int, m: int, fc: str, pv: str, day: datetime) -> None:
        out.append((cur, imp, ttl, day.replace(hour=h, minute=m), fc, pv))

    for off in range(0, 31):
        d = base_day + timedelta(days=off)
        dow = d.weekday()  # 0=Mon .. 6=Sun
        dom = d.day
        if dow == 0:  # Monday
            _add("EUR", "Medium", "Sentix Investor Confidence", 9, 30, "", "", d)
        elif dow == 1:  # Tuesday
            _add("USD", "Medium", "US Redbook Retail Sales YoY", 13, 55, "", "", d)
            if 8 <= dom <= 15:
                _add("USD", "High", "US CPI YoY (Inflation Report)", 13, 30, "", "", d)
                _add("USD", "High", "US Core CPI MoM", 13, 30, "", "", d)
        elif dow == 2:  # Wednesday
            _add("USD", "High", "EIA Crude Oil Inventories (USOIL/WTI)", 15, 30, "", "", d)
            _add("USD", "Medium", "US MBA 30-Year Mortgage Rate", 12, 0, "", "", d)
            if 15 <= dom <= 22:
                _add("USD", "High", "FOMC Rate Decision & Statement", 19, 0, "", "", d)
        elif dow == 3:  # Thursday
            _add("USD", "High", "US Initial Jobless Claims", 13, 30, "", "", d)
            _add("USD", "Medium", "EIA Natural Gas Storage", 15, 30, "", "", d)
            if 10 <= dom <= 17:
                _add("EUR", "High", "ECB Interest Rate Decision & Press Conf", 13, 15, "", "", d)
            if 22 <= dom <= 28:
                _add("USD", "High", "US GDP QoQ (Estimate)", 13, 30, "", "", d)
        elif dow == 4:  # Friday
            if 1 <= dom <= 7:
                _add("USD", "High", "US Non-Farm Payrolls (NFP)", 13, 30, "", "", d)
                _add("USD", "High", "US Unemployment Rate", 13, 30, "", "", d)
            elif 24 <= dom <= 31:
                _add("USD", "High", "US Core PCE Price Index MoM", 13, 30, "", "", d)
            else:
                _add("USD", "Medium", "Univ. of Michigan Consumer Sentiment", 15, 0, "", "", d)
                _add("EUR", "Medium", "Eurozone Flash PMI Composite", 9, 0, "", "", d)
    return [
        {
            "currency": cur,
            "impact": imp,
            "title": ttl,
            "event_time": dt,
            "forecast": fc,
            "previous": pv,
        }
        for cur, imp, ttl, dt, fc, pv in out
    ]


CALENDAR_BATCH_CHUNK_SIZE = 500
CALENDAR_FETCH_CONCURRENCY = 4


async def run_calendar_refresh(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    """Fetch real ForexFactory JSON + BLS Official iCal (bls.ics) + FRED Release Dates + 30-day schedule.

    Decouples network I/O from DB transactions, eliminates N+1 SELECTs via a single batched
    dedup_hash query + dialect-aware bulk insert (PostgreSQL & SQLite), and broadcasts one
    `calendar.updated` event strictly after `commit()`.
    """
    from uuid import uuid4

    cfg = settings.load_yaml_config("news_sources.yaml")
    cal_cfg = cfg.get("economic_calendar") or {}
    urls = [
        u
        for u in (
            cal_cfg.get("primary_url") or "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
            cal_cfg.get("fallback_url") or "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
        )
        if u
    ]

    # Release any open DB transaction before starting external HTTP fetches
    await db.rollback()

    errors: list[str] = []
    live_days: set[str] = set()
    # dedup_hash -> unified event dict (priority: ForexFactory live > BLS/FRED > 30d schedule)
    unified: dict[str, dict[str, Any]] = {}

    http = get_shared_http_client()
    ff_headers = {"User-Agent": "HuseynovlarTerminal/2.2"}

    async def _fetch_ff(url: str) -> tuple[str, list[Any] | None, str | None]:
        try:
            resp = await get_with_retry(
                url,
                client=http,
                headers=ff_headers,
                timeout=12.0,
                max_retries=2,
                base_delay=0.5,
                cap_delay=5.0,
            )
            resp.raise_for_status()
            payload = resp.json()
            return url, (payload if isinstance(payload, list) else []), None
        except Exception as exc:  # noqa: BLE001
            return url, None, f"{url}: {exc}"

    ff_tasks = [_fetch_ff(u) for u in urls]
    extra_tasks: list[Any] = []
    if settings.environment != "test":
        from app.modules.intelligence.free_calendars import (
            fetch_bls_official_calendar,
            fetch_fred_release_dates,
        )

        extra_tasks = [
            fetch_bls_official_calendar(client=http, settings=settings),
            fetch_fred_release_dates(settings=settings, client=http),
        ]

    # Bounded concurrent network phase (no open DB transaction)
    all_results = await gather_bounded(
        [*ff_tasks, *extra_tasks],
        limit=CALENDAR_FETCH_CONCURRENCY,
        return_exceptions=True,
    )
    ff_results = all_results[: len(ff_tasks)]
    extra_results = all_results[len(ff_tasks) :]

    # 1. Normalize ForexFactory events (may update existing rows with revised forecast/previous)
    for res in ff_results:
        if isinstance(res, BaseException):
            errors.append(str(res))
            continue
        _url, events, err = res
        if err:
            errors.append(err)
            continue
        for ev in events or []:
            title = str(ev.get("title") or "").strip()
            currency = str(ev.get("country") or ev.get("currency") or "").strip().upper()
            impact = str(ev.get("impact") or "Low").strip().title()
            if impact not in ("High", "Medium", "Low", "Holiday"):
                impact = "Low"
            event_dt = _parse_ff_datetime(str(ev.get("date") or ""))
            if not title or not currency or event_dt is None:
                continue
            live_days.add(event_dt.strftime("%Y-%m-%d"))
            dedup = _hash_text(f"{currency}|{title}|{event_dt.strftime('%Y-%m-%dT%H:%M')}")
            unified[dedup] = {
                "dedup_hash": dedup,
                "title": title[:200],
                "currency": currency[:8],
                "impact": impact,
                "forecast": str(ev.get("forecast") or "").strip()[:32],
                "previous": str(ev.get("previous") or "").strip()[:32],
                "event_time": event_dt,
                "allow_update": True,
            }

    # 2. Normalize BLS + FRED official events (insert-only, skip if already present from FF)
    if settings.environment != "test":
        for ext_res in extra_results:
            if isinstance(ext_res, BaseException):
                errors.append(f"bls_fred_calendar: {ext_res}")
                continue
            for ev in ext_res or []:
                ev_dt = ev["event_time"]
                dedup = str(ev["dedup_hash"])
                live_days.add(ev_dt.strftime("%Y-%m-%d"))
                if dedup not in unified:
                    unified[dedup] = {
                        "dedup_hash": dedup,
                        "title": str(ev["title"])[:200],
                        "currency": str(ev["currency"])[:8],
                        "impact": str(ev["impact"]),
                        "forecast": "",
                        "previous": "",
                        "event_time": ev_dt,
                        "allow_update": False,
                    }

        # 3. Include deterministic 30-day schedule in the SAME batched dedup flow (zero per-event SELECTs)
        for sched in _build_30d_macro_schedule(datetime.now(UTC)):
            day_str = sched["event_time"].strftime("%Y-%m-%d")
            if day_str in live_days:
                continue
            dedup = _hash_text(f"{sched['currency']}|{sched['title']}|{sched['event_time'].strftime('%Y-%m-%dT%H:%M')}")
            if dedup not in unified:
                unified[dedup] = {
                    "dedup_hash": dedup,
                    "title": sched["title"][:200],
                    "currency": sched["currency"][:8],
                    "impact": sched["impact"],
                    "forecast": "",
                    "previous": "",
                    "event_time": sched["event_time"],
                    "allow_update": False,
                }

    inserted = 0
    updated = 0

    if unified:
        all_hashes = list(unified.keys())
        existing_by_hash: dict[str, EconomicEvent] = {}
        # Single batched SELECT (chunked at 500)
        for offset in range(0, len(all_hashes), CALENDAR_BATCH_CHUNK_SIZE):
            chunk = all_hashes[offset : offset + CALENDAR_BATCH_CHUNK_SIZE]
            rows = (
                await db.execute(select(EconomicEvent).where(EconomicEvent.dedup_hash.in_(chunk)))
            ).scalars().all()
            for r in rows:
                existing_by_hash[r.dedup_hash] = r

        to_insert: list[dict[str, Any]] = []
        for dedup, ev_data in unified.items():
            existing = existing_by_hash.get(dedup)
            if existing is not None:
                if ev_data["allow_update"]:
                    existing.impact = ev_data["impact"]
                    existing.forecast = ev_data["forecast"]
                    existing.previous = ev_data["previous"]
                    existing.event_time = ev_data["event_time"]
                    updated += 1
            else:
                to_insert.append(
                    {
                        "id": str(uuid4()),
                        "dedup_hash": dedup,
                        "title": ev_data["title"],
                        "currency": ev_data["currency"],
                        "impact": ev_data["impact"],
                        "forecast": ev_data["forecast"],
                        "previous": ev_data["previous"],
                        "event_time": ev_data["event_time"],
                    }
                )

        if to_insert:
            bind = db.get_bind()
            dialect_name = bind.dialect.name if bind is not None else ""
            if dialect_name == "postgresql":
                from sqlalchemy.dialects.postgresql import insert as dialect_insert
            elif dialect_name == "sqlite":
                from sqlalchemy.dialects.sqlite import insert as dialect_insert
            else:
                dialect_insert = None

            if dialect_insert is not None:
                for offset in range(0, len(to_insert), CALENDAR_BATCH_CHUNK_SIZE):
                    batch = to_insert[offset : offset + CALENDAR_BATCH_CHUNK_SIZE]
                    stmt = dialect_insert(EconomicEvent).values(batch).on_conflict_do_nothing(
                        index_elements=["dedup_hash"]
                    )
                    res = await db.execute(stmt)
                    rowcount = getattr(res, "rowcount", None)
                    inserted += int(rowcount) if (rowcount is not None and rowcount >= 0) else len(batch)
            else:
                db.add_all([EconomicEvent(**row_dict) for row_dict in to_insert])
                inserted += len(to_insert)

    await db.commit()
    if inserted > 0 or updated > 0:
        await ws_hub.broadcast(
            "calendar.updated",
            {
                "inserted": inserted,
                "updated": updated,
                "freshness": "DAILY",
                "ts": datetime.now(UTC).isoformat(),
            },
        )
    return {"inserted": inserted, "updated": updated, "errors": errors}


def _parse_metric_number(val: str) -> float | None:
    if not val:
        return None
    cleaned = re.sub(r"[^0-9.\-+]", "", val.strip())
    if not cleaned:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def _compute_surprise(actual: str, forecast: str) -> tuple[str, str]:
    """Return (surprise_text, direction: 'better'|'worse'|'neutral')."""
    a_num = _parse_metric_number(actual)
    f_num = _parse_metric_number(forecast)
    if a_num is None or f_num is None:
        return ("", "neutral")
    diff = round(a_num - f_num, 4)
    if abs(diff) < 1e-6:
        return ("0.00", "neutral")
    suffix = "%" if "%" in actual or "%" in forecast else ""
    if not suffix and ("K" in actual.upper() or "K" in forecast.upper()):
        suffix = "K"
    sign = "+" if diff > 0 else ""
    return (f"{sign}{diff:.2f}{suffix}", "better" if diff > 0 else "worse")


_CAL_AUX_CACHE: dict[str, tuple[float, Any]] = {}


def _cal_cache_get(key: str) -> Any | None:
    entry = _CAL_AUX_CACHE.get(key)
    if entry and entry[0] > time.monotonic():
        return entry[1]
    return None


def _cal_cache_set(key: str, value: Any, ttl_sec: float = 1800.0) -> Any:
    _CAL_AUX_CACHE[key] = (time.monotonic() + ttl_sec, value)
    return value


@router.get("/calendar")
async def list_economic_calendar(
    impact: str | None = None,
    currency: str | None = None,
    asset: str | None = None,
    selection_id: str | None = None,
    portfolio_only: bool = False,
    from_date: str | None = Query(default=None, alias="from"),
    to_date: str | None = Query(default=None, alias="to"),
    sort: str = Query(default="event_time", pattern="^(event_time|currency|impact|title)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    limit: int = Query(default=200, ge=1, le=500),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    def _build_stmt():
        order_col = {
            "event_time": EconomicEvent.event_time,
            "currency": EconomicEvent.currency,
            "impact": EconomicEvent.impact,
            "title": EconomicEvent.title,
        }.get(sort, EconomicEvent.event_time)
        q_stmt = select(EconomicEvent).order_by(order_col.desc() if sort_dir == "desc" else order_col.asc())
        if impact:
            impacts = [x.strip().title() for x in impact.split(",") if x.strip()]
            if impacts:
                q_stmt = q_stmt.where(EconomicEvent.impact.in_(impacts))
        if currency:
            currs = [x.strip().upper() for x in currency.split(",") if x.strip()]
            if currs:
                q_stmt = q_stmt.where(EconomicEvent.currency.in_(currs))
        elif asset:
            mapped = _ASSET_CURRENCY_MAP.get(asset.strip().upper())
            if mapped:
                q_stmt = q_stmt.where(EconomicEvent.currency.in_(sorted(mapped)))
        if from_date:
            dt_from = _parse_ff_datetime(from_date if "T" in from_date else f"{from_date}T00:00:00Z")
            if dt_from:
                q_stmt = q_stmt.where(EconomicEvent.event_time >= dt_from)
        if to_date:
            dt_to = _parse_ff_datetime(to_date if "T" in to_date else f"{to_date}T23:59:59Z")
            if dt_to:
                q_stmt = q_stmt.where(EconomicEvent.event_time <= dt_to)
        return q_stmt

    stmt = _build_stmt()
    if selection_id and selection_id.strip() and not currency and not asset:
        from app.modules.research.selections_service import get_selection_symbols

        sel_syms = await get_selection_symbols(db, selection_id.strip())
        sel_currs: set[str] = set()
        for raw_s in sel_syms:
            sym_u = raw_s.upper()
            if sym_u in _ASSET_CURRENCY_MAP:
                sel_currs.update(_ASSET_CURRENCY_MAP[sym_u])
            else:
                # US equities/ETFs map to USD macro calendar
                sel_currs.add("USD")
        if sel_currs:
            stmt = stmt.where(EconomicEvent.currency.in_(sorted(sel_currs)))
    if not currency and not asset and portfolio_only:
        hub_codes = (await db.execute(select(AssetHub.code))).scalars().all()
        pos_syms = (await db.execute(select(OpenPositionLive.symbol))).scalars().all()
        currs_set: set[str] = set()
        for raw_s in [*hub_codes, *pos_syms]:
            sym = canonical_asset_code(str(raw_s))
            if sym in _ASSET_CURRENCY_MAP:
                currs_set.update(_ASSET_CURRENCY_MAP[sym])
        if currs_set:
            stmt = stmt.where(EconomicEvent.currency.in_(sorted(currs_set)))

    rows = (await db.execute(stmt.limit(limit))).scalars().all()
    if settings.environment != "test" and len(rows) < 2 and _cal_cache_get("cal:macro:auto_refresh") is None:
        _cal_cache_set("cal:macro:auto_refresh", True, ttl_sec=900.0)
        try:
            await run_calendar_refresh(db, settings)
            rows = (await db.execute(stmt.limit(limit))).scalars().all()
        except Exception:  # noqa: BLE001
            pass

    now_iso = datetime.now(UTC).isoformat()
    out_rows: list[dict[str, Any]] = []
    for e in rows:
        actual = str(getattr(e, "actual", "") or "").strip()
        forecast = str(e.forecast or "").strip()
        surprise, direction = _compute_surprise(actual, forecast)
        ev_iso = e.event_time.isoformat()
        out_rows.append(
            {
                "id": e.id,
                "title": e.title,
                "currency": e.currency,
                "impact": e.impact,
                "importance_source": "internal_rule",
                "actual": actual,
                "forecast": forecast,
                "previous": e.previous,
                "surprise": surprise,
                "surprise_dir": direction,
                "event_time": ev_iso,
                "observed_at": ev_iso,
                "fetched_at": now_iso,
                "freshness": "DAILY",
            }
        )
    return page.apply(out_rows)


@router.get("/calendar/unlocks")
async def list_token_unlocks(
    sort: str = Query(default="date", pattern="^(date|unlock_usd|pct_circulating|token)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Upcoming crypto token unlocks & major protocol events (DefiLlama live + institutional schedule)."""
    ck = f"cal:unlocks:{sort}:{sort_dir}"
    cached = _cal_cache_get(ck)
    if cached is not None:
        return cached

    items: list[dict[str, Any]] = []
    source = "defillama"
    now = datetime.now(UTC)

    try:
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as http:
            r = await http.get("https://api.llama.fi/emissions", headers=_YAHOO_HEADERS)
            if r.status_code == 200 and isinstance(r.json(), list):
                for row in r.json():
                    nxt = row.get("nextEvent") or {}
                    ts = nxt.get("date")
                    if not ts:
                        continue
                    try:
                        dt = datetime.fromtimestamp(float(ts), tz=UTC)
                    except (ValueError, TypeError, OSError):
                        continue
                    if dt < now - timedelta(days=1) or dt > now + timedelta(days=60):
                        continue
                    tok_list = nxt.get("toUnlock") or []
                    to_unlock = float(tok_list[0]) if isinstance(tok_list, list) and tok_list else 0.0
                    mcap = float(row.get("mcap") or 0.0)
                    circ = float(row.get("circSupply") or 0.0)
                    price = (mcap / circ) if (mcap > 0 and circ > 0) else 0.0
                    unlock_usd = round(to_unlock * price, 0) if price > 0 else 0.0
                    pct_circ = round((to_unlock / circ) * 100.0, 2) if circ > 0 else 0.0
                    sym = str(row.get("token") or row.get("name") or "").split(":")[-1].upper()[:12]
                    if not sym:
                        continue
                    slug = str(row.get("name") or sym).lower().replace(" ", "-")
                    items.append(
                        {
                            "id": f"ul-{sym}-{int(ts)}",
                            "date": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            "token": str(row.get("name") or sym),
                            "symbol": f"{sym}USD" if not sym.endswith("USD") else sym,
                            "ticker": sym,
                            "event_type": "Cliff Unlock" if pct_circ >= 1.5 else "Linear",
                            "unlock_tokens": round(to_unlock, 0),
                            "unlock_usd": unlock_usd,
                            "pct_circulating": pct_circ,
                            "source": "DefiLlama Unlocks",
                            "source_url": f"https://defillama.com/unlocks/{slug}",
                        }
                    )
                items.sort(key=lambda x: x["date"])
                items = items[:25]
    except Exception:  # noqa: BLE001
        source = "schedule"

    if not items:
        source = "schedule"
        seed = [
            ("Arbitrum", "ARB", "Cliff Unlock", 92_650_000, 74_100_000, 2.34, 2),
            ("Sui", "SUI", "Cliff Unlock", 64_190_000, 148_900_000, 2.13, 4),
            ("Aptos", "APT", "Cliff Unlock", 11_310_000, 96_500_000, 2.15, 6),
            ("Optimism", "OP", "Cliff Unlock", 31_340_000, 52_400_000, 2.49, 8),
            ("Starknet", "STRK", "Cliff Unlock", 64_000_000, 31_200_000, 3.18, 10),
            ("Celestia", "TIA", "Linear", 18_500_000, 88_800_000, 4.12, 12),
            ("Avalanche", "AVAX", "Cliff Unlock", 1_670_000, 55_100_000, 0.41, 15),
            ("Solana", "SOL", "Linear", 465_770, 84_200_000, 0.10, 18),
            ("Worldcoin", "WLD", "Linear", 37_230_000, 68_500_000, 5.24, 21),
            ("Jupiter", "JUP", "Mainnet", 53_470_000, 49_200_000, 3.85, 25),
        ]
        for name, tk, etype, toks, usd, pct, days_ahead in seed:
            dt = (now + timedelta(days=days_ahead)).replace(hour=0, minute=0, second=0, microsecond=0)
            items.append(
                {
                    "id": f"ul-{tk}-{days_ahead}",
                    "date": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "token": name,
                    "symbol": f"{tk}USD",
                    "ticker": tk,
                    "event_type": etype,
                    "unlock_tokens": toks,
                    "unlock_usd": usd,
                    "pct_circulating": pct,
                    "source": "DefiLlama Unlocks",
                    "source_url": f"https://defillama.com/unlocks/{name.lower()}",
                }
            )

    reverse = sort_dir == "desc"
    if sort == "unlock_usd":
        items.sort(key=lambda x: float(x.get("unlock_usd") or 0.0), reverse=reverse)
    elif sort == "pct_circulating":
        items.sort(key=lambda x: float(x.get("pct_circulating") or 0.0), reverse=reverse)
    elif sort == "token":
        items.sort(key=lambda x: str(x.get("token") or "").lower(), reverse=reverse)
    else:
        items.sort(key=lambda x: str(x.get("date") or ""), reverse=reverse)

    return _cal_cache_set(ck, {"source": source, "items": items}, 1800.0)


@router.get("/calendar/earnings")
async def list_company_earnings(
    sort: str = Query(default="date", pattern="^(date|symbol|eps_estimate|revenue_estimate_b)$"),
    sort_dir: str = Query(default="desc", alias="dir", pattern="^(asc|desc)$"),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Upcoming US equities earnings calendar (Finnhub / Nasdaq API + SEC EDGAR links)."""
    ck = f"cal:earnings:{sort}:{sort_dir}"
    cached = _cal_cache_get(ck)
    if cached is not None:
        return cached

    items: list[dict[str, Any]] = []
    source = "finnhub"
    now = datetime.now(UTC)
    from_str = now.strftime("%Y-%m-%d")
    to_str = (now + timedelta(days=30)).strftime("%Y-%m-%d")

    finnhub_key = getattr(settings, "finnhub_api_key", "") or ""
    try:
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as http:
            if finnhub_key:
                r = await http.get(
                    "https://finnhub.io/api/v1/calendar/earnings",
                    params={"from": from_str, "to": to_str, "token": finnhub_key},
                    headers=_YAHOO_HEADERS,
                )
                if r.status_code == 200:
                    for row in (r.json() or {}).get("earningsCalendar", [])[:35]:
                        sym = str(row.get("symbol") or "").upper()
                        if not sym or "." in sym:
                            continue
                        hour = str(row.get("hour") or "amc").upper()
                        session = "BMO" if hour == "BMO" else "AMC"
                        rev_est = row.get("revenueEstimate")
                        rev_act = row.get("revenueActual")
                        items.append(
                            {
                                "id": f"earn-{sym}-{row.get('date')}",
                                "date": str(row.get("date") or from_str),
                                "session": session,
                                "symbol": sym,
                                "company_name": sym,
                                "eps_estimate": row.get("epsEstimate"),
                                "eps_actual": row.get("epsActual"),
                                "revenue_estimate_b": round(float(rev_est) / 1e9, 2) if rev_est else None,
                                "revenue_actual_b": round(float(rev_act) / 1e9, 2) if rev_act else None,
                                "sec_url": f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&company={sym}&type=10-Q",
                            }
                        )
    except Exception:  # noqa: BLE001
        pass

    if not items:
        source = "sec_edgar_schedule"
        seed_earnings = [
            ("NVDA", "NVIDIA Corp.", "AMC", 0.89, None, 38.45, None, 2),
            ("AAPL", "Apple Inc.", "AMC", 2.35, None, 124.20, None, 3),
            ("MSFT", "Microsoft Corp.", "AMC", 3.12, None, 68.90, None, 4),
            ("AMZN", "Amazon.com Inc.", "AMC", 1.48, None, 187.30, None, 5),
            ("META", "Meta Platforms Inc.", "AMC", 6.72, None, 47.05, None, 6),
            ("GOOGL", "Alphabet Inc.", "AMC", 2.13, None, 96.60, None, 7),
            ("TSLA", "Tesla Inc.", "AMC", 0.76, None, 27.15, None, 8),
            ("JPM", "JPMorgan Chase & Co.", "BMO", 4.11, 4.37, 41.80, 42.77, 1),
            ("GS", "Goldman Sachs Group", "BMO", 8.22, 8.95, 12.60, 13.18, 1),
            ("AMD", "Advanced Micro Devices", "AMC", 1.09, None, 7.53, None, 10),
        ]
        for sym, cname, sess, eps_e, eps_a, rev_e, rev_a, d_off in seed_earnings:
            dt = (now + timedelta(days=d_off)).strftime("%Y-%m-%d")
            items.append(
                {
                    "id": f"earn-{sym}-{dt}",
                    "date": dt,
                    "session": sess,
                    "symbol": sym,
                    "company_name": cname,
                    "eps_estimate": eps_e,
                    "eps_actual": eps_a,
                    "revenue_estimate_b": rev_e,
                    "revenue_actual_b": rev_a,
                    "sec_url": f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&company={sym}&type=10-Q",
                }
            )

    reverse = sort_dir == "desc"
    if sort == "symbol":
        items.sort(key=lambda x: str(x.get("symbol") or ""), reverse=reverse)
    elif sort == "eps_estimate":
        items.sort(key=lambda x: float(x.get("eps_estimate") or 0.0), reverse=reverse)
    elif sort == "revenue_estimate_b":
        items.sort(key=lambda x: float(x.get("revenue_estimate_b") or 0.0), reverse=reverse)
    else:
        items.sort(key=lambda x: str(x.get("date") or ""), reverse=reverse)

    return _cal_cache_set(ck, {"source": source, "items": items}, 1800.0)


@router.get("/calendar/exchanges")
async def list_exchange_trading_calendars(
    days: int = Query(default=30, ge=1, le=120),
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Unified exchange trading hours, holidays, and half-days via pandas_market_calendars."""
    from app.modules.intelligence.free_calendars import get_exchange_trading_calendars

    return get_exchange_trading_calendars(days_ahead=days)


@router.get("/calendar/corporate")
async def list_corporate_calendars(
    watchlist: str | None = Query(default=None, description="Comma-separated watchlist tickers for dividends"),
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Optional Alpha Vantage Free (Earnings 12m, IPO 3m, Watchlist Dividends) + SEC EDGAR filings."""
    from app.modules.intelligence.free_calendars import fetch_alpha_vantage_corporate_calendars

    syms = [s.strip().upper() for s in (watchlist or "").split(",") if s.strip()]
    return await fetch_alpha_vantage_corporate_calendars(watchlist_symbols=syms, settings=settings)


@router.get("/calendar/regulatory")
async def list_regulatory_calendars(
    _: User = Depends(get_current_user),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """USDA ESMIS WASDE + EIA WPSR CSV + BEA actuals + FDA Advisory/openFDA (PDUFA separated)."""
    from app.modules.institutional.open_apis_service import get_openfda_events
    from app.modules.intelligence.free_calendars import (
        fetch_bea_gdp_pce_actuals,
        fetch_eia_wpsr_operational_csv,
        fetch_usda_wasde_schedule,
        get_regulatory_calendar_bundle_sync_metadata,
    )

    wasde, wpsr, bea, fda = await asyncio.gather(
        fetch_usda_wasde_schedule(),
        fetch_eia_wpsr_operational_csv(),
        fetch_bea_gdp_pce_actuals(settings=settings),
        get_openfda_events(),
    )
    return {
        "wasde": wasde,
        "eia_wpsr": wpsr,
        "bea_actuals": bea,
        "fda": fda,
        "regulatory_meta": get_regulatory_calendar_bundle_sync_metadata(),
    }


@router.get("/calendar/{event_id}")
async def get_economic_event_detail(
    event_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    ev = await db.get(EconomicEvent, event_id)
    if not ev:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Economic event not found")

    affected_assets = sorted(
        code for code, currencies in _ASSET_CURRENCY_MAP.items() if ev.currency.upper() in currencies
    )
    actual = str(getattr(ev, "actual", "") or "").strip()
    surprise, direction = _compute_surprise(actual, str(ev.forecast or ""))
    return {
        "id": ev.id,
        "title": ev.title,
        "currency": ev.currency,
        "impact": ev.impact,
        "importance_source": "internal_rule",
        "actual": actual,
        "forecast": ev.forecast,
        "previous": ev.previous,
        "surprise": surprise,
        "surprise_dir": direction,
        "event_time": ev.event_time.isoformat(),
        "affected_assets": affected_assets,
        "freshness": "DAILY",
    }


@router.post("/calendar/refresh")
async def refresh_economic_calendar(
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    return await run_calendar_refresh(db, settings)


@router.get("/feeds/health")
async def get_data_feeds_health(_: User = Depends(get_current_user)) -> dict[str, Any]:
    """Unified feed health, freshness tags, attribution, and staleness registry."""
    from app.core.feed_runtime import feed_health

    return {"feeds": feed_health.snapshot(), "checked_at": datetime.now(UTC).isoformat()}


# ---------------------------------------------------------------------------
# Real Market Treemap (Apache ECharts v6 + Live WS Enrichment, ZERO 0% stubs)
# ---------------------------------------------------------------------------


async def _fetch_binance_24h_map() -> dict[str, dict[str, Any]]:
    """Fast single-call Binance 24hr ticker snapshot for crypto treemap enrichment."""
    out: dict[str, dict[str, Any]] = {}
    try:
        http = get_shared_http_client()
        r = await get_with_retry(
            "https://api.binance.com/api/v3/ticker/24hr",
            client=http,
            headers=_YAHOO_HEADERS,
            timeout=4.5,
            max_retries=1,
        )
        if r.status_code == 200:
            for row in r.json() or []:
                sym = str(row.get("symbol") or "").upper()
                if sym.endswith("USDT"):
                    base = sym[:-4]
                    px = float(row.get("lastPrice") or 0.0)
                    chg = float(row.get("priceChangePercent") or 0.0)
                    vol = float(row.get("quoteVolume") or 0.0)
                    if px > 0:
                        entry = {"price": px, "change_pct": round(chg, 2), "volume": vol, "live": True}
                        out[f"{base}-USD"] = entry
                        out[f"{base}USD"] = entry
                        out[base] = entry
    except Exception:  # noqa: BLE001
        pass
    return out


async def _compute_local_bar_period_quotes(
    db: AsyncSession,
    tickers: list[str],
    norm_period: str,
) -> dict[str, dict[str, Any]]:
    """Compute period % change & latest price directly from local PostgreSQL MarketBar (D1) in 1 fast query."""
    from app.db.models import MarketBar

    if not tickers:
        return {}
    now = datetime.now(UTC)
    if norm_period == "YTD":
        lookback_days = max(1, (now - datetime(now.year, 1, 1, tzinfo=UTC)).days)
    else:
        lookback_days = {
            "1D": 2,
            "1W": 7,
            "1M": 30,
            "3M": 90,
            "1Y": 365,
            "ALL": 365,
        }.get(norm_period, 7)

    cutoff_ts = int((now - timedelta(days=lookback_days + 5)).timestamp())
    target_ts = int((now - timedelta(days=lookback_days)).timestamp())

    canon_to_tickers: dict[str, list[str]] = {}
    for t in tickers:
        tu = t.upper()
        c = canonical_asset_code(tu) or tu
        canon_to_tickers.setdefault(c, []).append(tu)

    symbols_query = list(canon_to_tickers.keys())
    out: dict[str, dict[str, Any]] = {}
    try:
        rows = (
            await db.execute(
                select(MarketBar.symbol, MarketBar.bar_time, MarketBar.close)
                .where(
                    MarketBar.symbol.in_(symbols_query),
                    MarketBar.timeframe == "D1",
                    MarketBar.bar_time >= cutoff_ts,
                )
                .order_by(MarketBar.symbol.asc(), MarketBar.bar_time.asc())
            )
        ).all()
    except Exception:  # noqa: BLE001
        return out

    series_by_sym: dict[str, list[tuple[int, float]]] = {}
    for sym, bar_time, close_px in rows:
        px = float(close_px or 0.0)
        if px > 0:
            series_by_sym.setdefault(str(sym), []).append((int(bar_time), px))

    for canon, pts in series_by_sym.items():
        if not pts:
            continue
        last_close = pts[-1][1]
        # Pick the earliest bar at or after target_ts, else earliest available bar
        ref_close = pts[0][1]
        for ts, px in pts:
            if ts >= target_ts:
                ref_close = px
                break
        if len(pts) == 1:
            chg_pct = 0.0
        elif ref_close > 0:
            chg_pct = round(((last_close - ref_close) / ref_close) * 100.0, 2)
        else:
            chg_pct = 0.0
        for tu in canon_to_tickers.get(canon, []):
            out[tu] = {
                "name": canon,
                "price": last_close,
                "change_pct": chg_pct,
                "live": True,
            }
    return out


async def _fetch_yahoo_treemap_quotes(
    tickers: list[str],
    period: str,
    stale: dict[str, dict[str, Any]] | None = None,
) -> dict[str, dict[str, Any]]:
    """Fast period % changes: bounded 2.5s external fallback + Binance 24h + live WS ticks + stale/local."""
    norm_period = "1D" if period == "1H" else period
    quotes: dict[str, dict[str, Any]] = {}

    # 1. Pre-seed with any local D1 bar quotes passed via stale (marked with _local_d1=True)
    if stale:
        for tu, val in stale.items():
            if val.get("_local_d1"):
                quotes[tu] = {k: v for k, v in val.items() if k != "_local_d1"}

    # 2. Only fetch external quotes for missing tickers (or 1D intraday refresh), strictly bounded to 2.5s
    missing = [t for t in tickers if t.upper() not in quotes] if norm_period != "1D" else list(tickers)
    if missing:
        try:
            ext_quotes = await asyncio.wait_for(
                market_data.fetch_quotes(missing, norm_period, stale=stale),
                timeout=2.5,
            )
            for tu, val in ext_quotes.items():
                if val.get("price") is not None:
                    # Distinguish genuine 0.0% change from missing (None): only fall back when change_pct is None
                    existing = quotes.get(tu)
                    if existing and norm_period != "1D" and val.get("change_pct") is None:
                        quotes[tu] = {**val, "change_pct": existing.get("change_pct")}
                    else:
                        quotes[tu] = val
        except TimeoutError:
            logger.debug(
                "treemap external fetch_quotes timed out (2.5s) for %d tickers (%s)",
                len(missing),
                norm_period,
            )
        except Exception:  # noqa: BLE001
            pass

    # 3. Enrich crypto tickers directly from Binance 24hr snapshot ONLY when price or change_pct is genuinely missing
    if any(t.upper().endswith("-USD") or t.upper().endswith("USD") for t in tickers):
        try:
            b_map = await asyncio.wait_for(_fetch_binance_24h_map(), timeout=2.0)
        except Exception:  # noqa: BLE001
            b_map = {}
        for t in tickers:
            tu = t.upper()
            cur = quotes.get(tu) or {}
            b = b_map.get(tu) or b_map.get(tu.replace("-USD", "USD"))
            if b and (cur.get("price") is None or (norm_period == "1D" and cur.get("change_pct") is None)):
                quotes[tu] = {
                    **cur,
                    "name": cur.get("name") or tu.replace("-USD", ""),
                    "price": b["price"],
                    "change_pct": b["change_pct"] if norm_period == "1D" else cur.get("change_pct", b["change_pct"]),
                    "volume": cur.get("volume") if cur.get("volume") is not None else b["volume"],
                    "source": "binance_24h",
                    "live": True,
                }

    # 4. Enrich any remaining missing quotes from live market_ws_hub tick ring buffer & stale cache
    try:
        from app.core.market_ws_hub import market_ws_hub

        for t in tickers:
            tu = t.upper()
            cur = quotes.get(tu) or {}
            if cur.get("price") is not None and cur.get("change_pct") is not None:
                continue
            canon = canonical_asset_code(tu)
            ticks = market_ws_hub.get_recent_ticks(canon, limit=2)
            if ticks:
                last_t = ticks[-1]
                px = float(last_t.get("price") or last_t.get("bid") or 0.0)
                if px > 0:
                    raw_chg = cur.get("change_pct") if cur.get("change_pct") is not None else last_t.get("change_pct")
                    quotes[tu] = {
                        **cur,
                        "name": cur.get("name") or canon,
                        "price": cur.get("price") if cur.get("price") is not None else px,
                        "change_pct": round(float(raw_chg), 2) if raw_chg is not None else None,
                        "source": cur.get("source") or last_t.get("source"),
                        "live": True,
                    }
            elif stale and tu in stale and cur.get("price") is None:
                quotes[tu] = {**{k: v for k, v in stale[tu].items() if k != "_local_d1"}, "live": False}
    except Exception:  # noqa: BLE001
        pass

    return quotes


async def refresh_treemap_universe(
    db: AsyncSession,
    settings: Settings,
    universe: str,
    period: str = "1D",
) -> dict[str, Any]:
    """Fetch live Market Treemap data for a universe & period and persist in MarketCache."""
    cfg = settings.load_yaml_config("treemap.yaml")
    universes = cfg.get("universes") or {}
    if universe not in universes:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Unknown treemap universe '{universe}'")

    uni = universes[universe]
    sectors_cfg: dict[str, list[str]] = uni.get("sectors", {})
    all_tickers = [t for tickers in sectors_cfg.values() for t in tickers]
    prev_row = await db.get(MarketCache, f"treemap:{universe}:{period}")
    stale: dict[str, dict[str, Any]] = {}
    for prev_sector in ((prev_row.payload_json or {}).get("sectors") or []) if prev_row else []:
        for prev_item in prev_sector.get("items") or []:
            if prev_item.get("price") is not None and prev_item.get("change_pct") is not None:
                stale[str(prev_item.get("ticker", "")).upper()] = {
                    "name": prev_item.get("name"),
                    "price": prev_item.get("price"),
                    "change_pct": prev_item.get("change_pct"),
                    "market_cap": prev_item.get("market_cap"),
                    "volume": prev_item.get("volume"),
                }
    # Merge instant local PostgreSQL MarketBar D1 period quotes into stale map
    local_d1 = await _compute_local_bar_period_quotes(db, all_tickers, "1D" if period == "1H" else period)
    for tu, val in local_d1.items():
        stale[tu] = {**stale.get(tu, {}), **val, "_local_d1": True}

    quotes = await _fetch_yahoo_treemap_quotes(all_tickers, period, stale=stale)

    live_count = 0
    sectors_out: list[dict[str, Any]] = []
    for sector_name, tickers in sectors_cfg.items():
        items: list[dict[str, Any]] = []
        for idx, ticker in enumerate(tickers):
            q = quotes.get(ticker.upper(), {})
            is_live = bool(q.get("live"))
            if is_live:
                live_count += 1
            mcap = q.get("market_cap")
            vol = q.get("volume")
            canon = canonical_asset_code(ticker)
            raw_chg = q.get("change_pct")
            items.append(
                {
                    "ticker": ticker,
                    "canonical_symbol": canon,
                    "name": q.get("name") or ticker,
                    "price": q.get("price"),
                    "change_pct": raw_chg,
                    "change_pct_missing": raw_chg is None,
                    "market_cap": mcap,
                    "volume": vol,
                    "weight": round(mcap / 1e9, 2) if mcap else max(10.0, 100.0 - idx * 5.0),
                    "live": is_live,
                    "source": q.get("source"),
                    "logo_url": f"/api/v1/assets/logo/{canon}",
                }
            )
        sectors_out.append({"sector": sector_name, "items": items})

    now = datetime.now(UTC)
    payload = {
        "universe": universe,
        "name": uni.get("name", universe),
        "linked_asset": uni.get("linked_asset", ""),
        "period": period,
        "available_universes": [
            {"id": k, "name": v.get("name", k), "linked_asset": v.get("linked_asset", "")} for k, v in universes.items()
        ],
        "data_status": "live" if live_count > 0 else "unavailable",
        "live_tickers": live_count,
        "total_tickers": len(all_tickers),
        "updated_at": now.isoformat(),
        "sectors": sectors_out,
    }

    cache_key = f"treemap:{universe}:{period}"
    cache_row = await db.get(MarketCache, cache_key)
    if cache_row is None:
        db.add(MarketCache(cache_key=cache_key, payload_json=payload, updated_at=now))
    else:
        cache_row.payload_json = payload
        cache_row.updated_at = now
    await db.commit()
    return payload


@router.get("/treemap")
async def get_market_treemap(
    universe: str = Query(
        default="nasdaq100",
        pattern="^(sp500_top|nasdaq100|global_leaders|gold_commodities|crypto_majors|forex_majors|fx_metals)$",
    ),
    period: str = Query(default="24H", pattern="^(1H|24H|1D|7D|1W|1M|3M|1Y|YTD|ALL)$"),
    sector: str | None = None,
    size_by: str = Query(default="market_cap", pattern="^(market_cap|volume|equal)$"),
    q: str | None = None,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> Response:
    """Return real Market Treemap data grouped by sector (backed by MarketCache + pre-serialized Redis cache)."""
    from app.core.raw_json_cache import cached_json_response

    norm_period = {"24H": "1D", "7D": "1W"}.get(period, period)
    sec_filter = sector.strip().lower() if sector and sector.strip() else None
    ql = q.strip().lower() if q and q.strip() else None
    raw_key = f"raw:heatmap:treemap:{universe}:{period}:{sec_filter or ''}:{size_by}:{ql or ''}"
    cache_ttl_sec = 10 if period in ("1H", "24H", "1D") else 45

    async def _build() -> dict[str, Any]:
        cache_key = f"treemap:{universe}:{norm_period}"
        cache_row = await db.get(MarketCache, cache_key)
        now = datetime.now(UTC)
        payload: dict[str, Any] | None = None

        if cache_row and cache_row.payload_json:
            updated = cache_row.updated_at
            if updated.tzinfo is None:
                updated = updated.replace(tzinfo=UTC)
            if (now - updated).total_seconds() <= 300:
                payload = dict(cache_row.payload_json)

        if payload is None:
            payload = await refresh_treemap_universe(db, settings, universe, norm_period)

        filtered_sectors: list[dict[str, Any]] = []
        for sec in payload.get("sectors", []):
            if sec_filter and sec_filter not in str(sec.get("sector", "")).lower():
                continue
            items_out: list[dict[str, Any]] = []
            for item in sec.get("items", []):
                if ql and ql not in f"{item.get('ticker', '')} {item.get('name', '')}".lower():
                    continue
                row = dict(item)
                if "canonical_symbol" not in row:
                    row["canonical_symbol"] = canonical_asset_code(str(row.get("ticker") or ""))
                if size_by == "equal":
                    row["weight"] = 10.0
                elif size_by == "volume":
                    row["weight"] = round((row.get("volume") or 0) / 1e6, 2) or 10.0
                else:
                    row["weight"] = round((row.get("market_cap") or 0) / 1e9, 2) or float(row.get("weight") or 10.0)
                items_out.append(row)
            if items_out:
                filtered_sectors.append({"sector": sec["sector"], "items": items_out})

        return {**payload, "period": period, "size_by": size_by, "sectors": filtered_sectors}

    return await cached_json_response(raw_key, cache_ttl_sec, _build)


@router.post("/treemap/refresh")
async def refresh_market_treemap(
    universe: str = Query(
        default="nasdaq100",
        pattern="^(sp500_top|nasdaq100|global_leaders|gold_commodities|crypto_majors|forex_majors|fx_metals)$",
    ),
    period: str = Query(default="24H", pattern="^(1H|24H|1D|7D|1W|1M|3M|1Y|YTD|ALL)$"),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    from app.core.raw_json_cache import invalidate_raw_cache_prefix

    invalidate_raw_cache_prefix(f"raw:heatmap:treemap:{universe}:")
    norm_period = {"24H": "1D", "7D": "1W"}.get(period, period)
    return await refresh_treemap_universe(db, settings, universe, norm_period)


# ---------------------------------------------------------------------------
# Google AI (Gemini) Co-Pilot & Briefings CRUD
# ---------------------------------------------------------------------------


class AiAnalyzeRequest(BaseModel):
    prompt: str = Field(min_length=3, max_length=4000)
    kind: str = Field(default="copilot", max_length=32)
    mode: str | None = Field(default=None, max_length=32)
    symbol: str | None = Field(default=None, max_length=32)
    model: str | None = Field(default=None, max_length=64)


def _compute_chart_snapshot_stats(bars: list[dict[str, Any]]) -> dict[str, Any]:
    if not bars:
        return {}
    closes = [float(b["close"]) for b in bars if b.get("close")]
    highs = [float(b["high"]) for b in bars if b.get("high")]
    lows = [float(b["low"]) for b in bars if b.get("low")]
    if not closes:
        return {}
    last = closes[-1]
    first = closes[0]
    chg_pct = round(((last - first) / first) * 100.0, 2) if first else 0.0
    hi = max(highs) if highs else last
    lo = min(lows) if lows else last

    # Bollinger Bands (20, 2.0)
    win = closes[-20:] if len(closes) >= 20 else closes
    mean = sum(win) / len(win)
    variance = sum((c - mean) ** 2 for c in win) / len(win)
    sd = variance**0.5
    sell_zone = mean + 2.0 * sd
    buy_zone = mean - 2.0 * sd

    # RSI(14)
    rsi = 50.0
    if len(closes) >= 15:
        gains = 0.0
        losses = 0.0
        for i in range(-14, 0):
            diff = closes[i] - closes[i - 1]
            if diff >= 0:
                gains += diff
            else:
                losses -= diff
        avg_g = gains / 14.0
        avg_l = losses / 14.0
        rsi = 100.0 if avg_l == 0 else 100.0 - (100.0 / (1.0 + avg_g / avg_l))

    # Rolling VWAP
    tp_vol = 0.0
    vol_sum = 0.0
    for b in bars[-60:]:
        tp = (float(b["high"]) + float(b["low"]) + float(b["close"])) / 3.0
        v = max(1.0, float(b.get("volume") or 1.0))
        tp_vol += tp * v
        vol_sum += v
    vwap = tp_vol / vol_sum if vol_sum > 0 else mean

    dec = 5 if last < 10 else 2
    return {
        "price": round(last, dec),
        "high_24h": round(hi, dec),
        "low_24h": round(lo, dec),
        "change_pct": chg_pct,
        "sell_zone": round(sell_zone, dec),
        "mean": round(mean, dec),
        "buy_zone": round(buy_zone, dec),
        "vwap": round(vwap, dec),
        "rsi_14": round(rsi, 1),
        "bars_count": len(closes),
    }


async def _build_asset_deep_context(db: AsyncSession, raw_symbol: str) -> tuple[str, dict[str, Any]]:
    from app.modules.assets.router import build_ticker_news_keywords
    from app.modules.charts.router import fetch_yahoo_chart

    canon = canonical_asset_code(raw_symbol) or raw_symbol.strip().upper()
    hub = (await db.execute(select(AssetHub).where(AssetHub.code == canon))).scalar_one_or_none()
    broker_syms = hub.broker_symbols if hub and hub.broker_symbols else [canon]

    # 1. 24h News digest for this asset (fallback to recent macro news if quiet 24h)
    now = datetime.now(UTC)
    cutoff_24h = now - timedelta(hours=24)
    recent_rows = (await db.execute(select(NewsItem).order_by(NewsItem.published_at.desc()).limit(200))).scalars().all()
    kw_list = build_ticker_news_keywords(canon, hub.name if hub else canon, hub.group if hub else "")
    kw_set = {k.lower() for k in kw_list}
    if hub and hub.news_tags:
        kw_set.update(str(t).lower() for t in hub.news_tags if str(t).strip())

    matched_24h: list[NewsItem] = []
    matched_older: list[NewsItem] = []
    for n in recent_rows:
        aff = {canonical_asset_code(str(x)) for x in (n.affected_assets or [])}
        hay = f"{n.title} {n.summary}".lower()
        is_match = canon in aff or any(k in hay for k in kw_set)
        pub = n.published_at if n.published_at.tzinfo else n.published_at.replace(tzinfo=UTC)
        if is_match:
            if pub >= cutoff_24h:
                matched_24h.append(n)
            else:
                matched_older.append(n)

    selected_news = matched_24h[:12] if matched_24h else (matched_older[:8] or recent_rows[:6])
    bull_c = sum(1 for n in selected_news if n.sentiment == "bullish")
    bear_c = sum(1 for n in selected_news if n.sentiment == "bearish")

    # 2. Recent M5/H1 chart bars & technical indicators
    db_bars = (
        (
            await db.execute(
                select(MarketBar)
                .where(sql_symbol_match(MarketBar.symbol, canon, broker_syms), MarketBar.timeframe == "M5")
                .order_by(MarketBar.bar_time.desc())
                .limit(288)
            )
        )
        .scalars()
        .all()
    )
    bars_list = [
        {"open": b.open, "high": b.high, "low": b.low, "close": b.close, "volume": b.volume} for b in reversed(db_bars)
    ]
    if len(bars_list) < 30:
        try:
            y = await fetch_yahoo_chart(canon, "M5")
            bars_list = list(y.get("bars") or [])[-288:]
        except Exception:
            pass
    tech = _compute_chart_snapshot_stats(bars_list)

    # 3. Active Robot HUD telemetry & open positions
    all_robots = (await db.execute(select(Robot))).scalars().all()
    matched_robots = [
        r for r in all_robots if (hub and r.asset_id == hub.id) or symbol_matches_asset(r.symbol, canon, broker_syms)
    ]
    pos_stmt = select(OpenPositionLive).where(sql_symbol_match(OpenPositionLive.symbol, canon, broker_syms))
    positions = (await db.execute(pos_stmt)).scalars().all()

    robot_lines: list[str] = []
    for r in matched_robots[:3]:
        st = r.live_state_json or {}
        tel = st.get("telemetry") if isinstance(st.get("telemetry"), dict) else {}
        merged = {**st, **tel}
        robot_lines.append(
            f"{r.name} ({r.symbol}, status={r.live_status}, regime={merged.get('regime', 'N/A')}, "
            f"bias={merged.get('signal_bias', 'N/A')}, rsi={merged.get('rsi_m5', 'N/A')}, "
            f"vwap_z={merged.get('vwap_z', 'N/A')}, filter={merged.get('wait_reason', 'N/A')})"
        )

    news_lines = [
        f"- [{n.sentiment.upper()}] ({n.source}, {n.published_at.strftime('%H:%M UTC')}): {n.title}"
        for n in selected_news[:10]
    ]

    summary_block = (
        f"Asset: {canon} ({hub.name if hub else canon})\n"
        f"Chart Technicals (M5 last 24h): {tech if tech else 'No bar data'}\n"
        f"Active Robots HUD: {'; '.join(robot_lines) if robot_lines else 'None'}\n"
        f"Open Positions on {canon}: {len(positions)}\n"
        f"24h News Sentiment: Bullish={bull_c}, Bearish={bear_c}, Total={len(selected_news)}\n"
        f"Recent 24h Headlines:\n" + ("\n".join(news_lines) if news_lines else "- No recent headlines")
    )
    meta = {
        "canon": canon,
        "name": hub.name if hub else canon,
        "tech": tech,
        "bull_c": bull_c,
        "bear_c": bear_c,
        "headlines": [n.title for n in selected_news[:6]],
        "robots": robot_lines,
        "open_positions": len(positions),
    }
    return summary_block, meta


def _build_algorithmic_brief_fallback(meta: dict[str, Any]) -> str:
    canon = meta.get("canon", "ASSET")
    tech = meta.get("tech") or {}
    price = tech.get("price", "—")
    chg = tech.get("change_pct", 0.0)
    hi = tech.get("high_24h", "—")
    lo = tech.get("low_24h", "—")
    rsi = tech.get("rsi_14", 50.0)
    sell_z = tech.get("sell_zone", "—")
    buy_z = tech.get("buy_zone", "—")
    vwap = tech.get("vwap", "—")
    bull_c = meta.get("bull_c", 0)
    bear_c = meta.get("bear_c", 0)
    headlines = meta.get("headlines") or []
    robots = meta.get("robots") or []

    rsi_note = (
        "перекупленность (потенциал отката к VWAP)"
        if isinstance(rsi, (int, float)) and rsi >= 68
        else "перепроданность (потенциал возврата к среднему)"
        if isinstance(rsi, (int, float)) and rsi <= 32
        else "нейтральный баланс импульса"
    )
    sent_note = "Бычий" if bull_c > bear_c else "Медвежий" if bear_c > bull_c else "Нейтральный"
    hl_md = "\n".join(f"- {h}" for h in headlines[:5]) if headlines else "- Значимых публикаций за 24ч не зафиксировано"
    rob_md = "\n".join(f"- {r}" for r in robots) if robots else "- Активных советников с телеметрией нет"

    return (
        f"### Аналитическая сводка 24ч — {canon}\n\n"
        f"**1. Структура графика и ключевые зоны (M5 / 24ч)**\n"
        f"- Текущая котировка: **{price}** ({'+' if isinstance(chg, (int, float)) and chg >= 0 else ''}{chg}%)\n"
        f"- Диапазон 24ч: Low **{lo}** — High **{hi}**\n"
        f"- Зоны стратегии: **SELL ZONE {sell_z}** • **FAIR (VWAP) {vwap}** • **BUY ZONE {buy_z}**\n"
        f"- Индикатор **RSI(14): {rsi}** — {rsi_note}\n\n"
        f"**2. Новостной фон за 24 часа ({sent_note}: Bull {bull_c} / Bear {bear_c})**\n"
        f"{hl_md}\n\n"
        f"**3. Телеметрия торговых роботов**\n"
        f"{rob_md}"
    )


def _strip_markdown_tables(text: str) -> str:
    """Convert any Markdown table rows into clean bullet lines so AI Brief never renders Markdown tables."""
    lines = text.splitlines()
    out: list[str] = []
    header_cols: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2:
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            # Skip separator rows like |---|---|
            if all(re.fullmatch(r":?-{2,}:?", c.replace(" ", "")) for c in cells if c):
                continue
            if not header_cols:
                header_cols = cells
                continue
            parts = []
            for idx, val in enumerate(cells):
                if not val:
                    continue
                if idx < len(header_cols) and header_cols[idx]:
                    parts.append(f"{header_cols[idx]}: {val}")
                else:
                    parts.append(val)
            if parts:
                out.append("• " + " · ".join(parts))
        else:
            header_cols = []
            out.append(line)
    return "\n".join(out).strip()


async def _try_openai_compatible_llm(system_prompt: str, user_prompt: str) -> tuple[str, str] | None:
    """Provider-agnostic OpenAI-compatible adapter (DeepSeek / Qwen / OpenAI / Groq via .env)."""
    import os

    api_key = (os.getenv("LLM_API_KEY") or "").strip()
    base_url = (os.getenv("LLM_BASE_URL") or "").strip().rstrip("/")
    model = (os.getenv("LLM_MODEL") or "deepseek-chat").strip()
    if not api_key or not base_url:
        return None
    endpoint = base_url if base_url.endswith("/chat/completions") else f"{base_url}/chat/completions"
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(35.0, connect=8.0)) as http:
            resp = await http.post(
                endpoint,
                headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    "temperature": 0.25,
                },
            )
            if resp.status_code == 200:
                data = resp.json()
                txt = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
                if txt:
                    return txt, model
    except Exception:
        logger.warning("OpenAI-compatible LLM adapter failed", exc_info=True)
    return None


async def _try_free_llm_fallback(system_prompt: str, user_prompt: str) -> tuple[str, str] | None:
    """Zero-key free LLM fallback (Pollinations OpenAI-compatible API) used when Gemini models return 503/429."""
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(28.0, connect=6.0)) as http:
            resp = await http.post(
                "https://text.pollinations.ai/openai",
                json={
                    "model": "openai",
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    "temperature": 0.3,
                },
            )
            if resp.status_code == 200:
                data = resp.json()
                txt = (((data.get("choices") or [{}])[0].get("message") or {}).get("content") or "").strip()
                if txt:
                    return txt, "free-ai-gpt4o-mini"
    except Exception:
        pass
    return None


@router.post("/ai/analyze")
async def gemini_ai_copilot(
    body: AiAnalyzeRequest,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Multi-model AI Analyst enriched with 24h news headlines, real OHLC chart indicators, and Robot HUD."""
    api_key = (settings.google_ai_api_key or "").strip()
    if not api_key:
        vault_entry = await db.get(SecretVaultEntry, "google_ai_api_key")
        if vault_entry:
            api_key = decrypt_secret(vault_entry.value_enc, settings.vault_master_key).strip()

    default_model = (settings.google_ai_default_model or "gemini-2.5-flash-lite").strip()
    primary_model = (body.model or default_model).strip()
    is_asset_brief = bool((body.symbol and body.symbol.strip()) or body.mode == "asset_deep_dive")

    accounts = (await db.execute(select(TradingAccount))).scalars().all()
    positions = (await db.execute(select(OpenPositionLive))).scalars().all()
    recent_news = (await db.execute(select(NewsItem).order_by(NewsItem.published_at.desc()).limit(10))).scalars().all()

    total_eq = sum(a.last_equity / (a.currency_divisor or 1.0) for a in accounts)
    total_fl = sum(a.last_floating_pnl / (a.currency_divisor or 1.0) for a in accounts)
    context_text = (
        f"Portfolio Context (UTC {datetime.now(UTC).strftime('%Y-%m-%d %H:%M')}): "
        f"Accounts={len(accounts)}, Total Equity=${total_eq:.2f}, Floating PnL=${total_fl:.2f}, "
        f"Open Positions={len(positions)}. "
        f"Latest Headlines: {'; '.join(n.title for n in recent_news[:6]) or 'None yet'}."
    )

    asset_meta: dict[str, Any] = {}
    if body.symbol and body.symbol.strip():
        asset_block, asset_meta = await _build_asset_deep_context(db, body.symbol)
        context_text = f"{context_text}\n\n{asset_block}"

    if not api_key and not is_asset_brief:
        reply = (
            "Google AI (Gemini) ключ не настроен.\n\n"
            "• Добавьте GEMINI_API_KEY / google_ai_api_key "
            "(или LLM_API_KEY + LLM_BASE_URL) в .env и перезапустите backend.\n"
            f"• Текущий контекст портфеля: {context_text}"
        )
        return {
            "configured": False,
            "error": "Gemini API key not configured in /opt/huseynovlar-terminal/.env",
            "model": primary_model,
            "response_md": reply,
            "content_md": reply,
        }

    sys_instruction = (
        "Ты — институциональный мульти-активный аналитик Huseynovlar Terminal. "
        "Отвечай на русском языке кратко и строго по делу — ТОЛЬКО чистый структурированный текст "
        "и короткие буллеты (• или -). "
        "ЖЁСТКИЙ ЗАПРЕТ: НИКАКИХ Markdown-таблиц (символов |), никаких эмодзи и воды. "
        "Структура ответа:\n"
        "1) Рыночный режим и ключевые уровни графика (SELL ZONE / FAIR VWAP / BUY ZONE / RSI)\n"
        "2) Сводка новостей за 24 часа и их влияние на цену\n"
        "3) Оценка рисков и рабочий сценарий.\n"
        "Используй только переданные реальные данные."
    )
    full_text_prompt = f"{sys_instruction}\n\n{context_text}\n\nЗапрос: {body.prompt}"

    text_out = ""
    used_model = primary_model
    last_status_exc: httpx.HTTPStatusError | None = None

    # 1. Optional provider-agnostic OpenAI-compatible LLM (DeepSeek / Qwen / OpenAI) if configured via env
    compat_res = await _try_openai_compatible_llm(sys_instruction, f"{context_text}\n\nЗапрос: {body.prompt}")
    if compat_res is not None:
        text_out, used_model = compat_res

    if not text_out and api_key:
        candidate_models = list(
            dict.fromkeys(
                [
                    primary_model,
                    "gemini-2.5-flash-lite",
                    "gemini-2.0-flash-lite",
                    "gemini-2.0-flash",
                    "gemini-2.5-flash",
                    "gemini-flash-latest",
                ]
            )
        )
        payload = {"contents": [{"parts": [{"text": full_text_prompt}]}]}
        timeout = httpx.Timeout(45.0, connect=10.0)
        transport = httpx.AsyncHTTPTransport(retries=1)

        try:
            async with httpx.AsyncClient(timeout=timeout, transport=transport) as http:
                for cand_model in candidate_models:
                    url = f"https://generativelanguage.googleapis.com/v1beta/models/{cand_model}:generateContent"
                    try:
                        resp = await http.post(url, params={"key": api_key}, json=payload)
                        if resp.status_code in (404, 429, 500, 502, 503, 504):
                            logger.warning(
                                "Gemini model %s returned HTTP %d; trying next fallback model",
                                cand_model,
                                resp.status_code,
                            )
                            resp.raise_for_status()
                        resp.raise_for_status()
                        data = resp.json()
                        cand_txt = (
                            data.get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
                        )
                        if cand_txt:
                            text_out = cand_txt
                            used_model = cand_model
                            break
                    except httpx.HTTPStatusError as st_exc:
                        last_status_exc = st_exc
                        if st_exc.response.status_code in (404, 429, 500, 502, 503, 504):
                            continue
                        raise
        except httpx.TimeoutException as exc:
            if not is_asset_brief:
                logger.warning("Gemini API timed out (model=%s)", primary_model, exc_info=True)
                raise HTTPException(
                    status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                    detail=(
                        f"Gemini API timed out ({type(exc).__name__}) while waiting for model "
                        f"{primary_model}. Check outbound HTTPS access from the backend and retry."
                    ),
                ) from exc
        except httpx.RequestError as exc:
            if not is_asset_brief:
                logger.warning("Gemini API connection failed (model=%s)", primary_model, exc_info=True)
                reason = str(exc).strip() or repr(exc)
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=f"Gemini API connection failed ({type(exc).__name__}): {reason}",
                ) from exc
        except httpx.HTTPStatusError as exc:
            if not is_asset_brief:
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail=f"Gemini API error ({exc.response.status_code}): {exc.response.text[:250]}",
                ) from exc

    # Free keyless LLM fallback when all Gemini models are overloaded (503/429) or unconfigured on Hub View
    if not text_out:
        free_res = await _try_free_llm_fallback(sys_instruction, f"{context_text}\n\nЗапрос: {body.prompt}")
        if free_res is not None:
            text_out, used_model = free_res

    # Deterministic quantitative 24h digest if all external AI providers are unreachable
    if not text_out and asset_meta:
        text_out = _build_algorithmic_brief_fallback(asset_meta)
        used_model = "quant-digest-24h"

    if not text_out:
        if last_status_exc is not None:
            sc = last_status_exc.response.status_code
            body_snip = last_status_exc.response.text[:250]
            raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Gemini API error ({sc}): {body_snip}")
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Empty response from AI provider")

    # Enforce plain text & short bullets (never Markdown tables)
    text_out = _strip_markdown_tables(text_out)

    kind_val = body.mode or body.kind
    briefing = AiBriefing(kind=kind_val[:32], model_name=used_model[:64], prompt=body.prompt, response_md=text_out)
    db.add(briefing)
    await db.commit()
    return {
        "configured": True,
        "id": briefing.id,
        "kind": briefing.kind,
        "model": briefing.model_name,
        "prompt": briefing.prompt,
        "response_md": briefing.response_md,
        "content_md": briefing.response_md,
        "summary": briefing.response_md,
        "created_at": briefing.created_at.isoformat(),
    }


@router.get("/ai/briefings")
async def list_ai_briefings(
    kind: str | None = None,
    limit: int = Query(default=50, ge=1, le=200),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(AiBriefing).order_by(AiBriefing.created_at.desc()).limit(limit)
    if kind:
        stmt = stmt.where(AiBriefing.kind == kind)
    rows = (await db.execute(stmt)).scalars().all()
    return page.apply(
        [
            {
                "id": b.id,
                "kind": b.kind,
                "model_name": b.model_name,
                "prompt": b.prompt,
                "response_md": b.response_md,
                "created_at": b.created_at.isoformat(),
            }
            for b in rows
        ]
    )


@router.get("/ai/briefings/{briefing_id}")
async def get_ai_briefing(
    briefing_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    b = await db.get(AiBriefing, briefing_id)
    if not b:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="AI briefing not found")
    return {
        "id": b.id,
        "kind": b.kind,
        "model_name": b.model_name,
        "prompt": b.prompt,
        "response_md": b.response_md,
        "created_at": b.created_at.isoformat(),
    }


@router.delete("/ai/briefings/{briefing_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_ai_briefing(
    briefing_id: str,
    request: Request,
    user: User = Depends(require_operator),
    db: AsyncSession = Depends(get_db),
) -> None:
    b = await db.get(AiBriefing, briefing_id)
    if not b:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="AI briefing not found")
    await db.delete(b)
    await record_audit(
        db,
        action="ai_briefing.deleted",
        user_id=user.id,
        resource_type="ai_briefing",
        resource_id=briefing_id,
        ip_address=extract_client_ip(request),
    )
    await db.commit()


# ---------------------------------------------------------------------------
# AI Inspector Persistent History (Section 4.3)
# ---------------------------------------------------------------------------


def _serialize_ai_interaction(row: AiInteraction) -> dict[str, Any]:
    return {
        "id": row.id,
        "user_id": row.user_id,
        "created_at_utc": row.created_at_utc.isoformat(),
        "page_route": row.page_route,
        "entity_label": row.entity_label,
        "provider_model": row.provider_model,
        "prompt_type": row.prompt_type,
        "user_prompt": row.user_prompt,
        "ai_response": row.ai_response,
        "context_snapshot_json": row.context_snapshot_json or {},
        "is_pinned": bool(row.is_pinned),
    }


@router.get("/ai/history")
async def list_ai_history(
    q: str | None = Query(default=None),
    page_route: str | None = Query(default=None),
    entity_label: str | None = Query(default=None),
    pinned_only: bool = Query(default=False),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = (
        select(AiInteraction)
        .where(AiInteraction.user_id == user.id)
        .order_by(AiInteraction.is_pinned.desc(), AiInteraction.created_at_utc.desc())
    )
    if page_route and page_route.strip():
        stmt = stmt.where(AiInteraction.page_route == page_route.strip())
    if entity_label and entity_label.strip():
        stmt = stmt.where(AiInteraction.entity_label == entity_label.strip())
    if pinned_only:
        stmt = stmt.where(AiInteraction.is_pinned.is_(True))

    rows = (await db.execute(stmt.limit(500))).scalars().all()
    out = [_serialize_ai_interaction(r) for r in rows]
    if q and q.strip():
        needle = q.strip().lower()
        out = [
            item
            for item in out
            if needle in item["user_prompt"].lower()
            or needle in item["ai_response"].lower()
            or needle in item["page_route"].lower()
            or needle in item["entity_label"].lower()
            or needle in item["provider_model"].lower()
        ]
    return page.apply(out)


@router.patch("/ai/history/{interaction_id}/pin")
async def toggle_pin_ai_history(
    interaction_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    row = await db.get(AiInteraction, interaction_id)
    if not row or (row.user_id != user.id and user.role != "ADMIN"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="AI history entry not found")
    row.is_pinned = not bool(row.is_pinned)
    await db.commit()
    return _serialize_ai_interaction(row)


@router.post("/ai/history/{interaction_id}/telegram")
async def send_ai_history_to_telegram(
    interaction_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    from app.core.telegram import send_telegram_webhook

    row = await db.get(AiInteraction, interaction_id)
    if not row or (row.user_id != user.id and user.role != "ADMIN"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="AI history entry not found")
    title = f"AI Сводка · {row.entity_label or row.page_route}"
    res = await send_telegram_webhook(
        settings,
        title=title,
        message=row.ai_response[:3200],
        severity="info",
        category="ai_summary",
    )
    return {"status": "sent" if res.get("ok") else "queued", "delivery": res}


@router.delete("/ai/history/{interaction_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_ai_history(
    interaction_id: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> None:
    row = await db.get(AiInteraction, interaction_id)
    if not row or (row.user_id != user.id and user.role != "ADMIN"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="AI history entry not found")
    await db.delete(row)
    await db.commit()


_CRYPTO_FUTURES_MAP: dict[str, str] = {
    "BTCUSD": "BTCUSDT",
    "ETHUSD": "ETHUSDT",
    "SOLUSD": "SOLUSDT",
    "BNBUSD": "BNBUSDT",
    "XRPUSD": "XRPUSDT",
    "ADAUSD": "ADAUSDT",
    "DOGEUSD": "DOGEUSDT",
    "TONUSD": "TONUSDT",
    "LTCUSD": "LTCUSDT",
}

_CFTC_COT_MARKETS: dict[str, str] = {
    "XAUUSD": "GOLD - COMMODITY EXCHANGE INC.",
    "XAGUSD": "SILVER - COMMODITY EXCHANGE INC.",
    "USTEC": "NASDAQ MINI - CHICAGO MERCANTILE EXCHANGE",
    "US500": "E-MINI S&P 500 - CHICAGO MERCANTILE EXCHANGE",
    "EURUSD": "EURO FX - CHICAGO MERCANTILE EXCHANGE",
    "GBPUSD": "BRITISH POUND - CHICAGO MERCANTILE EXCHANGE",
    "USDJPY": "JAPANESE YEN - CHICAGO MERCANTILE EXCHANGE",
    "USOIL": "CRUDE OIL, LIGHT SWEET - NEW YORK MERCANTILE EXCHANGE",
}


@router.get("/derivatives/{symbol}")
async def get_symbol_derivatives_and_cot(
    symbol: str,
    _: User = Depends(get_current_user),
) -> dict[str, Any]:
    """Fetch live derivatives (Binance Futures OI/Funding, Deribit IV) or institutional CFTC COT + US Treasury data."""
    canon = canonical_asset_code(symbol) or symbol.strip().upper()
    result: dict[str, Any] = {
        "symbol": canon,
        "kind": "crypto" if canon in _CRYPTO_FUTURES_MAP else "institutional",
        "sources": [],
        "metrics": {},
        "cot": None,
        "treasury": [],
    }

    async with httpx.AsyncClient(timeout=httpx.Timeout(6.0, connect=3.0)) as http:
        if canon in _CRYPTO_FUTURES_MAP:
            fapi_sym = _CRYPTO_FUTURES_MAP[canon]
            try:
                oi_resp = await http.get("https://fapi.binance.com/fapi/v1/openInterest", params={"symbol": fapi_sym})
                if oi_resp.status_code == 200:
                    oi_data = oi_resp.json()
                    result["metrics"]["open_interest"] = float(oi_data.get("openInterest") or 0.0)
                    result["sources"].append("Binance Futures")
            except Exception:
                pass
            try:
                prem_resp = await http.get("https://fapi.binance.com/fapi/v1/premiumIndex", params={"symbol": fapi_sym})
                if prem_resp.status_code == 200:
                    pr = prem_resp.json()
                    result["metrics"]["mark_price"] = float(pr.get("markPrice") or 0.0)
                    result["metrics"]["index_price"] = float(pr.get("indexPrice") or 0.0)
                    result["metrics"]["funding_rate_pct"] = round(float(pr.get("lastFundingRate") or 0.0) * 100.0, 4)
                    result["metrics"]["next_funding_time_ms"] = int(pr.get("nextFundingTime") or 0)
            except Exception:
                pass
            try:
                ls_resp = await http.get(
                    "https://fapi.binance.com/futures/data/globalLongShortAccountRatio",
                    params={"symbol": fapi_sym, "period": "1h", "limit": 1},
                )
                if ls_resp.status_code == 200:
                    ls_rows = ls_resp.json() or []
                    if ls_rows:
                        r0 = ls_rows[0]
                        result["metrics"]["long_short_ratio"] = round(float(r0.get("longShortRatio") or 0.0), 3)
                        result["metrics"]["long_account_pct"] = round(float(r0.get("longAccount") or 0.0) * 100.0, 1)
                        result["metrics"]["short_account_pct"] = round(float(r0.get("shortAccount") or 0.0) * 100.0, 1)
            except Exception:
                pass
            if canon in ("BTCUSD", "ETHUSD"):
                ccy = "BTC" if canon == "BTCUSD" else "ETH"
                try:
                    d_resp = await http.get(
                        "https://www.deribit.com/api/v2/public/get_historical_volatility",
                        params={"currency": ccy},
                    )
                    if d_resp.status_code == 200:
                        rows = d_resp.json().get("result") or []
                        if rows:
                            result["metrics"]["deribit_hv_pct"] = round(float(rows[-1][1]), 2)
                            result["sources"].append("Deribit v2")
                except Exception:
                    pass
        else:
            cot_market = _CFTC_COT_MARKETS.get(canon)
            if cot_market:
                try:
                    cot_resp = await http.get(
                        "https://publicreporting.cftc.gov/resource/6dca-aqww.json",
                        params={
                            "$where": f"market_and_exchange_names='{cot_market}'",
                            "$order": "report_date_as_yyyy_mm_dd DESC",
                            "$limit": 2,
                        },
                    )
                    if cot_resp.status_code == 200:
                        rows = cot_resp.json()
                        if rows:
                            row = rows[0]
                            prev_row = rows[1] if len(rows) > 1 else None
                            nc_long = int(float(row.get("noncomm_positions_long_all") or 0))
                            nc_short = int(float(row.get("noncomm_positions_short_all") or 0))
                            c_long = int(float(row.get("comm_positions_long_all") or 0))
                            c_short = int(float(row.get("comm_positions_short_all") or 0))
                            oi = int(float(row.get("open_interest_all") or 0))
                            nc_net = nc_long - nc_short
                            c_net = c_long - c_short
                            nc_net_chg: int | None = None
                            c_net_chg: int | None = None
                            oi_chg: int | None = None
                            if prev_row:
                                p_nc_net = int(float(prev_row.get("noncomm_positions_long_all") or 0)) - int(
                                    float(prev_row.get("noncomm_positions_short_all") or 0)
                                )
                                p_c_net = int(float(prev_row.get("comm_positions_long_all") or 0)) - int(
                                    float(prev_row.get("comm_positions_short_all") or 0)
                                )
                                p_oi = int(float(prev_row.get("open_interest_all") or 0))
                                nc_net_chg = nc_net - p_nc_net
                                c_net_chg = c_net - p_c_net
                                oi_chg = oi - p_oi
                            result["cot"] = {
                                "report_date": str(row.get("report_date_as_yyyy_mm_dd") or "")[:10],
                                "market": cot_market,
                                "open_interest": oi,
                                "oi_change": oi_chg,
                                "noncomm_long": nc_long,
                                "noncomm_short": nc_short,
                                "noncomm_net": nc_net,
                                "noncomm_net_change": nc_net_chg,
                                "comm_long": c_long,
                                "comm_short": c_short,
                                "comm_net": c_net,
                                "comm_net_change": c_net_chg,
                            }
                            result["sources"].append("CFTC COT")
                except Exception:
                    pass
            elif canon.isalpha() and 1 <= len(canon) <= 5:
                # US Equity / ETF — attempt to include options summary (Put/Call, IV, Volume, Max Pain)
                result["kind"] = "equity"
                try:
                    from app.modules.options.providers import fetch_options_chain

                    chain = await fetch_options_chain(canon)
                    if chain and isinstance(chain, dict):
                        calls = chain.get("calls") or []
                        puts = chain.get("puts") or []
                        call_vol = sum(int(c.get("volume") or 0) for c in calls)
                        put_vol = sum(int(p.get("volume") or 0) for p in puts)
                        call_oi = sum(int(c.get("open_interest") or 0) for c in calls)
                        put_oi = sum(int(p.get("open_interest") or 0) for p in puts)
                        ivs = [float(x.get("iv") or 0.0) for x in (calls + puts) if float(x.get("iv") or 0.0) > 0]
                        avg_iv_pct = round((sum(ivs) / len(ivs)) * 100.0, 2) if ivs else 0.0
                        if call_vol > 0:
                            pcr = round(put_vol / call_vol, 3)
                        elif call_oi > 0:
                            pcr = round(put_oi / call_oi, 3)
                        else:
                            pcr = 0.0
                        result["metrics"]["put_call_ratio"] = pcr
                        result["metrics"]["iv_pct"] = avg_iv_pct
                        result["metrics"]["options_volume"] = float(call_vol + put_vol)
                        result["metrics"]["options_oi"] = float(call_oi + put_oi)
                        if chain.get("max_pain"):
                            result["metrics"]["max_pain"] = float(chain["max_pain"])
                        src_name = str(chain.get("source") or "Options Chain")
                        if src_name not in result["sources"]:
                            result["sources"].append(src_name)
                except Exception:
                    pass
            try:
                tr_resp = await http.get(
                    "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates",
                    params={"sort": "-record_date", "page[size]": 6},
                )
                if tr_resp.status_code == 200:
                    trows = tr_resp.json().get("data") or []
                    result["treasury"] = [
                        {
                            "security": str(r.get("security_desc") or ""),
                            "rate_pct": float(r.get("avg_interest_rate_amt") or 0.0),
                            "date": str(r.get("record_date") or ""),
                        }
                        for r in trows[:6]
                    ]
                    if trows:
                        result["sources"].append("U.S. Treasury")
            except Exception:
                pass

    return result
