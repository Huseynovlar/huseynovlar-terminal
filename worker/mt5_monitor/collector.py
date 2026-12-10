"""Windows-side, single-session capture. The private Linux supervisor owns transport."""

import json
import sys
import time
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path

TERMINAL = Path(r"C:\monitor-terminal\terminal64.exe")


def investor_marker(lines, login):
    expected = f"'{login}': trading has been disabled - investor mode"
    for line in lines:
        fields = line.lstrip("\ufeff").split("\t")
        if len(fields) >= 4 and fields[-2] == "Network" and fields[-1].strip().removesuffix(".") == expected:
            return True
    return False


def check_identity(mt5, expected):
    account = mt5.account_info()
    terminal = mt5.terminal_info()
    if account is None or terminal is None or terminal.connected is not True:
        raise ValueError("DISCONNECTED")
    if account.trade_mode != mt5.ACCOUNT_TRADE_MODE_DEMO:
        raise ValueError("DEMO_REQUIRED")
    if (account.login, account.server, account.company) != expected:
        raise ValueError("IDENTITY_MISMATCH")
    if any(Path(path).resolve() != TERMINAL.parent.resolve() for path in (terminal.path, terminal.data_path)):
        raise ValueError("PROFILE_MISMATCH")
    if account.trade_allowed is not False:
        raise ValueError("INVESTOR_ACCESS_UNVERIFIED")
    return account


def capture_history(mt5, window):
    if window is None:
        return None
    start, end = window
    if not 0 < end - start <= 86400 or end > time.time() + 1:
        raise ValueError("INVALID_INTERVAL")
    deals = mt5.history_deals_get(datetime.fromtimestamp(start, UTC), datetime.fromtimestamp(end, UTC))
    historical = mt5.history_orders_get(datetime.fromtimestamp(start, UTC), datetime.fromtimestamp(end, UTC))
    if deals is None or historical is None:
        raise ValueError("HISTORY_UNAVAILABLE")
    events = []
    for deal in sorted(deals, key=lambda d: (d.time_msc, d.ticket)):
        if start * 1000 <= deal.time_msc < end * 1000:
            events.append(
                {
                    "mt5_deal_ticket": deal.ticket,
                    "order_ticket": deal.order,
                    "position_id": deal.position_id,
                    "magic_number": deal.magic,
                    "symbol": deal.symbol,
                    "volume": str(deal.volume),
                    "price": str(deal.price),
                    "comment": str(deal.comment)[:255],
                    "reason": int(deal.reason),
                    "deal_type": deal.type,
                    "entry_type": deal.entry,
                    "time_msc": deal.time_msc,
                    "ledger_components": {
                        key: format(Decimal(str(getattr(deal, key))), "f")
                        for key in ("profit", "commission", "fee", "swap")
                    },
                }
            )
    return {
        "start": start,
        "end": end,
        "events": events,
        "orders": [
            {"ticket": item.ticket, "time_done_msc": item.time_done_msc, "details": item._asdict()}
            for item in historical
            if start * 1000 <= item.time_done_msc < end * 1000
        ],
    }


def authenticate(mt5, request):
    expected = (int(request["login"]), request["server"], request["company"])
    journal = TERMINAL.parent / "logs" / (datetime.now().strftime("%Y%m%d") + ".log")
    offset = journal.stat().st_size if journal.exists() else 0
    if not mt5.initialize(
        str(TERMINAL),
        login=expected[0],
        server=expected[1],
        password=request.pop("investor_password"),
        portable=True,
        timeout=30000,
    ):
        raise ValueError("AUTH_FAILED")
    check_identity(mt5, expected)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if journal.exists():
            with journal.open("rb") as stream:
                stream.seek(offset)
                tail = stream.read(131073)
            if len(tail) > 131072:
                raise ValueError("INVESTOR_ACCESS_UNVERIFIED")
            lines = tail.decode("utf-16-le", errors="strict").splitlines()
            if investor_marker(lines, expected[0]):
                break
        time.sleep(0.25)
    else:
        raise ValueError("INVESTOR_ACCESS_UNVERIFIED")
    return expected


def snapshot(mt5, expected, challenge):
    check_identity(mt5, expected)
    positions = mt5.positions_get()
    orders = mt5.orders_get()
    account = check_identity(mt5, expected)
    if positions is None or orders is None:
        raise ValueError("SNAPSHOT_UNAVAILABLE")
    amounts = {}
    for name in ("balance", "equity", "credit", "profit", "margin", "margin_free", "margin_level"):
        value = Decimal(str(getattr(account, name)))
        if not value.is_finite():
            raise ValueError("SNAPSHOT_UNAVAILABLE")
        amounts[name] = format(value, "f")
    return {
        "type": "account.state",
        "challenge": challenge,
        "captured_at_ms": time.time_ns() // 1000000,
        "currency": account.currency,
        "is_demo": account.trade_mode == mt5.ACCOUNT_TRADE_MODE_DEMO,
        "leverage": account.leverage,
        **amounts,
        "positions": [item._asdict() for item in positions],
        "orders": [item._asdict() for item in orders],
    }


def history_frame(mt5, expected, request):
    check_identity(mt5, expected)
    history = capture_history(mt5, request["history_window"])
    check_identity(mt5, expected)
    return {
        "type": "history.window",
        "challenge": request["challenge"],
        "history": history,
        "captured_at_ms": time.time_ns() // 1000000,
    }


def capture(mt5, request):
    expected = authenticate(mt5, request)
    yield snapshot(mt5, expected, request["challenge"])
    yield history_frame(mt5, expected, request)


def main():
    import MetaTrader5 as mt5

    try:
        data = sys.stdin.buffer.readline(4097)
        if len(data) > 4096 or not data.endswith(b"\n"):
            return 2
        request = json.loads(data)
        expected = authenticate(mt5, request)
        challenge = request["challenge"]
        while line := sys.stdin.buffer.readline(4097):
            if len(line) > 4096 or not line.endswith(b"\n"):
                return 2
            command = json.loads(line)
            if command["type"] == "snapshot":
                result = snapshot(mt5, expected, challenge)
            elif command["type"] == "history":
                try:
                    result = history_frame(mt5, expected, dict(command, challenge=challenge))
                except ValueError as exc:
                    if str(exc) != "HISTORY_UNAVAILABLE":
                        raise
                    check_identity(mt5, expected)
                    result = {"type": "error", "code": "HISTORY_UNAVAILABLE"}
            else:
                return 2
            print(json.dumps(result, allow_nan=False), flush=True)
        return 0
    except ValueError as exc:
        code = str(exc)
        if code not in {"AUTH_FAILED", "IDENTITY_MISMATCH", "DISCONNECTED", "INVESTOR_ACCESS_UNVERIFIED"}:
            code = "CAPTURE_REJECTED"
        print(json.dumps({"type": "error", "code": code}), flush=True)
        return 2
    except Exception:
        print('{"type":"error","code":"CAPTURE_REJECTED"}', flush=True)
        return 2
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    sys.exit(main())
