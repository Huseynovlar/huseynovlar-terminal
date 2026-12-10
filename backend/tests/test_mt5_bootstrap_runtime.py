import asyncio
import io
import json
import signal
import subprocess
import time
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from worker.mt5_monitor import first_run, runtime_diagnostics, supervisor


def wait_for_terminal(desktop, process=None, timeout=4):
    clock = Mock()
    clock.now = time.monotonic()
    clock.side_effect = lambda: clock.now

    def sleep(delay):
        clock.now += delay

    if process is None:
        process = SimpleNamespace(pid=42, poll=lambda: None)
    first_run.wait_for_terminal(process, timeout, desktop=desktop, clock=clock, sleep=sleep)


def records(capsys):
    return [json.loads(line) for line in capsys.readouterr().err.splitlines()]


@pytest.mark.parametrize(
    ("idle", "outcome", "error"),
    [(0, "idle", 0), (258, "timeout", 0), (0xFFFFFFFF, "failed", 1471), (19, "unexpected", 0)],
)
def test_idle_is_diagnostic_only(idle, outcome, error, capsys):
    desktop = Mock()
    desktop.input_idle.return_value = (idle, error)
    desktop.windows.return_value = ([10], [], False)
    desktop.responsive.return_value = (True, 0)
    wait_for_terminal(desktop)
    hint, ready = records(capsys)
    assert (hint["result"], hint["wait_result"]) == (outcome, idle)
    assert hint.get("win32_error", 0) == error
    assert (ready["stage"], ready["result"]) == ("terminal_readiness", "ready")
    desktop.input_idle.assert_called_once()


def test_idle_success_after_terminal_exit_records_return_code(capsys):
    desktop = Mock()
    desktop.input_idle.return_value = (0, 0)
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        wait_for_terminal(desktop, SimpleNamespace(pid=42, poll=lambda: 107))
    desktop.windows.assert_not_called()
    event = records(capsys)[-1]
    assert (event["stage"], event["result"], event["returncode"]) == ("terminal_readiness", "process_exited", 107)
    assert event["elapsed_ms"] >= 0


@pytest.mark.parametrize(
    ("windows", "responsive", "reason"),
    [
        (([], [], False), (True, 0), "window_timeout"),
        (([10], [], False), (False, 1460), "window_unresponsive"),
        (([10], [], True), (True, 0), "dialog_blocked"),
        (([10, 11], [], False), (True, 0), "window_ambiguous"),
    ],
)
def test_unknown_missing_or_unresponsive_window_is_not_ready(windows, responsive, reason, capsys):
    desktop = Mock()
    desktop.input_idle.return_value = (0, 0)
    desktop.windows.return_value = windows
    desktop.responsive.return_value = responsive
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        wait_for_terminal(desktop)
    event = records(capsys)[-1]
    assert event["result"] == reason and event.get("win32_error", 0) == responsive[1]
    desktop.cancel_wizard.assert_not_called()


@pytest.mark.parametrize("blocked", [False, True])
def test_wizard_requires_observed_disappearance(blocked, capsys):
    desktop = Mock()
    desktop.input_idle.return_value = (0, 0)
    desktop.responsive.return_value = (True, 0)
    window_with_wizard = ([10], [20], False)
    if blocked:
        desktop.windows.return_value = window_with_wizard
        with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
            wait_for_terminal(desktop)
    else:
        desktop.windows.side_effect = [window_with_wizard] * 2 + [([10], [], False)] * 40
        wait_for_terminal(desktop)
    desktop.cancel_wizard.assert_called_once_with(20)
    outcomes = [entry["result"] for entry in records(capsys)]
    assert outcomes == ["idle", "cancel_posted", "wizard_timeout" if blocked else "dismissed"] + (
        [] if blocked else ["ready"]
    )


@pytest.mark.parametrize(
    ("operation", "result"), [("windows", "window_error"), ("cancel_wizard", "wizard_cancel_failed")]
)
def test_win32_error_does_not_include_exception_text(operation, result, capsys):
    desktop = Mock()
    desktop.input_idle.return_value = (0, 0)
    desktop.windows.return_value = ([10], [20], False)
    error = OSError("credential")
    error.winerror = 1400
    getattr(desktop, operation).side_effect = error
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        wait_for_terminal(desktop)
    event = records(capsys)[-1]
    assert (event["result"], event["win32_error"]) == (result, 1400)


