"""Allowlisted diagnostics on stderr, separate from Windows JSON IPC on stdout."""

import json
import sys
import time
from contextlib import suppress

EVENTS = {
    "prefix_setup": {"ok", "failed", "timeout"},
    "catalog_validation": {"ok", "rejected"},
    "catalog_install": {"ok", "rejected"},
    "terminal_launch": {"ok", "failed"},
    "input_idle": {"idle", "timeout", "failed", "unexpected"},
    "terminal_readiness": {"ready", "window_timeout", "process_exited", "window_error",
                           "window_unresponsive", "window_ambiguous", "dialog_blocked", "wizard_timeout",
                           "wizard_cancel_failed", "process_count", "process_check_failed"},
    "account_wizard": {"cancel_posted", "dismissed"},
    "mt5_initialize": {"ok", "failed"},
    "identity_check": {"ok", "rejected"},
    "investor_marker": {"found", "missing"},
    "verifier": {"begin_allowed", "begin_denied", "access_allowed", "access_denied"},
    "windows_python": {"spawned", "spawn_failed", "entered", "exited", "close_timeout"},
    "display": {"ready"},
    "sdk_load": {"ok", "failed"},
    "terminal_cleanup": {"exited", "timeout", "failed"},
    "wine_shutdown": {"ok", "failed", "timeout"},
    "wine_wait": {"ok", "failed", "timeout"},
    "session_group": {"cleaned", "failed"},
    "session_retry": {"scheduled", "exhausted"},
    "ipc": {"eof", "timeout", "invalid", "stdin_closed"},
    "stderr": {"discarded"},
    "runtime": {"failed", "locked", "probe_ready"},
}
NUMBERS = {"elapsed_ms", "win32_error", "returncode", "wait_result", "sdk_code", "errno", "count", "attempt"}


def emit(stage, result, *, started=None, **fields):
    if started is not None:
        fields["elapsed_ms"] = int((time.monotonic() - started) * 1000)
    line = validated({"stage": stage, "result": result, **fields})
    if line is not None:
        print(line.decode("ascii"), file=sys.stderr, flush=True)


def validated(event):
    if type(event) is not dict:
        return None
    stage, result = event.get("stage"), event.get("result")
    if type(stage) is not str or type(result) is not str or result not in EVENTS.get(stage, ()):
        return None
    for key, value in event.items():
        if key in {"stage", "result"}:
            continue
        if key not in NUMBERS or type(value) is not int or not -2**31 <= value < 2**32:
            return None
    return json.dumps(event, separators=(",", ":")).encode("ascii")


async def forward_stderr(stream, *, started=None):
    """Discard untrusted Wine and SDK output, including oversized or incomplete lines."""
    pending = b""
    oversize = False
    discarded = 0
    while chunk := await stream.read(4096):
        lines = chunk.split(b"\n")
        for index, part in enumerate(lines):
            if not oversize and len(pending) + len(part) <= 512:
                pending += part
            else:
                pending = b""
                oversize = True
            if index == len(lines) - 1:
                break
            line = None
            if not oversize:
                with suppress(ValueError, RecursionError):
                    event = json.loads(pending)
                    if started is not None and isinstance(event, dict) and "elapsed_ms" not in event:
                        event["elapsed_ms"] = int((time.monotonic() - started) * 1000)
                    line = validated(event)
            if line:
                print(line.decode("ascii"), file=sys.stderr, flush=True)
            elif pending or oversize:
                discarded += 1
            pending = b""
            oversize = False
    discarded += bool(pending or oversize)
    if discarded:
        emit("stderr", "discarded", count=discarded)
