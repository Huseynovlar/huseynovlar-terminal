"""Handle the documented English first-run MT5 wizard on the slot's private desktop."""

import ctypes
import time
from ctypes import wintypes


def dismiss_account_wizard(process, timeout=3):
    user = ctypes.WinDLL("user32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.GetDlgItem.argtypes = [wintypes.HWND, ctypes.c_int]
    user.GetDlgItem.restype = wintypes.HWND
    user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    dismissed = False

    @callback_type
    def inspect(hwnd, _):
        nonlocal dismissed
        pid = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value != process.pid or not user.IsWindowVisible(hwnd):
            return True
        title, kind = ctypes.create_unicode_buffer(256), ctypes.create_unicode_buffer(64)
        user.GetWindowTextW(hwnd, title, len(title))
        user.GetClassNameW(hwnd, kind, len(kind))
        if title.value.casefold() == "open an account" and kind.value == "#32770":
            cancel = user.GetDlgItem(hwnd, 2)  # IDCANCEL
            if cancel and user.IsWindowVisible(cancel):
                dismissed = bool(user.PostMessageW(cancel, 0x00F5, 0, 0))  # BM_CLICK
        return not dismissed

    deadline = time.monotonic() + timeout
    while not dismissed and time.monotonic() < deadline:
        if process.poll() is not None:
            raise ValueError("TERMINAL_BOOTSTRAP_FAILED")
        user.EnumWindows(inspect, 0)
        if not dismissed:
            time.sleep(0.1)
