from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from datetime import UTC, datetime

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


def is_us_gb_bank_holiday(now_utc: datetime | None = None) -> bool:
    """True on major US/GB Bank Holidays (New Year, Christmas, Independence Day, etc.) to avoid false silence alerts."""
    dt = now_utc or datetime.now(UTC)
    mmdd = dt.strftime("%m-%d")
    return mmdd in {"01-01", "07-04", "12-25", "12-26"}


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
                (
                    await db.execute(
                        select(DockerContainer).where(
                            DockerContainer.auto_heal_enabled.is_(True),
                            DockerContainer.is_archived.is_(False),
                        )
                    )
                )
                .scalars()
                .all()
            )
            if not containers:
                return []

            container_ids = [c.id for c in containers if c.is_restart_allowed]
            if not container_ids:
                return []
            all_accounts = (
                (
                    await db.execute(
                        select(TradingAccount).where(
                            TradingAccount.container_id.in_(container_ids),
                            TradingAccount.is_active.is_(True),
                            TradingAccount.is_archived.is_(False),
                        )
                    )
                )
                .scalars()
                .all()
            )
            accounts_by_cid: dict[str, list[TradingAccount]] = {}
            for acc in all_accounts:
                if acc.container_id:
                    accounts_by_cid.setdefault(acc.container_id, []).append(acc)

            from app.core.http_pool import get_shared_http_client

            http = get_shared_http_client()

            for container in containers:
                if not container.is_restart_allowed:
                    continue
                accounts = accounts_by_cid.get(container.id, [])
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
                    resp = await http.post(f"{docker_url}/containers/{container.container_name}/restart", timeout=15.0)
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

    async def broadcast_container_stats_once(self, settings: Settings) -> None:
        from app.core.http_pool import get_shared_http_client
        from app.core.ws_hub import ws_hub
        from app.modules.ops.docker_drop import docker_drop_hub
        from app.modules.ops.router import _compute_docker_stats

        if ws_hub.connection_count <= 0:
            return

        docker_url = os.getenv("DOCKER_HOST", "http://docker-proxy:2375").rstrip("/")
        factory = get_session_factory()
        async with factory() as db:
            db_rows = (await db.execute(select(DockerContainer))).scalars().all()

        allowed = {x.strip() for x in (settings.allowed_mt5_containers or "").split(",") if x.strip()}
        db_by_name = {c.container_name: c for c in db_rows}
        target_names = set(db_by_name.keys()) | allowed
        if not target_names:
            return

        http = get_shared_http_client()
        resp = await http.get(f"{docker_url}/containers/json", params={"all": "1"}, timeout=4.0)
        if resp.status_code != 200 or not isinstance(resp.json(), list):
            return
        docker_map: dict[str, dict] = {}
        for raw in resp.json():
            names = raw.get("Names") or []
            cname = (names[0] if names else str(raw.get("Id") or "")[:12]).lstrip("/")
            if cname in target_names:
                docker_map[cname] = raw

        probe_sem = asyncio.Semaphore(4)

        async def _probe(cname: str) -> dict | None:
            raw = docker_map.get(cname)
            db_row = db_by_name.get(cname)
            if raw is None and db_row is None:
                return None
            state_str = str((raw or {}).get("State") or "unknown").lower()
            status_text = str((raw or {}).get("Status") or "")
            uptime_label = (
                status_text.replace("Up ", "", 1).strip() if status_text.startswith("Up ") else (status_text or "—")
            )
            stats_data = {
                "cpu_percent": 0.0,
                "memory_mb": 0.0,
                "memory_limit_mb": 0.0,
                "memory_pct": 0.0,
                "net_io_label": "0.0 MB / 0.0 MB",
            }
            if state_str == "running":
                async with probe_sem:
                    with contextlib.suppress(Exception):
                        st = await http.get(
                            f"{docker_url}/containers/{cname}/stats",
                            params={"stream": "false"},
                            timeout=4.0,
                        )
                        if st.status_code == 200:
                            stats_data = _compute_docker_stats(st.json())
            cid = db_row.id if db_row else cname
            return {
                "id": cid,
                "container_name": cname,
                "status": state_str,
                "cpu_percent": stats_data.get("cpu_percent", 0.0),
                "memory_mb": stats_data.get("memory_mb", 0.0),
                "memory_limit_mb": stats_data.get("memory_limit_mb", 0.0),
                "memory_pct": stats_data.get("memory_pct", 0.0),
                "net_io_label": stats_data.get("net_io_label", "0.0 MB / 0.0 MB"),
                "uptime_label": uptime_label,
                "drop_connected": docker_drop_hub.is_connected(cid),
            }

        probed = await asyncio.gather(*[_probe(name) for name in sorted(target_names)])
        items = [item for item in probed if item is not None]
        if items:
            await ws_hub.broadcast("containers.stats", {"items": items, "ts": datetime.now(UTC).isoformat()})

    async def start(self, settings: Settings) -> None:
        import random

        if self._task is None:

            async def _loop() -> None:
                while True:
                    await asyncio.sleep(60.0 + random.uniform(-4.0, 4.0))
                    with contextlib.suppress(Exception):
                        await self.check_once(settings)

            self._task = asyncio.create_task(_loop())

        if getattr(self, "_stats_task", None) is None:

            async def _stats_loop() -> None:
                while True:
                    await asyncio.sleep(5.0 + random.uniform(-0.4, 0.4))
                    with contextlib.suppress(Exception):
                        await self.broadcast_container_stats_once(settings)

            self._stats_task = asyncio.create_task(_stats_loop())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        stats_task = getattr(self, "_stats_task", None)
        if stats_task is not None:
            stats_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await stats_task
            self._stats_task = None


mt5_watchdog = Mt5Watchdog()
