"""Monitoring control plane; registration alone never authorizes publication."""

import hashlib
import hmac
import json
import time
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError
from sqlalchemy import case, delete, func, insert, select, tuple_, update
from sqlalchemy.exc import IntegrityError

from app.core.config import Settings, get_settings
from app.core.database import get_db
from app.core.deps import get_current_user, record_audit, require_admin
from app.core.ws_hub import ws_hub
from app.db.models import ExnessProfile, TradingAccount, User
from app.modules.accounts.identity import find_mt5_account, mt5_server_identity, new_monitor_account
from app.modules.brokers.mt5_monitor import Mt5MonitoringAdapter
from app.modules.mt5_monitor import history_export, wss_admission
from app.modules.mt5_monitor.broker_directory import (
    AccountMode,
    Approval,
    BrokerID,
    ServerLookup,
    approve,
    assignment_policies,
    directory_rows,
    exact_name,
    native_policy,
    public_catalog,
    public_entry,
    serialize_updates,
    server_names,
    withdraw,
)
from app.modules.mt5_monitor.ownership import allows_real_observation, wss_key
from app.modules.mt5_monitor.schema_v1 import (
    connections,
    directory_candidates,
    native_reports,
    native_wss_admissions,
    native_wss_observations,
    operations,
    portfolio_state,
    receipts,
)
from app.modules.mt5_monitor.vault import load_key, seal


def enabled(settings=Depends(get_settings)):
    if not settings.mt5_monitor_enabled:
        raise HTTPException(404)


router = APIRouter(prefix="/accounts/monitoring", tags=["monitoring"], dependencies=[Depends(enabled)])
public = tuple(
    connections.c[k]
    for k in (
        "id",
        "name",
        "login",
        "server",
        "desired",
        "actual",
        "epoch",
        "account_id",
        "captured_at_ms",
        "history_until",
        "history_from",
        "history_error",
        "source_epoch",
        "history_paused",
        "pending_source",
        "gateway_owner",
        "native_account_mode",
    )
)


def status_query():
    source = case(
        (connections.c.source_override.is_not(None), connections.c.source_override),
        (TradingAccount.api_key_prefix == "monitor-only", "MT5_MONITORING"),
        (TradingAccount.id.is_not(None), "TRADING_BRIDGE"),
        else_=None,
    ).label("primary_source")
    return select(
        *public,
        source,
        connections.c.credential.is_not(None).label("password_configured"),
        connections.c.lease_expires,
        (TradingAccount.id.is_not(None) & (TradingAccount.api_key_prefix != "monitor-only")).label("bridge_available"),
        TradingAccount.profile_id.label("broker_id"),
        TradingAccount.is_demo, native_wss_admissions.c.profile.label("trust_profile"),
        native_wss_admissions.c.revoked_reason.label("trust_revoked"),
    ).select_from(
        connections.outerjoin(TradingAccount, connections.c.account_id == TradingAccount.id)
        .outerjoin(native_wss_admissions, connections.c.id == native_wss_admissions.c.connection_id)
    )


class Password(BaseModel):
    model_config = ConfigDict(extra="forbid")
    investor_password: SecretStr = Field(min_length=1, max_length=128)


class Registration(Password):
    login: str = Field(pattern=r"^[1-9][0-9]{0,19}$")
    server: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
    name: str | None = Field(default=None, min_length=1, max_length=120)
    account_mode: AccountMode | None = None
    broker_id: BrokerID = "EXNESS"


async def secure_request(request: Request, settings=Depends(get_settings)):
    if request.url.scheme != "https":
        raise HTTPException(403, "TLS required")
    bearer = request.headers.get("authorization", "").lower().startswith("bearer ")
    if not bearer and request.headers.get("origin") != settings.terminal_origin:
        raise HTTPException(403, "Invalid request origin")


async def secret_body(request, model, *, max_bytes=4096, expected_digest=None):
    if request.headers.get("content-type", "").partition(";")[0] != "application/json":
        raise HTTPException(415)
    data = bytearray()
    async for part in request.stream():
        if len(data) + len(part) > max_bytes:
            raise HTTPException(413)
        data.extend(part)
    if expected_digest is not None and not hmac.compare_digest(hashlib.sha256(data).hexdigest(), expected_digest):
        raise HTTPException(403, "Monitoring payload signature mismatch")
    try:
        return model.model_validate_json(data)
    except ValidationError:
        raise HTTPException(422, "Invalid monitoring request") from None


def vault_key(settings: Settings):
    if not settings.mt5_monitor_installation or not settings.mt5_monitor_key_id:
        raise HTTPException(503, "Credential vault unavailable")
    try:
        return load_key(settings.mt5_monitor_kek_file)
    except (ValueError, OSError):
        raise HTTPException(503, "Credential vault unavailable") from None


def encrypt(body, key, settings, connection, version):
    return seal(
        body.investor_password.get_secret_value(),
        key,
        connection=connection,
        version=version,
        installation=settings.mt5_monitor_installation,
        key_id=settings.mt5_monitor_key_id,
    )


async def begin(db, user, key, intent):
    await db.execute(select(User.id).where(User.id == user.id).with_for_update())
    prior = (
        (
            await db.execute(
                select(operations).where(operations.c.operator_id == user.id, operations.c.operation_id == str(key))
            )
        )
        .mappings()
        .one_or_none()
    )
    if prior:
        if prior["intent"] != intent:
            raise HTTPException(409, "Idempotency key reused")
        return {"operation_id": str(key), "connection_id": prior["connection_id"]}
    count = await db.scalar(
        select(func.count())
        .select_from(operations)
        .where(operations.c.operator_id == user.id, operations.c.created_at >= datetime.now(UTC) - timedelta(minutes=1))
    )
    if count >= 20:
        raise HTTPException(429, "Monitoring operation limit exceeded")
    return None


async def finish(db, user, key, intent, action, cid):
    await db.execute(
        insert(operations).values(
            operator_id=user.id, operation_id=str(key), connection_id=cid, intent=intent, created_at=datetime.now(UTC)
        )
    )
    await record_audit(
        db, user_id=user.id, action="monitor." + action, resource_type="monitor_connection", resource_id=cid
    )
    await db.commit()
    return {"operation_id": str(key), "connection_id": cid}


