"""Bound recovery requests on the direct Bridge port as well as behind the proxy."""

from collections import OrderedDict
from time import monotonic

from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse


class HistoryIngressLimits:
    def __init__(self, app):
        self.app = app
        self.clients = OrderedDict()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/v1/ingest/history-sync/"):
            return await self.app(scope, receive, send)
        peer = (scope.get("client") or ("unknown",))[0]
        now = monotonic()
        tokens, previous = self.clients.pop(peer, (40, now))
        tokens = min(40, tokens + (now - previous) * 20)
        self.clients[peer] = (max(0, tokens - 1) if tokens >= 1 else tokens, now)
        if len(self.clients) > 1024:
            self.clients.popitem(last=False)
        if tokens < 1:
            return await JSONResponse({"detail": "History backpressure"}, 429, headers={"Retry-After": "1"})(
                scope, receive, send
            )
        limit = 4 * 1024 * 1024
        size = 0

        async def bounded_receive():
            nonlocal size
            message = await receive()
            size += len(message.get("body", b""))
            if size > limit:
                raise HTTPException(413, "History request too large")
            return message

        return await self.app(scope, bounded_receive, send)
