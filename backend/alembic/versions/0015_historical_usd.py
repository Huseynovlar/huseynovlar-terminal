"""Allow a native broker posting to have no historical USD valuation."""
from alembic import op

revision = "0015_historical_usd"
down_revision = "0014_monitor_delivery"
branch_labels = depends_on = None


def upgrade():
    for table, column in (("deals", "net_profit_usd"), ("balance_operations", "amount_usd")):
        op.alter_column(table, column, nullable=True)


def downgrade():
    raise RuntimeError("Retain native postings with unknown USD valuation.")
