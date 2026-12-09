"""Additive monitor control state. Each installation owns a dedicated database."""

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Column,
    DateTime,
    Integer,
    MetaData,
    String,
    Table,
    UniqueConstraint,
    false,
)

metadata = MetaData()
connections = Table(
    "mt5_monitor_connections",
    metadata,
    Column("id", String(36), primary_key=True),
    Column("login", String(20), nullable=False),
    Column("server", String(128), nullable=False),
    Column("name", String(120), nullable=False),
    Column("projection_cursor", BigInteger, nullable=False, server_default="0"),
    Column("projection", JSON(none_as_null=True)),
    Column("pending_source", String(24)),
    Column("source_override", String(24)),
    Column("desired", String(16), nullable=False),
    Column("actual", String(32), nullable=False),
    Column("epoch", BigInteger, nullable=False),
    Column("lease_owner", String(36)),
    Column("lease_expires", BigInteger),
    Column("live_session", String(36)),
    Column("stream_session", String(36)),
    Column("account_id", String(36)),
    Column("history_paused", Boolean, nullable=False, server_default=false()),
    Column("history_until", BigInteger),
    Column("captured_at_ms", BigInteger),
    Column("snapshot", JSON(none_as_null=True)),
    Column("credential_version", Integer, nullable=False),
    Column("credential", JSON(none_as_null=True)),
    UniqueConstraint("server", "login", name="uq_monitor_server_login"),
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


async def store_projection(db, account_id, payload):
    """Assign a per-account cursor atomically with the canonical balance and positions."""
    revision = await db.scalar(connections.update().where(connections.c.account_id == account_id).values(
        projection=payload, projection_cursor=connections.c.projection_cursor + 1
    ).returning(connections.c.projection_cursor))
    if revision is not None:
        payload["financial_cursor"] = revision
