"""Additive monitor control state. Each installation owns a dedicated database."""

import json
import logging
import time

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Integer,
    MetaData,
    String,
    Table,
    UniqueConstraint,
    false,
    select,
)

metadata = MetaData()
broker_directory = Table(
    "mt5_monitor_broker_directory",
    metadata,
    Column("server_key", String(128), primary_key=True),
    Column("account_mode", String(4), primary_key=True),
    Column("server", String(128), nullable=False),
    Column("company", String(256), nullable=False),
    Column("profile_id", String(36)),
    Column("aliases", JSON, nullable=False),
    Column("account_types", JSON, nullable=False),
    Column("region", String(64)),
    Column("endpoints", JSON, nullable=False),
    Column("enabled", Boolean, nullable=False),
    Column("verified_at", BigInteger, nullable=False),
    Column("evidence_ref", String(120), nullable=False),
    CheckConstraint("account_mode IN ('DEMO', 'REAL')", name="ck_monitor_directory_mode"),
)
connections = Table(
    "mt5_monitor_connections",
    metadata,
    Column("id", String(36), primary_key=True),
    Column("login", String(20), nullable=False),
    Column("server", String(128), nullable=False),
    Column("name", String(120), nullable=False),
    Column("source_epoch", BigInteger, nullable=False, server_default="0"),
    Column("published_cursor", BigInteger, nullable=False, server_default="0"),
    Column("projection_cursor", BigInteger, nullable=False, server_default="0"),
    Column("projection", JSON(none_as_null=True)),
    Column("pending_source", String(24)),
    Column("source_override", String(24)),
    Column("desired", String(16), nullable=False),
    Column("actual", String(32), nullable=False),
    Column("epoch", BigInteger, nullable=False),
    Column("gateway_owner", String(6), nullable=False, server_default="LEGACY"),
    Column("native_account_mode", String(4)),
    Column("native_session_binding", String(64)),
    Column("native_credential_claim", String(36)),
    Column("lease_owner", String(36)),
    Column("lease_expires", BigInteger),
    Column("live_session", String(36)),
    Column("stream_session", String(36)),
    Column("account_id", String(36)),
    Column("native_ledger_enrolled", Boolean, nullable=False, server_default=false()),
    Column("history_paused", Boolean, nullable=False, server_default=false()),
    Column("history_error", String(32)),
    Column("history_from", BigInteger),
    Column("history_until", BigInteger),
    Column("captured_at_ms", BigInteger),
    Column("snapshot", JSON(none_as_null=True)),
    Column("credential_version", Integer, nullable=False),
    Column("credential", JSON(none_as_null=True)),
    UniqueConstraint("server", "login", name="uq_monitor_server_login"),
    CheckConstraint(
        "(gateway_owner = 'LEGACY' AND native_account_mode IS NULL AND native_session_binding IS NULL "
        "AND native_credential_claim IS NULL) OR "
        "(gateway_owner = 'NATIVE' AND native_account_mode IS NOT NULL AND native_account_mode IN ('DEMO', 'REAL'))",
        name="ck_monitor_gateway_owner",
    ),
)
native_reports = Table(
    "mt5_monitor_native_reports",
    metadata,
    Column("connection_id", String(36), ForeignKey("mt5_monitor_connections.id", ondelete="CASCADE"), primary_key=True),
    Column("epoch", BigInteger, nullable=False),
    Column("credential_claim", String(36), nullable=False),
    Column("observed_at_ms", BigInteger, nullable=False),
    Column("summary", JSON, nullable=False),
)
native_wss_admissions = Table(
    "mt5_monitor_wss_admissions",
    metadata,
    Column("connection_id", String(36), ForeignKey(connections.c.id, ondelete="CASCADE"), primary_key=True),
    Column("admission_id", String(36), nullable=False, unique=True),
    Column("profile", JSON, nullable=False),
    Column("revoked_reason", String(48)),
)
native_wss_observations = Table(
    "mt5_monitor_wss_observations",
    metadata,
    Column("connection_id", String(36), ForeignKey(connections.c.id, ondelete="CASCADE"), primary_key=True),
    Column("epoch", BigInteger, nullable=False),
    Column("credential_claim", String(36), nullable=False),
    Column("lease_owner", String(36), nullable=False),
    Column("observed_at_ms", BigInteger, nullable=False),
    Column("build", Integer, nullable=False),
    Column("currency_digits", Integer, nullable=False),
    Column("binding", String(64), nullable=False),
    Column("snapshot", JSON, nullable=False),
)
directory_candidates = Table(
    "mt5_monitor_directory_candidates",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("observed_at_ms", BigInteger, nullable=False),
    Column("candidates", JSON, nullable=False),
)
operations = Table(
    "mt5_monitor_operations",
    metadata,
    Column("operator_id", String(36), primary_key=True),
    Column("operation_id", String(36), primary_key=True),
    Column("intent", String(64), nullable=False),
    Column("connection_id", String(36), nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False, index=True),
)

