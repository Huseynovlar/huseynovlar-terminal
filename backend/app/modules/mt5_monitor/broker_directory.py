"""Exness Native server policy. Directory requests never dial user-supplied names."""

import re
import time
from ipaddress import ip_address
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import case, insert, select, text, update

from app.db.models import AuditLog, ExnessProfile
from app.modules.mt5_monitor.ownership import allows_real_observation, native_key, native_server_modes
from app.modules.mt5_monitor.schema_v1 import broker_directory, connections, native_wss_admissions

AccountMode = Literal["DEMO", "REAL"]
BrokerID = Literal["EXNESS"]
SERVER_NAME = r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}"
DNS_NAME = r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?"
PRIVATE_SUFFIXES = {"local", "localhost", "internal", "onion", "arpa"}
VERIFICATION_MAX_AGE = 30 * 24 * 60 * 60


def exact_name(value: str) -> str:
    value = value.strip()
    if not re.fullmatch(SERVER_NAME, value) or "." in value or value.isdecimal():
        raise ValueError("Expected exact broker server name")
    return value


class ServerLookup(BaseModel):
    model_config = ConfigDict(extra="forbid")
    server: str = Field(min_length=1, max_length=128)
    account_mode: AccountMode
    broker_id: BrokerID = "EXNESS"

    @field_validator("server")
    @classmethod
    def server_name(cls, value):
        return exact_name(value)


class AccessPoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    address: str = Field(max_length=257)
    tls_name: str = Field(max_length=253, pattern=f"^{DNS_NAME}$")

    @field_validator("tls_name")
    @classmethod
    def public_tls_name(cls, value):
        if value.rsplit(".", 1)[-1] in PRIVATE_SUFFIXES:
            raise ValueError("Expected public TLS name")
        return value

    @field_validator("address")
    @classmethod
    def public_https(cls, value):
        host, separator, port = value.rpartition(":")
        if not separator or port != "443":
            raise ValueError("Expected access point on port 443")
        if host.startswith("[") and host.endswith("]"):
            host = host[1:-1]
        try:
            ip = ip_address(host)
        except ValueError:
            if (not re.fullmatch(DNS_NAME, host) or host != value[:-4]
                    or host.rsplit(".", 1)[-1] in PRIVATE_SUFFIXES):
                raise ValueError("Expected public access point") from None
        else:
            if not ip.is_global or ip.is_multicast or ip.is_reserved or getattr(ip, "scope_id", None) is not None:
                raise ValueError("Expected public access point")
            if value != (f"[{ip.compressed}]:443" if ip.version == 6 else f"{ip}:443"):
                raise ValueError("Expected canonical access point address")
        return value


class Approval(ServerLookup):
    company: str = Field(min_length=1, max_length=256)
    profile_id: UUID | None = None
    aliases: list[str] = Field(default_factory=list, max_length=32)
    account_types: list[Literal["STANDARD", "STANDARD_CENT", "PRO", "RAW_SPREAD", "ZERO"]] = Field(
        default_factory=list, max_length=5
    )
    region: str | None = Field(default=None, max_length=64)
    endpoints: list[AccessPoint] = Field(min_length=1, max_length=3)
    evidence_ref: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$")

    @field_validator("aliases")
    @classmethod
    def aliases_are_names(cls, values):
        return [exact_name(value) for value in values]

    @field_validator("company", "region")
    @classmethod
    def clean_label(cls, value):
        if value is not None and (not value.strip() or any(not char.isprintable() for char in value)):
            raise ValueError("Expected a printable label")
        return value.strip() if value is not None else None


class DirectoryCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    server: str = Field(min_length=1, max_length=128)
    metaquotes_demo_hint: bool
    endpoints: list[AccessPoint] = Field(min_length=1, max_length=3)

    @field_validator("server")
    @classmethod
    def server_name(cls, value):
        return exact_name(value)