@pytest.mark.parametrize("pids", [set(), {99}, {42, 99}])
def test_terminal_process_must_be_unique_and_owned(pids, monkeypatch, capsys):
    monkeypatch.setattr(first_run, "terminal_process_ids", lambda: pids)
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        first_run.check_single_terminal(SimpleNamespace(pid=42, poll=lambda: None), time.monotonic())
    assert records(capsys)[-1]["count"] == len(pids)


def test_windows_terminal_is_terminated_and_reaped(capsys):
    process = Mock()
    process.poll.return_value = None
    process.wait.return_value = 1
    first_run.close_terminal(process)
    process.terminate.assert_called_once()
    process.wait.assert_called_once_with(timeout=3)
    assert records(capsys)[-1]["returncode"] == 1


async def test_unstructured_stderr_cannot_leak_secrets_or_block_valid_records(capsys):
    stream = asyncio.StreamReader()
    stream.feed_data(
        b"password=secret\n"
        + b"x" * 20000
        + b'{"stage":"input_idle","result":"idle"}\n'
        + b'{"stage":"input_idle","result":"failed","win32_error":1471}\r\n'
        + b'{"stage":"input_idle","result":"idle","password":"secret"}\n'
        + b'{"stage":[],"result":"idle"}\n'
        + b"partial secret"
    )
    stream.feed_eof()
    await runtime_diagnostics.forward_stderr(stream)
    assert records(capsys) == [
        {"stage": "input_idle", "result": "failed", "win32_error": 1471},
        {"stage": "stderr", "result": "discarded", "count": 5},
    ]


def test_reaps_group_even_after_session_leader_exits(monkeypatch, capsys):
    process = SimpleNamespace(pid=42, poll=Mock(return_value=2))
    signal_group = Mock()
    signal_group.side_effect = [None, None]
    monkeypatch.setattr(supervisor.os, "killpg", signal_group)
    stop = Mock()
    monkeypatch.setattr(supervisor, "stop_terminal", stop)
    wait = Mock(side_effect=[False, True])
    monkeypatch.setattr(supervisor, "wait_group", wait)
    supervisor.terminate(process)
    assert [call.args for call in signal_group.call_args_list] == [(42, signal.SIGTERM), (42, signal.SIGKILL)]
    stop.assert_called_once()
    assert records(capsys)[-1]["result"] == "cleaned"


def test_wineserver_timeout_is_reported_and_prevents_restart(monkeypatch, capsys):
    run = Mock(side_effect=[SimpleNamespace(returncode=1), subprocess.TimeoutExpired("private command", 15)])
    monkeypatch.setattr(supervisor.subprocess, "run", run)
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        supervisor.stop_terminal()
    assert [(entry["stage"], entry["result"]) for entry in records(capsys)] == [
        ("wine_shutdown", "ok"), ("wine_wait", "timeout"),
    ]


def test_retry_uses_new_permit_with_bounded_epoch_budget(tmp_path, monkeypatch, capsys):
    cid = str(uuid4())
    epoch1 = (cid, 1)
    epoch2 = (cid, 2)
    lease = [
        (epoch1, "private1"), (epoch1, "private1"), (None, None),
        (epoch1, "private2"), (epoch1, "private3"), (epoch1, "private4"),
        (epoch1, "private5"), (epoch1, "private6"), (epoch2, "private7"),
    ]
    attempts = []
    cleanup = []
    shutdown = None

    def set_signal(sig, handler):
        nonlocal shutdown
        if sig is signal.SIGTERM:
            shutdown = handler

    def launch(argv, **kwargs):
        class Packet(io.BytesIO):
            def close(self):
                attempts.append((argv[-1], json.loads(self.getvalue())["credential_permit"]))
                super().close()

        return SimpleNamespace(stdin=Packet(), poll=lambda: 2, returncode=2)

    def read_assignment(_):
        target, permit = lease.pop(0)
        return target, {"credential_permit": permit}

    now = 0

    def sleep(seconds):
        nonlocal now
        now += seconds
        if not lease:
            shutdown()

    monkeypatch.setattr(supervisor, "CHECKPOINTS", tmp_path)
    monkeypatch.setattr(supervisor, "read_assignment", read_assignment)
    monkeypatch.setattr(supervisor.signal, "signal", set_signal)
    monkeypatch.setattr(supervisor.time, "monotonic", lambda: now)
    monkeypatch.setattr(supervisor.time, "sleep", sleep)
    monkeypatch.setattr(supervisor.random, "uniform", lambda low, high: 0)
    monkeypatch.setattr(supervisor.subprocess, "Popen", launch)
    monkeypatch.setattr(supervisor, "terminate", cleanup.append)
    supervisor.supervise()
    assert attempts == [("1", f"private{i}") for i in range(1, 6)] + [("2", "private7")]
    assert len(cleanup) == len(attempts)
    events = records(capsys)
    assert events[-1]["result"] == "exhausted" and events[-1]["attempt"] == 5


