"""Financial history transport for attested workers. The verifier signing key lives outside the API."""

import asyncio
import hashlib
import json
import logging
import time
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

import jwt
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator
from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.core.config import get_settings
from app.core.crypto import generate_account_api_key
from app.core.database import get_db, get_session_factory
from app.core.money import account_amount_to_usd
from app.core.ws_hub import ws_hub
from app.db.models import BalanceOperation, Deal, ExnessProfile, OpenPositionLive, TradingAccount
from app.modules.balance_ledger.domain import add, money, report_usd
from app.modules.balance_ledger.flags import capture
from app.modules.balance_ledger.history_sync import HistoryEvent
from app.modules.balance_ledger.service import digest, event_payload, record, record_observed_anchor
from app.modules.mt5_monitor.ownership import NATIVE_KEY_ID, native_key, native_server_modes
from app.modules.mt5_monitor.router import vault_key
from app.modules.mt5_monitor.schema_v1 import (
    connections,
    historical_orders,
    permits,
    receipts,
    store_projection,
    version_portfolio,
)
from app.modules.mt5_monitor.vault import unseal

router = APIRouter(tags=["monitor-worker"])


async def financial_commit(db, lane):
    started = time.monotonic_ns()
    await db.commit()
    logging.getLogger(__name__).info(json.dumps({
        "metric": "monitor_db_commit", "lane": lane, "at_ms": time.time_ns() // 1000000,
        "latency_ms": (time.monotonic_ns() - started) / 1000000,
    }))


class Permit(BaseModel):
    sub: UUID
    jti: UUID
    connection_id: UUID
    epoch: int = Field(gt=0)
    iat: int
    exp: int
    scope: Literal[
        "credential", "investor-history", "investor-replay", "investor-live", "diagnostic", "capacity", "progress"
    ]
    capture_digest: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    login: str
    server: str
    company: str | None = None
    gateway_owner: Literal["LEGACY", "NATIVE"] = "LEGACY"
    account_mode: Literal["DEMO", "REAL"] | None = None
    challenge: str | None = None
    credential_claim: UUID | None = None
    investor_verified: StrictBool | None = None


def authorize(headers, scheme, scope, settings):
    if not settings.mt5_monitor_enabled or scheme not in {"https", "wss"}:
        raise HTTPException(403)
    prefix, _, token = headers.get("authorization", "").partition(" ")
    if prefix != "Bearer" or not token or len(token) > 4096 or not settings.mt5_monitor_installation:
        raise HTTPException(403)
    try:
        assignment = scope in {"credential", "diagnostic", "capacity", "progress"}
        native_assignment = assignment and jwt.get_unverified_header(token).get("kid") == NATIVE_KEY_ID
        if assignment:
            key = native_key(settings) if native_assignment else settings.mt5_monitor_assignment_key
        else:
            key = settings.mt5_monitor_verifier_key
        if not key:
            raise ValueError
        claims = jwt.decode(
            token,
            key,
            algorithms=["EdDSA"],
            issuer=settings.mt5_monitor_installation,
            audience="mt5-monitor-worker",
            options={"require": ["exp", "iat", "sub", "jti", "aud", "iss"]},
        )
        permit = Permit.model_validate(claims)
    except (ValueError, jwt.PyJWTError):
        raise HTTPException(403) from None
    if permit.scope != scope or not 0 < permit.exp - permit.iat <= 120:
        raise HTTPException(403)
    native = permit.gateway_owner == "NATIVE"
    if assignment and native != native_assignment:
        raise HTTPException(403)
    if native and (
        permit.account_mode is None
        or native_server_modes(settings).get(permit.server) != permit.account_mode
        or (not assignment and (
            permit.investor_verified is not True
            or permit.credential_claim is None
            or not permit.company or not permit.capture_digest
            or not permit.challenge or len(permit.challenge) != 64
            or any(ch not in "0123456789abcdef" for ch in permit.challenge)
        ))
    ):
        raise HTTPException(403)
    return permit


