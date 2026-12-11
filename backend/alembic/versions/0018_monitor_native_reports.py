"""Keep the latest redacted Native Gateway report per connection."""

import sqlalchemy as sa
from alembic import op

revision = "0018_monitor_native_reports"
down_revision = "0017_monitor_broker_directory"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "mt5_monitor_native_reports",
        sa.Column("connection_id", sa.String(36),
                  sa.ForeignKey("mt5_monitor_connections.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("epoch", sa.BigInteger(), nullable=False),
        sa.Column("credential_claim", sa.String(36), nullable=False),
        sa.Column("observed_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("summary", sa.JSON(), nullable=False),
    )
    op.create_table(
        "mt5_monitor_directory_candidates",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("observed_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("candidates", sa.JSON(), nullable=False),
    )
    op.execute("INSERT INTO mt5_monitor_directory_candidates (id, observed_at_ms, candidates) VALUES (1, 0, '[]')")


def downgrade():
    op.drop_table("mt5_monitor_directory_candidates")
    op.drop_table("mt5_monitor_native_reports")
