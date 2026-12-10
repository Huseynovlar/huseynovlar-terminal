from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, get_settings
from app.core.crypto import decrypt_secret, encrypt_secret, generate_account_api_key
from app.core.database import get_db
from app.core.deps import get_current_user, record_audit, require_admin
from app.core.ip_utils import extract_client_ip
from app.core.ws_hub import ws_hub
from app.db.models import (
    Broker,
    Deal,
    DiscoveredRobot,
    IgnoredRobotMagic,
    PendingCommand,
    Robot,
    RobotBacktest,
    TradingAccount,
    User,
)
from app.modules.accounts.backtest_parser import (
    combine_backtest_portfolios,
    compute_live_vs_backtest_drift,
    parse_mt5_tester_report,
)
from app.modules.accounts.bridge_tools import (
    build_mt5_bridge_set_utf16le,
    derive_ws_url,
    format_kill_switch_summary,
    send_telegram_alert,
    serialize_broker_badge,
    verify_action_2fa,
)

extra_router = APIRouter(tags=["brokers-and-robots"])


# ---------------------------------------------------------------------------
# Universal Brokers CRUD (/brokers)
# ---------------------------------------------------------------------------


class BrokerCreate(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    short_tag: str = Field(default="", max_length=24)
    color: str = Field(default="#3B82F6", max_length=16)
    logo_url: str | None = None
    notes: str = Field(default="", max_length=2000)


class BrokerUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=120)
    short_tag: str | None = Field(default=None, max_length=24)
    color: str | None = Field(default=None, max_length=16)
    logo_url: str | None = None
    notes: str | None = Field(default=None, max_length=2000)


def serialize_broker(b: Broker, accounts_count: int = 0) -> dict[str, Any]:
    tag = (b.short_tag or "").strip() or (b.name[:6].upper() if b.name else "")
    return {
        "id": b.id,
        "name": b.name,
        "short_tag": tag,
        "color": b.color or "#3B82F6",
        "logo_url": b.logo_url or "",
        "notes": b.notes or "",
        "accounts_count": accounts_count,
        "created_at": b.created_at.isoformat(),
    }


