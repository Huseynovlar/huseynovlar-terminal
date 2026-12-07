from __future__ import annotations

import logging

from sqlalchemy import text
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

PG_HISTORY_PRESERVE_SQL = """
DO $$
DECLARE
    fk_name text;
BEGIN
    ALTER TABLE deals ALTER COLUMN account_id DROP NOT NULL;
    ALTER TABLE balance_operations ALTER COLUMN account_id DROP NOT NULL;

    SELECT conname INTO fk_name
    FROM pg_constraint
    WHERE conrelid = 'deals'::regclass AND contype = 'f' AND confrelid = 'trading_accounts'::regclass
    LIMIT 1;
    IF fk_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE deals DROP CONSTRAINT %I', fk_name);
    END IF;
    ALTER TABLE deals
        ADD CONSTRAINT fk_deals_account_id_set_null
        FOREIGN KEY (account_id) REFERENCES trading_accounts(id) ON DELETE SET NULL;

    fk_name := NULL;
    SELECT conname INTO fk_name
    FROM pg_constraint
    WHERE conrelid = 'balance_operations'::regclass AND contype = 'f' AND confrelid = 'trading_accounts'::regclass
    LIMIT 1;
    IF fk_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE balance_operations DROP CONSTRAINT %I', fk_name);
    END IF;
    ALTER TABLE balance_operations
        ADD CONSTRAINT fk_balance_operations_account_id_set_null
        FOREIGN KEY (account_id) REFERENCES trading_accounts(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN
    NULL;
END $$;
"""

DEAD_RSS_URLS = (
    "https://www.kitco.com/rss/category/commodities/gold",
    "https://finance.yahoo.com/news/rssindex",
)

DEAD_RSS_SOURCES_CLEANUP_PG_SQL = """
UPDATE news_sources
SET is_enabled = FALSE
WHERE is_enabled = TRUE
  AND (
      url IN (
          'https://www.kitco.com/rss/category/commodities/gold',
          'https://finance.yahoo.com/news/rssindex'
      )
      OR LOWER(TRIM(name)) IN ('kitco gold news', 'yahoo finance global')
  )
"""

DEAD_RSS_SOURCES_CLEANUP_SQLITE_SQL = """
UPDATE news_sources
SET is_enabled = 0
WHERE is_enabled = 1
  AND (
      url IN (
          'https://www.kitco.com/rss/category/commodities/gold',
          'https://finance.yahoo.com/news/rssindex'
      )
      OR LOWER(TRIM(name)) IN ('kitco gold news', 'yahoo finance global')
  )
"""

PHANTOM_ROBOTS_CLEANUP_SQL = """
DELETE FROM robots
WHERE name IS NULL
   OR LOWER(TRIM(name)) IN ('', '(null)', 'null', 'none', 'unknown')
   OR LOWER(TRIM(version)) = 'vauto'
   OR UPPER(TRIM(COALESCE(timeframe, ''))) = 'PERIOD_CURRENT'
"""

PG_ROBOTS_CHECK_SQL = """
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'ck_robots_no_phantom'
    ) THEN
        ALTER TABLE robots ADD CONSTRAINT ck_robots_no_phantom
        CHECK (
            name IS NOT NULL
            AND LOWER(TRIM(name)) NOT IN ('', '(null)', 'null', 'none', 'unknown')
            AND LOWER(TRIM(COALESCE(version, ''))) <> 'vauto'
            AND UPPER(TRIM(COALESCE(timeframe, ''))) <> 'PERIOD_CURRENT'
        );
    END IF;
END $$;
"""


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


async def reconcile_schema(engine: AsyncEngine) -> None:
    """Idempotently create missing tables, add missing columns, indexes, and clean phantom robots on startup.

    Uses pg_advisory_xact_lock(884210) on PostgreSQL to prevent concurrent multi-worker
    DDL races, and falls back to PRAGMA table_info inspection on SQLite.
    """
    async with engine.begin() as conn:
        dialect = conn.dialect.name
        if dialect == "postgresql":
            await conn.execute(text(f"SELECT pg_advisory_xact_lock({SCHEMA_SYNC_LOCK_ID})"))

        await conn.run_sync(Base.metadata.create_all)

        if dialect == "postgresql":
            for table_name, col_name, pg_ddl, _sqlite_ddl in COLUMN_MIGRATIONS:
                stmt = f"ALTER TABLE {table_name} ADD COLUMN IF NOT EXISTS {col_name} {pg_ddl}"
                await conn.execute(text(stmt))
            for idx_name, table_name, cols_expr in INDEX_MIGRATIONS:
                await conn.execute(text(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table_name} ({cols_expr})"))
            await conn.execute(text(PG_HISTORY_PRESERVE_SQL))
            # One-time idempotent cleanup of phantom (null)/vauto/PERIOD_CURRENT robots (deals stay intact)
            res = await conn.execute(text(PHANTOM_ROBOTS_CLEANUP_SQL))
            if res.rowcount:
                logger.info("schema_sync: cleaned up %d phantom robot rows", res.rowcount)
            await conn.execute(text(PG_ROBOTS_CHECK_SQL))
            rss_res = await conn.execute(text(DEAD_RSS_SOURCES_CLEANUP_PG_SQL))
            if rss_res.rowcount:
                logger.info("schema_sync: deactivated %d dead 404 RSS sources", rss_res.rowcount)
        elif dialect == "sqlite":
            table_cols_cache: dict[str, set[str]] = {}
            for table_name, col_name, _pg_ddl, sqlite_ddl in COLUMN_MIGRATIONS:
                if table_name not in table_cols_cache:
                    rows = (await conn.execute(text(f"PRAGMA table_info({table_name})"))).fetchall()
                    table_cols_cache[table_name] = {str(r[1]) for r in rows}
                if col_name not in table_cols_cache[table_name]:
                    stmt = f"ALTER TABLE {table_name} ADD COLUMN {col_name} {sqlite_ddl}"
                    await conn.execute(text(stmt))
                    table_cols_cache[table_name].add(col_name)
            for idx_name, table_name, cols_expr in INDEX_MIGRATIONS:
                await conn.execute(text(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table_name} ({cols_expr})"))
            await conn.execute(text(PHANTOM_ROBOTS_CLEANUP_SQL))
            rss_res = await conn.execute(text(DEAD_RSS_SOURCES_CLEANUP_SQLITE_SQL))
            if rss_res.rowcount:
                logger.info("schema_sync: deactivated %d dead 404 RSS sources", rss_res.rowcount)
        else:
            logger.warning("schema_sync: unsupported dialect %s; ran create_all only", dialect)
