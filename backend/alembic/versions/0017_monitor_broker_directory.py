"""Persist operator-approved Native account access points."""

import sqlalchemy as sa
from alembic import op

revision = "0017_monitor_broker_directory"
down_revision = "0016_monitor_gateway_ownership"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "mt5_monitor_broker_directory",
        sa.Column("server_key", sa.String(128), primary_key=True),
        sa.Column("account_mode", sa.String(4), primary_key=True),
        sa.Column("server", sa.String(128), nullable=False),
        sa.Column("company", sa.String(256), nullable=False),
        sa.Column("profile_id", sa.String(36)),
        sa.Column("aliases", sa.JSON(), nullable=False),
        sa.Column("account_types", sa.JSON(), nullable=False),
        sa.Column("region", sa.String(64)),
        sa.Column("endpoints", sa.JSON(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("verified_at", sa.BigInteger(), nullable=False),
        sa.Column("evidence_ref", sa.String(120), nullable=False),
        sa.CheckConstraint("account_mode IN ('DEMO', 'REAL')", name="ck_monitor_directory_mode"),
    )


def downgrade():
    raise RuntimeError("Retain the directory and roll back the application without dropping account access policy.")
