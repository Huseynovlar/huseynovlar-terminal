from __future__ import annotations

import logging

from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncEngine

from app.core.database import Base
from app.db import models as _models  # noqa: F401 — ensure all models are registered

logger = logging.getLogger(__name__)

SCHEMA_SYNC_LOCK_ID = 884210

# (table_name, column_name, postgres_ddl, sqlite_ddl)
COLUMN_MIGRATIONS: list[tuple[str, str, str, str]] = [
    ("users", "totp_backup_hashes", "JSON NOT NULL DEFAULT '[]'", "JSON NOT NULL DEFAULT '[]'"),
    ("users", "last_login_at", "TIMESTAMPTZ NULL", "DATETIME NULL"),
    ("trading_accounts", "platform", "VARCHAR(32) NOT NULL DEFAULT 'MT5'", "VARCHAR(32) NOT NULL DEFAULT 'MT5'"),
    ("trading_accounts", "api_key_enc", "TEXT NULL", "TEXT NULL"),
    ("assets", "logo_url", "TEXT NULL", "TEXT NULL"),
    ("assets", "category", "VARCHAR(32) NOT NULL DEFAULT 'macro'", "VARCHAR(32) NOT NULL DEFAULT 'macro'"),
    ("deals", "notes", "TEXT NOT NULL DEFAULT ''", "TEXT NOT NULL DEFAULT ''"),
    ("deals", "tags", "JSON NOT NULL DEFAULT '[]'", "JSON NOT NULL DEFAULT '[]'"),
    ("deals", "requested_price", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    ("deals", "slippage_pts", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    ("deals", "slippage_usd", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    ("deals", "spread_pts", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    ("deals", "exec_latency_ms", "INTEGER NOT NULL DEFAULT 0", "INTEGER NOT NULL DEFAULT 0"),
    ("balance_operations", "is_manual", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("balance_operations", "notes", "TEXT NOT NULL DEFAULT ''", "TEXT NOT NULL DEFAULT ''"),
    ("exness_profiles", "external_gateway_url", "TEXT NULL", "TEXT NULL"),
    ("exness_profiles", "short_tag", "VARCHAR(24) NOT NULL DEFAULT ''", "VARCHAR(24) NOT NULL DEFAULT ''"),
    ("exness_profiles", "color", "VARCHAR(16) NOT NULL DEFAULT '#3B82F6'", "VARCHAR(16) NOT NULL DEFAULT '#3B82F6'"),
    ("exness_profiles", "logo_url", "TEXT NULL", "TEXT NULL"),
    ("robots", "robot_type", "VARCHAR(16) NOT NULL DEFAULT 'EA'", "VARCHAR(16) NOT NULL DEFAULT 'EA'"),
    ("robots", "timeframe", "VARCHAR(24) NOT NULL DEFAULT ''", "VARCHAR(24) NOT NULL DEFAULT ''"),
    # Chunk 3 migrations (Sections 2, 3, 7, 8, 9, 10)
    ("trading_accounts", "last_heartbeat_at", "TIMESTAMPTZ NULL", "DATETIME NULL"),
    ("user_sessions", "client_platform", "VARCHAR(24) NOT NULL DEFAULT 'web'", "VARCHAR(24) NOT NULL DEFAULT 'web'"),
    ("user_sessions", "app_version", "VARCHAR(32) NOT NULL DEFAULT ''", "VARCHAR(32) NOT NULL DEFAULT ''"),
    ("audit_logs", "user_name", "VARCHAR(120) NOT NULL DEFAULT ''", "VARCHAR(120) NOT NULL DEFAULT ''"),
    (
        "audit_logs",
        "verification_method",
        "VARCHAR(32) NOT NULL DEFAULT 'Password'",
        "VARCHAR(32) NOT NULL DEFAULT 'Password'",
    ),
    ("audit_logs", "status", "VARCHAR(24) NOT NULL DEFAULT 'Успешно'", "VARCHAR(24) NOT NULL DEFAULT 'Успешно'"),
    ("audit_logs", "client_type", "VARCHAR(24) NOT NULL DEFAULT 'Сайт'", "VARCHAR(24) NOT NULL DEFAULT 'Сайт'"),
    ("audit_logs", "diff_json", "JSON NOT NULL DEFAULT '{}'", "JSON NOT NULL DEFAULT '{}'"),
    ("docker_containers", "auto_heal_enabled", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("docker_containers", "watchdog_threshold_sec", "INTEGER NOT NULL DEFAULT 180", "INTEGER NOT NULL DEFAULT 180"),
    ("balance_operations", "kind_overridden", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("docker_containers", "drop_token_prefix", "VARCHAR(16) NULL", "VARCHAR(16) NULL"),
    ("docker_containers", "drop_token_hash", "VARCHAR(128) NULL", "VARCHAR(128) NULL"),
    ("docker_containers", "drop_token_enc", "TEXT NULL", "TEXT NULL"),
    (
        "manual_portfolios",
        "portfolio_type",
        "VARCHAR(16) NOT NULL DEFAULT 'REAL'",
        "VARCHAR(16) NOT NULL DEFAULT 'REAL'",
    ),
    ("manual_portfolios", "provider", "VARCHAR(24) NOT NULL DEFAULT 'MANUAL'", "VARCHAR(24) NOT NULL DEFAULT 'MANUAL'"),
    ("manual_portfolios", "cash_balance_usd", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    ("manual_portfolios", "api_key_enc", "TEXT NULL", "TEXT NULL"),
    ("manual_portfolios", "api_secret_enc", "TEXT NULL", "TEXT NULL"),
    ("manual_portfolios", "api_extra_enc", "TEXT NULL", "TEXT NULL"),
    ("manual_portfolios", "auto_sync_enabled", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("manual_portfolios", "last_sync_at", "TIMESTAMPTZ NULL", "DATETIME NULL"),
    (
        "manual_portfolios",
        "last_sync_status",
        "VARCHAR(24) NOT NULL DEFAULT 'idle'",
        "VARCHAR(24) NOT NULL DEFAULT 'idle'",
    ),
    ("manual_portfolios", "last_sync_error", "TEXT NOT NULL DEFAULT ''", "TEXT NOT NULL DEFAULT ''"),
    # v2.2.0 ETF & Options positions metadata
    ("manual_positions", "underlying_symbol", "VARCHAR(32) NOT NULL DEFAULT ''", "VARCHAR(32) NOT NULL DEFAULT ''"),
    ("manual_positions", "contract_symbol", "VARCHAR(64) NOT NULL DEFAULT ''", "VARCHAR(64) NOT NULL DEFAULT ''"),
    ("manual_positions", "option_type", "VARCHAR(12) NOT NULL DEFAULT ''", "VARCHAR(12) NOT NULL DEFAULT ''"),
    ("manual_positions", "side", "VARCHAR(12) NOT NULL DEFAULT 'long'", "VARCHAR(12) NOT NULL DEFAULT 'long'"),
    ("manual_positions", "strike", "DOUBLE PRECISION NULL", "REAL NULL"),
    ("manual_positions", "expiration_date", "VARCHAR(16) NOT NULL DEFAULT ''", "VARCHAR(16) NOT NULL DEFAULT ''"),
    ("manual_positions", "multiplier", "DOUBLE PRECISION NOT NULL DEFAULT 1.0", "REAL NOT NULL DEFAULT 1.0"),
    ("manual_positions", "avg_premium", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    # v2.1.6 Universal Archive flag (BUG-11)
    ("exness_profiles", "is_archived", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("docker_containers", "is_archived", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("trading_accounts", "is_archived", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("robots", "is_archived", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    ("manual_portfolios", "is_archived", "BOOLEAN NOT NULL DEFAULT FALSE", "BOOLEAN NOT NULL DEFAULT 0"),
    # v2.3.0 Preserve Deal & BalanceOperation history on account delete
    ("deals", "account_name_snapshot", "VARCHAR(120) NOT NULL DEFAULT ''", "VARCHAR(120) NOT NULL DEFAULT ''"),
    ("deals", "mt5_login_snapshot", "VARCHAR(64) NOT NULL DEFAULT ''", "VARCHAR(64) NOT NULL DEFAULT ''"),
    ("deals", "currency_snapshot", "VARCHAR(8) NOT NULL DEFAULT ''", "VARCHAR(8) NOT NULL DEFAULT ''"),
    ("deals", "currency_divisor_snapshot", "DOUBLE PRECISION NOT NULL DEFAULT 0.0", "REAL NOT NULL DEFAULT 0.0"),
    (
        "balance_operations",
        "account_name_snapshot",
        "VARCHAR(120) NOT NULL DEFAULT ''",
        "VARCHAR(120) NOT NULL DEFAULT ''",
    ),
    ("balance_operations", "mt5_login_snapshot", "VARCHAR(64) NOT NULL DEFAULT ''", "VARCHAR(64) NOT NULL DEFAULT ''"),
    ("balance_operations", "currency_snapshot", "VARCHAR(8) NOT NULL DEFAULT ''", "VARCHAR(8) NOT NULL DEFAULT ''"),
    (
        "balance_operations",
        "currency_divisor_snapshot",
        "DOUBLE PRECISION NOT NULL DEFAULT 0.0",
        "REAL NOT NULL DEFAULT 0.0",
    ),
]

# Idempotent composite indexes for hot ORDER BY and WHERE queries (PostgreSQL & SQLite compatible)
INDEX_MIGRATIONS: list[tuple[str, str, str]] = [
    ("ix_deals_account_symbol_time_desc", "deals", "account_id, symbol, time_msc DESC"),
    ("ix_deals_account_time_desc", "deals", "account_id, time_msc DESC"),
    ("ix_deals_symbol_time_desc", "deals", "symbol, time_msc DESC"),
    ("ix_deals_account_entry_type_time_desc", "deals", "account_id, entry_type, deal_type, time_msc DESC"),
    ("ix_deals_account_position", "deals", "account_id, position_id"),
    ("ix_deals_account_magic_time_desc", "deals", "account_id, magic_number, time_msc DESC"),
    ("ix_balance_operations_account_time_desc", "balance_operations", "account_id, time_msc DESC"),
    ("ix_balance_operations_kind_time_desc", "balance_operations", "op_kind, time_msc DESC"),
    ("ix_robots_account_magic_heartbeat_desc", "robots", "account_id, magic_number, last_heartbeat_at DESC"),
    ("ix_robots_active_archived_account", "robots", "is_archived, is_active, account_id"),
    ("ix_open_positions_account_symbol_updated_desc", "open_positions_live", "account_id, symbol, updated_at DESC"),
    ("ix_equity_snapshots_account_recorded_desc", "equity_snapshots", "account_id, recorded_at DESC"),
    ("ix_trading_accounts_profile_demo", "trading_accounts", "profile_id, is_demo"),
    ("ix_trading_accounts_container_id", "trading_accounts", "container_id"),
    ("ix_audit_logs_user_created_desc", "audit_logs", "user_id, created_at DESC"),
    ("ix_docker_containers_name_host", "docker_containers", "container_name, host_label"),
    ("ix_user_sessions_user_revoked_expires", "user_sessions", "user_id, revoked, expires_at"),
    ("ix_pending_commands_account_consumed_created", "pending_commands", "account_id, consumed, created_at"),
    ("ix_market_bars_sym_tf_time_desc", "market_bars", "symbol, timeframe, bar_time DESC"),
    ("ix_market_instrument_v2_prov_canon", "market_instrument_v2", "provider_id, canonical_symbol"),
    ("ix_market_bar_v2_inst_tf_open_desc", "market_bar_v2", "instrument_id, timeframe, bar_open_ms DESC"),
    ("ix_market_bar_v2_inst_tf_rev", "market_bar_v2", "instrument_id, timeframe, revision DESC"),
    ("ix_news_items_published_at_desc", "news_items", "published_at DESC"),
    ("ix_economic_events_event_time_desc", "economic_events", "event_time DESC"),
    ("ix_robot_rejections_acct_magic_ts_desc", "robot_rejections", "account_id, magic_number, timestamp_utc_ms DESC"),
    ("ix_robot_rejections_sym_ts_desc", "robot_rejections", "symbol, timestamp_utc_ms DESC"),
]


def _initialize_schema(conn: Connection) -> None:
    # Ledger tables use independent migration-owned metadata.
    Base.metadata.create_all(conn)
    dialect = conn.dialect.name
    if dialect not in {"postgresql", "sqlite"}:
        return
    inspector = inspect(conn)
    columns = inspector.get_multi_columns(filter_names=sorted({row[0] for row in COLUMN_MIGRATIONS}))
    present = {(table, col["name"]) for (_, table), cols in columns.items() for col in cols}
    for table, column, pg, sqlite in COLUMN_MIGRATIONS:
        if (table, column) not in present:
            ddl = pg if dialect == "postgresql" else sqlite
            conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
    indexes = inspector.get_multi_indexes(filter_names=sorted({row[1] for row in INDEX_MIGRATIONS}))
    existing = {(table, idx["name"]) for (_, table), items in indexes.items() for idx in items}
    for name, table, expression in INDEX_MIGRATIONS:
        if (table, name) not in existing:
            conn.execute(text(f"CREATE INDEX {name} ON {table} ({expression})"))


async def reconcile_schema(engine: AsyncEngine) -> None:
    """Initialize missing legacy schema only. Data maintenance and Alembic are explicit."""
    async with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            await conn.execute(text(f"SELECT pg_advisory_xact_lock({SCHEMA_SYNC_LOCK_ID})"))
        await conn.run_sync(_initialize_schema)
