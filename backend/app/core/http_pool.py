"""Shared connection-pooled httpx.AsyncClient factory for zero per-request socket churn."""

from __future__ import annotations

import asyncio
import random
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime

import httpx

_client: httpx.AsyncClient | None = None
_client_loop: asyncio.AbstractEventLoop | None = None

DEFAULT_LIMITS = httpx.Limits(
    max_connections=120,
    max_keepalive_connections=40,
    keepalive_expiry=30.0,
)

DEFAULT_TIMEOUT = httpx.Timeout(
    connect=5.0,
    read=10.0,
    write=10.0,
    pool=5.0,
)

DEFAULT_HEADERS = {
    "User-Agent": "HuseynovlarTerminal/2.1 (+https://terminal.huseynovlar.org)",
    "Accept-Encoding": "gzip, deflate",
}


class PooledHTTPClient(httpx.AsyncClient):
    """Bound concurrent requests and retry safe reads on rate limiting."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self._request_slots = asyncio.Semaphore(16)

    async def send(self, request, *, stream=False, **kwargs):
        for attempt in range(3):
            async with self._request_slots:
                response = await super().send(request, stream=stream, **kwargs)
            if stream or request.method not in {"GET", "HEAD"} or response.status_code != 429 or attempt == 2:
                return response
            retry_after = response.headers.get("Retry-After")
            delay = 0.5 * 2 ** attempt
            if retry_after:
                try:
                    delay = max(delay, float(retry_after))
                except ValueError:
                    try:
                        retry_at = parsedate_to_datetime(retry_after)
                        if retry_at.tzinfo is None:
                            retry_at = retry_at.replace(tzinfo=UTC)
                        delay = max(delay, (retry_at - datetime.now(UTC)).total_seconds())
                    except (ValueError, TypeError, OverflowError):
                        pass
            # Long Retry-After values are returned to the caller instead of retrying early.
            if delay > 15:
                return response
            await response.aclose()
            await asyncio.sleep(delay + random.uniform(0.0, 0.25))
        raise AssertionError("unreachable")


def get_shared_http_client() -> httpx.AsyncClient:
    """Return a shared, keep-alive pooled httpx.AsyncClient bound to the current event loop."""
    global _client, _client_loop
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None

    if _client is not None and not _client.is_closed and _client_loop is loop:
        return _client

    _client = PooledHTTPClient(
        limits=DEFAULT_LIMITS,
        timeout=DEFAULT_TIMEOUT,
        headers=DEFAULT_HEADERS,
        follow_redirects=True,
        trust_env=False,
    )
    _client_loop = loop
    return _client


async def close_shared_http_client() -> None:
    """Cleanly close the shared HTTP connection pool on FastAPI / worker shutdown."""
    global _client, _client_loop
    if _client is not None and not _client.is_closed:
        await _client.aclose()
    _client = None
    _client_loop = None
