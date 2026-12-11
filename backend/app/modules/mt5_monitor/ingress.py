"""Financial history transport for attested workers. The verifier signing key lives outside the API."""

import asyncio
import hashlib
import json
import logging
import time
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from uuid import UUID

import jwt
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.keywrap import InvalidUnwrap
from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator, model_validator
from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from app.core.config import get_settings
from app.core.database import get_db, get_session_factory
from app.core.deps import record_audit
from app.core.money import account_amount_to_usd
from app.core.symbols import broker_symbol_key
from app.core.ws_hub import ws_hub
from app.db.models import BalanceOperation, Deal, EquitySnapshot, ExnessProfile, OpenPositionLive, TradingAccount
from app.modules.accounts.identity import find_mt5_account, mt5_server_identity, new_monitor_account
from app.modules.balance_ledger.domain import add, money, report_usd
from app.modules.balance_ledger.flags import capture
from app.modules.balance_ledger.history_sync import HistoryEvent
from app.modules.balance_ledger.schema_v1 import events as ledger_events
from app.modules.balance_ledger.service import digest, event_payload, lock_account, record, record_observed_anchor
from app.modules.mt5_monitor import history_export, wss_admission
from app.modules.mt5_monitor.broker_directory import (
    DirectoryDiscovery,
    native_policy,
    refresh_endpoints,
    serialize_updates,
    server_names,
)
from app.modules.mt5_monitor.ownership import (
    NATIVE_KEY_ID,
    TRUSTED_DEMO_KEY_ID,
    TRUSTED_REAL_KEY_ID,
    WSS_KEY_ID,
    allows_real_observation,
    native_key,
    trusted_demo_key,
    trusted_real_key,
    wss_key,
)
from app.modules.mt5_monitor.router import secret_body, vault_key
from app.modules.mt5_monitor.schema_v1 import (
    connections,
    directory_candidates,
    historical_orders,
    native_reports,
    native_wss_admissions,
    native_wss_observations,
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
        "credential", "investor-history", "investor-replay", "investor-live", "diagnostic", "capacity", "progress",
        "heartbeat", "session-report", "directory-candidates", "history-export", "wss-observation",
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
    trust_id: UUID | None = None
    canonical_account_id: UUID | None = None
    trusted_demo: bool = False
    trusted_real: bool = False


def authorize(headers, scheme, scope, settings):
    if not settings.mt5_monitor_enabled or scheme not in {"https", "wss"}:
        raise HTTPException(403)
    prefix, _, token = headers.get("authorization", "").partition(" ")
    if prefix != "Bearer" or not token or len(token) > 4096 or not settings.mt5_monitor_installation:
        raise HTTPException(403)
    try:
        assignment = scope in {
            "credential", "diagnostic", "capacity", "progress", "heartbeat", "session-report",
            "directory-candidates", "history-export",
        }
        kid = jwt.get_unverified_header(token).get("kid")
        native_assignment = assignment and kid == NATIVE_KEY_ID
        is_trusted = not assignment and kid == TRUSTED_DEMO_KEY_ID
        is_real_pilot = not assignment and kid == TRUSTED_REAL_KEY_ID
        is_wss = not assignment and kid in {WSS_KEY_ID, TRUSTED_DEMO_KEY_ID, TRUSTED_REAL_KEY_ID}
        if assignment:
            key = native_key(settings) if native_assignment else settings.mt5_monitor_assignment_key
        elif is_trusted:
            key = trusted_demo_key(settings)
        elif is_real_pilot:
            key = trusted_real_key(settings)
        else:
            key = wss_key(settings) if is_wss else settings.mt5_monitor_verifier_key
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
        permit = Permit.model_validate({**claims, "trusted_demo": is_trusted, "trusted_real": is_real_pilot})
    except (ValueError, jwt.PyJWTError):
        raise HTTPException(403) from None
    if (permit.scope != scope or not 0 < permit.exp - permit.iat <= 120
            or is_wss != (permit.trust_id is not None) or scope == "wss-observation" and not is_wss
            or is_trusted and (permit.account_mode != "DEMO" or scope not in {
                "wss-observation", "investor-live", "investor-replay",
            })
            or is_real_pilot != (permit.canonical_account_id is not None)
            or is_real_pilot and (permit.account_mode != "REAL" or permit.exp - permit.iat > 30
                                  or scope not in {"wss-observation", "investor-live", "investor-replay"})):
        raise HTTPException(403)
    native = permit.gateway_owner == "NATIVE"
    if assignment and native != native_assignment:
        raise HTTPException(403)
    if scope in {"heartbeat", "session-report", "directory-candidates", "history-export"} and not native:
        raise HTTPException(403)
    if native and (
        permit.account_mode is None
        or native_key(settings) is None
        or permit.account_mode == "REAL" and not (
            allows_real_observation(settings) if is_wss or assignment else settings.mt5_monitor_native_real_enabled
        )
        or (not assignment and (
            not (is_wss or settings.mt5_monitor_native_financial_enabled)
            or permit.investor_verified is not True
            or permit.credential_claim is None
            or not permit.company or not permit.capture_digest
            or not permit.challenge or len(permit.challenge) != 64
            or any(ch not in "0123456789abcdef" for ch in permit.challenge)
        ))
    ) or is_wss and not native:
        raise HTTPException(403)
    return permit


async def locked(db, grant, settings):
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
    if grant.gateway_owner == "NATIVE":
        policy = await native_policy(db, settings, grant.server, grant.account_mode)
        if (policy is None
                or (grant.trust_id or grant.scope.startswith("investor-")) and grant.company != policy["company"]):
            raise HTTPException(403)
        if grant.scope not in {"credential", "capacity"}:
            if row["lease_owner"] != str(grant.sub):
                raise HTTPException(403)
            if (row["lease_expires"] or 0) <= time.time():
                raise HTTPException(410, "Native lease expired")
        row = dict(row, directory_profile_id=policy["profile_id"], directory_aliases=policy["aliases"])
        financial = grant.trust_id or grant.scope.startswith("investor-")
        if financial or grant.scope in {"credential", "capacity"}:
            record = await wss_admission.get_admission(db, row["id"])
            method = record["profile"].get("method") if record else None
            trusted = method == wss_admission.TRUSTED_DEMO
            real = method == wss_admission.TRUSTED_REAL
            if financial and (trusted != grant.trusted_demo or real != grant.trusted_real):
                raise HTTPException(403, "Financial admission method differs")
            if trusted:
                current = wss_admission.trusted_demo_profile(settings, grant.server, grant.account_mode, policy)
                if record["revoked_reason"] is not None or not wss_admission.matches_trusted_policy(
                    record["profile"], current,
                ):
                    raise HTTPException(403, "Trusted DEMO profile unavailable")
                row["trusted_demo_policy"] = current
            if real:
                current = wss_admission.trusted_real_profile(settings, row, policy)
                if (record["revoked_reason"] is not None or row["account_id"] != record["profile"]["account_id"]
                        or financial and row["account_id"] != str(grant.canonical_account_id)
                        or not wss_admission.matches_real_policy(record["profile"], current, settings)):
                    raise HTTPException(403, "Trusted REAL Pilot policy unavailable")
                row["trusted_real_policy"] = current
            elif (grant.scope in {"credential", "capacity"} and grant.account_mode == "REAL"
                  and not settings.mt5_monitor_native_real_enabled and wss_key(settings) is None):
                raise HTTPException(403, "REAL assignment unavailable")
        if grant.trust_id:
            admission = wss_admission.directory_admission(record)
            if (admission is None or admission["id"] != str(grant.trust_id)
                    or not grant.trusted_real and admission["approved"] == (grant.scope == "wss-observation")
                    or grant.trusted_real and grant.scope != "wss-observation" and (
                        not admission["approved"] or row["native_session_binding"] != grant.challenge
                        or not admission["live_ready"]
                        or grant.scope == "investor-replay" and not admission["history_ready"]
                    )):
                raise HTTPException(403, "Native WSS financial admission required")
            row["wss_admission"] = admission
    return row


async def claim(db, grant, settings=None):
    row = await locked(db, grant, settings if settings is not None else get_settings())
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
            actual="AUTHENTICATING" if grant.gateway_owner == "NATIVE" else "DISCOVERING_BROKER",
            stream_session=None, live_session=None, native_session_binding=None,
            native_credential_claim=str(grant.jti) if grant.gateway_owner == "NATIVE" else None,
        )
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(**values))
    return row


