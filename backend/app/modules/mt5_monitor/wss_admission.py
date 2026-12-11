"""An operator-approved, account-scoped trust record for Native WSS captures."""

import json
import time
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import insert, select

from app.modules.balance_ledger.service import digest
from app.modules.mt5_monitor.history_export import Amount, Ticket
from app.modules.mt5_monitor.ownership import trusted_demo_key, trusted_real_key
from app.modules.mt5_monitor.schema_v1 import native_wss_admissions

MONEY_FIELDS = ("profit", "commission", "swap", "fee")
TOTAL_FIELDS = ("balance", "credit", "profit", "equity", "margin", "margin_free", "margin_level")
MAX_REFERENCE_AGE_MS = 180_000
PROFILE_VERSION = 1
TRUSTED_DEMO = "TRUSTED_DEMO"
TRUSTED_REAL = "TRUSTED_REAL_PILOT"
LIVE_FIELDS = (*TOTAL_FIELDS, "leverage", "positions", "orders")
HISTORY_FIELDS = tuple(f"history_{field}" for field in MONEY_FIELDS) + ("history_orders",)
Assurance = Literal["PROFILE_RECONCILED", "OBSERVED_ONLY", "UNVERIFIED", "NOT_APPLICABLE"]


class DealReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ticket: Ticket
    time_msc: int = Field(gt=0)
    profit: Amount
    commission: Amount
    swap: Amount
    fee: Amount | None = None


class FeeReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ticket: Ticket
    fee: Amount
    magic: Ticket | None = None