async def locked(db, grant):
    row = (
        (await db.execute(select(connections).where(connections.c.id == str(grant.connection_id)).with_for_update()))
        .mappings()
        .one_or_none()
    )
    if (
        not row
        or row["desired"] != "RUNNING"
        or row["epoch"] != grant.epoch
        or row["credential"] is None
        or row["login"] != grant.login
        or row["server"] != grant.server
        or row["gateway_owner"] != grant.gateway_owner
        or row["native_account_mode"] != grant.account_mode
        or (
            grant.gateway_owner == "NATIVE" and grant.scope not in {"credential", "capacity"}
            and (grant.credential_claim is None or row["native_credential_claim"] != str(grant.credential_claim))
        )
        or grant.exp <= time.time()
    ):
        raise HTTPException(403)
    return row


async def claim(db, grant):
    row = await locked(db, grant)
    now = int(time.time())
    if row["lease_expires"] and row["lease_expires"] > now and row["lease_owner"] != str(grant.sub):
        raise HTTPException(409, "Lease held")
    if grant.gateway_owner == "NATIVE" and grant.scope != "credential":
        if row["lease_owner"] != str(grant.sub) or (row["lease_expires"] or 0) <= now:
            raise HTTPException(403)
        binding = row["native_session_binding"]
        if grant.scope == "investor-live" and binding not in {None, grant.challenge}:
            raise HTTPException(403)
        if grant.scope == "investor-replay" and (
            binding != grant.challenge or not row["live_session"]
            or not 0 <= int(time.time() * 1000) - (row["captured_at_ms"] or 0) <= 30000
        ):
            raise HTTPException(403)
    await db.execute(delete(permits).where(permits.c.expires <= now))
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    expires = grant.exp
    if grant.gateway_owner == "NATIVE" and row["lease_owner"] == str(grant.sub):
        expires = max(expires, row["lease_expires"] or 0)
    values = dict(lease_owner=str(grant.sub), lease_expires=expires)
    if grant.scope == "investor-replay" and row["history_paused"]:
        raise HTTPException(409, "History paused")
    if grant.scope != "credential":
        values["live_session" if grant.scope == "investor-live" else "stream_session"] = str(grant.jti)
    else:
        values.update(
            actual="DISCOVERING_BROKER", stream_session=None, live_session=None, native_session_binding=None,
            native_credential_claim=str(grant.jti) if grant.gateway_owner == "NATIVE" else None,
        )
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(**values))
    return row


@router.post("/internal/mt5-monitor/credential", include_in_schema=False)
async def worker_credential(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "credential", settings)
    row = await claim(db, grant)
    envelope = row["credential"]
    if envelope["key_id"] != settings.mt5_monitor_key_id:
        raise HTTPException(503, "Credential key unavailable")
    try:
        password = unseal(
            envelope,
            vault_key(settings),
            installation=settings.mt5_monitor_installation,
            version=row["credential_version"],
            connection=row["id"],
        ).decode()
    except (ValueError, KeyError, InvalidTag, InvalidUnwrap):
        raise HTTPException(503, "Credential unavailable") from None
    await db.commit()
    payload = {"investor_password": password}
    if grant.gateway_owner == "NATIVE":
        payload["credential_claim"] = str(grant.jti)
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@router.post("/internal/mt5-monitor/capacity", status_code=204)
async def waiting_for_capacity(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "capacity", settings)
    row = await locked(db, grant)
    if row["lease_expires"] and row["lease_expires"] > time.time():
        raise HTTPException(409, "Slot already leased")
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(actual="WAITING_CAPACITY"))
    await db.commit()


class BootstrapProgress(BaseModel):
    model_config = ConfigDict(extra="forbid")
    state: Literal["PREPARING_TERMINAL", "CONNECTING_BROKER", "AUTHENTICATING", "INITIALIZING_IPC",
                   "VERIFYING_INVESTOR_ACCESS"]


@router.post("/internal/mt5-monitor/progress", status_code=204)
async def bootstrap_progress(
    body: BootstrapProgress, request: Request, db=Depends(get_db), settings=Depends(get_settings)
):
    grant = authorize(request.headers, request.url.scheme, "progress", settings)
    row = await locked(db, grant)
    previous = {
        "PREPARING_TERMINAL": "DISCOVERING_BROKER", "CONNECTING_BROKER": "PREPARING_TERMINAL",
        "AUTHENTICATING": "CONNECTING_BROKER", "INITIALIZING_IPC": "AUTHENTICATING",
        "VERIFYING_INVESTOR_ACCESS": "INITIALIZING_IPC",
    }
    if row["lease_owner"] != str(grant.sub) or row["actual"] != previous[body.state]:
        raise HTTPException(409)
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(actual=body.state))
    await db.commit()


