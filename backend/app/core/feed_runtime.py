"""Unified Data Freshness, Attribution, Deduplication & Resilient Fetching Runtime (v2.2.0).

Implements Section 1 of feature-free-data-feeds-v2.md across all free public feeds:
1. Separate timestamps: `observed_at` (event time), `published_at` (source release),
   and `fetched_at`/`ingested_at` (backend receipt).
2. Explicit honest freshness badges: `LIVE`, `NEAR_REALTIME`, `DELAYED_15M`, `DELAYED_8H`,
   `DAILY`, `WEEKLY`, `MONTHLY`, `ANNUAL`, `FORECAST`.
3. Deduplication by `(source, source_native_id)` or normalized SHA-256 fingerprint.
4. Conditional HTTP (`ETag` / `If-None-Match`, `Last-Modified` / `If-Modified-Since`, `304 Not Modified`),
   `Retry-After`, HTTP `429` exponential backoff + jitter, rate/quota limiters, and feed staleness tracking.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import random
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from enum import StrEnum
from typing import Any

import httpx

from app.core.bounded_cache import BoundedTTLMap

logger = logging.getLogger(__name__)


class FreshnessTag(StrEnum):
    """Explicit honest data freshness classification — never label daily/monthly stats as LIVE."""

    LIVE = "LIVE"
    NEAR_REALTIME = "NEAR_REALTIME"
    DELAYED_15M = "DELAYED_15M"
    DELAYED_8H = "DELAYED_8H"
    DAILY = "DAILY"
    WEEKLY = "WEEKLY"
    MONTHLY = "MONTHLY"
    ANNUAL = "ANNUAL"
    FORECAST = "FORECAST"


VALID_FRESHNESS_TAGS: frozenset[str] = frozenset(tag.value for tag in FreshnessTag)


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def normalize_timestamp(val: datetime | str | int | float | None) -> str | None:
    """Normalize a datetime, epoch seconds/ms, or ISO string into an ISO-8601 UTC string."""
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        dt = val if val.tzinfo is not None else val.replace(tzinfo=UTC)
        return dt.astimezone(UTC).isoformat()
    if isinstance(val, (int, float)):
        ts = float(val)
        if ts > 1e12:
            ts = ts / 1000.0
        try:
            return datetime.fromtimestamp(ts, tz=UTC).isoformat()
        except (ValueError, OSError, OverflowError):
            return None
    raw = str(val).strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC).isoformat()
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC).isoformat()
    except Exception:  # noqa: BLE001
        return None


def dedupe_fingerprint(
    source: str,
    source_native_id: str | None = None,
    *,
    title: str = "",
    url: str = "",
) -> str:
    """Deterministic SHA-256 deduplication key by `(source, source_native_id)` or normalized fingerprint."""
    src = source.strip().lower()
    nid = (source_native_id or "").strip()
    if nid:
        raw = f"id|{src}|{nid}"
    else:
        norm_title = " ".join(title.strip().lower().split())
        norm_url = url.strip().lower().rstrip("/")
        raw = f"fp|{src}|{norm_url}|{norm_title}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def build_feed_meta(
    *,
    source: str,
    freshness: FreshnessTag | str,
    attribution: str = "",
    observed_at: datetime | str | int | float | None = None,
    published_at: datetime | str | int | float | None = None,
    fetched_at: datetime | str | int | float | None = None,
    stale_after_sec: float = 3600.0,
    last_success_mono: float | None = None,
    status: str = "ok",
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a standardized metadata envelope with strictly separated timestamps and freshness tag."""
    tag = freshness.value if isinstance(freshness, FreshnessTag) else str(freshness).upper()
    if tag not in VALID_FRESHNESS_TAGS:
        raise ValueError(f"Invalid freshness tag: {tag!r}")

    now_iso = utc_now_iso()
    fetched_iso = normalize_timestamp(fetched_at) or now_iso
    observed_iso = normalize_timestamp(observed_at)
    published_iso = normalize_timestamp(published_at)

    stale = False
    if last_success_mono is not None and stale_after_sec > 0:
        stale = (time.monotonic() - last_success_mono) > stale_after_sec
    if status in {"stale", "error", "rate_limited"}:
        stale = True

    meta: dict[str, Any] = {
        "source": source,
        "freshness": tag,
        "attribution": attribution or source,
        "observed_at": observed_iso,
        "published_at": published_iso,
        "fetched_at": fetched_iso,
        "ingested_at": fetched_iso,
        "stale": stale,
        "status": "stale" if (stale and status == "ok") else status,
    }
    if extra:
        meta.update(extra)
    return meta


