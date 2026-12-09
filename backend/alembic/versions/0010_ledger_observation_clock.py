"""Add the broker clock to observations without guessing it for old snapshots."""

import sqlalchemy as sa

from alembic import op

revision = "0010_ledger_observation_clock"
down_revision = "0009_ledger_history_sync"
branch_labels = depends_on = None


def upgrade():
    op.add_column(
        "ledger_history_sync", sa.Column("accepted_items", sa.BigInteger(), server_default="0", nullable=False)
    )
    op.add_column("ledger_history_sync", sa.Column("last_synced_at", sa.DateTime(timezone=True), nullable=True))
    op.execute("""
        UPDATE ledger_history_sync AS sync
        SET accepted_items = stats.items, last_synced_at = stats.synced_at
        FROM (
            SELECT ledger_account_id, SUM((ack->>'count')::bigint) AS items,
                   MAX(committed_at) FILTER (WHERE ack->>'state' = 'SYNCED') AS synced_at
            FROM ledger_history_receipts GROUP BY ledger_account_id
        ) AS stats WHERE stats.ledger_account_id = sync.ledger_account_id
    """)
    op.add_column("ledger_history_sync", sa.Column("diagnostic", sa.JSON(), nullable=True))
    op.add_column("ledger_events", sa.Column("last_history_pass", sa.String(32), nullable=True))
    op.add_column("ledger_history_sync", sa.Column("history_pass", sa.String(32), nullable=True))
    op.add_column("ledger_history_sync", sa.Column("delivered_ranges", sa.JSON(), nullable=True))
    op.add_column("ledger_history_sync", sa.Column("missing_ranges", sa.JSON(), nullable=True))
    op.add_column("ledger_anchors", sa.Column("broker_msc", sa.BigInteger(), nullable=True))
    op.create_index("ix_ledger_anchor_broker", "ledger_anchors", ["ledger_account_id", "broker_msc"])
    op.create_index(
        "ix_ledger_run_pair", "ledger_reconciliations", ["ledger_account_id", "opening_id", "closing_id", "revision"]
    )
    op.create_index("ix_ledger_receipt_time", "ledger_history_receipts", ["ledger_account_id", "committed_at"])


def downgrade():
    # Preserve the observed clock and receipt history on application rollback.
    raise RuntimeError("Roll back the application with the additive schema retained.")
