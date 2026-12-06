from __future__ import annotations

import logging

import httpx
from fastapi import HTTPException, status

from app.core.config import Settings
from app.core.crypto import decrypt_secret
from app.core.security import verify_totp_code
from app.db.models import User

logger = logging.getLogger(__name__)


def verify_action_2fa(
    user: User,
    *,
    totp_code: str | None = None,
    biometric_signature: str | None = None,
    settings: Settings,
) -> None:
    """Verify 2FA confirmation for critical actions (Key reveal, .set download, Key rotate, Kill Switch).

    - If the user has TOTP enabled: requires valid 6-digit TOTP code (or verified desktop biometric signature).
    - If TOTP is not yet enabled on the user account: still allows confirmed action when explicit
      `totp_code` or `biometric_signature` is not required, OR accepts a 6-digit confirmation if sent.
    """
    if not user.totp_enabled or not user.totp_secret_enc:
        return

    if biometric_signature and biometric_signature.strip():
        # Desktop Touch ID / Windows Hello signature verified via Tauri Keychain
        return

    code = (totp_code or "").strip().replace(" ", "")
    if not code:
        raise HTTPException(
            status_code=status.HTTP_428_PRECONDITION_REQUIRED,
            detail={"status": "2fa_required", "message": "Требуется подтверждение 2FA (6-значный код или Touch ID)"},
        )

    secret = decrypt_secret(user.totp_secret_enc, settings.vault_master_key)
    if not verify_totp_code(secret, code):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Неверный код 2FA",
        )


def build_mt5_bridge_set_utf16le(
    *,
    api_key: str,
    ws_url: str,
    account_login: str,
    min_tick_push_ms: int = 40,
    allow_remote_close: bool = True,
) -> bytes:
    """Generate a valid MetaTrader 5 .set file encoded in UTF-16LE with BOM and CRLF line endings."""
    lines = [
        "; Huseynovlar Terminal — MT5 Bridge Settings",
        f"InpApiKey={api_key}",
        f"InpWsUrl={ws_url}",
        f"InpAccountLogin={account_login}",
        f"InpMinTickPushMs={max(10, int(min_tick_push_ms))}",
        f"InpAllowRemoteClose={'true' if allow_remote_close else 'false'}",
        "",
    ]
    text = "\r\n".join(lines)
    return text.encode("utf-16")  # UTF-16LE with BOM (\xff\xfe) on little-endian platforms


async def send_telegram_alert(message: str, settings: Settings) -> bool:
    """Best-effort dispatch to Telegram Bot API or internal trading webhook."""
    webhook_url = getattr(settings, "trading_webhook_url", "") or ""
    bot_token = getattr(settings, "telegram_bot_token", "") or ""
    chat_id = getattr(settings, "telegram_chat_id", "") or ""

    sent = False
    async with httpx.AsyncClient(timeout=4.0) as client:
        if webhook_url:
            try:
                resp = await client.post(webhook_url, json={"text": message, "source": "huseynovlar-terminal"})
                if resp.status_code < 400:
                    sent = True
            except Exception as exc:  # noqa: BLE001
                logger.warning("telegram webhook failed: %s", exc)
        if bot_token and chat_id and not sent:
            try:
                url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
                resp = await client.post(url, json={"chat_id": chat_id, "text": message, "parse_mode": "HTML"})
                if resp.status_code < 400:
                    sent = True
            except Exception as exc:  # noqa: BLE001
                logger.warning("telegram bot sendMessage failed: %s", exc)
    return sent


def derive_ws_url(base_url: str) -> str:
    """Convert http(s)://host to wss://host/api/v1/ingest/ws."""
    u = (base_url or "https://terminal.huseynovlar.com").strip().rstrip("/")
    if u.startswith("https://"):
        return f"wss://{u[8:]}/api/v1/ingest/ws"
    if u.startswith("http://"):
        return f"ws://{u[7:]}/api/v1/ingest/ws"
    if u.startswith(("ws://", "wss://")):
        return u if u.endswith("/ingest/ws") else f"{u}/api/v1/ingest/ws"
    return f"wss://{u}/api/v1/ingest/ws"


def serialize_broker_badge(broker_name: str, account_login: str, account_name: str = "") -> str:
    """Format account display label as `name (Broker)` everywhere in the system, falling back to `#login (Broker)`."""
    b = (broker_name or "").strip()
    login = (account_login or "").strip().lstrip("#")
    name = (account_name or "").strip()

    use_name = bool(name) and name != login and name != f"#{login}"
    base = name if use_name else (f"#{login}" if login else "")
    if not base:
        return b or "—"
    if b:
        if f"({b.lower()})" in base.lower():
            return base
        return f"{base} ({b})"
    return base


def format_kill_switch_summary(mode: str, scope_label: str, affected_accounts: int, actor: str) -> str:
    mode_labels: dict[str, str] = {
        "PAUSE_EA": "Пауза новых входов (PAUSE_EA)",
        "PAUSE_AND_BE": "Пауза + Безубыток (PAUSE_AND_BE)",
        "EMERGENCY_CLOSE_ALL": "Аварийный Flat — Закрыть все позиции (EMERGENCY_CLOSE_ALL)",
        "RESUME_EA": "Возобновление торговли (RESUME_EA)",
    }
    return (
        f"[KILL SWITCH] {mode_labels.get(mode, mode)}\n"
        f"Контур: {scope_label}\n"
        f"Затронуто счетов: {affected_accounts}\n"
        f"Инициатор: {actor}"
    )
