"""Read-only diagnostic for a disposable demo worker. Run with Windows Python in its private prefix."""

import argparse
import getpass
import json
import os
import sys
import time
import warnings
from pathlib import Path


def inspect_session(account, terminal, *, login, server, company, directory, demo_mode):
    if account is None or terminal is None or terminal.connected is not True:
        return {"result": "DISCONNECTED"}
    if account.trade_mode != demo_mode:
        return {"result": "DEMO_REQUIRED"}
    if (account.login, account.server, account.company) != (login, server, company):
        return {"result": "IDENTITY_MISMATCH"}
    if Path(terminal.path).resolve() != directory or Path(terminal.data_path).resolve() != directory:
        return {"result": "PROFILE_MISMATCH"}
    return {
        "result": "TRADE_ALLOWED" if account.trade_allowed else "READ_ONLY_UNVERIFIED",
        "account_trade_allowed": account.trade_allowed,
        "account_trade_expert": account.trade_expert,
        "terminal_trade_allowed": terminal.trade_allowed,
        "terminal_build": terminal.build,
    }


def bootstrap_only():
    from first_run import check_single_terminal, close_terminal, launch_terminal, wait_for_terminal
    from runtime_diagnostics import emit

    emit("windows_python", "entered")
    process = None
    started = time.monotonic()
    try:
        process = launch_terminal(Path(r"C:\monitor-terminal\terminal64.exe"), Path(__file__).with_name("monitor.ini"))
        wait_for_terminal(process)
        check_single_terminal(process, started)
    except Exception:
        emit("runtime", "failed", started=started)
        return 2
    else:
        emit("runtime", "probe_ready", started=started)
    finally:
        cleaned = close_terminal(process)
    return 0 if cleaned else 2


def main():
    if sys.argv[1:] == ["--bootstrap-only"]:
        return bootstrap_only() if os.name == "nt" else 2
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument("--login", type=int, required=True)
    parser.add_argument("--server", required=True)
    parser.add_argument("--company", required=True)
    args = parser.parse_args()
    executable = args.executable.resolve(strict=True)
    if os.name != "nt" or executable.name.lower() != "terminal64.exe" or not sys.stdin.isatty():
        parser.error("A private Windows demo terminal and interactive console are required.")
    import MetaTrader5 as mt5

    warnings.simplefilter("error", getpass.GetPassWarning)
    try:
        password = getpass.getpass("Disposable demo password: ")
        if not password:
            return 2
        if not mt5.initialize(str(executable), login=args.login, password=password, server=args.server, portable=True):
            print('{"result":"INITIALIZE_FAILED"}')
            return 2
        del password
        report = inspect_session(
            mt5.account_info(),
            mt5.terminal_info(),
            login=args.login,
            server=args.server,
            company=args.company,
            directory=executable.parent,
            demo_mode=mt5.ACCOUNT_TRADE_MODE_DEMO,
        )
        print(json.dumps(report))
        return 0 if report["result"] in {"READ_ONLY_UNVERIFIED", "TRADE_ALLOWED"} else 2
    except Exception:
        print('{"result":"PROBE_FAILED"}')
        return 2
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    sys.exit(main())
