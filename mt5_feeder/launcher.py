"""Safe single-instance process launcher for Read-Only MT5 Market Data Feeder.

Fixes the production lock-inheritance bug where `os.set_inheritable(..., True)` + `os.execve()`
leaked `/tmp/mt5-market-feeder.lock` into long-lived Wine / `wineserver` child processes, causing
`Feeder launcher already running` on `supervisorctl restart market-feeder`.

Invariants:
- Uses `/tmp/mt5-market-feeder-v2.lock` (override via `MT5_FEEDER_LOCK_FILE` or `--lock-file`).
- Acquires an exclusive non-blocking `fcntl.flock(LOCK_EX | LOCK_NB)` strictly in the parent
  launcher with `os.set_inheritable(fd, False)`.
- Spawns the feeder child via `subprocess.Popen(..., close_fds=True)` (never `os.execve()`),
  so the lock FD is NEVER inherited by Python/Wine/`wineserver`/MT5 descendants.
- Forwards `SIGTERM` and `SIGINT` to the direct child process only, waits for graceful shutdown,
  and releases the lock on exit without ever touching `wineserver` or MetaTrader 5.
"""

from __future__ import annotations

import argparse
import contextlib
import errno
import fcntl
import logging
import os
import shlex
import signal
import subprocess
import sys
import time
from collections.abc import Sequence

DEFAULT_LOCK_PATH = "/tmp/mt5-market-feeder-v2.lock"
DEFAULT_STOP_TIMEOUT_SEC = 15.0

logger = logging.getLogger("mt5_feeder.launcher")


class FeederAlreadyRunningError(RuntimeError):
    """Raised when another launcher instance already holds the exclusive flock."""


def acquire_launcher_lock(lock_path: str = DEFAULT_LOCK_PATH) -> int:
    """Acquire a non-inheritable exclusive flock in the parent launcher process.

    Returns the open file descriptor. Caller must release via `release_launcher_lock(fd)`.
    Raises `FeederAlreadyRunningError` if another live launcher holds the lock.
    """
    parent_dir = os.path.dirname(lock_path)
    if parent_dir:
        os.makedirs(parent_dir, exist_ok=True)

    flags = os.O_CREAT | os.O_RDWR
    if hasattr(os, "O_CLOEXEC"):
        flags |= os.O_CLOEXEC

    fd = os.open(lock_path, flags, 0o644)
    try:
        os.set_inheritable(fd, False)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                raise FeederAlreadyRunningError(
                    f"Feeder launcher already running (lock held: {lock_path})"
                ) from exc
            raise

        with contextlib.suppress(OSError):
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
            os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        return fd
    except Exception:
        with contextlib.suppress(OSError):
            os.close(fd)
        raise


def release_launcher_lock(fd: int | None) -> None:
    """Release and close the parent launcher lock FD safely."""
    if fd is None or fd < 0:
        return
    with contextlib.suppress(OSError):
        fcntl.flock(fd, fcntl.LOCK_UN)
    with contextlib.suppress(OSError):
        os.close(fd)


def resolve_child_command(argv: Sequence[str] | None = None) -> list[str]:
    """Resolve the child feeder command from explicit CLI args, `MT5_FEEDER_CMD`, or default module."""
    if argv:
        return list(argv)
    env_cmd = os.getenv("MT5_FEEDER_CMD", "").strip()
    if env_cmd:
        return shlex.split(env_cmd)
    return [sys.executable, "-m", "mt5_feeder.feeder"]


