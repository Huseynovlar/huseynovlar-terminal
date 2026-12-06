"""Shared connection-pooled httpx.AsyncClient factory with bounded concurrency & 429 Retry-After backoff."""

from __future__ import annotations

import asyncio
import contextlib
import random
from collections.abc import Awaitable, Iterable
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

_REAL_ASYNC_CLIENT = httpx.AsyncClient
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


def get_shared_http_client() -> httpx.AsyncClient:
    """Return a shared, keep-alive pooled httpx.AsyncClient bound to the current event loop."""
    global _client, _client_loop
    # Preserve compatibility with tests that monkey-patch httpx.AsyncClient directly.
    if httpx.AsyncClient is not _REAL_ASYNC_CLIENT:
        return httpx.AsyncClient(
            limits=DEFAULT_LIMITS,
            timeout=DEFAULT_TIMEOUT,
            headers=DEFAULT_HEADERS,
            follow_redirects=True,
        )

    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None

    if _client is not None and not _client.is_closed and _client_loop is loop:
        return _client

    _client = httpx.AsyncClient(
        limits=DEFAULT_LIMITS,
        timeout=DEFAULT_TIMEOUT,
        headers=DEFAULT_HEADERS,
        follow_redirects=True,
    )
    _client_loop = loop
    return _client


async def close_shared_http_client() -> None:
    """Cleanly close the shared HTTP connection pool on FastAPI / worker shutdown."""
    global _client, _client_loop
    client = _client
    client_loop = _client_loop
    _client = None
    _client_loop = None
    if client is None or client.is_closed:
        return
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None
    if client_loop is not None and (client_loop.is_closed() or client_loop is not current_loop):
        return
    with contextlib.suppress(RuntimeError):
        await client.aclose()


def parse_retry_after_seconds(header_value: str | None, default_sec: float = 1.0, cap_sec: float = 300.0) -> float:
    """Parse HTTP Retry-After header (delta-seconds or HTTP-date) into bounded delay seconds."""
    if not header_value:
        return default_sec
    raw = str(header_value).strip()
    if not raw:
        return default_sec
    try:
        return max(0.0, min(cap_sec, float(raw)))
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        delta = (dt - datetime.now(UTC)).total_seconds()
        return max(0.0, min(cap_sec, delta))
    except Exception:  # noqa: BLE001
        return default_sec


def compute_jittered_backoff(
    attempt: int,
    *,
    base_sec: float = 0.5,
    cap_sec: float = 10.0,
    retry_after_header: str | None = None,
    jitter_ratio: float = 0.25,
) -> float:
    """Compute jittered exponential backoff delay, honoring Retry-After when present."""
    if retry_after_header:
        ra = parse_retry_after_seconds(retry_after_header, default_sec=base_sec, cap_sec=cap_sec)
        jitter = ra * random.uniform(0.0, jitter_ratio)
        return min(cap_sec, ra + jitter)
    exp = min(cap_sec, base_sec * (2 ** max(0, attempt)))
    jitter = exp * random.uniform(-jitter_ratio, jitter_ratio)
    return max(0.05, min(cap_sec, exp + jitter))


async def get_with_retry(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    params: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float | httpx.Timeout | None = None,
    max_retries: int = 2,
    base_delay: float = 0.5,
    cap_delay: float = 8.0,
    retry_statuses: tuple[int, ...] = (429, 500, 502, 503, 504),
    follow_redirects: bool | None = None,
) -> httpx.Response:
    """Perform a pooled HTTP GET honoring HTTP 429 + Retry-After + jittered exponential backoff."""
    http = client or get_shared_http_client()
    req_kwargs: dict[str, Any] = {}
    if params is not None:
        req_kwargs["params"] = params
    if headers is not None:
        req_kwargs["headers"] = headers
    if timeout is not None and isinstance(http, _REAL_ASYNC_CLIENT):
        req_kwargs["timeout"] = timeout
    if follow_redirects is not None and isinstance(http, _REAL_ASYNC_CLIENT):
        req_kwargs["follow_redirects"] = follow_redirects

    last_exc: Exception | None = None
    for attempt in range(max_retries + 1):
        try:
            resp = await http.get(url, **req_kwargs)
            status_code = getattr(resp, "status_code", 200)
            if status_code in retry_statuses and attempt < max_retries:
                resp_headers = getattr(resp, "headers", None) or {}
                ra_hdr = resp_headers.get("Retry-After") if hasattr(resp_headers, "get") else None
                delay = compute_jittered_backoff(
                    attempt,
                    base_sec=base_delay,
                    cap_sec=cap_delay,
                    retry_after_header=ra_hdr,
                )
                await asyncio.sleep(delay)
                continue
            return resp
        except httpx.HTTPError as exc:
            last_exc = exc
            if attempt < max_retries:
                await asyncio.sleep(compute_jittered_backoff(attempt, base_sec=base_delay, cap_sec=cap_delay))
                continue
            raise
    if last_exc is not None:
        raise last_exc
    raise RuntimeError(f"Unreachable retry loop exit for {url}")


async def gather_bounded[T](
    awaitables: Iterable[Awaitable[T]],
    *,
    limit: int = 6,
    return_exceptions: bool = True,
) -> list[T | BaseException]:
    """Run awaitables concurrently bounded by an explicit asyncio.Semaphore."""
    sem = asyncio.Semaphore(max(1, int(limit)))

    async def _wrapped(aw: Awaitable[T]) -> T:
        async with sem:
            return await aw

    return list(await asyncio.gather(*(_wrapped(a) for a in awaitables), return_exceptions=return_exceptions))

