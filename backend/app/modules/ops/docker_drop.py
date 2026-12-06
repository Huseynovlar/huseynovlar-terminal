from __future__ import annotations

import base64
import contextlib
import hashlib
import secrets
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.crypto import decrypt_secret, encrypt_secret, hash_api_key
from app.core.database import get_db, get_session_factory
from app.core.deps import record_audit, require_admin
from app.core.ip_utils import extract_client_ip
from app.core.security import verify_totp_code
from app.core.ws_hub import ws_hub
from app.db.models import DockerContainer, TradingAccount, User

router = APIRouter(tags=["docker-drop"])

ALLOWED_DROP_EXTENSIONS = {".ex5", ".mq5", ".mqh", ".set", ".csv", ".txt", ".json"}
FORBIDDEN_DROP_EXTENSIONS = {".sh", ".py", ".exe", ".dll", ".so", ".bat", ".cmd", ".ps1", ".msi"}
MAX_DROP_FILE_BYTES = 25 * 1024 * 1024  # 25 MB
DEPLOY_SESSION_TTL_SEC = 300  # 5 minutes

# Deploy session cache: user_id -> expiry monotonic ts
_deploy_sessions: dict[str, float] = {}


def _validate_drop_filename(filename: str) -> str:
    clean = (filename or "").strip()
    if not clean or ".." in clean or "/" in clean or "\\" in clean or "\x00" in clean:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Недопустимое имя файла (path traversal запрещён)"
        )
    ext = Path(clean).suffix.lower()
    if ext in FORBIDDEN_DROP_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Исполняемые файлы ({ext}) строго запрещены в Docker Drop",
        )
    if ext not in ALLOWED_DROP_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Неподдерживаемое расширение '{ext}'. Разрешены: {', '.join(sorted(ALLOWED_DROP_EXTENSIONS))}",
        )
    return clean


def _verify_deploy_2fa(user: User, settings: Settings, totp_code: str | None) -> str:
    """Enforce 2FA with 5-minute Deploy Session window for Admin Docker Drop operations."""
    from app.modules.auth.router import has_valid_biometric_2fa

    now_mono = time.monotonic()
    if not user.totp_enabled:
        return "Password"
    exp = _deploy_sessions.get(user.id, 0.0)
    if exp > now_mono:
        return "2FA TOTP"
    if not totp_code:
        if has_valid_biometric_2fa(user.id):
            _deploy_sessions[user.id] = now_mono + DEPLOY_SESSION_TTL_SEC
            return "Touch ID"
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Требуется подтверждение 2FA (Deploy Session)"
        )
    secret = decrypt_secret(user.totp_secret_enc or "", settings.vault_master_key)
    if not verify_totp_code(secret, totp_code):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Неверный код 2FA")
    _deploy_sessions[user.id] = now_mono + DEPLOY_SESSION_TTL_SEC
    return "2FA TOTP"


class DockerDropHub:
    """Manages isolated per-container WebSocket connections and ephemeral TTL queues."""

    def __init__(self) -> None:
        self._connections: dict[str, WebSocket] = {}
        self._pending_files: dict[str, list[dict[str, Any]]] = {}
        self._active_snippets: dict[str, list[dict[str, Any]]] = {}

    def is_connected(self, container_id: str) -> bool:
        return container_id in self._connections

    def connected_ids(self) -> set[str]:
        return set(self._connections.keys())

    def _prune_snippets(self, container_id: str) -> list[dict[str, Any]]:
        now = time.time()
        items = [s for s in self._active_snippets.get(container_id, []) if s.get("expires_at_ts", 0) > now]
        self._active_snippets[container_id] = items
        return items

    async def register(self, container_id: str, ws: WebSocket) -> None:
        old = self._connections.get(container_id)
        if old is not None and old is not ws:
            with contextlib.suppress(Exception):
                await old.close()
        self._connections[container_id] = ws
        await ws_hub.broadcast("drop.status", {"container_id": container_id, "connected": True})

        # Deliver queued files & active snippets on reconnect
        queued_files = self._pending_files.pop(container_id, [])
        for fitem in queued_files:
            await ws.send_json({"type": "drop.file", "data": fitem})
        for sitem in self._prune_snippets(container_id):
            await ws.send_json({"type": "drop.snippet", "data": sitem})

    async def unregister(self, container_id: str, ws: WebSocket) -> None:
        if self._connections.get(container_id) is ws:
            self._connections.pop(container_id, None)
            await ws_hub.broadcast("drop.status", {"container_id": container_id, "connected": False})

    async def push_file(self, container_id: str, file_payload: dict[str, Any]) -> bool:
        ws = self._connections.get(container_id)
        if ws is not None:
            try:
                await ws.send_json({"type": "drop.file", "data": file_payload})
                return True
            except Exception:
                self._connections.pop(container_id, None)
        self._pending_files.setdefault(container_id, []).append(file_payload)
        self._pending_files[container_id] = self._pending_files[container_id][-20:]
        return False

    async def push_snippets(self, container_id: str, snippets: list[dict[str, Any]]) -> bool:
        self._prune_snippets(container_id)
        self._active_snippets.setdefault(container_id, []).extend(snippets)
        self._active_snippets[container_id] = self._active_snippets[container_id][-30:]
        ws = self._connections.get(container_id)
        if ws is not None:
            try:
                for s in snippets:
                    await ws.send_json({"type": "drop.snippet", "data": s})
                return True
            except Exception:
                self._connections.pop(container_id, None)
        return False

    async def purge_snippets(self, container_id: str) -> None:
        self._active_snippets.pop(container_id, None)
        ws = self._connections.get(container_id)
        if ws is not None:
            with contextlib.suppress(Exception):
                await ws.send_json({"type": "drop.purge", "container_id": container_id})


