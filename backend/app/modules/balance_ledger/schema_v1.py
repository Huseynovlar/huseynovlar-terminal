"""Immutable migration 0008 schema. Keep separate from application startup metadata."""

from uuid import uuid4

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    Numeric,
    String,
    Table,
    UniqueConstraint,
    func,
)

from app.db.models import TradingAccount

metadata = MetaData()
amount = Numeric(38, 12)


def pk():
    return Column("id", String(36), primary_key=True, default=lambda: str(uuid4()))


def owner():
    return Column("ledger_account_id", ForeignKey("ledger_accounts.id"), nullable=False)


def timestamp():
    return Column("created_at", DateTime(timezone=True), nullable=False, server_default=func.now())


accounts = Table(
    "ledger_accounts",
    metadata,
    pk(),
    Column("account_id", ForeignKey(TradingAccount.id, ondelete="SET NULL"), unique=True),
    Column("source_account_id", String(36), nullable=False, unique=True),
    Column("identity", JSON, nullable=False),
    Column("currency", String(8), nullable=False),
    Column("revision", BigInteger, nullable=False, default=0),
    Column("dirty_from", BigInteger),
    timestamp(),
)
events = Table(
    "ledger_events",
    metadata,
    pk(),
    owner(),
    Column("source", String(16), nullable=False),
    Column("ticket", String(64), nullable=False),
    Column("time_msc", BigInteger, nullable=False),
    Column("sequence", BigInteger),
    Column("kind", String(32), nullable=False),
    Column("components", JSON, nullable=False),
    Column("balance_delta", amount),
    Column("credit_delta", amount),
    Column("fx", JSON),
    Column("segment", String(64)),
    Column("balance_before", amount),
    Column("balance_after", amount),
    Column("status", String(16), nullable=False),
    Column("revision", BigInteger, nullable=False),
    Column("conflict", Boolean, nullable=False, default=False),
    timestamp(),
    UniqueConstraint("ledger_account_id", "source", "ticket"),
)
Index("ix_ledger_event_revision", events.c.ledger_account_id, events.c.revision)
Index("ix_ledger_chronology", events.c.ledger_account_id, events.c.time_msc, events.c.id)
evidence = Table(
    "ledger_evidence",
    metadata,
    pk(),
    Column("event_id", ForeignKey(events.c.id), nullable=False),
    Column("origin", String(32), nullable=False),
    Column("reference", String(80), nullable=False),
    Column("digest", String(64), nullable=False),
    Column("payload", JSON, nullable=False),
    timestamp(),
    UniqueConstraint("event_id", "origin", "reference", "digest"),
)
anchors = Table(
    "ledger_anchors",
    metadata,
    pk(),
    owner(),
    Column("time_msc", BigInteger, nullable=False),
    Column("balance", amount, nullable=False),
    Column("credit", amount),
    Column("equity", amount),
    Column("reference", String(128), nullable=False),
    Column("boundary", Boolean, nullable=False),
    timestamp(),
    UniqueConstraint("ledger_account_id", "reference"),
)
coverage = Table(
    "ledger_coverage",
    metadata,
    pk(),
    owner(),
    Column("start_msc", BigInteger, nullable=False),
    Column("end_msc", BigInteger, nullable=False),
    Column("count", Integer, nullable=False),
    Column("digest", String(64), nullable=False),
    Column("manifest", JSON, nullable=False),
    Column("complete", Boolean, nullable=False),
    Column("authority", String(80), nullable=False),
    timestamp(),
)
Index("ix_ledger_coverage_bounds", coverage.c.ledger_account_id, coverage.c.start_msc, coverage.c.end_msc)
runs = Table(
    "ledger_reconciliations",
    metadata,
    pk(),
    owner(),
    Column("revision", BigInteger, nullable=False),
    Column("coverage_id", ForeignKey(coverage.c.id)),
    Column("opening_id", ForeignKey(anchors.c.id)),
    Column("closing_id", ForeignKey(anchors.c.id)),
    Column("difference", amount),
    Column("status", String(16), nullable=False),
    timestamp(),
)
transfers = Table(
    "ledger_transfer_legs",
    metadata,
    Column("event_id", ForeignKey(events.c.id), primary_key=True),
    Column("group_id", String(80), nullable=False, index=True),
    Column("reference", String(128)),
    Column("status", String(16), nullable=False),
    Column("fx", JSON),
    Column("fee", amount),
    timestamp(),
)
outbox = Table(
    "ledger_outbox",
    metadata,
    pk(),
    owner(),
    Column("revision", BigInteger, nullable=False),
    Column("event_id", String(36)),
    Column("affected_from", BigInteger, nullable=False),
    Column("status", String(16), nullable=False),
    Column("sent", Boolean, nullable=False, default=False),
    timestamp(),
    UniqueConstraint("ledger_account_id", "revision"),
)
Index("ix_ledger_outbox_pending", outbox.c.sent, outbox.c.created_at)
checkpoints = Table(
    "ledger_import_checkpoints",
    metadata,
    owner(),
    Column("origin", String(32), nullable=False),
    Column("last_id", String(36), nullable=False),
    UniqueConstraint("ledger_account_id", "origin"),
)
