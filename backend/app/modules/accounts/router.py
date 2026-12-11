from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import case, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.crypto import decrypt_secret, encrypt_secret, generate_account_api_key
from app.core.database import get_db
from app.core.deps import get_current_user, record_audit, require_admin
from app.core.ip_utils import extract_client_ip
from app.core.money import account_amount_to_usd, sum_accounts_usd
from app.core.pagination import Page
from app.core.robot_status import effective_robot_status
from app.core.robot_telemetry import normalize_telemetry
from app.core.symbols import canonical_asset_code, sql_symbol_match
from app.core.ws_hub import ws_hub
from app.db.models import (
    BalanceOperation,
    Deal,
    DiscoveredRobot,
    ExnessProfile,
    OpenPositionLive,
    Robot,
    TradingAccount,
    User,
)
from app.modules.accounts.bridge_tools import serialize_broker_badge
from app.modules.accounts.identity import find_mt5_account, mt5_server_identity
from app.modules.accounts.identity import resolve_account as _resolve_account
from app.modules.accounts.robots_extra import extra_router
from app.modules.balance_ledger import schema_v1 as ledger_schema
from app.modules.balance_ledger.domain import deal_usd, report_usd, total_usd
from app.modules.balance_ledger.flags import effective_accounts, visible
from app.modules.balance_ledger.router import attach_statement_quotes, enrich
from app.modules.brokers import ExnessApiAdapter
from app.modules.mt5_monitor.broker_directory import serialize_updates
from app.modules.mt5_monitor.ingress import router as monitor_ingress
from app.modules.mt5_monitor.router import catalog_router
from app.modules.mt5_monitor.router import router as monitor_router

router = APIRouter(tags=["accounts"])
router.include_router(catalog_router)
router.include_router(monitor_router)
router.include_router(monitor_ingress)
router.include_router(extra_router)

_INVALID_ROBOT_NAMES = {"", "null", "(null)", "none", "unknown"}


class ExnessProfileCreate(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    short_tag: str = Field(default="", max_length=24)
    color: str = Field(default="#3B82F6", max_length=16)
    notes: str = Field(default="", max_length=2000)
    external_api_key: str | None = None
    external_api_secret: str | None = None
    external_gateway_url: str | None = None


class ExnessProfileUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    short_tag: str | None = Field(default=None, max_length=24)
    color: str | None = Field(default=None, max_length=16)
    notes: str | None = Field(default=None, max_length=2000)
    external_api_key: str | None = None
    external_api_secret: str | None = None
    external_gateway_url: str | None = None


class ExnessApiTestRequest(BaseModel):
    external_api_key: str | None = None
    external_api_secret: str | None = None
    external_gateway_url: str | None = None
    account_id: str | None = None
    scope: str = Field(default="trading", pattern="^(trading|payments|partnership)$")


class AccountCreate(BaseModel):
    profile_id: str | None = None
    primary_asset_id: str | None = None
    container_id: str | None = None
    name: str = Field(min_length=2, max_length=120)
    platform: str = Field(default="MT5", max_length=32)
    mt5_login: str = Field(min_length=2, max_length=64)
    mt5_server: str = Field(min_length=2, max_length=128)
    account_type: str = Field(default="PRO", max_length=32)
    currency: str = Field(default="USD", pattern="^(USD|USC|EUR|GBP|JPY|AZN)$")
    leverage: int = Field(default=2000, ge=0)
    is_demo: bool = False


class AccountUpdate(BaseModel):
    profile_id: str | None = None
    primary_asset_id: str | None = None
    container_id: str | None = None
    name: str | None = Field(default=None, min_length=2, max_length=120)
    platform: str | None = Field(default=None, max_length=32)
    mt5_server: str | None = Field(default=None, min_length=2, max_length=128)
    account_type: str | None = Field(default=None, max_length=32)
    currency: str | None = Field(default=None, pattern="^(USD|USC|EUR|GBP|JPY|AZN|EUC|GBC)$")
    leverage: int | None = Field(default=None, ge=0)
    is_demo: bool | None = None
    is_active: bool | None = None
    is_archived: bool | None = None
    force_reclassify: bool = False


_CENT_ACCOUNT_TYPES = frozenset({"STANDARD_CENT", "CENT", "PRO_CENT"})
_CENT_CURRENCIES = frozenset({"USC", "EUC", "GBC"})


def _validate_account_type_currency(account_type: str, currency: str) -> None:
    """Enforce compatibility between cent account types and cent currencies."""
    at = account_type.strip().upper()
    ccy = currency.strip().upper()
    is_cent_type = at in _CENT_ACCOUNT_TYPES or "CENT" in at
    is_cent_ccy = ccy in _CENT_CURRENCIES
    if is_cent_type and not is_cent_ccy:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"Для центового типа счёта ({at}) требуется центовая валюта (USC), "
                f"а не {ccy}."
            ),
        )
    if is_cent_ccy and not is_cent_type:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=(
                f"Центовая валюта ({ccy}) совместима только с центовым типом счёта (STANDARD_CENT), "
                f"а не с {at}."
            ),
        )


class ArchiveToggle(BaseModel):
    is_archived: bool = True


class RobotCreate(BaseModel):
    account_id: str
    asset_id: str | None = None
    magic_number: int = Field(ge=0)
    name: str = Field(min_length=2, max_length=120)
    robot_type: Literal["BRIDGE", "EA"] = "EA"
    symbol: str = Field(default="", max_length=32)
    timeframe: str = Field(default="", max_length=24)
    program_name: str = Field(default="", max_length=120)
    version: str = Field(default="1.0", max_length=32)
    strategy_notes: str = Field(default="", max_length=2000)
    params_json: dict[str, Any] = Field(default_factory=dict)

    @field_validator("name")
    @classmethod
    def _reject_phantom_name(cls, v: str) -> str:
        if v.strip().lower() in _INVALID_ROBOT_NAMES:
            raise ValueError("Недопустимое имя робота (запрещены null / (null) / unknown)")
        return v.strip()

    @field_validator("version")
    @classmethod
    def _reject_vauto(cls, v: str) -> str:
        if v.strip().lower() == "vauto":
            raise ValueError("Версия 'vauto' запрещена")
        return v.strip()

    @field_validator("timeframe")
    @classmethod
    def _reject_period_current(cls, v: str) -> str:
        if v.strip().upper() == "PERIOD_CURRENT":
            raise ValueError("Таймфрейм 'PERIOD_CURRENT' запрещён")
        return v.strip().upper()


class RobotUpdate(BaseModel):
    asset_id: str | None = None
    name: str | None = Field(default=None, min_length=2, max_length=120)
    robot_type: Literal["BRIDGE", "EA"] | None = None
    symbol: str | None = Field(default=None, max_length=32)
    timeframe: str | None = Field(default=None, max_length=24)
    program_name: str | None = Field(default=None, max_length=120)
    version: str | None = Field(default=None, max_length=32)
    strategy_notes: str | None = Field(default=None, max_length=2000)
    params_json: dict[str, Any] | None = None
    live_status: str | None = Field(default=None, max_length=64)
    is_active: bool | None = None
    is_archived: bool | None = None

    @field_validator("name")
    @classmethod
    def _reject_phantom_name(cls, v: str | None) -> str | None:
        if v is not None and v.strip().lower() in _INVALID_ROBOT_NAMES:
            raise ValueError("Недопустимое имя робота")
        return v.strip() if v is not None else None

    @field_validator("version")
    @classmethod
    def _reject_vauto(cls, v: str | None) -> str | None:
        if v is not None and v.strip().lower() == "vauto":
            raise ValueError("Версия 'vauto' запрещена")
        return v.strip() if v is not None else None

    @field_validator("timeframe")
    @classmethod
    def _reject_period_current(cls, v: str | None) -> str | None:
        if v is not None and v.strip().upper() == "PERIOD_CURRENT":
            raise ValueError("Таймфрейм 'PERIOD_CURRENT' запрещён")
        return v.strip().upper() if v is not None else None


def _as_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _is_bridge_robot(r: Robot) -> bool:
    if (getattr(r, "robot_type", None) or "").strip().upper() == "BRIDGE":
        return True
    if (getattr(r, "robot_type", None) or "").strip().upper() == "EA" and not bool(
        (r.params_json or {}).get("is_bridge")
    ):
        name_l = (r.name or "").strip().lower()
        prog_l = (r.program_name or "").strip().lower()
        if "bridge" not in name_l and "bridge" not in prog_l:
            return False
    if bool((r.params_json or {}).get("is_bridge")):
        return True
    name_l = (r.name or "").strip().lower()
    prog_l = (r.program_name or "").strip().lower()
    st = r.live_state_json or {}
    ea_l = str(st.get("ea_name") or "").strip().lower()
    return bool("bridge" in name_l or "bridge" in prog_l or "bridge" in ea_l)


def _is_internal_transfer_deal(d: Deal) -> bool:
    if d.deal_type not in (0, 1):
        return True
    c = (d.comment or "").upper()
    return "ALLINT" in c or "INTERNAL" in c or "TRANSFER" in c


def _mask_encrypted_key(enc: str | None, master_key: str | None) -> str | None:
    if not enc:
        return None
    if not master_key:
        return "••••••"
    try:
        raw = decrypt_secret(enc, master_key)
        tail = raw[-4:] if len(raw) >= 4 else ""
        return f"••••••{tail}"
    except Exception:  # noqa: BLE001
        return "••••••"


