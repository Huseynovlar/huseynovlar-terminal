"""Add composite indexes on hot PostgreSQL tables for Wave 5 performance optimization.

Revision ID: 0002_performance_composite_indexes
Revises: 0001_initial_baseline
Create Date: 2026-12-02 12:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa

revision: str = "0002_performance_composite_indexes"
down_revision: str | None = "0001_initial_baseline"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEXES: list[tuple[str, str, str]] = [
    ("ix_deals_account_time_msc", "deals", "(account_id, time_msc)"),
    ("ix_deals_account_entry_type_time", "deals", "(account_id, entry_type, deal_type, time_msc)"),
    ("ix_equity_snapshots_account_recorded", "equity_snapshots", "(account_id, recorded_at)"),
    ("ix_balance_ops_account_time", "balance_operations", "(account_id, time_msc)"),
    ("ix_balance_ops_kind_time", "balance_operations", "(op_kind, time_msc)"),
    ("ix_open_positions_account_updated", "open_positions_live", "(account_id, updated_at)"),
    ("ix_news_items_source_published", "news_items", "(source, published_at)"),
    ("ix_news_items_sentiment_published", "news_items", "(sentiment, published_at)"),
    ("ix_economic_events_impact_time", "economic_events", "(impact, event_time)"),
    ("ix_economic_events_currency_time", "economic_events", "(currency, event_time)"),
    ("ix_audit_logs_user_created", "audit_logs", "(user_id, created_at)"),
    ("ix_audit_logs_resource_created", "audit_logs", "(resource_type, created_at)"),
    ("ix_trading_accounts_container_active", "trading_accounts", "(container_id, is_active)"),
    ("ix_market_tickers_class_source_symbol", "market_tickers", "(asset_class, source, symbol)"),
    ("ix_manual_positions_portfolio_symbol", "manual_positions", "(portfolio_id, symbol)"),
    ("ix_market_bars_symbol_tf_time", "market_bars", "(symbol, timeframe, bar_time)"),
]


def upgrade() -> None:
    bind = op.get_bind()
    # This revision's existing identifier exceeds Alembic's 32-character default.
    if bind.dialect.name == "postgresql":
        op.execute("ALTER TABLE alembic_version ALTER COLUMN version_num TYPE VARCHAR(128)")
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())
    for idx_name, table_name, cols_sql in _INDEXES:
        if table_name not in existing_tables:
            continue
        op.execute(sa.text(f"CREATE INDEX IF NOT EXISTS {idx_name} ON {table_name} {cols_sql}"))


def downgrade() -> None:
    for idx_name, _table_name, _cols_sql in reversed(_INDEXES):
        op.execute(sa.text(f"DROP INDEX IF EXISTS {idx_name}"))