docker_drop_hub = DockerDropHub()


async def _resolve_container(db: AsyncSession, id_or_name: str) -> DockerContainer:
    row = (
        await db.execute(
            select(DockerContainer).where(
                (DockerContainer.id == id_or_name) | (DockerContainer.container_name == id_or_name)
            )
        )
    ).scalar_one_or_none()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Container not registered")
    return row


class DropTokenVerifyRequest(BaseModel):
    totp_code: str | None = Field(default=None, max_length=16)


class DropSnippetItem(BaseModel):
    label: str = Field(min_length=1, max_length=120)
    content: str = Field(min_length=1, max_length=64000)
    is_secret: bool = False


class DropSnippetsRequest(BaseModel):
    snippets: list[DropSnippetItem] = Field(min_length=1, max_length=20)
    ttl_minutes: int = Field(default=15, ge=1, le=1440)
    totp_code: str | None = Field(default=None, max_length=16)


class DropSystemRequest(BaseModel):
    source_kind: str = Field(pattern="^(bridge_set|bridge_key)$")
    account_id: str = Field(min_length=1, max_length=64)
    url_mode: str = Field(default="internal", pattern="^(internal|external)$")
    totp_code: str | None = Field(default=None, max_length=16)


@router.post("/ops/containers/{id_or_name}/drop-token/rotate")
async def rotate_container_drop_token(
    id_or_name: str,
    body: DropTokenVerifyRequest = DropTokenVerifyRequest(),
    request: Request = None,  # type: ignore[assignment]
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Generate or rotate the isolated Drop Token for a single MT5 container (Section 9.1)."""
    verification = _verify_deploy_2fa(user, settings, body.totp_code)
    ref = await _resolve_container(db, id_or_name)

    raw_token = f"htd_{secrets.token_urlsafe(32)}"
    ref.drop_token_prefix = raw_token[:12]
    ref.drop_token_hash = hash_api_key(raw_token)
    ref.drop_token_enc = encrypt_secret(raw_token, settings.vault_master_key)

    await record_audit(
        db,
        action="docker_drop.token_rotated",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request) if request else "",
        verification_method=verification,
        details={"prefix": ref.drop_token_prefix},
        request=request,
    )
    await db.commit()
    return {
        "container_id": ref.id,
        "container_name": ref.container_name,
        "drop_token_prefix": ref.drop_token_prefix,
        "drop_token": raw_token,
        "install_cmd": f"curl -fsSL https://{settings.terminal_domain}/downloads/tools/install-docker-drop.sh | bash",
    }


@router.post("/ops/containers/{id_or_name}/drop-token/reveal")
async def reveal_container_drop_token(
    id_or_name: str,
    body: DropTokenVerifyRequest = DropTokenVerifyRequest(),
    request: Request = None,  # type: ignore[assignment]
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Reveal existing Drop Token after 2FA verification (auto-generates if missing)."""
    verification = _verify_deploy_2fa(user, settings, body.totp_code)
    ref = await _resolve_container(db, id_or_name)
    if not ref.drop_token_enc:
        raw_token = f"htd_{secrets.token_urlsafe(32)}"
        ref.drop_token_prefix = raw_token[:12]
        ref.drop_token_hash = hash_api_key(raw_token)
        ref.drop_token_enc = encrypt_secret(raw_token, settings.vault_master_key)
    else:
        raw_token = decrypt_secret(ref.drop_token_enc, settings.vault_master_key)

    await record_audit(
        db,
        action="docker_drop.token_viewed",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request) if request else "",
        verification_method=verification,
        request=request,
    )
    await db.commit()
    return {
        "container_id": ref.id,
        "container_name": ref.container_name,
        "drop_token_prefix": ref.drop_token_prefix,
        "drop_token": raw_token,
        "install_cmd": f"curl -fsSL https://{settings.terminal_domain}/downloads/tools/install-docker-drop.sh | bash",
    }


