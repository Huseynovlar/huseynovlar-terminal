"""Read the last attested MT5 observation through the broker adapter interface."""

from time import time

from app.modules.brokers.base import BrokerApiAdapter, BrokerConnectionResult


class Mt5MonitoringAdapter(BrokerApiAdapter):
    broker_name = "EXNESS"

    def __init__(self, connection, company="EXNESS"):
        self.broker_name = company
        self.connection = connection

    async def test_connection(self, *, account_id=None, scope="monitoring"):
        row = self.connection
        age = time() * 1000 - (row["captured_at_ms"] or 0)
        ok = (
            scope == "monitoring"
            and account_id == row["account_id"]
            and account_id is not None
            and row["actual"] in {"LIVE", "SYNCING_HISTORY"}
            and row["desired"] == "RUNNING"
            and 0 <= age <= 30_000
        )
        return BrokerConnectionResult(
            ok=ok,
            broker=self.broker_name,
            scope=scope,
            account_id=account_id,
            error_code=None if ok else "NO_CURRENT_ATTESTATION",
            details={"snapshots": True, "history": True, "stream": True, "trade_execution": False},
        )

    def observation(self, account_id):
        if not account_id or account_id != self.connection["account_id"] or self.connection["snapshot"] is None:
            raise ValueError("Account observation unavailable")
        return self.connection["snapshot"]

    async def get_balance(self, account_id):
        snapshot = self.observation(account_id)
        return {key: snapshot[key] for key in ("balance", "credit", "equity", "currency", "margin", "margin_free")}

    async def get_positions(self, account_id):
        return self.observation(account_id)["positions"]
