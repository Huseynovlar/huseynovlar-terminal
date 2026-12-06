"""Pre-serialized orjson byte cache in Redis (with single-flight anti-stampede).

STRICT ISOLATION RULE:
Use ONLY for shared public / catalog endpoints (`/markets`, `/heatmap`, `/macro`,
`/commodities`, `/bmap` static layers, `/options` catalogs). NEVER cache user-private
or live MT5 trading endpoints in shared keys.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any

from fastapi import Response

from app.core.config import get_settings
from app.core.orjson_response import orjson_dumps_bytes

logger = logging.getLogger(__name__)

_UNSET: Any = object()
_LOCAL_MAX_ENTRIES = 512
_LOCK_GC_THRESHOLD = 1024

_shared_redis: Any | None = None
_shared_redis_failed_until: float = 0.0
_shared_redis_lock: asyncio.Lock | None = None

_inflight_locks: dict[str, asyncio.Lock] = {}
# key -> (expires_at_monotonic, raw_bytes)
_local_raw_cache: OrderedDict[str, tuple[float, bytes]] = OrderedDict()


def _get_inflight_lock(key: str) -> asyncio.Lock:
    lock = _inflight_locks.get(key)
    if lock is None:
        if len(_inflight_locks) >= _LOCK_GC_THRESHOLD:
            stale = [k for k, lk in _inflight_locks.items() if not lk.locked()]
            for k in stale[: len(stale) // 2 + 1]:
                _inflight_locks.pop(k, None)
        lock = asyncio.Lock()
        _inflight_locks[key] = lock
    return lock


def _local_get(key: str) -> bytes | None:
    entry = _local_raw_cache.get(key)
    if entry is None:
        return None
    expires_at, raw = entry
    if time.monotonic() <= expires_at:
        _local_raw_cache.move_to_end(key)
        return raw
    _local_raw_cache.pop(key, None)
    return None


def _local_set(key: str, raw: bytes, ttl_sec: int) -> None:
    if ttl_sec <= 0:
        return
    _local_raw_cache[key] = (time.monotonic() + float(ttl_sec), raw)
    _local_raw_cache.move_to_end(key)
    while len(_local_raw_cache) > _LOCAL_MAX_ENTRIES:
        _local_raw_cache.popitem(last=False)


def clear_local_raw_cache() -> None:
    """Clear in-memory fallback cache (used in tests or manual cache flush)."""
    _local_raw_cache.clear()
    _inflight_locks.clear()


def invalidate_raw_cache_prefix(prefix: str) -> None:
    """Invalidate matching in-memory raw cache keys by prefix (e.g. after catalog mutation)."""
    for k in [key for key in _local_raw_cache if key.startswith(prefix)]:
        _local_raw_cache.pop(k, None)


async def get_shared_raw_cache_redis() -> Any | None:
    """Return a shared binary-mode asyncio Redis client, or None when unavailable/test."""
    global _shared_redis, _shared_redis_failed_until, _shared_redis_lock
    settings = get_settings()
    if settings.environment == "test" or not settings.redis_url:
        return None
    if _shared_redis is not None:
        return _shared_redis
    now = time.monotonic()
    if now < _shared_redis_failed_until:
        return None

    if _shared_redis_lock is None:
        _shared_redis_lock = asyncio.Lock()
    async with _shared_redis_lock:
        if _shared_redis is not None:
            return _shared_redis
        if time.monotonic() < _shared_redis_failed_until:
            return None
        try:
            import redis.asyncio as aioredis

            client = aioredis.from_url(
                settings.redis_url,
                decode_responses=False,
                socket_connect_timeout=1.5,
                socket_timeout=1.5,
            )
            await client.ping()
            _shared_redis = client
            return _shared_redis
        except Exception as exc:  # noqa: BLE001
            _shared_redis_failed_until = time.monotonic() + 30.0
            logger.debug("raw_json_cache: Redis unavailable, using local fallback (%s)", exc)
            return None


async def close_shared_raw_cache_redis() -> None:
    """Close the shared Redis client on application shutdown."""
    global _shared_redis
    client = _shared_redis
    _shared_redis = None
    if client is not None:
        with contextlib.suppress(Exception):
            await client.aclose()


async def _redis_get_bytes(redis: Any, key: str) -> bytes | None:
    try:
        raw = await redis.get(key)
    except Exception as exc:  # noqa: BLE001
        logger.debug("raw_json_cache: redis.get(%s) failed: %s", key, exc)
        return None
    if raw is None:
        return None
    if isinstance(raw, bytes):
        return raw
    if isinstance(raw, bytearray):
        return bytes(raw)
    if isinstance(raw, str):
        return raw.encode("utf-8")
    return None


async def _redis_set_bytes(redis: Any, key: str, raw: bytes, ttl_sec: int) -> None:
    try:
        await redis.set(key, raw, ex=max(1, int(ttl_sec)))
    except Exception as exc:  # noqa: BLE001
        logger.debug("raw_json_cache: redis.set(%s) failed: %s", key, exc)


async def get_or_set_raw_json(
    redis: Any | None,
    key: str,
    ttl_sec: int,
    builder: Callable[[], Awaitable[Any]],
) -> bytes:
    """Fetch pre-serialized orjson UTF-8 bytes from Redis (or build once under single-flight lock)."""
    # 1. Fast path (lock-free read)
    if redis is not None:
        hit = await _redis_get_bytes(redis, key)
        if hit is not None:
            return hit
    else:
        hit = _local_get(key)
        if hit is not None:
            return hit

    # 2. Single-flight anti-stampede lock per key
    lock = _get_inflight_lock(key)
    async with lock:
        # Double-check after acquiring lock
        if redis is not None:
            hit2 = await _redis_get_bytes(redis, key)
            if hit2 is not None:
                return hit2
        else:
            hit2 = _local_get(key)
            if hit2 is not None:
                return hit2

        payload = await builder()
        raw_bytes = bytes(payload) if isinstance(payload, (bytes, bytearray)) else orjson_dumps_bytes(payload)

        if ttl_sec > 0:
            if redis is not None:
                await _redis_set_bytes(redis, key, raw_bytes, ttl_sec)
            else:
                _local_set(key, raw_bytes, ttl_sec)
        return raw_bytes


async def cached_json_response(
    key: str,
    ttl_sec: int,
    builder: Callable[[], Awaitable[Any]],
    *,
    redis: Any | None = _UNSET,
) -> Response:
    """Return FastAPI Response(content=raw_bytes, media_type='application/json') from raw byte cache."""
    client = await get_shared_raw_cache_redis() if redis is _UNSET else redis
    raw_bytes = await get_or_set_raw_json(client, key, ttl_sec, builder)
    return Response(content=raw_bytes, media_type="application/json")
