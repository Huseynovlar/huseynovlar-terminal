"""Preserve Native Ledger enrollment when an administrator issues a Bridge key."""

import sqlalchemy as sa
from alembic import op

revision = "0021_native_ledger_enrollment"
down_revision = "0020_equity_snapshot_margin"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("mt5_monitor_connections", sa.Column(
        "native_ledger_enrolled", sa.Boolean(), nullable=False, server_default=sa.false(),
    ))
    op.execute(sa.text("""
        UPDATE mt5_monitor_connections
        SET native_ledger_enrolled = true
        WHERE EXISTS (
            SELECT 1 FROM trading_accounts
            WHERE trading_accounts.id = mt5_monitor_connections.account_id
              AND (
                mt5_monitor_connections.gateway_owner = 'NATIVE'
                OR trading_accounts.api_key_prefix = 'monitor-only'
              )
        )
    """))


def downgrade():
    op.drop_column("mt5_monitor_connections", "native_ledger_enrolled")