class MinIntervalLimiter:
    """Thread/async-safe per-provider minimum interval rate limiter (e.g. 1 req/3s, 1 req/5s, 1 req/2h)."""

    def __init__(self, min_interval_sec: float) -> None:
        self.min_interval_sec = max(0.0, float(min_interval_sec))
        self._last_call_mono: float | None = None

    def can_call(self, now_mono: float | None = None) -> bool:
        now = time.monotonic() if now_mono is None else now_mono
        if self._last_call_mono is None:
            return True
        return (now - self._last_call_mono) >= self.min_interval_sec

    def seconds_until_ready(self, now_mono: float | None = None) -> float:
        now = time.monotonic() if now_mono is None else now_mono
        if self._last_call_mono is None:
            return 0.0
        rem = self.min_interval_sec - (now - self._last_call_mono)
        return max(0.0, rem)

    def try_acquire(self, now_mono: float | None = None) -> bool:
        now = time.monotonic() if now_mono is None else now_mono
        if not self.can_call(now):
            return False
        self._last_call_mono = now
        return True

    def reset(self) -> None:
        self._last_call_mono = None


class DailyQuotaLimiter:
    """UTC-day request budget limiter (e.g., Marketaux 25/day, Alpha Vantage 25/day)."""

    def __init__(self, daily_limit: int) -> None:
        self.daily_limit = max(1, int(daily_limit))
        self._day_key: str = ""
        self._count: int = 0

    def _roll_day(self, now: datetime | None = None) -> None:
        key = (now or datetime.now(UTC)).strftime("%Y-%m-%d")
        if key != self._day_key:
            self._day_key = key
            self._count = 0

    def remaining(self, now: datetime | None = None) -> int:
        self._roll_day(now)
        return max(0, self.daily_limit - self._count)

    def try_consume(self, units: int = 1, now: datetime | None = None) -> bool:
        self._roll_day(now)
        if self._count + units > self.daily_limit:
            return False
        self._count += units
        return True

    def reset(self) -> None:
        self._day_key = ""
        self._count = 0


@dataclass
class _ConditionalEntry:
    etag: str | None = None
    last_modified: str | None = None
    payload: Any = None
    fetched_mono: float = 0.0
    fetched_iso: str = ""


@dataclass
class FeedHealthRecord:
    feed_id: str
    freshness: str
    attribution: str
    stale_after_sec: float = 3600.0
    last_success_mono: float | None = None
    last_success_iso: str | None = None
    last_error: str = ""
    status: str = "idle"
    consecutive_failures: int = 0
    extra: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        stale = False
        if self.last_success_mono is not None and self.stale_after_sec > 0:
            stale = (time.monotonic() - self.last_success_mono) > self.stale_after_sec
        return {
            "feed_id": self.feed_id,
            "freshness": self.freshness,
            "attribution": self.attribution,
            "status": "stale" if (stale and self.status == "ok") else self.status,
            "stale": stale or self.status in {"error", "rate_limited", "stale"},
            "last_success_at": self.last_success_iso,
            "last_error": self.last_error,
            "consecutive_failures": self.consecutive_failures,
            **self.extra,
        }