def intent_for(action, cid="", body=None, key=None):
    content = [action, cid]
    if body is not None:
        content += [body.model_dump(mode="json", exclude_none=True), body.investor_password.get_secret_value()]
        derived = hmac.digest(key, b"mt5-monitor-operation-v1", "sha256")
        return hmac.digest(derived, json.dumps(content, sort_keys=True).encode(), "sha256").hex()
    return hashlib.sha256(json.dumps(content).encode()).hexdigest()


catalog_router = APIRouter(tags=["monitoring"])


@catalog_router.get("/accounts/monitoring/catalog")
async def catalog(
    account_mode: AccountMode | None = None, q: str = Query(default="", max_length=128),
    _=Depends(get_current_user), db=Depends(get_db), settings=Depends(get_settings),
):
    entries = await public_catalog(db, settings) if settings.mt5_monitor_enabled else []
    term = q.strip().casefold()
    entries = [
        entry for entry in entries
        if (account_mode is None or entry["account_mode"] == account_mode)
        and any(term in value.casefold() for value in (entry["server"], *entry["aliases"], entry["company"]))
    ]
    companies = {entry["server"]: entry["company"] for entry in entries if entry["admitted"]}
    brokers = sorted(set(companies.values()))
    legacy_broker = "EXNESS" if not settings.mt5_monitor_companies else brokers[0] if len(brokers) == 1 else None
    return {
        "broker": legacy_broker, "platform": "MT5", "servers": sorted(companies), "companies": companies,
        "entries": entries, "monitoring_enabled": settings.mt5_monitor_enabled,
        "brokers": [{"id": "EXNESS", "name": "Exness"}] if settings.mt5_monitor_enabled else [],
        "real_admission": settings.mt5_monitor_enabled and allows_real_observation(settings),
    }


async def resolve_server(db, settings, body):
    try:
        name = exact_name(body.server).casefold()
    except ValueError:
        raise HTTPException(422, "Expected exact broker server name") from None
    matches = [
        row for row in await public_catalog(db, settings)
        if row["broker_id"] == body.broker_id
        and name in {row["server"].casefold(), *(alias.casefold() for alias in row["aliases"])}
    ]
    eligible = [
        row for row in matches if row["account_mode"] is not None
        and (body.account_mode is None or row["account_mode"] == body.account_mode)
    ]
    if len(eligible) > 1:
        raise HTTPException(409, "Broker server name or alias conflicts with server policy")
    if eligible:
        entry = eligible[0]
        if not entry["admitted"]:
            raise HTTPException(409, "Broker server admission unavailable")
        return entry
    if matches or body.account_mode is None:
        raise HTTPException(422, "Account environment does not match server policy")
    # Discovery hints explain why a name is unavailable. They never route credentials.
    candidates = await db.scalar(select(directory_candidates.c.candidates).where(
        directory_candidates.c.id == 1, directory_candidates.c.observed_at_ms >= int(time.time() * 1000) - 1800000,
    ))
    if any(row["server"].casefold() == name for row in candidates or []):
        raise HTTPException(409, "Broker server requires approval")
    raise HTTPException(404, "Broker server could not be verified")


@router.post("/discover", dependencies=[Depends(secure_request)])
async def discover(body: ServerLookup, _=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings)):
    return await resolve_server(db, settings, body)


@router.post("/catalog/candidate", dependencies=[Depends(secure_request)])
async def directory_candidate(
    body: ServerLookup, _=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings),
):
    threshold = int((datetime.now(UTC).timestamp() - 1800) * 1000)
    candidates = await db.scalar(select(directory_candidates.c.candidates).where(
        directory_candidates.c.id == 1, directory_candidates.c.observed_at_ms >= threshold,
    ))
    for row in candidates or []:
        if row["server"].casefold() == body.server.casefold():
            entries = [
                point for point in row["endpoints"] if point["tls_name"] in settings.mt5_monitor_directory_tls_names
            ]
            if entries:
                return JSONResponse(dict(row, endpoints=entries), headers={"Cache-Control": "no-store, private"})
    raise HTTPException(404, "Verified access point candidate unavailable")


@router.put("/catalog/approval", dependencies=[Depends(secure_request)])
async def approve_server(
    body: Approval, user=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings),
):
    row = await approve(db, settings, body)
    await record_audit(
        db, user_id=user.id, action="monitor.catalog.approve", resource_type="mt5_broker_server",
        resource_id=row["server"], details={"account_mode": row["account_mode"], "evidence_ref": row["evidence_ref"]},
    )
    await db.commit()
    return public_entry(row, settings)


@router.post("/catalog/withdrawal", dependencies=[Depends(secure_request)])
async def withdraw_server(
    body: ServerLookup, user=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings),
):
    row = await withdraw(db, body)
    await record_audit(
        db, user_id=user.id, action="monitor.catalog.withdraw", resource_type="mt5_broker_server",
        resource_id=row["server"], details={"account_mode": row["account_mode"]},
    )
    await db.commit()
    return public_entry(row, settings)


def describe_connection(row):
    result = dict(row)
    lease_expires = result.pop("lease_expires", None)
    if (result["gateway_owner"] == "NATIVE" and lease_expires is not None
            and lease_expires <= datetime.now(UTC).timestamp()
            and result["actual"] in {"LIVE", "SYNCING_HISTORY", "INVESTOR_ACCESS_UNVERIFIED",
                                     "VERIFYING_INVESTOR_ACCESS", "AUTHENTICATING", "DIAGNOSTIC_OBSERVATION"}):
        result["actual"] = "LEASE_EXPIRED"
    if result["actual"] in {"LIVE", "SYNCING_HISTORY"}:
        age = datetime.now(UTC).timestamp() * 1000 - (result["captured_at_ms"] or 0)
        if not 0 <= age <= 30000:
            result["actual"] = "STALE"
    result["access_status"] = (
        "INVESTOR_VERIFIED"
        if result["actual"] in {"LIVE", "SYNCING_HISTORY"} and result.get("captured_at_ms") is not None
        else result["actual"]
        if result["actual"] in {"MASTER", "INVESTOR_ACCESS_UNVERIFIED", "AUTH_FAILED", "BROKER_AUTH_FAILED"}
        else None
    )
    return result


def describe_directory_connection(row, settings):
    result = describe_connection(row)
    result["broker"] = settings.mt5_monitor_companies.get(row["server"], "Exness")
    result["broker_id"] = row["broker_id"] or settings.mt5_monitor_profile_by_server.get(
        row["server"], settings.mt5_monitor_profile_id
    )
    return result


