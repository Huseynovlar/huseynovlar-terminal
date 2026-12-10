"""Private Linux entry point for one assigned Windows collector process."""

import asyncio
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import time
from contextlib import ExitStack, suppress
from pathlib import Path
from urllib.request import Request, build_opener

import jwt
from manager import NoRedirect
from supervisor import ASSIGNMENT, desired


async def read_frame(process):
    data = await asyncio.wait_for(process.stdout.readline(), timeout=65)
    return json.loads(data)


async def close_capture(process):
    if process.returncode is None:
        with suppress(ProcessLookupError):
            process.kill()
    await asyncio.wait_for(process.communicate(), timeout=10)


def capture_once(runner, stream, assignment, resources):
    identity = (assignment["connection_id"], assignment["epoch"])
    origin = os.environ["MONITOR_BACKEND_ORIGIN"]
    if desired() != identity or not origin.startswith("https://"):
        return 1
    request = Request(
        origin.rstrip("/") + "/api/v1/internal/mt5-monitor/credential",
        data=b"",
        headers={"Authorization": "Bearer " + assignment["credential_permit"]},
    )
    with build_opener(NoRedirect()).open(request, timeout=5) as response:
        password = json.loads(response.read(4096))["investor_password"]
    if desired() != identity:
        return 1
    packet = {key: assignment[key] for key in ("login", "server", "company")}
    packet["investor_password"] = password
    python = Path(os.environ["WINEPREFIX"]) / "drive_c/monitor-python/python.exe"
    # End every process in this slot's private prefix before observing the new login.
    subprocess.run(["wineserver", "-k"], check=True, timeout=10, capture_output=True)
    subprocess.run(["wineserver", "-w"], check=True, timeout=15, capture_output=True)
    if desired() != identity:
        return 1
    challenge = secrets.token_hex(32)
    verifier_socket = Path("/run/monitor-verifier/service.sock")
    if verifier_socket.is_socket():
        with socket.socket(socket.AF_UNIX) as verifier:
            verifier.settimeout(10)
            verifier.connect(str(verifier_socket))
            verifier.sendall(
                json.dumps({"scope": "begin", "connection_id": identity[0], "epoch": identity[1]}).encode() + b"\n"
            )
            with verifier.makefile("rb") as reader:
                candidate = reader.readline(128).decode().strip()
            if len(candidate) == 64:
                challenge = candidate
    packet["challenge"] = challenge
    checkpoint = Path("/state/checkpoints/history-until")
    now = int(time.time())
    cursor = (
        int(assignment["history_until"])
        if assignment.get("history_until") is not None
        else int(os.environ.get("MONITOR_HISTORY_START", 946684800))
    )
    start = max(0, min(cursor, now) - 120)
    packet["history_window"] = None if assignment.get("history_paused") else [start, min(now, start + 86400)]
    child = runner.run(
        asyncio.create_subprocess_exec(
            "xvfb-run",
            "-a",
            "wine",
            str(python),
            r"C:\monitor-tools\collector.py",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=8 * 1024 * 1024,
        )
    )
    resources.callback(lambda: runner.run(close_capture(child)))
    child.stdin.write(json.dumps(packet).encode() + b"\n")
    child.stdin.close()
    if desired() != identity:
        return 1
    # A diagnostic capture alone cannot authorize a snapshot or a history permit.
    result = runner.run(read_frame(child))
    state = "INVESTOR_ACCESS_UNVERIFIED" if result.get("type") == "account.state" else result.get("code")
    if result.get("type") == "account.state" and result.pop("challenge", None) == challenge:
        # A private, operator-provisioned verifier may issue a grant only after runtime acceptance.
        # With no verifier installed, the diagnostic path remains fail-closed.
        verifier_socket = Path("/run/monitor-verifier/service.sock")
        if verifier_socket.is_socket():
            from attestation import capture_digest, verify_capture

            def permit(scope, capture):
                evidence = {
                    "challenge": challenge,
                    "connection_id": identity[0],
                    "epoch": identity[1],
                    "scope": scope,
                    "capture_digest": capture_digest(capture),
                }
                with socket.socket(socket.AF_UNIX) as verifier:
                    verifier.settimeout(5)
                    verifier.connect(str(verifier_socket))
                    verifier.sendall(json.dumps(evidence).encode() + b"\n")
                    with verifier.makefile("rb") as reader:
                        token = reader.readline(4097).decode().strip()
                verify_capture(
                    token,
                    Path("/run/monitor-verifier/public.pem").read_bytes(),
                    os.environ["MT5_MONITOR_INSTALLATION"],
                    assignment,
                    capture,
                    challenge,
                    scope,
                )
                return token

            try:
                token = permit("investor-live", result)
            except (ValueError, OSError, jwt.PyJWTError):
                state = "INVESTOR_ACCESS_UNVERIFIED"
                token = None
            if token is None:
                resources.close()
                return report_diagnostic(identity, state)
            if desired() != identity:
                return 1
            endpoint = "wss://" + origin.removeprefix("https://").rstrip("/") + "/api/v1/ws/account-monitor"
            runner.run(stream.publish(endpoint, token, assignment, result))
            frame = runner.run(read_frame(child))
            if frame.get("type") != "history.window" or frame.get("challenge") != challenge or desired() != identity:
                return 1
            history = frame["history"]
            if history is None:
                return 0
            from spool import Spool
            from transport import replay

            evidence = {"captured_at_ms": frame["captured_at_ms"], **history}
            history_token = permit("investor-history", evidence)
            spool = Spool.resume(
                Path("/state/checkpoints/events.sqlite"),
                *identity,
                max_bytes=int(os.environ.get("MONITOR_SPOOL_BYTES", 67108864)),
            )

            def pages():
                count = max(1, len(history["events"]), len(history["orders"]))
                for offset in range(0, count, 64):
                    yield json.dumps(
                        {
                            "events": history["events"][offset : offset + 64],
                            "orders": history["orders"][offset : offset + 64],
                            "window_start": history["start"],
                            "window_end": history["end"],
                            "complete": offset + 64 >= count,
                        },
                        sort_keys=True,
                    ).encode()

            try:
                runner.run(replay(spool, endpoint, history_token, pages()))
            except sqlite3.OperationalError as exc:
                if getattr(exc, "sqlite_errorcode", None) != sqlite3.SQLITE_FULL:
                    raise
                state = "SPOOL_FULL"
            else:
                if desired() == identity:
                    temporary = checkpoint.with_suffix(".tmp")
                    temporary.write_text(str(history["end"]))
                    temporary.replace(checkpoint)
                return 0
    resources.close()
    if state not in {"AUTH_FAILED", "INVESTOR_ACCESS_UNVERIFIED", "IDENTITY_MISMATCH", "DISCONNECTED", "SPOOL_FULL"}:
        state = "ERROR"
    return report_diagnostic(identity, state)