class FeedHealthRegistry:
    """In-memory registry tracking health and staleness of every external data feed."""

    def __init__(self) -> None:
        self._records = BoundedTTLMap[str, FeedHealthRecord](1024, 7 * 86400)

    def record_success(
        self,
        feed_id: str,
        *,
        freshness: FreshnessTag | str,
        attribution: str,
        stale_after_sec: float = 3600.0,
        extra: dict[str, Any] | None = None,
    ) -> FeedHealthRecord:
        tag = freshness.value if isinstance(freshness, FreshnessTag) else str(freshness).upper()
        rec = FeedHealthRecord(
            feed_id=feed_id,
            freshness=tag,
            attribution=attribution,
            stale_after_sec=stale_after_sec,
            last_success_mono=time.monotonic(),
            last_success_iso=utc_now_iso(),
            last_error="",
            status="ok",
            consecutive_failures=0,
            extra=dict(extra or {}),
        )
        self._records[feed_id] = rec
        return rec

    def record_skipped(
        self,
        feed_id: str,
        *,
        freshness: FreshnessTag | str,
        attribution: str,
        reason: str = "not_configured",
    ) -> FeedHealthRecord:
        tag = freshness.value if isinstance(freshness, FreshnessTag) else str(freshness).upper()
        rec = FeedHealthRecord(
            feed_id=feed_id,
            freshness=tag,
            attribution=attribution,
            status="skipped_unconfigured",
            last_error=reason,
        )
        self._records[feed_id] = rec
        return rec

    def record_failure(
        self,
        feed_id: str,
        *,
        freshness: FreshnessTag | str,
        attribution: str,
        error: str,
        rate_limited: bool = False,
        stale_after_sec: float = 3600.0,
    ) -> FeedHealthRecord:
        tag = freshness.value if isinstance(freshness, FreshnessTag) else str(freshness).upper()
        prev = self._records.get(feed_id)
        rec = FeedHealthRecord(
            feed_id=feed_id,
            freshness=tag,
            attribution=attribution,
            stale_after_sec=stale_after_sec,
            last_success_mono=prev.last_success_mono if prev else None,
            last_success_iso=prev.last_success_iso if prev else None,
            last_error=str(error)[:240],
            status="rate_limited" if rate_limited else "error",
            consecutive_failures=(prev.consecutive_failures + 1) if prev else 1,
        )
        self._records[feed_id] = rec
        return rec

    def snapshot(self) -> list[dict[str, Any]]:
        return [rec.to_dict() for rec in self._records.values()]


feed_health = FeedHealthRegistry()

_CONDITIONAL_CACHE = BoundedTTLMap[str, _ConditionalEntry](512, 300)
_CONDITIONAL_INFLIGHT: dict[str, asyncio.Task[tuple[Any | None, int, bool]]] = {}


def parse_retry_after(header_value: str | None, default_sec: float = 1.0) -> float:
    """Parse HTTP Retry-After header (delta-seconds or HTTP-date) into delay seconds."""
    if not header_value:
        return default_sec
    raw = header_value.strip()
    try:
        return max(0.0, float(raw))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        delta = (dt - datetime.now(UTC)).total_seconds()
        return max(0.0, delta)
    except Exception:  # noqa: BLE001
        return default_sec


def compute_backoff_delay(
    attempt: int,
    *,
    base_sec: float = 1.0,
    cap_sec: float = 30.0,
    retry_after_header: str | None = None,
    jitter_ratio: float = 0.25,
) -> float:
    """Compute exponential backoff + jitter, honoring Retry-After when present."""
    if retry_after_header:
        ra = parse_retry_after(retry_after_header, default_sec=base_sec)
        jitter = ra * random.uniform(0.0, jitter_ratio)
        return ra + jitter
    exp = min(cap_sec, base_sec * (2 ** max(0, attempt)))
    jitter = exp * random.uniform(-jitter_ratio, jitter_ratio)
    return max(0.05, min(cap_sec, exp + jitter))