class Diagnostic(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revoke_unconfirmed_credential: StrictBool = False
    state: Literal[
        "AUTH_FAILED",
        "INVESTOR_ACCESS_UNVERIFIED",
        "IDENTITY_MISMATCH",
        "DISCONNECTED",
        "ERROR",
        "SPOOL_FULL",
        "HISTORY_UNAVAILABLE",
        "MASTER",
        "IPC_HANDSHAKE_FAILED",
        "TERMINAL_CONNECT_FAILED",
        "BROKER_DISCOVERY_FAILED",
        "TERMINAL_BOOTSTRAP_FAILED",
    ]


@router.post("/internal/mt5-monitor/diagnostic", status_code=204)
async def diagnostic(body: Diagnostic, request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "diagnostic", settings)
    row = await locked(db, grant)
    if row["lease_owner"] != str(grant.sub) or (
        grant.gateway_owner == "NATIVE" and (row["lease_expires"] or 0) <= time.time()
    ):
        raise HTTPException(403)
    if body.revoke_unconfirmed_credential and (
        grant.gateway_owner != "NATIVE" or body.state != "INVESTOR_ACCESS_UNVERIFIED"
    ):
        raise HTTPException(403)
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    if body.state in {"SPOOL_FULL", "HISTORY_UNAVAILABLE"}:
        changes = {"history_error": body.state}
    else:
        changes = {"actual": body.state, "live_session": None, "stream_session": None, "native_session_binding": None}
        if grant.gateway_owner == "NATIVE" and body.state == "INVESTOR_ACCESS_UNVERIFIED":
            changes["lease_expires"] = max(row["lease_expires"], grant.exp)
            await db.execute(delete(permits).where(permits.c.expires <= int(time.time())))
    if body.revoke_unconfirmed_credential:
        changes.update(
            credential=None, lease_owner=None, lease_expires=None, native_credential_claim=None,
            epoch=row["epoch"] + 1,
        )
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(**changes))
    await db.commit()


