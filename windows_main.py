"""Console-free Windows entry point. Pack only app assets, never user files."""
import ctypes
from ctypes import wintypes
from hashlib import sha256
import os

import board

kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateEventW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR)
kernel.CreateEventW.restype = wintypes.HANDLE
kernel.SetEvent.argtypes = kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
kernel.SetEvent.restype = kernel.CloseHandle.restype = wintypes.BOOL
kernel.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
kernel.WaitForSingleObject.restype = wintypes.DWORD


def alert(message):
    ctypes.windll.user32.MessageBoxW(None, message, "协作现场 · Codex", 0x10)


class Desktop:
    def __init__(self, event):
        self.event = event

    def reopen_requested(self):
        return kernel.WaitForSingleObject(self.event, 0) == 0  # WAIT_OBJECT_0

    def open(self, url):
        try:
            os.startfile(url)
        except OSError:
            alert("无法打开默认浏览器。请检查 Windows 默认浏览器设置，然后再次双击看板。")


def main():
    # A second launch only signals the first one. No key or URL is written to disk.
    home = os.path.normcase(str(board.HOME.resolve()))
    # An older EXE may be running with an incompatible page and API.
    name = "Local\\CodexAgentMonitor-0.2.0-" + sha256(home.encode("utf-8")).hexdigest()[:24]
    ctypes.set_last_error(0)
    event = kernel.CreateEventW(None, False, False, name)
    already_running = ctypes.get_last_error() == 183  # ERROR_ALREADY_EXISTS
    if not event:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if already_running:
            if not kernel.SetEvent(event):
                raise ctypes.WinError(ctypes.get_last_error())
        else:
            board.serve(desktop=Desktop(event))
    finally:
        kernel.CloseHandle(event)


if __name__ == "__main__":
    try:
        main()
    except OSError as exc:
        alert(f"看板启动失败（Windows 错误 {exc.winerror or exc.errno}）。请检查本机端口和目录权限。")
        raise SystemExit(1)
