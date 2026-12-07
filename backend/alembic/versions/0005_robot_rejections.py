"""Add additive robot_rejections table for E1 filter rejection journal (v2.2-1).

Revision ID: 0005_robot_rejections
Revises: 0004_market_data_v2_tables
Create Date: 2026-12-07 05:20:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0005_robot_rejections"
down_revision: str | None = "0004_market_data_v2_tables"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())

    if "robot_rejections" not in existing_tables:
        op.create_table(
            "robot_rejections",
            sa.Column("id", sa.String(36), primary_key=True),
            sa.Column(
                "account_id",
                sa.String(36),
                sa.ForeignKey("trading_accounts.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("magic_number", sa.BigInteger(), nullable=False, server_default="0"),
            sa.Column("symbol", sa.String(32), nullable=False),
            sa.Column("timestamp_utc_ms", sa.BigInteger(), nullable=False),
            sa.Column("side", sa.String(8), nullable=False, server_default="BUY"),
            sa.Column("entry_price", sa.Float(), nullable=False, server_default="0.0"),
            sa.Column("reason_mask", sa.JSON(), nullable=False),
            sa.Column("features_json", sa.JSON(), nullable=False),
            sa.Column("shadow_outcome_r", sa.Float(), nullable=True),
            sa.Column("shadow_mfe_r", sa.Float(), nullable=True),
            sa.Column("shadow_mae_r", sa.Float(), nullable=True),
            sa.Column("shadow_status", sa.String(24), nullable=False, server_default="PENDING"),
            sa.Column("source", sa.String(32), nullable=False, server_default="ep_ipc"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.UniqueConstraint(
                "account_id",
                "magic_number",
                "symbol",
                "timestamp_utc_ms",
                "side",
                name="uq_robot_rejection_identity",
            ),
        )
        op.create_index(
            "ix_robot_rejections_acct_magic_ts",
            "robot_rejections",
            ["account_id", "magic_number", "timestamp_utc_ms"],
        )
        op.create_index(
            "ix_robot_rejections_sym_ts",
            "robot_rejections",
            ["symbol", "timestamp_utc_ms"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())
    if "robot_rejections" in existing_tables:
        op.drop_index("ix_robot_rejections_sym_ts", table_name="robot_rejections")
        op.drop_index("ix_robot_rejections_acct_magic_ts", table_name="robot_rejections")
        op.drop_table("robot_rejections")
