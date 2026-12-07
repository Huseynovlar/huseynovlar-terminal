"""Dedicated long-lived Market Data Ingest ASGI service (`terminal-market-ingest`).

Decouples the MT5 Feeder WebSocket ingest plane from ordinary `terminal-backend` /
`terminal-frontend` deployments (Spec Section 10 — P1):
- Exposes `/ws/mt5-feed`, `/api/v1/ws/mt5-feed`, `/api/v1/mt5-feed/status`, `/healthz`, `/readyz`.
- Preserves existing X-MT5-Feeder-Key auth, single-publisher stream_epoch fencing, and
  secret query/header log redaction.
- Publishes live ticks into Redis Pub/Sub via `ws_hub` so `terminal-backend` and all
  connected clients receive continuous live quotes across backend restarts.
- Supports readiness probes (`/readyz` -> 503 while draining) and graceful WS draining
  on SIGTERM (`1001 Going Away`).
"""

from __future__ import annotations

import contextlib
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.responses import JSONResponse

from app.core.config import get_settings
from app.core.market_control_plane import market_control_plane
from app.core.orjson_response import TerminalORJSONResponse
from app.core.ws_hub import ws_hub
from app.main import install_secret_log_redaction
from app.modules.mt5_feed.router import mt5_feed_manager
from app.modules.mt5_feed.router import router as mt5_feed_router

logger = logging.getLogger(__name__)


def create_ingest_app() -> FastAPI:
    install_secret_log_redaction()
    settings = get_settings()
    state = {"ready": False, "draining": False}

    @asynccontextmanager
    async def _lifespan(_app: FastAPI):
        install_secret_log_redaction()
        cfg = get_settings()
        mt5_feed_manager.bind_control_plane()
        if cfg.environment != "test":
            await ws_hub.start_redis_bridge(cfg.redis_url)
            await market_control_plane.start(cfg.redis_url, role="ingest")
        state["ready"] = True
        state["draining"] = False
        try:
            yield
        finally:
            state["draining"] = True
            state["ready"] = False
            # Graceful connection draining: signal feeder to reconnect cleanly without ping-timeout stall
            ws = mt5_feed_manager._ws
            if ws is not None:
                with contextlib.suppress(Exception):
                    await ws.close(code=1001, reason="Ingest service draining")
            if cfg.environment != "test":
                await market_control_plane.stop()
                await ws_hub.stop_redis_bridge()

    app = FastAPI(
        title=f"{settings.app_name} — Market Ingest",
        version=settings.app_version,
        docs_url=None,
        redoc_url=None,
        default_response_class=TerminalORJSONResponse,
        lifespan=_lifespan,
    )

    app.include_router(mt5_feed_router, prefix="/api/v1")
    app.include_router(mt5_feed_router, prefix="")

    @app.get("/healthz", tags=["system"])
    async def healthz() -> dict[str, object]:
        return {
            "status": "ok",
            "service": "terminal-market-ingest",
            "version": settings.app_version,
            "feeder_connected": mt5_feed_manager.is_connected(),
            "draining": state["draining"],
        }

    @app.get("/readyz", tags=["system"])
    async def readyz() -> JSONResponse:
        if state["ready"] and not state["draining"]:
            return JSONResponse(
                status_code=200,
                content={
                    "status": "ready",
                    "service": "terminal-market-ingest",
                    "feeder_connected": mt5_feed_manager.is_connected(),
                },
            )
        return JSONResponse(
            status_code=503,
            content={"status": "draining" if state["draining"] else "starting"},
        )

    @app.get("/api/v1/mt5-feed/status", tags=["system"])
    async def ingest_status() -> dict[str, object]:
        return mt5_feed_manager.get_status()

    @app.get("/metrics", tags=["system"])
    async def prometheus_metrics():
        from fastapi.responses import PlainTextResponse

        return PlainTextResponse(
            content=mt5_feed_manager.render_prometheus_metrics(),
            media_type="text/plain; version=0.0.4; charset=utf-8",
        )

    return app


app = create_ingest_app()
