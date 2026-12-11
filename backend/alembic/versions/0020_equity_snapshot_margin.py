"""Retain equity observations whose margin level is undefined."""

import sqlalchemy as sa
from alembic import op

revision = "0020_equity_snapshot_margin"
down_revision = "0019_monitor_native_wss"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("equity_snapshots") as batch:
        batch.alter_column("margin_level", existing_type=sa.Float(), nullable=True)


def downgrade():
    with op.batch_alter_table("equity_snapshots") as batch:
        batch.alter_column("margin_level", existing_type=sa.Float(), nullable=False)