class DirectoryDiscovery(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    observed_at_ms: int
    candidates: list[DirectoryCandidate] = Field(max_length=192)


def configured_servers(settings):
    return {
        name for token in settings.mt5_monitor_servers.split(",")
        if re.fullmatch(SERVER_NAME, name := token.strip())
        and (not settings.mt5_monitor_companies or settings.mt5_monitor_companies.get(name))
    }


def configured_rows(settings):
    admitted = native_server_modes(settings)
    return [
        {
            "server": server, "company": settings.mt5_monitor_companies.get(server, "Exness"),
            "account_mode": mode, "verification": "CONFIGURED", "availability": "UNKNOWN",
            "source": "INSTALLATION_CONFIG", "verified_at": None, "account_types": [], "region": None,
            "aliases": [alias for alias, target in settings.mt5_monitor_server_aliases.items() if target == server],
            "admitted": admitted.get(server) == mode,
            "broker_id": "EXNESS", "protocol": "MT5_WEBTERMINAL",
        }
        for server in sorted(configured_servers(settings))
        for mode in [settings.mt5_monitor_native_server_modes.get(server)]
        if mode is not None
    ]


def verified(row, settings):
    return (
        row["enabled"] and 0 <= int(time.time()) - row["verified_at"] <= VERIFICATION_MAX_AGE
        and all(endpoint["tls_name"] in settings.mt5_monitor_directory_tls_names for endpoint in row["endpoints"])
    )


def admitted(row, settings):
    return (
        verified(row, settings) and native_key(settings) is not None
        and (row["account_mode"] == "DEMO" or allows_real_observation(settings))
    )


def public_entry(row, settings):
    return {
        **{key: row[key] for key in ("server", "company", "account_mode", "account_types", "region", "aliases",
                                     "verified_at")},
        "verification": "OPERATOR_VERIFIED" if verified(row, settings) else "UNAVAILABLE",
        "availability": "UNKNOWN",
        "source": "OPERATOR_APPROVAL",
        "broker_id": "EXNESS",
        "protocol": "MT5_WEBTERMINAL",
        "admitted": admitted(row, settings),
    }


async def directory_rows(db):
    return (await db.execute(
        select(broker_directory).order_by(broker_directory.c.server_key, broker_directory.c.account_mode)
    )).mappings().all()


async def public_catalog(db, settings):
    rows = await directory_rows(db)
    persisted = {(row["server_key"], row["account_mode"]) for row in rows}
    return [
        entry for entry in configured_rows(settings)
        if (entry["server"].lower(), entry["account_mode"]) not in persisted
    ] + [public_entry(row, settings) for row in rows]


def static_policy(settings, server, mode):
    if mode is not None and native_server_modes(settings).get(server) == mode:
        return {"company": settings.mt5_monitor_companies[server], "endpoints": None, "profile_id": None,
                "aliases": [alias for alias, target in settings.mt5_monitor_server_aliases.items() if target == server]}
    return None


def server_names(server, aliases):
    return {server.lower(), *(alias.lower() for alias in aliases)}


async def assignment_policies(db, settings):
    rows = await directory_rows(db)
    persisted = {(row["server_key"], row["account_mode"]) for row in rows}
    policies = {(server, mode): static_policy(settings, server, mode)
                for server, mode in native_server_modes(settings).items()
                if (server.lower(), mode) not in persisted}
    for row in rows:
        if admitted(row, settings):
            policies[row["server"], row["account_mode"]] = row
    return policies


async def native_policy(db, settings, server, mode):
    if mode is None or native_key(settings) is None or mode == "REAL" and not allows_real_observation(settings):
        return None
    row = (await db.execute(select(broker_directory).where(
        broker_directory.c.server_key == server.lower(), broker_directory.c.account_mode == mode,
    ))).mappings().one_or_none()
    if row is not None:
        return row if row["server"] == server and admitted(row, settings) else None
    return static_policy(settings, server, mode)


def directory_name_available(row, settings):
    server = row["server"]
    servers = {name.lower(): name for name in configured_servers(settings)}
    aliases = {alias.lower(): target for alias, target in settings.mt5_monitor_server_aliases.items()}
    configured = servers.get(row["server_key"])
    if configured is not None and (
        configured != server
        or settings.mt5_monitor_companies.get(server, "Exness") != row["company"]
        or settings.mt5_monitor_native_server_modes.get(server) not in (None, row["account_mode"])
        or settings.mt5_monitor_profile_by_server.get(server, row["profile_id"]) != row["profile_id"]
    ):
        return False
    return row["server_key"] not in aliases and all(
        name.lower() not in servers and aliases.get(name.lower(), server) == server for name in row["aliases"]
    )


async def serialize_updates(db):
    # Serialize cross-mode canonical names and aliases within the existing database.
    if db.bind.dialect.name == "postgresql":
        await db.execute(text("SELECT pg_advisory_xact_lock(3735549528416186)"))


async def fence_connections(db, server, mode):
    await db.execute(update(connections).where(
        connections.c.server == server, connections.c.native_account_mode == mode,
        connections.c.gateway_owner == "NATIVE",
    ).values(
        epoch=connections.c.epoch + 1, lease_owner=None, lease_expires=None,
        native_credential_claim=None, native_session_binding=None, live_session=None, stream_session=None,
        published_cursor=case(
            (connections.c.projection["source"].as_string() == "MT5_MONITORING", connections.c.projection_cursor),
            else_=connections.c.published_cursor,
        ),
        actual=case((connections.c.desired == "RUNNING", "PROVISIONING"), else_=connections.c.actual),
    ))


async def revoke_server_admissions(db, server, mode):
    from app.modules.mt5_monitor.ingress import invalidate_wss_admission
    from app.modules.mt5_monitor.wss_admission import TRUSTED_REAL

    pilots = (await db.execute(select(connections).join(
        native_wss_admissions, connections.c.id == native_wss_admissions.c.connection_id,
    ).where(
        connections.c.server == server, connections.c.native_account_mode == mode,
        native_wss_admissions.c.profile["method"].as_string() == TRUSTED_REAL,
        native_wss_admissions.c.revoked_reason.is_(None),
    ).with_for_update(of=connections))).mappings().all()
    for row in pilots:
        await invalidate_wss_admission(db, row, "SERVER_POLICY_CHANGED")
    await db.execute(update(native_wss_admissions).where(
        native_wss_admissions.c.connection_id.in_(select(connections.c.id).where(
            connections.c.server == server, connections.c.native_account_mode == mode,
            connections.c.gateway_owner == "NATIVE",
        )),
        native_wss_admissions.c.revoked_reason.is_(None),
    ).values(revoked_reason="SERVER_POLICY_CHANGED"))


async def approve(db, settings, body):
    await serialize_updates(db)
    server_key = body.server.lower()
    values = body.model_dump(mode="json", exclude={"server", "account_mode", "broker_id"})
    values["aliases"] = list(dict.fromkeys([
        *values["aliases"],
        *(alias for alias, target in settings.mt5_monitor_server_aliases.items() if target == body.server),
    ]))
    values.update(server=body.server, server_key=server_key, account_mode=body.account_mode,
                  verified_at=int(time.time()), enabled=True)
    if not directory_name_available(values, settings):
        raise HTTPException(409, "Server name conflicts with installation configuration")
    if len({(entry.address, entry.tls_name) for entry in body.endpoints}) != len(body.endpoints):
        raise HTTPException(422, "Duplicate access point")
    if any(entry.tls_name not in settings.mt5_monitor_directory_tls_names for entry in body.endpoints):
        raise HTTPException(422, "TLS name is outside the broker trust policy")
    if body.profile_id is not None and await db.scalar(select(ExnessProfile.id).where(
        ExnessProfile.id == str(body.profile_id), ExnessProfile.is_archived.is_(False),
    )) is None:
        raise HTTPException(422, "Broker profile unavailable")
    names = {server_key, *(alias.lower() for alias in values["aliases"])}
    if len(names) != 1 + len(values["aliases"]):
        raise HTTPException(422, "Duplicate server name or alias")
    prior = None
    for row in await directory_rows(db):
        if row["server_key"] == server_key:
            if (row["server"], row["company"], row["profile_id"]) != (body.server, body.company, values["profile_id"]):
                raise HTTPException(409, "Canonical server identity differs")
            if row["account_mode"] == body.account_mode:
                prior = row
        elif names.intersection({row["server_key"], *(alias.lower() for alias in row["aliases"])}):
            raise HTTPException(409, "Server name or alias already assigned")
    if prior:
        await db.execute(update(broker_directory).where(
            broker_directory.c.server_key == server_key, broker_directory.c.account_mode == body.account_mode,
        ).values(**values))
        if not prior["enabled"] or prior["endpoints"] != values["endpoints"]:
            await fence_connections(db, body.server, body.account_mode)
        if ({point["tls_name"] for point in prior["endpoints"]}
                != {point["tls_name"] for point in values["endpoints"]}):
            await revoke_server_admissions(db, body.server, body.account_mode)
    else:
        await db.execute(insert(broker_directory).values(**values))
        if static_policy(settings, body.server, body.account_mode):
            await fence_connections(db, body.server, body.account_mode)
            await revoke_server_admissions(db, body.server, body.account_mode)
    return values


async def withdraw(db, body):
    await serialize_updates(db)
    row = (await db.execute(select(broker_directory).where(
        broker_directory.c.server_key == body.server.lower(), broker_directory.c.account_mode == body.account_mode,
    ))).mappings().one_or_none()
    if not row:
        raise HTTPException(404, "Directory entry unavailable")
    if row["enabled"]:
        await db.execute(update(broker_directory).where(
            broker_directory.c.server_key == row["server_key"], broker_directory.c.account_mode == row["account_mode"],
        ).values(enabled=False))
        await fence_connections(db, row["server"], row["account_mode"])
        await revoke_server_admissions(db, row["server"], row["account_mode"])
    return dict(row, enabled=False)


async def refresh_endpoints(db, settings, report):
    """Accept fresh points only under the SNI approved for this exact server."""
    candidates = {entry.server: entry for entry in report.candidates}
    for row in await directory_rows(db):
        candidate = candidates.get(row["server"])
        if not candidate or not verified(row, settings) or report.observed_at_ms // 1000 < row["verified_at"]:
            continue
        trusted = {point["tls_name"] for point in row["endpoints"]}
        observed = [point.model_dump() for point in candidate.endpoints if point.tls_name in trusted]
        if {point["tls_name"] for point in observed} != trusted:
            continue
        try:
            for point in observed:
                ip_address(point["address"].rsplit(":", 1)[0].strip("[]"))
        except ValueError:
            continue
        points = [point for point in row["endpoints"] if point in observed]
        points.extend(point for point in observed if point not in points)
        await db.execute(update(broker_directory).where(
            broker_directory.c.server_key == row["server_key"],
            broker_directory.c.account_mode == row["account_mode"],
        ).values(endpoints=points, verified_at=min(int(time.time()), report.observed_at_ms // 1000)))
        if points != row["endpoints"]:
            await fence_connections(db, row["server"], row["account_mode"])
            db.add(AuditLog(
                user_name="Native Gateway", action="monitor.catalog.refresh", resource_type="mt5_broker_server",
                resource_id=row["server"], client_type="Gateway", verification_method="Signed discovery",
                details={"account_mode": row["account_mode"], "evidence_ref": row["evidence_ref"]},
            ))
