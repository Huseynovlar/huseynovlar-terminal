"""Short-lived, operator-scoped raw deal exports from the active broker session."""

import hashlib
import hmac
import json
import os
from datetime import UTC, date, datetime, time, timedelta
from time import time as unix_time
from typing import Annotated
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator
from redis.exceptions import RedisError

from app.core.raw_json_cache import get_shared_raw_cache_redis

TTL = 180
MAX_BYTES = 2 * 1024 * 1024
NO_STORE = {"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"}
Ticket = Annotated[str, Field(pattern=r"^[0-9]{1,19}$")]
Amount = Annotated[str, Field(pattern=r"^-?[0-9]{1,26}(\.[0-9]{1,324})?$")]


class ExportDate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    day: date
    through: date | None = None

    def interval(self):
        today = datetime.now(UTC).date()
        last = self.through or self.day
        if not date(2000, 1, 1) <= self.day <= last < today or (last - self.day).days >= 31:
            raise HTTPException(422, "Select up to 31 completed UTC days")
        start = datetime.combine(self.day, time.min, tzinfo=UTC)
        end = datetime.combine(last + timedelta(days=1), time.min, tzinfo=UTC)
        return int(start.timestamp()), int(end.timestamp())


class ExportDeal(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ticket: Ticket
    order: Ticket
    position: Ticket
    time_msc: int = Field(gt=0)
    symbol: str = Field(max_length=64)
    type: int = Field(ge=0, le=2**32 - 1)
    entry: int = Field(ge=0, le=2**32 - 1)
    reason: int = Field(ge=0, le=2**32 - 1)
    volume: Amount
    price: Amount
    profit: Amount
    commission: Amount
    swap: Amount
    fee: Amount


class ExportResult(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    job: UUID
    currency: str = Field(pattern=r"^[A-Z]{3,8}$")
    deals: list[ExportDeal] = Field(max_length=16000)

    @model_validator(mode="after")
    def unique_tickets(self):
        if len({int(deal.ticket) for deal in self.deals}) != len(self.deals) or any(
            not 0 < int(deal.ticket) < 2**63 or deal.ticket.startswith("0") for deal in self.deals
        ):
            raise ValueError("Invalid deal ticket set")
        return self


def job_key(connection: str) -> str:
    return f"mt5-monitor:history-export:request:{connection}"


def result_key(job: dict) -> str:
    return f"mt5-monitor:history-export:result:{job['job']}"


async def cache():
    redis = await get_shared_raw_cache_redis()
    if redis is None:
        raise HTTPException(503, "History export storage unavailable")
    return redis


async def optional_jobs(rows):
    if not rows:
        return set()
    redis = await get_shared_raw_cache_redis()
    if redis is None:
        return set()
    try:
        found = await redis.mget([job_key(row["id"]) for row in rows])
    except RedisError:
        return set()
    return {row["id"] for row, value in zip(rows, found, strict=True) if value is not None}


async def get_job(redis, row):
    try:
        raw = await redis.get(job_key(row["id"]))
    except RedisError:
        raise HTTPException(503, "History export storage unavailable") from None
    job = json.loads(raw) if raw else None
    if job and job["expires"] > unix_time() and all(
        job[key] == row[key] for key in ("epoch", "native_credential_claim", "lease_owner")
    ):
        return job
    return None


async def save(redis, key, value, *, ttl=TTL):
    try:
        return await redis.set(key, value, ex=ttl, nx=True)
    except RedisError:
        raise HTTPException(503, "History export storage unavailable") from None


async def get_result(redis, job):
    try:
        return await redis.get(result_key(job))
    except RedisError:
        raise HTTPException(503, "History export storage unavailable") from None


def _cipher(key, job):
    context = json.dumps(job, sort_keys=True, separators=(",", ":")).encode()
    return AESGCM(hmac.digest(key, b"mt5-history-export-v1", hashlib.sha256)), context


def encrypt_result(raw, key, job):
    cipher, context = _cipher(key, job)
    nonce = os.urandom(12)
    return nonce + cipher.encrypt(nonce, raw, context)


def decrypt_result(raw, key, job):
    cipher, context = _cipher(key, job)
    try:
        return cipher.decrypt(raw[:12], raw[12:], context)
    except (ValueError, InvalidTag):
        raise HTTPException(409, "History export expired") from None