def report_diagnostic(identity, state):
    current = json.loads(ASSIGNMENT.read_text())
    if (current.get("connection_id"), current.get("epoch")) != identity:
        return 1
    diagnostic = Request(
        os.environ["MONITOR_BACKEND_ORIGIN"].rstrip("/") + "/api/v1/internal/mt5-monitor/diagnostic",
        data=json.dumps({"state": state}).encode(),
        headers={"Authorization": "Bearer " + current["diagnostic_permit"], "Content-Type": "application/json"},
    )
    with build_opener(NoRedirect()).open(diagnostic, timeout=5) as response:
        if response.status != 204:
            return 1
    if state in {"DISCONNECTED", "SPOOL_FULL", "ERROR"}:
        return 1
    while desired() == identity:
        time.sleep(1)
    return 0


def main():
    from transport import SnapshotStream

    identity = desired()
    stream = SnapshotStream()
    previous = None
    with asyncio.Runner() as runner:
        try:
            while identity and desired() == identity:
                assignment = json.loads(ASSIGNMENT.read_text())
                current = assignment["credential_permit"]
                if previous == current:
                    time.sleep(0.25)
                    continue
                previous = current
                with ExitStack() as resources:
                    status = capture_once(runner, stream, assignment, resources)
                if status:
                    return status
        finally:
            runner.run(stream.close())
    return 0


if __name__ == "__main__":
    try:
        status = main()
    except Exception:
        status = 1
    raise SystemExit(status)