def _serialize_profile(
    p: ExnessProfile,
    accounts_count: int = 0,
    *,
    master_key: str | None = None,
) -> dict[str, Any]:
    tag = (getattr(p, "short_tag", "") or "").strip() or (p.name[:6].upper() if p.name else "")
    return {
        "id": p.id,
        "name": p.name,
        "short_tag": tag,
        "color": getattr(p, "color", "#3B82F6") or "#3B82F6",
        "logo_url": getattr(p, "logo_url", None) or "",
        "notes": p.notes,
        "has_external_api": bool(p.external_api_key_enc),
        "has_external_secret": bool(p.external_api_secret_enc),
        "external_api_key_mask": _mask_encrypted_key(p.external_api_key_enc, master_key),
        "external_secret_mask": "••••••Ed25519" if p.external_api_secret_enc else None,
        "external_gateway_url": p.external_gateway_url or "",
        "accounts_count": accounts_count,
        "is_archived": bool(getattr(p, "is_archived", False)),
        "created_at": p.created_at.isoformat(),
    }


ACCOUNT_BRIDGE_ONLINE_TTL_SEC = 90


def _compute_account_online_status(
    a: TradingAccount,
    now: datetime | None = None,
) -> tuple[bool, int | None, datetime | None, int | None, bool]:
    """Derive honest Online/Offline status & ping strictly from this account's own MT5 bridge heartbeat."""
    ref_now = now or datetime.now(UTC)
    hb = _as_utc(getattr(a, "last_heartbeat_at", None) or a.last_seen_at)
    hb_age_sec = int(max(0, (ref_now - hb).total_seconds())) if hb else None
    is_online = (
        bool(getattr(a, "terminal_connected", False))
        and hb_age_sec is not None
        and hb_age_sec <= ACCOUNT_BRIDGE_ONLINE_TTL_SEC
    )
    raw_ping = int(getattr(a, "last_ping_ms", 0) or 0)
    ping_ms: int | None = raw_ping if (is_online and raw_ping > 0) else None
    has_balance = bool(hb is not None or float(a.last_balance or 0.0) != 0.0 or float(a.last_equity or 0.0) != 0.0)
    return is_online, ping_ms, hb, hb_age_sec, has_balance


def _serialize_account(
    a: TradingAccount,
    plaintext_api_key: str | None = None,
    *,
    robots_count: int | None = None,
    open_positions_count: int = 0,
    open_volume_lots: float = 0.0,
    profile: ExnessProfile | None = None,
    master_key: str | None = None,
) -> dict[str, Any]:
    div = a.currency_divisor or (100.0 if (a.currency or "").upper() == "USC" else 1.0)
    bal_usd = account_amount_to_usd(a.last_balance, a.currency, div)
    eq_usd = account_amount_to_usd(a.last_equity, a.currency, div)
    flt_usd = account_amount_to_usd(a.last_floating_pnl, a.currency, div)
    ml = round(a.last_margin_level, 2)
    margin_usd = round(eq_usd / (ml / 100.0), 2) if ml > 0 and open_positions_count > 0 else 0.0
    free_margin_usd = round(max(0.0, eq_usd - margin_usd), 2)
    broker_name = profile.name if profile else ""
    broker_tag = ((getattr(profile, "short_tag", "") or "").strip() or broker_name[:6].upper()) if profile else ""
    broker_color = (getattr(profile, "color", "#3B82F6") or "#3B82F6") if profile else "#3B82F6"
    is_online, ping_ms, hb, hb_age_sec, has_balance = _compute_account_online_status(a)

    data: dict[str, Any] = {
        "id": a.id,
        "profile_id": a.profile_id,
        "broker_id": a.profile_id,
        "profile_name": broker_name,
        "broker_name": broker_name,
        "broker_tag": broker_tag,
        "broker_color": broker_color,
        "display_label": serialize_broker_badge(broker_name, a.mt5_login, a.name),
        "primary_asset_id": a.primary_asset_id,
        "container_id": a.container_id,
        "name": a.name,
        "platform": a.platform or "MT5",
        "mt5_login": a.mt5_login,
        "mt5_server": a.mt5_server,
        "account_type": a.account_type,
        "currency": a.currency,
        "currency_divisor": div,
        "leverage": a.leverage,
        "is_demo": a.is_demo,
        "is_active": a.is_active,
        "is_archived": bool(getattr(a, "is_archived", False)),
        "api_key_prefix": a.api_key_prefix,
        "has_encrypted_key": bool(a.api_key_enc),
        "algo_trading_enabled": a.algo_trading_enabled,
        "terminal_connected": is_online,
        "is_online": is_online,
        "last_ping_ms": ping_ms,
        "last_seen_at": a.last_seen_at.isoformat() if a.last_seen_at else None,
        "last_heartbeat_at": hb.isoformat() if hb else None,
        "heartbeat_age_sec": hb_age_sec,
        "balance_updated_at": hb.isoformat() if (hb and has_balance) else None,
        "has_balance": has_balance,
        **({"ledger_enabled": True} if visible(a.id) else {}),
        "status_source": "mt5_monitor" if a.api_key_prefix == "monitor-only" else "bridge",
        "monitoring_only": a.api_key_prefix == "monitor-only",
        "last_balance": a.last_balance,
        "last_balance_usd": bal_usd,
        "last_equity": a.last_equity,
        "last_equity_usd": eq_usd,
        "last_floating_pnl": a.last_floating_pnl,
        "last_floating_pnl_usd": flt_usd,
        "margin_usd": margin_usd,
        "free_margin_usd": free_margin_usd,
        "last_margin_level": ml,
        "open_positions_count": open_positions_count,
        "open_volume_lots": round(open_volume_lots, 2),
        "created_at": a.created_at.isoformat(),
    }
    if robots_count is not None:
        data["robots_count"] = robots_count
    if plaintext_api_key is not None:
        data["api_key"] = plaintext_api_key
    return data


def _extract_session_state(r: Robot) -> tuple[str | None, str | None]:
    """Extract OFF SESSION / NEWS FILTER / SPREAD FILTER / PAUSED / RUNNING from ep_ipc telemetry."""
    st = r.live_state_json if isinstance(r.live_state_json, dict) else {}
    candidates: list[str] = [str(r.live_status or "")]
    for key in (
        "session_state",
        "status_reason",
        "reason",
        "filter",
        "filter_state",
        "state",
        "regime",
        "status",
        "comment",
        "msg",
        "last_event",
    ):
        val = st.get(key)
        if isinstance(val, str) and val.strip():
            candidates.append(val.strip())
    # Also scan recent log lines if embedded in telemetry
    logs = st.get("logs") or st.get("events")
    if isinstance(logs, list):
        for entry in logs[-5:]:
            if isinstance(entry, str):
                candidates.append(entry)
            elif isinstance(entry, dict):
                for k in ("msg", "message", "status", "reason"):
                    v = entry.get(k)
                    if isinstance(v, str):
                        candidates.append(v)

    joined = " | ".join(candidates).upper()
    if "OFF SESSION" in joined or "OFF_SESSION" in joined or "OUT OF SESSION" in joined:
        return "OFF SESSION", "OFF SESSION"
    if "NEWS FILTER" in joined or "NEWS_FILTER" in joined or "NEWS BLOCK" in joined:
        return "NEWS FILTER", "NEWS FILTER"
    if "SPREAD FILTER" in joined or "SPREAD_FILTER" in joined or "HIGH SPREAD" in joined:
        return "SPREAD FILTER", "SPREAD FILTER"
    if "PAUSE" in joined or "STOPPED" in joined or "DISABLED" in joined:
        return "PAUSED", "PAUSED"
    if st.get("session_state"):
        s = str(st["session_state"]).strip().upper()
        return s, s
    if st.get("status_reason"):
        s = str(st["status_reason"]).strip().upper()
        return s, s
    return None, None


