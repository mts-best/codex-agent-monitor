"""Fixed, read-only Everything queries. Caller validates the returned paths.

Protocol: https://www.voidtools.com/support/everything/sdk/ipc/
The native window and messages live only on the calling worker thread.
"""
from __future__ import annotations

from contextlib import contextmanager
import ctypes as c
from ctypes import wintypes as w
import os
from pathlib import Path, PureWindowsPath
import re
import secrets
import struct
import time


class EverythingError(Exception):
    """Safe to show without exposing local paths or raw Windows errors."""


_WINDOW = 'EVERYTHING_TASKBAR_NOTIFICATION'
_WM_COPYDATA = 0x004A
_QUERYW = 2
_REGEX = 8
_LIMIT = 256
_TIMEOUT = 6
_MAX_REPLY = 4 * 1024 * 1024
_DB = r'(?:state|thread_history)(?:_[0-9]+)?\.sqlite'
_ROLLOUT = r'rollout-[^\\/:]+\.jsonl'
# Everything 1.4 can switch to path matching when a filename regex contains
# path separators, even inside a negative character class. Validate on reply.
_QUERIES = (rf'^(?:\.codex|{_DB})$', r'^rollout-.+\.jsonl$')
_INVALID = 'Everything 返回的索引结果格式异常，请稍后重试或手动选择文件夹。'
_EXPIRED = '等待 Everything 响应超时，请在索引就绪后重试或手动选择文件夹。'
_FAILED = '无法查询本机 Everything，请确认程序已启动且与看板的运行权限相同。'


def _packet(hwnd, token, expression):
    # EVERYTHING_IPC_QUERYW always encodes reply_hwnd as a DWORD, even on x64.
    return (struct.pack('<5I', hwnd & 0xffffffff, token, _REGEX, 0, _LIMIT)
            + (expression + '\0').encode('utf-16-le'))


def _decode(data, rollouts):
    # EVERYTHING_IPC_LISTW followed by ITEMW records and byte-offset strings.
    if not 28 <= len(data) <= _MAX_REPLY or len(data) % 2:
        raise EverythingError(_INVALID)
    count, offset = struct.unpack_from('<II', data, 20)
    start = 28 + count * 12
    if count > _LIMIT or start > len(data) or offset:
        raise EverythingError(_INVALID)

    def text(position):
        if position < start or position % 2 or position >= len(data):
            raise EverythingError(_INVALID)
        # UTF-16LE ASCII letters already end in a zero byte. Only a pair
        # beginning on a code-unit boundary can terminate a string.
        end = data.find(b'\0\0', position, position + 65536)
        while end >= 0 and end % 2:
            end = data.find(b'\0\0', end + 1, position + 65536)
        if end < 0:
            raise EverythingError(_INVALID)
        try:
            return data[position:end].decode('utf-16-le')
        except UnicodeError:
            raise EverythingError(_INVALID) from None

    paths = []
    for i in range(count):
        flags, filename, parent = struct.unpack_from('<III', data, 28 + i * 12)
        name, directory = text(filename), text(parent)
        folder = bool(flags & 1)
        if rollouts:
            if (folder or not re.fullmatch(_ROLLOUT, name, re.I)
                    or 'sessions' not in PureWindowsPath(directory.casefold()).parts):
                continue
        elif not (name.casefold() == '.codex' if folder else re.fullmatch(_DB, name, re.I)):
            continue
        path = PureWindowsPath(directory.rstrip('\\/') + '\\' + name)
        if path.is_absolute():
            paths.append(Path(str(path)))
    return paths


class _CopyData(c.Structure):
    _fields_ = [('id', c.c_size_t), ('size', c.c_uint32), ('data', c.c_void_p)]