class Position(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    ticket: int = Field(gt=0, lt=2**63)
    type: Literal[0, 1]
    magic: int
    symbol: str = Field(min_length=1, max_length=32)
    volume: float = Field(gt=0)
    price_open: float
    price_current: float
    sl: float
    tp: float
    swap: float
    profit: float
    time: int = Field(ge=0)
    comment: str = Field(max_length=255)


class PendingOrder(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    ticket: int = Field(gt=0)
    symbol: str = Field(min_length=1, max_length=64)
    type: int = Field(ge=0)
    state: int = Field(ge=0)
    price_open: float
    volume_current: float = Field(ge=0)
    time_expiration: int = Field(ge=0)


class LiveSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["account.state"]
    connection_id: UUID
    epoch: int = Field(gt=0)
    captured_at_ms: int = Field(gt=0)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    leverage: int = Field(ge=0)
    is_demo: bool
    balance: str
    equity: str
    credit: str
    profit: str
    margin: str
    margin_free: str
    margin_level: str
    positions: list[Position] = Field(max_length=4096)
    orders: list[PendingOrder] = Field(max_length=4096)

    @field_validator("balance", "equity", "credit", "profit", "margin", "margin_free", "margin_level")
    @classmethod
    def exact_amount(cls, value):
        money(value)
        return value


async def accept_snapshot(db, grant, snapshot, settings):
    row = await locked(db, grant)
    if (
        grant.scope != "investor-live"
        or row["live_session"] != str(grant.jti)
        or row["lease_owner"] != str(grant.sub)
        or snapshot.connection_id != grant.connection_id
        or snapshot.epoch != grant.epoch
        or grant.gateway_owner == "NATIVE" and (
            snapshot.is_demo != (grant.account_mode == "DEMO")
            or row["native_session_binding"] not in {None, grant.challenge}
        )
    ):
        raise HTTPException(403)
    age = int(time.time() * 1000) - snapshot.captured_at_ms
    if not 0 <= age <= 30000 or snapshot.captured_at_ms <= (row["captured_at_ms"] or 0):
        raise HTTPException(409, "Stale account snapshot")
    if settings.mt5_monitor_companies and settings.mt5_monitor_companies.get(row["server"]) != grant.company:
        raise HTTPException(409, "Broker company mismatch")
    profile_id = settings.mt5_monitor_profile_by_server.get(row["server"], settings.mt5_monitor_profile_id)
    profile = await db.scalar(
        select(ExnessProfile)
        .where(ExnessProfile.id == profile_id, ExnessProfile.is_archived.is_(False))
        .with_for_update()
    )
    if profile is None:
        raise HTTPException(409, "Exness profile unavailable")
    account = await db.scalar(
        select(TradingAccount)
        .where(TradingAccount.mt5_login == row["login"], TradingAccount.mt5_server == row["server"])
        .with_for_update()
    )
    if account is None:
        if row["account_id"]:
            raise HTTPException(409, "Canonical account was removed")
        _, _, digest_key = generate_account_api_key()
        account = TradingAccount(
            profile_id=profile.id,
            platform="MT5",
            name=row["name"],
            mt5_login=row["login"],
            mt5_server=row["server"],
            currency=snapshot.currency,
            is_demo=snapshot.is_demo,
            currency_divisor=100 if snapshot.currency == "USC" else 1,
            account_type="STANDARD_CENT" if snapshot.currency == "USC" else "UNKNOWN",
            api_key_prefix="monitor-only",
            api_key_hash=digest_key,
        )
        db.add(account)
        await db.flush()
    if (
        account.profile_id != profile.id
        or account.platform != "MT5"
        or account.currency != snapshot.currency
        or account.is_demo != snapshot.is_demo
        or row["account_id"] not in {None, account.id}
    ):
        raise HTTPException(409, "Account identity conflict")
    # The locked connection and authenticated snapshot establish this first account binding.
    if capture(account.id) or (account.api_key_prefix == "monitor-only" and settings.balance_ledger_enabled):
        from app.modules.ingest.router import LedgerSnapshot

        observation = LedgerSnapshot(
            reference=f"mt5-monitor/{row['id']}/{snapshot.captured_at_ms}",
            time_msc=snapshot.captured_at_ms,
            balance=snapshot.balance,
            equity=snapshot.equity,
            credit=snapshot.credit,
        )
        await record_observed_anchor(db, account, observation)
    bridge_owner = account.api_key_prefix != "monitor-only" and row["source_override"] != "MT5_MONITORING"
    bridge_seen = account.last_seen_at
    if bridge_seen is not None and bridge_seen.tzinfo is None:
        bridge_seen = bridge_seen.replace(tzinfo=UTC)
    bridge_stale = bridge_seen is None or snapshot.captured_at_ms - bridge_seen.timestamp() * 1000 > 30000
    promoting = row["pending_source"] == "MT5_MONITORING" or (
        row["pending_source"] is None and bridge_owner and bridge_stale
    )
    if promoting and bridge_seen and snapshot.captured_at_ms < bridge_seen.timestamp() * 1000:
        raise HTTPException(409, "Older than authoritative snapshot")
    primary = ("MT5_MONITORING" if promoting else row["source_override"]) or (
        "MT5_MONITORING" if account.api_key_prefix == "monitor-only" else "TRADING_BRIDGE"
    )
    if primary == "MT5_MONITORING":
        account.last_seen_at = datetime.fromtimestamp(snapshot.captured_at_ms / 1000, UTC)
        account.last_heartbeat_at = account.last_seen_at
        account.terminal_connected = True
        account.last_balance = float(snapshot.balance)
        account.last_equity = float(snapshot.equity)
        account.last_margin_level = float(snapshot.margin_level)
        account.last_floating_pnl = float(snapshot.profit)
        account.leverage = snapshot.leverage
        await db.execute(delete(OpenPositionLive).where(OpenPositionLive.account_id == account.id))
        for position in snapshot.positions:
            db.add(
                OpenPositionLive(
                    account_id=account.id,
                    position_ticket=position.ticket,
                    magic_number=position.magic,
                    symbol=position.symbol,
                    side="BUY" if position.type == 0 else "SELL",
                    volume=position.volume,
                    open_price=position.price_open,
                    current_price=position.price_current,
                    sl=position.sl,
                    tp=position.tp,
                    swap=position.swap,
                    profit=position.profit,
                    open_time=position.time,
                    comment=position.comment,
                    profit_usd=account_amount_to_usd(
                        position.profit + position.swap, account.currency, account.currency_divisor, decimals=4
                    ),
                )
            )
    await db.execute(
        update(connections)
        .where(connections.c.id == row["id"])
        .values(
            account_id=account.id,
            **({"source_override": primary, "pending_source": None, "source_epoch": row["source_epoch"] + 1}
               if promoting else {}),
            snapshot=snapshot.model_dump(mode="json"),
            actual="LIVE" if row["history_until"] is not None or row["history_paused"] else "SYNCING_HISTORY",
            captured_at_ms=snapshot.captured_at_ms,
            native_session_binding=grant.challenge if grant.gateway_owner == "NATIVE" else None,
        )
    )
    await db.flush()
    if primary == "MT5_MONITORING":
        stamp = datetime.fromtimestamp(snapshot.captured_at_ms / 1000, UTC)
        portfolio = await version_portfolio(db, datetime.now(UTC))
        positions = [
            {
                "account_id": account.id,
                "position_ticket": p.ticket,
                "ticket": p.ticket,
                "magic_number": p.magic,
                "symbol": p.symbol,
                "side": "BUY" if p.type == 0 else "SELL",
                "volume": p.volume,
                "open_price": p.price_open,
                "current_price": p.price_current,
                "sl": p.sl,
                "tp": p.tp,
                "profit": p.profit,
                "profit_usd": account_amount_to_usd(
                    p.profit + p.swap, account.currency, account.currency_divisor, decimals=4
                ),
                "swap": p.swap,
                "open_time": p.time,
            }
            for p in snapshot.positions
        ]
        payload = {
            "account_id": account.id,
            "account_name": account.name,
            "is_demo": account.is_demo,
            "currency": account.currency,
            "terminal_connected": True,
            "ts": stamp.isoformat(),
            "portfolio": portfolio,
            "positions": positions,
            "pending_orders": [dict(order.model_dump(), ticket_key=str(order.ticket)) for order in snapshot.orders],
            "open_count": len(positions),
            "source": "MT5_MONITORING",
            "source_epoch": row["source_epoch"] + int(promoting),
            "margin_level": float(snapshot.margin_level),
            "margin_usd": account_amount_to_usd(snapshot.margin, account.currency, account.currency_divisor),
            "free_margin_usd": account_amount_to_usd(snapshot.margin_free, account.currency, account.currency_divisor),
            "balance_usd": account_amount_to_usd(snapshot.balance, account.currency, account.currency_divisor),
            "equity_usd": account_amount_to_usd(snapshot.equity, account.currency, account.currency_divisor),
            "floating_pnl_usd": account_amount_to_usd(snapshot.profit, account.currency, account.currency_divisor),
        }
        await store_projection(db, account.id, payload)
    await financial_commit(db, "live")
    if primary == "MT5_MONITORING":
        await ws_hub.broadcast("account_update", payload)
        await ws_hub.broadcast(
            "positions_update",
            {"account_id": account.id, "positions": positions, "financial_cursor": payload["financial_cursor"]},
        )
    await ws_hub.broadcast_entity_changed("account", "updated", account.id, {"id": account.id})
    return {"type": "state.accepted", "captured_at_ms": snapshot.captured_at_ms}


class MonitorDeal(HistoryEvent):
    volume: str | None = None
    price: str | None = None
    comment: str = Field(default="", max_length=255)
    reason: int | None = None

    @field_validator("volume", "price")
    @classmethod
    def validate_observed_decimal(cls, value):
        if value is not None:
            money(value)
        return value


async def project_history(db, account, item):
    # Older envelopes may have ledger evidence without execution fields.
    common = dict(
        account_id=account.id,
        mt5_deal_ticket=item.mt5_deal_ticket,
        time_msc=item.time_msc,
        account_name_snapshot=account.name,
        mt5_login_snapshot=account.mt5_login,
        currency_snapshot=account.currency,
        currency_divisor_snapshot=account.currency_divisor,
        comment=item.comment,
    )
    components = item.ledger_components.model_dump()
    if item.deal_type in (0, 1):
        if item.volume is None or item.price is None or any(v is None for v in components.values()):
            return
        if await db.scalar(
            select(Deal.id).where(Deal.account_id == account.id, Deal.mt5_deal_ticket == item.mt5_deal_ticket)
        ):
            return
        native = {k: money(v) for k, v in components.items()}
        net = add(add(native["profit"], native["swap"]), add(native["commission"], native["fee"]))
        db.add(
            Deal(
                **common,
                order_ticket=item.order_ticket,
                position_id=item.position_id,
                magic_number=item.magic_number,
                symbol=item.symbol,
                entry_type=item.entry_type,
                deal_type=item.deal_type,
                volume=float(item.volume),
                price=float(item.price),
                **{k: float(v) for k, v in native.items()},
                net_profit=float(net),
                net_profit_usd=report_usd(net, account.currency, item.time_msc),
                tags=[f"mt5-reason:{item.reason}"] if item.reason is not None else [],
            )
        )
    elif components["profit"] is not None:
        from app.modules.ingest.router import BALANCE_DEAL_TYPES, _classify_balance_op

        if item.deal_type not in BALANCE_DEAL_TYPES:
            return

        if await db.scalar(
            select(BalanceOperation.id).where(
                BalanceOperation.account_id == account.id, BalanceOperation.mt5_deal_ticket == item.mt5_deal_ticket
            )
        ):
            return
        amount = money(components["profit"])
        db.add(
            BalanceOperation(
                **common,
                op_kind=_classify_balance_op(float(amount), item.comment, item.deal_type),
                amount=float(amount),
                amount_usd=report_usd(amount, account.currency, item.time_msc),
            )
        )


class HistoricalOrder(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ticket: int = Field(gt=0, lt=2**63)
    time_done_msc: int = Field(gt=0)
    details: dict[str, str | int | float | None] = Field(max_length=64)


class Batch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal[1]
    type: Literal["deals.batch"]
    connection_id: UUID
    epoch: int = Field(gt=0)
    seq: int = Field(gt=0, lt=2**63)
    event_id: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,64}$")
    events: list[MonitorDeal] = Field(max_length=256)
    orders: list[HistoricalOrder] = Field(default_factory=list, max_length=128)
    window_start: int | None = Field(default=None, ge=0)
    window_end: int | None = Field(default=None, ge=1)
    complete: bool = False


async def watermark(db, grant):
    return (
        await db.scalar(
            select(func.max(receipts.c.seq)).where(
                receipts.c.connection_id == str(grant.connection_id), receipts.c.epoch == grant.epoch
            )
        )
        or 0
    )


def history_page(wire, grant, settings):
    """Verify retained capture evidence independently of the current transport lease."""
    if not isinstance(wire, dict):
        raise HTTPException(403)
    frame = dict(wire)
    token = frame.pop("capture_proof", None)
    manifest = frame.pop("manifest", None)
    index = frame.pop("page_index", None)
    try:
        if not isinstance(token, str) or len(token) > 4096:
            raise ValueError
        claims = jwt.decode(
            token,
            settings.mt5_monitor_verifier_key,
            algorithms=["EdDSA"],
            issuer=settings.mt5_monitor_installation,
            audience="mt5-monitor-worker",
            # Historical signatures survive lost ACKs. The socket grant expires normally.
            options={"verify_exp": False, "require": ["iat", "exp", "jti", "challenge", "capture_digest"]},
        )
        expected = {
            "scope": "investor-history",
            "connection_id": str(grant.connection_id),
            "epoch": grant.epoch,
            "login": grant.login,
            "server": grant.server,
            "company": grant.company,
        }
        if not grant.company or any(claims.get(k) != v for k, v in expected.items()):
            raise ValueError
        if grant.gateway_owner == "NATIVE":
            # Durable capture retains the old signed worker, credential and
            # broker binding. accept_batch separately fences the current socket.
            binding = claims["challenge"]
            if (
                claims.get("gateway_owner") != "NATIVE" or claims.get("account_mode") != grant.account_mode
                or claims.get("investor_verified") is not True
                or not isinstance(binding, str) or len(binding) != 64
                or any(ch not in "0123456789abcdef" for ch in binding)
            ):
                raise ValueError
            UUID(claims["sub"])
            UUID(claims["credential_claim"])
        elif claims["sub"] != str(grant.sub) or claims.get("gateway_owner", "LEGACY") != "LEGACY":
            raise ValueError
        if not isinstance(manifest, dict) or manifest.get("format") != "history-pages-v1":
            raise ValueError
        if claims["capture_digest"] != digest(manifest) or not 0 < claims["exp"] - claims["iat"] <= 120:
            raise ValueError
        age = claims["iat"] * 1000 - manifest["captured_at_ms"]
        if not -999 <= age <= 30000:
            raise ValueError
        hashes = manifest["pages"]
        if not isinstance(hashes, list) or type(index) is not int or not 0 <= index < len(hashes):
            raise ValueError
        page = {k: frame[k] for k in ("events", "orders", "window_start", "window_end", "complete")}
        if hashes[index] != digest(page) or page["complete"] is not (index + 1 == len(hashes)):
            raise ValueError

        def receipt_id(number):
            return hashlib.sha256(f"{token}:{number}".encode()).hexdigest()

        if frame["event_id"] != receipt_id(index):
            raise ValueError
        return Batch.model_validate(frame), receipt_id(index - 1) if index else None
    except (ValueError, KeyError, TypeError, jwt.PyJWTError):
        raise HTTPException(403, "Invalid history capture evidence") from None


async def accept_batch(db, grant, wire, settings):
    batch, preceding_receipt = history_page(wire, grant, settings)
    row = await locked(db, grant)
    if (
        grant.scope != "investor-replay"
        or row["history_paused"]
        or row["stream_session"] != str(grant.jti)
        or row["lease_owner"] != str(grant.sub)
        or batch.connection_id != grant.connection_id
        or batch.epoch != grant.epoch
        or grant.gateway_owner == "NATIVE" and row["native_session_binding"] != grant.challenge
    ):
        raise HTTPException(403)
    account = await db.scalar(
        select(TradingAccount)
        .where(
            TradingAccount.mt5_server == row["server"],
            TradingAccount.mt5_login == row["login"],
            TradingAccount.profile_id
            == settings.mt5_monitor_profile_by_server.get(row["server"], settings.mt5_monitor_profile_id),
            TradingAccount.platform == "MT5",
        )
        .with_for_update()
    )
    if (
        not account
        or row["account_id"] != account.id
        or not (capture(account.id) or (account.api_key_prefix == "monitor-only" and settings.balance_ledger_enabled))
    ):
        raise HTTPException(409, "Canonical account unavailable")
    if (
        batch.window_start is not None
        or batch.window_end is not None
        or batch.complete
        or batch.orders
        or not batch.events
    ):
        if (
            batch.window_start is None
            or batch.window_end is None
            or not 0 < batch.window_end - batch.window_start <= 86400
            or batch.window_end > time.time() + 1
            or (not batch.events and not batch.orders and not batch.complete)
            or any(
                not batch.window_start * 1000 <= order.time_done_msc < batch.window_end * 1000 for order in batch.orders
            )
            or any(not batch.window_start * 1000 <= event.time_msc < batch.window_end * 1000 for event in batch.events)
        ):
            raise HTTPException(422, "Invalid history interval")
        if ((row["history_until"] is not None and batch.window_start > row["history_until"])
                or (row["history_from"] is not None and batch.window_end < row["history_from"])):
            raise HTTPException(409, "History interval gap")
    checksum = digest(batch.model_dump(mode="json"))
    fields = dict(connection_id=row["id"], epoch=grant.epoch, seq=batch.seq, event_id=batch.event_id)
    table = receipts.c
    previous = (
        (
            await db.execute(
                select(receipts).where(
                    table.connection_id == row["id"], table.epoch == grant.epoch, table.seq == batch.seq
                )
            )
        )
        .mappings()
        .one_or_none()
    )
    if previous:
        if previous["digest"] != checksum:
            raise HTTPException(409, "Replay conflict")
    else:
        if batch.seq != await watermark(db, grant) + 1:
            logging.getLogger(__name__).warning('{"metric":"monitor_alert","reason":"sequence_gap"}')
            raise HTTPException(409, "Sequence gap")
        if preceding_receipt is not None and not await db.scalar(
            select(table.seq).where(
                table.connection_id == row["id"],
                table.epoch == grant.epoch,
                table.seq == batch.seq - 1,
                table.event_id == preceding_receipt,
            )
        ):
            raise HTTPException(409, "History page gap")
        for item in batch.events:
            await record(db, account, event_payload(item), origin="mt5-monitor", reference=str(item.mt5_deal_ticket))
            await project_history(db, account, item)
        for order in batch.orders:
            match = (historical_orders.c.account_id == account.id, historical_orders.c.ticket == order.ticket)
            values = dict(time_done_msc=order.time_done_msc, details=order.details)
            existing = await db.execute(update(historical_orders).where(*match).values(**values))
            if existing.rowcount == 0:
                await db.execute(insert(historical_orders).values(account_id=account.id, ticket=order.ticket, **values))
        if batch.complete:
            await db.execute(
                update(connections)
                .where(connections.c.id == row["id"])
                .values(
                    history_error=None,
                    history_until=max(row["history_until"] or 0, batch.window_end),
                    history_from=min(row["history_from"], batch.window_start)
                    if row["history_from"] is not None
                    else batch.window_start,
                )
            )
        await db.execute(insert(receipts).values(**fields, digest=checksum))
        await db.execute(update(connections).where(connections.c.id == row["id"]).values(account_id=account.id))
    await financial_commit(db, "replay" if previous else "backfill")
    return {"type": "ack", **fields}


@router.websocket("/ws/account-monitor")
async def ingest(socket: WebSocket, settings=Depends(get_settings)):
    try:
        scope = socket.headers.get("x-monitor-scope", "investor-replay")
        if scope not in {"investor-replay", "investor-live"}:
            raise HTTPException(403)
        grant = authorize(socket.headers, socket.url.scheme, scope, settings)
        factory = get_session_factory()
        async with factory() as db:
            await claim(db, grant)
            cursor = await watermark(db, grant)
            await db.commit()
        await socket.accept()
        await socket.send_json({"type": "resume", "epoch": grant.epoch, "seq": cursor})
        while grant.exp > time.time():
            async with asyncio.timeout(min(30, max(0, grant.exp - time.time()))):
                message = await socket.receive_text()
            if len(message.encode()) > 262144:
                await socket.close(code=1009)
                return
            async with factory() as db:
                if scope == "investor-live":
                    wire = json.loads(message)
                    if isinstance(wire, dict) and wire.get("type") == "session.renew":
                        renewed = authorize(
                            {"authorization": "Bearer " + str(wire.get("permit", ""))},
                            socket.url.scheme,
                            scope,
                            settings,
                        )
                        if (renewed.connection_id, renewed.sub, renewed.epoch) != (
                            grant.connection_id,
                            grant.sub,
                            grant.epoch,
                        ):
                            raise HTTPException(403)
                        await claim(db, renewed)
                        await db.commit()
                        grant = renewed
                        await socket.send_json({"type": "renewed", "epoch": grant.epoch})
                        continue
                    if not isinstance(wire, dict) or grant.capture_digest != digest(
                        {k: v for k, v in wire.items() if k not in {"connection_id", "epoch"}}
                    ):
                        raise HTTPException(403)
                    ack = await accept_snapshot(db, grant, LiveSnapshot.model_validate(wire), settings)
                else:
                    ack = await accept_batch(db, grant, json.loads(message), settings)
            await socket.send_json(ack)
        await socket.close(code=1008)
    except WebSocketDisconnect:
        return
    except (TimeoutError, ValidationError, HTTPException, SQLAlchemyError, ValueError):
        await socket.close(code=1008)
