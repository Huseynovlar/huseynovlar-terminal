"""Repair legacy history foreign keys once. Keep all existing robot rows."""

from sqlalchemy import inspect

from alembic import op

revision = "0007_history_constraints"
down_revision = "0006_v22_research_azn_sofaz"
branch_labels = depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name != "postgresql":
        return
    inspector = inspect(bind)
    for table in ("deals", "balance_operations"):
        columns = {col["name"]: col for col in inspector.get_columns(table)}
        if not columns["account_id"]["nullable"]:
            op.alter_column(table, "account_id", nullable=True)
        keys = [fk for fk in inspector.get_foreign_keys(table) if fk["constrained_columns"] == ["account_id"]]
        if any(fk["referred_table"] != "trading_accounts" or fk["referred_columns"] != ["id"] for fk in keys):
            raise ValueError(f"Unexpected account reference on {table}")
        if len(keys) == 1 and keys[0]["options"].get("ondelete") == "SET NULL":
            continue
        for fk in keys:
            op.drop_constraint(fk["name"], table, type_="foreignkey")
        op.create_foreign_key(
            f"fk_{table}_account_id_set_null", table, "trading_accounts", ["account_id"], ["id"], ondelete="SET NULL"
        )
    if "ck_robots_no_phantom" not in {ck["name"] for ck in inspector.get_check_constraints("robots")}:
        op.execute("""ALTER TABLE robots ADD CONSTRAINT ck_robots_no_phantom CHECK (
            name IS NOT NULL AND LOWER(TRIM(name)) NOT IN ('', '(null)', 'null', 'none', 'unknown')
            AND LOWER(TRIM(COALESCE(version, ''))) <> 'vauto'
            AND UPPER(TRIM(COALESCE(timeframe, ''))) <> 'PERIOD_CURRENT') NOT VALID""")


def downgrade() -> None:
    raise RuntimeError("Retain history-preserving constraints on application rollback")