@router.post("/internal/mt5-monitor/credential", include_in_schema=False)
async def worker_credential(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "credential", settings)
    row = await claim(db, grant, settings)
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
    row = await locked(db, grant, settings)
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
    row = await locked(db, grant, settings)
    previous = {
        "PREPARING_TERMINAL": "DISCOVERING_BROKER", "CONNECTING_BROKER": "PREPARING_TERMINAL",
        "AUTHENTICATING": "CONNECTING_BROKER", "INITIALIZING_IPC": "AUTHENTICATING",
        "VERIFYING_INVESTOR_ACCESS": "INITIALIZING_IPC",
    }
    if grant.gateway_owner == "NATIVE":
        allowed = body.state == "VERIFYING_INVESTOR_ACCESS" and row["actual"] == "AUTHENTICATING"
    else:
        allowed = row["actual"] == previous[body.state]
    if row["lease_owner"] != str(grant.sub) or not allowed:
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
        "HISTORY_GAP",
        "MASTER",
        "IPC_HANDSHAKE_FAILED",
        "TERMINAL_CONNECT_FAILED",
        "BROKER_DISCOVERY_FAILED",
        "TERMINAL_BOOTSTRAP_FAILED",
        "BROKER_AUTH_FAILED",
        "BROKER_DISCONNECTED",
        "BROKER_TIMEOUT",
        "PROTOCOL_ERROR",
        "FINANCIAL_DATA_UNAVAILABLE",
        "DIAGNOSTIC_OBSERVATION",
        "INTEGRITY_FAILURE",
    ]


async def invalidate_wss_admission(db, row, reason, *, tickets=()):
    revoked = await db.scalar(update(native_wss_admissions).where(
        native_wss_admissions.c.connection_id == row["id"],
        native_wss_admissions.c.revoked_reason.is_(None),
    ).values(revoked_reason=reason).returning(native_wss_admissions.c.admission_id))
    if revoked is None:
        return None
    admission = await wss_admission.get_admission(db, row["id"])
    fence = {}
    if admission["profile"].get("method") in {wss_admission.TRUSTED_DEMO, wss_admission.TRUSTED_REAL}:
        fence = {"epoch": row["epoch"] + 1, "lease_owner": None, "lease_expires": None,
                 "native_credential_claim": None}
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(
        actual="INTEGRITY_FAILURE", live_session=None, stream_session=None, native_session_binding=None,
        captured_at_ms=None, snapshot=None, **fence,
    ))
    await record_audit(
        db, action="monitor.wss_admission.revoke", resource_type="monitor_connection", resource_id=row["id"],
        details={"admission_id": revoked, "reason": reason, **({"tickets": list(tickets)} if tickets else {})},
    )
    if row["account_id"] is None:
        return None
    account = await db.scalar(select(TradingAccount).where(TradingAccount.id == row["account_id"]).with_for_update())
    if account is None or (row["source_override"] or (
        "MT5_MONITORING" if account.api_key_prefix == "monitor-only" else "TRADING_BRIDGE"
    )) != "MT5_MONITORING":
        return None
    account.terminal_connected = False
    await db.execute(delete(OpenPositionLive).where(OpenPositionLive.account_id == account.id))
    await db.flush()
    now = datetime.now(UTC)
    payload = {
        "account_id": account.id, "account_name": account.name, "is_demo": account.is_demo,
        "currency": account.currency, "ts": now.isoformat(), "source": "MT5_MONITORING",
        "terminal_connected": False, "positions": [], "pending_orders": [], "open_count": 0,
        "financial_state": "INTEGRITY_FAILURE", "portfolio": await version_portfolio(db, now),
    }
    await store_projection(db, account.id, payload)
    return payload


async def expire_trusted_real(db, settings):
    ids = (await db.scalars(select(native_wss_admissions.c.connection_id).where(
        native_wss_admissions.c.profile["method"].as_string() == wss_admission.TRUSTED_REAL,
        native_wss_admissions.c.revoked_reason.is_(None),
    ))).all()
    for connection_id in ids:
        row = (await db.execute(select(connections).where(connections.c.id == connection_id)
                                .with_for_update())).mappings().one_or_none()
        if row is None:
            continue
        record = await wss_admission.get_admission(db, connection_id)
        if not record or record["profile"].get("method") != wss_admission.TRUSTED_REAL or record["revoked_reason"]:
            continue
        policy = await native_policy(db, settings, row["server"], "REAL")
        profile = wss_admission.trusted_real_profile(settings, row, policy)
        if row["account_id"] == record["profile"]["account_id"] and wss_admission.matches_real_policy(
            record["profile"], profile, settings,
        ):
            continue
        reason = ("PILOT_PROFILE_EXPIRED" if record["profile"]["expires_at_ms"] <= time.time_ns() // 1_000_000
                  else "PILOT_POLICY_UNAVAILABLE")
        payload = await invalidate_wss_admission(db, row, reason)
        await db.commit()
        if payload:
            await ws_hub.broadcast("account_update", payload)


