from __future__ import annotations

import logging
import re
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware

from app.core.capitalcom_feed import capitalcom_manager
from app.core.config import get_settings
from app.core.database import build_engine
from app.core.equity_ws_bridge import equity_ws_bridge
from app.core.http_pool import close_shared_http_client
from app.core.market_ws_hub import market_ws_hub
from app.core.module_registry import ModuleSpec, register_modules
from app.core.orjson_response import TerminalORJSONResponse
from app.core.watchdog import mt5_watchdog
from app.core.ws_hub import ws_hub
from app.db import models as _models  # noqa: F401
from app.db.schema_sync import reconcile_schema
from app.modules.accounts.router import router as accounts_router
from app.modules.analytics.router import router as analytics_router
from app.modules.assets.router import router as assets_router
from app.modules.audit.router import router as audit_router
from app.modules.auth.router import router as auth_router
from app.modules.balance_ledger.router import router as balance_ledger_router
from app.modules.charts.router import router as charts_router
from app.modules.files.router import router as files_router
from app.modules.ingest.router import router as ingest_router
from app.modules.institutional.router import router as institutional_router
from app.modules.intelligence.router import router as intelligence_router
from app.modules.mt5_feed.router import router as mt5_feed_router
from app.modules.ops.docker_drop import router as docker_drop_router
from app.modules.ops.router import router as ops_router
from app.modules.ops.router import serve_tool_download
from app.modules.options.router import router as options_router
from app.modules.pro_analytics.router import router as pro_analytics_router
from app.modules.pro_tools.router import calculators_presets_router
from app.modules.pro_tools.router import router as pro_tools_router
from app.modules.profile.router import router as profile_router
from app.modules.quant_lab.router import router as quant_lab_router
from app.modules.research.router import router as research_router
from app.modules.search.router import router as search_router
from app.modules.stat_arb.router import router as stat_arb_router
from app.modules.users.router import router as users_router
from app.modules.wiki.router import router as wiki_router

logger = logging.getLogger(__name__)
SLOW_ENDPOINT_WARN_MS = 300.0

_SENSITIVE_QUERY_RE = re.compile(
    r"([?&](?:api_key|token|dl_token|access_token|drop_token|refresh_token|secret|password|key)=)([^&\s\"']+)",
    re.IGNORECASE,
)
_SENSITIVE_HEADER_RE = re.compile(
    r"((?:Authorization:\s*Bearer|X-Account-Api-Key:|X-Drop-Token:)\s*)([^\s,\"']+)",
    re.IGNORECASE,
)
_REDACTED = "***REDACTED***"


def redact_sensitive_text(text: str) -> str:
    """Mask sensitive query parameters (api_key, token, etc.) and auth headers in log text."""
    if not text:
        return text
    masked = _SENSITIVE_QUERY_RE.sub(rf"\1{_REDACTED}", text)
    masked = _SENSITIVE_HEADER_RE.sub(rf"\1{_REDACTED}", masked)
    return masked


