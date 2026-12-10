"""Reconcile one private collector slot with its operator-mounted assignment."""

import asyncio
import fcntl
import json
import os
import random
import signal
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path
from uuid import UUID

if __package__:
    from .runtime_diagnostics import emit, forward_stderr
else:
    from runtime_diagnostics import emit, forward_stderr

ASSIGNMENT = Path("/run/monitor-assignment/desired.json")
CHECKPOINTS = Path("/state/checkpoints")
MAX_ATTEMPTS = 5
WINDOWS_LAUNCHER = (
    "xvfb-run", "-a", "-e", "/dev/stderr", "sh", "-c",
    """printf '%s\n' '{"stage":"display","result":"ready"}' >&2; exec "$@" """,
    "monitor-windows", "wine",
)


def read_assignment(path):
    try:
        with path.open("rb") as handle:
            content = handle.read(8193)
        if len(content) > 8192:
            return None, None
        data = json.loads(content)
        now = time.time()
        if not now < data.get("expires_at", 0) <= now + 60:
            return None, None
        if data.get("state") != "RUNNING" or type(data.get("epoch")) is not int or data["epoch"] <= 0:
            return None, None
        return (str(UUID(data["connection_id"])), data["epoch"]), data
    except (OSError, KeyError, ValueError, AttributeError, TypeError, RecursionError):
        return None, None


def desired(path=ASSIGNMENT):
    return read_assignment(path)[0]


def stop_terminal():
    # Wine selects its server by WINEPREFIX. -k may return 1 if there is no running server.
    for flag, stage, timeout, statuses in (
        ("-k", "wine_shutdown", 10, {0, 1}),
        ("-w", "wine_wait", 15, {0}),
    ):
        started = time.monotonic()
        try:
            result = subprocess.run(
                ["wineserver", flag], timeout=timeout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except subprocess.TimeoutExpired as exc:
            emit(stage, "timeout", started=started)
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED") from exc
        except OSError as exc:
            emit(stage, "failed", started=started, errno=exc.errno or 0)
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED") from exc
        ok = result.returncode in statuses
        emit(stage, "ok" if ok else "failed", started=started, returncode=result.returncode)
        if not ok:
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED")


def wait_group(process, seconds):
    deadline = time.monotonic() + seconds
    while True:
        process.poll()  # Reap the leader even if Xvfb or Windows Python outlived it.
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.1)


def terminate(process):
    if process is None:
        return
    started = time.monotonic()
    clean = False
    try:
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        # Wine can outlive the session group. Stop it before waiting for group exit.
        stop_terminal()
    finally:
        if not wait_group(process, 5):
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            clean = wait_group(process, 5)
        else:
            clean = True
        emit("session_group", "cleaned" if clean else "failed", started=started)
        if not clean:
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED")


def supervise():
    stop = False

    def shutdown(*_):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    process = previous = None
    retry_at = 0.0
    attempts = 0
    last_permit = None
    try:
        while not stop:
            target, assignment = read_assignment(ASSIGNMENT)
            if target != previous:
                if process is not None:
                    retired, process = process, None
                    terminate(retired)
                    if target is None:
                        retry_at = time.monotonic() + 1
                # Lease gaps must not reset the same epoch's attempt budget or credential.
                if target is not None:
                    previous, attempts, retry_at, last_permit = target, 0, 0, None

            if process is not None and process.poll() is not None:
                retired, process = process, None
                code = retired.returncode
                terminate(retired)
                retry_at = time.monotonic() + random.uniform(1, min(120, 2**attempts))
                emit("session_retry", "scheduled" if attempts < MAX_ATTEMPTS else "exhausted",
                     attempt=attempts, returncode=code)

            if target and process is None and attempts < MAX_ATTEMPTS and time.monotonic() >= retry_at:
                permit = assignment.get("credential_permit")
                if isinstance(permit, str) and permit and permit != last_permit:
                    # Slot storage stays bound to one account even after stop/restart.
                    binding = CHECKPOINTS / "connection"
                    try:
                        with binding.open("x") as handle:
                            handle.write(target[0])
                            handle.flush()
                            os.fsync(handle.fileno())
                    except FileExistsError:
                        pass
                    if binding.read_text() == target[0]:
                        process = subprocess.Popen(
                            ["python3", "/opt/monitor/session.py", *map(str, target)],
                            stdin=subprocess.PIPE, start_new_session=True,
                        )
                        # Pass the same validated assignment without putting the permit in argv or the environment.
                        with suppress(BrokenPipeError), process.stdin:
                            process.stdin.write(json.dumps(assignment).encode() + b"\n")
                        attempts += 1
                        last_permit = permit
            time.sleep(1)
    finally:
        terminate(process)


async def run_probe():
    started = time.monotonic()
    child = await asyncio.create_subprocess_exec(
        *WINDOWS_LAUNCHER,
        f'{os.environ["WINEPREFIX"]}/drive_c/monitor-python/python.exe',
        r"C:\monitor-tools\probe.py", "--bootstrap-only",
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        start_new_session=True,
    )
    diagnostics = asyncio.create_task(forward_stderr(child.stderr, started=started))
    try:
        code = await asyncio.wait_for(child.wait(), timeout=30)
        emit("windows_python", "exited", started=started, returncode=code)
        return code
    except TimeoutError:
        emit("windows_python", "close_timeout", started=started)
        with suppress(ProcessLookupError):
            os.killpg(child.pid, signal.SIGKILL)
        await asyncio.wait_for(child.wait(), timeout=5)
        return 2
    finally:
        try:
            await asyncio.to_thread(stop_terminal)
        finally:
            try:
                await asyncio.wait_for(diagnostics, timeout=2)
            finally:
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)


def main():
    probe = sys.argv[1:] == ["--bootstrap-probe"]
    if sys.argv[1:] and not probe:
        return 2
    CHECKPOINTS.mkdir(parents=True, exist_ok=True)
    with (CHECKPOINTS / "runtime.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            emit("runtime", "locked")
            return 2
        if probe and ((CHECKPOINTS / "connection").exists() or Path(os.environ["WINEPREFIX"]).exists()
                      or ASSIGNMENT.parent.exists()):
            emit("runtime", "failed")
            return 2
        if Path(os.environ["WINEPREFIX"]).exists():
            stop_terminal()
        started = time.monotonic()
        try:
            result = subprocess.run(["/opt/monitor/slot.sh", "--seed"], timeout=140, capture_output=True)
        except subprocess.TimeoutExpired:
            emit("prefix_setup", "timeout", started=started)
            raise
        emit("prefix_setup", "ok" if result.returncode == 0 else "failed", started=started,
             returncode=result.returncode)
        if result.returncode:
            return 2
        if probe:
            return asyncio.run(run_probe())
        supervise()
    return 0


if __name__ == "__main__":
    try:
        status = main()
    except Exception:
        emit("runtime", "failed")
        status = 1
    raise SystemExit(status)