# Short-lived worker permits are consumed once. Financial receipts survive reconnects.
permits = Table(
    "mt5_monitor_used_permits",
    metadata,
    Column("jti", String(36), primary_key=True),
    Column("expires", BigInteger, nullable=False, index=True),
)
receipts = Table(
    "mt5_monitor_receipts",
    metadata,
    Column("connection_id", String(36), primary_key=True),
    Column("epoch", BigInteger, primary_key=True),
    Column("seq", BigInteger, primary_key=True),
    Column("event_id", String(64), nullable=False),
    Column("digest", String(64), nullable=False),
    UniqueConstraint("connection_id", "epoch", "event_id"),
)

historical_orders = Table(
    "mt5_monitor_historical_orders",
    metadata,
    Column("account_id", String(36), primary_key=True),
    Column("ticket", BigInteger, primary_key=True),
    Column("time_done_msc", BigInteger, nullable=False),
    Column("details", JSON, nullable=False),
)


portfolio_state = Table(
    "mt5_monitor_portfolio",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("revision", BigInteger, nullable=False),
    Column("portfolio", JSON, nullable=False),
)


async def version_portfolio(db, now):
    from sqlalchemy.dialects.postgresql import insert

    from app.modules.ingest.router import _live_portfolio

    await db.execute(insert(portfolio_state).values(id=1, revision=0, portfolio={}).on_conflict_do_nothing())
    revision = await db.scalar(
        portfolio_state.update()
        .where(portfolio_state.c.id == 1)
        .values(revision=portfolio_state.c.revision + 1)
        .returning(portfolio_state.c.revision)
    )
    portfolio = dict(await _live_portfolio(db, now), portfolio_cursor=revision)
    await db.execute(portfolio_state.update().where(portfolio_state.c.id == 1).values(portfolio=portfolio))
    return portfolio


async def dispatch_projections(factory, hub):
    async with factory.begin() as db:
        rows = (
            await db.execute(
                select(connections.c.id, connections.c.projection_cursor, connections.c.projection)
                .where(connections.c.projection_cursor > connections.c.published_cursor)
                .order_by(connections.c.id)
                .limit(64)
                .with_for_update(skip_locked=True)
            )
        ).all()
        for connection_id, cursor, payload in rows:
            started = time.monotonic_ns()
            await hub.publish_durable_notice("account_update", dict(payload, financial_cursor=cursor))
            logging.getLogger(__name__).info(json.dumps({
                "metric": "monitor_redis_publish", "lane": "live", "at_ms": time.time_ns() // 1000000,
                "latency_ms": (time.monotonic_ns() - started) / 1000000,
            }))
            await db.execute(
                connections.update().where(connections.c.id == connection_id).values(published_cursor=cursor)
            )


async def store_projection(db, account_id, payload, *, dispatch=True):
    """Assign a per-account cursor atomically with the canonical balance and positions."""
    target = connections.c.account_id == account_id
    epoch = await db.scalar(select(connections.c.source_epoch).where(target).with_for_update())
    if epoch is None:
        return
    payload["source_epoch"] = epoch
    revision = await db.scalar(
        connections.update()
        .where(connections.c.account_id == account_id)
        .values(projection=payload, projection_cursor=connections.c.projection_cursor + 1)
        .returning(connections.c.projection_cursor)
    )
    if revision is not None:
        payload["financial_cursor"] = revision
        if not dispatch:
            await db.execute(connections.update().where(target).values(published_cursor=revision))
