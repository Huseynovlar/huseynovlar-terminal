"""Add ETF & Options contract metadata columns to manual_positions (v2.2.0).

Revision ID: 0003_etf_and_options_positions
Revises: 0002_performance_composite_indexes
Create Date: 2026-12-02 20:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0003_etf_and_options_positions"
down_revision: str | None = "0002_performance_composite_indexes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NEW_COLUMNS: list[tuple[str, str]] = [
    ("underlying_symbol", "VARCHAR(32) NOT NULL DEFAULT ''"),
    ("contract_symbol", "VARCHAR(64) NOT NULL DEFAULT ''"),
    ("option_type", "VARCHAR(12) NOT NULL DEFAULT ''"),
    ("side", "VARCHAR(12) NOT NULL DEFAULT 'long'"),
    ("strike", "DOUBLE PRECISION"),
    ("expiration_date", "VARCHAR(16) NOT NULL DEFAULT ''"),
    ("multiplier", "DOUBLE PRECISION NOT NULL DEFAULT 1.0"),
    ("avg_premium", "DOUBLE PRECISION NOT NULL DEFAULT 0.0"),
]


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "manual_positions" not in set(inspector.get_table_names()):
        return
    existing_cols = {c["name"] for c in inspector.get_columns("manual_positions")}
    for col_name, col_ddl in _NEW_COLUMNS:
        if col_name not in existing_cols:
            op.execute(sa.text(f"ALTER TABLE manual_positions ADD COLUMN {col_name} {col_ddl}"))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "manual_positions" not in set(inspector.get_table_names()):
        return
    existing_cols = {c["name"] for c in inspector.get_columns("manual_positions")}
    for col_name, _ in reversed(_NEW_COLUMNS):
        if col_name in existing_cols:
            op.execute(sa.text(f"ALTER TABLE manual_positions DROP COLUMN {col_name}"))