@router.post("/ops/containers/{id_or_name}/drop/file")
async def send_file_to_container(
    id_or_name: str,
    request: Request,
    file: UploadFile = File(...),
    totp_code: str | None = Form(default=None),
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Send a validated file (max 25 MB, SHA-256 verified) to container _inbox via /ws/docker-drop."""
    verification = _verify_deploy_2fa(user, settings, totp_code)
    ref = await _resolve_container(db, id_or_name)
    filename = _validate_drop_filename(file.filename or "")

    raw_bytes = await file.read()
    if len(raw_bytes) > MAX_DROP_FILE_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Превышен лимит 25 MB")
    sha256_hex = hashlib.sha256(raw_bytes).hexdigest()

    payload = {
        "id": secrets.token_hex(8),
        "filename": filename,
        "size_bytes": len(raw_bytes),
        "sha256": sha256_hex,
        "content_b64": base64.b64encode(raw_bytes).decode("ascii"),
        "sent_at_utc": datetime.now(UTC).isoformat(),
    }
    delivered = await docker_drop_hub.push_file(ref.id, payload)
    await record_audit(
        db,
        action="docker_drop.file_sent",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request),
        verification_method=verification,
        details={"filename": filename, "size_bytes": len(raw_bytes), "sha256": sha256_hex, "delivered": delivered},
        request=request,
    )
    await db.commit()
    return {
        "status": "delivered" if delivered else "queued",
        "filename": filename,
        "size_bytes": len(raw_bytes),
        "sha256": sha256_hex,
    }


@router.post("/ops/containers/{id_or_name}/drop/system")
async def send_system_item_to_container(
    id_or_name: str,
    body: DropSystemRequest,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """1-click system drop: UTF-16LE MT5 Bridge .set file OR temporary Bridge Ingest Key snippet (TTL 15m)."""
    verification = _verify_deploy_2fa(user, settings, body.totp_code)
    ref = await _resolve_container(db, id_or_name)

    account = (
        await db.execute(
            select(TradingAccount).where(
                (TradingAccount.id == body.account_id) | (TradingAccount.mt5_login == body.account_id)
            )
        )
    ).scalar_one_or_none()
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Trading account not found")

    api_key_plain = f"PASTE_KEY_{account.api_key_prefix}"
    if account.api_key_enc:
        with contextlib.suppress(Exception):
            api_key_plain = decrypt_secret(account.api_key_enc, settings.vault_master_key).strip()

    if body.source_kind == "bridge_set":
        api_base_url = (
            f"https://{settings.terminal_domain}/api/v1/ingest"
            if body.url_mode == "external"
            else "http://ingest.terminal.local:8000/api/v1/ingest"
        )
        text_content = "\r\n".join(
            [
                "; Huseynovlar Terminal — ExnessPanelBridge.mq5 Preset",
                f"; Account: {account.name} (MT5 #{account.mt5_login} / {account.currency})",
                f"ApiBaseUrl={api_base_url}",
                f"AccountApiKey={api_key_plain}",
                "UseWebSocketStream=true",
                "SnapshotIntervalSec=1",
                "AllowRemoteClose=false",
                "",
            ]
        )
        raw_bytes = text_content.encode("utf-16-le")
        # Prepend UTF-16LE BOM for MetaTrader 5 compatibility
        raw_bytes = b"\xff\xfe" + raw_bytes
        filename = f"ExnessPanelBridge_{account.mt5_login}.set"
        sha256_hex = hashlib.sha256(raw_bytes).hexdigest()
        payload = {
            "id": secrets.token_hex(8),
            "filename": filename,
            "size_bytes": len(raw_bytes),
            "sha256": sha256_hex,
            "content_b64": base64.b64encode(raw_bytes).decode("ascii"),
            "sent_at_utc": datetime.now(UTC).isoformat(),
        }
        delivered = await docker_drop_hub.push_file(ref.id, payload)
        await record_audit(
            db,
            action="docker_drop.system_set_sent",
            user_id=user.id,
            resource_type="docker_container",
            resource_id=ref.container_name,
            ip_address=extract_client_ip(request),
            verification_method=verification,
            details={"filename": filename, "sha256": sha256_hex, "account_id": account.id},
            request=request,
        )
        await db.commit()
        return {"status": "delivered" if delivered else "queued", "filename": filename, "sha256": sha256_hex}

    # bridge_key -> ephemeral 15m secret snippet (never logged in AuditLog)
    ttl_sec = 15 * 60
    snippet = {
        "id": secrets.token_hex(8),
        "label": f"Bridge Ingest Key · {account.name}",
        "content": api_key_plain,
        "is_secret": True,
        "ttl_seconds": ttl_sec,
        "expires_at_ts": time.time() + ttl_sec,
        "expires_at_utc": (datetime.now(UTC) + timedelta(seconds=ttl_sec)).isoformat(),
    }
    delivered = await docker_drop_hub.push_snippets(ref.id, [snippet])
    await record_audit(
        db,
        action="docker_drop.system_key_sent",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request),
        verification_method=verification,
        details={"account_id": account.id, "ttl_minutes": 15},
        request=request,
    )
    await db.commit()
    return {"status": "delivered" if delivered else "queued", "ttl_minutes": 15}


@router.post("/ops/containers/{id_or_name}/drop/snippets")
async def send_snippets_to_container(
    id_or_name: str,
    body: DropSnippetsRequest,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Send 1..N ephemeral text snippets with TTL (never written to AuditLog)."""
    verification = _verify_deploy_2fa(user, settings, body.totp_code)
    ref = await _resolve_container(db, id_or_name)
    ttl_sec = body.ttl_minutes * 60
    expires_ts = time.time() + ttl_sec
    expires_iso = (datetime.now(UTC) + timedelta(seconds=ttl_sec)).isoformat()

    items = [
        {
            "id": secrets.token_hex(8),
            "label": s.label.strip(),
            "content": s.content,
            "is_secret": s.is_secret,
            "ttl_seconds": ttl_sec,
            "expires_at_ts": expires_ts,
            "expires_at_utc": expires_iso,
        }
        for s in body.snippets
    ]
    delivered = await docker_drop_hub.push_snippets(ref.id, items)
    await record_audit(
        db,
        action="docker_drop.snippets_sent",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request),
        verification_method=verification,
        details={"count": len(items), "ttl_minutes": body.ttl_minutes, "labels": [i["label"] for i in items]},
        request=request,
    )
    await db.commit()
    return {"status": "delivered" if delivered else "queued", "count": len(items), "ttl_minutes": body.ttl_minutes}