def run_launcher(
    child_cmd: Sequence[str],
    *,
    lock_path: str = DEFAULT_LOCK_PATH,
    stop_timeout_sec: float = DEFAULT_STOP_TIMEOUT_SEC,
    env: dict[str, str] | None = None,
) -> int:
    """Hold the exclusive lock in the parent launcher and supervise a single `close_fds=True` child."""
    if not child_cmd:
        raise ValueError("child_cmd must not be empty")

    lock_fd = acquire_launcher_lock(lock_path)
    child: subprocess.Popen[bytes] | None = None
    received_signal: int | None = None
    prev_sigterm = signal.getsignal(signal.SIGTERM)
    prev_sigint = signal.getsignal(signal.SIGINT)

    def _forward_signal(signum: int, _frame: object) -> None:
        nonlocal received_signal
        received_signal = signum
        proc = child
        if proc is not None and proc.poll() is None:
            logger.info("mt5_feeder.launcher: forwarding signal %d to child pid=%d", signum, proc.pid)
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.send_signal(signum)

    try:
        signal.signal(signal.SIGTERM, _forward_signal)
        signal.signal(signal.SIGINT, _forward_signal)

        # CRITICAL: close_fds=True ensures the lock FD is NEVER leaked to Python/Wine/wineserver children.
        child = subprocess.Popen(
            list(child_cmd),
            close_fds=True,
            env=env if env is not None else os.environ.copy(),
        )
        logger.info(
            "mt5_feeder.launcher: started child pid=%d lock=%s cmd=%s",
            child.pid,
            lock_path,
            " ".join(child_cmd),
        )

        timeout = max(0.5, float(stop_timeout_sec))
        while True:
            rc = child.poll()
            if rc is not None:
                return int(rc)
            if received_signal is not None:
                # Signal was forwarded to child; wait bounded graceful timeout for child exit
                try:
                    rc = child.wait(timeout=timeout)
                    return int(rc)
                except subprocess.TimeoutExpired:
                    logger.warning(
                        "mt5_feeder.launcher: child pid=%d did not exit within %.1fs after signal %d; sending SIGKILL to child only",
                        child.pid,
                        timeout,
                        received_signal,
                    )
                    # Kill ONLY the direct child process (never killpg / wineserver / MT5)
                    with contextlib.suppress(ProcessLookupError, OSError):
                        child.kill()
                    rc = child.wait()
                    return int(rc)
            time.sleep(0.05)
    finally:
        with contextlib.suppress(Exception):
            signal.signal(signal.SIGTERM, prev_sigterm)
        with contextlib.suppress(Exception):
            signal.signal(signal.SIGINT, prev_sigint)
        if child is not None and child.poll() is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                child.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired, OSError):
                child.wait(timeout=min(5.0, max(0.5, float(stop_timeout_sec))))
            if child.poll() is None:
                with contextlib.suppress(ProcessLookupError, OSError):
                    child.kill()
                with contextlib.suppress(OSError):
                    child.wait(timeout=2.0)
        release_launcher_lock(lock_fd)


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(
        level=os.getenv("MT5_FEEDER_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    parser = argparse.ArgumentParser(
        description="Single-instance supervisor launcher for Read-Only MT5 Market Data Feeder V2",
    )
    parser.add_argument(
        "--lock-file",
        default=os.getenv("MT5_FEEDER_LOCK_FILE", DEFAULT_LOCK_PATH).strip() or DEFAULT_LOCK_PATH,
        help=f"Exclusive flock file path (default: {DEFAULT_LOCK_PATH})",
    )
    parser.add_argument(
        "--stop-timeout",
        type=float,
        default=float(os.getenv("MT5_FEEDER_STOP_TIMEOUT_SEC", str(DEFAULT_STOP_TIMEOUT_SEC))),
        help="Graceful shutdown wait timeout in seconds after SIGTERM/SIGINT",
    )
    parser.add_argument(
        "command",
        nargs=argparse.REMAINDER,
        help="Optional child command after '--' (default: python -m mt5_feeder.feeder)",
    )
    args = parser.parse_args(argv)
    cmd_args = list(args.command)
    if cmd_args and cmd_args[0] == "--":
        cmd_args = cmd_args[1:]
    child_cmd = resolve_child_command(cmd_args)

    try:
        return run_launcher(
            child_cmd,
            lock_path=args.lock_file,
            stop_timeout_sec=args.stop_timeout,
        )
    except FeederAlreadyRunningError as exc:
        logger.error("%s", exc)
        sys.stderr.write(f"{exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
