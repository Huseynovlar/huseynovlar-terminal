"""Fence legacy and native account assignments in Stage 7."""

import sqlalchemy as sa
from alembic import op

revision = "0016_monitor_gateway_ownership"
down_revision = "0015_historical_usd"
branch_labels = depends_on = None


def upgrade():
    table = "mt5_monitor_connections"
    op.add_column(table, sa.Column("gateway_owner", sa.String(6), server_default="LEGACY", nullable=False))
    op.add_column(table, sa.Column("native_account_mode", sa.String(4)))
    op.add_column(table, sa.Column("native_session_binding", sa.String(64)))
    op.add_column(table, sa.Column("native_credential_claim", sa.String(36)))
    op.create_check_constraint(
        "ck_monitor_gateway_owner", table,
        "(gateway_owner = 'LEGACY' AND native_account_mode IS NULL AND native_session_binding IS NULL "
        "AND native_credential_claim IS NULL) OR "
        "(gateway_owner = 'NATIVE' AND native_account_mode IS NOT NULL AND native_account_mode IN ('DEMO', 'REAL'))",
    )


def downgrade():
    raise RuntimeError("Retain gateway ownership and fencing for registered accounts.")
