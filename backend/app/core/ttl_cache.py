"""Single-flight request coalescing + bounded LRU + stale-while-revalidate TTL cache."""

from __future__ import annotations

import asyncio
import logging
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

T = TypeVar("T")
logger = logging.getLogger(__name__)


class SingleFlightTTLCache:
    """
    Bounded in-memory TTL cache with:
    - Per-key `asyncio.Lock` single-flight deduplication (prevents thundering herd)
    - Stale-while-revalidate: serves cached data immediately when within `stale_window`
      of expiry (or up to `stale_grace` past expiry) while refreshing in the background
    - O(1) LRU eviction bounded by `max_size`
    """

    def __init__(self, max_size: int = 1024, stale_ratio: float = 0.25, stale_grace_s: float = 60.0) -> None:
        self._max_size = max(16, max_size)
        self._stale_ratio = max(0.05, min(0.5, stale_ratio))
        self._stale_grace_s = max(0.0, stale_grace_s)
        # key -> (expires_at, ttl_s, value)
        self._store: OrderedDict[str, tuple[float, float, Any]] = OrderedDict()
        self._locks: dict[str, asyncio.Lock] = {}
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._refreshing: set[str] = set()

    def _get_lock(self, key: str) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    def get(self, key: str) -> Any | None:
        entry = self._store.get(key)
        if entry is None:
            return None
        expires_at, _ttl, value = entry
        if time.monotonic() <= expires_at:
            self._store.move_to_end(key)
            return value
        return None

    def set(self, key: str, value: Any, ttl_s: float) -> None:
        ttl = max(1.0, float(ttl_s))
        self._store[key] = (time.monotonic() + ttl, ttl, value)
        self._store.move_to_end(key)
        while len(self._store) > self._max_size:
            evicted_key, _ = self._store.popitem(last=False)
            if evicted_key not in self._refreshing:
                self._locks.pop(evicted_key, None)

    def _schedule_refresh(self, key: str, ttl_s: float, factory: Callable[[], Awaitable[T]]) -> None:
        if key in self._refreshing:
            return
        self._refreshing.add(key)

        async def _runner() -> None:
            lock = self._get_lock(key)
            try:
                async with lock:
                    val = await factory()
                    if val is not None:
                        self.set(key, val, ttl_s)
            except Exception as exc:  # noqa: BLE001
                logger.debug("SWR background refresh failed for %s: %s", key, exc)
            finally:
                self._refreshing.discard(key)

        task = asyncio.create_task(_runner())
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def get_or_fetch(
        self,
        key: str,
        ttl_s: float,
        factory: Callable[[], Awaitable[T]],
        *,
        stale_grace_s: float | None = None,
    ) -> T:
        now = time.monotonic()
        entry = self._store.get(key)
        grace = self._stale_grace_s if stale_grace_s is None else stale_grace_s

        if entry is not None:
            expires_at, stored_ttl, value = entry
            self._store.move_to_end(key)
            if now <= expires_at:
                # Near expiry -> trigger non-blocking SWR background refresh
                if (expires_at - now) <= stored_ttl * self._stale_ratio:
                    self._schedule_refresh(key, ttl_s, factory)
                return value
            if grace > 0 and now <= expires_at + grace:
                # Within stale grace -> return immediately and refresh in background
                self._schedule_refresh(key, ttl_s, factory)
                return value

        # Cache miss or expired beyond grace -> single-flight per-key lock
        lock = self._get_lock(key)
        async with lock:
            # Double-check after acquiring lock
            now2 = time.monotonic()
            entry2 = self._store.get(key)
            if entry2 is not None and now2 <= entry2[0]:
                self._store.move_to_end(key)
                return entry2[2]

            try:
                val = await factory()
                if val is not None:
                    self.set(key, val, ttl_s)
                return val
            except Exception:
                # Serve stale value as fallback if upstream errors out
                if entry2 is not None:
                    return entry2[2]
                raise

    def clear(self) -> None:
        self._store.clear()
        self._locks.clear()


# Global shared instance for institutional/macro/BMAP/reference feeds
shared_ttl_cache = SingleFlightTTLCache(max_size=2048, stale_ratio=0.25, stale_grace_s=120.0)