def _serialize_robot(
    r: Robot,
    account: TradingAccount | None = None,
    *,
    broker: ExnessProfile | None = None,
    stats: dict[str, Any] | None = None,
) -> dict[str, Any]:
    is_bridge = _is_bridge_robot(r)
    now = datetime.now(UTC)
    hb = _as_utc(r.last_heartbeat_at)
    acc_hb = _as_utc(account.last_heartbeat_at or account.last_seen_at) if account else None
    if is_bridge and acc_hb and (hb is None or acc_hb > hb):
        hb = acc_hb

    heartbeat_age_sec = max(0, int((now - hb).total_seconds())) if hb else None
    acc_hb_age = max(0, int((now - acc_hb).total_seconds())) if acc_hb else None
    account_connected = (
        bool(account.terminal_connected) and (acc_hb_age is not None and acc_hb_age <= ACCOUNT_BRIDGE_ONLINE_TTL_SEC)
        if account
        else False
    )

    is_online = (
        account_connected
        and heartbeat_age_sec is not None
        and heartbeat_age_sec <= ACCOUNT_BRIDGE_ONLINE_TTL_SEC
    )
    session_state, status_reason = _extract_session_state(r)
    raw_status = (r.live_status or "IDLE").strip().upper()
    paused_states = {"OFF SESSION", "NEWS FILTER", "SPREAD FILTER"}

    resolved_status = effective_robot_status(r, account, now, is_bridge=is_bridge)
    if resolved_status == "OFFLINE":
        effective_status = "OFFLINE"
        health_state = "offline"
    elif resolved_status == "STOPPED" or session_state in paused_states or "KILL" in raw_status:
        effective_status = session_state if session_state in paused_states else raw_status
        if resolved_status == "STOPPED":
            effective_status = "STOPPED"
        health_state = "paused"
    else:
        effective_status = "RUNNING"
        health_state = "online"

    eff_type = "BRIDGE" if is_bridge else ((getattr(r, "robot_type", None) or "EA").strip().upper() or "EA")
    broker_name = broker.name if broker else ""
    login_str = account.mt5_login if account else ""
    ping_ms = (
        (int(r.last_execution_ms or 0) or (int(account.last_ping_ms or 0) if account else 0))
        if is_online
        else 0
    )
    return {
        "id": r.id,
        "account_id": r.account_id,
        "account_name": account.name if account else "",
        "account_login": login_str,
        "account_display": serialize_broker_badge(broker_name, login_str, account.name if account else ""),
        "broker_id": account.profile_id if account else "",
        "broker_name": broker_name,
        "broker_tag": ((getattr(broker, "short_tag", "") or "").strip() or broker_name[:6].upper()) if broker else "",
        "broker_color": (getattr(broker, "color", "#3B82F6") or "#3B82F6") if broker else "#3B82F6",
        "account_currency": account.currency if account else "USD",
        "account_type": account.account_type if account else "PRO",
        "account_ping_ms": int(account.last_ping_ms or 0) if (account and account_connected) else 0,
        "account_connected": account_connected,
        "account_heartbeat_age_sec": acc_hb_age,
        "asset_id": r.asset_id,
        "magic_number": r.magic_number,
        "name": r.name,
        "robot_type": eff_type,
        "is_bridge": is_bridge,
        "symbol": r.symbol,
        "timeframe": getattr(r, "timeframe", "") or str((r.live_state_json or {}).get("timeframe") or ""),
        "program_name": r.program_name,
        "version": r.version,
        "strategy_notes": r.strategy_notes,
        "params_json": r.params_json or {},
        "live_status": effective_status,
        "health_state": health_state,
        "session_state": session_state,
        "status_reason": status_reason,
        "live_state_json": normalize_telemetry(
            r.live_state_json or {}, r.symbol, account.currency if account else "USD",
        ),
        "last_execution_ms": ping_ms,
        "last_heartbeat_at": hb.isoformat() if hb else None,
        "heartbeat_age_sec": heartbeat_age_sec,
        "is_online": is_online,
        "is_active": r.is_active,
        "is_archived": bool(getattr(r, "is_archived", False)),
        "stats": stats
        or {
            "open_positions_count": 0,
            "open_volume_lots": 0.0,
            "floating_pnl_usd": 0.0,
            "today_pnl_usd": 0.0,
            "total_pnl_usd": 0.0,
            "total_trades": 0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
        },
        "created_at": r.created_at.isoformat(),
    }


# ---------------------------------------------------------------------------
# Exness Profiles CRUD + View
# ---------------------------------------------------------------------------


