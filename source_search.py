"""Find candidate Codex folders without opening their databases or reading any logs."""
from __future__ import annotations

import os
from pathlib import Path
import re
import stat

import folder_picker

_DATABASE=re.compile(r'(state|thread_history)(?:_\d+)?\.sqlite',re.ASCII|re.I)


def _root(hit):
    if hit.name.lower()=='.codex':
        return hit
    if _DATABASE.fullmatch(hit.name):
        return hit.parent
    if hit.name.lower().startswith('rollout-') and hit.suffix.lower()=='.jsonl':
        for directory in hit.parents:
            if directory.name.lower()=='sessions':
                return directory.parent
    return None


def _eligible(directory):
    if not directory.is_absolute() or '..' in directory.parts or folder_picker.is_wsl(directory):
        return False
    if os.name=='nt':
        if not re.fullmatch('[a-zA-Z]:',directory.drive) or len(directory.parts)<2:
            return False
        if any(part.endswith(('.', ' ')) or ':' in part for part in directory.parts[1:]):
            return False
    # Do not offer other system users' profile directories from a machine-wide index.
    user=Path.home()
    if directory.is_relative_to(user.parent) and not directory.is_relative_to(user):
        return False
    if os.name=='nt' and directory.parts[1].casefold() in ('users','documents and settings') and not directory.is_relative_to(user):
        return False
    return not any(part.casefold() in ('$recycle.bin','windows.old') for part in directory.parts)


def _markers(directory):
    found=set()
    with os.scandir(directory) as entries:
        for entry in entries:
            match=_DATABASE.fullmatch(entry.name)
            if not match and entry.name.casefold()!='sessions':
                continue
            meta=entry.stat(follow_symlinks=False)
            if getattr(meta,'st_file_attributes',0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                continue
            if match and stat.S_ISREG(meta.st_mode):
                found.add(match[1].lower())
            elif not match and stat.S_ISDIR(meta.st_mode):
                found.add('sessions')
    return found


def candidates(hits,defaults):
    folders=dict.fromkeys([*defaults, *(_root(Path(hit)) for hit in hits)])
    results=[]
    for path in folders:
        if not path or not _eligible(path):
            continue
        try:
            folder=folder_picker.normalize(path)
            if folder!=path:
                continue
            markers=_markers(folder)
        except (folder_picker.PickerError,OSError,ValueError):
            continue
        pair={'state','thread_history'} <= markers
        if not pair and 'sessions' not in markers:
            continue
        summary=' · '.join(label for ok,label in ((pair,'SQLite'),('sessions' in markers,'sessions')) if ok)
        results.append((folder,summary))
        if len(results)>=20:
            break
    return results


def search(home):
    import everything_ipc
    hits=[]
    try:
        hits=everything_ipc.find()
        message='已查询本机索引和默认位置。请选择要读取的目录。'
    except everything_ipc.EverythingError as exc:
        message=str(exc)+' 仅检查了启动目录和当前用户的默认位置。'
    matches=candidates(hits,[home,Path.home()/'.codex'])
    if not matches:
        message=message.replace('请选择要读取的目录。','')+' 未找到候选目录。可手动选择文件夹或 WSL。'
    return matches,message
