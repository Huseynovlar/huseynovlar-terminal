"""Bound the first-run wizard and GUI readiness on the slot's private desktop."""

import ctypes
import subprocess
import time
from ctypes import wintypes

if __package__:
    from .runtime_diagnostics import emit
else:
    from runtime_diagnostics import emit

WAIT_TIMEOUT = 258
WAIT_FAILED = 0xFFFFFFFF
MT5_WINDOW_CLASS = "MetaQuotes::MetaTrader::5.00"


class WindowsDesktop:
    def __init__(self):
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self.callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        self.user.EnumWindows.argtypes = [self.callback_type, wintypes.LPARAM]
        self.user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        self.user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        self.user.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        self.user.IsWindowVisible.argtypes = [wintypes.HWND]
        self.user.IsWindowEnabled.argtypes = [wintypes.HWND]
        self.user.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
        self.user.GetWindow.restype = wintypes.HWND
        self.user.GetDlgItem.argtypes = [wintypes.HWND, ctypes.c_int]
        self.user.GetDlgItem.restype = wintypes.HWND
        self.user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        self.user.SendMessageTimeoutW.argtypes = [
            wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM, wintypes.UINT, wintypes.UINT,
            ctypes.POINTER(ctypes.c_size_t),
        ]
        self.user.SendMessageTimeoutW.restype = wintypes.LPARAM
        self.user.WaitForInputIdle.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        self.user.WaitForInputIdle.restype = wintypes.DWORD

    def input_idle(self, process):
        ctypes.set_last_error(0)
        result = self.user.WaitForInputIdle(int(process._handle), 250)
        return result, ctypes.get_last_error() if result == WAIT_FAILED else 0

    def windows(self, pid):
        main, wizard = [], []
        blocked = False

        @self.callback_type
        def inspect(hwnd, _):
            nonlocal blocked
            owner_pid = wintypes.DWORD()
            self.user.GetWindowThreadProcessId(hwnd, ctypes.byref(owner_pid))
            if owner_pid.value != pid or not self.user.IsWindowVisible(hwnd):
                return True
            kind = ctypes.create_unicode_buffer(64)
            self.user.GetClassNameW(hwnd, kind, len(kind))
            if kind.value == "#32770":
                title = ctypes.create_unicode_buffer(256)
                self.user.GetWindowTextW(hwnd, title, len(title))
                if title.value.casefold() == "open an account":
                    wizard.append(hwnd)
                else:
                    blocked = True
            elif (
                kind.value == MT5_WINDOW_CLASS
                and self.user.IsWindowEnabled(hwnd)
                and not self.user.GetWindow(hwnd, 4)  # GW_OWNER
            ):
                main.append(hwnd)
            return True

        if not self.user.EnumWindows(inspect, 0):
            raise ctypes.WinError(ctypes.get_last_error())
        return main, wizard, blocked

    def cancel_wizard(self, hwnd):
        cancel = self.user.GetDlgItem(hwnd, 2)  # IDCANCEL
        if not cancel or not self.user.IsWindowVisible(cancel) or not self.user.IsWindowEnabled(cancel):
            return None
        ctypes.set_last_error(0)
        if not self.user.PostMessageW(cancel, 0x00F5, 0, 0):  # BM_CLICK
            raise ctypes.WinError(ctypes.get_last_error())
        return True

    def responsive(self, hwnd):
        # WM_NULL has no side effects. Bound each check even if the GUI thread is hung.
        result = ctypes.c_size_t()
        ctypes.set_last_error(0)
        ok = self.user.SendMessageTimeoutW(hwnd, 0, 0, 0, 0x0003, 100, ctypes.byref(result))
        return bool(ok), 0 if ok else ctypes.get_last_error()


def fail(reason, started, **fields):
    emit("terminal_readiness", reason, started=started, **fields)
    raise ValueError("TERMINAL_BOOTSTRAP_FAILED")


def check_alive(process, started):
    status = process.poll()
    if status is not None:
        fail("process_exited", started, returncode=status)


