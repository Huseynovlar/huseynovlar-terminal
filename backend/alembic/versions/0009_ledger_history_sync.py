"""Persist account-scoped history delivery cursors and committed batch receipts."""

import sqlalchemy as sa

from alembic import op

revision = "0009_ledger_history_sync"
down_revision = "0008_balance_ledger"
branch_labels = depends_on = None


def upgrade() -> None:
    op.create_table(
        "ledger_history_sync",
        sa.Column("ledger_account_id", sa.String(36), sa.ForeignKey("ledger_accounts.id"), primary_key=True),
        sa.Column("state", sa.String(24), nullable=False),
        sa.Column("lease_owner", sa.String(80)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("available_from_msc", sa.BigInteger()),
        sa.Column("available_until_msc", sa.BigInteger()),
        sa.Column("window_from_msc", sa.BigInteger()),
        sa.Column("window_until_msc", sa.BigInteger()),
        sa.Column("cursor_msc", sa.BigInteger()),
        sa.Column("cursor_ticket", sa.String(64)),
        sa.Column("last_ack_at", sa.DateTime(timezone=True)),
    )
    op.create_table(
        "ledger_history_receipts",
        sa.Column("ledger_account_id", sa.String(36), sa.ForeignKey("ledger_history_sync.ledger_account_id"),
                  primary_key=True),
        sa.Column("batch_id", sa.String(64), primary_key=True),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("ack", sa.JSON(), nullable=False),
        sa.Column("committed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )


def downgrade() -> None:
    raise RuntimeError("Disable history sync to roll back. Retain committed delivery receipts.")