async def resilient_get(
    client: httpx.AsyncClient,
    url: str,
    *,
    cache_key: str | None = None,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 8.0,
    max_retries: int = 2,
    as_json: bool = True,
    limiter: MinIntervalLimiter | None = None,
) -> tuple[Any | None, int, bool]:
    """Coalesce concurrent requests without sharing across credentials or representations."""
    identity = repr((cache_key, url, sorted((params or {}).items()), sorted((headers or {}).items()), as_json))
    ck = hashlib.sha256(identity.encode()).hexdigest()
    flight_key = f"{id(client)}:{ck}"
    task = _CONDITIONAL_INFLIGHT.get(flight_key)
    if task is None:
        task = asyncio.create_task(_resilient_get(
            client, url, cache_key=ck, params=params, headers=headers, timeout=timeout,
            max_retries=max_retries, as_json=as_json, limiter=limiter,
        ))
        _CONDITIONAL_INFLIGHT[flight_key] = task

        def cleanup(done):
            if _CONDITIONAL_INFLIGHT.get(flight_key) is done:
                _CONDITIONAL_INFLIGHT.pop(flight_key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(cleanup)
    return await asyncio.shield(task)


async def _resilient_get(
    client: httpx.AsyncClient,
    url: str,
    *,
    cache_key: str | None = None,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 8.0,
    max_retries: int = 2,
    as_json: bool = True,
    limiter: MinIntervalLimiter | None = None,
) -> tuple[Any | None, int, bool]:
    """Perform a conditional GET honoring ETag/Last-Modified, 304, Retry-After, and 429 backoff.

    Returns `(payload, status_code, from_not_modified_cache)`.
    """
    ck = cache_key or url
    cached = _CONDITIONAL_CACHE.get(ck)

    if limiter is not None and not limiter.try_acquire():
        if cached is not None:
            return cached.payload, 304, True
        return None, 429, False

    req_headers = dict(headers or {})
    if cached is not None:
        if cached.etag:
            req_headers.setdefault("If-None-Match", cached.etag)
        if cached.last_modified:
            req_headers.setdefault("If-Modified-Since", cached.last_modified)

    last_status = 0
    for attempt in range(max_retries + 1):
        try:
            resp = await client.get(url, params=params, headers=req_headers, timeout=timeout)
            last_status = resp.status_code
            if resp.status_code == 304 and cached is not None:
                cached.fetched_mono = time.monotonic()
                cached.fetched_iso = utc_now_iso()
                _CONDITIONAL_CACHE[ck] = cached
                return cached.payload, 304, True
            if resp.status_code == 429 or 500 <= resp.status_code < 600:
                if attempt < max_retries:
                    delay = compute_backoff_delay(
                        attempt,
                        base_sec=0.5,
                        cap_sec=8.0,
                        retry_after_header=resp.headers.get("Retry-After"),
                    )
                    if delay > 15:
                        return (cached.payload if cached is not None else None), resp.status_code, False
                    await asyncio.sleep(delay)
                    continue
                return (cached.payload if cached is not None else None), resp.status_code, False
            if resp.status_code == 200:
                payload = resp.json() if as_json else resp.text
                _CONDITIONAL_CACHE[ck] = _ConditionalEntry(
                    etag=resp.headers.get("ETag"),
                    last_modified=resp.headers.get("Last-Modified"),
                    payload=payload,
                    fetched_mono=time.monotonic(),
                    fetched_iso=utc_now_iso(),
                )
                return payload, 200, False
            return (cached.payload if cached is not None else None), resp.status_code, False
        except (httpx.HTTPError, ValueError):
            if attempt < max_retries:
                await asyncio.sleep(compute_backoff_delay(attempt, base_sec=0.4, cap_sec=4.0))
                continue
            return (cached.payload if cached is not None else None), last_status, False

    return (cached.payload if cached is not None else None), last_status, False
