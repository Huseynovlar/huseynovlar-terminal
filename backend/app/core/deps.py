from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.crypto import hash_api_key
from app.core.database import get_db
from app.core.security import decode_token
from app.db.models import AuditLog, PersonalApiToken, TradingAccount, User, UserSession


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def detect_client_type(request: Request | None) -> str:
    if request is None:
        return "Сайт"
    platform = (request.headers.get("X-Client-Platform") or "").strip().lower()
    if platform in {"tauri-desktop", "desktop", "app"}:
        return "Приложение"
    return "Сайт"


async def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> User:
    token: str | None = None
    expected_type = "access"

    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
        expected_type = "access"
    elif "ht_access_token" in request.cookies and request.cookies.get("ht_access_token"):
        token = request.cookies.get("ht_access_token")
        expected_type = "access"
    elif request.query_params.get("dl_token"):
        if request.method.upper() not in {"GET", "HEAD", "OPTIONS"}:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Download token is restricted to GET/HEAD requests",
            )
        req_path = (request.url.path or "").lower()
        allowed_dl_markers = (
            "/files/",
            "/downloads/",
            "/statement.",
            "/pdf",
            "/bridge.set",
            "/bridge-set",
            "/export",
            ".csv",
            ".xlsx",
        )
        if not any(marker in req_path for marker in allowed_dl_markers):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Download token is restricted to download endpoints",
            )
        token = request.query_params.get("dl_token")
        expected_type = "download"

    if not token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")

    # Section 6: Personal Read-Only API Token (htro_*)
    if token.startswith("htro_"):
        if request.method.upper() not in {"GET", "HEAD", "OPTIONS"}:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Read-Only API token is restricted to GET/HEAD requests",
            )
        digest = hash_api_key(token)
        pat = (
            await db.execute(
                select(PersonalApiToken).where(
                    PersonalApiToken.token_hash == digest,
                    PersonalApiToken.is_revoked.is_(False),
                )
            )
        ).scalar_one_or_none()
        if not pat:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or revoked API token")
        user = await db.get(User, pat.user_id)
        if not user or not user.is_active:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User inactive or not found")
        pat.last_used_at = datetime.now(UTC)
        await db.flush()
        request.state.current_sid = None
        request.state.is_read_only_token = True
        return user

    try:
        payload = decode_token(token, settings, expected_type=expected_type)
        if expected_type == "download" and payload.get("purpose") != "download":
            raise jwt.InvalidTokenError("Invalid download token purpose")
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or expired token") from exc

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token subject")

    session_id = payload.get("sid")
    if session_id:
        session = await db.get(UserSession, session_id)
        if not session or session.user_id != user_id or session.revoked:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session revoked or invalid")
        if _as_utc(session.expires_at) <= datetime.now(UTC):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session expired")

    user = await db.get(User, user_id)
    if not user or not user.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User inactive or not found")

    request.state.current_sid = session_id
    return user


async def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != "ADMIN":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin privileges required")
    return user


async def require_operator(user: User = Depends(get_current_user)) -> User:
    if user.role not in {"ADMIN", "OPERATOR"}:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Operator or Admin privileges required")
    return user


async def verify_account_api_key(
    x_account_api_key: str | None = Header(default=None, alias="X-Account-Api-Key"),
    db: AsyncSession = Depends(get_db),
) -> TradingAccount:
    """Fail-closed authentication for MT5 ExnessPanelBridge.mq5 ingestion endpoints."""
    if not x_account_api_key:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing X-Account-Api-Key")

    digest = hash_api_key(x_account_api_key.strip())
    result = await db.execute(
        select(TradingAccount).where(TradingAccount.api_key_hash == digest, TradingAccount.is_active.is_(True))
    )
    account = result.scalar_one_or_none()
    if not account:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid account API key")
    return account


async def record_audit(
    db: AsyncSession,
    *,
    action: str,
    user_id: str | None = None,
    user_name: str = "",
    resource_type: str = "",
    resource_id: str = "",
    ip_address: str = "",
    details: dict[str, Any] | None = None,
    diff_json: dict[str, Any] | None = None,
    verification_method: str = "Password",
    status: str = "Успешно",
    client_type: str | None = None,
    request: Request | None = None,
) -> None:
    resolved_user_name = user_name
    if not resolved_user_name and user_id:
        u = await db.get(User, user_id)
        if u:
            resolved_user_name = u.display_name or u.username

    resolved_client_type = client_type or detect_client_type(request)
    if request is not None and not verification_method:
        verification_method = request.headers.get("X-Verification-Method") or "Password"

    db.add(
        AuditLog(
            user_id=user_id,
            user_name=resolved_user_name,
            action=action,
            resource_type=resource_type,
            resource_id=resource_id,
            verification_method=verification_method,
            status=status,
            client_type=resolved_client_type,
            ip_address=ip_address,
            details=details or {},
            diff_json=diff_json or {},
        )
    )

    if action.startswith(("auth.", "2fa.", "security.", "kill_switch.")):
        try:
            import asyncio

            from app.core.ws_hub import ws_hub

            loop = asyncio.get_running_loop()
            loop.create_task(
                ws_hub.broadcast_entity_changed(
                    "login_history",
                    "created",
                    {
                        "action": action,
                        "user_id": user_id,
                        "user_name": resolved_user_name,
                        "verification_method": verification_method,
                        "status": status,
                    },
                )
            )
        except Exception:
            pass