def wait_for_terminal(process, timeout=13, *, desktop=None, clock=time.monotonic, sleep=time.sleep):
    started = clock()
    deadline = started + timeout
    wizard = []
    try:
        desktop = desktop if desktop is not None else WindowsDesktop()
        idle_started = clock()
        result, error = desktop.input_idle(process)
        emit("input_idle", {0: "idle", WAIT_TIMEOUT: "timeout", WAIT_FAILED: "failed"}.get(result, "unexpected"),
             started=idle_started, wait_result=result, **({"win32_error": error} if result == WAIT_FAILED else {}))
        stable_since = None
        previous = None
        posted = set()
        reason = "window_timeout"
        fields = {}
        while clock() < deadline:
            check_alive(process, started)
            main, wizard, blocked = desktop.windows(process.pid)
            if wizard:
                for hwnd in wizard:
                    if hwnd not in posted:
                        try:
                            cancelled = desktop.cancel_wizard(hwnd)
                        except OSError as exc:
                            check_alive(process, started)
                            fail("wizard_cancel_failed", started, win32_error=getattr(exc, "winerror", 0) or 0)
                        if cancelled:
                            posted.add(hwnd)
                            emit("account_wizard", "cancel_posted", started=started)
            elif posted:
                emit("account_wizard", "dismissed", started=started)
                posted.clear()

            posted.intersection_update(wizard)
            if wizard:
                reason = "wizard_timeout"
            elif blocked:
                reason = "dialog_blocked"
            elif len(main) > 1:
                reason = "window_ambiguous"
            else:
                reason = "window_timeout"
            fields = {}
            candidate = main[0] if len(main) == 1 and not wizard and not blocked else None
            responding, error = desktop.responsive(candidate) if candidate is not None else (False, 0)
            if responding:
                now = clock()
                if candidate != previous or stable_since is None:
                    stable_since = now
                elif now < deadline and now - started >= 3 and now - stable_since >= 0.5:
                    check_alive(process, started)
                    emit("terminal_readiness", "ready", started=started)
                    return
            else:
                stable_since = None
                if candidate is not None:
                    reason, fields = "window_unresponsive", {"win32_error": error}
            previous = candidate
            sleep(min(0.1, max(0, deadline - clock())))
        check_alive(process, started)
        fail(reason, started, **fields)
    except OSError as exc:
        check_alive(process, started)
        fail("window_error", started, win32_error=getattr(exc, "winerror", 0) or 0)


def launch_terminal(terminal, config):
    started = time.monotonic()
    existing = checked_terminal_ids(started)
    if existing:
        fail("process_count", started, count=len(existing))
    try:
        process = subprocess.Popen(
            [str(terminal), "/portable", "/config:" + str(config)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError as exc:
        emit("terminal_launch", "failed", started=started, win32_error=getattr(exc, "winerror", 0) or 0)
        raise ValueError("TERMINAL_BOOTSTRAP_FAILED") from exc
    emit("terminal_launch", "ok", started=started)
    return process


def close_terminal(process):
    if process is None:
        return True
    started = time.monotonic()
    try:
        if process.poll() is None:
            process.terminate()
        status = process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        emit("terminal_cleanup", "timeout", started=started)
        return False
    except OSError as exc:
        status = process.poll()
        if status is None:
            emit("terminal_cleanup", "failed", started=started, win32_error=getattr(exc, "winerror", 0) or 0)
            return False
    emit("terminal_cleanup", "exited", started=started, returncode=status)
    return True


def terminal_process_ids():
    """Enumerate Windows PIDs in Wine's private prefix via Toolhelp."""
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
            ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
            ("parent", wintypes.DWORD), ("base_priority", wintypes.LONG), ("flags", wintypes.DWORD),
            ("exe", wintypes.WCHAR * 260),
        ]

    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    for enumerate_process in (kernel.Process32FirstW, kernel.Process32NextW):
        enumerate_process.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
        enumerate_process.restype = wintypes.BOOL
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    processes = set()
    try:
        entry = ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        found = kernel.Process32FirstW(snapshot, ctypes.byref(entry))
        while found:
            if entry.exe.casefold() == "terminal64.exe":
                processes.add(entry.pid)
            found = kernel.Process32NextW(snapshot, ctypes.byref(entry))
        if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(ctypes.get_last_error())
        return processes
    finally:
        kernel.CloseHandle(snapshot)


def checked_terminal_ids(started):
    try:
        return terminal_process_ids()
    except OSError as exc:
        fail("process_check_failed", started, win32_error=getattr(exc, "winerror", 0) or 0)


def check_single_terminal(process, started):
    check_alive(process, started)
    processes = checked_terminal_ids(started)
    check_alive(process, started)
    if processes != {process.pid}:
        fail("process_count", started, count=len(processes))
