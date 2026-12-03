"""Shared connection-pooled httpx.AsyncClient factory for zero per-request socket churn."""

from __future__ import annotations

import asyncio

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


def get_shared_http_client() -> httpx.AsyncClient:
    """Return a shared, keep-alive pooled httpx.AsyncClient bound to the current event loop."""
    global _client, _client_loop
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
    if _client is not None and not _client.is_closed:
        await _client.aclose()
    _client = None
    _client_loop = None