class SymbolRule(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    symbol: str = Field(min_length=1, max_length=32)
    calc_mode: int = Field(ge=0, le=255)
    contract_size: Amount
    initial_margin: Amount
    maintenance_margin: Amount
    hedged_margin: Amount
    margin_currency: str = Field(pattern=r"^[A-Z]{3}$")
    margin_rates: dict[str, Amount] = Field(max_length=8)
    maintenance_rates: dict[str, Amount] = Field(max_length=8)
    conversion_symbol: str = Field(default="", max_length=32)


class OpenReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ticket: Ticket
    symbol: str = Field(min_length=1, max_length=64)
    kind: int = Field(ge=0, le=7)
    digits: int = Field(ge=0, le=12)
    volume: Amount
    price: Amount
    sl: Amount
    tp: Amount


class TerminalReference(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal[1]
    login: Ticket
    server: str = Field(min_length=1, max_length=128)
    currency: Literal["USD", "USC"]
    currency_digits: int = Field(ge=0, le=8)
    from_utc: int
    until_utc: int
    captured_at_ms: int = Field(gt=0)
    totals: dict[str, Amount] = Field(min_length=7, max_length=7)
    position_tickets: list[Ticket] = Field(max_length=4096)
    order_tickets: list[Ticket] = Field(max_length=4096)
    positions: list[OpenReference] = Field(max_length=4096)
    orders: list[OpenReference] = Field(max_length=4096)
    position_magic: dict[Ticket, Ticket] = Field(default_factory=dict, max_length=4096)
    order_magic: dict[Ticket, Ticket] = Field(default_factory=dict, max_length=4096)
    fees: list[FeeReference] = Field(max_length=16000)
    symbols: list[SymbolRule] = Field(max_length=256)


class StartAdmission(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    job: UUID
    statement_login: Ticket
    statement_server: str = Field(min_length=1, max_length=128)
    statement_currency: Literal["USD", "USC"]
    deals: list[DealReference] = Field(min_length=1, max_length=16000)
    reference: TerminalReference


class CaptureAnchor(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    start: int = Field(gt=0, alias="from")
    until: int = Field(gt=0)
    count: int = Field(ge=1, le=16000)
    digest: str = Field(pattern=r"^[a-f0-9]{64}$")


class DemoControl(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    login: Ticket
    balance: Amount
    anchor: CaptureAnchor


class TrustedDemoProfile(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(gt=0)
    tls_name: str = Field(min_length=1, max_length=253)
    profile_id: str = Field(min_length=1, max_length=36)
    build: int = Field(gt=0, le=65535)
    wire_shape: str = Field(pattern=r"^[a-f0-9]{64}$")
    currency: Literal["USD", "USC"]
    currency_digits: Literal[2]
    symbols: list[SymbolRule] = Field(max_length=256)
    controls: tuple[DemoControl, DemoControl] = Field(strict=False)
    posting_fields: list[Literal["profit", "commission", "swap", "fee"]] = Field(min_length=4, max_length=4)
    evidence_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")


class TrustedRealProfile(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    connection_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    account_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    profile_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    broker_id: Literal["EXNESS"]
    account_type: Literal["STANDARD_CENT"]
    account_mode: Literal["REAL"]
    server: str = Field(min_length=1, max_length=128)
    company: str = Field(min_length=1, max_length=256)
    login: str = Field(pattern=r"^[1-9][0-9]{0,19}$")
    tls_names: list[str] = Field(min_length=1, max_length=3)
    build: int = Field(gt=0, le=65535)
    wire_shape: str = Field(pattern=r"^[a-f0-9]{64}$")
    currency: Literal["USC"]
    currency_digits: Literal[2]
    revision: int = Field(gt=0)
    evidence_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    issued_at_ms: int = Field(gt=0)
    expires_at_ms: int = Field(gt=0)
    anchor: CaptureAnchor
    symbols: list[SymbolRule] = Field(max_length=0)
    field_assurance: dict[str, Assurance]

    @property
    def live_ready(self):
        return all(self.field_assurance.get(field) == "PROFILE_RECONCILED" for field in LIVE_FIELDS
                   if field != "margin_level") and self.field_assurance.get("margin_level") in {
                       "PROFILE_RECONCILED", "NOT_APPLICABLE",
                   }

    @property
    def history_ready(self):
        return all(self.field_assurance.get(field) == "PROFILE_RECONCILED" for field in HISTORY_FIELDS)


def trusted_real_profile(settings, row, directory):
    if trusted_real_key(settings) is None or not directory or not directory.get("endpoints"):
        return None
    try:
        profile = TrustedRealProfile.model_validate(settings.mt5_monitor_trusted_real_profile)
        for identity in (profile.connection_id, profile.account_id, profile.profile_id):
            if str(UUID(identity)) != identity:
                return None
    except ValueError:
        return None
    now = time.time_ns() // 1_000_000
    if (
        (row["id"], row["server"], row["login"], row["native_account_mode"]) !=
        (profile.connection_id, profile.server, profile.login, "REAL")
        or row["account_id"] not in {None, profile.account_id}
        or directory["profile_id"] != profile.profile_id
        or directory["company"] != profile.company
        or directory["server"] != profile.server
        or "STANDARD_CENT" not in directory["account_types"]
        or set(profile.tls_names) != {endpoint["tls_name"] for endpoint in directory["endpoints"]}
        or len(set(profile.tls_names)) != len(profile.tls_names)
        or not 0 < profile.expires_at_ms - profile.issued_at_ms <= 72 * 3600 * 1000
        or not profile.issued_at_ms <= now < profile.expires_at_ms
        or not 0 < profile.anchor.until - profile.anchor.start <= 86400 or profile.anchor.until > now // 1000
        or not profile.field_assurance.keys() <= set(LIVE_FIELDS + HISTORY_FIELDS)
        or any(value == "NOT_APPLICABLE" and field != "margin_level"
               for field, value in profile.field_assurance.items())
    ):
        return None
    return profile


def real_status(profile):
    assurance = profile["field_assurance"]
    return {
        "method": TRUSTED_REAL, "identity_assurance": "GATEWAY_SESSION",
        "profile_revision": profile["revision"], "expires_at_ms": profile["expires_at_ms"],
        "field_assurance": {field: assurance.get(field, "UNVERIFIED") for field in LIVE_FIELDS + HISTORY_FIELDS},
        "live_ready": profile["live_ready"], "history_ready": profile["history_ready"],
    }


def trusted_demo_profile(settings, server, mode, directory):
    if mode != "DEMO" or trusted_demo_key(settings) is None or not directory or not directory.get("endpoints"):
        return None
    try:
        profile = TrustedDemoProfile.model_validate(settings.mt5_monitor_trusted_demo_profiles.get(server))
    except ValidationError:
        return None
    a, b = profile.controls
    if (
        directory["profile_id"] != profile.profile_id
        or any(endpoint["tls_name"] != profile.tls_name for endpoint in directory["endpoints"])
        or a.login.lstrip("0") == b.login.lstrip("0") or Decimal(a.balance) == Decimal(b.balance)
        or (a.anchor.start, a.anchor.until) != (b.anchor.start, b.anchor.until)
        or a.anchor.digest == b.anchor.digest
        or not 0 < a.anchor.until - a.anchor.start <= 86400 or a.anchor.until > int(time.time())
        or set(profile.posting_fields) != set(MONEY_FIELDS)
        or len({rule.symbol for rule in profile.symbols}) != len(profile.symbols)
    ):
        return None
    return profile


async def seed_trusted_demo(db, connection_id, admission_id, login, server, profile, operator):
    fields = profile.model_dump(mode="json", exclude={"controls", "tls_name", "profile_id"})
    anchor = profile.controls[0].anchor
    fields.update(
        method=TRUSTED_DEMO, version=PROFILE_VERSION, login=login, server=server, operator=str(operator),
        policy_digest=digest(profile.model_dump(mode="json")),
        anchor={"from": anchor.start, "until": anchor.until, "count": 0, "digest": ""},
    )
    await db.execute(insert(native_wss_admissions).values(
        connection_id=connection_id, admission_id=admission_id, profile=fields,
    ))


def matches_trusted_policy(stored, current):
    return current is not None and stored.get("policy_digest") == digest(current.model_dump(mode="json"))


def real_policy_digest(profile, settings):
    return digest({
        "profile": profile.model_dump(mode="json"),
        "signer_public_key": trusted_real_key(settings).public_bytes_raw().hex(),
    })


def matches_real_policy(stored, current, settings):
    return current is not None and stored.get("policy_digest") == real_policy_digest(current, settings)


def trusted_anchor_conflict(login, anchor, policy, peers):
    if anchor is None:
        return "DEMO_ANCHOR_REQUIRED"
    for control in policy.controls:
        if (anchor.start, anchor.until) != (control.anchor.start, control.anchor.until):
            return "DEMO_ANCHOR_WINDOW"
        if login == control.login.lstrip("0"):
            if anchor != control.anchor:
                return "DEMO_CONTROL_ANCHOR_MISMATCH"
        elif anchor.digest == control.anchor.digest:
            return "DEMO_CONTROL_ANCHOR_COLLISION"
    for peer in peers:
        previous = peer["profile"]["anchor"]
        if (anchor.start, anchor.until, anchor.digest) == (previous["from"], previous["until"], previous["digest"]):
            return "DEMO_PEER_ANCHOR_COLLISION"
    return None


def money_at(value, places):
    with localcontext() as ctx:
        ctx.prec = 40
        return Decimal(value).quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)


def prepare_profile(submission, export_raw, row):
    observed = json.loads(export_raw)
    reference = submission.reference
    expected = (row["login"], row["server"], observed["currency"])
    if ((submission.statement_login, submission.statement_server, submission.statement_currency) != expected
            or (reference.login, reference.server, reference.currency) != expected
            or (reference.from_utc, reference.until_utc) != (observed["from"], observed["until"])):
        raise HTTPException(422, "MT5 report or export identity and period differ")
    now = time.time_ns() // 1_000_000
    if not -5000 <= now - reference.captured_at_ms <= MAX_REFERENCE_AGE_MS:
        raise HTTPException(422, "The MT5 account snapshot has expired")
    if (sorted(reference.position_tickets) != sorted(item.ticket for item in reference.positions)
            or sorted(reference.order_tickets) != sorted(item.ticket for item in reference.orders)):
        raise HTTPException(422, "The MT5 open-item evidence is incomplete")
    if set(reference.totals) != set(TOTAL_FIELDS):
        raise HTTPException(422, "The MT5 account snapshot is incomplete")
    official = {deal.ticket: deal for deal in submission.deals}
    fees = {deal.ticket: deal.fee for deal in reference.fees}
    captured = {deal["ticket"]: deal for deal in observed["deals"]}
    if (len(official) != len(submission.deals) or len(fees) != len(reference.fees)
            or official.keys() != captured.keys() or fees.keys() != captured.keys()):
        raise HTTPException(422, "History has missing, extra or duplicate deal tickets")
    for ticket, deal in official.items():
        wire = captured[ticket]
        if deal.time_msc // 1000 != wire["time_msc"] // 1000:
            raise HTTPException(422, "A deal timestamp differs from the MT5 report")
        for field in MONEY_FIELDS:
            value = getattr(deal, field)
            if field == "fee" and value is None:
                value = fees[ticket]
            if money_at(value, reference.currency_digits) != money_at(wire[field], reference.currency_digits):
                raise HTTPException(422, f"A deal {field} differs from the MT5 report")
        if money_at(fees[ticket], reference.currency_digits) != money_at(wire["fee"], reference.currency_digits):
            raise HTTPException(422, "A deal fee differs from the MT5 script export")
    if len({rule.symbol for rule in reference.symbols}) != len(reference.symbols):
        raise HTTPException(422, "Duplicate trading symbol specification")
    result = reference.model_dump(
        mode="json", exclude={"fees", "from_utc", "until_utc", "position_magic", "order_magic"},
    )
    result.update(
        version=PROFILE_VERSION,
        anchor={
            "from": observed["from"],
            "until": observed["until"],
            "count": len(captured),
            "digest": digest({"deals": sorted(captured.values(), key=lambda row: int(row["ticket"]))}),
        },
        expires_at_ms=reference.captured_at_ms + MAX_REFERENCE_AGE_MS,
        mt5_export_digest=digest(reference.model_dump(mode="json")),
    )
    return result


async def get_admission(db, connection_id):
    return (await db.execute(select(native_wss_admissions).where(
        native_wss_admissions.c.connection_id == str(connection_id),
    ))).mappings().one_or_none()


def directory_admission(admission):
    if admission is None or admission["revoked_reason"] is not None:
        return None
    profile = admission["profile"]
    trusted = profile.get("method") == TRUSTED_DEMO
    real = profile.get("method") == TRUSTED_REAL
    if (not trusted and (real or "approved_at_ms" not in profile)
            and profile["expires_at_ms"] <= time.time_ns() // 1_000_000):
        return None
    return {
        "id": admission["admission_id"],
        "approved": "approved_at_ms" in profile,
        **{key: profile[key] for key in ("version", "currency", "currency_digits", "anchor", "symbols")},
        "build": profile.get("build", 0),
        "wire_shape": profile.get("wire_shape", ""),
        **({"method": TRUSTED_DEMO} if trusted else {}),
        **({**real_status(profile), "tls_names": profile["tls_names"], "account_id": profile["account_id"]}
           if real else {}),
    }


def compare_peer_history(anchor, peers, now):
    approved = [peer for peer in peers if "approved_at_ms" in peer["profile"]]
    if not approved:
        return None
    comparable = [peer for peer in approved if (
        peer["profile"]["anchor"]["from"], peer["profile"]["anchor"]["until"],
    ) == (anchor["from"], anchor["until"])]
    if any(peer["profile"]["anchor"]["digest"] == anchor["digest"] for peer in comparable):
        return "WSS history duplicates another admitted account for the same UTC window"
    if not any(
        peer["desired"] == "RUNNING" and peer["actual"] == "LIVE"
        and (peer["lease_expires"] or 0) > now / 1000
        and 0 <= now - (peer["captured_at_ms"] or 0) <= 30000
        for peer in comparable
    ):
        return "Two-account isolation requires fresh distinct history for the same UTC window"
    return None


def compare_snapshot(profile, snapshot):
    if (sorted(str(row["ticket"]) for row in snapshot["positions"]) != sorted(profile["position_tickets"])
            or sorted(str(row["ticket"]) for row in snapshot["orders"]) != sorted(profile["order_tickets"])):
        return "MT5 and WSS open tickets differ"
    for group, volume_field in (("positions", "volume"), ("orders", "volume_current")):
        reference = {row["ticket"]: row for row in profile[group]}
        for item in snapshot[group]:
            expected = reference[str(item["ticket"])]
            if (item["symbol"], item["type"]) != (expected["symbol"], expected["kind"]):
                return "MT5 and WSS open-item identity differs"
            for wire, field, places in (
                (volume_field, "volume", 8), ("price_open", "price", expected["digits"]),
                ("sl", "sl", expected["digits"]), ("tp", "tp", expected["digits"]),
            ):
                value = item.get(wire)
                if value is None or money_at(str(value), places) != money_at(expected[field], places):
                    return f"MT5 and WSS open-item {field} differs"
    for field in TOTAL_FIELDS:
        places = 2 if field == "margin_level" else profile["currency_digits"]
        if money_at(profile["totals"][field], places) != money_at(snapshot[field], places):
            return f"MT5 and WSS {field} differ"
    return None
