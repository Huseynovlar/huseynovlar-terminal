from __future__ import annotations

import contextlib
import json
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect, status
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import case, delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.crypto import hash_api_key
from app.core.database import get_db, get_session_factory
from app.core.deps import verify_account_api_key
from app.core.market_ws_hub import market_ws_hub
from app.core.money import account_amount_to_usd, sum_accounts_usd
from app.core.mt5_zones_store import record_zone_point
from app.core.robot_status import effective_robot_status
from app.core.robot_telemetry import normalize_telemetry, telemetry_time
from app.core.symbols import canonical_asset_code
from app.core.ws_hub import ws_hub
from app.db.models import (
    AssetHub,
    BalanceOperation,
    Deal,
    DiscoveredRobot,
    EquitySnapshot,
    IgnoredRobotMagic,
    MarketBar,
    OpenPositionLive,
    PendingCommand,
    Robot,
    RobotRejection,
    TradingAccount,
)
from app.modules.balance_ledger import history_sync
from app.modules.balance_ledger import schema_v1 as ledger_schema
from app.modules.balance_ledger.domain import money, report_usd
from app.modules.balance_ledger.flags import capture, capture_registered
from app.modules.balance_ledger.service import conflicts, event_payload, legacy_raw, record, record_anchor
from app.modules.mt5_monitor.schema_v1 import connections, store_projection, version_portfolio

router = APIRouter(prefix="/ingest", tags=["ingest"])

# MT5 ENUM_DEAL_TYPE values representing balance/treasury operations (not trading PnL)
BALANCE_DEAL_TYPES = {2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12}

INVALID_EA_NAMES = {"", "null", "(null)", "none", "unknown"}


def _has_real_ep_ipc_data(state_json: dict[str, Any] | None, discovery_source: str) -> bool:
    if not state_json or not isinstance(state_json, dict):
        return False
    src = str(state_json.get("source") or discovery_source or "").lower()
    if src == "chart_discovery":
        return False
    if discovery_source != "ep_ipc" and src != "ep_ipc":
        return False
    tel = state_json.get("telemetry")
    zones = state_json.get("zones") or (tel.get("zones") if isinstance(tel, dict) else None)
    if isinstance(zones, dict) and any(v not in (None, 0, "") for k, v in zones.items() if k != "bar_time"):
        return True
    if isinstance(tel, dict) and any(v not in (None, "", {}) for k, v in tel.items() if k != "hud"):
        return True
    return bool(state_json.get("strategy") or state_json.get("regime"))


def _is_chart_discovery_placeholder(candidate: Robot) -> bool:
    magic = candidate.magic_number or 0
    if not (100000 <= magic <= 999999):
        return False
    lsj = candidate.live_state_json if isinstance(candidate.live_state_json, dict) else {}
    if str(lsj.get("source") or "").lower() == "chart_discovery":
        return True
    tel = lsj.get("telemetry")
    zones = lsj.get("zones") or (tel.get("zones") if isinstance(tel, dict) else None)
    has_zones = isinstance(zones, dict) and any(v not in (None, 0, "") for k, v in zones.items() if k != "bar_time")
    has_tel = isinstance(tel, dict) and any(v not in (None, "", {}) for k, v in tel.items() if k != "hud")
    return not has_zones and not has_tel


def _ep_ipc_fallback_name(
    magic_number: int,
    symbol: str,
    state_json: dict[str, Any] | None,
) -> str:
    tel = state_json.get("telemetry") if isinstance(state_json, dict) else None
    tel = tel if isinstance(tel, dict) else {}
    for candidate in (
        tel.get("strategy"),
        tel.get("ea_name"),
        tel.get("name"),
        (state_json or {}).get("strategy"),
        (state_json or {}).get("program_name"),
        (state_json or {}).get("ea_name"),
    ):
        val = str(candidate or "").strip()
        if val and val.lower() not in INVALID_EA_NAMES and "bridge" not in val.lower():
            return val
    clean_sym = symbol.strip()
    if clean_sym:
        return f"{clean_sym} EA"
    return f"EA #{magic_number}"


def _is_valid_ea_candidate(
    magic_number: int,
    ea_name: str,
    version: str = "",
    timeframe: str = "",
    has_activity: bool = True,
    *,
    discovery_source: str = "",
    symbol: str = "",
    state_json: dict[str, Any] | None = None,
) -> bool:
    """Strict gate preventing phantom (null)/vauto/PERIOD_CURRENT/bridge/manual entries."""
    if magic_number <= 0 or not has_activity:
        return False
    clean_name = ea_name.strip()
    low_name = clean_name.lower()
    if low_name in INVALID_EA_NAMES:
        # Never drop real ep_ipc telemetry just because ea_name was omitted by the bridge/EA
        if discovery_source == "ep_ipc" and _has_real_ep_ipc_data(state_json, discovery_source):
            clean_name = _ep_ipc_fallback_name(magic_number, symbol, state_json)
            low_name = clean_name.lower()
        else:
            return False
    if "bridge" in low_name or "mt5bridge" in low_name:
        return False
    if version.strip().lower() == "vauto":
        return False
    return timeframe.strip().upper() != "PERIOD_CURRENT"


def _classify_balance_op(amount: float, comment: str, deal_type: int = 2) -> str:
    broker_kind = {
        3: "CREDIT", 4: "CHARGE", 5: "CORRECTION", 6: "BONUS", 7: "COMMISSION",
        8: "COMMISSION_DAILY", 9: "COMMISSION_MONTHLY", 10: "AGENT_DAILY", 11: "AGENT_MONTHLY", 12: "INTEREST",
    }.get(deal_type)
    if broker_kind:
        return broker_kind
    low = comment.lower()
    if "vault" in low or "хранилищ" in low:
        return "EXNESS_VAULT"
    if "allint" in low or "transfer" in low or "internal" in low:
        return "INTERNAL_TRANSFER"
    if "rebate" in low or "bonus" in low or "credit" in low:
        return "REBATE"
    return "DEPOSIT" if amount >= 0 else "WITHDRAWAL"


async def realized_trading_usd_today(db, account_ids, now):
    start_ms = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    currency = func.coalesce(func.nullif(Deal.currency_snapshot, ""), TradingAccount.currency)
    known = case((currency.in_(("USD", "USC")), Deal.net_profit_usd))
    valued = await db.scalar(select(case((func.count() == func.count(known), func.coalesce(func.sum(known), 0))))
                           .select_from(Deal).outerjoin(TradingAccount, Deal.account_id == TradingAccount.id).where(
        Deal.account_id.in_(account_ids), Deal.deal_type.in_([0, 1]),
        Deal.time_msc >= start_ms, Deal.time_msc < start_ms + 86400000,
    ))

    if valued is not None:
        return valued
    from app.modules.balance_ledger.router import attach_statement_quotes

    rows = (await db.execute(select(Deal, TradingAccount).join(TradingAccount, Deal.account_id == TradingAccount.id)
                             .where(Deal.account_id.in_(account_ids), Deal.deal_type.in_([0, 1]),
                                    Deal.time_msc >= start_ms, Deal.time_msc < start_ms + 86400000))).all()
    accounts = {account.id: account for _, account in rows}
    await attach_statement_quotes(db, [deal for deal, _ in rows], accounts)
    result = 0.0
    for deal, account in rows:
        value = report_usd(deal.net_profit, deal.currency_snapshot or account.currency,
                           deal.time_msc, getattr(deal, "_statement_quote", None))
        if value is None:
            return None
        result += value
    return result


