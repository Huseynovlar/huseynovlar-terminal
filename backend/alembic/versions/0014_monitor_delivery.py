"""Track source generations, aggregate revisions and pending snapshot publication."""
import sqlalchemy as sa
from alembic import op

revision = "0014_monitor_delivery"
down_revision = "0013_monitor_history_pause"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("mt5_monitor_connections", sa.Column("history_error", sa.String(32)))
    op.add_column("mt5_monitor_connections", sa.Column("history_from", sa.BigInteger()))
    for name in ("source_epoch", "published_cursor"):
        op.add_column("mt5_monitor_connections", sa.Column(name, sa.BigInteger(), nullable=False, server_default="0"))
    op.create_table(
        "mt5_monitor_portfolio",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("revision", sa.BigInteger(), nullable=False),
        sa.Column("portfolio", sa.JSON(), nullable=False),
    )


def downgrade():
    raise RuntimeError("Disable gateway publication and retain financial revisions.")