@router.post("/ops/containers/{id_or_name}/drop/purge")
async def purge_container_snippets(
    id_or_name: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    ref = await _resolve_container(db, id_or_name)
    await docker_drop_hub.purge_snippets(ref.id)
    await record_audit(
        db,
        action="docker_drop.snippets_purged",
        user_id=user.id,
        resource_type="docker_container",
        resource_id=ref.container_name,
        ip_address=extract_client_ip(request),
        request=request,
    )
    await db.commit()
    return {"status": "purged", "container_id": ref.id}


@router.websocket("/ws/docker-drop")
async def websocket_docker_drop(ws: WebSocket) -> None:
    """Isolated per-container WebSocket channel for Huseynovlar Docker Drop Linux clients (Section 9)."""
    token = (ws.query_params.get("token") or ws.headers.get("X-Drop-Token") or "").strip()
    if not token or not token.startswith("htd_"):
        with contextlib.suppress(WebSocketDisconnect, RuntimeError):
            await ws.close(code=status.WS_1008_POLICY_VIOLATION, reason="Drop token required")
        return

    digest = hash_api_key(token)
    db_override = ws.app.dependency_overrides.get(get_db)
    container: DockerContainer | None = None
    if db_override is not None:
        gen = db_override()
        db = await anext(gen)
        try:
            container = (
                await db.execute(select(DockerContainer).where(DockerContainer.drop_token_hash == digest))
            ).scalar_one_or_none()
        finally:
            with contextlib.suppress(StopAsyncIteration):
                await anext(gen)
    else:
        factory = get_session_factory()
        async with factory() as db:
            container = (
                await db.execute(select(DockerContainer).where(DockerContainer.drop_token_hash == digest))
            ).scalar_one_or_none()

    if not container:
        with contextlib.suppress(WebSocketDisconnect, RuntimeError):
            await ws.close(code=status.WS_1008_POLICY_VIOLATION, reason="Invalid drop token")
        return

    try:
        await ws.accept()
        await ws.send_json(
            {
                "type": "drop.welcome",
                "container_id": container.id,
                "container_name": container.container_name,
                "server_time_utc": datetime.now(UTC).isoformat(),
            }
        )
    except (WebSocketDisconnect, RuntimeError):
        return
    await docker_drop_hub.register(container.id, ws)
    try:
        while True:
            msg = await ws.receive_json()
            if str(msg.get("type") or "") == "ping":
                await ws.send_json({"type": "pong", "ts": msg.get("ts")})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        await docker_drop_hub.unregister(container.id, ws)