def trusted_admission_current(row, settings, policy):
    profile = row["trust_profile"]
    if profile and profile.get("method") == wss_admission.TRUSTED_REAL:
        return (row["trust_revoked"] is None and profile["account_id"] == row["account_id"]
                and wss_admission.matches_real_policy(
                    profile, wss_admission.trusted_real_profile(settings, row, policy), settings,
                ))
    if not profile or profile.get("method") != wss_admission.TRUSTED_DEMO:
        return True
    return row["trust_revoked"] is None and wss_admission.matches_trusted_policy(
        profile, wss_admission.trusted_demo_profile(settings, row["server"], row["native_account_mode"], policy),
    )


async def account_monitor_projections(db, settings, account_ids):
    query = status_query().add_columns(connections.c.projection).where(connections.c.account_id.in_(account_ids))
    rows = (await db.execute(query)).mappings().all()
    result = {}
    for row in rows:
        fields = {}
        projection = row["projection"] or {}
        pilot = row["trust_profile"] and row["trust_profile"].get("method") == wss_admission.TRUSTED_REAL
        if pilot and row["primary_source"] == "MT5_MONITORING":
            policy = await native_policy(db, settings, row["server"], "REAL")
            if (not trusted_admission_current(row, settings, policy)
                    or describe_connection(row)["actual"] not in {"LIVE", "SYNCING_HISTORY"}):
                result[row["account_id"]] = {
                    "status_source": "mt5_monitor", "terminal_connected": False, "has_balance": False,
                    "pending_orders": [], "margin_usd": None, "free_margin_usd": None, "native_margin_level": None,
                }
                continue
        if projection.get("source") == "MT5_MONITORING":
            fields.update({field: projection[field] for field in (
                "pending_orders", "margin_usd", "free_margin_usd",
            ) if field in projection})
            if "margin_level" in projection:
                fields["native_margin_level"] = projection["margin_level"]
            if projection.get("financial_state") == "INTEGRITY_FAILURE":
                fields["has_balance"] = False
            fields["status_source"] = "mt5_monitor"
        result[row["account_id"]] = fields
    return result


def include_controls(entry, policy):
    if entry["actual"] == "ARCHIVED":
        entry.update(monitor_status="ARCHIVED", allowed_actions=[])
        return
    running = entry["desired"] == "RUNNING"
    credential = entry["password_configured"]
    native = entry["gateway_owner"] == "NATIVE"
    state = entry["actual"]
    actions = []
    if running:
        actions.append("stop")
    if running or credential:
        actions.append("disconnect")
    if not running and not credential:
        actions.append("delete")
        if native and policy is not None:
            actions.append("rotate")
        state = "DISCONNECTED"
    elif native and policy is None:
        state = "DIRECTORY_UNAVAILABLE"
    else:
        actions.append("rotate")
        if credential:
            actions.append("reconnect" if running else "start")
            if running or entry["history_paused"]:
                actions.append("resume-history" if entry["history_paused"] else "pause-history")
            if running and state == "LIVE":
                actions.append("resync")
        if entry["account_id"] and entry["bridge_available"] and not entry["pending_source"]:
            if entry["primary_source"] == "TRADING_BRIDGE" and running and state == "LIVE":
                actions.append("prefer-monitor")
            if entry["primary_source"] == "MT5_MONITORING":
                actions.append("prefer-bridge")
    entry.update(monitor_status=state, allowed_actions=actions)


async def observed_today_pnl(db, row, now):
    """Use the canonical projection and a current UTC-day history checkpoint."""
    stamp, floating = row["observed_at"], row["observed_floating"]
    if not stamp or floating is None or row["account_id"] is None:
        return None
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    try:
        captured = datetime.fromisoformat(stamp)
    except ValueError:
        return None
    fresh_since = max(day_start, now - timedelta(seconds=30))
    if captured.tzinfo is None or not fresh_since <= captured <= now:
        return None
    if (row["history_error"] not in {None, "HISTORY_GAP"} or row["history_from"] is None or row["history_until"] is None
            or row["history_from"] > day_start.timestamp() or row["history_until"] < fresh_since.timestamp()):
        return None

    from app.modules.ingest.router import realized_trading_usd_today

    realized = await realized_trading_usd_today(db, [row["account_id"]], now)
    return round(realized + floating, 2) if realized is not None else None


