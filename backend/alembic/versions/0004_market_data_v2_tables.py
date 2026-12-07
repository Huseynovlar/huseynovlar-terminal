"""Add additive provider-aware market_instrument_v2 and market_bar_v2 tables (WP3).

Revision ID: 0004_market_data_v2_tables
Revises: 0003_etf_and_options_positions
Create Date: 2026-12-07 01:30:00.000000

Notes:
- Strictly additive: legacy `market_bars` table and rows remain untouched.
- Compatible with both PostgreSQL and SQLite test databases.
- Fully reversible via `downgrade()`.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0004_market_data_v2_tables"
down_revision: str | None = "0003_etf_and_options_positions"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if "market_instrument_v2" not in existing_tables:
        op.create_table(
            "market_instrument_v2",
            sa.Column("instrument_id", sa.String(160), primary_key=True),
            sa.Column("provider_id", sa.String(64), nullable=False),
            sa.Column("server_id", sa.String(128), nullable=False),
            sa.Column("account_type", sa.String(64), nullable=False),
            sa.Column("broker_symbol", sa.String(64), nullable=False),
            sa.Column("canonical_symbol", sa.String(64), nullable=False, server_default=""),
            sa.Column("metadata", sa.JSON(), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=True),
            sa.UniqueConstraint(
                "provider_id",
                "server_id",
                "account_type",
                "broker_symbol",
                name="uq_market_instrument_v2_identity",
            ),
        )
        op.create_index(
            "ix_market_instrument_v2_prov_canon",
            "market_instrument_v2",
            ["provider_id", "canonical_symbol"],
        )

    if "market_bar_v2" not in existing_tables:
        op.create_table(
            "market_bar_v2",
            sa.Column(
                "instrument_id",
                sa.String(160),
                sa.ForeignKey("market_instrument_v2.instrument_id", ondelete="CASCADE"),
                primary_key=True,
            ),
            sa.Column("timeframe", sa.String(16), primary_key=True),
            sa.Column("bar_open_ms", sa.BigInteger(), primary_key=True),
            sa.Column("open", sa.Numeric(24, 10), nullable=False),
            sa.Column("high", sa.Numeric(24, 10), nullable=False),
            sa.Column("low", sa.Numeric(24, 10), nullable=False),
            sa.Column("close", sa.Numeric(24, 10), nullable=False),
            sa.Column("tick_volume", sa.BigInteger(), nullable=True),
            sa.Column("real_volume", sa.Numeric(24, 10), nullable=True),
            sa.Column("revision", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("final", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("authoritative", sa.Boolean(), nullable=False, server_default=sa.false()),
        )
        op.create_index(
            "ix_market_bar_v2_inst_tf_open_desc",
            "market_bar_v2",
            ["instrument_id", "timeframe", sa.text("bar_open_ms DESC")],
        )
        op.create_index(
            "ix_market_bar_v2_inst_tf_rev",
            "market_bar_v2",
            ["instrument_id", "timeframe", sa.text("revision DESC")],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if "market_bar_v2" in existing_tables:
        op.drop_table("market_bar_v2")
    if "market_instrument_v2" in existing_tables:
        op.drop_table("market_instrument_v2")
