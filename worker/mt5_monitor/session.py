"""Private Linux entry point for one assigned Windows collector process."""

import asyncio
import json
import os
import socket
import sqlite3
import sys
import time
from contextlib import contextmanager, suppress
from pathlib import Path
from urllib.request import Request, build_opener

import jwt
from bootstrap import prepare_terminal
from manager import NoRedirect
from runtime_diagnostics import emit, forward_stderr
from supervisor import ASSIGNMENT, WINDOWS_LAUNCHER, desired, stop_terminal


async def read_frame(process):
    started = time.monotonic()
    try:
        data = await asyncio.wait_for(process.stdout.readline(), timeout=65)
    except TimeoutError as exc:
        emit("ipc", "timeout", started=started)
        raise ValueError("DISCONNECTED") from exc
    except ValueError as exc:
        emit("ipc", "invalid", started=started)
        raise ValueError("IPC_HANDSHAKE_FAILED") from exc
    if not data:
        code = process.returncode
        emit("ipc", "eof", started=started, **({"returncode": code} if code is not None else {}))
        raise ValueError("IPC_HANDSHAKE_FAILED")
    try:
        frame = json.loads(data)
        if not isinstance(frame, dict):
            raise ValueError
    except (ValueError, RecursionError) as exc:
        emit("ipc", "invalid", started=started)
        raise ValueError("IPC_HANDSHAKE_FAILED") from exc
    return frame


async def close_capture(process):
    # EOF lets Windows Python shut down MT5 and xvfb-run reap its display.
    started = time.monotonic()
    process.stdin.close()
    try:
        status = await asyncio.wait_for(process.wait(), timeout=5)
    except TimeoutError:
        emit("windows_python", "close_timeout", started=started)
        with suppress(ProcessLookupError):
            process.kill()
        status = await asyncio.wait_for(process.wait(), timeout=5)
    emit("windows_python", "exited", started=started, returncode=status)


class VerificationDenied(Exception):
    pass


def verifier_request(fields):
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(5)
            client.connect("/run/monitor-verifier/service.sock")
            client.sendall(json.dumps(fields).encode() + b"\n")
            with client.makefile("rb") as reader:
                reply = reader.readline(4097).decode().strip()
        if not reply or reply == "DENIED" or len(reply) > 4096:
            raise ValueError
        return reply
    except (ValueError, OSError) as exc:
        raise VerificationDenied from exc


def credential(origin, assignment):
    request = Request(
        origin.rstrip("/") + "/api/v1/internal/mt5-monitor/credential",
        data=b"",
        headers={"Authorization": "Bearer " + assignment["credential_permit"]},
    )
    with build_opener(NoRedirect()).open(request, timeout=5) as response:
        return json.loads(response.read(4096))["investor_password"]


@contextmanager
def history_slot():
    import fcntl

    directory = os.environ.get("MONITOR_HISTORY_LOCK_DIR")
    if directory is None:
        # Unpooled standalone slot.
        yield True
        return
    count = int(os.environ.get("MONITOR_HISTORY_CONCURRENCY", 1))
    if not 1 <= count <= 50:
        raise ValueError("Invalid history capacity")
    for index in range(count):
        with (Path(directory) / str(index)).open("rb") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            yield True
            return
    yield False


async def run_lanes(live, history):
    tasks = [asyncio.create_task(fn()) for fn in (live, history)]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in done:
            task.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def report_progress(origin, identity, state):
    current = json.loads(ASSIGNMENT.read_text())
    if desired() != identity or (current["connection_id"], current["epoch"]) != identity:
        raise VerificationDenied
    request = Request(
        origin.rstrip("/") + "/api/v1/internal/mt5-monitor/progress",
        data=json.dumps({"state": state}).encode(),
        headers={"Authorization": "Bearer " + current["progress_permit"], "Content-Type": "application/json"},
    )
    with build_opener(NoRedirect()).open(request, timeout=5):
        pass


