"""Add Stage 7 WSS admissions and preserve unavailable strategy attribution."""

import sqlalchemy as sa
from alembic import op

from app.modules.mt5_monitor.schema_v1 import native_wss_admissions, native_wss_observations

revision = "0019_monitor_native_wss"
down_revision = "0018_monitor_native_reports"
branch_labels = None
depends_on = None


def upgrade():
    for table in (native_wss_admissions, native_wss_observations):
        table.create(op.get_bind())
    for table in ("deals", "open_positions_live"):
        with op.batch_alter_table(table) as batch:
            batch.alter_column("magic_number", existing_type=sa.BigInteger(), nullable=True)


def downgrade():
    for table in ("deals", "open_positions_live"):
        with op.batch_alter_table(table) as batch:
            batch.alter_column("magic_number", existing_type=sa.BigInteger(), nullable=False)
    for table in (native_wss_observations, native_wss_admissions):
        table.drop(op.get_bind())