@router.get("")
async def list_connections(
    view: Literal["legacy", "native", "terminal"] = "legacy",
    _=Depends(get_current_user), db=Depends(get_db), settings=Depends(get_settings),
):
    if view == "native":
        native = await assignment_policies(db, settings)
        if not native:
            return []
        rows = await db.execute(
            select(
                connections.c.id, connections.c.account_id, connections.c.login, connections.c.server,
                connections.c.epoch,
                connections.c.desired, connections.c.actual, connections.c.gateway_owner,
                connections.c.native_account_mode, connections.c.history_paused,
                connections.c.history_from, connections.c.history_until,
                connections.c.credential.is_not(None).label("password_configured"),
            ).where(
                connections.c.gateway_owner == "NATIVE",
                tuple_(connections.c.server, connections.c.native_account_mode).in_(list(native)),
            ).order_by(connections.c.name, connections.c.id)
        )
        result = []
        native_rows = rows.mappings().all()
        exports = await history_export.optional_jobs(native_rows)
        admissions = {}
        if native_rows:
            records = await db.execute(select(native_wss_admissions).where(
                native_wss_admissions.c.connection_id.in_([row["id"] for row in native_rows]),
            ))
            admissions = {row["connection_id"]: row for row in records.mappings()}
        for row in native_rows:
            policy = native[row["server"], row["native_account_mode"]]
            entry = dict(row, broker_company=policy["company"], endpoints=policy["endpoints"],
                         history_export_requested=row["id"] in exports)
            record = admissions.get(row["id"])
            admission = wss_admission.directory_admission(record)
            if record and record["profile"].get("method") == wss_admission.TRUSTED_DEMO:
                current = wss_admission.trusted_demo_profile(
                    settings, row["server"], row["native_account_mode"], policy,
                )
                if admission is None or not wss_admission.matches_trusted_policy(record["profile"], current):
                    continue
            elif record and record["profile"].get("method") == wss_admission.TRUSTED_REAL:
                if admission is None or not trusted_admission_current(
                    dict(row, trust_profile=record["profile"], trust_revoked=record["revoked_reason"]),
                    settings, policy,
                ):
                    continue
            elif (row["native_account_mode"] == "REAL"
                  and not settings.mt5_monitor_native_real_enabled and wss_key(settings) is None):
                continue
            elif wss_key(settings) is None:
                admission = None
            if admission:
                entry["wss_admission"] = admission
            entry.pop("account_id")
            result.append(entry)
        return result
    directory = {}
    if view == "terminal":
        directory = {(row["server"], row["account_mode"]): row for row in await directory_rows(db)}
    projection = connections.c.projection
    query = status_query().add_columns(
        projection["source"].as_string().label("observed_source"),
        projection["ts"].as_string().label("observed_at"),
        projection["currency"].as_string().label("observed_currency"),
        projection["balance_usd"].as_float().label("observed_balance"),
        projection["equity_usd"].as_float().label("observed_equity"),
        projection["floating_pnl_usd"].as_float().label("observed_floating"),
    )
    if view == "legacy":
        query = query.where(connections.c.gateway_owner == "LEGACY")
    rows = (await db.execute(query.order_by(connections.c.name, connections.c.id))).mappings()
    policies = await assignment_policies(db, settings) if view == "terminal" else {}
    now = datetime.now(UTC)
    result = []
    for row in rows:
        entry = describe_directory_connection({
            k: v for k, v in row.items() if not k.startswith(("observed_", "trust_"))
        }, settings)
        identity = entry["server"], entry["native_account_mode"]
        if entry["gateway_owner"] == "NATIVE" and (policy := directory.get(identity)):
            entry["broker"] = policy["company"]
            entry["broker_id"] = row["broker_id"] or policy["profile_id"] or entry["broker_id"]
        if view == "terminal":
            policy = policies.get(identity)
            if not trusted_admission_current(row, settings, policy) and entry["actual"] != "INTEGRITY_FAILURE":
                entry.update(actual="DIRECTORY_UNAVAILABLE", access_status=None)
                policy = None
            include_controls(entry, policy)
        entry["financial"] = None
        if (row["observed_at"] and entry["primary_source"] and row["observed_source"] == entry["primary_source"]
                and (entry["primary_source"] != "MT5_MONITORING"
                     or entry.get("monitor_status", entry["actual"]) in {"LIVE", "SYNCING_HISTORY"})):
            entry["financial"] = {
                "updated_at": row["observed_at"],
                "currency": row["observed_currency"],
                "balance_usd": row["observed_balance"],
                "equity_usd": row["observed_equity"],
                "floating_pnl_usd": row["observed_floating"],
                "today_pnl_usd": await observed_today_pnl(db, row, now),
            }
        result.append(entry)
    return result


@router.post("", status_code=202, dependencies=[Depends(secure_request)])
async def register(
    request: Request,
    idempotency_key: UUID = Header(),
    user=Depends(require_admin),
    db=Depends(get_db),
    settings=Depends(get_settings),
):
    body = await secret_body(request, Registration)
    if body.name is None:
        body.name = f"MT5 {body.login}"
    if int(body.login) >= 2**64 or not body.name.strip():
        raise HTTPException(422, "Invalid account identity")
    key = vault_key(settings)
    intent = intent_for("register", body=body, key=key)
    if replay := await begin(db, user, idempotency_key, intent):
        return replay
    await serialize_updates(db)
    entry = await resolve_server(db, settings, body)
    body.server = entry["server"]
    mode = entry["account_mode"]
    directory = await native_policy(db, settings, body.server, mode)
    if directory is None:
        raise HTTPException(503, "Native monitoring unavailable for this server")
    profile = wss_admission.trusted_demo_profile(settings, body.server, mode, directory)
    if body.account_mode is None and profile is None:
        raise HTTPException(422, "Use the account mode from the verified server entry")
    cid = str(uuid4())
    try:
        async with db.begin_nested():
            await db.execute(
                insert(connections).values(
                    id=cid,
                    login=body.login,
                    server=body.server,
                    name=body.name.strip(),
                    desired="RUNNING",
                    actual="PROVISIONING",
                    epoch=1,
                    gateway_owner="NATIVE",
                    native_account_mode=mode,
                    credential_version=1,
                    credential=encrypt(body, key, settings, cid, 1),
                )
            )
    except IntegrityError:
        row = (await db.execute(select(connections).where(
            connections.c.server == body.server, connections.c.login == body.login,
        ).with_for_update())).mappings().one_or_none()
        if (row is None or row["desired"] != "STOPPED" or row["credential"] is not None
                or row["gateway_owner"] != "NATIVE" or row["native_account_mode"] != mode
                or row["actual"] == "ARCHIVED"):
            raise HTTPException(409, "Monitoring connection already registered") from None
        cid = row["id"]
        version = row["credential_version"] + 1
        await db.execute(update(connections).where(connections.c.id == cid).values(
            desired="RUNNING", actual="PROVISIONING", epoch=row["epoch"] + 1,
            credential_version=version, credential=encrypt(body, key, settings, cid, version),
            lease_owner=None, lease_expires=None, stream_session=None, live_session=None,
            native_session_binding=None, native_credential_claim=None,
        ))
        return await finish(db, user, idempotency_key, intent, "restore", cid)
    if profile:
        admission_id = str(uuid4())
        await wss_admission.seed_trusted_demo(db, cid, admission_id, body.login, body.server, profile, user.id)
        await record_audit(
            db, user_id=user.id, action="monitor.trusted_demo.request", resource_type="monitor_connection",
            resource_id=cid, details={"admission_id": admission_id, "revision": profile.revision},
        )
    return await finish(db, user, idempotency_key, intent, "register", cid)


