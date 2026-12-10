from __future__ import annotations

from fastapi import Request


def extract_client_ip(request: Request) -> str:
    """Read the peer address after the ASGI server applies its trusted-proxy policy."""
    if request.client and request.client.host:
        return request.client.host[:64]
    return ""
