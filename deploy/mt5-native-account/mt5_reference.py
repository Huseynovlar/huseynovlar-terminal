#!/usr/bin/env python3
"""Capture independent demo fields from an already authenticated official MT5 desktop session."""

import argparse
import os
import re
import sys
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

from demo_acceptance import CASES, demo_windows, read_json, write_private


def collect(mt5, terminal, data_path, identity, company, bounds, investor):
    def check(session):
        if (session is None or str(session.login) != identity["login"] or
                session.server != identity["server"] or session.company != company or
                session.trade_mode != mt5.ACCOUNT_TRADE_MODE_DEMO or
                (investor and session.trade_allowed)):
            raise ValueError("Unexpected MT5 demo session")

    if not mt5.initialize(str(terminal), timeout=5000, portable=True):
        raise ValueError("Official terminal initialization failed")
    try:
        running = mt5.terminal_info()
        if (running is None or not running.connected or Path(running.data_path).resolve() != data_path or
                Path(running.path).resolve() != terminal.parent):
            raise ValueError("Unexpected official terminal process or data directory")
        check(mt5.account_info())
        positions, orders = mt5.positions_get(), mt5.orders_get()
        account = mt5.account_info()
        check(account)
        observed = datetime.now(UTC)
        fields = {"balance": "balance", "credit": "credit", "equity": "equity", "margin": "margin",
                  "free_margin": "margin_free", "margin_level": "margin_level", "floating_pnl": "profit"}
        snapshot = {"observed_at": observed.isoformat(timespec="seconds"), "currency": account.currency,
                    "currency_digits": account.currency_digits}
        for field, api_name in fields.items():
            value = Decimal(str(getattr(account, api_name)))
            if not value.is_finite():
                raise ValueError("Non-finite official field")
            snapshot[field] = str(value)

        def tickets(rows, time_field=None):
            if rows is None:
                raise ValueError("Official terminal read failed")
            if time_field is not None:
                rows = [row for row in rows if start.timestamp() <= getattr(row, time_field) < end.timestamp()]
            result = [str(row.ticket) for row in rows]
            if len(set(result)) != len(result) or any(not re.fullmatch(r"[1-9][0-9]{0,19}", item) for item in result):
                raise ValueError("Invalid official tickets")
            return sorted(result, key=int)

        reference = {"journal_investor": investor, "server": account.server, "company": account.company,
                     "snapshot": snapshot, "positions": tickets(positions), "pending_orders": tickets(orders)}
        if bounds:
            start, end = (datetime.fromisoformat(bounds[key]) for key in ("from", "until"))
            reference.update(window=bounds, deals=tickets(mt5.history_deals_get(start, end), "time"),
                             historical_orders=tickets(mt5.history_orders_get(start, end), "time_done"))
        check(mt5.account_info())
        if not mt5.terminal_info().connected:
            raise ValueError("Official session disconnected")
        return reference
    finally:
        mt5.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path, help="private stand.json")
    parser.add_argument("case", choices=[case for case in CASES if not case.endswith("-wrong")])
    parser.add_argument("terminal", type=Path, help="dedicated portable official terminal64.exe")
    parser.add_argument("data_path", type=Path, help="expected portable terminal data directory")
    parser.add_argument("output", type=Path, help="new private reference JSON fragment")
    parser.add_argument("--journal-role", choices=("investor", "master"), required=True,
                        help="role just verified in the current terminal Journal")
    args = parser.parse_args()
    try:
        import MetaTrader5 as mt5

        plan = read_json(args.plan)
        alias, role, *window = args.case.split("-")
        identity = plan["demo_accounts"][alias]
        if (args.journal_role != role or
                not re.fullmatch(r"(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9_.-]*(?:Demo|Trial)[A-Za-z0-9_.-]*",
                                 identity["server"], re.IGNORECASE)):
            raise ValueError("Expected the exact demo account and matching Journal role")
        demo_windows(plan["windows"])
        bounds = plan["windows"][window[0]] if window and window[0] in plan["windows"] else None
        value = collect(mt5, args.terminal.resolve(strict=True), args.data_path.resolve(strict=True),
                        identity, plan["companies"][identity["server"]], bounds, role == "investor")
        write_private(args.output, {args.case: value})
    except (ImportError, ValueError, TypeError, KeyError, AttributeError, OSError):
        sys.exit("Official MT5 demo reference failed. Check the approved plan, current Journal, terminal and private files.")


if __name__ == "__main__":
    os.umask(0o077)
    main()
