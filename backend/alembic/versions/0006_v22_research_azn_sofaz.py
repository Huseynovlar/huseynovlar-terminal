"""Add v2.2-2 tables: market_selections, user_watchlists, cbar_fx_rates, sofaz_gold_snapshots.

Revision ID: 0006_v22_research_azn_sofaz
Revises: 0005_robot_rejections
Create Date: 2026-12-07 06:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0006_v22_research_azn_sofaz"
down_revision: str | None = "0005_robot_rejections"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if "market_selections" not in existing_tables:
        op.create_table(
            "market_selections",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
            sa.Column("name", sa.String(160), nullable=False, server_default="Выборка рынка"),
            sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("parent_id", sa.String(36), nullable=True),
            sa.Column("filters_json", sa.JSON(), nullable=False),
            sa.Column("as_of", sa.String(32), nullable=False, server_default=""),
            sa.Column("source", sa.String(64), nullable=False, server_default="terminal_universe"),
            sa.Column("coverage_json", sa.JSON(), nullable=False),
            sa.Column("snapshot_id", sa.String(64), nullable=False, server_default=""),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_market_selections_user_created", "market_selections", ["user_id", "created_at"])

    if "user_watchlists" not in existing_tables:
        op.create_table(
            "user_watchlists",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("name", sa.String(160), nullable=False),
            sa.Column("workspace_kind", sa.String(32), nullable=False, server_default="watchlist"),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column(
                "selection_id",
                sa.String(36),
                sa.ForeignKey("market_selections.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column("symbols_json", sa.JSON(), nullable=False),
            sa.Column("previous_symbols_json", sa.JSON(), nullable=False),
            sa.Column("notes_json", sa.JSON(), nullable=False),
            sa.Column("last_viewed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_user_watchlists_user_updated", "user_watchlists", ["user_id", "updated_at"])

    if "cbar_fx_rates" not in existing_tables:
        op.create_table(
            "cbar_fx_rates",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("rate_date", sa.String(16), nullable=False),
            sa.Column("currency_code", sa.String(12), nullable=False),
            sa.Column("nominal", sa.Integer(), nullable=False, server_default="1"),
            sa.Column("value_azn", sa.Float(), nullable=False),
            sa.Column("rate_per_unit_azn", sa.Float(), nullable=False),
            sa.Column("currency_name", sa.String(120), nullable=False, server_default=""),
            sa.Column("source_url", sa.String(255), nullable=False, server_default=""),
            sa.Column("fetched_at", sa.DateTime(timezone=True), nullable=False),
            sa.UniqueConstraint("rate_date", "currency_code", name="uq_cbar_fx_date_ccy"),
        )
        op.create_index("ix_cbar_fx_rates_ccy_date", "cbar_fx_rates", ["currency_code", "rate_date"])

    if "sofaz_gold_snapshots" not in existing_tables:
        op.create_table(
            "sofaz_gold_snapshots",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column("quarter_key", sa.String(16), nullable=False, unique=True),
            sa.Column("report_date", sa.String(16), nullable=False),
            sa.Column("published_date", sa.String(16), nullable=False, server_default=""),
            sa.Column("gold_tonnes", sa.Float(), nullable=False),
            sa.Column("gold_share_pct", sa.Float(), nullable=False),
            sa.Column("total_assets_usd_bn", sa.Float(), nullable=True),
            sa.Column("gold_value_usd_bn", sa.Float(), nullable=True),
            sa.Column("source_pdf_url", sa.Text(), nullable=False, server_default=""),
            sa.Column("notes", sa.Text(), nullable=False, server_default=""),
            sa.Column("is_verified", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_by", sa.String(64), nullable=False, server_default="official_seed"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())
    if "sofaz_gold_snapshots" in existing_tables:
        op.drop_table("sofaz_gold_snapshots")
    if "cbar_fx_rates" in existing_tables:
        op.drop_index("ix_cbar_fx_rates_ccy_date", table_name="cbar_fx_rates")
        op.drop_table("cbar_fx_rates")
    if "user_watchlists" in existing_tables:
        op.drop_index("ix_user_watchlists_user_updated", table_name="user_watchlists")
        op.drop_table("user_watchlists")
    if "market_selections" in existing_tables:
        op.drop_index("ix_market_selections_user_created", table_name="market_selections")
        op.drop_table("market_selections")