async def supervise(assignment, identity):
    from attestation import capture_digest, history_manifest, verify_capture
    from spool import Spool
    from transport import SnapshotStream, replay
    from websockets.exceptions import WebSocketException

    origin = os.environ["MONITOR_BACKEND_ORIGIN"]
    if desired() != identity or not origin.startswith("https://"):
        return 1
    endpoint = "wss://" + origin.removeprefix("https://").rstrip("/") + "/api/v1/ws/account-monitor"
    base = {"connection_id": identity[0], "epoch": identity[1]}
    # Only reset this private prefix when establishing a new authenticated session.
    await asyncio.to_thread(stop_terminal)
    packet = {key: assignment[key] for key in ("login", "server", "company")}
    packet["investor_password"] = await asyncio.to_thread(credential, origin, assignment)
    await asyncio.to_thread(prepare_terminal, assignment, Path(os.environ["WINEPREFIX"]) / "drive_c/monitor-terminal",
                            on_prepare=lambda: report_progress(origin, identity, "PREPARING_TERMINAL"))
    started = time.monotonic()
    try:
        challenge = await asyncio.to_thread(verifier_request, dict(base, scope="begin"))
        if len(challenge) != 64:
            raise VerificationDenied
        emit("verifier", "begin_allowed", started=started)
    except VerificationDenied:
        emit("verifier", "begin_denied", started=started)
        # Diagnostic login may identify a master/invalid password without opening financial lanes.
        challenge = None
    packet["challenge"] = challenge
    if desired() != identity:
        return 1
    python = Path(os.environ["WINEPREFIX"]) / "drive_c/monitor-python/python.exe"
    started = time.monotonic()
    try:
        child = await asyncio.create_subprocess_exec(
            *WINDOWS_LAUNCHER, str(python), r"C:\monitor-tools\collector.py",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=8 * 1024 * 1024,
        )
    except OSError as exc:
        emit("windows_python", "spawn_failed", started=started, errno=exc.errno or 0)
        raise ValueError("TERMINAL_BOOTSTRAP_FAILED") from exc
    emit("windows_python", "spawned", started=started)
    diagnostics = asyncio.create_task(forward_stderr(child.stderr, started=started))
    lock = asyncio.Lock()
    stream = SnapshotStream()

    async def read(command, expected):
        # The Windows process is the sole owner of MT5 IPC and processes one command at a time.
        async with lock:
            child.stdin.write(json.dumps(command).encode() + b"\n")
            await child.stdin.drain()
            started = time.monotonic_ns()
            frame = await read_frame(child)
            print(
                json.dumps(
                    {
                        "metric": "monitor_ipc",
                        "lane": "live" if expected == "account.state" else "backfill",
                        "latency_ms": (time.monotonic_ns() - started) / 1e6,
                        "at_ms": time.time_ns() // 1000000,
                    }
                ),
                flush=True,
            )
        if frame.get("type") == "error":
            raise ValueError(frame.get("code"))
        if desired() != identity or frame.get("type") != expected or frame.pop("challenge", None) != challenge:
            raise VerificationDenied
        return frame

    async def permit(scope, capture):
        try:
            token = await asyncio.to_thread(
                verifier_request,
                dict(
                    base,
                    scope=scope,
                    challenge=challenge,
                    captured_at_ms=capture["captured_at_ms"],
                    capture_digest=capture_digest(capture),
                ),
            )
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
        except (ValueError, OSError, jwt.PyJWTError) as exc:
            raise VerificationDenied from exc

    ready = asyncio.Event()
    last_live = {}
    live_updated = asyncio.Condition()

    async def live():
        published = None
        published_at = 0.0
        while desired() == identity:
            result = await read({"type": "snapshot"}, "account.state")
            token = await permit("investor-live", result)
            state = {key: value for key, value in result.items() if key != "captured_at_ms"}
            if state == published and time.monotonic() - published_at < 5:
                await asyncio.sleep(0.5)
                continue
            try:
                await stream.publish(endpoint, token, assignment, result)
                published, published_at = state, time.monotonic()
                async with live_updated:
                    last_live.update(captured_at_ms=result["captured_at_ms"])
                    live_updated.notify_all()
                ready.set()
            except (TimeoutError, OSError, WebSocketException):
                try:
                    with suppress(TimeoutError):
                        await asyncio.wait_for(diagnostics, timeout=2)
                finally:
                    await stream.close()
                await asyncio.sleep(1)
            await asyncio.sleep(0.5)

    async def history():
        await ready.wait()
        spool = Spool.resume(
            Path("/state/checkpoints") / f"history-v1-{identity[0]}-{identity[1]}.sqlite",
            *identity,
            max_bytes=int(os.environ.get("MONITOR_SPOOL_BYTES", 67108864)),
        )
        cursor = assignment.get("history_until")
        if cursor is None:
            cursor = int(os.environ.get("MONITOR_HISTORY_START", 946684800))
        last_replay_stamp = 0
        while desired() == identity:
            current = json.loads(ASSIGNMENT.read_text())
            if current.get("history_paused"):
                await asyncio.sleep(1)
                continue
            now = int(time.time())
            start = max(0, min(cursor, now) - 120)
            end = min(now, start + 86400)
            backlog_end = spool.staged_end()
            pending = spool.pending(limit=1)
            if pending and backlog_end is None:
                backlog_end = json.loads(pending[0][2])["window_end"]
            lane = "replay" if backlog_end is not None else "backfill"
            try:
                if backlog_end is None:
                    with history_slot() as acquired:
                        if acquired:
                            frame = await read({"type": "history", "history_window": [start, end]}, "history.window")
                    if not acquired:
                        await asyncio.sleep(0.5)
                        continue
                    manifest, pages = history_manifest(frame["history"], frame["captured_at_ms"])
                    token = await permit("investor-history", manifest)
                    payloads = (
                        json.dumps(
                            dict(page, manifest=manifest, page_index=i, capture_proof=token),
                            sort_keys=True,
                            allow_nan=False,
                        ).encode()
                        for i, page in enumerate(pages)
                    )
                    await asyncio.to_thread(spool.stage_window, payloads, end)
                else:
                    end = backlog_end
                async with live_updated:
                    await live_updated.wait_for(
                        lambda previous=last_replay_stamp: last_live.get("captured_at_ms", 0) > previous
                        and time.time_ns() // 1000000 - last_live["captured_at_ms"] <= 30000
                    )
                    replay_capture = dict(last_live)
                last_replay_stamp = replay_capture["captured_at_ms"]
                token = await permit("investor-replay", replay_capture)
                await replay(spool, endpoint, token, lane)
                cursor = end
            except (TimeoutError, OSError, WebSocketException):
                await asyncio.sleep(1)
            except ValueError as exc:
                if str(exc) != "HISTORY_UNAVAILABLE":
                    raise
                await asyncio.to_thread(report_diagnostic, identity, "HISTORY_UNAVAILABLE")
                await asyncio.sleep(5)
            except sqlite3.OperationalError as exc:
                if getattr(exc, "sqlite_errorcode", None) != sqlite3.SQLITE_FULL:
                    raise
                await asyncio.to_thread(report_diagnostic, identity, "SPOOL_FULL")
                await asyncio.sleep(5)
            await asyncio.sleep(1)

    try:
        try:
            child.stdin.write(json.dumps(packet).encode() + b"\n")
            await child.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            emit("ipc", "stdin_closed", started=started)
            raise ValueError("IPC_HANDSHAKE_FAILED") from exc
        finally:
            packet.clear()
        for stage in ("CONNECTING_BROKER", "AUTHENTICATING", "INITIALIZING_IPC", "VERIFYING_INVESTOR_ACCESS"):
            frame = await read_frame(child)
            if frame.get("type") == "error":
                raise ValueError(frame.get("code"))
            if frame != {"type": "progress", "state": stage}:
                raise VerificationDenied
            await asyncio.to_thread(report_progress, origin, identity, stage)
        ready_frame = await read_frame(child)
        if ready_frame.get("type") == "error":
            raise ValueError(ready_frame.get("code"))
        if ready_frame != {"type": "authenticated"} or challenge is None:
            raise VerificationDenied
        started = time.monotonic()
        try:
            verdict = await asyncio.to_thread(verifier_request, dict(base, scope="verify-access", challenge=challenge))
            if verdict != "INVESTOR_VERIFIED":
                raise VerificationDenied
        except VerificationDenied:
            emit("verifier", "access_denied", started=started)
            raise
        emit("verifier", "access_allowed", started=started)
        await run_lanes(live, history)
    finally:
        try:
            await close_capture(child)
        finally:
            try:
                await asyncio.to_thread(stop_terminal)
            finally:
                try:
                    with suppress(TimeoutError):
                        await asyncio.wait_for(diagnostics, timeout=2)
                finally:
                    await stream.close()
    return 0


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
    if state in {
        "DISCONNECTED",
        "IPC_HANDSHAKE_FAILED",
        "TERMINAL_CONNECT_FAILED",
        "TERMINAL_BOOTSTRAP_FAILED",
        "SPOOL_FULL",
        "HISTORY_UNAVAILABLE",
        "ERROR",
    }:
        return 1
    while desired() == identity:
        time.sleep(1)
    return 0


