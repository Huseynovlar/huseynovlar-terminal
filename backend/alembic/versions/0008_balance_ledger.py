"""Add exact ledger tables only through explicitly invoked migrations."""

from alembic import op
from app.modules.balance_ledger.schema_v1 import metadata

revision = "0008_balance_ledger"
down_revision = "0007_history_constraints"
branch_labels = depends_on = None


def upgrade() -> None:
    metadata.create_all(op.get_bind())


def downgrade() -> None:
    raise RuntimeError("Disable ledger access to roll back. Financial evidence must be retained.")
