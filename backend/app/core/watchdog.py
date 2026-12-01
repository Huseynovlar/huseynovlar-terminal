from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from datetime import UTC, datetime

import httpx
from sqlalchemy import select

from app.core.config import Settings
from app.core.database import get_session_factory
from app.core.deps import record_audit
from app.core.telegram import send_telegram_webhook
from app.db.models import DockerContainer, TradingAccount

logger = logging.getLogger(__name__)


def is_weekend_market_closed(now_utc: datetime | None = None) -> bool:
    """True during FX/CFD weekend close: Friday 22:00 UTC -> Sunday 22:00 UTC."""
    dt = now_utc or datetime.now(UTC)
    wd = dt.weekday()  # Mon=0 .. Fri=4, Sat=5, Sun=6
    if wd == 5 or (wd == 4 and dt.hour >= 22):
        return True
    return wd == 6 and dt.hour < 22


class Mt5Watchdog:
    """Monitors MT5 Bridge heartbeats and auto-heals stale containers with anti-flapping (Section 8.1)."""

    def __init__(self) -> None:
        self._task: asyncio.Task[None] | None = None
        self._restart_timestamps: dict[str, list[float]] = {}

    def can_restart(self, container_name: str, max_per_hour: int = 2) -> bool:
        now = time.monotonic()
        recent = [t for t in self._restart_timestamps.get(container_name, []) if now - t < 3600.0]
        self._restart_timestamps[container_name] = recent
        return len(recent) < max_per_hour

    def record_restart(self, container_name: str) -> None:
        self._restart_timestamps.setdefault(container_name, []).append(time.monotonic())

    async def check_once(self, settings: Settings) -> list[dict[str, str]]:
        if is_weekend_market_closed():
            return []

        actions: list[dict[str, str]] = []
        docker_url = os.getenv("DOCKER_HOST", "http://docker-proxy:2375").rstrip("/")
        now = datetime.now(UTC)
        factory = get_session_factory()
        async with factory() as db:
            containers = (
                (await db.execute(select(DockerContainer).where(DockerContainer.auto_heal_enabled.is_(True))))
                .scalars()
                .all()
            )
            if not containers:
                return []

            for container in containers:
                if not container.is_restart_allowed:
                    continue
                accounts = (
                    (
                        await db.execute(
                            select(TradingAccount).where(
                                TradingAccount.container_id == container.id,
                                TradingAccount.is_active.is_(True),
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
                if not accounts:
                    continue

                threshold = max(60, int(container.watchdog_threshold_sec or 180))
                stale_accounts: list[TradingAccount] = []
                for acc in accounts:
                    hb = acc.last_heartbeat_at or acc.last_seen_at
                    if hb is None:
                        continue
                    hb_utc = hb if hb.tzinfo else hb.replace(tzinfo=UTC)
                    if (now - hb_utc).total_seconds() > threshold:
                        stale_accounts.append(acc)

                if not stale_accounts:
                    continue

                if not self.can_restart(container.container_name, max_per_hour=2):
                    logger.warning("MT5 Watchdog anti-flapping cap reached for %s", container.container_name)
                    continue

                try:
                    async with httpx.AsyncClient(timeout=15.0) as http:
                        resp = await http.post(f"{docker_url}/containers/{container.container_name}/restart")
                        ok = resp.status_code in (200, 204, 304)
                except Exception as exc:
                    ok = False
                    logger.warning("MT5 Watchdog restart failed for %s: %s", container.container_name, exc)

                if ok:
                    self.record_restart(container.container_name)
                    is_demo_only = all(a.is_demo for a in stale_accounts)
                    await record_audit(
                        db,
                        action="watchdog.auto_heal_restart",
                        user_name="MT5 Watchdog",
                        resource_type="docker_container",
                        resource_id=container.container_name,
                        verification_method="System Watchdog",
                        status="Успешно",
                        client_type="Сервер",
                        details={"threshold_sec": threshold, "stale_accounts": [a.name for a in stale_accounts]},
                    )
                    await db.commit()
                    await send_telegram_webhook(
                        settings,
                        title=f"MT5 Watchdog: перезапуск {container.display_name}",
                        message=(
                            f"Контейнер `{container.container_name}` не присылал heartbeat более {threshold} сек. "
                            "Выполнен безопасный Auto-Heal перезапуск."
                        ),
                        severity="warning",
                        category="watchdog",
                        is_demo=is_demo_only,
                    )
                    actions.append({"container": container.container_name, "action": "restarted"})
        return actions

    async def start(self, settings: Settings) -> None:
        if self._task is not None:
            return

        async def _loop() -> None:
            while True:
                await asyncio.sleep(60)
                with contextlib.suppress(Exception):
                    await self.check_once(settings)

        self._task = asyncio.create_task(_loop())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None


mt5_watchdog = Mt5Watchdog()