@router.get("/financial-snapshot")
async def financial_snapshot(_=Depends(get_current_user), db=Depends(get_db), settings=Depends(get_settings)):
    # One SQL statement puts all account cursors and the portfolio on the same MVCC snapshot.
    aggregate = select(portfolio_state.c.portfolio).where(portfolio_state.c.id == 1).scalar_subquery()
    rows = (await db.execute(select(
        connections.c.projection, connections.c.projection_cursor, aggregate.label("portfolio"),
        connections.c.gateway_owner, connections.c.server, connections.c.native_account_mode,
        connections.c.id, connections.c.account_id, connections.c.login,
        connections.c.desired, connections.c.actual, connections.c.captured_at_ms, connections.c.lease_expires,
        native_wss_admissions.c.profile.label("trust_profile"),
        native_wss_admissions.c.revoked_reason.label("trust_revoked"),
    ).join(TradingAccount, connections.c.account_id == TradingAccount.id).outerjoin(
        native_wss_admissions, connections.c.id == native_wss_admissions.c.connection_id,
    ).where(
        connections.c.projection.is_not(None),
        TradingAccount.is_active.is_(True), TradingAccount.is_archived.is_(False),
    ))).mappings().all()
    policies = await assignment_policies(db, settings) if any(row["gateway_owner"] == "NATIVE" for row in rows) else {}
    accounts = []
    now = time.time()
    for row in rows:
        payload = row["projection"]
        if (row["gateway_owner"] == "NATIVE" and payload.get("source") == "MT5_MONITORING"
                and payload.get("financial_state") != "INTEGRITY_FAILURE" and (
                    row["desired"] != "RUNNING" or row["actual"] not in {"LIVE", "SYNCING_HISTORY"}
                    or (row["server"], row["native_account_mode"]) not in policies
                    or not trusted_admission_current(row, settings, policies[row["server"], row["native_account_mode"]])
                    or (row["lease_expires"] or 0) <= now
                    or not 0 <= now * 1000 - (row["captured_at_ms"] or 0) <= 30000
                )):
            continue
        account = dict(payload, financial_cursor=row["projection_cursor"])
        if row["portfolio"] is not None:
            account["portfolio"] = row["portfolio"]
        accounts.append(account)
    return {"accounts": accounts}

async def export_connection(connection_id, db, settings):
    row = (await db.execute(select(
        connections.c.id, connections.c.epoch, connections.c.server, connections.c.login,
        connections.c.native_account_mode, connections.c.native_credential_claim, connections.c.lease_owner,
        connections.c.lease_expires, connections.c.desired,
        connections.c.credential.is_not(None).label("password_configured"),
    ).where(connections.c.id == str(connection_id), connections.c.gateway_owner == "NATIVE"))).mappings().one_or_none()
    if row is None:
        raise HTTPException(404)
    if (not settings.mt5_monitor_enabled or row["desired"] != "RUNNING" or not row["password_configured"]
            or not row["native_credential_claim"] or not row["lease_owner"]
            or (row["lease_expires"] or 0) <= time.time()
            or await native_policy(db, settings, row["server"], row["native_account_mode"]) is None):
        raise HTTPException(409, "An active Native broker session is required")
    return row


@router.post("/{connection_id}/history-export", status_code=202, dependencies=[Depends(secure_request)])
async def request_history_export(
    connection_id: UUID, request: Request, user=Depends(require_admin), db=Depends(get_db),
    settings=Depends(get_settings),
):
    day = await secret_body(request, history_export.ExportDate)
    start, end = day.interval()
    row = await export_connection(connection_id, db, settings)
    redis = await history_export.cache()
    job = {
        "job": str(uuid4()), "operator": str(user.id), "connection": row["id"],
        "epoch": row["epoch"], "native_credential_claim": row["native_credential_claim"],
        "lease_owner": row["lease_owner"], "expires": time.time() + history_export.TTL,
        "from": start, "until": end, "day": day.day.isoformat(),
    }
    await record_audit(db, user_id=user.id, action="monitor.history_export.request",
                       resource_type="monitor_connection", resource_id=row["id"],
                       details={"day_utc": job["day"], "from": start, "until": end})
    await db.commit()
    if not await history_export.save(redis, history_export.job_key(row["id"]), json.dumps(job)):
        previous = await history_export.get_job(redis, row)
        if not previous or (previous["operator"], previous["from"], previous["until"]) != (str(user.id), start, end):
            raise HTTPException(409, "A history export is already queued for this connection")
        job = previous
    return JSONResponse({"job": job["job"]}, status_code=202, headers=history_export.NO_STORE)


@router.get("/{connection_id}/history-export/{job_id}")
async def download_history_export(
    connection_id: UUID, job_id: UUID, request: Request, user=Depends(require_admin),
    db=Depends(get_db), settings=Depends(get_settings),
):
    if request.url.scheme != "https":
        raise HTTPException(403, "TLS required")
    row = await export_connection(connection_id, db, settings)
    redis = await history_export.cache()
    job = await history_export.get_job(redis, row)
    if not job or (job["job"], job["operator"]) != (str(job_id), str(user.id)):
        raise HTTPException(404)
    result = await history_export.get_result(redis, job)
    if result is None:
        return Response(status_code=202, headers=history_export.NO_STORE)
    raw = history_export.decrypt_result(result, vault_key(settings), job)
    return Response(raw, media_type="application/json", headers={
        **history_export.NO_STORE, "Content-Disposition": f'attachment; filename="mt5-history-{job["day"]}.json"',
    })


@router.post("/{connection_id}/wss-admission", status_code=202, dependencies=[Depends(secure_request)])
async def request_wss_admission(
    connection_id: UUID, request: Request, user=Depends(require_admin),
    db=Depends(get_db), settings=Depends(get_settings),
):
    if wss_key(settings) is None:
        raise HTTPException(503, "Native WSS admission is not configured")
    body = await secret_body(request, wss_admission.StartAdmission, max_bytes=history_export.MAX_BYTES)
    await serialize_updates(db)
    row = await export_connection(connection_id, db, settings)
    admission = await wss_admission.get_admission(db, row["id"])
    if (admission and admission["profile"].get("method") == wss_admission.TRUSTED_REAL
            and admission["revoked_reason"] is None):
        raise HTTPException(409, "Revoke the Trusted REAL Pilot before replacing its admission")
    redis = await history_export.cache()
    job = await history_export.get_job(redis, row)
    if not job or (job["job"], job["operator"]) != (str(body.job), str(user.id)):
        raise HTTPException(404)
    result = await history_export.get_result(redis, job)
    if result is None:
        raise HTTPException(409, "Broker history is still being read")
    profile = wss_admission.prepare_profile(body, history_export.decrypt_result(result, vault_key(settings), job), row)
    superseded = (
        admission is not None and admission["revoked_reason"] is None and "approved_at_ms" in admission["profile"]
    )
    admission_id = str(uuid4())
    profile["operator"] = str(user.id)
    fields = dict(admission_id=admission_id, profile=profile, revoked_reason=None)
    if admission:
        await db.execute(update(native_wss_admissions).where(
            native_wss_admissions.c.connection_id == row["id"],
        ).values(**fields))
    else:
        await db.execute(insert(native_wss_admissions).values(connection_id=row["id"], **fields))
    if superseded:
        await db.execute(update(connections).where(connections.c.id == row["id"]).values(
            actual="PROVISIONING", epoch=row["epoch"] + 1, lease_owner=None, lease_expires=None,
            native_credential_claim=None, native_session_binding=None, live_session=None, stream_session=None,
        ))
    await record_audit(db, user_id=user.id, action="monitor.wss_admission.request",
                       resource_type="monitor_connection", resource_id=row["id"],
                       details={"admission_id": admission_id, "anchor": profile["anchor"],
                                "superseded": admission["admission_id"] if superseded else None})
    await db.commit()
    return JSONResponse({"admission_id": admission_id}, status_code=202, headers=history_export.NO_STORE)


