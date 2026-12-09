"""Add monitoring connection state without changing existing financial accounts."""

from alembic import op
from app.modules.mt5_monitor.schema_v1 import metadata

revision = "0011_mt5_monitor"
down_revision = "0010_ledger_observation_clock"
branch_labels = depends_on = None


def upgrade():
    metadata.create_all(op.get_bind())


def downgrade():
    raise RuntimeError("Disable monitor access and retain the additive schema.")
