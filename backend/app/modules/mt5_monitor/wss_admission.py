"""An operator-approved, account-scoped trust record for Native WSS captures."""

import json
import time
from decimal import ROUND_HALF_UP, Decimal, localcontext
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.modules.balance_ledger.service import digest
from app.modules.mt5_monitor.history_export import Amount, Ticket
from app.modules.mt5_monitor.schema_v1 import native_wss_admissions

MONEY_FIELDS = ("profit", "commission", "swap", "fee")
TOTAL_FIELDS = ("balance", "credit", "profit", "equity", "margin", "margin_free", "margin_level")
MAX_REFERENCE_AGE_MS = 180_000
PROFILE_VERSION = 1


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
    if "approved_at_ms" not in profile and profile["expires_at_ms"] <= time.time_ns() // 1_000_000:
        return None
    return {
        "id": admission["admission_id"],
        "approved": "approved_at_ms" in profile,
        **{key: profile[key] for key in ("version", "currency", "currency_digits", "anchor", "symbols")},
        "build": profile.get("build", 0),
        "wire_shape": profile.get("wire_shape", ""),
    }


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