@router.post("/{connection_id}/trusted-real-pilot/{action}", status_code=202, dependencies=[Depends(secure_request)])
async def trusted_real_operation(
    connection_id: UUID, action: Literal["arm", "revoke"],
    operation_id: UUID = Header(alias="Idempotency-Key"), user=Depends(require_admin),
    db=Depends(get_db), settings=Depends(get_settings),
):
    from app.modules.mt5_monitor.ingress import invalidate_wss_admission

    cid = str(connection_id)
    audit_action = "trusted_real_pilot." + action
    intent = intent_for(audit_action, cid)
    if prior := await begin(db, user, operation_id, intent):
        return prior
    await serialize_updates(db)
    query = select(connections).where(connections.c.id == cid).with_for_update()
    row = (await db.execute(query)).mappings().one_or_none()
    if row is None or row["gateway_owner"] != "NATIVE" or row["native_account_mode"] != "REAL":
        raise HTTPException(404)
    record = await wss_admission.get_admission(db, cid)
    payload = None
    created_account = None
    if action == "revoke":
        if record is None or record["profile"].get("method") != wss_admission.TRUSTED_REAL:
            raise HTTPException(409, "No Trusted REAL Pilot admission")
        payload = await invalidate_wss_admission(db, row, "PILOT_OPERATOR_REVOKED")
    else:
        directory = await native_policy(db, settings, row["server"], "REAL")
        profile = wss_admission.trusted_real_profile(settings, row, directory)
        if profile is None or row["desired"] != "RUNNING" or row["credential"] is None:
            raise HTTPException(409, "Trusted REAL Pilot policy unavailable")
        if record and (
            record["profile"].get("method") != wss_admission.TRUSTED_REAL
            or record["revoked_reason"] is None or record["profile"]["revision"] >= profile.revision
        ):
            raise HTTPException(409, "Existing financial admission cannot be replaced")
        if await db.scalar(select(native_wss_admissions.c.connection_id).where(
            native_wss_admissions.c.connection_id != cid, native_wss_admissions.c.revoked_reason.is_(None),
            native_wss_admissions.c.profile["method"].as_string() == wss_admission.TRUSTED_REAL,
        ).limit(1)):
            raise HTTPException(409, "Another Trusted REAL Pilot admission is active")
        names, reserved_profile = await mt5_server_identity(db, settings, row["server"], "REAL")
        active_names = server_names(row["server"], directory["aliases"])
        broker_profile = await db.scalar(select(ExnessProfile.id).where(
            ExnessProfile.id == profile.profile_id, ExnessProfile.is_archived.is_(False),
        ).with_for_update())
        account = await find_mt5_account(db, row["login"], names)
        other_connection = await db.scalar(select(connections.c.id).where(
            connections.c.account_id == profile.account_id, connections.c.id != cid,
        ).limit(1))
        if (reserved_profile != profile.profile_id or broker_profile is None or other_connection
                or account and (
                    account.id != profile.account_id or account.profile_id != profile.profile_id
                    or account.mt5_server.lower() not in active_names or account.currency != "USC"
                    or account.currency_divisor != 100 or account.account_type != "STANDARD_CENT"
                    or account.platform != "MT5" or account.is_demo or not account.is_active or account.is_archived
                )):
            raise HTTPException(409, "Canonical pilot account unavailable")
        if account is None:
            if row["account_id"] or await db.get(TradingAccount, profile.account_id):
                raise HTTPException(409, "Canonical pilot account unavailable")
            account = new_monitor_account(row, profile.profile_id, "USC", False, account_id=profile.account_id)
            db.add(account)
            try:
                await db.flush()
            except IntegrityError:
                raise HTTPException(409, "Canonical pilot account already registered") from None
            created_account = account.id
        stored = profile.model_dump(mode="json", by_alias=True)
        stored.update(
            method=wss_admission.TRUSTED_REAL, version=wss_admission.PROFILE_VERSION, operator=str(user.id),
            policy_digest=wss_admission.real_policy_digest(profile, settings),
            live_ready=profile.live_ready, history_ready=profile.history_ready,
        )
        values = dict(admission_id=str(uuid4()), profile=stored, revoked_reason=None)
        if record:
            await db.execute(update(native_wss_admissions).where(native_wss_admissions.c.connection_id == cid)
                             .values(**values))
        else:
            await db.execute(insert(native_wss_admissions).values(connection_id=cid, **values))
        await db.execute(update(connections).where(connections.c.id == cid).values(
            account_id=account.id, actual="PROVISIONING", epoch=row["epoch"] + 1,
            lease_owner=None, lease_expires=None, native_credential_claim=None, native_session_binding=None,
            live_session=None, stream_session=None, captured_at_ms=None, snapshot=None,
        ))
        await record_audit(
            db, user_id=user.id, action="monitor.trusted_real_pilot.profile", resource_type="monitor_connection",
            resource_id=cid, details={
                "admission_id": values["admission_id"], "revision": profile.revision,
                "evidence_sha256": profile.evidence_sha256, "expires_at_ms": profile.expires_at_ms,
            },
        )
    result = await finish(db, user, operation_id, intent, audit_action, cid)
    if payload:
        await ws_hub.broadcast("account_update", payload)
    if created_account:
        await ws_hub.broadcast_entity_changed("account", "created", {"id": created_account})
    return result


