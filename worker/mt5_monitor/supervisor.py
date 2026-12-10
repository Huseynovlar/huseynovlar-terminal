"""Reconcile a private collector slot with its operator-mounted assignment."""

import json
import os
import random
import signal
import subprocess
import time
from pathlib import Path
from uuid import UUID

ASSIGNMENT = Path("/run/monitor-assignment/desired.json")


def desired(path=ASSIGNMENT):
    try:
        with path.open("rb") as handle:
            content = handle.read(8193)
        if len(content) > 8192:
            return None
        data = json.loads(content)
        if not time.time() < data.get("expires_at", 0) <= time.time() + 60:
            return None
        if data.get("state") != "RUNNING" or type(data.get("epoch")) is not int or data["epoch"] <= 0:
            return None
        return str(UUID(data["connection_id"])), data["epoch"]
    except (OSError, KeyError, ValueError, AttributeError, TypeError):
        return None


def stop_terminal():
    # Wine selects the server by this slot's WINEPREFIX. A new prefix can have no running server.
    result = subprocess.run(["wineserver", "-k"], timeout=10, capture_output=True)
    if result.returncode not in (0, 1):
        raise ValueError("TERMINAL_BOOTSTRAP_FAILED")
    subprocess.run(["wineserver", "-w"], timeout=15, capture_output=True, check=True)


def terminate(process):
    if process is None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
    except ProcessLookupError:
        process.wait()
    finally:
        stop_terminal()


def main():
    stop = False

    def shutdown(*_):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    process = active = None
    retry_at = 0.0
    failures = 0
    try:
        while not stop:
            target = desired()
            if target != active:
                terminate(process)
                process, active, failures, retry_at = None, target, 0, 0
            now = time.monotonic()
            if process and process.poll() is not None:
                failures = 0 if process.returncode == 0 else failures + 1
                retry_at = now + random.uniform(1, min(120, 2**failures))
                process = None
            if active and process is None and failures < 5 and now >= retry_at:
                # Slot storage stays bound to one account even after stop/restart.
                binding = Path("/state/checkpoints/connection")
                try:
                    with binding.open("x") as handle:
                        handle.write(active[0])
                        handle.flush()
                        os.fsync(handle.fileno())
                except FileExistsError:
                    pass
                if binding.read_text() == active[0]:
                    process = subprocess.Popen(["python3", "/opt/monitor/session.py"], start_new_session=True)
            time.sleep(1)
    finally:
        terminate(process)


if __name__ == "__main__":
    main()