class SecretQueryRedactionFilter(logging.Filter):
    """Logging filter that redacts API keys & tokens in uvicorn access logs and app logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_sensitive_text(record.msg)
        args = record.args
        if isinstance(args, tuple):
            record.args = tuple(
                redact_sensitive_text(a) if isinstance(a, str) else a for a in args
            )
        elif isinstance(args, dict):
            record.args = {
                k: (redact_sensitive_text(v) if isinstance(v, str) else v)
                for k, v in args.items()
            }
        elif isinstance(args, str):
            record.args = redact_sensitive_text(args)
        return True


def install_secret_log_redaction() -> None:
    """Attach SecretQueryRedactionFilter idempotently to uvicorn and root loggers + handlers."""
    target_names = ("", "uvicorn", "uvicorn.access", "uvicorn.error")
    for name in target_names:
        target_logger = logging.getLogger(name)
        if not any(isinstance(f, SecretQueryRedactionFilter) for f in target_logger.filters):
            target_logger.addFilter(SecretQueryRedactionFilter())
        for handler in target_logger.handlers:
            if not any(isinstance(f, SecretQueryRedactionFilter) for f in handler.filters):
                handler.addFilter(SecretQueryRedactionFilter())


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    import asyncio
    import contextlib

    from app.modules.analytics.external_sync_service import run_hourly_external_sync_loop

    install_secret_log_redaction()
    settings = get_settings()
    settings.validate_production_secrets()
    ext_sync_stop = asyncio.Event()
    ext_sync_task: asyncio.Task[None] | None = None
    pilot_task: asyncio.Task[None] | None = None
    if settings.environment != "test":
        engine = build_engine(settings.database_url)
        try:
            await reconcile_schema(engine)
        finally:
            await engine.dispose()
        await ws_hub.start_redis_bridge(settings.redis_url)
        from app.core.market_control_plane import market_control_plane
        from app.modules.mt5_feed.router import mt5_feed_manager

        mt5_feed_manager.bind_control_plane()
        await market_control_plane.start(settings.redis_url, role="backend")
        await ws_hub.broadcast(
            "app.frontend_updated",
            {"version": settings.app_version, "ts": __import__("time").time()},
        )
        await market_ws_hub.start(settings)
        await capitalcom_manager.start(settings)
        await equity_ws_bridge.start(settings)
        await mt5_watchdog.start(settings)
        ext_sync_task = asyncio.create_task(run_hourly_external_sync_loop(ext_sync_stop))
        if settings.mt5_monitor_enabled:
            from app.modules.mt5_monitor.ingress import watch_trusted_real

            pilot_task = asyncio.create_task(watch_trusted_real(settings))
    try:
        yield
    finally:
        from app.modules.institutional.bmap_service import stop_maritime_ingestor
        from app.modules.institutional.onchain_feeds import stop_onchain_streams
        from app.modules.intelligence.free_news_feeds import stop_news_live_streams

        ext_sync_stop.set()
        if pilot_task is not None:
            pilot_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await pilot_task
        if ext_sync_task is not None:
            ext_sync_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await ext_sync_task
        await stop_maritime_ingestor()
        await stop_news_live_streams()
        await stop_onchain_streams()
        if settings.environment != "test":
            from app.core.market_control_plane import market_control_plane

            await mt5_watchdog.stop()
            await equity_ws_bridge.stop()
            await capitalcom_manager.stop()
            await market_ws_hub.stop()
            await market_control_plane.stop()
            await ws_hub.stop_redis_bridge()
        from app.core.raw_json_cache import close_shared_raw_cache_redis

        await close_shared_raw_cache_redis()
        await close_shared_http_client()


def create_app() -> FastAPI:
    install_secret_log_redaction()
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        docs_url="/api/docs" if settings.environment != "production" else None,
        redoc_url=None,
        default_response_class=TerminalORJSONResponse,
        lifespan=_lifespan,
    )

    is_prod = (settings.environment or "").strip().lower() == "production"
    cors_origins = [
        settings.terminal_origin,
        "tauri://localhost",
        "https://tauri.localhost",
        "http://tauri.localhost",
    ]
    if not is_prod:
        cors_origins.extend(["http://localhost:3000", "http://127.0.0.1:3000"])

    from app.modules.balance_ledger.ingress_limits import HistoryIngressLimits

    app.add_middleware(HistoryIngressLimits)
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Authorization",
            "Content-Type",
            "Accept",
            "X-Requested-With",
            "X-Account-Api-Key",
            "X-Drop-Token",
            "X-Refresh-Token",
            "X-Desktop-Timestamp",
            "X-Desktop-Signature",
            "X-Desktop-Device-Id",
        ],
    )

    @app.middleware("http")
    async def process_time_observability(request, call_next):
        """Attach X-Process-Time-Ms and HTTP security headers on responses."""
        path = request.url.path or "/"
        started = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        content_type = (response.headers.get("content-type") or "").lower()
        is_stream = (
            "text/event-stream" in content_type
            or path.startswith("/ws/")
            or path.startswith("/api/v1/ws/")
        )
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        if is_prod:
            response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        if not is_stream:
            response.headers["X-Process-Time-Ms"] = f"{elapsed_ms:.2f}"
            if elapsed_ms > SLOW_ENDPOINT_WARN_MS:
                logger.warning(
                    "slow_endpoint method=%s path=%s status=%s duration_ms=%.2f",
                    request.method,
                    path,
                    response.status_code,
                    elapsed_ms,
                )
        return response

    register_modules(
        app,
        [
            ModuleSpec("auth", auth_router),
            ModuleSpec("users", users_router),
            ModuleSpec("profile", profile_router),
            ModuleSpec("assets", assets_router),
            ModuleSpec("accounts", accounts_router),
            ModuleSpec("balance-ledger", balance_ledger_router),
            ModuleSpec("audit", audit_router),
            ModuleSpec("files", files_router),
            ModuleSpec("ingest", ingest_router),
            ModuleSpec("mt5-feed", mt5_feed_router),
            ModuleSpec("mt5-feed-root", mt5_feed_router, prefix=""),
            ModuleSpec("charts", charts_router),
            ModuleSpec("analytics", analytics_router),
            ModuleSpec("institutional", institutional_router),
            ModuleSpec("stat-arb", stat_arb_router),
            ModuleSpec("intelligence", intelligence_router),
            ModuleSpec("ops", ops_router),
            ModuleSpec("docker-drop", docker_drop_router),
            ModuleSpec("pro-tools", pro_tools_router),
            ModuleSpec("calculators-presets", calculators_presets_router),
            ModuleSpec("pro-analytics", pro_analytics_router),
            ModuleSpec("quant-lab", quant_lab_router),
            ModuleSpec("research", research_router),
            ModuleSpec("options", options_router),
            ModuleSpec("search", search_router),
            ModuleSpec("wiki", wiki_router),
        ],
    )

    @app.middleware("http")
    async def desktop_signature_guard(request, call_next):
        """Enforce Tauri Desktop client signature when REQUIRE_DESKTOP_APP_SIGNATURE=true (Chunk 6 §2)."""
        if settings.require_desktop_app_signature:
            path = request.url.path or "/"
            exempt_prefixes = (
                "/downloads/",
                "/healthz",
                "/version.json",
                "/.well-known/",
                "/api/v1/pro/releases/",
                "/api/v1/ingest/",
                "/ws/mt5-feed",
                "/api/v1/ws/mt5-feed",
            )
            if not any(path.startswith(prefix) for prefix in exempt_prefixes):
                import hashlib
                import hmac
                import time

                from fastapi.responses import JSONResponse

                platform = request.headers.get("X-Client-Platform", "").strip()
                app_ver = request.headers.get("X-App-Version", "").strip()
                ts_raw = request.headers.get("X-App-Timestamp", "").strip()
                sig = request.headers.get("X-App-Signature", "").strip()

                valid = False
                if platform == "tauri-desktop" and app_ver and ts_raw and sig:
                    try:
                        ts_val = int(ts_raw)
                        if abs(int(time.time()) - ts_val) <= 300:
                            secret = settings.desktop_app_signature_secret.encode("utf-8")
                            for candidate_path in (path, "/api/v1"):
                                payload = f"tauri-desktop:{app_ver}:{ts_raw}:{candidate_path}".encode()
                                expected = hmac.new(secret, payload, hashlib.sha256).hexdigest()
                                if hmac.compare_digest(expected, sig):
                                    valid = True
                                    break
                    except ValueError:
                        valid = False

                if not valid:
                    return JSONResponse(
                        status_code=403,
                        content={
                            "detail": "Доступ разрешён только из десктопного приложения Huseynovlar Terminal.",
                            "code": "desktop_app_required",
                        },
                    )
        return await call_next(request)

    @app.get("/.well-known/apple-app-site-association", tags=["system"])
    async def apple_app_site_association():
        """Apple Associated Domains manifest for Apple Passwords & 2FA AutoFill (Post-Fix 3 §5.2)."""
        from fastapi.responses import JSONResponse

        return JSONResponse(
            content={
                "webcredentials": {
                    "apps": ["com.huseynovlar.terminal"],
                }
            },
            headers={"Cache-Control": "public, max-age=3600"},
        )

    import os as _os
    from datetime import UTC as _UTC
    from datetime import datetime as _dt

    _boot_build_id = (
        _os.getenv("FRONTEND_BUILD_ID", "").strip()
        or f"{settings.app_version}-{int(_dt.now(_UTC).timestamp())}"
    )
    _boot_built_at = _dt.now(_UTC).isoformat()

    @app.get("/version.json", tags=["system"])
    async def frontend_version_manifest():
        """Uncached frontend build_id manifest for automatic UI update banner (Post-Fix 3 §6)."""
        import json as _json
        from pathlib import Path

        from fastapi.responses import JSONResponse

        for candidate in (Path("/app/frontend/dist/version.json"), Path("/usr/share/nginx/html/version.json")):
            if candidate.is_file():
                try:
                    data = _json.loads(candidate.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and data.get("build_id"):
                        return JSONResponse(
                            content=data,
                            headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
                        )
                except Exception:
                    pass
        return JSONResponse(
            content={"build_id": _boot_build_id, "built_at": _boot_built_at, "version": settings.app_version},
            headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
        )

    @app.get("/downloads/tools/{filename}", tags=["tools"])
    async def public_tools_download(filename: str):
        """Serve standalone mt5-watchdog & docker-drop installers inside NetBird VPN."""
        return serve_tool_download(filename)

    @app.get("/downloads/{filename}", tags=["releases"])
    async def public_release_download(filename: str):
        """Direct hosting of desktop installers (.pkg/.exe/.AppImage/.deb), latest.json, .sig, changelog.json."""
        import json as _json
        from pathlib import Path

        from fastapi import HTTPException
        from fastapi.responses import FileResponse, JSONResponse

        safe_name = Path(filename).name
        if safe_name != filename or ".." in filename or "/" in filename:
            raise HTTPException(status_code=400, detail="Invalid filename")

        if safe_name.lower().endswith(".dmg"):
            raise HTTPException(status_code=404, detail="macOS .dmg installer is discontinued; use the .pkg installer")

        base_dir = Path(settings.desktop_releases_dir)
        target = base_dir / safe_name
        if target.is_file():
            if safe_name == "latest.json":
                try:
                    payload = _json.loads(target.read_text(encoding="utf-8"))
                    if isinstance(payload, dict):
                        downloads = payload.get("downloads")
                        if isinstance(downloads, dict):
                            downloads.pop("macos_dmg", None)
                        return JSONResponse(
                            content=payload,
                            headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
                        )
                except Exception:
                    pass
            is_json = safe_name.endswith(".json")
            headers = {} if is_json else {"Content-Disposition": f'attachment; filename="{safe_name}"'}
            return FileResponse(path=str(target), filename=safe_name, headers=headers)

        if safe_name == "latest.json":
            from app.modules.pro_tools.router import get_desktop_latest_release

            return JSONResponse(
                content=await get_desktop_latest_release(),
                headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
            )
        if safe_name == "changelog.json":
            from app.modules.pro_tools.router import get_desktop_changelog

            return JSONResponse(
                content=await get_desktop_changelog(),
                headers={"Cache-Control": "no-store, no-cache, must-revalidate"},
            )

        raise HTTPException(status_code=404, detail="Release artifact not found")

    @app.get("/healthz", tags=["system"])
    async def healthz() -> dict[str, str]:
        return {"status": "ok", "service": "terminal-backend", "version": settings.app_version}

    return app


app = create_app()
