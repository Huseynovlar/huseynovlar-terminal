"""Unified background async collector & alert engine for Huseynovlar Terminal.

Syncs:
1. DB Verified News Sources RSS feeds -> `news_items` + `breaking_news` WS publish
2. ForexFactory Economic Calendar -> `economic_events` + `calendar_alert` WS/Webhook
3. Yahoo Finance Treemap & Macro Quotes -> `market_cache` + `macro_quotes` WS publish
4. Alert Rules (`config/alerts.default.yaml`) -> Redis Pub/Sub `terminal:live` + `server_telegram_bot` webhook
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import random
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.database import build_engine, get_session_factory
from app.core.http_pool import close_shared_http_client, get_shared_http_client
from app.core.watchdog import is_weekend_market_closed
from app.core.ws_hub import ws_hub
from app.db.models import BalanceOperation, Deal, EconomicEvent, MarketCache, Robot, TradingAccount
from app.db.schema_sync import reconcile_schema
from app.modules.balance_ledger.automatic import reconcile_accounts
from app.modules.balance_ledger.service import dispatch_outbox
from app.modules.charts.router import refresh_macro_quotes
from app.modules.intelligence.router import (
    refresh_treemap_universe,
    run_calendar_refresh,
    run_news_refresh,
)
from app.modules.mt5_monitor.schema_v1 import dispatch_projections

logging.basicConfig(level=logging.INFO, format="%(asctime)s [worker] %(levelname)s %(message)s")
logger = logging.getLogger("terminal.worker")

OFFLINE_ALERT_STATE_KEY = "alert:offline_state"
DEFAULT_OFFLINE_GRACE_SEC = 120.0
DEFAULT_OFFLINE_COOLDOWN_SEC = 21600.0  # 6 hours

_CRYPTO_TOKENS = (
    "BTC",
    "ETH",
    "SOL",
    "XRP",
    "BNB",
    "DOGE",
    "ADA",
    "AVAX",
    "TON",
    "LTC",
    "DOT",
    "LINK",
    "MATIC",
    "POL",
    "TRX",
    "SHIB",
    "UNI",
    "ATOM",
    "NEAR",
    "APT",
    "ARB",
    "OP",
    "SUI",
    "PEPE",
    "USDT",
    "USDC",
    "CRYPTO",
)


def is_crypto_symbol(symbol: str | None) -> bool:
    """Return True if the trading symbol is a 24/7 cryptocurrency pair."""
    sym = (symbol or "").strip().upper()
    if not sym:
        return False
    return any(tok in sym for tok in _CRYPTO_TOKENS)


async def _load_offline_alert_state(db: AsyncSession) -> dict[str, dict[str, Any]]:
    row = await db.get(MarketCache, OFFLINE_ALERT_STATE_KEY)
    if row and isinstance(row.payload_json, dict):
        entities = row.payload_json.get("entities")
        if isinstance(entities, dict):
            return dict(entities)
    return {}


async def _save_offline_alert_state(db: AsyncSession, entities: dict[str, dict[str, Any]]) -> None:
    now = datetime.now(UTC)
    row = await db.get(MarketCache, OFFLINE_ALERT_STATE_KEY)
    payload = {"entities": entities, "updated_at": now.isoformat()}
    if row is None:
        db.add(MarketCache(cache_key=OFFLINE_ALERT_STATE_KEY, payload_json=payload, updated_at=now))
    else:
        row.payload_json = payload
        row.updated_at = now
    await db.commit()


async def send_telegram_webhook(
    settings: Settings,
    *,
    title: str,
    message: str,
    severity: str = "info",
    symbol: str | None = None,
    account_login: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> bool:
    """Deliver a trading/infrastructure alert to `server_telegram_bot` (`POST /internal/webhooks/trading`)."""
    url = (settings.alerts_bot_webhook_url or "").strip()
    if not url:
        return False
    headers = {"Content-Type": "application/json"}
    secret = (settings.alerts_bot_webhook_secret or "").strip()
    if secret:
        headers["X-Trading-Webhook-Secret"] = secret

    payload: dict[str, Any] = {
        "title": title,
        "message": message,
        "severity": severity,
        "source": "huseynovlar-terminal",
        "metadata": metadata or {},
    }
    if symbol:
        payload["symbol"] = symbol
    if account_login:
        payload["account_login"] = account_login

    try:
        http = get_shared_http_client()
        resp = await http.post(url, json=payload, headers=headers, timeout=8.0)
        resp.raise_for_status()
        return True
    except Exception as exc:  # noqa: BLE001 - worker loop must survive any failure
        logger.warning("Webhook delivery failed (%s): %s", url, exc)
        return False


_ALERTS_YAML_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def _load_alerts_config_cached(settings: Settings) -> dict[str, Any]:
    """Load alerts.default.yaml with mtime-based in-memory caching to avoid disk I/O every 15s."""
    filename = "alerts.default.yaml"
    try:
        cfg_path = Path(settings.config_dir) / filename
        mtime = cfg_path.stat().st_mtime if cfg_path.exists() else 0.0
    except OSError:
        mtime = 0.0
    cached = _ALERTS_YAML_CACHE.get(filename)
    if cached is not None and cached[0] == mtime:
        return cached[1]
    data = settings.load_yaml_config(filename)
    _ALERTS_YAML_CACHE[filename] = (mtime, data)
    return data


def _can_fire(cooldown_state: dict[str, float], key: str, cooldown_sec: int, now_ts: float) -> bool:
    last = cooldown_state.get(key)
    if last is not None and (now_ts - last) < cooldown_sec:
        return False
    cooldown_state[key] = now_ts
    if len(cooldown_state) > 512:
        cutoff = now_ts - 86_400.0
        for old_k in [k for k, ts in cooldown_state.items() if ts < cutoff]:
            cooldown_state.pop(old_k, None)
    return True


async def sync_news_cycle(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    stats = await run_news_refresh(db, settings)
    logger.info(
        "News cycle: inserted=%s corroborated=%s checked=%s skipped=%s failed=%s",
        stats["inserted"],
        stats["corroborated"],
        stats["sources_checked"],
        stats.get("sources_skipped", 0),
        len(stats["failed_sources"]),
    )
    return stats


async def sync_calendar_cycle(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    stats = await run_calendar_refresh(db, settings)
    logger.info(
        "Calendar cycle: inserted=%s updated=%s errors=%s",
        stats["inserted"],
        stats["updated"],
        len(stats["errors"]),
    )
    return stats


async def sync_market_cycle(
    db: AsyncSession,
    settings: Settings,
    universes: list[str] | None = None,
) -> dict[str, Any]:
    quotes = await refresh_macro_quotes(db, settings)
    await ws_hub.broadcast("macro_quotes", {"quotes": quotes, "ts": datetime.now(UTC).isoformat()})

    target_universes = universes or [
        "sp500_top",
        "nasdaq100",
        "gold_commodities",
        "global_leaders",
        "crypto_majors",
        "forex_majors",
    ]
    refreshed: dict[str, int] = {}
    for uni in target_universes:
        try:
            res = await refresh_treemap_universe(db, settings, uni, "1D")
            refreshed[uni] = int(res.get("live_tickers", 0))
        except Exception as exc:  # noqa: BLE001 - worker loop must survive any failure
            logger.warning("Treemap refresh failed for %s: %s", uni, exc)
            refreshed[uni] = 0
    return {"macro_quotes": len(quotes), "treemap_live": refreshed}


async def evaluate_alert_rules(
    db: AsyncSession,
    settings: Settings,
    cooldown_state: dict[str, float],
    *,
    now_utc: datetime | None = None,
) -> list[dict[str, Any]]:
    """Evaluate `config/alerts.default.yaml` rules against live accounts, robots, treasury & calendar."""
    cfg = _load_alerts_config_cached(settings)
    rules = {str(r["code"]): r for r in cfg.get("rules", []) if r.get("enabled", True)}
    if not rules:
        return []

    now = now_utc or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    now_ts = time.monotonic()
    now_epoch = now.timestamp()
    weekend_closed = is_weekend_market_closed(now)
    fired: list[dict[str, Any]] = []

    accounts = (
        (
            await db.execute(
                select(TradingAccount).where(
                    TradingAccount.is_active.is_(True),
                    TradingAccount.is_archived.is_(False),
                )
            )
        )
        .scalars()
        .all()
    )
    active_acc_map = {a.id: a for a in accounts}
    all_robots = (
        (
            await db.execute(
                select(Robot).where(
                    Robot.is_active.is_(True),
                    Robot.is_archived.is_(False),
                )
            )
        )
        .scalars()
        .all()
    )
    # Exclude robots belonging to archived/inactive accounts or archived bridges
    archived_bridge_accounts = {
        r.account_id
        for r in (await db.execute(select(Robot).where(Robot.is_archived.is_(True)))).scalars().all()
        if (r.robot_type or "").upper() == "BRIDGE"
    }
    robots = [
        r
        for r in all_robots
        if r.account_id in active_acc_map and r.account_id not in archived_bridge_accounts
    ]
    robots_by_account: dict[str, list[Robot]] = {}
    for r in robots:
        robots_by_account.setdefault(r.account_id, []).append(r)

    offline_state = await _load_offline_alert_state(db)
    offline_state_dirty = False

    async def _dispatch_alert(
        rule_code: str,
        title: str,
        message: str,
        severity: str,
        *,
        event_type: str = "alert",
        symbol: str | None = None,
        account_login: str | None = None,
    ) -> None:
        alert_obj = {
            "rule": rule_code,
            "title": title,
            "message": message,
            "severity": severity,
            "symbol": symbol,
            "account_login": account_login,
            "ts": now.isoformat(),
        }
        fired.append(alert_obj)
        await ws_hub.broadcast(event_type, alert_obj)
        await send_telegram_webhook(
            settings,
            title=title,
            message=message,
            severity=severity,
            symbol=symbol,
            account_login=account_login,
            metadata={"rule": rule_code},
        )

    async def _emit(
        rule_code: str,
        entity_key: str,
        title: str,
        message: str,
        severity: str,
        *,
        event_type: str = "alert",
        symbol: str | None = None,
        account_login: str | None = None,
    ) -> None:
        rule = rules.get(rule_code)
        if not rule:
            return
        cooldown = int(rule.get("cooldown_sec") or 300)
        if not _can_fire(cooldown_state, f"{rule_code}:{entity_key}", cooldown, now_ts):
            return
        await _dispatch_alert(
            rule_code,
            title,
            message,
            severity,
            event_type=event_type,
            symbol=symbol,
            account_login=account_login,
        )

    async def _process_offline_transition(
        *,
        entity_key: str,
        is_offline: bool,
        offline_title: str,
        offline_message: str,
        recovery_title: str,
        recovery_message: str,
        reminder_cooldown_sec: float,
        symbol: str | None = None,
        account_login: str | None = None,
    ) -> None:
        nonlocal offline_state_dirty
        prev = offline_state.get(entity_key) or {}
        prev_status = str(prev.get("status") or "ONLINE").upper()
        last_notified = float(prev.get("last_notified_at") or 0.0)

        if is_offline:
            if prev_status != "OFFLINE":
                # Strict state transition: ONLINE -> OFFLINE (1 alert per incident)
                offline_state[entity_key] = {"status": "OFFLINE", "last_notified_at": now_epoch}
                offline_state_dirty = True
                await _dispatch_alert(
                    "heartbeat_offline",
                    offline_title,
                    offline_message,
                    "critical",
                    symbol=symbol,
                    account_login=account_login,
                )
            elif (now_epoch - last_notified) >= reminder_cooldown_sec:
                # Periodic reminder strictly bounded by cooldown (default 6h / 21600s)
                offline_state[entity_key] = {"status": "OFFLINE", "last_notified_at": now_epoch}
                offline_state_dirty = True
                await _dispatch_alert(
                    "heartbeat_offline",
                    offline_title,
                    offline_message,
                    "critical",
                    symbol=symbol,
                    account_login=account_login,
                )
        else:
            if prev_status == "OFFLINE":
                # Strict state transition: OFFLINE -> ONLINE (1 compact recovery alert)
                offline_state[entity_key] = {"status": "ONLINE", "last_notified_at": now_epoch}
                offline_state_dirty = True
                await _dispatch_alert(
                    "heartbeat_recovered",
                    recovery_title,
                    recovery_message,
                    "info",
                    symbol=symbol,
                    account_login=account_login,
                )
            elif prev_status != "ONLINE":
                offline_state[entity_key] = {"status": "ONLINE", "last_notified_at": last_notified}
                offline_state_dirty = True

    hb_rule = rules.get("heartbeat_offline")
    grace_sec = max(DEFAULT_OFFLINE_GRACE_SEC, float((hb_rule or {}).get("threshold_sec") or DEFAULT_OFFLINE_GRACE_SEC))
    reminder_cooldown_sec = float((hb_rule or {}).get("cooldown_sec") or DEFAULT_OFFLINE_COOLDOWN_SEC)

    for acc in accounts:
        div = acc.currency_divisor or 1.0
        bal_usd = acc.last_balance / div
        eq_usd = acc.last_equity / div

        # 1. Heartbeat offline (state-transition + 120s grace + 6h cooldown + weekend suppression)
        if hb_rule and acc.last_seen_at is not None:
            acc_robots = robots_by_account.get(acc.id, [])
            acc_has_crypto = any(is_crypto_symbol(r.symbol) for r in acc_robots)
            if not (weekend_closed and not acc_has_crypto):
                last_seen = acc.last_heartbeat_at or acc.last_seen_at
                if last_seen.tzinfo is None:
                    last_seen = last_seen.replace(tzinfo=UTC)
                age_sec = (now - last_seen).total_seconds()
                await _process_offline_transition(
                    entity_key=f"account:{acc.id}",
                    is_offline=age_sec > grace_sec,
                    offline_title=f"MT5 Офлайн: {acc.name}",
                    offline_message=(
                        f"Счёт {acc.mt5_login} не присылает heartbeat {int(age_sec)}с "
                        f"(порог {int(grace_sec)}с)."
                    ),
                    recovery_title=f"MT5 Восстановлен: {acc.name}",
                    recovery_message=f"Счёт {acc.mt5_login} снова онлайн.",
                    reminder_cooldown_sec=reminder_cooldown_sec,
                    account_login=acc.mt5_login,
                )

        # 2. Drawdown warning / critical
        if bal_usd > 0 and eq_usd < bal_usd:
            dd_pct = ((bal_usd - eq_usd) / bal_usd) * 100.0
            crit_rule = rules.get("drawdown_critical")
            warn_rule = rules.get("drawdown_warning")
            if crit_rule and dd_pct >= float(crit_rule.get("threshold_pct", 10.0)):
                await _emit(
                    "drawdown_critical",
                    acc.id,
                    f"Critical Drawdown: {acc.name} (-{dd_pct:.1f}%)",
                    f"Equity ${eq_usd:.2f} vs Balance ${bal_usd:.2f}.",
                    "critical",
                    account_login=acc.mt5_login,
                )
            elif warn_rule and dd_pct >= float(warn_rule.get("threshold_pct", 5.0)):
                await _emit(
                    "drawdown_warning",
                    acc.id,
                    f"Drawdown Warning: {acc.name} (-{dd_pct:.1f}%)",
                    f"Equity ${eq_usd:.2f} vs Balance ${bal_usd:.2f}.",
                    "warning",
                    account_login=acc.mt5_login,
                )

        # 3. Low margin level
        if "low_margin_level" in rules and acc.last_margin_level > 0:
            thresh = float(rules["low_margin_level"].get("threshold_pct", 300.0))
            if acc.last_margin_level < thresh:
                await _emit(
                    "low_margin_level",
                    acc.id,
                    f"Low Margin Level: {acc.name} ({acc.last_margin_level:.0f}%)",
                    f"Account {acc.mt5_login} margin level fell below {thresh:.0f}%.",
                    "critical",
                    account_login=acc.mt5_login,
                )

        # 4. AlgoTrading disabled
        if "algotrading_disabled" in rules and acc.terminal_connected and not acc.algo_trading_enabled:
            await _emit(
                "algotrading_disabled",
                acc.id,
                f"AlgoTrading Disabled: {acc.name}",
                f"MT5 terminal {acc.mt5_login} is connected but AlgoTrading is OFF.",
                "warning",
                account_login=acc.mt5_login,
            )

    # 5. Robot heartbeat offline & error state (with weekend & archive suppression)
    for r in robots:
        acc = active_acc_map.get(r.account_id)
        if hb_rule and r.last_heartbeat_at is not None and not (weekend_closed and not is_crypto_symbol(r.symbol)):
            hb = r.last_heartbeat_at
            if hb.tzinfo is None:
                hb = hb.replace(tzinfo=UTC)
            age_sec = (now - hb).total_seconds()
            await _process_offline_transition(
                entity_key=f"robot:{r.id}",
                is_offline=age_sec > grace_sec,
                offline_title=f"Робот офлайн: {r.name}",
                offline_message=(
                    f"Робот {r.name} ({r.symbol or '—'}, Magic #{r.magic_number}) "
                    f"не присылает heartbeat {int(age_sec)}с (порог {int(grace_sec)}с)."
                ),
                recovery_title=f"Робот восстановлен: {r.name}",
                recovery_message=f"Робот {r.name} ({r.symbol or '—'}) снова онлайн.",
                reminder_cooldown_sec=reminder_cooldown_sec,
                symbol=r.symbol or None,
                account_login=acc.mt5_login if acc else None,
            )

        if (
            "robot_error_state" in rules
            and (r.live_status or "").upper() in {"ERROR", "CRASHED", "HALTED", "STOPPED_ERROR"}
            and not (weekend_closed and not is_crypto_symbol(r.symbol))
        ):
            await _emit(
                "robot_error_state",
                r.id,
                f"Robot Error: {r.name}",
                f"Robot {r.name} (Magic #{r.magic_number}, {r.symbol}) reported status {r.live_status}.",
                "critical",
                symbol=r.symbol,
            )

    # Prune stale offline_state entries older than 7 days to prevent unbounded JSON growth
    stale_cutoff = now_epoch - 7 * 86_400.0
    stale_keys = [
        k
        for k, v in offline_state.items()
        if isinstance(v, dict)
        and v.get("status") == "ONLINE"
        and float(v.get("last_notified_at") or 0.0) < stale_cutoff
    ]
    for sk in stale_keys:
        offline_state.pop(sk, None)
        offline_state_dirty = True

    if offline_state_dirty:
        await _save_offline_alert_state(db, offline_state)

    # 6. High-impact economic calendar countdown
    if "high_impact_news_soon" in rules:
        lead_min = int(rules["high_impact_news_soon"].get("lead_minutes", 15))
        window_end = now + timedelta(minutes=lead_min)
        upcoming = (
            (
                await db.execute(
                    select(EconomicEvent).where(
                        EconomicEvent.impact == "High",
                        EconomicEvent.event_time >= now,
                        EconomicEvent.event_time <= window_end,
                    )
                )
            )
            .scalars()
            .all()
        )
        for ev in upcoming:
            ev_utc = ev.event_time.astimezone(UTC) if ev.event_time.tzinfo else ev.event_time.replace(tzinfo=UTC)
            await _emit(
                "high_impact_news_soon",
                ev.id,
                f"High-Impact Event Soon: {ev.currency} — {ev.title}",
                f"Scheduled at {ev_utc.strftime('%H:%M UTC')} (Forecast: {ev.forecast or 'N/A'}).",
                "info",
                event_type="calendar_alert",
            )

    # 7. Vault profit target reached (strictly LIVE non-archived active accounts only)
    if "vault_profit_target" in rules:
        target_usd = float(rules["vault_profit_target"].get("threshold_usd", 500.0))
        realized = float(
            (
                await db.execute(
                    select(func.coalesce(func.sum(Deal.net_profit_usd), 0.0))
                    .join(TradingAccount, TradingAccount.id == Deal.account_id)
                    .where(
                        TradingAccount.is_demo.is_(False),
                        TradingAccount.is_archived.is_(False),
                        TradingAccount.is_active.is_(True),
                        Deal.entry_type.in_([1, 2, 3]),
                        Deal.deal_type.in_([0, 1]),
                    )
                )
            ).scalar_one()
            or 0.0
        )
        vaulted = abs(
            float(
                (
                    await db.execute(
                        select(func.coalesce(func.sum(BalanceOperation.amount_usd), 0.0))
                        .join(TradingAccount, TradingAccount.id == BalanceOperation.account_id)
                        .where(
                            TradingAccount.is_demo.is_(False),
                            TradingAccount.is_archived.is_(False),
                            TradingAccount.is_active.is_(True),
                            BalanceOperation.op_kind == "EXNESS_VAULT",
                            BalanceOperation.amount_usd < 0,
                        )
                    )
                ).scalar_one()
                or 0.0
            )
        )
        withdrawn = abs(
            float(
                (
                    await db.execute(
                        select(func.coalesce(func.sum(BalanceOperation.amount_usd), 0.0))
                        .join(TradingAccount, TradingAccount.id == BalanceOperation.account_id)
                        .where(
                            TradingAccount.is_demo.is_(False),
                            TradingAccount.is_archived.is_(False),
                            TradingAccount.is_active.is_(True),
                            BalanceOperation.op_kind == "WITHDRAWAL",
                            BalanceOperation.amount_usd < 0,
                        )
                    )
                ).scalar_one()
                or 0.0
            )
        )
        ready = realized - vaulted - withdrawn
        if ready >= target_usd:
            await _emit(
                "vault_profit_target",
                "portfolio",
                f"Vault Target Reached: ${ready:.2f}",
                f"Realized profit ready for Exness Vault (${ready:.2f}) exceeded target ${target_usd:.2f}.",
                "info",
            )

    return fired


async def run_worker_loop() -> None:
    logger.info("Huseynovlar Terminal Unified Worker started (News, Calendar, Market, Alerts)")
    settings = get_settings()

    engine = build_engine(settings.database_url)
    try:
        await reconcile_schema(engine)
    finally:
        await engine.dispose()

    await ws_hub.start_redis_bridge(settings.redis_url)
    session_factory = get_session_factory()
    cooldown_state: dict[str, float] = {}

    # Bound concurrent upstream network cycles to prevent thundering-herd spikes
    upstream_sem = asyncio.Semaphore(4)
    in_flight: dict[str, asyncio.Task[None]] = {}

    def _jitter(base_sec: float, ratio: float = 0.1) -> float:
        return base_sec + random.uniform(-base_sec * ratio, base_sec * ratio)

    def _dispatch_job(name: str, coro_factory) -> bool:
        existing = in_flight.get(name)
        if existing is not None and not existing.done():
            return False

        async def _runner() -> None:
            async with upstream_sem:
                try:
                    await coro_factory()
                except Exception as exc:  # noqa: BLE001 - worker loop must survive any failure
                    logger.warning("%s cycle error: %s", name, exc)

        in_flight[name] = asyncio.create_task(_runner())
        return True

    next_reconciliation = 0.0
    next_news = 0.0
    next_cal = 0.0
    next_mkt = 0.0
    next_tickers = 0.0
    next_bmap_sync = 0.0
    next_bmap_tick = 0.0

    try:
        while True:
            now_mono = time.monotonic()

            if (
                settings.balance_ledger_enabled
                and now_mono >= next_reconciliation
                and _dispatch_job("ledger_reconcile", lambda: reconcile_accounts(session_factory))
            ):
                next_reconciliation = now_mono + 60

            if settings.mt5_monitor_enabled:
                _dispatch_job("monitor_outbox", lambda: dispatch_projections(session_factory, ws_hub))

            if settings.balance_ledger_enabled and settings.balance_ledger_reads:
                _dispatch_job("ledger_outbox", lambda: dispatch_outbox(session_factory, ws_hub))

            if now_mono >= next_news:
                async def _job_news() -> None:
                    async with session_factory() as db:
                        await sync_news_cycle(db, settings)

                if _dispatch_job("news", _job_news):
                    next_news = now_mono + _jitter(60.0)

            if now_mono >= next_cal:
                async def _job_cal() -> None:
                    async with session_factory() as db:
                        await sync_calendar_cycle(db, settings)

                if _dispatch_job("calendar", _job_cal):
                    next_cal = now_mono + _jitter(900.0)

            if now_mono >= next_mkt:
                async def _job_mkt() -> None:
                    async with session_factory() as db:
                        await sync_market_cycle(db, settings)

                if _dispatch_job("market", _job_mkt):
                    next_mkt = now_mono + _jitter(120.0)

            if now_mono >= next_bmap_sync:
                async def _job_bmap_sync() -> None:
                    from app.modules.institutional.bmap_service import (
                        ensure_maritime_ingestor,
                        refresh_adsb_sources,
                        refresh_ais_sources,
                    )

                    ensure_maritime_ingestor()
                    await asyncio.gather(
                        refresh_ais_sources(),
                        refresh_adsb_sources(),
                        return_exceptions=True,
                    )

                if _dispatch_job("bmap_sync", _job_bmap_sync):
                    next_bmap_sync = now_mono + _jitter(120.0)

            if now_mono >= next_bmap_tick:
                try:
                    from app.modules.institutional.bmap_service import broadcast_bmap_tick

                    await broadcast_bmap_tick()
                except Exception as exc:  # noqa: BLE001
                    logger.warning("BMAP tick broadcast error: %s", exc)
                next_bmap_tick = now_mono + 15.0

            if now_mono >= next_tickers:
                async def _job_tickers() -> None:
                    from app.modules.assets.router import sync_market_tickers

                    async with session_factory() as db:
                        res = await sync_market_tickers(None, db=db, settings=settings)  # type: ignore[arg-type]
                        logger.info("Hourly MarketTicker sync completed: %s", res)

                if _dispatch_job("tickers", _job_tickers):
                    next_tickers = now_mono + _jitter(3600.0)

            async def _job_alerts() -> None:
                async with session_factory() as db:
                    await evaluate_alert_rules(db, settings, cooldown_state)

            _dispatch_job("alerts", _job_alerts)

            await asyncio.sleep(15.0 + random.uniform(-1.0, 1.0))
    finally:
        for task in in_flight.values():
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
        await ws_hub.stop_redis_bridge()
        await close_shared_http_client()


if __name__ == "__main__":
    asyncio.run(run_worker_loop())