@extra_router.get("/brokers")
async def list_brokers(
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    rows = (await db.execute(select(Broker).order_by(Broker.created_at.asc()))).scalars().all()
    counts_q = await db.execute(
        select(TradingAccount.profile_id, func.count(TradingAccount.id)).group_by(TradingAccount.profile_id)
    )
    counts = {pid: int(cnt) for pid, cnt in counts_q.all()}
    return [serialize_broker(b, accounts_count=counts.get(b.id, 0)) for b in rows]


@extra_router.post("/brokers", status_code=status.HTTP_201_CREATED)
async def create_broker(
    body: BrokerCreate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    clean_name = body.name.strip()
    dup = (await db.execute(select(Broker).where(Broker.name == clean_name))).scalar_one_or_none()
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Брокер с таким названием уже существует")

    broker = Broker(
        name=clean_name,
        short_tag=body.short_tag.strip().upper()[:24] or clean_name[:6].upper(),
        color=body.color.strip() or "#3B82F6",
        logo_url=(body.logo_url or "").strip() or None,
        notes=body.notes.strip(),
    )
    db.add(broker)
    await db.flush()
    await record_audit(
        db,
        action="broker.created",
        user_id=user.id,
        resource_type="broker",
        resource_id=broker.id,
        ip_address=extract_client_ip(request),
        details={"name": broker.name, "short_tag": broker.short_tag},
    )
    await db.commit()
    out = serialize_broker(broker, accounts_count=0)
    await ws_hub.broadcast_entity_changed("broker", "created", broker.id, out)
    return out


@extra_router.patch("/brokers/{broker_id}")
async def update_broker(
    broker_id: str,
    body: BrokerUpdate,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    broker = await db.get(Broker, broker_id)
    if not broker:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")

    if body.name is not None:
        new_name = body.name.strip()
        dup = (
            await db.execute(select(Broker).where(Broker.name == new_name, Broker.id != broker.id))
        ).scalar_one_or_none()
        if dup:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Брокер с таким названием уже существует")
        broker.name = new_name
    if body.short_tag is not None:
        broker.short_tag = body.short_tag.strip().upper()[:24]
    if body.color is not None:
        broker.color = body.color.strip() or "#3B82F6"
    if body.logo_url is not None:
        broker.logo_url = body.logo_url.strip() or None
    if body.notes is not None:
        broker.notes = body.notes.strip()

    await record_audit(
        db,
        action="broker.updated",
        user_id=user.id,
        resource_type="broker",
        resource_id=broker.id,
        ip_address=extract_client_ip(request),
        details={"name": broker.name},
    )
    await db.commit()
    cnt = int(
        (await db.execute(select(func.count(TradingAccount.id)).where(TradingAccount.profile_id == broker.id)))
        .scalar_one()
        or 0
    )
    out = serialize_broker(broker, accounts_count=cnt)
    await ws_hub.broadcast_entity_changed("broker", "updated", broker.id, out)
    return out


@extra_router.delete("/brokers/{broker_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_broker(
    broker_id: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> None:
    broker = await db.get(Broker, broker_id)
    if not broker:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")
    name = broker.name
    await db.delete(broker)
    await record_audit(
        db,
        action="broker.deleted",
        user_id=user.id,
        resource_type="broker",
        resource_id=broker_id,
        ip_address=extract_client_ip(request),
        details={"name": name},
    )
    await db.commit()
    await ws_hub.broadcast_entity_changed("broker", "deleted", broker_id, {"id": broker_id})


# ---------------------------------------------------------------------------
# Discovered Robots Staging Queue & Ignored Magics (No phantom auto-insert)
# ---------------------------------------------------------------------------


@extra_router.get("/robots/discovered")
@extra_router.get("/accounts/robots/discovered")
async def list_discovered_robots(
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    rows = (await db.execute(select(DiscoveredRobot).order_by(DiscoveredRobot.last_seen_at.desc()))).scalars().all()
    if not rows:
        return []
    existing_pairs = {
        (r.account_id, int(r.magic_number or 0))
        for r in (await db.execute(select(Robot.account_id, Robot.magic_number))).all()
    }
    ignored_pairs = {
        (r.account_id, int(r.magic_number or 0))
        for r in (await db.execute(select(IgnoredRobotMagic.account_id, IgnoredRobotMagic.magic_number))).all()
    }
    accounts = {a.id: a for a in (await db.execute(select(TradingAccount))).scalars().all()}
    brokers = {b.id: b for b in (await db.execute(select(Broker))).scalars().all()}

    out: list[dict[str, Any]] = []
    for d in rows:
        pair = (d.account_id, int(d.magic_number or 0))
        if pair in existing_pairs or pair in ignored_pairs:
            continue
        acc = accounts.get(d.account_id)
        brk = brokers.get(acc.profile_id) if acc else None
        out.append(
            {
                "id": d.id,
                "account_id": d.account_id,
                "account_login": acc.mt5_login if acc else "",
                "account_name": acc.name if acc else "",
                "broker_name": brk.name if brk else "",
                "account_display": serialize_broker_badge(
                    brk.name if brk else "",
                    acc.mt5_login if acc else "",
                    acc.name if acc else "",
                ),
                "magic_number": d.magic_number,
                "ea_name": d.ea_name,
                "symbol": d.symbol,
                "timeframe": d.timeframe,
                "discovery_source": d.discovery_source,
                "first_seen_at": d.first_seen_at.isoformat(),
                "last_seen_at": d.last_seen_at.isoformat(),
            }
        )
    return out


@extra_router.post("/robots/discovered/{discovered_id}/ignore", status_code=status.HTTP_200_OK)
@extra_router.post("/accounts/robots/discovered/{discovered_id}/ignore", status_code=status.HTTP_200_OK)
async def ignore_discovered_robot(
    discovered_id: str,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    disc = await db.get(DiscoveredRobot, discovered_id)
    if not disc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Кандидат EA не найден")

    exists_ign = (
        await db.execute(
            select(IgnoredRobotMagic).where(
                IgnoredRobotMagic.account_id == disc.account_id,
                IgnoredRobotMagic.magic_number == disc.magic_number,
            )
        )
    ).scalar_one_or_none()
    if exists_ign is None:
        db.add(
            IgnoredRobotMagic(
                account_id=disc.account_id,
                magic_number=disc.magic_number,
                reason=f"ignored_by:{user.username}",
            )
        )
    acc_id = disc.account_id
    magic = disc.magic_number
    await db.delete(disc)
    await record_audit(
        db,
        action="robot.discovered_ignored",
        user_id=user.id,
        resource_type="discovered_robot",
        resource_id=discovered_id,
        ip_address=extract_client_ip(request),
        details={"account_id": acc_id, "magic_number": magic},
    )
    await db.commit()
    await ws_hub.broadcast_entity_changed("discovered_robot", "ignored", discovered_id, {"id": discovered_id})
    return {"status": "ignored", "account_id": acc_id, "magic_number": magic}


# ---------------------------------------------------------------------------
# Bridge Key Reveal, UTF-16LE .set Download & 2FA-Protected Rotation
# ---------------------------------------------------------------------------


class TwoFactorConfirmBody(BaseModel):
    totp_code: str | None = None
    biometric_signature: str | None = None
    ws_url: str | None = None
    min_tick_push_ms: int = Field(default=40, ge=10, le=5000)


async def _resolve_account_or_404(db: AsyncSession, id_or_login: str) -> TradingAccount:
    acc = await db.get(TradingAccount, id_or_login)
    if not acc:
        acc = (
            await db.execute(select(TradingAccount).where(TradingAccount.mt5_login == id_or_login.strip()))
        ).scalar_one_or_none()
    if not acc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Счёт не найден")
    return acc


@extra_router.post("/accounts/{id_or_login}/reveal-key")
async def reveal_bridge_key(
    id_or_login: str,
    body: TwoFactorConfirmBody,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    verify_action_2fa(
        user,
        totp_code=body.totp_code,
        biometric_signature=body.biometric_signature,
        settings=settings,
    )
    account = await _resolve_account_or_404(db, id_or_login)
    if not account.api_key_enc:
        # Auto-issue a fresh encrypted copy if legacy account had hash-only key
        plaintext_key, prefix, digest = generate_account_api_key()
        account.api_key_prefix = prefix
        account.api_key_hash = digest
        account.api_key_enc = encrypt_secret(plaintext_key, settings.vault_master_key)
    else:
        plaintext_key = decrypt_secret(account.api_key_enc, settings.vault_master_key)

    await record_audit(
        db,
        action="bridge.key_revealed",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": account.mt5_login, "prefix": account.api_key_prefix},
    )
    await db.commit()
    return {
        "account_id": account.id,
        "mt5_login": account.mt5_login,
        "api_key": plaintext_key,
        "api_key_prefix": account.api_key_prefix,
        "ws_url": derive_ws_url(str(request.base_url)),
        "expires_in_sec": 60,
    }


@extra_router.post("/accounts/{id_or_login}/bridge-set")
async def download_bridge_set(
    id_or_login: str,
    body: TwoFactorConfirmBody,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> Response:
    verify_action_2fa(
        user,
        totp_code=body.totp_code,
        biometric_signature=body.biometric_signature,
        settings=settings,
    )
    account = await _resolve_account_or_404(db, id_or_login)
    if not account.api_key_enc:
        plaintext_key, prefix, digest = generate_account_api_key()
        account.api_key_prefix = prefix
        account.api_key_hash = digest
        account.api_key_enc = encrypt_secret(plaintext_key, settings.vault_master_key)
    else:
        plaintext_key = decrypt_secret(account.api_key_enc, settings.vault_master_key)

    ws_url = derive_ws_url(body.ws_url or str(request.base_url))
    set_bytes = build_mt5_bridge_set_utf16le(
        api_key=plaintext_key,
        ws_url=ws_url,
        account_login=account.mt5_login,
        min_tick_push_ms=body.min_tick_push_ms,
    )
    filename = f"MT5Bridge_{account.mt5_login}.set"

    await record_audit(
        db,
        action="bridge.set_downloaded",
        user_id=user.id,
        resource_type="trading_account",
        resource_id=account.id,
        ip_address=extract_client_ip(request),
        details={"mt5_login": account.mt5_login, "filename": filename},
    )
    await db.commit()
    return Response(
        content=set_bytes,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Filename": filename,
        },
    )


# ---------------------------------------------------------------------------
# Emergency Kill Switch (3 Modes + Resume) with 2FA, Audit Log & Telegram
# ---------------------------------------------------------------------------


class KillSwitchRequest(BaseModel):
    mode: Literal["PAUSE_EA", "PAUSE_AND_BE", "EMERGENCY_CLOSE_ALL"]
    scope: Literal["robot", "account", "broker", "all"] = "all"
    robot_id: str | None = None
    account_id: str | None = None
    broker_id: str | None = None
    reason: str = Field(default="", max_length=500)
    totp_code: str | None = None
    biometric_signature: str | None = None


class ResumeTradingRequest(BaseModel):
    scope: Literal["robot", "account", "broker", "all"] = "all"
    robot_id: str | None = None
    account_id: str | None = None
    broker_id: str | None = None
    totp_code: str | None = None
    biometric_signature: str | None = None


async def _resolve_kill_switch_targets(
    db: AsyncSession,
    *,
    scope: str,
    robot_id: str | None,
    account_id: str | None,
    broker_id: str | None,
) -> tuple[list[TradingAccount], list[Robot], str]:
    if scope == "robot" and robot_id:
        r = await db.get(Robot, robot_id)
        if not r:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Робот не найден")
        acc = await db.get(TradingAccount, r.account_id)
        if acc and acc.api_key_prefix == "monitor-only":
            raise HTTPException(409, "Monitoring-only account")
        return ([acc] if acc else []), [r], f"Робот {r.name} (Magic #{r.magic_number})"
    if scope == "account" and account_id:
        acc = await _resolve_account_or_404(db, account_id)
        if acc.api_key_prefix == "monitor-only":
            raise HTTPException(409, "Monitoring-only account")
        robots = (await db.execute(select(Robot).where(Robot.account_id == acc.id))).scalars().all()
        return [acc], list(robots), f"Счёт #{acc.mt5_login} ({acc.name})"
    if scope == "broker" and broker_id:
        brk = await db.get(Broker, broker_id)
        if not brk:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Брокер не найден")
        accs = (await db.execute(select(TradingAccount).where(TradingAccount.profile_id == brk.id,
            TradingAccount.api_key_prefix != "monitor-only"))).scalars().all()
        acc_ids = [a.id for a in accs]
        robots = (
            (await db.execute(select(Robot).where(Robot.account_id.in_(acc_ids)))).scalars().all() if acc_ids else []
        )
        return list(accs), list(robots), f"Брокер {brk.name}"
    accs = (await db.execute(select(TradingAccount).where(
        TradingAccount.is_active.is_(True), TradingAccount.api_key_prefix != "monitor-only"))).scalars().all()
    robots = (await db.execute(select(Robot).join(TradingAccount).where(
        TradingAccount.api_key_prefix != "monitor-only"))).scalars().all()
    return list(accs), list(robots), "Все роботы и счета"


@extra_router.post("/robots/kill-switch")
async def trigger_kill_switch(
    body: KillSwitchRequest,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    verify_action_2fa(
        user,
        totp_code=body.totp_code,
        biometric_signature=body.biometric_signature,
        settings=settings,
    )
    accounts, robots, scope_label = await _resolve_kill_switch_targets(
        db,
        scope=body.scope,
        robot_id=body.robot_id,
        account_id=body.account_id,
        broker_id=body.broker_id,
    )

    now = datetime.now(UTC)
    target_magic = robots[0].magic_number if (body.scope == "robot" and len(robots) == 1) else None
    dispatched: list[dict[str, Any]] = []
    for acc in accounts:
        cmd = PendingCommand(
            account_id=acc.id,
            command=body.mode,
            payload={
                "scope": body.scope,
                "magic_number": target_magic,
                "reason": body.reason.strip(),
                "triggered_by": user.username,
                "triggered_at": now.isoformat(),
            },
            consumed=False,
        )
        db.add(cmd)
        await db.flush()
        dispatched.append(
            {
                "command_id": cmd.id,
                "account_id": acc.id,
                "mt5_login": acc.mt5_login,
                "account_name": acc.name,
                "status": "QUEUED",
            }
        )

    for r in robots:
        if (r.robot_type or "EA").upper() != "BRIDGE":
            r.live_status = "PAUSED"

    await record_audit(
        db,
        action=f"kill_switch.{body.mode.lower()}",
        user_id=user.id,
        resource_type="kill_switch",
        resource_id=body.robot_id or body.account_id or body.broker_id or "all",
        ip_address=extract_client_ip(request),
        details={
            "mode": body.mode,
            "scope": body.scope,
            "scope_label": scope_label,
            "affected_accounts": len(accounts),
            "affected_robots": len(robots),
            "reason": body.reason.strip(),
        },
    )
    await db.commit()

    tg_msg = format_kill_switch_summary(body.mode, scope_label, len(accounts), user.username)
    tg_sent = await send_telegram_alert(tg_msg, settings)

    payload = {
        "mode": body.mode,
        "scope": body.scope,
        "scope_label": scope_label,
        "dispatched": dispatched,
        "affected_robots": len(robots),
        "telegram_sent": tg_sent,
        "triggered_by": user.username,
        "ts": now.isoformat(),
    }
    await ws_hub.broadcast("kill_switch.triggered", payload)
    await ws_hub.broadcast_entity_changed("robot", "kill_switch", "all", payload)
    return payload


@extra_router.post("/robots/resume")
async def resume_robots_trading(
    body: ResumeTradingRequest,
    request: Request,
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> dict[str, Any]:
    verify_action_2fa(
        user,
        totp_code=body.totp_code,
        biometric_signature=body.biometric_signature,
        settings=settings,
    )
    accounts, robots, scope_label = await _resolve_kill_switch_targets(
        db,
        scope=body.scope,
        robot_id=body.robot_id,
        account_id=body.account_id,
        broker_id=body.broker_id,
    )
    datetime.now(UTC)
    target_magic = robots[0].magic_number if (body.scope == "robot" and len(robots) == 1) else None
    for acc in accounts:
        db.add(
            PendingCommand(
                account_id=acc.id,
                command="RESUME_EA",
                payload={"scope": body.scope, "magic_number": target_magic, "triggered_by": user.username},
                consumed=False,
            )
        )
    for r in robots:
        if r.live_status == "PAUSED":
            r.live_status = "RUNNING"

    await record_audit(
        db,
        action="kill_switch.resumed",
        user_id=user.id,
        resource_type="kill_switch",
        resource_id=body.robot_id or body.account_id or body.broker_id or "all",
        ip_address=extract_client_ip(request),
        details={"scope": body.scope, "scope_label": scope_label, "affected_accounts": len(accounts)},
    )
    await db.commit()
    tg_msg = format_kill_switch_summary("RESUME_EA", scope_label, len(accounts), user.username)
    await send_telegram_alert(tg_msg, settings)

    out = {"status": "resumed", "scope": body.scope, "scope_label": scope_label, "affected_accounts": len(accounts)}
    await ws_hub.broadcast("kill_switch.resumed", out)
    await ws_hub.broadcast_entity_changed("robot", "resumed", "all", out)
    return out


# ---------------------------------------------------------------------------
# Live vs Backtest Drift & Multi-Backtest Portfolio Combiner
# ---------------------------------------------------------------------------


class DriftThresholdsUpdate(BaseModel):
    pf_drop_warn_pct: float = Field(default=15.0, ge=1.0, le=90.0)
    pf_drop_crit_pct: float = Field(default=25.0, ge=1.0, le=95.0)
    dd_mult_warn: float = Field(default=1.2, ge=1.0, le=5.0)
    dd_mult_crit: float = Field(default=1.5, ge=1.0, le=10.0)
    wr_drop_warn_pp: float = Field(default=8.0, ge=1.0, le=50.0)
    wr_drop_crit_pp: float = Field(default=15.0, ge=1.0, le=80.0)


@extra_router.get("/robots/backtests")
async def list_backtests(
    robot_id: str | None = None,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[dict[str, Any]]:
    stmt = select(RobotBacktest).order_by(RobotBacktest.uploaded_at.desc())
    if robot_id:
        stmt = stmt.where(RobotBacktest.robot_id == robot_id)
    rows = (await db.execute(stmt)).scalars().all()
    return [
        {
            "id": b.id,
            "robot_id": b.robot_id,
            "label": b.label,
            "symbol": b.symbol,
            "filename": b.filename,
            "source_format": b.source_format,
            "metrics": b.metrics_json or {},
            "uploaded_at": b.uploaded_at.isoformat(),
        }
        for b in rows
    ]


@extra_router.post("/robots/backtests/combine")
async def combine_backtests_endpoint(
    files: list[UploadFile] = File(default=[]),
    backtest_ids: str = Form(default=""),
    initial_capital_usd: float = Form(default=10000.0),
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    items: list[dict[str, Any]] = []

    # 1. Include existing saved backtests if IDs provided
    ids = [x.strip() for x in backtest_ids.split(",") if x.strip()]
    if ids:
        rows = (await db.execute(select(RobotBacktest).where(RobotBacktest.id.in_(ids)))).scalars().all()
        for b in rows:
            items.append(
                {
                    "label": b.label or b.filename or b.symbol,
                    "symbol": b.symbol,
                    "metrics": b.metrics_json or {},
                    "daily_returns": b.daily_returns_json or {},
                }
            )

    # 2. Parse freshly uploaded 2-10 MT5 reports
    for uf in files[:10]:
        raw = await uf.read()
        if not raw:
            continue
        parsed = parse_mt5_tester_report(raw, filename=uf.filename or "report.html")
        sym = parsed["metrics"].get("symbol") or ""
        label = (uf.filename or sym or "MT5 Report").rsplit(".", 1)[0]
        items.append(
            {
                "label": label,
                "symbol": sym,
                "metrics": parsed["metrics"],
                "daily_returns": parsed["daily_returns"],
            }
        )

    if len(items) < 2:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Загрузите минимум 2 отчёта тестера MT5 (.html / .xml) для склейки портфеля",
        )

    return combine_backtest_portfolios(items[:10], initial_capital_usd=max(100.0, initial_capital_usd))


@extra_router.post("/robots/{robot_id}/backtest", status_code=status.HTTP_201_CREATED)
async def upload_robot_backtest(
    robot_id: str,
    file: UploadFile = File(...),
    label: str = Form(default=""),
    request: Request = None,  # type: ignore[assignment]
    user: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Робот не найден")

    raw = await file.read()
    if not raw or len(raw) > 25 * 1024 * 1024:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Файл отчёта пустой или слишком большой")

    parsed = parse_mt5_tester_report(raw, filename=file.filename or "tester.html")
    # Replace previous baseline for this robot to keep one active baseline
    await db.execute(delete(RobotBacktest).where(RobotBacktest.robot_id == robot.id))

    bt = RobotBacktest(
        robot_id=robot.id,
        label=label.strip() or robot.name,
        symbol=parsed["metrics"].get("symbol") or robot.symbol,
        filename=file.filename or "tester.html",
        source_format=parsed["source_format"],
        metrics_json=parsed["metrics"],
        equity_curve_json=parsed["equity_curve"],
        daily_returns_json=parsed["daily_returns"],
        drift_thresholds_json={
            "pf_drop_warn_pct": 15.0,
            "pf_drop_crit_pct": 25.0,
            "dd_mult_warn": 1.2,
            "dd_mult_crit": 1.5,
            "wr_drop_warn_pp": 8.0,
            "wr_drop_crit_pp": 15.0,
        },
    )
    db.add(bt)
    await db.flush()
    await record_audit(
        db,
        action="robot.backtest_uploaded",
        user_id=user.id,
        resource_type="robot_backtest",
        resource_id=bt.id,
        ip_address=extract_client_ip(request) if request else "",
        details={"robot_id": robot.id, "filename": bt.filename},
    )
    await db.commit()
    await ws_hub.broadcast_entity_changed("robot_backtest", "uploaded", bt.id, {"robot_id": robot.id})
    return {
        "id": bt.id,
        "robot_id": robot.id,
        "filename": bt.filename,
        "metrics": bt.metrics_json,
        "equity_curve": bt.equity_curve_json,
        "uploaded_at": bt.uploaded_at.isoformat(),
    }


@extra_router.get("/robots/{robot_id}/drift")
async def get_robot_drift(
    robot_id: str,
    _: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    robot = await db.get(Robot, robot_id)
    if not robot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Робот не найден")
    bt = (
        await db.execute(
            select(RobotBacktest).where(RobotBacktest.robot_id == robot.id).order_by(RobotBacktest.uploaded_at.desc())
        )
    ).scalars().first()
    if not bt:
        return {"has_backtest": False, "robot_id": robot.id}

    account = await db.get(TradingAccount, robot.account_id)
    div = account.currency_divisor if account and account.currency_divisor else 1.0
    deals = (
        (
            await db.execute(
                select(Deal)
                .where(
                    Deal.account_id == robot.account_id,
                    Deal.magic_number == int(robot.magic_number or 0),
                    Deal.deal_type.in_([0, 1]),
                    Deal.entry_type.in_([1, 2, 3]),
                )
                .order_by(Deal.time_msc.asc())
            )
        )
        .scalars()
        .all()
    )

    from app.modules.balance_ledger.domain import deal_usd
    from app.modules.balance_ledger.router import attach_statement_quotes

    accounts = {account.id: account} if account else {}
    await attach_statement_quotes(db, deals, accounts)
    pnls: list[float] = []
    live_curve: list[dict[str, Any]] = []
    cum = 0.0
    peak = 0.0
    max_dd_usd = 0.0
    for idx, d in enumerate(deals, 1):
        val = deal_usd(d, accounts)
        if val is None:
            return {"has_backtest": True, "backtest_id": bt.id, "filename": bt.filename,
                    "uploaded_at": bt.uploaded_at.isoformat(), "drift": None, "live_curve": [],
                    "backtest_curve": bt.equity_curve_json or [], "valuation_status": "MISSING_HISTORICAL_FX"}
        pnls.append(val)
        cum += val
        if cum > peak:
            peak = cum
        if peak - cum > max_dd_usd:
            max_dd_usd = peak - cum
        live_curve.append(
            {
                "idx": idx,
                "date": datetime.fromtimestamp(d.time_msc / 1000, tz=UTC).strftime("%Y-%m-%d"),
                "cum_pnl_usd": round(cum, 2),
            }
        )

    wins = [p for p in pnls if p > 0]
    losses = [abs(p) for p in pnls if p < 0]
    gross_win = sum(wins)
    gross_loss = sum(losses)
    base_cap = max(100.0, float(account.last_balance / div) if account and account.last_balance > 0 else 1000.0)
    weeks = 1.0
    if len(deals) >= 2:
        weeks = max(1.0, (deals[-1].time_msc - deals[0].time_msc) / (1000.0 * 86400.0 * 7.0))

    live_metrics = {
        "total_trades": len(pnls),
        "win_rate_pct": round((len(wins) / len(pnls)) * 100.0, 2) if pnls else 0.0,
        "profit_factor": round(gross_win / gross_loss, 3) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0),
        "expected_payoff": round(sum(pnls) / len(pnls), 2) if pnls else 0.0,
        "max_dd_pct": round((max_dd_usd / base_cap) * 100.0, 2),
        "avg_win": round(gross_win / len(wins), 2) if wins else 0.0,
        "avg_loss": round(gross_loss / len(losses), 2) if losses else 0.0,
        "trades_per_week": round(len(pnls) / weeks, 2) if pnls else 0.0,
        "avg_duration_sec": 0.0,
    }

    drift = compute_live_vs_backtest_drift(bt.metrics_json or {}, live_metrics, bt.drift_thresholds_json or {})
    return {
        "has_backtest": True,
        "backtest_id": bt.id,
        "filename": bt.filename,
        "uploaded_at": bt.uploaded_at.isoformat(),
        "drift": drift,
        "backtest_curve": bt.equity_curve_json or [],
        "live_curve": live_curve,
    }


@extra_router.patch("/robots/{robot_id}/drift-thresholds")
async def update_drift_thresholds(
    robot_id: str,
    body: DriftThresholdsUpdate,
    _: User = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    bt = (
        await db.execute(
            select(RobotBacktest).where(RobotBacktest.robot_id == robot_id).order_by(RobotBacktest.uploaded_at.desc())
        )
    ).scalars().first()
    if not bt:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Бэктест для робота не загружен")
    bt.drift_thresholds_json = body.model_dump()
    await db.commit()
    return {"status": "ok", "thresholds": bt.drift_thresholds_json}