@router.get("/{connection_id}/wss-admission")
async def wss_admission_status(
    connection_id: UUID, request: Request, _=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings),
):
    if request.url.scheme != "https":
        raise HTTPException(403, "TLS required")
    row = await wss_admission.get_admission(db, connection_id)
    trusted = row is not None and row["profile"].get("method") == wss_admission.TRUSTED_DEMO
    real = row is not None and row["profile"].get("method") == wss_admission.TRUSTED_REAL
    if not (trusted or real) and wss_key(settings) is None:
        return JSONResponse({"state": "DISABLED"}, headers=history_export.NO_STORE)
    if row is None:
        result = {"state": "OBSERVATION"}
    elif row["revoked_reason"] is not None:
        result = {"state": "INTEGRITY_FAILURE", "reason": row["revoked_reason"]}
    elif real:
        query = select(*public, connections.c.native_session_binding, connections.c.lease_expires).where(
            connections.c.id == str(connection_id),
        )
        connection = (await db.execute(query)).mappings().one()
        directory = await native_policy(db, settings, connection["server"], "REAL")
        current = trusted_admission_current(dict(connection, trust_profile=row["profile"], trust_revoked=None),
                                            settings, directory)
        active = connection["native_session_binding"] and (connection["lease_expires"] or 0) > time.time()
        result = {"state": ("APPROVED" if active else "PENDING") if current else "POLICY_UNAVAILABLE"}
    elif trusted and not wss_admission.matches_trusted_policy(
        row["profile"],
        wss_admission.trusted_demo_profile(
            settings, row["profile"]["server"], "DEMO",
            await native_policy(db, settings, row["profile"]["server"], "DEMO"),
        ),
    ):
        result = {"state": "POLICY_UNAVAILABLE"}
    elif wss_admission.directory_admission(row) is None:
        result = {"state": "REFERENCE_EXPIRED"}
    elif "approved_at_ms" in row["profile"]:
        result = {"state": "APPROVED"}
    else:
        observation = await db.scalar(select(native_wss_observations.c.snapshot).where(
            native_wss_observations.c.connection_id == str(connection_id),
        ))
        result = {"state": "PENDING", "reason": (observation or {}).get("admission_reason")}
    if trusted:
        result.update(method=wss_admission.TRUSTED_DEMO, profile_revision=row["profile"]["revision"])
    if real:
        result.update(wss_admission.real_status(row["profile"]))
    return JSONResponse(result, headers=history_export.NO_STORE)


@router.get("/{connection_id}/native-report")
async def native_report(
    connection_id: UUID, request: Request, _=Depends(require_admin), db=Depends(get_db), settings=Depends(get_settings),
):
    if request.url.scheme != "https":
        raise HTTPException(403, "TLS required")
    now = datetime.now(UTC).timestamp()
    current = (
        (native_reports.c.connection_id == connections.c.id)
        & (native_reports.c.epoch == connections.c.epoch)
        & (native_reports.c.credential_claim == connections.c.native_credential_claim)
        & (native_reports.c.observed_at_ms > int((now - 120) * 1000))
        & (connections.c.lease_expires > now)
        & (connections.c.desired == "RUNNING")
    )
    query = (
        select(*public, connections.c.lease_expires, connections.c.native_session_binding, native_reports.c.summary)
        .select_from(connections.outerjoin(native_reports, current))
        .where(connections.c.id == str(connection_id), connections.c.gateway_owner == "NATIVE")
    )
    row = (await db.execute(query)).mappings().one_or_none()
    if row is None:
        raise HTTPException(404)
    state = describe_connection(row)
    policy = await native_policy(db, settings, row["server"], row["native_account_mode"])
    record = await wss_admission.get_admission(db, row["id"])
    admission = wss_admission.directory_admission(record)
    if record and record["profile"].get("method") == wss_admission.TRUSTED_DEMO and (
        admission is None or not wss_admission.matches_trusted_policy(
            record["profile"],
            wss_admission.trusted_demo_profile(settings, row["server"], row["native_account_mode"], policy),
        )
    ):
        admission = None
        policy = None
    real = record and record["profile"].get("method") == wss_admission.TRUSTED_REAL
    if real and not trusted_admission_current(
        dict(row, trust_profile=record["profile"], trust_revoked=record["revoked_reason"]), settings, policy,
    ):
        admission = None
        policy = None
        if state["actual"] != "INTEGRITY_FAILURE":
            state["actual"] = "DIRECTORY_UNAVAILABLE"
    active = policy is not None and row["desired"] == "RUNNING" and (row["lease_expires"] or 0) > now
    published = active and state["actual"] in {"LIVE", "SYNCING_HISTORY"}
    pilot_bound = not real or bool(active and row["native_session_binding"])
    sample = row["summary"] if active else None
    connected = bool(sample and sample["identity_consistent"] and 0 <= now * 1000 - sample["observed_at_ms"] <= 30000)
    return JSONResponse({
        "financial_admission_approved": bool(pilot_bound and admission and admission["approved"]),
        "schema": 1, "state": state["actual"], "expected_mode": row["native_account_mode"],
        "lease_active": active, "directory_approved": policy is not None,
        "investor_verified": published, "financial_snapshot_current": published,
        "broker_connected": connected, "investor_mode": connected and sample["investor_marker"],
        "verified_history_from": row["history_from"], "verified_history_until": row["history_until"],
        "last_verified_capture_ms": row["captured_at_ms"] if published else None,
        "sample": sample,
        **(wss_admission.real_status(record["profile"]) if real else {}),
    }, headers={"Cache-Control": "no-store, private"})


@router.get("/{connection_id}/status")
async def status(connection_id: UUID, _=Depends(get_current_user), db=Depends(get_db), settings=Depends(get_settings)):
    query = status_query().add_columns(connections.c.snapshot).where(connections.c.id == str(connection_id))
    row = (await db.execute(query)).mappings().one_or_none()
    if not row:
        raise HTTPException(404)
    result = describe_connection(row)
    result.pop("snapshot")
    result.pop("trust_profile")
    result.pop("trust_revoked")
    policy = await native_policy(db, settings, row["server"], row["native_account_mode"])
    trust_current = trusted_admission_current(row, settings, policy)
    if not trust_current and result["actual"] != "INTEGRITY_FAILURE":
        result.update(actual="DIRECTORY_UNAVAILABLE", access_status=None)
        policy = None
    include_controls(result, policy)
    company = policy["company"] if policy else settings.mt5_monitor_companies.get(row["server"], "EXNESS")
    adapter = Mt5MonitoringAdapter(row if trust_current else dict(row, actual=result["actual"]), company)
    verification = await adapter.test_connection(account_id=row["account_id"])
    result.update(capabilities=verification.details, investor_session_current=verification.ok)
    if trust_current and row["snapshot"] is not None and row["account_id"]:
        result["last_observed_balance"] = await adapter.get_balance(row["account_id"])
    return result