async def watch_trusted_real(settings):
    while True:
        try:
            async with get_session_factory()() as db:
                await expire_trusted_real(db, settings)
        except SQLAlchemyError:
            logging.getLogger(__name__).warning("Trusted REAL policy reconciliation unavailable")
        await asyncio.sleep(2)


@router.post("/internal/mt5-monitor/diagnostic", status_code=204)
async def diagnostic(body: Diagnostic, request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "diagnostic", settings)
    row = await locked(db, grant, settings)
    admission = await wss_admission.get_admission(db, row["id"]) if grant.gateway_owner == "NATIVE" else None
    real = admission is not None and admission["profile"].get("method") == wss_admission.TRUSTED_REAL
    if real and body.revoke_unconfirmed_credential:
        raise HTTPException(403, "Trusted REAL Pilot Vault is retained")
    if row["lease_owner"] != str(grant.sub):
        raise HTTPException(403)
    if body.state in {"DIAGNOSTIC_OBSERVATION", "INTEGRITY_FAILURE"} and grant.gateway_owner != "NATIVE":
        raise HTTPException(403)
    if body.revoke_unconfirmed_credential and (
        grant.gateway_owner != "NATIVE" or body.state != "INVESTOR_ACCESS_UNVERIFIED"
    ):
        raise HTTPException(403)
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    if body.state in {"SPOOL_FULL", "HISTORY_UNAVAILABLE", "HISTORY_GAP"}:
        changes = {"history_error": "HISTORY_GAP" if row["history_error"] == "HISTORY_GAP" else body.state}
    else:
        changes = {"actual": body.state, "live_session": None, "stream_session": None, "native_session_binding": None}
        if body.state == "DIAGNOSTIC_OBSERVATION" and row["actual"] == "INTEGRITY_FAILURE":
            changes["actual"] = "INTEGRITY_FAILURE"
        if grant.gateway_owner == "NATIVE" and body.state == "INVESTOR_ACCESS_UNVERIFIED":
            changes["lease_expires"] = max(row["lease_expires"], grant.exp)
            await db.execute(delete(permits).where(permits.c.expires <= int(time.time())))
    if body.revoke_unconfirmed_credential:
        changes.update(
            credential=None, lease_owner=None, lease_expires=None, native_credential_claim=None,
            epoch=row["epoch"] + 1,
        )
    if grant.gateway_owner == "NATIVE" and body.state in {
        "AUTH_FAILED", "BROKER_AUTH_FAILED", "INTEGRITY_FAILURE", "IDENTITY_MISMATCH",
    }:
        changes.update(captured_at_ms=None, snapshot=None)
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(**changes))
    payload = None
    failed_pilot = real and (body.state in {"IDENTITY_MISMATCH", "INTEGRITY_FAILURE", "INVESTOR_ACCESS_UNVERIFIED",
                                           "AUTH_FAILED", "BROKER_AUTH_FAILED"}
                             or body.state == "FINANCIAL_DATA_UNAVAILABLE" and row["captured_at_ms"] is not None)
    failed_wss = (body.state in {"INTEGRITY_FAILURE", "IDENTITY_MISMATCH"} and admission
                  and (admission["profile"].get("method") == wss_admission.TRUSTED_DEMO
                       or wss_key(settings) is not None))
    if failed_pilot or failed_wss:
        payload = await invalidate_wss_admission(db, row, body.state)
    await db.commit()
    if payload:
        await ws_hub.broadcast("account_update", payload)


@router.post("/internal/mt5-monitor/heartbeat", status_code=204, include_in_schema=False)
async def heartbeat(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "heartbeat", settings)
    row = await locked(db, grant, settings)
    await db.execute(delete(permits).where(permits.c.expires <= int(time.time())))
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    await db.execute(update(connections).where(connections.c.id == row["id"]).values(
        lease_expires=max(row["lease_expires"], grant.exp),
    ))
    await db.commit()


ReportCount = Annotated[int, Field(ge=0, lt=2**53)]
ReportSecond = Annotated[int, Field(ge=0, le=253402300799)]