async def _live_portfolio(db: AsyncSession, now: datetime) -> dict[str, Any]:
    """One USD aggregate for account snapshots and trade events; exact USC->USD truncation applies here."""
    live_accounts = (await db.scalars(select(TradingAccount).where(TradingAccount.is_demo.is_(False),
                                      TradingAccount.is_active.is_(True), TradingAccount.is_archived.is_(False))
                                      .execution_options(populate_existing=True))).all()
    portfolio: dict[str, Any] = {
        "total_balance_usd": sum_accounts_usd(live_accounts, "last_balance"),
        "total_equity_usd": sum_accounts_usd(live_accounts, "last_equity"),
        "total_floating_pnl_usd": sum_accounts_usd(live_accounts, "last_floating_pnl"),
        "accounts_count": len(live_accounts),
        "open_positions_count": 0,
        "active_robots_count": 0,
    }
    # Freshness of a portfolio requires a financial observation from every member.
    observed = [account.last_heartbeat_at for account in live_accounts if account.terminal_connected]
    if observed and len(observed) == len(live_accounts) and all(observed):
        portfolio["observed_at_ms"] = int(min(
            (stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)).timestamp() for stamp in observed
        ) * 1000)
    if live_accounts:
        live_ids = [a.id for a in live_accounts]
        portfolio["open_positions_count"] = (
            await db.execute(
                select(func.count()).select_from(OpenPositionLive).where(OpenPositionLive.account_id.in_(live_ids))
            )
        ).scalar_one()
        live_robots = (await db.execute(select(Robot).where(Robot.account_id.in_(live_ids)))).scalars().all()
        account_map = {a.id: a for a in live_accounts}
        portfolio["active_robots_count"] = sum(
            effective_robot_status(robot, account_map.get(robot.account_id), now) == "RUNNING" for robot in live_robots
        )
        realized_today = await realized_trading_usd_today(db, live_ids, now)
        portfolio["pnl_today_usd"] = (round(float(realized_today) + portfolio["total_floating_pnl_usd"], 2)
                                     if realized_today is not None else None)
    return portfolio


async def _resolve_asset_id_for_symbol(db: AsyncSession, raw_symbol: str) -> str | None:
    canon = canonical_asset_code(raw_symbol)
    if not canon:
        return None
    hub = (await db.execute(select(AssetHub).where(AssetHub.code == canon))).scalar_one_or_none()
    return hub.id if hub else None


async def _upsert_robot_telemetry(
    db: AsyncSession,
    account: TradingAccount,
    *,
    magic_number: int,
    ea_name: str = "",
    symbol: str = "",
    timeframe: str = "",
    version: str = "",
    status_str: str = "RUNNING",
    execution_ms: int = 0,
    state_json: dict[str, Any] | None = None,
    discovery_source: str = "ep_ipc",
    has_activity: bool = True,
    now: datetime,
) -> tuple[Robot | None, DiscoveredRobot | None]:
    """Update existing Robot telemetry ONLY. Never auto-insert into robots table.

    - Auto-reconciles a single chart_discovery placeholder (100000..999999) on the same
      (account_id, symbol/canonical_symbol) when real ep_ipc telemetry arrives.
    - Valid unknown EAs (including ep_ipc with fallback name) are staged into
      `discovered_robots` unless present in `ignored_robot_magics`.
    """
    robot = (
        await db.execute(
            select(Robot)
            .where(Robot.account_id == account.id, Robot.magic_number == magic_number)
            .order_by(Robot.last_heartbeat_at.desc())
            .limit(1)
            .with_for_update()
        )
    ).scalar_one_or_none()
    clean_ea = ea_name.strip()
    clean_sym = symbol.strip()
    clean_tf = timeframe.strip().upper()
    matched_asset_id = await _resolve_asset_id_for_symbol(db, clean_sym) if clean_sym else None
    if account.primary_asset_id is None and matched_asset_id is not None:
        account.primary_asset_id = matched_asset_id

    reconciled = False
    is_real_ep_ipc = _has_real_ep_ipc_data(state_json, discovery_source)

    # Auto-reconcile a unique chart_discovery placeholder on the same account & symbol/canonical_symbol
    if robot is None and is_real_ep_ipc and magic_number > 0 and clean_sym:
        ignored_check = (
            await db.execute(
                select(IgnoredRobotMagic).where(
                    IgnoredRobotMagic.account_id == account.id,
                    IgnoredRobotMagic.magic_number == magic_number,
                )
            )
        ).scalar_one_or_none()
        if ignored_check is not None:
            return None, None

        incoming_canon = canonical_asset_code(clean_sym)
        account_robots = (
            await db.execute(select(Robot).where(Robot.account_id == account.id).with_for_update())
        ).scalars().all()
        placeholders = []
        for cand in account_robots:
            if not _is_chart_discovery_placeholder(cand):
                continue
            cand_sym = (cand.symbol or "").strip()
            if not cand_sym:
                continue
            same_sym = cand_sym.upper() == clean_sym.upper()
            same_canon = bool(incoming_canon) and canonical_asset_code(cand_sym) == incoming_canon
            if same_sym or same_canon:
                placeholders.append(cand)
        if len(placeholders) == 1:
            robot = placeholders[0]
            robot.magic_number = magic_number
            reconciled = True

    if robot is not None:
        prev_src = str((robot.live_state_json or {}).get("source") or "").lower()
        if (
            discovery_source in ("sibling_chart", "chart_discovery")
            and robot.live_state_json
            and prev_src != "chart_discovery"
        ):
            return None, None
        if state_json and discovery_source == "ep_ipc":
            incoming_at = telemetry_time(state_json)
            previous_at = (
                None
                if (reconciled or prev_src == "chart_discovery")
                else telemetry_time(robot.live_state_json or {})
            )
            # Serialize per-robot updates; repeats and delayed packets cannot roll back HUD.
            if incoming_at and previous_at and incoming_at <= previous_at:
                return None, None
            event_type = state_json.get("event_type", "robot_state")
            if event_type not in ("robot_state", "heartbeat", "telemetry"):
                return None, None
            robot.live_status = status_str[:64]
            robot.live_state_json = normalize_telemetry(state_json, clean_sym or robot.symbol, account.currency)
        # Chart discovery carries no strategy data and must not erase or freshen it.
        if clean_ea and clean_ea.lower() not in INVALID_EA_NAMES:
            robot.program_name = clean_ea
        if clean_sym:
            robot.symbol = clean_sym
        if clean_tf and clean_tf != "PERIOD_CURRENT":
            robot.timeframe = clean_tf
        if robot.asset_id is None and matched_asset_id is not None:
            robot.asset_id = matched_asset_id
        clean_ver = version.strip()
        if clean_ver and clean_ver.lower() not in ("vauto", "auto", "unknown", "none", "null"):
            robot.version = clean_ver
        if execution_ms > 0:
            robot.last_execution_ms = execution_ms
        if discovery_source == "ep_ipc":
            robot.last_heartbeat_at = telemetry_time(state_json or {}) or now
        return robot, None

    # Unknown magic: NEVER auto-create in `robots`. Validate and stage into `discovered_robots`.
    if not _is_valid_ea_candidate(
        magic_number,
        clean_ea,
        version=version,
        timeframe=clean_tf,
        has_activity=has_activity,
        discovery_source=discovery_source,
        symbol=clean_sym,
        state_json=state_json,
    ):
        return None, None

    if clean_ea.lower() in INVALID_EA_NAMES and discovery_source == "ep_ipc":
        clean_ea = _ep_ipc_fallback_name(magic_number, clean_sym, state_json)

    ignored = (
        await db.execute(
            select(IgnoredRobotMagic).where(
                IgnoredRobotMagic.account_id == account.id,
                IgnoredRobotMagic.magic_number == magic_number,
            )
        )
    ).scalar_one_or_none()
    if ignored is not None:
        return None, None

    disc = (
        await db.execute(
            select(DiscoveredRobot).where(
                DiscoveredRobot.account_id == account.id,
                DiscoveredRobot.magic_number == magic_number,
            )
        )
    ).scalar_one_or_none()
    if disc is None:
        disc = DiscoveredRobot(
            account_id=account.id,
            magic_number=magic_number,
            ea_name=clean_ea[:120],
            symbol=clean_sym[:32],
            timeframe=clean_tf[:24],
            discovery_source=discovery_source[:32],
            sample_state_json=state_json or {},
            first_seen_at=now,
            last_seen_at=now,
        )
        db.add(disc)
        await db.flush()
    else:
        disc.ea_name = clean_ea[:120]
        if clean_sym:
            disc.symbol = clean_sym[:32]
        if clean_tf:
            disc.timeframe = clean_tf[:24]
        if state_json:
            disc.sample_state_json = state_json
        disc.last_seen_at = now
    return None, disc


