from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections import deque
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
    """Monitors MT5 Bridge heartbeats and auto-heals stale containers across local & remote Docker nodes."""

    def __init__(self) -> None:
        self._task: asyncio.Task[None] | None = None
        self._stats_task: asyncio.Task[None] | None = None
        self._check_lock = asyncio.Lock()
        self._restart_timestamps: dict[str, list[float]] = {}
        self._stale_strikes: dict[str, int] = {}
        self._stats_history: dict[str, deque[dict[str, float]]] = {}
        self._idle_sample_tick = 0

    def record_stats_sample(
        self,
        node_id: str,
        container_name: str,
        cpu_pct: float,
        ram_pct: float,
    ) -> None:
        key = f"{(node_id or 'main').strip()}:{container_name.strip().lstrip('/')}"
        buf = self._stats_history.get(key)
        if buf is None:
            buf = deque(maxlen=40)
            self._stats_history[key] = buf
        buf.append({"cpu": round(float(cpu_pct or 0.0), 2), "ram": round(float(ram_pct or 0.0), 2)})

    def get_stats_history(
        self,
        node_id: str,
        container_name: str,
        *,
        seed_cpu: float | None = None,
        seed_ram_pct: float | None = None,
    ) -> list[dict[str, float]]:
        key = f"{(node_id or 'main').strip()}:{container_name.strip().lstrip('/')}"
        buf = self._stats_history.get(key)
        if buf and len(buf) > 0:
            return list(buf)
        if seed_cpu is not None or seed_ram_pct is not None:
            self.record_stats_sample(node_id, container_name, float(seed_cpu or 0.0), float(seed_ram_pct or 0.0))
            return list(self._stats_history[key])
        return []

    def can_restart(
        self,
        container_key: str,
        max_per_hour: int = 2,
        min_cooldown_sec: float = 0.0,
    ) -> bool:
        now = time.monotonic()
        recent = [t for t in self._restart_timestamps.get(container_key, []) if now - t < 3600.0]
        self._restart_timestamps[container_key] = recent
        if len(recent) >= max_per_hour:
            return False
        return not (min_cooldown_sec > 0.0 and recent and (now - recent[-1]) < min_cooldown_sec)

    def record_restart(self, container_key: str) -> None:
        self._restart_timestamps.setdefault(container_key, []).append(time.monotonic())

    async def check_once(self, settings: Settings) -> list[dict[str, str]]:
        if is_weekend_market_closed() or is_us_gb_bank_holiday():
            return []
        if self._check_lock.locked():
            logger.debug("MT5 Watchdog check_once skipped: previous run still in progress")
            return []

        async with self._check_lock:
            return await self._check_once_locked(settings)

    async def _check_once_locked(self, settings: Settings) -> list[dict[str, str]]:
        from app.modules.ops.router import (
            _build_docker_client,
            _default_docker_node,
        )

        actions: list[dict[str, str]] = []
        nodes = settings.get_docker_nodes()
        default_node = _default_docker_node(nodes)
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

            for container in containers:
                if not container.is_restart_allowed:
                    continue
                accounts = accounts_by_cid.get(container.id, [])
                if not accounts:
                    continue

                # Resolve target Docker node (supports DOCKER_NODES_JSON multi-node)
                target_node = default_node
                actual_cname = container.container_name.strip().lstrip("/")
                for candidate in nodes:
                    if actual_cname.startswith(f"{candidate.id}:"):
                        target_node = candidate
                        actual_cname = actual_cname[len(candidate.id) + 1 :].lstrip("/")
                        break
                    if container.host_label in (candidate.id, candidate.name):
                        target_node = candidate
                        break

                dedup_key = f"{target_node.id}:{actual_cname}"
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
                    self._stale_strikes.pop(dedup_key, None)
                    continue

                # NetBird wt0 jitter guard: require 2 consecutive stale checks on remote nodes
                strikes = self._stale_strikes.get(dedup_key, 0) + 1
                self._stale_strikes[dedup_key] = strikes
                required_strikes = 2 if target_node.is_remote else 1
                if strikes < required_strikes:
                    logger.info(
                        "MT5 Watchdog strike %d/%d for %s on remote node '%s' — waiting before restart",
                        strikes,
                        required_strikes,
                        actual_cname,
                        target_node.name,
                    )
                    continue

                # Anti-flapping: max 2 restarts/hour AND minimum 600s (10 min) cooldown between restarts
                if not self.can_restart(dedup_key, max_per_hour=2, min_cooldown_sec=600.0):
                    logger.warning("MT5 Watchdog anti-flapping/cooldown active for %s", dedup_key)
                    continue

                # Verify target node is reachable and container is actually running (never restart manually stopped)
                try:
                    timeout_sec = 10.0 if target_node.is_remote else 12.0
                    async with _build_docker_client(target_node, timeout_sec=timeout_sec) as http:
                        insp = await http.get(f"/containers/{actual_cname}/json")
                        if insp.status_code != 200:
                            logger.warning(
                                "MT5 Watchdog inspect HTTP %d for %s on node '%s' — skipping restart",
                                insp.status_code,
                                actual_cname,
                                target_node.name,
                            )
                            continue
                        state_obj = (insp.json() or {}).get("State") or {}
                        if not bool(state_obj.get("Running", False)) or bool(state_obj.get("Restarting", False)):
                            logger.info(
                                "MT5 Watchdog skipping %s on '%s' (state=%s)",
                                actual_cname,
                                target_node.name,
                                state_obj.get("Status"),
                            )
                            continue

                        resp = await http.post(f"/containers/{actual_cname}/restart")
                        if resp.status_code == 403:
                            logger.warning(
                                "MT5 Watchdog restart denied (HTTP 403) on node '%s' for %s "
                                "(docker-socket-proxy requires POST=1 and ALLOW_RESTARTS=1)",
                                target_node.name,
                                actual_cname,
                            )
                            ok = False
                        else:
                            ok = resp.status_code in (200, 204, 304)
                except Exception as exc:
                    ok = False
                    logger.warning(
                        "MT5 Watchdog restart failed for %s on '%s': %s",
                        actual_cname,
                        target_node.name,
                        exc,
                    )

                if ok:
                    self.record_restart(dedup_key)
                    self._stale_strikes.pop(dedup_key, None)
                    is_demo_only = all(a.is_demo for a in stale_accounts)
                    await record_audit(
                        db,
                        action="watchdog.auto_heal_restart",
                        user_name="MT5 Watchdog",
                        resource_type="docker_container",
                        resource_id=actual_cname,
                        verification_method="System Watchdog",
                        status="Успешно",
                        client_type="Сервер",
                        details={
                            "node_id": target_node.id,
                            "node_name": target_node.name,
                            "threshold_sec": threshold,
                            "stale_accounts": [a.name for a in stale_accounts],
                        },
                    )
                    await db.commit()
                    await send_telegram_webhook(
                        settings,
                        title=f"MT5 Watchdog: перезапуск {container.display_name}",
                        message=(
                            f"Контейнер `{actual_cname}` ({target_node.name}) не присылал heartbeat "
                            f"более {threshold} сек. Выполнен безопасный Auto-Heal перезапуск."
                        ),
                        severity="warning",
                        category="watchdog",
                        is_demo=is_demo_only,
                    )
                    actions.append({"container": actual_cname, "node_id": target_node.id, "action": "restarted"})
        return actions

    async def broadcast_container_stats_once(self, settings: Settings, *, force_sample: bool = False) -> None:
        from app.core.ws_hub import ws_hub
        from app.modules.ops.docker_drop import docker_drop_hub
        from app.modules.ops.router import (
            _collect_all_docker_nodes,
            _default_docker_node,
            _is_container_allowed,
            _match_db_container_record,
        )

        has_clients = ws_hub.connection_count > 0
        if not has_clients and not force_sample:
            # Keep server-side rolling history warm even with 0 WS clients (~every 15s)
            self._idle_sample_tick = (self._idle_sample_tick + 1) % 3
            if self._idle_sample_tick != 0:
                return

        factory = get_session_factory()
        async with factory() as db:
            db_rows = (await db.execute(select(DockerContainer))).scalars().all()

        snapshots = await _collect_all_docker_nodes(settings, local_host_metrics=None)
        nodes = [snap["config"] for snap in snapshots]
        default_node = _default_docker_node(nodes)
        items: list[dict] = []

        for snap in snapshots:
            node = snap["config"]
            is_default = node.id == default_node.id
            stats_by_name = snap["stats_by_name"]
            for raw in snap["raw_containers"]:
                names = raw.get("Names") or []
                cname = (names[0] if names else str(raw.get("Id") or "")[:12]).lstrip("/")
                labels = raw.get("Labels") or {}
                ref = _match_db_container_record(db_rows, node, cname, is_default_node=is_default)
                if not (_is_container_allowed(cname, labels, settings) or ref is not None):
                    continue
                state_str = str(raw.get("State") or "unknown").lower()
                status_text = str(raw.get("Status") or "")
                uptime_label = (
                    status_text.replace("Up ", "", 1).strip()
                    if status_text.startswith("Up ")
                    else (status_text or ("Остановлен" if state_str != "running" else "Запущен"))
                )
                st_data = stats_by_name.get(cname) or {}
                cpu_val = float(st_data.get("cpu_percent", 0.0) or 0.0)
                ram_pct_val = float(st_data.get("memory_pct", 0.0) or 0.0)
                if state_str == "running":
                    self.record_stats_sample(node.id, cname, cpu_val, ram_pct_val)
                cid = ref.id if ref else f"{node.id}:{str(raw.get('Id') or '')[:12] or cname}"
                items.append(
                    {
                        "id": cid,
                        "node_id": node.id,
                        "container_name": cname,
                        "status": state_str,
                        "cpu_percent": cpu_val,
                        "memory_mb": st_data.get("memory_mb", 0.0),
                        "memory_limit_mb": st_data.get("memory_limit_mb", 0.0),
                        "memory_pct": ram_pct_val,
                        "net_io_label": st_data.get("net_io_label", "0.0 MB / 0.0 MB"),
                        "uptime_label": uptime_label,
                        "drop_connected": docker_drop_hub.is_connected(ref.id if ref else cid),
                    }
                )

        if items and has_clients:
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
                await asyncio.sleep(1.5)
                with contextlib.suppress(Exception):
                    await self.broadcast_container_stats_once(settings, force_sample=True)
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
