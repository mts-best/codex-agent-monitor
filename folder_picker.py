"""Explicit, local-only data directory selection. No database or session reads."""
from __future__ import annotations

import ctypes as c
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
from uuid import UUID


class PickerError(Exception):
    """A path-free message suitable for display in the browser or launcher."""


_WSL_SHARE = re.compile(r'\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\|$)', re.I | re.ASCII)
_TIMEOUT = 12
_LOCAL_ONLY = '请选择本机文件夹或本机已注册的 WSL 发行版。暂不支持网络共享和映射网络驱动器。'


def _valid_name(name):
    return (isinstance(name, str) and re.fullmatch(r'\w[\w. -]{0,254}', name)
            and not name.endswith(('.', ' ')))


def _wsl_name(path):
    match = _WSL_SHARE.match(os.fspath(path).replace('/', '\\'))
    return match[1] if match and _valid_name(match[1]) else None


def is_wsl(path) -> bool:
    """Recognize the two WSL UNC forms, without probing or starting WSL."""
    return _wsl_name(path) is not None


def _distributions():
    """Look up registered names only, without starting any distributions."""
    if os.name != 'nt':
        raise PickerError('请在 Windows 上选择 WSL 发行版。')
    import winreg

    names = set()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r'Software\Microsoft\Windows\CurrentVersion\Lxss') as root:
            for i in range(winreg.QueryInfoKey(root)[0]):
                try:
                    with winreg.OpenKey(root, winreg.EnumKey(root, i)) as key:
                        name, _ = winreg.QueryValueEx(key, 'DistributionName')
                except FileNotFoundError:
                    continue
                if _valid_name(name):
                    names.add(name)
    except FileNotFoundError:
        pass
    except OSError:
        raise PickerError('无法获取本机 WSL 发行版列表，请检查当前账号权限。') from None
    if not names:
        raise PickerError('当前 Windows 账号下未找到已安装的 WSL 发行版。也可以直接选择本机文件夹。')
    return sorted(names, key=str.casefold)


def _check_wsl_directory(directory):
    # Starting a stopped distribution through the UNC provider can block stat().
    done = threading.Event()
    found = False

    def probe():
        nonlocal found
        try:
            found = directory.is_dir()
        except OSError:
            pass
        finally:
            done.set()

    threading.Thread(target=probe, daemon=True).start()
    if not done.wait(_TIMEOUT):
        raise PickerError('访问 WSL 目录超时，请先启动该发行版后重试。')
    if not found:
        raise PickerError('未找到可访问的 WSL 数据目录。请确认默认用户的 .codex 位置，或手动选择文件夹。')


def _check_local_directory(directory):
    if os.name != 'nt':
        return directory.is_dir()
    if (not re.fullmatch(r'[A-Za-z]:', directory.drive)
            or c.windll.kernel32.GetDriveTypeW(directory.anchor) not in (2, 3, 5, 6)):
        raise PickerError(_LOCAL_ONLY)
    # Inspect each component before following it. A junction or symlink on C:
    # could otherwise point at a remote share even during an existence check.
    for part in (*reversed(directory.parents), directory):
        info = part.lstat()
        if info.st_reparse_tag & 0x20000000:  # IsReparseTagNameSurrogate
            raise PickerError('请选择链接或联接点指向的本机实际文件夹。')
    return stat.S_ISDIR(info.st_mode)


def normalize(path) -> Path:
    """Validate a picked/dropped path before accessing it. Accept sessions too."""
    try:
        raw = os.fspath(path)
        if not isinstance(raw, str) or not raw.strip() or '\0' in raw:
            raise ValueError
        if raw.replace('/', '\\').startswith('\\\\'):
            name = _wsl_name(raw)
            if not name:
                raise PickerError(_LOCAL_ONLY)
            if name.casefold() not in {x.casefold() for x in _distributions()}:
                raise PickerError('该 WSL 发行版未在当前 Windows 账号下注册。')
            directory = Path(raw)
            if any(p.endswith(('.', ' ')) or ':' in p for p in directory.parts[1:]):
                raise PickerError('WSL 目录格式无效，请重新选择。')
            _check_wsl_directory(directory)
        else:
            directory = Path(os.path.abspath(raw))
            if not _check_local_directory(directory):
                raise PickerError('所选路径不是文件夹，请选择 .codex、sessions 或自定义数据目录。')
        return directory.parent if directory.name.casefold() == 'sessions' else directory
    except (FileNotFoundError, NotADirectoryError):
        raise PickerError('未找到所选文件夹，请确认目录仍然存在。') from None
    except PermissionError:
        raise PickerError('当前账号无权访问所选文件夹，请检查目录权限。') from None
    except (TypeError, ValueError, OSError):
        raise PickerError('无法访问所选文件夹，请检查路径和目录权限。') from None