class BootstrapPayload(BaseModel):
    mt5_login: str = ""
    mt5_server: str = ""
    currency: str = ""
    leverage: int = 0
    algo_trading_enabled: bool = False
    balance: float = 0.0
    equity: float = 0.0
    terminal_build: int = 0
    sent_at_utc: str = ""
    sent_at_msc: int = 0


class OpenPositionItem(BaseModel):
    position_ticket: int
    magic_number: int = 0
    symbol: str
    side: str
    volume: float
    open_price: float
    current_price: float
    point: float = 0.0
    sl: float = 0.0
    tp: float = 0.0
    swap: float = 0.0
    profit: float = 0.0
    commission: float = 0.0
    mae: float = 0.0
    mfe: float = 0.0
    open_time: int = 0
    comment: str = ""


class RobotLiveStateItem(BaseModel):
    model_config = ConfigDict(extra="allow")

    @model_validator(mode="before")
    @classmethod
    def accept_extended_payload(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        value = dict(value)
        state = dict(value.get("state_json") or {})
        for key, item in value.items():
            if key not in cls.model_fields:
                state[key] = item
        value["state_json"] = state
        for key in ("ea_name", "program_name", "symbol", "version", "updated_at_utc"):
            if value.get(key) is None:
                value[key] = ""
        for key in ("execution_ms", "seq", "updated_at_msc", "bid"):
            if value.get(key) is None:
                value[key] = 0
        if value.get("status") is None:
            value["status"] = "RUNNING"
        return value

    magic_number: int = Field(ge=0)
    ea_name: str = ""
    program_name: str = ""
    symbol: str = ""
    version: str = ""
    status: str = "RUNNING"
    execution_ms: int = 0
    seq: int = 0
    updated_at_utc: str = ""
    updated_at_msc: int = 0
    bid: float = 0.0
    state_json: dict[str, Any] = Field(default_factory=dict)


class SiblingChartEA(BaseModel):
    chart_id: int = 0
    symbol: str = ""
    timeframe: str = ""
    ea_name: str = ""
    magic_number: int = 0
    status: str = "ATTACHED"


class LedgerComponents(BaseModel):
    profit: str | None = None
    commission: str | None = None
    swap: str | None = None
    fee: str | None = None

    @model_validator(mode="after")
    def validate_amounts(self):
        for value in self.model_dump().values():
            if value is not None:
                money(value)
        return self


class LedgerSnapshot(BaseModel):
    broker_msc: int | None = Field(default=None, gt=0, le=2**63 - 1000, multiple_of=1000)
    reference: str = Field(min_length=1, max_length=128)
    time_msc: int = Field(gt=0)
    balance: str
    equity: str | None = None
    credit: str | None = None

    @model_validator(mode="after")
    def validate_amounts(self):
        for value in (self.balance, self.equity, self.credit):
            if value is not None:
                money(value)
        return self


class SnapshotPayload(BaseModel):
    ledger_snapshot: LedgerSnapshot | None = None
    balance: float
    equity: float
    floating_pnl: float = 0.0
    margin: float = 0.0
    free_margin: float = 0.0
    margin_level: float = 0.0
    algo_trading_enabled: bool = False
    terminal_connected: bool = True
    ping_ms: int = 0
    seq: int = 0
    sent_at_utc: str = ""
    sent_at_msc: int = 0
    updated_at_utc: str = ""
    symbol: str = ""
    bid: float = 0.0
    ask: float = 0.0
    spread_pts: int = 0
    open_positions: list[OpenPositionItem] = Field(default_factory=list)
    robot_states: list[RobotLiveStateItem] = Field(default_factory=list)
    sibling_eas: list[SiblingChartEA] = Field(default_factory=list)


class TradeEventPayload(BaseModel):
    ledger_components: LedgerComponents | None = None
    mt5_deal_ticket: int
    order_ticket: int = 0
    position_id: int = 0
    magic_number: int = 0
    symbol: str = ""
    deal_type: int = 0
    entry_type: int = 0
    volume: float = 0.0
    price: float = 0.0
    requested_price: float = 0.0
    slippage_pts: float = 0.0
    slippage_usd: float = 0.0
    spread_pts: float = 0.0
    exec_latency_ms: int = 0
    commission: float = 0.0
    swap: float = 0.0
    profit: float = 0.0
    fee: float = 0.0
    comment: str = ""
    ea_name: str = ""
    time_msc: int = 0
    sent_at_msc: int = 0


@router.post("/history-sync/handshake")
async def history_handshake(body: history_sync.Handshake, account=Depends(verify_account_api_key), db=Depends(get_db)):
    return await history_sync.handshake(db, account, body)


@router.post("/history-sync/batch")
async def history_batch(body: history_sync.HistoryBatch, account=Depends(verify_account_api_key), db=Depends(get_db)):
    return await history_sync.ingest(db, account, body)


@router.post("/history-sync/diagnostic")
async def history_diagnostic(
    body: history_sync.Diagnostic, account=Depends(verify_account_api_key), db=Depends(get_db)
):
    return await history_sync.report(db, account, body)


@router.get("/history-sync/state")
async def history_state(account=Depends(verify_account_api_key), db=Depends(get_db)):
    return await history_sync.state(db, account)


class BarItem(BaseModel):
    time: int
    open: float
    high: float
    low: float
    close: float
    volume: int = 0


class BarsPayload(BaseModel):
    symbol: str
    timeframe: str = Field(pattern="^(M1|M5|M15|M30|H1|H4|D1|W1)$")
    sent_at_msc: int = 0
    bars: list[BarItem] = Field(default_factory=list)


@router.post("/bootstrap")
async def ingest_bootstrap(
    body: BootstrapPayload,
    account: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    if await bridge_can_project(db, account.id):
        now_boot = datetime.now(UTC)
        account.last_seen_at = now_boot
        account.last_heartbeat_at = now_boot
        account.algo_trading_enabled = body.algo_trading_enabled
        account.terminal_connected = True
        if body.leverage > 0:
            account.leverage = body.leverage
        if body.balance:
            account.last_balance = body.balance
        if body.equity:
            account.last_equity = body.equity
        await db.commit()
    return {
        "account_id": account.id,
        "currency": account.currency,
        "currency_divisor": account.currency_divisor,
        "last_synced_deal_ticket": account.last_synced_deal_ticket,
    }


async def bridge_can_project(db, account_id, snapshot=None):
    return await bridge_snapshot_authority(db, account_id, snapshot) == "PRIMARY"


async def bridge_snapshot_authority(db, account_id, snapshot):
    if not get_settings().mt5_monitor_enabled:
        return "PRIMARY"
    row = (await db.execute(
        select(connections.c.id, connections.c.source_override, connections.c.pending_source,
               connections.c.captured_at_ms, connections.c.desired, connections.c.projection)
        .where(connections.c.account_id == account_id).with_for_update()
    )).one_or_none()
    if row is None:
        return "PRIMARY"
    if snapshot is not None:
        prior_capture = (row.projection or {}).get("bridge_capture_ms")
        if prior_capture and snapshot.sent_at_msc <= prior_capture:
            return "STALE"
    now_ms = datetime.now(UTC).timestamp() * 1000
    secondary = "SECONDARY" if snapshot is not None and -1000 <= now_ms - snapshot.sent_at_msc <= 30000 else "STALE"
    stale_monitor = row.source_override == "MT5_MONITORING" and (
        row.desired != "RUNNING" or now_ms - (row.captured_at_ms or 0) > 30000
    )
    if snapshot is not None and (row.pending_source == "TRADING_BRIDGE" or (not row.pending_source and stale_monitor)):
        if secondary == "STALE":
            return secondary
        if row.captured_at_ms and not row.captured_at_ms < snapshot.sent_at_msc <= now_ms + 1000:
            return secondary
        if not snapshot.terminal_connected or "open_positions" not in snapshot.model_fields_set:
            return secondary
        await db.execute(update(connections).where(connections.c.id == row.id).values(
            source_override="TRADING_BRIDGE", pending_source=None, source_epoch=connections.c.source_epoch + 1
        ))
        return "PRIMARY"
    return secondary if row.source_override == "MT5_MONITORING" else "PRIMARY"


@router.post("/snapshot")
async def ingest_snapshot(
    body: SnapshotPayload,
    account: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    now = datetime.now(UTC)
    authority = await bridge_snapshot_authority(db, account.id, body)
    if authority == "STALE":
        return {"pending_commands": []}
    primary = authority == "PRIMARY"
    div = account.currency_divisor or 1.0
    account.algo_trading_enabled = body.algo_trading_enabled
    account.last_ping_ms = max(0, body.ping_ms) if body.terminal_connected else 0
    if primary:
        ledger_enabled = capture(account.id) or await capture_registered(db, account.id)
        if ledger_enabled:
            await record_anchor(db, account, body)
        last_seen = account.last_seen_at
        if last_seen is not None and last_seen.tzinfo is None:
            last_seen = last_seen.replace(tzinfo=UTC)
        changed = (
            abs(account.last_equity - body.equity) > 1e-6
            or abs(account.last_balance - body.balance) > 1e-6
            or last_seen is None
            or (now - last_seen).total_seconds() >= 30
        )
        account.last_seen_at = now
        account.last_heartbeat_at = now
        account.terminal_connected = body.terminal_connected
        # Only a confirmed reading may replace the last balance with zero.
        verified_reading = (
            ledger_enabled and body.ledger_snapshot is not None
            and float(body.ledger_snapshot.balance) == body.balance and body.ledger_snapshot.equity is not None
            and float(body.ledger_snapshot.equity) == body.equity
            and "terminal_connected" in body.model_fields_set
        )
        if body.terminal_connected and (
            verified_reading or body.balance > 0 or body.equity > 0 or float(account.last_balance or 0.0) == 0.0
        ):
            account.last_balance = body.balance
            account.last_equity = body.equity
            account.last_floating_pnl = body.floating_pnl
            account.last_margin_level = body.margin_level
        balance_usd = account_amount_to_usd(account.last_balance, account.currency, div)
        equity_usd = account_amount_to_usd(account.last_equity, account.currency, div)
        floating_usd = account_amount_to_usd(account.last_floating_pnl, account.currency, div)

    updated_robots: list[Robot] = []
    discovered_candidates: list[DiscoveredRobot] = []
    seen_magics: set[int] = set()

    # 1. Process explicit robot_states (from MT5 Bridge / ep_ipc)
    snap_utc = body.updated_at_utc or body.sent_at_utc or now.isoformat()
    for rs in body.robot_states:
        tel = rs.state_json.get("telemetry")
        tel = tel if isinstance(tel, dict) else {}
        ea_label = rs.ea_name or rs.program_name or str(tel.get("ea_name") or rs.state_json.get("ea_name") or "")
        if "bridge" in ea_label.lower():
            continue
        sym = rs.symbol or str(rs.state_json.get("symbol") or body.symbol or "")
        tf = str(tel.get("timeframe") or rs.state_json.get("timeframe") or rs.state_json.get("tf") or "")
        enriched_state = dict(rs.state_json or {})
        eff_seq = rs.seq or body.seq or int(enriched_state.get("seq") or 0)
        eff_updated = rs.updated_at_utc or str(enriched_state.get("updated_at_utc") or snap_utc)
        eff_bid = rs.bid or body.bid or float(enriched_state.get("bid") or 0.0)
        if eff_seq > 0:
            enriched_state["seq"] = eff_seq
        if eff_updated:
            enriched_state["updated_at_utc"] = eff_updated
        if rs.updated_at_msc > 0:
            enriched_state["updated_at_msc"] = rs.updated_at_msc
        if eff_bid > 0:
            enriched_state["bid"] = eff_bid
        rs_source = str(enriched_state.get("source") or "ep_ipc").lower()
        disc_src = "chart_discovery" if rs_source == "chart_discovery" else "ep_ipc"
        robot, disc = await _upsert_robot_telemetry(
            db,
            account,
            magic_number=rs.magic_number,
            ea_name=ea_label,
            symbol=sym,
            timeframe=tf,
            version=rs.version or str(tel.get("version") or enriched_state.get("version") or ""),
            status_str=rs.status,
            execution_ms=rs.execution_ms,
            state_json=enriched_state,
            discovery_source=disc_src,
            has_activity=bool(enriched_state) or rs.execution_ms > 0 or eff_seq > 0,
            now=now,
        )
        if robot is not None:
            updated_robots.append(robot)
        elif disc is not None:
            discovered_candidates.append(disc)
        seen_magics.add(rs.magic_number)

    # 2. Process sibling-chart EA discoveries (skip Bridge, empty charts, PERIOD_CURRENT, indicators)
    for sea in body.sibling_eas:
        if "bridge" in (sea.ea_name or "").lower():
            continue
        if sea.magic_number > 0 and sea.magic_number not in seen_magics:
            robot, disc = await _upsert_robot_telemetry(
                db,
                account,
                magic_number=sea.magic_number,
                ea_name=sea.ea_name,
                symbol=sea.symbol or body.symbol,
                timeframe=sea.timeframe,
                status_str=sea.status or "ATTACHED",
                state_json={
                    "chart_id": sea.chart_id,
                    "timeframe": sea.timeframe,
                    "discovery_source": "sibling_chart",
                },
                discovery_source="sibling_chart",
                has_activity=(sea.timeframe or "").strip().upper() not in ("", "PERIOD_CURRENT"),
                now=now,
            )
            if robot is not None:
                updated_robots.append(robot)
            elif disc is not None:
                discovered_candidates.append(disc)
            seen_magics.add(sea.magic_number)

    # 3. Replace live open positions for this account atomically & stage active unknown magic numbers
    if primary:
        await db.execute(delete(OpenPositionLive).where(OpenPositionLive.account_id == account.id))
    for p in body.open_positions:
        if primary:
            db.add(OpenPositionLive(
                account_id=account.id,
                position_ticket=p.position_ticket,
                magic_number=p.magic_number,
                symbol=p.symbol.upper(),
                side=p.side.upper(),
                volume=p.volume,
                open_price=p.open_price,
                current_price=p.current_price,
                sl=p.sl,
                tp=p.tp,
                swap=p.swap,
                profit=p.profit,
                profit_usd=round((p.profit + p.swap + p.commission) / div, 4),
                mae_usd=round(p.mae / div, 4),
                mfe_usd=round(p.mfe / div, 4),
                open_time=p.open_time,
                comment=p.comment,
                updated_at=now,
            ))
        if p.magic_number > 0 and p.magic_number not in seen_magics:
            robot, disc = await _upsert_robot_telemetry(
                db,
                account,
                magic_number=p.magic_number,
                ea_name=p.comment if p.comment and len(p.comment) <= 64 else "",
                symbol=p.symbol,
                status_str="ACTIVE_POSITION",
                state_json={"discovery_source": "open_position"},
                discovery_source="open_position",
                has_activity=True,
                now=now,
            )
            if robot is not None:
                updated_robots.append(robot)
            elif disc is not None:
                discovered_candidates.append(disc)
            seen_magics.add(p.magic_number)

    if primary and changed:
        db.add(
            EquitySnapshot(
                account_id=account.id,
                balance_usd=balance_usd,
                equity_usd=equity_usd,
                floating_pnl_usd=floating_usd,
                margin_level=body.margin_level,
                open_positions_count=len(body.open_positions),
                recorded_at=now,
            )
        )

    # Fetch and consume pending Kill-Switch commands (if any)
    cmds = (
        (
            await db.execute(
                select(PendingCommand).where(
                    PendingCommand.account_id == account.id, PendingCommand.consumed.is_(False)
                ).with_for_update()
            )
        )
        .scalars()
        .all()
    )
    cmd_list = [{"id": c.id, "command": c.command, "payload": c.payload} for c in cmds]
    for c in cmds:
        c.consumed = True

    await db.flush()

    if primary:
        position_payload = [
            {
                "ticket": p.position_ticket,
                "position_ticket": p.position_ticket,
                "account_id": account.id,
                "account_name": account.name,
                "symbol": p.symbol.upper(),
                "side": p.side.upper(),
                "volume": p.volume,
                "open_price": p.open_price,
                "current_price": p.current_price,
                "point": p.point,
                "sl": p.sl,
                "tp": p.tp,
                "profit": p.profit,
                "profit_usd": round((p.profit + p.swap + p.commission) / div, 4),
                "swap": p.swap,
                "commission": p.commission,
                "open_time_utc": datetime.fromtimestamp(p.open_time, UTC).isoformat() if p.open_time > 0 else None,
                "open_time": p.open_time,
                "magic": p.magic_number,
                "magic_number": p.magic_number,
            }
            for p in body.open_positions
        ]
        portfolio = (
            await version_portfolio(db, now) if get_settings().mt5_monitor_enabled else await _live_portfolio(db, now)
        )
        snapshot_data = {
            "account_id": account.id,
            "mt5_login": account.mt5_login,
            "account_name": account.name,
            "currency": account.currency,
            "balance_usd": balance_usd,
            "equity_usd": equity_usd,
            "floating_pnl_usd": floating_usd,
            "margin_usd": round(body.margin / div, 4),
            "free_margin_usd": round(body.free_margin / div, 4),
            "positions": position_payload,
            "portfolio": portfolio,
            "margin_level": body.margin_level,
            "algo_trading_enabled": body.algo_trading_enabled,
            "terminal_connected": body.terminal_connected,
            "ping_ms": max(0, body.ping_ms) if body.terminal_connected else None,
            "symbol": body.symbol.upper(),
            "bid": body.bid,
            "ask": body.ask,
            "spread_pts": body.spread_pts,
            "open_count": len(body.open_positions),
            "ts": now.isoformat(),
        }
        if get_settings().mt5_monitor_enabled:
            snapshot_data.update(source="TRADING_BRIDGE", bridge_capture_ms=body.sent_at_msc)
            await store_projection(db, account.id, snapshot_data)
    await db.commit()
    if primary:
        await ws_hub.broadcast("snapshot", snapshot_data)
        await ws_hub.broadcast("account_update", snapshot_data)
        await ws_hub.broadcast("positions_update", {"account_id": account.id, "positions": position_payload,
            "financial_cursor": snapshot_data.get("financial_cursor")})

    if body.symbol.strip() and body.bid > 0:
        canon_sym = canonical_asset_code(body.symbol) or body.symbol.strip().upper()
        eff_ask = body.ask if body.ask > 0 else body.bid
        ts_now_ms = int(now.timestamp() * 1000)
        entry = market_ws_hub.record_tick(
            canon_sym,
            body.bid,
            eff_ask,
            source="mt5_live",
            min_interval=0.15,
            ts_ms=ts_now_ms,
        )
        await ws_hub.broadcast(
            "tick",
            {
                "symbol": canon_sym,
                "raw_symbol": body.symbol.strip().upper(),
                "bid": body.bid,
                "ask": eff_ask,
                "price": round((body.bid + eff_ask) / 2.0, 5),
                "bid_size": float(entry.get("bid_size", 1.0)) if entry else 1.0,
                "ask_size": float(entry.get("ask_size", 1.0)) if entry else 1.0,
                "side": str(entry.get("side") or "buy") if entry else "buy",
                "spread_pts": body.spread_pts,
                "ts_ms": int(entry.get("ts_ms") or ts_now_ms) if entry else ts_now_ms,
                "source": "mt5_live",
                "provider": "mt5_live",
            },
        )

    for robot in updated_robots:
        r_state = robot.live_state_json or {}
        await ws_hub.broadcast(
            "robot_state",
            {
                "robot_id": robot.id,
                "account_id": account.id,
                "account_name": account.name,
                "account_login": account.mt5_login,
                "account_currency": account.currency,
                "program_name": robot.program_name,
                "version": robot.version,
                "magic_number": robot.magic_number,
                "name": robot.name,
                "symbol": robot.symbol,
                "live_status": effective_robot_status(robot, account, now),
                "live_state_json": r_state,
                "seq": int(r_state.get("seq") or body.seq or 0),
                "updated_at_utc": str(r_state.get("updated_at_utc") or body.updated_at_utc or now.isoformat()),
                "last_execution_ms": robot.last_execution_ms,
                "last_heartbeat_at": robot.last_heartbeat_at.isoformat() if robot.last_heartbeat_at else None,
            },
        )
        ea_telemetry = r_state.get("telemetry") if isinstance(r_state.get("telemetry"), dict) else {}
        raw_zones = r_state.get("zones") or ea_telemetry.get("zones")
        z_sell = z_mean = z_fair = z_buy = 0.0
        z_bar_time = 0
        if isinstance(raw_zones, dict):
            z_bar_time = int(raw_zones.get("bar_time") or 0)
            z_sell = float(raw_zones.get("sell") or 0.0)
            z_mean = float(raw_zones.get("mean") or 0.0)
            z_fair = float(raw_zones.get("fair") or 0.0)
            z_buy = float(raw_zones.get("buy") or 0.0)
        elif any(float(ea_telemetry.get(k) or r_state.get(k) or 0.0) > 0 for k in ("bb_upper", "bb_mid", "bb_lower")):
            z_bar_time = (int(now.timestamp()) // 300) * 300
            z_sell = float(ea_telemetry.get("bb_upper") or r_state.get("bb_upper") or 0.0)
            z_mean = float(ea_telemetry.get("bb_mid") or r_state.get("bb_mid") or 0.0)
            z_fair = float(ea_telemetry.get("vwap") or r_state.get("vwap") or z_mean or 0.0)
            z_buy = float(ea_telemetry.get("bb_lower") or r_state.get("bb_lower") or 0.0)

        if z_bar_time > 0 and (z_sell > 0 or z_buy > 0 or z_mean > 0):
            z_tf = str(r_state.get("timeframe") or r_state.get("tf") or "M5")
            zone_evt = await record_zone_point(
                robot.symbol or body.symbol,
                z_tf,
                z_bar_time,
                z_sell,
                z_mean,
                z_fair,
                z_buy,
                db=db,
            )
            if zone_evt:
                await ws_hub.broadcast("mt5_zones.update", zone_evt)

    await db.commit()
    for disc in discovered_candidates:
        await ws_hub.broadcast_entity_changed(
            "discovered_robot",
            "upsert",
            disc.id,
            {
                "account_id": account.id,
                "magic_number": disc.magic_number,
                "ea_name": disc.ea_name,
                "symbol": disc.symbol,
                "timeframe": disc.timeframe,
            },
        )
    return {
        "status": "ok",
        "pending_commands": cmd_list,
        "robots_updated": len(updated_robots),
        "discovered_count": len(discovered_candidates),
    }


@router.post("/trade-event")
async def ingest_trade_event(
    body: TradeEventPayload,
    account: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    div = account.currency_divisor or 1.0
    now = datetime.now(UTC)

    ledger_enabled = capture(account.id) or await capture_registered(db, account.id)
    if ledger_enabled:
        raw = event_payload(body)
        event_id = await record(db, account, raw, origin="bridge", reference=str(body.mt5_deal_ticket))

    # Separate balance/treasury/Vault operations from trading deals
    if body.deal_type in BALANCE_DEAL_TYPES or not body.symbol.strip():
        exists = (
            await db.execute(
                select(BalanceOperation).where(
                    BalanceOperation.account_id == account.id,
                    BalanceOperation.mt5_deal_ticket == body.mt5_deal_ticket,
                )
            )
        ).scalar_one_or_none()
        if exists:
            if ledger_enabled:
                await record(db, account, legacy_raw(exists), origin="balance_operations", reference=exists.id)
                await db.commit()
            return {"status": "duplicate", "kind": "balance_operation"}

        op_kind = _classify_balance_op(body.profit, body.comment, body.deal_type)
        amount_usd = report_usd(body.profit, account.currency, body.time_msc)
        op = BalanceOperation(
                account_id=account.id,
                mt5_deal_ticket=body.mt5_deal_ticket,
                op_kind=op_kind,
                currency_snapshot=account.currency,
                amount=body.profit,
                amount_usd=amount_usd,
                comment=body.comment,
                time_msc=body.time_msc,
        )
        db.add(op)
        if ledger_enabled:
            await db.flush()
            await record(db, account, raw, origin="balance_operations", reference=op.id)
        if body.mt5_deal_ticket > account.last_synced_deal_ticket:
            account.last_synced_deal_ticket = body.mt5_deal_ticket
        await db.commit()
        await ws_hub.broadcast(
            "trade_event",
            {
                "kind": "balance_operation",
                "account_id": account.id,
                "op_kind": op_kind,
                "amount_usd": amount_usd,
                "time_msc": body.time_msc,
            },
        )
        return {"status": "recorded", "kind": "balance_operation", "op_kind": op_kind}

    # Trading deal — idempotent by (account_id, mt5_deal_ticket)
    exists_deal = (
        await db.execute(
            select(Deal).where(Deal.account_id == account.id, Deal.mt5_deal_ticket == body.mt5_deal_ticket)
        )
    ).scalar_one_or_none()
    if exists_deal:
        if ledger_enabled:
            stored = legacy_raw(exists_deal)
            await record(db, account, stored, origin="deals", reference=exists_deal.id)
            enrich_magic = (exists_deal.magic_number is None and raw["precision"] == "WIRE_DECIMAL"
                            and "magic_number" in body.model_fields_set
                            and all(value is not None for value in raw["components"].values())
                            and (exists_deal.volume, exists_deal.price) == (body.volume, body.price)
                            and not conflicts(raw, stored) and await db.scalar(select(ledger_schema.events.c.conflict)
                                .where(ledger_schema.events.c.id == event_id)) is False)
            if enrich_magic:
                exists_deal.magic_number = body.magic_number
                exists_deal.requested_price = body.requested_price
                exists_deal.slippage_pts = body.slippage_pts
                exists_deal.slippage_usd = round(body.slippage_usd / div, 4) if body.slippage_usd else 0.0
                exists_deal.spread_pts = body.spread_pts
                exists_deal.exec_latency_ms = max(0, body.exec_latency_ms)
            await db.commit()
            if enrich_magic:
                await ws_hub.broadcast_entity_changed(
                    "trade", "updated", {"id": account.id, "account_id": account.id, "history_until": None},
                )
        return {"status": "duplicate", "kind": "deal"}

    sym = body.symbol.strip().upper()
    net_profit = body.profit + body.commission + body.swap + body.fee
    net_profit_usd = report_usd(net_profit, account.currency, body.time_msc)
    slippage_usd = round(body.slippage_usd / div, 4) if body.slippage_usd else 0.0

    deal_row = Deal(
        account_id=account.id,
        mt5_deal_ticket=body.mt5_deal_ticket,
        order_ticket=body.order_ticket,
        position_id=body.position_id,
        magic_number=body.magic_number,
        symbol=sym,
        deal_type=body.deal_type,
        entry_type=body.entry_type,
        volume=body.volume,
        price=body.price,
        requested_price=body.requested_price,
        slippage_pts=body.slippage_pts,
        currency_snapshot=account.currency,
        slippage_usd=slippage_usd,
        spread_pts=body.spread_pts,
        exec_latency_ms=max(0, body.exec_latency_ms),
        commission=body.commission,
        swap=body.swap,
        profit=body.profit,
        fee=body.fee,
        net_profit=net_profit,
        net_profit_usd=net_profit_usd,
        comment=body.comment,
        time_msc=body.time_msc,
    )
    db.add(deal_row)
    if ledger_enabled:
        await db.flush()
        await record(db, account, raw, origin="deals", reference=deal_row.id)

    disc_from_trade: DiscoveredRobot | None = None
    if body.magic_number > 0:
        _, disc_from_trade = await _upsert_robot_telemetry(
            db,
            account,
            magic_number=body.magic_number,
            ea_name=body.ea_name,
            symbol=sym,
            status_str="TRADING",
            state_json={"last_deal_ticket": body.mt5_deal_ticket, "discovery_source": "trade_event"},
            discovery_source="trade_event",
            has_activity=True,
            now=now,
        )

    if body.mt5_deal_ticket > account.last_synced_deal_ticket:
        account.last_synced_deal_ticket = body.mt5_deal_ticket
    portfolio = (
        await version_portfolio(db, now) if get_settings().mt5_monitor_enabled else await _live_portfolio(db, now)
    )
    await db.commit()

    await ws_hub.broadcast(
        "trade_event",
        {
            "kind": "deal",
            "id": deal_row.id,
            "account_id": account.id,
            "account_name": account.name,
            "account_login": account.mt5_login,
            "symbol": sym,
            "magic_number": body.magic_number,
            "entry_type": body.entry_type,
            "deal_type": body.deal_type,
            "volume": body.volume,
            "price": body.price,
            "currency": account.currency,
            "commission": body.commission,
            "swap": body.swap,
            "commission_usd": report_usd(body.commission, account.currency, body.time_msc),
            "swap_usd": report_usd(body.swap, account.currency, body.time_msc),
            "net_profit_usd": net_profit_usd,
            "slippage_pts": body.slippage_pts,
            "slippage_usd": slippage_usd,
            "comment": body.comment,
            "time_msc": body.time_msc,
            "portfolio": portfolio,
        },
    )
    if disc_from_trade is not None:
        await ws_hub.broadcast_entity_changed(
            "discovered_robot",
            "upsert",
            disc_from_trade.id,
            {
                "account_id": account.id,
                "magic_number": disc_from_trade.magic_number,
                "ea_name": disc_from_trade.ea_name,
            },
        )
    return {"status": "recorded", "kind": "deal", "net_profit_usd": net_profit_usd}


@router.post("/bars")
async def ingest_bars(
    body: BarsPayload,
    _: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    sym = body.symbol.strip().upper()
    upserted = 0
    latest_bar: BarItem | None = None
    for b in body.bars:
        existing = (
            await db.execute(
                select(MarketBar).where(
                    MarketBar.symbol == sym, MarketBar.timeframe == body.timeframe, MarketBar.bar_time == b.time
                )
            )
        ).scalar_one_or_none()
        if existing:
            existing.open = b.open
            existing.high = b.high
            existing.low = b.low
            existing.close = b.close
            existing.volume = b.volume
        else:
            db.add(
                MarketBar(
                    symbol=sym,
                    timeframe=body.timeframe,
                    bar_time=b.time,
                    open=b.open,
                    high=b.high,
                    low=b.low,
                    close=b.close,
                    volume=b.volume,
                )
            )
        if latest_bar is None or b.time >= latest_bar.time:
            latest_bar = b
        upserted += 1
    await db.commit()

    if latest_bar is not None:
        bar_dict = {
            "time": latest_bar.time,
            "open": latest_bar.open,
            "high": latest_bar.high,
            "low": latest_bar.low,
            "close": latest_bar.close,
            "volume": latest_bar.volume,
        }
        await ws_hub.broadcast(
            "bar_update",
            {
                "symbol": canonical_asset_code(sym) or sym,
                "raw_symbol": sym,
                "timeframe": body.timeframe,
                **bar_dict,
                "bar": bar_dict,
            },
        )
    return {"status": "ok", "upserted": upserted}


class TickItem(BaseModel):
    time_msc: int = 0
    bid: float
    ask: float = 0.0


class PositionTickItem(BaseModel):
    position_ticket: int
    current_price: float
    profit: float
    swap: float = 0.0
    commission: float = 0.0


class TicksPayload(BaseModel):
    symbol: str
    sent_at_msc: int = 0
    ticks: list[TickItem] = Field(default_factory=list)
    position_pnl: list[PositionTickItem] = Field(default_factory=list)


def _position_tick_event(body: TicksPayload, account: TradingAccount) -> dict[str, Any]:
    return {
        "account_id": account.id,
        "symbol": body.symbol.upper(),
        "positions": [
            {
                "position_ticket": p.position_ticket,
                "current_price": p.current_price,
                "profit": p.profit,
                "swap": p.swap,
                "commission": p.commission,
                "profit_usd": account_amount_to_usd(
                    p.profit + p.swap + p.commission,
                    getattr(account, "currency", None),
                    getattr(account, "currency_divisor", None),
                    decimals=4,
                ),
            }
            for p in body.position_pnl
        ],
    }


async def publish_bridge_positions(db, body, account):
    if not await bridge_can_project(db, account.id):
        return
    event = _position_tick_event(body, account)
    if get_settings().mt5_monitor_enabled:
        epoch = await db.scalar(select(connections.c.source_epoch).where(connections.c.account_id == account.id))
        if epoch is not None:
            event["source_epoch"] = epoch
    await ws_hub.broadcast("position_tick", event)


async def _process_mt5_ticks(symbol: str, ticks: list[TickItem]) -> int:
    raw_sym = symbol.strip().upper()
    canon_sym = canonical_asset_code(raw_sym) or raw_sym
    if not canon_sym or not ticks:
        return 0
    recorded = 0
    last_entry: dict[str, Any] | None = None
    now_ms = int(datetime.now(UTC).timestamp() * 1000)
    for t in ticks[-80:]:
        if t.bid <= 0:
            continue
        eff_ask = t.ask if t.ask >= t.bid else t.bid
        raw_ts = int(t.time_msc or 0)
        eff_ts = now_ms if (raw_ts <= 0 or abs(now_ms - raw_ts) > 600_000) else raw_ts
        entry = market_ws_hub.record_tick(
            canon_sym,
            t.bid,
            eff_ask,
            source="mt5_live",
            min_interval=0.0,
            ts_ms=eff_ts,
        )
        if entry:
            last_entry = entry
            recorded += 1
    if last_entry is not None:
        await ws_hub.broadcast("tick", {**last_entry, "raw_symbol": raw_sym})
    return recorded


@router.post("/ticks")
async def ingest_ticks(
    body: TicksPayload,
    account: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Ingest sub-second / 1-second millisecond CopyTicks batches from ExnessPanelBridge.mq5."""
    recorded = await _process_mt5_ticks(body.symbol, body.ticks)
    if body.position_pnl:
        await publish_bridge_positions(db, body, account)
    return {"status": "ok", "recorded": recorded}


class RejectionEventIn(BaseModel):
    magic_number: int = 0
    symbol: str = Field(min_length=1, max_length=32)
    timestamp_utc_ms: int = Field(gt=0)
    side: str = Field(default="BUY")
    entry_price: float = Field(default=0.0, ge=0.0)
    reason_mask: list[str] | str = Field(default_factory=list)
    features_json: dict[str, Any] = Field(default_factory=dict)
    shadow_outcome_r: float | None = None
    source: str = Field(default="ep_ipc", max_length=32)


class RejectionsBatchPayload(BaseModel):
    events: list[RejectionEventIn] = Field(default_factory=list, max_length=500)


@router.post("/rejections")
async def ingest_robot_rejections(
    body: RejectionsBatchPayload,
    account: TradingAccount = Depends(verify_account_api_key),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Idempotently ingest EA candidate rejection events from ep_ipc / MT5 bridge (read-only quant diagnostics)."""
    from sqlalchemy.dialects.postgresql import insert as pg_insert
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

    from app.modules.quant_lab.service import normalize_reason_mask

    if not body.events:
        return {"status": "ok", "inserted": 0}

    dialect = db.bind.dialect.name if db.bind is not None else "postgresql"
    inserted = 0
    for ev in body.events[:500]:
        reasons = normalize_reason_mask(ev.reason_mask)
        if not reasons:
            continue
        side_norm = ev.side.strip().upper()
        if side_norm not in ("BUY", "SELL"):
            side_norm = "BUY"
        sym = canonical_asset_code(ev.symbol) or ev.symbol.strip().upper()
        values = {
            "account_id": account.id,
            "magic_number": int(ev.magic_number),
            "symbol": sym,
            "timestamp_utc_ms": int(ev.timestamp_utc_ms),
            "side": side_norm,
            "entry_price": float(ev.entry_price or 0.0),
            "reason_mask": reasons,
            "features_json": dict(ev.features_json or {}),
            "shadow_outcome_r": ev.shadow_outcome_r,
            "shadow_status": "EVALUATED_TICKS" if ev.shadow_outcome_r is not None else "PENDING",
            "source": ev.source or "ep_ipc",
        }
        if dialect == "postgresql":
            stmt = (
                pg_insert(RobotRejection)
                .values(**values)
                .on_conflict_do_nothing(constraint="uq_robot_rejection_identity")
            )
        else:
            stmt = sqlite_insert(RobotRejection).values(**values).prefix_or_ignore()
        res = await db.execute(stmt)
        if res.rowcount:
            inserted += int(res.rowcount)

    await db.commit()
    return {"status": "ok", "inserted": inserted}


async def _auth_mt5_ws_account(ws: WebSocket, db: AsyncSession) -> TradingAccount | None:
    raw_key = ws.query_params.get("api_key") or ws.headers.get("x-account-api-key") or ""
    raw_key = raw_key.strip()
    if not raw_key:
        return None
    digest = hash_api_key(raw_key)
    return (
        await db.execute(
            select(TradingAccount).where(TradingAccount.api_key_hash == digest, TradingAccount.is_active.is_(True))
        )
    ).scalar_one_or_none()


_active_ingest_ws: dict[str, WebSocket] = {}


@router.websocket("/ws")
async def ingest_ws_stream(ws: WebSocket) -> None:
    """Persistent real-time WebSocket stream for MT5 ExnessPanelBridge.mq5 v2.33 (wss://)."""
    db_override = ws.app.dependency_overrides.get(get_db)

    async def _with_db(fn: Any) -> Any:
        if db_override is not None:
            gen = db_override()
            session = await anext(gen)
            try:
                return await fn(session)
            finally:
                with contextlib.suppress(StopAsyncIteration):
                    await anext(gen)
        factory = get_session_factory()
        async with factory() as session:
            return await fn(session)

    account: TradingAccount | None = await _with_db(lambda db: _auth_mt5_ws_account(ws, db))
    if account is None:
        with contextlib.suppress(WebSocketDisconnect, RuntimeError):
            await ws.close(code=status.WS_1008_POLICY_VIOLATION, reason="Invalid account API key")
        return

    acc_id = account.id
    previous_ws = _active_ingest_ws.get(acc_id)
    if previous_ws is not None and previous_ws is not ws:
        with contextlib.suppress(Exception):
            await previous_ws.close(code=status.WS_1000_NORMAL_CLOSURE, reason="Superseded by new connection")

    try:
        await ws.accept()
        _active_ingest_ws[acc_id] = ws
        await ws.send_text(json.dumps({"type": "welcome", "account_id": acc_id, "bridge_min_ver": "2.33"}))
    except (WebSocketDisconnect, RuntimeError):
        if _active_ingest_ws.get(acc_id) is ws:
            _active_ingest_ws.pop(acc_id, None)
        return

    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict):
                continue

            mtype = str(msg.get("type") or "")
            try:
                if mtype == "ping":
                    await ws.send_text(json.dumps({"type": "pong"}))
                elif mtype == "tick":
                    sym = str(msg.get("symbol") or "")
                    bid = float(msg.get("bid") or 0.0)
                    ask = float(msg.get("ask") or bid)
                    tmsc = int(msg.get("time_msc") or 0)
                    if sym and bid > 0:
                        await _process_mt5_ticks(sym, [TickItem(time_msc=tmsc, bid=bid, ask=ask)])
                elif mtype == "ticks":
                    parsed = TicksPayload.model_validate(msg)
                    await _process_mt5_ticks(parsed.symbol, parsed.ticks)
                    if parsed.position_pnl:
                        async def publish_position_tick(db, ticks=parsed):
                            await publish_bridge_positions(db, ticks, account)
                        await _with_db(publish_position_tick)
                elif mtype == "snapshot":

                    async def _do_snap(db: AsyncSession, payload_dict: dict[str, Any] = msg) -> dict[str, Any]:
                        acc_row = await db.get(TradingAccount, acc_id)
                        if not acc_row:
                            return {"pending_commands": []}
                        snap_body = SnapshotPayload.model_validate(payload_dict)
                        return await ingest_snapshot(snap_body, acc_row, db)

                    snap_res = await _with_db(_do_snap)
                    cmds = snap_res.get("pending_commands") or []
                    if cmds:
                        await ws.send_text(json.dumps({"type": "commands", "pending_commands": cmds}))
                elif mtype == "bars":

                    async def _do_bars(db: AsyncSession, payload_dict: dict[str, Any] = msg) -> None:
                        acc_row = await db.get(TradingAccount, acc_id)
                        if acc_row:
                            bars_body = BarsPayload.model_validate(payload_dict)
                            await ingest_bars(bars_body, acc_row, db)

                    await _with_db(_do_bars)
                elif mtype == "trade_event":

                    async def _do_trade(db: AsyncSession, payload_dict: dict[str, Any] = msg) -> str | None:
                        acc_row = await db.get(TradingAccount, acc_id)
                        if acc_row:
                            ev_body = TradeEventPayload.model_validate(payload_dict)
                            acknowledged = ev_body.ledger_components is not None and (
                                capture(acc_id) or await capture_registered(db, acc_id)
                            )
                            result = await ingest_trade_event(ev_body, acc_row, db)
                            return result["status"] if acknowledged else None
                        return None

                    acknowledged = await _with_db(_do_trade)
                    if acknowledged:
                        await ws.send_text(json.dumps({"type": "trade_ack", "ticket": str(msg["mt5_deal_ticket"]),
                                                       "status": acknowledged}))
                elif mtype == "command_ack":
                    await ws_hub.broadcast(
                        "kill_switch.ack",
                        {
                            "account_id": acc_id,
                            "command_id": str(msg.get("command_id") or ""),
                            "command": str(msg.get("command") or ""),
                            "status": str(msg.get("status") or "CONFIRMED"),
                            "latency_ms": int(msg.get("latency_ms") or 0),
                            "detail": str(msg.get("detail") or ""),
                            "ts": datetime.now(UTC).isoformat(),
                        },
                    )
                elif mtype == "bootstrap":

                    async def _do_boot(db: AsyncSession, payload_dict: dict[str, Any] = msg) -> dict[str, Any]:
                        acc_row = await db.get(TradingAccount, acc_id)
                        if not acc_row:
                            return {}
                        boot_body = BootstrapPayload.model_validate(payload_dict)
                        return await ingest_bootstrap(boot_body, acc_row, db)

                    boot_res = await _with_db(_do_boot)
                    await ws.send_text(json.dumps({"type": "bootstrap_ack", **boot_res}))
            except Exception as frame_exc:
                await ws.send_text(json.dumps({"type": "error", "frame": mtype, "detail": str(frame_exc)[:200]}))
    except WebSocketDisconnect:
        pass
    finally:
        if _active_ingest_ws.get(acc_id) is ws:
            _active_ingest_ws.pop(acc_id, None)
