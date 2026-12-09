"""Persist backfill cancellation independently of account monitoring."""

import sqlalchemy as sa
from alembic import op

revision = "0013_monitor_history_pause"
down_revision = "0012_monitor_source"
branch_labels = depends_on = None
depends_on = None


def upgrade():
    table = "mt5_monitor_connections"
    if "history_paused" not in {col["name"] for col in sa.inspect(op.get_bind()).get_columns(table)}:
        op.add_column(table, sa.Column("history_paused", sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    raise RuntimeError("Retain the backfill checkpoint and pause state.")