def test_failed_start_releases_windows_terminal_without_authentication(monkeypatch, capsys):
    import sys

    from worker.mt5_monitor import collector

    packet = b'{"login":42,"server":"fixture","company":"fixture","investor_password":"example","challenge":null}\n'
    mt5 = Mock()
    terminal = Mock()
    close = Mock()
    monkeypatch.setitem(sys.modules, "MetaTrader5", mt5)
    monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(packet)))
    monkeypatch.setattr(collector, "launch_terminal", Mock(return_value=terminal))
    monkeypatch.setattr(collector, "close_terminal", close)
    monkeypatch.setattr(
        collector, "wait_for_terminal", Mock(side_effect=ValueError("TERMINAL_BOOTSTRAP_FAILED")),
    )
    assert collector.main() == 2
    mt5.initialize.assert_not_called()
    mt5.account_info.assert_not_called()
    mt5.shutdown.assert_called_once()
    close.assert_called_once_with(terminal)
    output = capsys.readouterr()
    assert [json.loads(line) for line in output.out.splitlines()] == [
        {"type": "progress", "state": "CONNECTING_BROKER"},
        {"type": "error", "code": "TERMINAL_BOOTSTRAP_FAILED"},
    ]
    assert "example" not in output.err


@pytest.mark.parametrize(
    ("data", "result"),
    [(b"", "eof"), (b"not json\n", "invalid"), (b"[]\n", "invalid")],
)
async def test_connection_ipc_errors_are_not_logged_raw(data, result, monkeypatch, capsys):
    import importlib
    from pathlib import Path

    monkeypatch.syspath_prepend(str(Path(__file__).parents[2] / "worker" / "mt5_monitor"))
    session = importlib.import_module("session")
    pipe = asyncio.StreamReader()
    pipe.feed_data(data)
    pipe.feed_eof()
    with pytest.raises(ValueError, match="IPC_HANDSHAKE_FAILED"):
        await session.read_frame(SimpleNamespace(stdout=pipe, returncode=42))
    entry, = records(capsys)
    assert entry["result"] == result
    assert entry.get("returncode") == (42 if not data else None)


def test_only_the_expected_pid_and_documented_window_class_are_candidates():
    desktop = object.__new__(first_run.WindowsDesktop)
    desktop.callback_type = lambda callback: callback
    windows = {
        1: (42, "Splash", "", True),
        2: (42, first_run.MT5_WINDOW_CLASS, "", True),
        3: (41, first_run.MT5_WINDOW_CLASS, "", True),
        4: (42, "#32770", "Open an Account", True),
        5: (42, "#32770", "Other dialog", False),
        6: (42, "#32770", "Other dialog", True),
    }
    user = desktop.user = Mock()
    user.EnumWindows.side_effect = lambda inspect, _: all(inspect(hwnd, 0) for hwnd in windows)
    user.GetWindowThreadProcessId.side_effect = lambda hwnd, ptr: setattr(ptr._obj, "value", windows[hwnd][0])
    user.GetClassNameW.side_effect = lambda hwnd, buf, size: setattr(buf, "value", windows[hwnd][1])
    user.GetWindowTextW.side_effect = lambda hwnd, buf, size: setattr(buf, "value", windows[hwnd][2])
    user.IsWindowVisible.side_effect = lambda hwnd: windows[hwnd][3]
    user.GetWindow.return_value = None
    assert desktop.windows(42) == ([2], [4], True)
    assert [call.args[0] for call in user.GetWindowTextW.call_args_list] == [4, 6]


def test_existing_terminal_prevents_second_launch(monkeypatch, capsys):
    launch = Mock()
    monkeypatch.setattr(first_run, "terminal_process_ids", lambda: {99})
    monkeypatch.setattr(first_run.subprocess, "Popen", launch)
    with pytest.raises(ValueError, match="TERMINAL_BOOTSTRAP_FAILED"):
        first_run.launch_terminal("terminal64.exe", "monitor.ini")
    launch.assert_not_called()
    assert records(capsys)[-1]["count"] == 1
