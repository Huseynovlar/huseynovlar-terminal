from __future__ import annotations

import logging
import os
from datetime import UTC, datetime
from typing import Any

import httpx

from app.core.config import Settings, load_integrations_env

logger = logging.getLogger(__name__)

DEFAULT_TELEGRAM_WEBHOOK_URL = "http://huseynovlar-core:8080/internal/webhooks/trading"


def resolve_telegram_webhook(settings: Settings) -> tuple[str, str]:
    """Resolve internal Telegram webhook URL & secret strictly from /etc config / env."""
    etc_values = load_integrations_env(settings.integrations_env_path)
    url = (
        etc_values.get("TELEGRAM_WEBHOOK_URL")
        or etc_values.get("ALERTS_BOT_WEBHOOK_URL")
        or os.getenv("TELEGRAM_WEBHOOK_URL", "")
        or os.getenv("TELEGRAM_BOT_INTERNAL_URL", "")
        or settings.alerts_bot_webhook_url
        or DEFAULT_TELEGRAM_WEBHOOK_URL
    ).strip()
    secret = (
        etc_values.get("TELEGRAM_WEBHOOK_SECRET")
        or etc_values.get("ALERTS_BOT_WEBHOOK_SECRET")
        or os.getenv("TELEGRAM_WEBHOOK_SECRET", "")
        or settings.alerts_bot_webhook_secret
        or ""
    ).strip()
    return url, secret


async def send_telegram_webhook(
    settings: Settings,
    *,
    title: str,
    message: str,
    severity: str = "info",
    category: str = "trading",
    is_demo: bool = False,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Send alert notification to internal huseynovlar-core Telegram webhook.

    Automatically prefixes demo-account events with `[ДЕМО]` (Section 10).
    """
    url, secret = resolve_telegram_webhook(settings)
    final_title = f"[ДЕМО] {title}" if is_demo and not title.startswith("[ДЕМО]") else title
    final_message = f"[ДЕМО] {message}" if is_demo and not message.startswith("[ДЕМО]") else message

    payload: dict[str, Any] = {
        "source": "huseynovlar-terminal",
        "category": category,
        "severity": severity,
        "is_demo": is_demo,
        "title": final_title,
        "message": final_message,
        "timestamp_utc": datetime.now(UTC).isoformat(),
    }
    if metadata:
        payload["metadata"] = metadata

    headers = {"Content-Type": "application/json"}
    if secret:
        headers["X-Trading-Webhook-Secret"] = secret
        headers["X-Webhook-Secret"] = secret

    try:
        async with httpx.AsyncClient(timeout=8.0) as http:
            resp = await http.post(url, json=payload, headers=headers)
            return {
                "ok": resp.status_code < 400,
                "status_code": resp.status_code,
                "url": url,
                "is_demo": is_demo,
            }
    except Exception as exc:
        logger.warning("Telegram webhook delivery failed (%s): %s", url, exc)
        return {
            "ok": False,
            "status_code": 0,
            "url": url,
            "is_demo": is_demo,
            "error": str(exc),
        }