def _wsl_home(name):
    # Use the system binary, a fixed Linux executable and no command shell.
    system = c.create_unicode_buffer(32768)
    if not 0 < c.windll.kernel32.GetSystemDirectoryW(system, len(system)) < len(system):
        raise PickerError('未找到 Windows 系统目录，无法启动 WSL。')
    try:
        result = subprocess.run(
            [str(Path(system.value) / 'wsl.exe'), '--distribution', name,
             '--cd', '~', '--exec', '/bin/pwd', '-P'],
            timeout=_TIMEOUT, check=True, creationflags=subprocess.CREATE_NO_WINDOW,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        home = result.stdout.decode('utf-8').rstrip('\r\n')
    except subprocess.TimeoutExpired:
        raise PickerError('启动 WSL 超时，请先启动该发行版后重试。') from None
    except (subprocess.CalledProcessError, OSError, UnicodeError):
        raise PickerError('无法获取 WSL 默认用户目录。请确认发行版能正常启动，或手动选择文件夹。') from None
    if (not home.startswith('/') or re.search(r'[\\:*?"<>|\x00-\x1f]', home)
            or any(not p or p.endswith(('.', ' ')) for p in home[1:].split('/'))):
        raise PickerError('无法识别 WSL 默认用户目录，请手动选择文件夹。')
    return Path(r'\\wsl.localhost' + '\\' + name, home[1:], '.codex')


def _pick_folder():
    """IFileOpenDialog in a COM apartment owned by the current request thread."""
    ole = c.OleDLL('ole32')
    ptr, uint = c.c_void_p, c.c_uint
    dialog, item, result = ptr(), ptr(), c.c_wchar_p()
    release = c.WINFUNCTYPE(c.c_ulong)(2, 'Release')
    ole.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
    try:
        ole.CoCreateInstance(UUID('dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7').bytes_le,
                             None, 1, UUID('d57c7288-d4ad-4768-be02-9d969532d960').bytes_le,
                             c.byref(dialog))
        # Slots from IFileDialog and IShellItem in shobjidl_core.h.
        options = uint()
        c.WINFUNCTYPE(c.HRESULT, c.POINTER(uint))(10, 'GetOptions')(dialog, c.byref(options))
        # PICKFOLDERS | FORCEFILESYSTEM | NOCHANGEDIR | DONTADDTORECENT | FORCESHOWHIDDEN
        flags = options.value | 0x20 | 0x40 | 0x8 | 0x02000000 | 0x10000000
        c.WINFUNCTYPE(c.HRESULT, uint)(9, 'SetOptions')(dialog, flags)
        c.WINFUNCTYPE(c.HRESULT, c.c_wchar_p)(17, 'SetTitle')(
            dialog, '选择 .codex、sessions 或自定义 Codex 数据文件夹')
        try:
            c.WINFUNCTYPE(c.HRESULT, ptr)(3, 'Show')(dialog, None)
        except OSError as exc:
            if exc.winerror == -2147023673:  # HRESULT_FROM_WIN32(ERROR_CANCELLED)
                return None
            raise
        c.WINFUNCTYPE(c.HRESULT, c.POINTER(ptr))(20, 'GetResult')(dialog, c.byref(item))
        c.WINFUNCTYPE(c.HRESULT, uint, c.POINTER(c.c_wchar_p))(5, 'GetDisplayName')(
            item, 0x80058000, c.byref(result))  # SIGDN_FILESYSPATH
        return result.value
    finally:
        if result:
            c.windll.ole32.CoTaskMemFree(result)
        if item:
            release(item)
        if dialog:
            release(dialog)
        c.windll.ole32.CoUninitialize()


def _pick_distribution(names):
    """Show registered distributions as native task dialog command links."""
    uint, ptr, string = c.c_uint, c.c_void_p, c.c_wchar_p

    class Button(c.Structure):
        _pack_ = 1
        _fields_ = [('id', c.c_int), ('text', string)]

    class Config(c.Structure):  # TASKDIALOGCONFIG from commctrl.h
        _pack_ = 1
        _fields_ = [('size', uint), ('parent', ptr), ('instance', ptr),
                    ('flags', uint), ('common', uint), ('title', string), ('icon', ptr),
                    ('heading', string), ('content', string), ('count', uint),
                    ('buttons', c.POINTER(Button)), ('default', c.c_int),
                    ('radio_count', uint), ('radio_buttons', ptr), ('radio_default', c.c_int),
                    ('verification', ptr), ('detail', ptr), ('expand', ptr), ('collapse', ptr),
                    ('footer_icon', ptr), ('footer', ptr), ('callback', ptr),
                    ('callback_data', ptr), ('width', uint)]

    buttons = (Button * len(names))(*(Button(100 + i, name) for i, name in enumerate(names)))
    # TDF_ALLOW_DIALOG_CANCELLATION | TDF_USE_COMMAND_LINKS, TDCBF_CANCEL_BUTTON
    config = Config(size=c.sizeof(Config), flags=0x18, common=8, title='协作现场 · Codex',
                    heading='选择本机 WSL 发行版',
                    content='选择后将启动该发行版，检查默认用户的 ~/.codex 目录。',
                    count=len(names), buttons=buttons)
    selected = c.c_int()
    c.OleDLL('comctl32').TaskDialogIndirect(c.byref(config), c.byref(selected), None, None)
    return names[selected.value - 100] if 100 <= selected.value < 100 + len(names) else None


def choose(mode='folder') -> Path | None:
    """Show an explicit native picker. Cancellation leaves the current source intact."""
    if os.name != 'nt':
        raise PickerError('图形化选择仅支持 Windows。可使用 --home 指定本机数据目录。')
    try:
        if mode == 'folder':
            folder = _pick_folder()
        elif mode == 'wsl':
            name = _pick_distribution(_distributions())
            folder = _wsl_home(name) if name else None
        else:
            raise PickerError('不支持的目录选择方式。')
        return normalize(folder) if folder else None
    except (OSError, AttributeError):
        raise PickerError('无法打开 Windows 选择窗口，请将数据文件夹拖到看板程序上。') from None