def main():
    if len(sys.argv) != 3:
        return 1
    identity = (sys.argv[1], int(sys.argv[2]))
    if desired() != identity:
        return 1
    try:
        packet = sys.stdin.buffer.readline(8194)
        if not packet.endswith(b"\n") or len(packet) > 8193:
            return 1
        assignment = json.loads(packet)
        if (assignment["connection_id"], assignment["epoch"]) != identity or time.time() >= assignment["expires_at"]:
            return 1
        return asyncio.run(supervise(assignment, identity))
    except VerificationDenied:
        return report_diagnostic(identity, "INVESTOR_ACCESS_UNVERIFIED")
    except ValueError as exc:
        state = str(exc)
        return report_diagnostic(
            identity,
            state
            if state
            in {
                "AUTH_FAILED",
                "IDENTITY_MISMATCH",
                "DISCONNECTED",
                "INVESTOR_ACCESS_UNVERIFIED",
                "MASTER",
                "IPC_HANDSHAKE_FAILED",
                "TERMINAL_CONNECT_FAILED",
                "BROKER_DISCOVERY_FAILED",
                "TERMINAL_BOOTSTRAP_FAILED",
            }
            else "ERROR",
        )


if __name__ == "__main__":
    try:
        status = main()
    except Exception:
        emit("runtime", "failed")
        status = 1
    raise SystemExit(status)