def _user32():
    lib = c.WinDLL('user32', use_last_error=True)
    ptr, uint, string = c.c_void_p, w.UINT, w.LPCWSTR
    params = (w.HWND, uint, w.WPARAM, w.LPARAM)
    lib.FindWindowW.argtypes = string, string
    lib.FindWindowW.restype = w.HWND
    lib.CreateWindowExW.argtypes = (uint, string, string, uint, c.c_int, c.c_int,
                                    c.c_int, c.c_int, w.HWND, ptr, ptr, ptr)
    lib.CreateWindowExW.restype = w.HWND
    lib.DestroyWindow.argtypes = (w.HWND,)
    lib.SetProc = lib.SetWindowLongPtrW if c.sizeof(ptr) == 8 else lib.SetWindowLongW
    lib.SetProc.argtypes = (w.HWND, c.c_int, ptr)
    lib.SetProc.restype = ptr
    lib.CallWindowProcW.argtypes = (ptr, *params)
    lib.CallWindowProcW.restype = c.c_ssize_t
    lib.SendMessageTimeoutW.argtypes = (*params, uint, uint, c.POINTER(c.c_size_t))
    lib.SendMessageTimeoutW.restype = c.c_ssize_t
    lib.PeekMessageW.argtypes = (c.POINTER(w.MSG), w.HWND, uint, uint, uint)
    return lib


@contextmanager
def _window(user, on_copy):
    # A private message-only window avoids registering a process-wide class.
    hwnd = user.CreateWindowExW(0, 'STATIC', None, 0, 0, 0, 0, 0, -3, None, None, None)
    if not hwnd:
        raise EverythingError(_FAILED)

    @c.WINFUNCTYPE(c.c_ssize_t, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
    def receive(window, message, sender, param):
        if message == _WM_COPYDATA and param:
            try:
                packet = c.cast(param, c.POINTER(_CopyData)).contents
                return on_copy(packet)
            except (OSError, ValueError):
                return 0
        return user.CallWindowProcW(original, window, message, sender, param)

    original = user.SetProc(hwnd, -4, receive)  # GWLP_WNDPROC
    try:
        if not original:
            raise EverythingError(_FAILED)
        yield hwnd
    finally:
        if original:
            user.SetProc(hwnd, -4, original)
        user.DestroyWindow(hwnd)


def _query(user, target, expression, deadline):
    token = secrets.randbits(31) + 1
    reply = None

    def receive(packet):
        nonlocal reply
        if packet.id != token or reply is not None:
            return 0
        # WM_COPYDATA storage becomes invalid on return to the sender.
        reply = (c.string_at(packet.data, packet.size)
                 if packet.data and 0 < packet.size <= _MAX_REPLY else b'')
        return 1

    with _window(user, receive) as hwnd:
        raw = _packet(hwnd, token, expression)
        query = c.create_string_buffer(raw)
        request = _CopyData(_QUERYW, len(raw), c.addressof(query))
        accepted = c.c_size_t()
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining <= 0:
            raise EverythingError(_EXPIRED)
        # SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT. Allow a nested synchronous reply.
        if not user.SendMessageTimeoutW(target, _WM_COPYDATA, hwnd, c.addressof(request),
                                        0x22, remaining, c.byref(accepted)):
            raise EverythingError(_EXPIRED if c.get_last_error() == 1460 else _FAILED)
        if not accepted.value:
            raise EverythingError(_FAILED)
        message = w.MSG()
        while reply is None:
            if time.monotonic() >= deadline:
                raise EverythingError(_EXPIRED)
            # PeekMessage dispatches incoming SendMessage calls for this worker.
            user.PeekMessageW(c.byref(message), hwnd, _WM_COPYDATA, _WM_COPYDATA, 0)
            if reply is None:
                time.sleep(.01)
        return reply


def find() -> list[Path]:
    """Search the local index only. Never start Everything or open an indexed file."""
    if os.name != 'nt':
        raise EverythingError('Everything 本机索引搜索仅支持 Windows。')
    try:
        user = _user32()
        target = user.FindWindowW(_WINDOW, None) or user.FindWindowW(_WINDOW + '_(1.5a)', None)
        if not target:
            raise EverythingError('未检测到运行中的 Everything，请先启动它，或手动选择文件夹。')
        deadline = time.monotonic() + _TIMEOUT
        paths = []
        for i, expression in enumerate(_QUERIES):
            reply = _query(user, target, expression, deadline)
            paths.extend(_decode(reply, rollouts=i == 1))
        return list(dict.fromkeys(paths))
    except (OSError, c.ArgumentError):
        raise EverythingError(_FAILED) from None