@router.post("/{connection_id}/{action}", status_code=202, dependencies=[Depends(secure_request)])
async def operate(
    connection_id: UUID,
    action: Literal[
        "start",
        "stop",
        "reconnect",
        "resync",
        "rotate",
        "disconnect",
        "delete",
        "prefer-monitor",
        "prefer-bridge",
        "pause-history",
        "resume-history",
    ],
    request: Request,
    idempotency_key: UUID = Header(),
    user=Depends(require_admin),
    db=Depends(get_db),
    settings=Depends(get_settings),
):
    cid = str(connection_id)
    body = await secret_body(request, Password) if action == "rotate" else None
    key = vault_key(settings) if body else None
    intent = intent_for(action, cid, body, key)
    if replay := await begin(db, user, idempotency_key, intent):
        return replay
    row = (
        (await db.execute(select(connections).where(connections.c.id == cid).with_for_update()))
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise HTTPException(404)
    if row["actual"] == "ARCHIVED":
        raise HTTPException(409, "Monitoring connection is archived")
    if action in {"start", "reconnect", "rotate", "resync"} and (
        row["gateway_owner"] == "NATIVE"
        and not await native_policy(db, settings, row["server"], row["native_account_mode"])
    ):
        raise HTTPException(409, "Native broker server policy is unavailable")
    if action == "rotate" and row["gateway_owner"] == "LEGACY" and row["credential"] is None:
        raise HTTPException(409, "Migrate the disconnected registration to Native before replacing its password")
    changes = {}
    if action == "delete":
        if (row["desired"] != "STOPPED" or row["actual"] != "STOPPED" or row["credential"] is not None
                or any(row[field] is not None for field in SESSION_FIELDS)):
            raise HTTPException(409, "Disconnect and drain the monitoring connection before deletion")
        if await requires_archive(db, row):
            await db.execute(update(connections).where(connections.c.id == cid).values(
                actual="ARCHIVED", epoch=row["epoch"] + 1,
            ))
            return await finish(db, user, idempotency_key, intent, "archive", cid)
        await db.execute(delete(connections).where(connections.c.id == cid))
        return await finish(db, user, idempotency_key, intent, "delete", cid)
    if action in {"prefer-monitor", "prefer-bridge"}:
        if row["account_id"] is None:
            raise HTTPException(409, "Canonical account unavailable")
        account = await db.scalar(
            select(TradingAccount).where(TradingAccount.id == row["account_id"]).with_for_update()
        )
        if account is None or (action == "prefer-bridge" and account.api_key_prefix == "monitor-only"):
            raise HTTPException(409, "Bridge credential unavailable")
        if action == "prefer-monitor":
            admission = await wss_admission.get_admission(db, cid)
            if admission and admission["profile"].get("method") == wss_admission.TRUSTED_REAL:
                raise HTTPException(409, "Trusted REAL Pilot does not change Bridge ownership")
            if describe_connection(row)["actual"] != "LIVE":
                raise HTTPException(409, "Fresh attested session required")
        changes.update(
            pending_source="MT5_MONITORING" if action == "prefer-monitor" else "TRADING_BRIDGE",
            actual="PROVISIONING" if row["desired"] == "RUNNING" else "STOPPED",
        )
    elif action in {"pause-history", "resume-history"}:
        if row["history_paused"] != (action == "pause-history"):
            changes["history_paused"] = action == "pause-history"
    elif action == "rotate":
        version = row["credential_version"] + 1
        changes.update(
            credential_version=version,
            credential=encrypt(body, key, settings, cid, version),
            actual="PROVISIONING" if row["desired"] == "RUNNING" else "STOPPED",
        )
    elif action in {"stop", "disconnect"}:
        if row["desired"] != "STOPPED":
            changes.update(
                desired="STOPPED",
                actual="STOPPED",
                pending_source="TRADING_BRIDGE" if row["source_override"] == "MT5_MONITORING" else None,
            )
        if action == "disconnect" and row["credential"] is not None:
            changes.update(credential=None)
    elif row["credential"] is None:
        raise HTTPException(409, "Replace credential before starting")
    elif action == "resync" and row["actual"] != "LIVE":
        raise HTTPException(409, "Active verified session required")
    elif action != "start" or row["desired"] != "RUNNING":
        phases = {"resync": "BACKFILLING", "reconnect": "RECONNECTING"}
        changes.update(desired="RUNNING", actual=phases.get(action, "PROVISIONING"))
    if action == "resync":
        changes.update(history_from=None, history_until=None, history_paused=False, history_error=None)
    if changes:
        changes.update(dict.fromkeys(SESSION_FIELDS))
        if (row["gateway_owner"] == "NATIVE" and (row["projection"] or {}).get("source") == "MT5_MONITORING"
                and action in {"stop", "disconnect", "rotate", "reconnect", "resync"}):
            changes["published_cursor"] = row["projection_cursor"]
        await db.execute(update(connections).where(connections.c.id == cid).values(**changes, epoch=row["epoch"] + 1))
    return await finish(db, user, idempotency_key, intent, action, cid)


SESSION_FIELDS = (
    "lease_owner", "lease_expires", "stream_session", "live_session",
    "native_session_binding", "native_credential_claim",
)


async def requires_archive(db, row):
    if (row["account_id"] or row["published_cursor"] or row["projection_cursor"]
            or any(row[field] is not None for field in ("history_from", "history_until", "snapshot", "projection"))):
        return True
    identity = select(TradingAccount.id).where(
        (TradingAccount.id == row["id"])
        | ((TradingAccount.mt5_login == row["login"]) & (TradingAccount.mt5_server == row["server"])),
    ).exists()
    receipt = select(receipts.c.connection_id).where(receipts.c.connection_id == row["id"]).exists()
    admission = select(native_wss_admissions.c.connection_id).where(
        native_wss_admissions.c.connection_id == row["id"],
    ).exists()
    return bool(await db.scalar(select(identity | receipt | admission)))