class ReportHistoryStatistics(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    capture_ms: ReportCount
    deal_type_counts: list[tuple[Annotated[int, Field(ge=0, lt=32)], Annotated[int, Field(gt=0, lt=2**53)]]] = (
        Field(max_length=32)
    )
    other_deal_types: ReportCount


class ReportHistory(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    requested_from: ReportSecond
    requested_until: ReportSecond
    deals: ReportCount | None
    orders: ReportCount | None
    statistics: ReportHistoryStatistics | None = None

    @model_validator(mode="after")
    def valid_window(self):
        if not 0 < self.requested_until - self.requested_from <= 86400:
            raise ValueError("Invalid history observation window")
        if self.statistics is not None:
            counts = self.statistics.deal_type_counts
            if (len({code for code, _ in counts}) != len(counts)
                    or sum(count for _, count in counts) + self.statistics.other_deal_types != self.deals):
                raise ValueError("Invalid history type counts")
        return self


class ReportAccountExtension(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    groups: Annotated[int, Field(ge=0, le=1024)]
    scalar_bytes: Annotated[int, Field(ge=0, le=16)]
    margin_rules: Annotated[int, Field(ge=0, le=1024)] | None = None
    margin_tiers: Annotated[int, Field(ge=0, le=1024)]
    commission_rules: Annotated[int, Field(ge=0, le=1024)] | None = None
    commission_tiers: Annotated[int, Field(ge=0, le=1024)]


class ReportFrame(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    sequence: ReportCount
    elapsed_ms: ReportCount
    direction: Literal["tx", "rx"]
    command: Annotated[int, Field(ge=0, le=65535)]
    frame_bytes: Annotated[int, Field(ge=0, le=16 << 20)]
    body_bytes: Annotated[int, Field(ge=0, le=16 << 20)]
    requested_reply: bool
    nonzero_status: bool
    heartbeat_echo: bool = False
    system_body_class: Literal["four_byte_zero", "four_byte_nonzero"] | None = None


class NativeSessionReport(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    observed_at_ms: ReportCount
    server_build: Annotated[int, Field(ge=0, le=65535)]
    broker_mode: Literal["DEMO", "REAL", "UNKNOWN"]
    account_kind: Annotated[int, Field(ge=0, le=3)]
    identity_consistent: bool
    investor_marker: bool
    permission_flags: Annotated[int, Field(ge=0, lt=2**32)]
    record_bytes: Annotated[int, Field(ge=0, le=16 << 20)]
    extension_bytes: Annotated[int, Field(ge=0, le=16 << 20)]
    login_reply_bytes: Annotated[int, Field(ge=0, le=16 << 20)]
    login_tail_class: Literal["unavailable", "zero", "matches_request", "differs_from_request"]
    currency: Annotated[str, Field(pattern=r"^[A-Z]{3,8}$")]
    currency_digits: Annotated[int, Field(ge=0, le=8)]
    position_reply_bytes: Annotated[int, Field(ge=0, le=16 << 20)] | None
    history_reply_bytes: Annotated[int, Field(ge=0, le=16 << 20)] | None
    extension_shape: ReportAccountExtension | None
    startup: list[ReportFrame] = Field(max_length=16)
    account_rtt_ms: Annotated[int, Field(ge=0, le=120000)]
    positions: ReportCount | None
    orders: ReportCount | None
    attempts: ReportCount
    reconnects: ReportCount
    authentication_failures: ReportCount
    captures: ReportCount
    history: ReportHistory | None
    nonempty_history: ReportHistory | None = None
    verification_source: Literal[
        "INDEPENDENT_SOURCE_UNCONFIGURED", "INDEPENDENT_SOURCE_CONFIGURED", "WSS_SESSION_TRUST", "TRUSTED_DEMO",
        "TRUSTED_REAL_PILOT",
    ] | None = None
    financial_issue: Literal[
        "MARGIN_RULES_UNVERIFIED", "SYMBOL_UNVERIFIED", "OPEN_COMMISSION_UNVERIFIED",
        "FINANCIAL_QUOTE_UNAVAILABLE", "CURRENCY_CONVERSION_UNAVAILABLE", "HISTORY_ANCHOR_UNAVAILABLE",
    ] | None = None
    # Command, sent, replies, unsolicited (excluding heartbeat), errors, heartbeat echoes.
    commands: list[tuple[Annotated[int, Field(ge=0, le=65535)], ReportCount, ReportCount,
                         ReportCount, ReportCount, ReportCount]] = Field(max_length=64)


@router.post("/internal/mt5-monitor/directory-candidates", status_code=204, include_in_schema=False)
async def publish_candidates(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "directory-candidates", settings)
    report = await secret_body(request, DirectoryDiscovery, max_bytes=65536, expected_digest=grant.capture_digest)
    now = time.time_ns() // 1000000
    if not -5000 <= now - report.observed_at_ms <= 30000:
        raise HTTPException(422, "Invalid directory observation time")
    names = {candidate.server.casefold() for candidate in report.candidates}
    if len(names) != len(report.candidates) or any(
        entry.tls_name not in settings.mt5_monitor_directory_tls_names
        for candidate in report.candidates for entry in candidate.endpoints
    ) or any(
        len({(entry.address, entry.tls_name) for entry in candidate.endpoints}) != len(candidate.endpoints)
        for candidate in report.candidates
    ):
        raise HTTPException(422, "Invalid directory observations")
    await serialize_updates(db)
    saved = await db.execute(update(directory_candidates).where(
        directory_candidates.c.id == 1,
        directory_candidates.c.observed_at_ms < report.observed_at_ms,
    ).values(observed_at_ms=report.observed_at_ms, candidates=report.model_dump(mode="json")["candidates"])
        .returning(directory_candidates.c.id))
    if saved.scalar_one_or_none() is not None and grant.capture_digest is not None:
        await refresh_endpoints(db, settings, report)
    await db.commit()


@router.get("/internal/mt5-monitor/history-export", include_in_schema=False)
async def worker_export_request(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "history-export", settings)
    redis = await history_export.cache()
    row = await locked(db, grant, settings)
    job = await history_export.get_job(redis, row)
    if job and await history_export.get_result(redis, job) is None:
        return JSONResponse({field: job[field] for field in ("job", "from", "until")}, headers=history_export.NO_STORE)
    return JSONResponse(None, headers=history_export.NO_STORE)


@router.post("/internal/mt5-monitor/history-export", status_code=204, include_in_schema=False)
async def worker_export_result(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "history-export", settings)
    result = await secret_body(request, history_export.ExportResult, max_bytes=history_export.MAX_BYTES)
    redis = await history_export.cache()
    row = await locked(db, grant, settings)
    job = await history_export.get_job(redis, row)
    if not job or job["job"] != str(result.job):
        raise HTTPException(409, "History export superseded")
    if any(not job["from"] * 1000 <= deal.time_msc < job["until"] * 1000 for deal in result.deals):
        raise HTTPException(422, "Deal outside history export interval")
    raw = json.dumps({
        "schema": 1, "source": "MT5_WEBTERMINAL", "server": row["server"], "login": row["login"],
        "day_utc": job["day"], "from": job["from"], "until": job["until"], "currency": result.currency,
        "deals": [deal.model_dump() for deal in result.deals],
    }, ensure_ascii=False, separators=(",", ":")).encode()
    if len(raw) > history_export.MAX_BYTES:
        raise HTTPException(413, "History export exceeds size limit")
    encrypted = history_export.encrypt_result(raw, vault_key(settings), job)
    await history_export.save(redis, history_export.result_key(job), encrypted,
                              ttl=max(1, int(job["expires"] - time.time())))


@router.post("/internal/mt5-monitor/session-report", status_code=204, include_in_schema=False)
async def session_report(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "session-report", settings)
    report = await secret_body(request, NativeSessionReport, max_bytes=16384)
    now = time.time_ns() // 1000000
    if (not -5000 <= now - report.observed_at_ms <= 30000
            or report.extension_bytes > report.record_bytes
            or len({command[0] for command in report.commands}) != len(report.commands)
            or report.nonempty_history is not None
            and not (report.nonempty_history.deals or report.nonempty_history.orders)):
        raise HTTPException(422, "Invalid session observation")
    row = await locked(db, grant, settings)
    key = native_reports.c.connection_id == row["id"]
    previous = (await db.execute(select(
        native_reports.c.epoch, native_reports.c.credential_claim, native_reports.c.observed_at_ms,
    ).where(key))).one_or_none()
    values = dict(
        epoch=grant.epoch, credential_claim=str(grant.credential_claim), observed_at_ms=report.observed_at_ms,
        summary=report.model_dump(mode="json", exclude_unset=True),
    )
    if previous is None:
        await db.execute(insert(native_reports).values(connection_id=row["id"], **values))
    elif (previous.epoch, previous.credential_claim) != (grant.epoch, str(grant.credential_claim)) or (
        previous.observed_at_ms < report.observed_at_ms
    ):
        await db.execute(update(native_reports).where(key).values(**values))
    await db.commit()


class Position(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    ticket: int = Field(gt=0, lt=2**63)
    type: Literal[0, 1]
    magic: int | None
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
    sl: float | None = Field(default=None, ge=0)
    tp: float | None = Field(default=None, ge=0)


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
    margin_level: str | None
    positions: list[Position] = Field(max_length=4096)
    orders: list[PendingOrder] = Field(max_length=4096)

    @field_validator("balance", "equity", "credit", "profit", "margin", "margin_free", "margin_level")
    @classmethod
    def exact_amount(cls, value):
        if value is not None:
            money(value)
        return value


class WssObservation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    build: int = Field(gt=0, le=65535)
    currency_digits: int = Field(ge=0, le=8)
    wire_shape: str = Field(pattern=r"^[a-f0-9]{64}$")
    snapshot: dict
    anchor: wss_admission.CaptureAnchor | None = None


class PilotObservation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    captured_at_ms: int = Field(gt=0)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    is_demo: bool


async def bind_real_pilot(db, grant, body, settings):
    snapshot = PilotObservation.model_validate(body.snapshot)
    row = await locked(db, grant, settings)
    await db.execute(delete(permits).where(permits.c.expires <= int(time.time())))
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    profile = row["trusted_real_policy"]
    now = time.time_ns() // 1_000_000
    if not 0 <= now - snapshot.captured_at_ms <= 30000:
        raise HTTPException(409, "Stale Trusted REAL Pilot observation")
    if (
        (body.build, body.wire_shape, body.currency_digits) !=
        (profile.build, profile.wire_shape, profile.currency_digits)
        or snapshot.currency != "USC" or snapshot.is_demo
        or body.anchor != profile.anchor
        or row["native_session_binding"] not in {None, grant.challenge}
    ):
        payload = await invalidate_wss_admission(db, row, "PILOT_SESSION_MISMATCH")
        await db.commit()
        if payload:
            await ws_hub.broadcast("account_update", payload)
        raise HTTPException(409, "Trusted REAL Pilot integrity failure")
    if row["native_session_binding"] is None:
        await db.execute(update(connections).where(connections.c.id == row["id"]).values(
            native_session_binding=grant.challenge, actual="DIAGNOSTIC_OBSERVATION",
        ))
        admission = await wss_admission.get_admission(db, row["id"])
        await db.execute(update(native_wss_admissions).where(native_wss_admissions.c.connection_id == row["id"])
                         .values(profile=dict(admission["profile"], approved_at_ms=now)))
        await record_audit(
            db, action="monitor.trusted_real_pilot.bind", resource_type="monitor_connection", resource_id=row["id"],
            details={"admission_id": str(grant.trust_id), "epoch": grant.epoch, "revision": profile.revision},
        )
    await db.commit()


@router.post("/internal/mt5-monitor/wss-observation", status_code=204, include_in_schema=False)
async def accept_wss_observation(request: Request, db=Depends(get_db), settings=Depends(get_settings)):
    grant = authorize(request.headers, request.url.scheme, "wss-observation", settings)
    body = await secret_body(request, WssObservation, max_bytes=262144)
    if (grant.trusted_demo or grant.trusted_real) != (body.anchor is not None):
        raise HTTPException(403, "WSS observation method differs")
    observation = body.model_dump(by_alias=True, exclude={"anchor"} if body.anchor is None else None)
    if grant.capture_digest != digest(observation):
        raise HTTPException(403, "WSS observation digest differs")
    if grant.trusted_real:
        try:
            await bind_real_pilot(db, grant, body, settings)
        except ValidationError:
            raise HTTPException(422, "Invalid Trusted REAL Pilot observation") from None
        return
    try:
        snapshot = LiveSnapshot.model_validate(
            dict(body.snapshot, connection_id=grant.connection_id, epoch=grant.epoch),
        )
    except ValidationError:
        raise HTTPException(422, "Invalid WSS financial snapshot") from None
    now = time.time_ns() // 1000000
    if not 0 <= now - snapshot.captured_at_ms <= 30000:
        raise HTTPException(409, "Stale WSS observation")
    await serialize_updates(db)
    row = await locked(db, grant, settings)
    try:
        await db.execute(insert(permits).values(jti=str(grant.jti), expires=grant.exp))
    except IntegrityError:
        raise HTTPException(403) from None
    admission = await wss_admission.get_admission(db, grant.connection_id)
    profile = admission["profile"]
    identity_differs = (
        body.currency_digits != profile["currency_digits"] or snapshot.currency != profile["currency"]
            or snapshot.is_demo != (grant.account_mode == "DEMO")
            or (profile["login"], profile["server"]) != (grant.login, grant.server)
    )
    if identity_differs and not grant.trusted_demo:
        raise HTTPException(409, "WSS observation differs from the account profile")
    others = (await db.execute(select(
        native_wss_admissions.c.profile, connections.c.captured_at_ms, connections.c.lease_expires,
        connections.c.desired, connections.c.actual,
    ).join(connections, connections.c.id == native_wss_admissions.c.connection_id).where(
        connections.c.server == grant.server,
        connections.c.native_account_mode == grant.account_mode,
        connections.c.id != row["id"],
        native_wss_admissions.c.revoked_reason.is_(None),
    ))).mappings().all()
    if grant.trusted_demo:
        policy = row["trusted_demo_policy"]
        reason = "DEMO_PROFILE_MISMATCH" if (identity_differs
            or (body.build, body.wire_shape) != (policy.build, policy.wire_shape)) else None
        reason = reason or wss_admission.trusted_anchor_conflict(
            grant.login, body.anchor, policy, [other for other in others if "approved_at_ms" in other["profile"]],
        )
        if reason:
            await invalidate_wss_admission(db, row, reason)
            await db.commit()
            raise HTTPException(409, "Trusted DEMO integrity failure")
        profile = dict(profile, anchor=body.anchor.model_dump(by_alias=True))
    else:
        reason = wss_admission.compare_snapshot(profile, body.snapshot)
        independent_peers = [other for other in others if other["profile"].get("method") not in {
            wss_admission.TRUSTED_DEMO, wss_admission.TRUSTED_REAL,
        }]
        reason = reason or wss_admission.compare_peer_history(profile["anchor"], independent_peers, now)
    if reason:
        key = native_wss_observations.c.connection_id == row["id"]
        values = {
            "epoch": grant.epoch, "credential_claim": str(grant.credential_claim), "lease_owner": str(grant.sub),
            "observed_at_ms": snapshot.captured_at_ms, "build": body.build, "currency_digits": body.currency_digits,
            "binding": grant.challenge, "snapshot": {"admission_reason": reason},
        }
        result = await db.execute(update(native_wss_observations).where(key).values(**values))
        if not result.rowcount:
            await db.execute(insert(native_wss_observations).values(connection_id=row["id"], **values))
    else:
        accepted = {k: v for k, v in profile.items() if k not in {
            "totals", "position_tickets", "order_tickets", "positions", "orders", "expires_at_ms", "captured_at_ms",
        }}
        accepted.update(
            build=body.build, wire_shape=body.wire_shape, approved_at_ms=now, reference_digest=digest(profile),
        )
        await db.execute(update(native_wss_admissions).where(
            native_wss_admissions.c.connection_id == row["id"],
        ).values(profile=accepted))
        await db.execute(update(connections).where(connections.c.id == row["id"]).values(
            actual="PROVISIONING", epoch=row["epoch"] + 1, lease_owner=None, lease_expires=None,
            native_credential_claim=None, native_session_binding=None, live_session=None, stream_session=None,
        ))
        await db.execute(delete(native_wss_observations).where(native_wss_observations.c.connection_id == row["id"]))
        await record_audit(
            db, user_id=profile["operator"], action="monitor.wss_admission.approve",
            resource_type="monitor_connection", resource_id=row["id"],
            details={"admission_id": str(grant.trust_id), "build": body.build, "anchor": profile["anchor"],
                     "method": profile.get("method", "INDEPENDENT")},
        )
    await db.commit()


async def accept_snapshot(db, grant, snapshot, settings):
    # First binding shares the directory lock with account creation and identity edits.
    if await db.scalar(select(connections.c.id).where(
        connections.c.id == str(grant.connection_id), connections.c.account_id.is_(None),
    )):
        await serialize_updates(db)
    row = await locked(db, grant, settings)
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
    if (grant.trust_id and row["wss_admission"]["currency"] != snapshot.currency
            or not grant.trust_id and any(position.magic is None for position in snapshot.positions)):
        raise HTTPException(403, "Snapshot differs from its financial admission")
    if grant.trusted_real:
        assurance = row["trusted_real_policy"].field_assurance
        if (snapshot.positions or snapshot.orders or money(snapshot.margin) != 0 or money(snapshot.profit) != 0
                or money(snapshot.equity) != add(money(snapshot.balance), money(snapshot.credit))
                or money(snapshot.margin_free) != money(snapshot.equity) or snapshot.margin_level is not None
                or assurance.get("margin_level") not in {"PROFILE_RECONCILED", "NOT_APPLICABLE"}):
            payload = await invalidate_wss_admission(db, row, "PILOT_LIVE_PROFILE_MISMATCH")
            await db.commit()
            if payload:
                await ws_hub.broadcast("account_update", payload)
            raise HTTPException(422, "Trusted REAL margin evidence is unavailable")
    elif snapshot.margin_level is None:
        raise HTTPException(422, "Margin level is required by this financial source")
    if (grant.gateway_owner == "LEGACY" and settings.mt5_monitor_companies
            and settings.mt5_monitor_companies.get(row["server"]) != grant.company):
        raise HTTPException(409, "Broker company mismatch")
    profile_id = row.get("directory_profile_id") or settings.mt5_monitor_profile_by_server.get(
        row["server"], settings.mt5_monitor_profile_id,
    )
    profile = await db.scalar(
        select(ExnessProfile)
        .where(ExnessProfile.id == profile_id, ExnessProfile.is_archived.is_(False))
        .with_for_update()
    )
    if profile is None:
        raise HTTPException(409, "Exness profile unavailable")
    active_names = server_names(row["server"], row.get("directory_aliases", ()))
    names = active_names
    if row["account_id"] is None:
        names, reserved_profile = await mt5_server_identity(
            db, settings, row["server"], "DEMO" if snapshot.is_demo else "REAL",
        )
        if reserved_profile and reserved_profile != profile_id:
            raise HTTPException(409, "MT5 server belongs to a different broker profile")
    account = await find_mt5_account(db, row["login"], names, account_id=row["account_id"])
    if account is None:
        if row["account_id"]:
            raise HTTPException(409, "Canonical account was removed")
        account = new_monitor_account(row, profile.id, snapshot.currency, snapshot.is_demo)
        db.add(account)
        await db.flush()
    if (
        account.mt5_server.lower() not in active_names
        or account.profile_id != profile.id
        or account.platform != "MT5"
        or account.is_archived
        or not account.is_active
        or account.currency != snapshot.currency
        or account.is_demo != snapshot.is_demo
        or row["account_id"] not in {None, account.id}
        or grant.trusted_real and (account.currency_divisor != 100 or account.account_type != "STANDARD_CENT")
    ):
        raise HTTPException(409, "Account identity conflict")
    if row["account_id"] is None and await db.scalar(select(connections.c.id).where(
        connections.c.account_id == account.id, connections.c.id != row["id"],
    ).limit(1)):
        raise HTTPException(409, "Canonical account already has a monitoring connection")
    # The locked connection and authenticated snapshot establish this first account binding.
    enrolled = row["native_ledger_enrolled"] or grant.gateway_owner == "NATIVE" or (
        account.api_key_prefix == "monitor-only"
    )
    if capture(account.id) or (enrolled and settings.balance_ledger_enabled):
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
    promoting = not grant.trusted_real and (row["pending_source"] == "MT5_MONITORING" or (
        not grant.trust_id and row["pending_source"] is None and bridge_owner and bridge_stale
    ))
    primary = ("MT5_MONITORING" if promoting else row["source_override"]) or (
        "MT5_MONITORING" if account.api_key_prefix == "monitor-only" else "TRADING_BRIDGE"
    )
    if primary == "MT5_MONITORING":
        stamp = datetime.fromtimestamp(snapshot.captured_at_ms / 1000, UTC)
        if bridge_seen is not None and stamp <= bridge_seen:
            raise HTTPException(409, "Older than authoritative snapshot")
        balance, equity, profit = map(float, (snapshot.balance, snapshot.equity, snapshot.profit))
        margin_level = None if grant.trust_id and not money(snapshot.margin) else float(snapshot.margin_level)
        totals_usd = {
            "balance_usd": account_amount_to_usd(snapshot.balance, account.currency, account.currency_divisor),
            "equity_usd": account_amount_to_usd(snapshot.equity, account.currency, account.currency_divisor),
            "floating_pnl_usd": account_amount_to_usd(snapshot.profit, account.currency, account.currency_divisor),
        }
        changed = promoting or bridge_seen is None or (balance, equity, profit) != (
            account.last_balance, account.last_equity, account.last_floating_pnl,
        )
        if changed or not await db.scalar(select(EquitySnapshot.id).where(
            EquitySnapshot.account_id == account.id, EquitySnapshot.recorded_at > stamp - timedelta(seconds=30),
        ).limit(1)):
            db.add(EquitySnapshot(
                account_id=account.id, **totals_usd, margin_level=margin_level,
                open_positions_count=len(snapshot.positions), recorded_at=stamp,
            ))
        account.last_seen_at = stamp
        account.last_heartbeat_at = stamp
        account.terminal_connected = True
        account.last_balance = balance
        account.last_equity = equity
        if snapshot.margin_level is not None:
            account.last_margin_level = float(snapshot.margin_level)
        account.last_floating_pnl = profit
        account.leverage = snapshot.leverage
        unknown_magic = {position.ticket for position in snapshot.positions if position.magic is None}
        previous = {}
        if unknown_magic:
            previous = {p.position_ticket: p for p in await db.scalars(select(OpenPositionLive).where(
                OpenPositionLive.account_id == account.id, OpenPositionLive.position_ticket.in_(unknown_magic),
            ))}
        await db.execute(delete(OpenPositionLive).where(OpenPositionLive.account_id == account.id))
        positions = []
        for position in snapshot.positions:
            side = "BUY" if position.type == 0 else "SELL"
            attribution = previous.get(position.ticket)
            same_position = attribution is not None and position.time > 0 and (
                broker_symbol_key(attribution.symbol), attribution.side, attribution.open_time,
            ) == (broker_symbol_key(position.symbol), side, position.time)
            fields = dict(
                account_id=account.id, position_ticket=position.ticket,
                magic_number=attribution.magic_number if same_position else position.magic,
                symbol=position.symbol, side=side, volume=position.volume,
                open_price=position.price_open, current_price=position.price_current,
                sl=position.sl, tp=position.tp, swap=position.swap, profit=position.profit,
                open_time=position.time,
                profit_usd=account_amount_to_usd(
                    position.profit + position.swap, account.currency, account.currency_divisor, decimals=4,
                ),
            )
            db.add(OpenPositionLive(
                **fields, comment=position.comment,
                mae_usd=attribution.mae_usd if same_position else 0.0,
                mfe_usd=attribution.mfe_usd if same_position else 0.0,
            ))
            positions.append(dict(fields, ticket=position.ticket))
    history_current = row["history_until"] is not None or row["history_paused"]
    if grant.gateway_owner == "NATIVE":
        # Initial and reconnect backfill must reach the live interval before LIVE.
        history_current = row["history_until"] is not None and (
            row["history_until"] >= snapshot.captured_at_ms // 1000 - 120
        )
    await db.execute(
        update(connections)
        .where(connections.c.id == row["id"])
        .values(
            account_id=account.id,
            native_ledger_enrolled=enrolled,
            **({"source_override": primary, "pending_source": None, "source_epoch": row["source_epoch"] + 1}
               if promoting else {}),
            snapshot=snapshot.model_dump(mode="json"),
            actual="LIVE" if history_current else "SYNCING_HISTORY",
            captured_at_ms=snapshot.captured_at_ms,
            native_session_binding=grant.challenge if grant.gateway_owner == "NATIVE" else None,
        )
    )
    await db.flush()
    if primary == "MT5_MONITORING":
        portfolio = await version_portfolio(db, datetime.now(UTC))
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
            "margin_level": margin_level,
            "margin_usd": account_amount_to_usd(snapshot.margin, account.currency, account.currency_divisor),
            "free_margin_usd": account_amount_to_usd(snapshot.margin_free, account.currency, account.currency_divisor),
            **totals_usd,
        }
        # The existing worker can dispatch revocation notices but cannot reauthorize a Pilot live sample.
        # Publish that sample through the fenced Backend. Its cursor remains available for client resync.
        await store_projection(db, account.id, payload, dispatch=not grant.trusted_real)
    if grant.trusted_real and row["trusted_real_policy"].expires_at_ms <= time.time_ns() // 1_000_000:
        raise HTTPException(403, "Trusted REAL Pilot expired")
    await financial_commit(db, "live")
    if primary == "MT5_MONITORING":
        if grant.trusted_real:
            current = await locked(db, grant, settings)
            if current["projection_cursor"] != payload["financial_cursor"] or current["live_session"] != str(grant.jti):
                raise HTTPException(409, "Trusted REAL projection superseded")
        try:
            await ws_hub.broadcast("account_update", payload)
            await ws_hub.broadcast(
                "positions_update",
                {"account_id": account.id, "positions": positions, "financial_cursor": payload["financial_cursor"]},
            )
        finally:
            if grant.trusted_real:
                await db.rollback()
    if row["account_id"] is None or promoting:
        await ws_hub.broadcast_entity_changed("account", "updated", {"id": account.id})
    return {"type": "state.accepted", "captured_at_ms": snapshot.captured_at_ms}


class MonitorDeal(HistoryEvent):
    magic_number: int | None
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
            return False
        if await db.scalar(
            select(Deal.id).where(Deal.account_id == account.id, Deal.mt5_deal_ticket == item.mt5_deal_ticket)
        ):
            return False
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
        return True
    if components["profit"] is not None:
        from app.modules.ingest.router import BALANCE_DEAL_TYPES, _classify_balance_op

        if item.deal_type not in BALANCE_DEAL_TYPES:
            return False

        if await db.scalar(
            select(BalanceOperation.id).where(
                BalanceOperation.account_id == account.id, BalanceOperation.mt5_deal_ticket == item.mt5_deal_ticket
            )
        ):
            return False
        amount = money(components["profit"])
        db.add(
            BalanceOperation(
                **common,
                op_kind=_classify_balance_op(float(amount), item.comment, item.deal_type),
                amount=float(amount),
                amount_usd=report_usd(amount, account.currency, item.time_msc),
            )
        )
        return True
    return False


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
        if grant.trusted_real:
            evidence_key, kid = trusted_real_key(settings), TRUSTED_REAL_KEY_ID
        elif grant.trusted_demo:
            evidence_key, kid = trusted_demo_key(settings), TRUSTED_DEMO_KEY_ID
        else:
            evidence_key = wss_key(settings) if grant.trust_id else settings.mt5_monitor_verifier_key
            kid = None
        if kid and jwt.get_unverified_header(token).get("kid") != kid:
            raise ValueError
        claims = jwt.decode(
            token,
            evidence_key,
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
        if claims.get("trust_id") != (str(grant.trust_id) if grant.trust_id else None):
            raise ValueError
        if grant.trusted_real and claims.get("canonical_account_id") != str(grant.canonical_account_id):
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
        proof_lifetime = 30 if grant.trusted_real else 120
        if claims["capture_digest"] != digest(manifest) or not 0 < claims["exp"] - claims["iat"] <= proof_lifetime:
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
    row = await locked(db, grant, settings)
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
    if not grant.trust_id and any(item.magic_number is None for item in batch.events):
        raise HTTPException(403, "Verified strategy attribution required by this source")
    if grant.trust_id and any(
        any(getattr(item.ledger_components, field) is None for field in wss_admission.MONEY_FIELDS)
        for item in batch.events
    ):
        raise HTTPException(422, "History monetary components are incomplete")
    profile_id = row.get("directory_profile_id") or settings.mt5_monitor_profile_by_server.get(
        row["server"], settings.mt5_monitor_profile_id
    )
    account = await find_mt5_account(
        db, row["login"], server_names(row["server"], row.get("directory_aliases", ())),
        account_id=row["account_id"],
    ) if row["account_id"] else None
    if (
        not account
        or account.profile_id != profile_id
        or account.platform != "MT5"
        or account.is_archived
        or not account.is_active
        or grant.gateway_owner == "NATIVE" and account.is_demo != (grant.account_mode == "DEMO")
        or grant.trust_id and account.currency != row["wss_admission"]["currency"]
        or grant.trusted_real and (account.currency_divisor != 100 or account.account_type != "STANDARD_CENT")
        or not (capture(account.id) or (settings.balance_ledger_enabled and (
            row["native_ledger_enrolled"] or account.api_key_prefix == "monitor-only"
        )))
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
    changed_history = False
    history_from, history_until = row["history_from"], row["history_until"]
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
        events = []
        for item in batch.events:
            raw = event_payload(item)
            if item.magic_number is None:
                raw["magic_number"] = None
            events.append(raw)
        if grant.trust_id and events:
            # Keep the Ledger account locked while rolling back a rejected page.
            await lock_account(db, account)
            async with db.begin_nested() as page:
                event_ids = [await record(db, account, raw, origin="mt5-monitor", reference=str(raw["ticket"]))
                             for raw in events]
                conflicted = set(await db.scalars(select(ledger_events.c.id).where(
                    ledger_events.c.id.in_(event_ids), ledger_events.c.conflict.is_(True),
                )))
                if conflicted:
                    await page.rollback()
        else:
            conflicted = set()
            for raw in events:
                await record(db, account, raw, origin="mt5-monitor", reference=str(raw["ticket"]))
        if conflicted:
            existing = set(await db.scalars(select(ledger_events.c.id).where(ledger_events.c.id.in_(conflicted))))
            tickets = set()
            for event_id, raw in zip(event_ids, events, strict=True):
                if event_id in conflicted:
                    tickets.add(str(raw["ticket"]))
                    if event_id in existing:
                        await record(db, account, raw, origin="mt5-monitor", reference=str(raw["ticket"]))
            payload = await invalidate_wss_admission(db, row, "HISTORY_CONFLICT", tickets=sorted(tickets))
            await financial_commit(db, "backfill-integrity")
            if payload:
                await ws_hub.broadcast("account_update", payload)
            raise HTTPException(409, "History evidence conflicts with the canonical ledger")
        for item in batch.events:
            changed_history = await project_history(db, account, item) or changed_history
        for order in batch.orders:
            match = (historical_orders.c.account_id == account.id, historical_orders.c.ticket == order.ticket)
            values = dict(time_done_msc=order.time_done_msc, details=order.details)
            existing = (await db.execute(select(
                historical_orders.c.time_done_msc, historical_orders.c.details,
            ).where(*match))).mappings().one_or_none()
            if existing is None:
                await db.execute(insert(historical_orders).values(account_id=account.id, ticket=order.ticket, **values))
                changed_history = True
            elif dict(existing) != values:
                await db.execute(update(historical_orders).where(*match).values(**values))
                changed_history = True
        if batch.complete:
            history_from = min(history_from, batch.window_start) if history_from is not None else batch.window_start
            history_until = max(history_until or 0, batch.window_end)
            await db.execute(
                update(connections)
                .where(connections.c.id == row["id"])
                .values(
                    history_error=(
                        "HISTORY_GAP" if row["history_error"] == "HISTORY_GAP"
                        and row["history_from"] == history_from else None
                    ),
                    history_until=history_until,
                    history_from=history_from,
                )
            )
        await db.execute(insert(receipts).values(**fields, digest=checksum))
        await db.execute(update(connections).where(connections.c.id == row["id"]).values(account_id=account.id))
    if grant.trusted_real and row["trusted_real_policy"].expires_at_ms <= time.time_ns() // 1_000_000:
        raise HTTPException(403, "Trusted REAL Pilot expired")
    await financial_commit(db, "replay" if previous else "backfill")
    if changed_history or history_from != row["history_from"]:
        await ws_hub.broadcast_entity_changed(
            "trade", "updated", {"id": account.id, "account_id": account.id, "history_from": history_from,
                                 "history_until": history_until},
        )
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
            await claim(db, grant, settings)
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
                        if (renewed.connection_id, renewed.sub, renewed.epoch, renewed.trust_id) != (
                            grant.connection_id,
                            grant.sub,
                            grant.epoch,
                            grant.trust_id,
                        ):
                            raise HTTPException(403)
                        await claim(db, renewed, settings)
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