@router.get("/profiles")
async def list_exness_profiles(
    include_archived: bool = Query(default=False),
    archived_only: bool = Query(default=False),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(ExnessProfile).order_by(ExnessProfile.created_at.asc())
    if archived_only:
        stmt = stmt.where(ExnessProfile.is_archived.is_(True))
    elif not include_archived:
        stmt = stmt.where(ExnessProfile.is_archived.is_(False))
    rows = (await db.execute(stmt)).scalars().all()
    counts_q = await db.execute(
        select(TradingAccount.profile_id, func.count(TradingAccount.id))
        .where(TradingAccount.is_archived.is_(False))
        .group_by(TradingAccount.profile_id)
    )
    counts = {pid: int(cnt) for pid, cnt in counts_q.all()}
    return page.apply([_serialize_profile(p, accounts_count=counts.get(p.id, 0)) for p in rows])


@router.patch("/profiles/{profile_id}/archive")
async def archive_exness_profile(
    profile_id: str,
    body: ArchiveToggle,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    profile = await db.get(ExnessProfile, profile_id)
    if not profile:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")
    profile.is_archived = bool(body.is_archived)
    child_values: dict[str, Any] = {"is_archived": profile.is_archived}
    if profile.is_archived:
        child_values["is_active"] = False
    await db.execute(
        update(TradingAccount).where(TradingAccount.profile_id == profile.id).values(**child_values)
    )
    await record_audit(
        db,
        action="profile.archived" if profile.is_archived else "profile.restored",
        user_id=user.id,
        resource_type="exness_profile",
        resource_id=profile.id,
        ip_address=extract_client_ip(request),
        details={"name": profile.name, "is_archived": profile.is_archived, "cascaded_accounts": True},
    )
    await db.commit()
    out = _serialize_profile(profile, master_key=settings.vault_master_key)
    await ws_hub.broadcast_entity_changed(
        "profile", "updated", profile.id, {"id": profile.id, "is_archived": profile.is_archived}
    )
    return out


@router.post("/profiles", status_code=status.HTTP_201_CREATED)
async def create_exness_profile(
    body: ExnessProfileCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    existing = (
        await db.execute(select(ExnessProfile).where(ExnessProfile.name == body.name.strip()))
    ).scalar_one_or_none()
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Exness profile already exists")

    profile = ExnessProfile(
        name=body.name.strip(),
        notes=body.notes.strip(),
        external_api_key_enc=encrypt_secret(body.external_api_key.strip(), settings.vault_master_key)
        if body.external_api_key and body.external_api_key.strip()
        else None,
        external_api_secret_enc=(
            encrypt_secret(body.external_api_secret.strip(), settings.vault_master_key)
            if body.external_api_secret and body.external_api_secret.strip()
            else None
        ),
        external_gateway_url=body.external_gateway_url.strip()
        if body.external_gateway_url and body.external_gateway_url.strip()
        else None,
    )
    db.add(profile)
    await db.flush()
    await record_audit(
        db,
        action="exness_profile.created",
        user_id=user.id,
        resource_type="exness_profile",
        resource_id=profile.id,
        ip_address=extract_client_ip(request),
        details={"name": profile.name},
    )
    await db.commit()
    return _serialize_profile(profile, accounts_count=0)


@router.post("/profiles/test-exness-api")
async def test_exness_api_raw(
    body: ExnessApiTestRequest,
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Live read-only verification of Exness API v1 credentials (Ed25519 signing + Discovery/Balance) before saving."""
    api_key = (body.external_api_key or "").strip()
    priv_key = (body.external_api_secret or "").strip()
    gateway_url = (body.external_gateway_url or "").strip()
    if not api_key or not priv_key or not gateway_url:
        return {
            "ok": False,
            "broker": "exness",
            "scope": body.scope,
            "error_code": "MISSING_CREDENTIALS",
            "error": "Заполните Gateway URL, Exness API Key и Ed25519 Private Key для проверки.",
            "hint": (
                "Скопируйте Gateway URL из DNS-виджета Exness API Portal, "
                "а также ваш EXN-API-KEY и Ed25519 приватный ключ."
            ),
        }
    try:
        adapter = ExnessApiAdapter(
            api_key=api_key,
            private_key_raw=priv_key,
            gateway_url=gateway_url,
        )
    except ValueError as exc:
        return {
            "ok": False,
            "broker": "exness",
            "scope": body.scope,
            "error_code": "INVALID_KEY_FORMAT",
            "error": str(exc),
            "hint": (
                "Убедитесь, что вставлен приватный ключ Ed25519 "
                "(PEM -----BEGIN PRIVATE KEY----- или 32-байтовый base64/hex)."
            ),
        }
    res = await adapter.test_connection(account_id=body.account_id, scope=body.scope)
    return res.to_dict()


@router.post("/profiles/{profile_id}/test-exness-api")
async def test_exness_profile_api(
    profile_id: str,
    body: ExnessApiTestRequest,
    _: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    """Verify a saved ExnessProfile's stored (or overridden) Exness API v1 credentials."""
    profile = await db.get(ExnessProfile, profile_id)
    if not profile:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Exness profile not found")

    api_key = (body.external_api_key or "").strip()
    if not api_key and profile.external_api_key_enc:
        api_key = decrypt_secret(profile.external_api_key_enc, settings.vault_master_key)

    priv_key = (body.external_api_secret or "").strip()
    if not priv_key and profile.external_api_secret_enc:
        priv_key = decrypt_secret(profile.external_api_secret_enc, settings.vault_master_key)

    gateway_url = (body.external_gateway_url or profile.external_gateway_url or "").strip()

    account_id = (body.account_id or "").strip()
    if not account_id:
        first_acc = (
            await db.execute(
                select(TradingAccount)
                .where(TradingAccount.profile_id == profile.id)
                .order_by(TradingAccount.created_at.asc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if first_acc:
            account_id = first_acc.mt5_login

    if not api_key or not priv_key or not gateway_url:
        return {
            "ok": False,
            "broker": "exness",
            "scope": body.scope,
            "error_code": "MISSING_CREDENTIALS",
            "error": "В профиле не заданы Gateway URL, Exness API Key или Ed25519 Private Key.",
            "hint": "Заполните поля API-подключения и нажмите «Проверить подключение» или сохраните профиль.",
        }

    try:
        adapter = ExnessApiAdapter(
            api_key=api_key,
            private_key_raw=priv_key,
            gateway_url=gateway_url,
        )
    except ValueError as exc:
        return {
            "ok": False,
            "broker": "exness",
            "scope": body.scope,
            "error_code": "INVALID_KEY_FORMAT",
            "error": str(exc),
            "hint": "Проверьте формат Ed25519 приватного ключа (PEM / base64 / hex).",
        }
    res = await adapter.test_connection(account_id=account_id or None, scope=body.scope)
    return res.to_dict()


@router.get("/profiles/{profile_id}")
async def get_exness_profile(
    profile_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    profile = await db.get(ExnessProfile, profile_id)
    if not profile:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Exness profile not found")
    accounts = (
        (
            await db.execute(
                select(TradingAccount)
                .where(TradingAccount.profile_id == profile.id)
                .order_by(TradingAccount.created_at.asc())
            )
        )
        .scalars()
        .all()
    )
    return {
        **_serialize_profile(profile, accounts_count=len(accounts)),
        "accounts": [_serialize_account(a) for a in accounts],
    }


@router.patch("/profiles/{profile_id}")
async def update_exness_profile(
    profile_id: str,
    body: ExnessProfileUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    profile = await db.get(ExnessProfile, profile_id)
    if not profile:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Exness profile not found")

    if body.name is not None:
        new_name = body.name.strip()
        dup = (
            await db.execute(
                select(ExnessProfile).where(ExnessProfile.name == new_name, ExnessProfile.id != profile.id)
            )
        ).scalar_one_or_none()
        if dup:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Exness profile name already exists")
        profile.name = new_name
    if body.notes is not None:
        profile.notes = body.notes.strip()
    if body.external_gateway_url is not None:
        profile.external_gateway_url = body.external_gateway_url.strip() or None
    if body.external_api_key is not None:
        profile.external_api_key_enc = (
            encrypt_secret(body.external_api_key.strip(), settings.vault_master_key)
            if body.external_api_key.strip()
            else None
        )
    if body.external_api_secret is not None:
        profile.external_api_secret_enc = (
            encrypt_secret(body.external_api_secret.strip(), settings.vault_master_key)
            if body.external_api_secret.strip()
            else None
        )

    await record_audit(
        db,
        action="exness_profile.updated",
        user_id=user.id,
        resource_type="exness_profile",
        resource_id=profile.id,
        ip_address=extract_client_ip(request),
        details={"name": profile.name},
    )
    await db.commit()
    acc_cnt = int(
        (
            await db.execute(select(func.count(TradingAccount.id)).where(TradingAccount.profile_id == profile.id))
        ).scalar_one()
        or 0
    )
    return _serialize_profile(profile, accounts_count=acc_cnt)


@router.delete("/profiles/{profile_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_exness_profile(
    profile_id: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    profile = await db.get(ExnessProfile, profile_id)
    if not profile:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Exness profile not found")
    acc_count = (
        await db.execute(select(func.count(TradingAccount.id)).where(TradingAccount.profile_id == profile.id))
    ).scalar_one()
    if acc_count > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Нельзя удалить профиль «{profile.name}», пока к нему привязаны счета ({acc_count}). "
                "Используйте архивацию или сначала перенесите/удалите счета."
            ),
        )
    name = profile.name
    await db.delete(profile)
    await record_audit(
        db,
        action="exness_profile.deleted",
        user_id=user.id,
        resource_type="exness_profile",
        resource_id=profile_id,
        ip_address=extract_client_ip(request),
        details={"name": name},
    )
    await db.commit()


# ---------------------------------------------------------------------------
# Trading Accounts CRUD + View + Key Rotation
# ---------------------------------------------------------------------------


@router.get("/accounts")
async def list_accounts(
    q: str | None = Query(default=None),
    profile_id: str | None = None,
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    asset_id: str | None = None,
    env: str = Query(default="all", pattern="^(live|demo|all)$"),
    include_archived: bool = Query(default=False),
    archived_only: bool = Query(default=False),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    stmt = select(TradingAccount).order_by(TradingAccount.created_at.asc())
    if archived_only:
        stmt = stmt.where(TradingAccount.is_archived.is_(True))
    elif not include_archived:
        stmt = stmt.where(TradingAccount.is_archived.is_(False))
    if env == "live":
        stmt = stmt.where(TradingAccount.is_demo.is_(False))
    elif env == "demo":
        stmt = stmt.where(TradingAccount.is_demo.is_(True))
    eff_broker = broker_id or broker or profile_id
    if eff_broker:
        stmt = stmt.where(TradingAccount.profile_id == eff_broker)
    if asset_id:
        stmt = stmt.where(TradingAccount.primary_asset_id == asset_id)
    if q and q.strip():
        pat = f"%{q.strip()}%"
        stmt = stmt.where(
            TradingAccount.id.ilike(pat)
            | TradingAccount.name.ilike(pat)
            | TradingAccount.mt5_login.ilike(pat)
            | TradingAccount.mt5_server.ilike(pat)
            | TradingAccount.platform.ilike(pat)
        )
    rows = (await db.execute(stmt)).scalars().all()
    all_robots = (await db.execute(select(Robot).where(Robot.is_archived.is_(False)))).scalars().all()
    rc_map: dict[str, int] = {}
    for r in all_robots:
        if not _is_bridge_robot(r):
            rc_map[r.account_id] = rc_map.get(r.account_id, 0) + 1

    open_pos = (await db.execute(select(OpenPositionLive))).scalars().all()
    pos_cnt_map: dict[str, int] = {}
    pos_vol_map: dict[str, float] = {}
    for p in open_pos:
        pos_cnt_map[p.account_id] = pos_cnt_map.get(p.account_id, 0) + 1
        pos_vol_map[p.account_id] = pos_vol_map.get(p.account_id, 0.0) + float(p.volume or 0.0)

    profiles = {p.id: p for p in (await db.execute(select(ExnessProfile))).scalars().all()}
    cards = page.apply(
        [
            _serialize_account(
                r,
                robots_count=rc_map.get(r.id, 0),
                open_positions_count=pos_cnt_map.get(r.id, 0),
                open_volume_lots=pos_vol_map.get(r.id, 0.0),
                profile=profiles.get(r.profile_id),
                master_key=settings.vault_master_key,
            )
            for r in rows
        ]
    )
    if settings.mt5_monitor_enabled and cards:
        from app.modules.mt5_monitor.router import account_monitor_projections

        linked = await account_monitor_projections(db, settings, [card["id"] for card in cards])
        ledger_accounts = await effective_accounts(db) if visible() else set()
        for card in cards:
            if card["id"] in ledger_accounts:
                card["ledger_enabled"] = True
            card.update(linked.get(card["id"], {}))
    return cards


@router.get("/accounts/summary")
async def get_accounts_summary(
    env: str = Query(default="live", pattern="^(live|demo|all)$"),
    account_id: str | None = Query(default=None),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    """Live accounts summary for Menu Bar Popover & KPI headers (strictly above /accounts/{id_or_login})."""
    stmt = (
        select(TradingAccount)
        .where(TradingAccount.is_active.is_(True), TradingAccount.is_archived.is_(False))
        .order_by(TradingAccount.created_at.asc())
    )
    if account_id:
        stmt = stmt.where(TradingAccount.id == account_id)
    elif env == "live":
        stmt = stmt.where(TradingAccount.is_demo.is_(False))
    elif env == "demo":
        stmt = stmt.where(TradingAccount.is_demo.is_(True))

    accounts = (await db.execute(stmt)).scalars().all()
    acc_ids = [a.id for a in accounts]
    profiles = {p.id: p for p in (await db.execute(select(ExnessProfile))).scalars().all()}

    total_balance_usd = sum_accounts_usd(accounts, "last_balance")
    total_equity_usd = sum_accounts_usd(accounts, "last_equity")
    floating_pnl_usd = sum_accounts_usd(accounts, "last_floating_pnl")
    bridge_connected = False

    account_items: list[dict[str, Any]] = []
    for a in accounts:
        div = a.currency_divisor or (100.0 if (a.currency or "").upper() == "USC" else 1.0)
        bal = account_amount_to_usd(a.last_balance, a.currency, div)
        eq = account_amount_to_usd(a.last_equity, a.currency, div)
        flt = account_amount_to_usd(a.last_floating_pnl, a.currency, div)
        acc_online, acc_ping, _, _, _ = _compute_account_online_status(a)
        if acc_online:
            bridge_connected = True
        prof = profiles.get(a.profile_id)
        broker_name = prof.name if prof else ""
        label_name = (a.name or "").strip() or (f"Счёт #{a.mt5_login}" if a.mt5_login else a.id[:8])
        display_label = f"{label_name} ({broker_name})" if broker_name else label_name
        account_items.append(
            {
                "id": a.id,
                "name": a.name,
                "mt5_login": a.mt5_login,
                "broker_name": broker_name,
                "display_label": display_label,
                "is_demo": a.is_demo,
                "currency": a.currency,
                "balance_usd": bal,
                "equity_usd": eq,
                "floating_pnl_usd": flt,
                "terminal_connected": acc_online,
                "is_online": acc_online,
                "last_ping_ms": acc_ping,
            }
        )

    from app.modules.ingest.router import realized_trading_usd_today

    now_utc = datetime.now(UTC)
    today_realized_usd = await realized_trading_usd_today(db, acc_ids, now_utc)
    pnl_today_usd = round(today_realized_usd + floating_pnl_usd, 2) if today_realized_usd is not None else None
    day_start_balance = max(0.01, total_balance_usd - today_realized_usd) if today_realized_usd is not None else None
    daily_dd_pct = (round(max(0.0, (-pnl_today_usd / day_start_balance) * 100.0), 2)
                    if day_start_balance is not None else None)

    open_positions_count = 0
    if acc_ids:
        open_positions_count = int(
            (
                await db.execute(
                    select(func.count(OpenPositionLive.id)).where(OpenPositionLive.account_id.in_(acc_ids))
                )
            ).scalar_one()
            or 0
        )

    active_robots_count = 0
    if acc_ids:
        all_robots = (
            (await db.execute(select(Robot).where(Robot.account_id.in_(acc_ids), Robot.is_archived.is_(False))))
            .scalars()
            .all()
        )
        active_robots_count = sum(1 for r in all_robots if not _is_bridge_robot(r) and r.is_active)

    return {
        "env": env,
        "account_id": account_id,
        "total_balance_usd": round(total_balance_usd, 2),
        "total_equity_usd": round(total_equity_usd, 2),
        "floating_pnl_usd": round(floating_pnl_usd, 2),
        "pnl_today_usd": pnl_today_usd,
        "daily_dd_pct": daily_dd_pct,
        "bridge_connected": bridge_connected,
        "open_positions_count": open_positions_count,
        "active_robots_count": active_robots_count,
        "accounts_count": len(accounts),
        "accounts": account_items,
        "updated_at_utc": now_utc.isoformat(),
    }


@router.post("/accounts", status_code=status.HTTP_201_CREATED)
async def create_account(
    body: AccountCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    check_identity = settings.mt5_monitor_enabled or db.bind.dialect.name == "postgresql"
    if check_identity:
        await serialize_updates(db)
    profile: ExnessProfile | None = None
    if body.profile_id:
        profile = await db.get(ExnessProfile, body.profile_id)
        if not profile:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")
    else:
        profile = (await db.execute(select(ExnessProfile).order_by(ExnessProfile.created_at.asc()))).scalars().first()
        if not profile:
            profile = ExnessProfile(name="Default MT5 Broker", short_tag="MT5", notes="Auto-created default broker")
            db.add(profile)
            await db.flush()

    dup = (
        await db.execute(
            select(TradingAccount).where(
                TradingAccount.mt5_login == body.mt5_login.strip(),
                TradingAccount.mt5_server == body.mt5_server.strip(),
            )
        )
    ).scalar_one_or_none()
    if not dup and check_identity and body.platform.strip().upper() in {"", "MT5"}:
        names, expected_profile = await mt5_server_identity(
            db, settings, body.mt5_server.strip(), "DEMO" if body.is_demo else "REAL",
        )
        if expected_profile and profile.id != expected_profile:
            raise HTTPException(409, "MT5 server belongs to a different broker profile")
        dup = await find_mt5_account(db, body.mt5_login.strip(), names, lock=False)
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="MT5 login + server already registered")

    eff_currency = body.currency.strip().upper()
    eff_account_type = body.account_type.strip().upper()
    if eff_currency in _CENT_CURRENCIES and "account_type" not in body.model_fields_set:
        eff_account_type = "STANDARD_CENT"
    _validate_account_type_currency(eff_account_type, eff_currency)

    plaintext_key, prefix, digest = generate_account_api_key()
    divisor = 100.0 if eff_currency in _CENT_CURRENCIES else 1.0

    account = TradingAccount(
        profile_id=profile.id,
        primary_asset_id=body.primary_asset_id,
        container_id=body.container_id,
        name=body.name.strip(),
        platform=body.platform.strip().upper() or "MT5",
        mt5_login=body.mt5_login.strip(),
        mt5_server=body.mt5_server.strip(),
        account_type=eff_account_type,
        currency=eff_currency,
        currency_divisor=divisor,
        leverage=body.leverage,
        is_demo=body.is_demo,
        api_key_prefix=prefix,
        api_key_hash=digest,
        api_key_enc=encrypt_secret(plaintext_key, settings.vault_master_key),
    )
    db.add(account)
    await db.flush()
    await record_audit(
        db,
        action="account.created",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": account.mt5_login, "currency": account.currency, "broker": profile.name},
    )
    await db.commit()
    out = _serialize_account(account, plaintext_api_key=plaintext_key, robots_count=0, profile=profile)
    await ws_hub.broadcast_entity_changed("account", "created", account.id, {"id": account.id})
    return out


# ---------------------------------------------------------------------------
# Robots CRUD + View (mounted on BOTH /robots AND /accounts/robots)
# NOTE: /accounts/robots routes MUST be declared BEFORE /accounts/{id_or_login}
# ---------------------------------------------------------------------------


@router.get("/robots")
@router.get("/accounts/robots")
async def list_robots(
    q: str | None = Query(default=None),
    broker: str | None = Query(default=None),
    broker_id: str | None = Query(default=None),
    account_id: str | None = None,
    asset_id: str | None = None,
    symbol: str | None = None,
    status_filter: str | None = Query(default=None, alias="status"),
    env: str = Query(default="all", pattern="^(live|demo|all)$"),
    include_bridges: bool = Query(default=True),
    robot_type: str | None = Query(default=None, pattern="^(all|bridge|ea|ALL|BRIDGE|EA)$"),
    include_archived: bool = Query(default=False),
    archived_only: bool = Query(default=False),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    page: Page = Depends(),
) -> list[dict[str, Any]]:
    acc_stmt = select(TradingAccount)
    if env == "live":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(False))
    elif env == "demo":
        acc_stmt = acc_stmt.where(TradingAccount.is_demo.is_(True))
    accounts_list = (await db.execute(acc_stmt)).scalars().all()
    accounts = {a.id: a for a in accounts_list}
    brokers = {b.id: b for b in (await db.execute(select(ExnessProfile))).scalars().all()}

    stmt = select(Robot).order_by(Robot.created_at.asc())
    if archived_only:
        stmt = stmt.where(Robot.is_archived.is_(True))
    elif not include_archived:
        stmt = stmt.where(Robot.is_archived.is_(False))
    if env in {"live", "demo"}:
        env_acc_ids = list(accounts.keys())
        if not env_acc_ids:
            return []
        stmt = stmt.where(Robot.account_id.in_(env_acc_ids))
    eff_broker = broker_id or broker
    if eff_broker:
        broker_acc_ids = [a.id for a in accounts_list if a.profile_id == eff_broker]
        if not broker_acc_ids:
            return []
        stmt = stmt.where(Robot.account_id.in_(broker_acc_ids))
    if account_id:
        stmt = stmt.where(Robot.account_id == account_id)
    if asset_id:
        stmt = stmt.where(Robot.asset_id == asset_id)
    if symbol and symbol.strip():
        stmt = stmt.where(sql_symbol_match(Robot.symbol, symbol.strip()))
    if q and q.strip():
        q_clean = q.strip()
        pat = f"%{q_clean}%"
        matched_acc_ids = [a.id for a in accounts_list if q_clean.lower() in (a.mt5_login or "").lower()]
        conds: list[Any] = [
            Robot.id.ilike(pat),
            Robot.name.ilike(pat),
            Robot.symbol.ilike(pat),
            Robot.program_name.ilike(pat),
            Robot.strategy_notes.ilike(pat),
            sql_symbol_match(Robot.symbol, q_clean),
        ]
        if q_clean.isdigit():
            conds.append(Robot.magic_number == int(q_clean))
        if matched_acc_ids:
            conds.append(Robot.account_id.in_(matched_acc_ids))
        stmt = stmt.where(or_(*conds))

    raw_rows = (await db.execute(stmt)).scalars().all()
    rt_filter = (robot_type or "").strip().upper()
    if rt_filter == "BRIDGE":
        rows = [r for r in raw_rows if _is_bridge_robot(r)]
    elif rt_filter == "EA":
        rows = [r for r in raw_rows if not _is_bridge_robot(r)]
    else:
        rows = raw_rows if include_bridges else [r for r in raw_rows if not _is_bridge_robot(r)]

    # Pre-aggregate open positions and closed trading deals per (account_id, magic_number) in SQL
    row_acc_ids = list({r.account_id for r in rows})
    pos_stats_by_key: dict[tuple[str, int], tuple[int, float, float]] = {}
    if row_acc_ids:
        pos_div_expr = case(
            (TradingAccount.currency_divisor > 0, TradingAccount.currency_divisor),
            else_=1.0,
        )
        pos_pnl_expr = case(
            (
                (OpenPositionLive.profit_usd.is_not(None)) & (OpenPositionLive.profit_usd != 0.0),
                OpenPositionLive.profit_usd,
            ),
            else_=func.coalesce(OpenPositionLive.profit, 0.0) / pos_div_expr,
        )
        pos_rows = (
            await db.execute(
                select(
                    OpenPositionLive.account_id,
                    OpenPositionLive.magic_number,
                    func.count(OpenPositionLive.id),
                    func.coalesce(func.sum(func.coalesce(OpenPositionLive.volume, 0.0)), 0.0),
                    func.coalesce(func.sum(pos_pnl_expr), 0.0),
                )
                .join(TradingAccount, TradingAccount.id == OpenPositionLive.account_id)
                .where(OpenPositionLive.account_id.in_(row_acc_ids))
                .group_by(OpenPositionLive.account_id, OpenPositionLive.magic_number)
            )
        ).all()
        for p_acc, p_magic, p_cnt, p_vol, p_flt in pos_rows:
            if p_magic is None:
                continue
            pos_stats_by_key[(str(p_acc), int(p_magic))] = (
                int(p_cnt or 0),
                round(float(p_vol or 0.0), 2),
                round(float(p_flt or 0.0), 2),
            )

    now = datetime.now(UTC)
    start_today_msc = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    deal_stats_by_key = {}
    if row_acc_ids:
        comment_u = func.upper(func.coalesce(Deal.comment, ""))
        postings = (await db.scalars(select(Deal).where(
            Deal.account_id.in_(row_acc_ids), Deal.entry_type.in_([1, 2, 3]), Deal.deal_type.in_([0, 1]),
            ~comment_u.contains("ALLINT"), ~comment_u.contains("INTERNAL"), ~comment_u.contains("TRANSFER"),
        ))).all()
        await attach_statement_quotes(db, postings, accounts)
        for deal in postings:
            if deal.magic_number is None:
                continue
            key = (deal.account_id, deal.magic_number)
            deal_stats_by_key.setdefault(key, []).append((deal.time_msc, deal_usd(deal, accounts)))

    serialized: list[dict[str, Any]] = []
    for r in rows:
        acc = accounts.get(r.account_id)
        brk = brokers.get(acc.profile_id) if acc else None
        key = (r.account_id, int(r.magic_number or 0))
        open_cnt, vol_lots, flt_usd = pos_stats_by_key.get(key, (0, 0.0, 0.0))
        history = deal_stats_by_key.get(key, [])
        values = [value for _, value in history]
        total_trades = len(values)
        total_pnl = total_usd(values)
        today_realized = total_usd(value for ts, value in history if ts >= start_today_msc)
        gross_win = sum(value for value in values if value is not None and value > 0)
        gross_loss = -sum(value for value in values if value is not None and value < 0)
        wins = sum(1 for value in values if value is not None and value > 0)
        pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.99 if gross_win > 0 else 0.0)
        wr = round(wins / total_trades * 100, 1) if total_trades else 0.0
        if total_pnl is None:
            pf = wr = None

        item = _serialize_robot(
            r,
            acc,
            broker=brk,
            stats={
                "open_positions_count": open_cnt,
                "open_volume_lots": vol_lots,
                "floating_pnl_usd": flt_usd,
                "today_pnl_usd": total_usd([today_realized, flt_usd]),
                "total_pnl_usd": total_pnl,
                "total_trades": total_trades,
                "win_rate_pct": wr,
                "profit_factor": pf,
            },
        )

        if status_filter:
            sf = status_filter.strip().upper()
            st_up = str(item["live_status"] or "").upper()
            if sf in ("IN_MARKET", "ACTIVE") and open_cnt == 0 and not item["is_online"]:
                continue
            if sf == "IN_MARKET" and open_cnt == 0:
                continue
            if sf == "IDLE" and (not item["is_online"] or open_cnt > 0):
                continue
            if sf == "PAUSED" and "PAUSE" not in st_up:
                continue
            if sf == "OFFLINE" and item["is_online"]:
                continue

        serialized.append(item)

    return page.apply(serialized)


@router.post("/robots", status_code=status.HTTP_201_CREATED)
@router.post("/accounts/robots", status_code=status.HTTP_201_CREATED)
async def create_robot(
    body: RobotCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    account = await _resolve_account(db, body.account_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")

    dup = (
        await db.execute(select(Robot).where(Robot.account_id == account.id, Robot.magic_number == body.magic_number))
    ).scalar_one_or_none()
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="MagicNumber already exists on this account")

    params = dict(body.params_json or {})
    if body.robot_type == "BRIDGE":
        params["is_bridge"] = True

    robot = Robot(
        account_id=account.id,
        asset_id=body.asset_id or account.primary_asset_id,
        magic_number=body.magic_number,
        name=body.name.strip(),
        robot_type=body.robot_type,
        symbol=body.symbol.strip().upper(),
        timeframe=body.timeframe.strip().upper(),
        program_name=body.program_name.strip(),
        version=body.version.strip(),
        strategy_notes=body.strategy_notes.strip(),
        params_json=params,
    )
    db.add(robot)
    # Remove from discovered_robots staging queue if it was pending approval
    await db.execute(
        delete(DiscoveredRobot).where(
            DiscoveredRobot.account_id == account.id,
            DiscoveredRobot.magic_number == body.magic_number,
        )
    )
    await db.flush()
    await record_audit(
        db,
        action="robot.created",
        user_id=user.id,
        resource_type="robot",
        resource_id=robot.id,
        ip_address=extract_client_ip(request),
        details={"magic_number": robot.magic_number, "symbol": robot.symbol, "robot_type": robot.robot_type},
    )
    await db.commit()

    broker = await db.get(ExnessProfile, account.profile_id)
    out = _serialize_robot(robot, account, broker=broker)
    # Immediately include Bridge Ingest Key when creating a BRIDGE so the UI can show the 1-click modal
    if body.robot_type == "BRIDGE":
        if account.api_key_enc:
            out["bridge_api_key"] = decrypt_secret(account.api_key_enc, settings.vault_master_key)
        out["bridge_api_key_prefix"] = account.api_key_prefix
    await ws_hub.broadcast_entity_changed("robot", "created", robot.id, {"id": robot.id})
    return out


@router.get("/robots/{robot_id}")
@router.get("/accounts/robots/{robot_id}")
async def get_robot(
    robot_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Robot not found")
    account = await db.get(TradingAccount, robot.account_id)
    broker = await db.get(ExnessProfile, account.profile_id) if account else None
    div = account.currency_divisor if account and account.currency_divisor else 1.0
    magic_int = int(robot.magic_number or 0)

    open_positions = (
        (
            await db.execute(
                select(OpenPositionLive).where(
                    OpenPositionLive.account_id == robot.account_id,
                    OpenPositionLive.magic_number == magic_int,
                )
            )
        )
        .scalars()
        .all()
    )
    all_deals = (
        (
            await db.execute(
                select(Deal)
                .where(
                    Deal.account_id == robot.account_id,
                    Deal.magic_number == magic_int,
                    Deal.deal_type.in_([0, 1]),
                )
                .order_by(Deal.time_msc.asc())
                .limit(2000)
            )
        )
        .scalars()
        .all()
    )
    clean_deals = [d for d in all_deals if not _is_internal_transfer_deal(d)]
    # Include closed deals (entry_type 1=OUT, 2=INOUT) and fallback to any deal with non-zero realized profit
    closed_deals = [d for d in clean_deals if d.entry_type in (1, 2) or (d.entry_type == 0 and abs(d.profit) > 1e-6)]

    accounts = {account.id: account} if account else {}
    await attach_statement_quotes(db, clean_deals, accounts)

    def _d_usd(d):
        return deal_usd(d, accounts)

    pnls = [_d_usd(d) for d in closed_deals]
    net_pnl_usd = total_usd(pnls)
    wins = sum(1 for p in pnls if p is not None and p > 0)
    gross_win = sum(p for p in pnls if p is not None and p > 0)
    gross_loss = abs(sum(p for p in pnls if p is not None and p < 0))
    win_rate = round((wins / len(pnls)) * 100.0, 2) if pnls else 0.0
    pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.99 if gross_win > 0 else 0.0)

    if net_pnl_usd is None:
        win_rate = pf = None

    equity_curve: list[dict[str, Any]] = []
    cum = 0.0
    for d in closed_deals if net_pnl_usd is not None else []:
        cum += _d_usd(d)
        equity_curve.append(
            {
                "time_sec": d.time_msc // 1000,
                "date": datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%m-%d %H:%M"),
                "cum_pnl_usd": round(cum, 2),
                "trade_pnl_usd": round(_d_usd(d), 2),
                "symbol": canonical_asset_code(d.symbol) or d.symbol,
            }
        )

    recent_deals = list(reversed(clean_deals[-50:]))
    flt_usd = round(sum(float(p.profit_usd or (p.profit / div)) for p in open_positions), 2)
    vol_lots = round(sum(float(p.volume or 0.0) for p in open_positions), 2)

    associated = {}
    if account and visible(account.id):
        anchor = await db.scalar(select(ledger_schema.anchors.c.balance).join(ledger_schema.accounts)
            .where(ledger_schema.accounts.c.account_id == account.id)
            .order_by(ledger_schema.anchors.c.time_msc.desc(), ledger_schema.anchors.c.created_at.desc()).limit(1))
        associated["account_broker_balance"] = format(anchor, "f") if anchor is not None else None
        associated["account_currency"] = account.currency
    return {
        **associated,
        **_serialize_robot(
            robot,
            account,
            broker=broker,
            stats={
                "open_positions_count": len(open_positions),
                "open_volume_lots": vol_lots,
                "floating_pnl_usd": flt_usd,
                "recent_closed_trades": len(closed_deals),
                "total_trades": len(closed_deals),
                "recent_net_pnl_usd": net_pnl_usd,
                "total_pnl_usd": net_pnl_usd,
                "recent_win_rate_pct": win_rate,
                "win_rate_pct": win_rate,
                "profit_factor": pf,
            },
        ),
        "equity_curve": equity_curve,
        "open_positions": [
            {
                "position_ticket": p.position_ticket,
                "symbol": p.symbol,
                "side": p.side,
                "volume": p.volume,
                "open_price": p.open_price,
                "current_price": p.current_price,
                "sl": p.sl,
                "tp": p.tp,
                "swap_usd": round(float(p.swap or 0.0) / div, 2),
                "mae_usd": round(float(p.mae_usd or 0.0), 2),
                "mfe_usd": round(float(p.mfe_usd or 0.0), 2),
                "profit_usd": round(float(p.profit_usd or (p.profit / div)), 2),
                "open_time": p.open_time,
            }
            for p in open_positions
        ],
        "recent_deals": await enrich(db, [
            {
                "id": d.id,
                "account_id": d.account_id,
                "mt5_deal_ticket": d.mt5_deal_ticket,
                "symbol": d.symbol,
                "side": "BUY" if d.deal_type == 0 else "SELL",
                "entry": "IN" if d.entry_type == 0 else "OUT" if d.entry_type == 1 else "INOUT",
                "volume": d.volume,
                "price": d.price,
                "net_profit_usd": _d_usd(d),
                "net_profit": d.net_profit,
                "currency": d.currency_snapshot or (account.currency if account else ""),
                "time_msc": d.time_msc,
            }
            for d in recent_deals
        ]),
    }


@router.patch("/robots/{robot_id}")
@router.patch("/accounts/robots/{robot_id}")
async def update_robot(
    robot_id: str,
    body: RobotUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Robot not found")

    if body.asset_id is not None:
        robot.asset_id = body.asset_id
    if body.name is not None:
        robot.name = body.name.strip()
    if body.robot_type is not None:
        robot.robot_type = body.robot_type
        params = dict(robot.params_json or {})
        params["is_bridge"] = body.robot_type == "BRIDGE"
        robot.params_json = params
    if body.symbol is not None:
        robot.symbol = body.symbol.strip().upper()
    if body.timeframe is not None:
        robot.timeframe = body.timeframe.strip().upper()
    if body.program_name is not None:
        robot.program_name = body.program_name.strip()
    if body.version is not None:
        robot.version = body.version.strip()
    if body.strategy_notes is not None:
        robot.strategy_notes = body.strategy_notes.strip()
    if body.params_json is not None:
        robot.params_json = body.params_json
    if body.live_status is not None:
        robot.live_status = body.live_status.strip()
    if body.is_active is not None:
        robot.is_active = body.is_active
    if body.is_archived is not None:
        robot.is_archived = body.is_archived
        if body.is_archived:
            robot.is_active = False

    await record_audit(
        db,
        action="robot.updated",
        user_id=user.id,
        resource_type="robot",
        resource_id=robot.id,
        ip_address=extract_client_ip(request),
        details={"name": robot.name, "symbol": robot.symbol, "robot_type": robot.robot_type},
    )
    await db.commit()
    account = await db.get(TradingAccount, robot.account_id)
    broker = await db.get(ExnessProfile, account.profile_id) if account else None
    out = _serialize_robot(robot, account, broker=broker)
    await ws_hub.broadcast_entity_changed("robot", "updated", robot.id, {"id": robot.id})
    return out


@router.patch("/robots/{robot_id}/archive")
@router.patch("/accounts/robots/{robot_id}/archive")
async def archive_robot(
    robot_id: str,
    body: ArchiveToggle,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Robot not found")
    robot.is_archived = bool(body.is_archived)
    robot.is_active = not robot.is_archived
    await record_audit(
        db,
        action="robot.archived" if robot.is_archived else "robot.restored",
        user_id=user.id,
        resource_type="robot",
        resource_id=robot.id,
        ip_address=extract_client_ip(request),
        details={"name": robot.name, "robot_type": robot.robot_type, "is_archived": robot.is_archived},
    )
    await db.commit()
    account = await db.get(TradingAccount, robot.account_id)
    broker = await db.get(ExnessProfile, account.profile_id) if account else None
    out = _serialize_robot(robot, account, broker=broker)
    await ws_hub.broadcast_entity_changed(
        "robot", "updated", robot.id, {"id": robot.id, "is_archived": robot.is_archived}
    )
    return out


@router.delete("/robots/{robot_id}", status_code=status.HTTP_204_NO_CONTENT)
@router.delete("/accounts/robots/{robot_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_robot(
    robot_id: str,
    request: Request,
    force: bool = Query(default=False),
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Robot not found")
    if not force and robot.magic_number:
        deal_count = (
            await db.execute(
                select(func.count(Deal.id)).where(
                    Deal.account_id == robot.account_id,
                    Deal.magic_number == robot.magic_number,
                )
            )
        ).scalar_one()
        if deal_count > 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"У робота «{robot.name}» есть история сделок ({deal_count}). "
                    "Рекомендуется архивировать робота вместо удаления (или передайте force=true)."
                ),
            )
    name = robot.name
    await db.delete(robot)
    await record_audit(
        db,
        action="robot.deleted",
        user_id=user.id,
        resource_type="robot",
        resource_id=robot_id,
        ip_address=extract_client_ip(request),
        details={"name": name, "force": force},
    )
    await db.commit()
    await ws_hub.broadcast_entity_changed("robot", "deleted", robot_id, {"id": robot_id})


# ---------------------------------------------------------------------------
# Trading Accounts Detail, Update, Delete & Key Rotation (UUID or mt5_login)
# ---------------------------------------------------------------------------


@router.get("/accounts/{id_or_login}/ledger-sync")
async def ledger_sync_status(id_or_login: str, _: User = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    from app.modules.balance_ledger.automatic import account_status

    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(404, "Account not found")
    return await account_status(db, account)


@router.get("/accounts/{id_or_login}")
async def get_account(
    id_or_login: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")

    div = account.currency_divisor or (100.0 if (account.currency or "").upper() == "USC" else 1.0)
    profile = await db.get(ExnessProfile, account.profile_id)
    all_robots = (
        (await db.execute(select(Robot).where(Robot.account_id == account.id).order_by(Robot.created_at.asc())))
        .scalars()
        .all()
    )
    robots = [r for r in all_robots if not _is_bridge_robot(r)]
    open_positions = (
        (
            await db.execute(
                select(OpenPositionLive)
                .where(OpenPositionLive.account_id == account.id)
                .order_by(OpenPositionLive.open_time.desc())
            )
        )
        .scalars()
        .all()
    )
    deals_rows = (
        (
            await db.execute(
                select(Deal)
                .where(Deal.account_id == account.id, Deal.deal_type.in_([0, 1]))
                .order_by(Deal.time_msc.desc())
                .limit(200)
            )
        )
        .scalars()
        .all()
    )
    deals_cnt = int(
        (await db.execute(select(func.count(Deal.id)).where(Deal.account_id == account.id))).scalar_one() or 0
    )
    open_vol = sum(float(p.volume or 0.0) for p in open_positions)

    # Scenario B (Many-to-Many): breakdown by symbols & robots on this account
    sym_map: dict[str, dict[str, Any]] = {}
    for p in open_positions:
        code = canonical_asset_code(p.symbol) or p.symbol.upper()
        entry = sym_map.setdefault(
            code,
            {
                "symbol": code,
                "open_positions": 0,
                "open_lots": 0.0,
                "floating_pnl_usd": 0.0,
                "realized_pnl_usd": 0.0,
                "robots": set(),
            },
        )
        entry["open_positions"] += 1
        entry["open_lots"] = round(entry["open_lots"] + float(p.volume or 0.0), 2)
        entry["floating_pnl_usd"] = round(entry["floating_pnl_usd"] + float(p.profit_usd or (p.profit / div)), 2)
    for r in robots:
        code = canonical_asset_code(r.symbol) or (r.symbol.upper() if r.symbol else "")
        if code:
            entry = sym_map.setdefault(
                code,
                {
                    "symbol": code,
                    "open_positions": 0,
                    "open_lots": 0.0,
                    "floating_pnl_usd": 0.0,
                    "realized_pnl_usd": 0.0,
                    "robots": set(),
                },
            )
            entry["robots"].add(f"{r.name} (#{r.magic_number})")
    closed_deals_list: list[dict[str, Any]] = []
    await attach_statement_quotes(db, deals_rows, {account.id: account})
    for d in deals_rows:
        if _is_internal_transfer_deal(d):
            continue
        currency = d.currency_snapshot or account.currency
        fx = getattr(d, "_statement_quote", None)
        net_u = report_usd(d.net_profit, currency, d.time_msc, fx)
        if d.entry_type in (1, 2):
            code = canonical_asset_code(d.symbol) or d.symbol.upper()
            entry = sym_map.setdefault(
                code,
                {
                    "symbol": code,
                    "open_positions": 0,
                    "open_lots": 0.0,
                    "floating_pnl_usd": 0.0,
                    "realized_pnl_usd": 0.0,
                    "robots": set(),
                },
            )
            entry["realized_pnl_usd"] = (round(entry["realized_pnl_usd"] + net_u, 2)
                                         if entry["realized_pnl_usd"] is not None and net_u is not None else None)
            closed_deals_list.append(
                {
                    "id": d.id,
                    "account_id": account.id,
                    "mt5_deal_ticket": d.mt5_deal_ticket,
                    "symbol": d.symbol,
                    "magic_number": d.magic_number,
                    "side": "BUY" if d.deal_type == 0 else "SELL",
                    "volume": d.volume,
                    "price": d.price,
                    "commission_usd": report_usd(d.commission, currency, d.time_msc, fx),
                    "swap_usd": report_usd(d.swap, currency, d.time_msc, fx),
                    "net_profit_usd": net_u,
                    "net_profit": d.net_profit,
                    "currency": currency,
                    "comment": d.comment,
                    "time_msc": d.time_msc,
                }
            )

    symbol_breakdown = [
        {
            "symbol": v["symbol"],
            "open_positions": v["open_positions"],
            "open_lots": v["open_lots"],
            "floating_pnl_usd": v["floating_pnl_usd"],
            "realized_pnl_usd": v["realized_pnl_usd"],
            "robots": sorted(v["robots"]),
        }
        for v in sorted(sym_map.values(), key=lambda x: x["symbol"])
    ]

    monitor_fields = {}
    if settings.mt5_monitor_enabled:
        from app.modules.mt5_monitor.router import account_monitor_projections

        if visible() and account.id in await effective_accounts(db):
            monitor_fields["ledger_enabled"] = True
        monitor_fields.update((await account_monitor_projections(db, settings, [account.id])).get(account.id, {}))

    return {
        **_serialize_account(
            account,
            robots_count=len(robots),
            open_positions_count=len(open_positions),
            open_volume_lots=open_vol,
            profile=profile,
            master_key=settings.vault_master_key,
        ),
        "profile": _serialize_profile(profile, master_key=settings.vault_master_key) if profile else None,
        **monitor_fields,
        "deals_count": deals_cnt,
        "symbol_breakdown": symbol_breakdown,
        "open_positions": [
            {
                "position_ticket": p.position_ticket,
                "magic_number": p.magic_number,
                "symbol": p.symbol,
                "side": p.side,
                "volume": p.volume,
                "open_price": p.open_price,
                "current_price": p.current_price,
                "sl": p.sl,
                "tp": p.tp,
                "swap_usd": round(float(p.swap or 0.0) / div, 2),
                "mae_usd": round(float(p.mae_usd or 0.0), 2),
                "mfe_usd": round(float(p.mfe_usd or 0.0), 2),
                "profit_usd": round(float(p.profit_usd or (p.profit / div)), 2),
                "open_time": p.open_time,
                "comment": p.comment,
            }
            for p in open_positions
        ],
        "closed_deals": await enrich(db, closed_deals_list[:100]),
        **({"ledger_enabled": True} if visible(account.id) else {}),
        "robots": [_serialize_robot(r, account, broker=profile) for r in robots],
    }


@router.patch("/accounts/{id_or_login}")
async def update_account(
    id_or_login: str,
    body: AccountUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")

    identity_fields = {"profile_id", "mt5_server", "platform", "account_type", "currency", "is_demo"}
    check_identity = bool(identity_fields & body.model_fields_set) and (
        settings.mt5_monitor_enabled or db.bind.dialect.name == "postgresql"
    )
    connection = None
    if check_identity:
        from app.modules.mt5_monitor.schema_v1 import connections

        await serialize_updates(db)
        connection = (await db.execute(select(connections.c.server, connections.c.native_account_mode).where(
            connections.c.account_id == account.id,
        ).with_for_update())).mappings().one_or_none()
        await db.refresh(account, with_for_update=True)

    next_account_type = (body.account_type.strip().upper() if body.account_type is not None else account.account_type)
    next_currency = (body.currency.strip().upper() if body.currency is not None else account.currency)
    if body.currency is not None and body.account_type is None:
        if next_currency in _CENT_CURRENCIES and next_account_type not in _CENT_ACCOUNT_TYPES:
            next_account_type = "STANDARD_CENT"
        elif next_currency not in _CENT_CURRENCIES and next_account_type in _CENT_ACCOUNT_TYPES:
            next_account_type = "STANDARD"
    elif body.account_type is not None and body.currency is None:
        if next_account_type in _CENT_ACCOUNT_TYPES and next_currency not in _CENT_CURRENCIES:
            next_currency = "USC"
        elif next_account_type not in _CENT_ACCOUNT_TYPES and next_currency in _CENT_CURRENCIES:
            next_currency = "USD"
    changing_currency = next_currency != account.currency
    changing_demo = body.is_demo is not None and bool(body.is_demo) != bool(account.is_demo)
    next_server = body.mt5_server.strip() if body.mt5_server is not None else account.mt5_server
    next_profile = body.profile_id if body.profile_id is not None else account.profile_id
    next_platform = (body.platform.strip().upper() or "MT5") if body.platform is not None else account.platform
    next_mode = "DEMO" if (body.is_demo if body.is_demo is not None else account.is_demo) else "REAL"
    identity_changed = (next_server, next_profile, next_platform) != (
        account.mt5_server, account.profile_id, account.platform,
    ) or changing_currency or changing_demo
    if check_identity and identity_changed:
        if connection:
            names, _ = await mt5_server_identity(
                db, settings, connection["server"], connection["native_account_mode"] or next_mode,
            )
            if (next_server.lower() not in names or next_profile != account.profile_id
                    or next_platform != account.platform or changing_currency or changing_demo):
                raise HTTPException(409, "Cannot change a bound MT5 account's identity")
        elif next_platform == "MT5":
            names, expected_profile = await mt5_server_identity(db, settings, next_server, next_mode)
            if expected_profile and next_profile != expected_profile:
                raise HTTPException(409, "MT5 server belongs to a different broker profile")
        else:
            names = {next_server.lower()}
        match = await find_mt5_account(db, account.mt5_login, names, lock=False)
        if match and match.id != account.id:
            raise HTTPException(409, "MT5 login + server already registered")
        if connection:
            # Keep the server spelling used by existing Ledger identity and evidence.
            next_server = account.mt5_server
    if body.currency is not None or body.account_type is not None:
        _validate_account_type_currency(next_account_type, next_currency)
    if (changing_currency or changing_demo) and not body.force_reclassify:
        has_deals = (
            await db.execute(select(func.count(Deal.id)).where(Deal.account_id == account.id))
        ).scalar_one()
        if has_deals > 0:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"У счёта уже есть история сделок ({has_deals}). Изменение валюты или режима LIVE/DEMO "
                    "исказит исторический PnL. Передайте force_reclassify=true, если уверены."
                ),
            )

    if body.profile_id is not None:
        if not await db.get(ExnessProfile, body.profile_id):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")
        account.profile_id = body.profile_id
    if body.primary_asset_id is not None:
        account.primary_asset_id = body.primary_asset_id or None
    if body.container_id is not None:
        account.container_id = body.container_id or None
    if body.name is not None:
        account.name = body.name.strip()
    account.platform = next_platform
    account.mt5_server = next_server
    if body.account_type is not None or next_account_type != account.account_type:
        account.account_type = next_account_type
    if body.currency is not None or next_currency != account.currency:
        account.currency = next_currency
        account.currency_divisor = 100.0 if next_currency in _CENT_CURRENCIES else 1.0
    if body.leverage is not None:
        account.leverage = body.leverage
    if body.is_demo is not None:
        account.is_demo = body.is_demo
    if body.is_active is not None:
        account.is_active = body.is_active
    if body.is_archived is not None:
        account.is_archived = body.is_archived
        if body.is_archived:
            account.is_active = False

    await record_audit(
        db,
        action="account.updated",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": account.mt5_login, "currency": account.currency},
    )
    await db.commit()
    profile = await db.get(ExnessProfile, account.profile_id)
    out = _serialize_account(account, profile=profile)
    await ws_hub.broadcast_entity_changed("account", "updated", account.id, {"id": account.id})
    return out


@router.patch("/accounts/{id_or_login}/archive")
async def archive_account(
    id_or_login: str,
    body: ArchiveToggle,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")
    account.is_archived = bool(body.is_archived)
    account.is_active = not account.is_archived
    await record_audit(
        db,
        action="account.archived" if account.is_archived else "account.restored",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": account.mt5_login, "is_archived": account.is_archived},
    )
    await db.commit()
    profile = await db.get(ExnessProfile, account.profile_id)
    out = _serialize_account(account, profile=profile, master_key=settings.vault_master_key)
    await ws_hub.broadcast_entity_changed(
        "account", "updated", account.id, {"id": account.id, "is_archived": account.is_archived}
    )
    return out


@router.delete("/accounts/{id_or_login}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_account(
    id_or_login: str,
    request: Request,
    preserve_history: bool = Query(default=True),
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")
    acc_id = account.id
    login = account.mt5_login
    acc_name = account.name
    acc_ccy = account.currency
    acc_div = float(account.currency_divisor or 1.0)

    if preserve_history:
        # Snapshot account metadata onto Deal & BalanceOperation and detach FK so history survives deletion
        await db.execute(
            update(Deal)
            .where(Deal.account_id == acc_id)
            .values(
                account_id=None,
                account_name_snapshot=acc_name,
                mt5_login_snapshot=login,
                currency_snapshot=acc_ccy,
                currency_divisor_snapshot=acc_div,
            )
        )
        await db.execute(
            update(BalanceOperation)
            .where(BalanceOperation.account_id == acc_id)
            .values(
                account_id=None,
                account_name_snapshot=acc_name,
                mt5_login_snapshot=login,
                currency_snapshot=acc_ccy,
                currency_divisor_snapshot=acc_div,
            )
        )
    else:
        await db.execute(delete(Deal).where(Deal.account_id == acc_id))
        await db.execute(delete(BalanceOperation).where(BalanceOperation.account_id == acc_id))

    await db.delete(account)
    await record_audit(
        db,
        action="account.deleted",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=acc_id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": login, "preserve_history": preserve_history},
    )
    await db.commit()
    await ws_hub.broadcast_entity_changed("account", "deleted", acc_id, {"id": acc_id})


@router.post("/accounts/{id_or_login}/rotate-key")
async def rotate_account_key(
    id_or_login: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    account = await _resolve_account(db, id_or_login)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Account not found")

    if settings.mt5_monitor_enabled and account.api_key_prefix == "monitor-only":
        from app.modules.mt5_monitor.schema_v1 import connections

        connection = (await db.execute(select(
            connections.c.id, connections.c.source_override,
        ).where(connections.c.account_id == account.id).with_for_update())).one_or_none()
        await db.refresh(account, with_for_update=True)
        if connection is None or not account.is_active or account.is_archived:
            raise HTTPException(409, "A canonical active monitoring account is required")
        if account.api_key_prefix == "monitor-only":
            await db.execute(update(connections).where(connections.c.id == connection.id).values(
                native_ledger_enrolled=True, source_override=connection.source_override or "MT5_MONITORING",
                pending_source="TRADING_BRIDGE",
            ))

    plaintext_key, prefix, digest = generate_account_api_key()
    account.api_key_prefix = prefix
    account.api_key_hash = digest
    account.api_key_enc = encrypt_secret(plaintext_key, settings.vault_master_key)
    await record_audit(
        db,
        action="account.api_key_rotated",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
    )
    await db.commit()
    profile = await db.get(ExnessProfile, account.profile_id)
    out = _serialize_account(account, plaintext_api_key=plaintext_key, profile=profile)
    await ws_hub.broadcast_entity_changed("account", "key_rotated", account.id, {"id": account.id})
    return out
