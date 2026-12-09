"""Select the primary snapshot source independently of the Bridge credential."""

import sqlalchemy as sa
from alembic import op

revision = "0012_monitor_source"
down_revision = "0011_mt5_monitor"
branch_labels = depends_on = None
depends_on = None


def upgrade():
    # 0011 creates the current monitor metadata on a fresh installation.
    columns = sa.inspect(op.get_bind()).get_columns("mt5_monitor_connections")
    existing = {col["name"] for col in columns}
    if "projection_cursor" not in existing:
        op.add_column("mt5_monitor_connections", sa.Column("projection_cursor", sa.BigInteger, nullable=False, server_default="0"))
    if "projection" not in existing:
        op.add_column("mt5_monitor_connections", sa.Column("projection", sa.JSON(none_as_null=True)))
    for name in ("source_override", "pending_source"):
        if not any(col["name"] == name for col in columns):
            op.add_column("mt5_monitor_connections", sa.Column(name, sa.String(24)))


def downgrade():
    raise RuntimeError("Retain source ownership while rolling back.")
