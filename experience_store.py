"""Local, opt-in persistence for normalized experience drafts, separate from Codex."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import time
from contextlib import closing, contextmanager

from workflow_extract import MAX_STEPS

MAX_DRAFT_BYTES = 16 * 1024 * 1024
_APP_ID = 0x43414D45  # CAME. Never initialize a DB with an unrelated schema.
_SCHEMA = """CREATE TABLE experiences(
    id TEXT PRIMARY KEY, revision INTEGER, created INTEGER, updated INTEGER, favorite INTEGER,
    title TEXT, slug TEXT, description TEXT, tags TEXT, mode TEXT, steps INTEGER, draft TEXT
)"""
_MISSING = '没有找到该经验，可能已被删除。请刷新经验库。'


def default_path() -> Path:
    """Resolve the per-user file without creating directories on startup."""
    if sys.platform == 'win32':
        base = Path(os.getenv('LOCALAPPDATA') or '')
        if not base.is_absolute():
            base = Path.home() / 'AppData' / 'Local'
    elif sys.platform == 'darwin':
        base = Path.home() / 'Library' / 'Application Support'
    else:
        base = Path(os.getenv('XDG_DATA_HOME') or '')
        if not base.is_absolute():
            base = Path.home() / '.local' / 'share'
    return base / 'CodexAgentMonitor' / 'experiences.sqlite3'


def _check_location(path):
    """Don't follow redirects into a source database, including journal sidecars."""
    if path.drive.startswith('\\\\'):
        raise ValueError('经验库需要本机数据目录。')
    target = path.resolve()
    excluded = [Path(__file__).resolve().parent]
    if getattr(sys, 'frozen', False):
        excluded.append(Path(sys.executable).resolve().parent)
    for name in ('CODEX_HOME', 'CODEX_SQLITE_HOME'):
        if os.getenv(name):
            excluded.append(Path(os.environ[name]).expanduser().resolve())
    if (target.drive.startswith('\\\\') or '.codex' in map(str.lower, target.parts) or
            any(target.is_relative_to(root) for root in excluded)):
        raise ValueError('经验库必须独立于程序目录和 Codex 数据目录。')
    present = False
    for suffix in ('', '-journal', '-wal', '-shm'):
        try:
            info = path.with_name(path.name + suffix).lstat()
        except FileNotFoundError:
            continue
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError('经验库路径需要指向本机普通文件。')
        if not suffix:
            present = True
    return present


def _prepare(draft):
    """Validate the card fields before opening any file. Normalization happens upstream."""
    if (not isinstance(draft, dict) or
            any(not isinstance(draft.get(k), str) or len(draft[k]) > limit for k, limit in
                [('title', 80), ('slug', 63), ('description', 320), ('mode', 40)]) or
            not isinstance(draft.get('tags'), list) or len(draft['tags']) > 10 or
            any(not isinstance(tag, str) or len(tag) > 40 for tag in draft['tags']) or
            not isinstance(draft.get('steps'), list) or len(draft['steps']) > MAX_STEPS or
            any(not isinstance(s, dict) or type(s.get('selected')) is not bool for s in draft['steps'])):
        raise ValueError('经验草稿格式有误，请检查标题、名称、描述、标签和步骤。')
    try:
        body = json.dumps(draft, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
        if len(body.encode('utf-8')) > MAX_DRAFT_BYTES:
            raise ValueError
    except (TypeError, ValueError, RecursionError, OverflowError):
        raise ValueError('经验草稿包含无效内容或超过 16 MiB，请检查后重试。') from None
    return (draft['title'], draft['slug'], draft['description'], json.dumps(draft['tags']),
            draft['mode'], sum(s['selected'] for s in draft['steps']), body)


def _check_id(id):
    if not isinstance(id, str) or not re.fullmatch('[0-9a-f]{32}', id):
        raise ValueError('经验编号无效。')


def _item(row):
    if row is None:
        raise ValueError(_MISSING)
    data = dict(row)
    data['favorite'] = bool(data['favorite'])
    try:
        data['tags'] = json.loads(data['tags'])
        if 'draft' in data:
            data['draft'] = json.loads(data['draft'])
    except (TypeError, ValueError, RecursionError):
        raise ValueError('本机经验库中的记录损坏，无法读取。') from None
    return data


def _detail(db, id):
    if db is None:
        raise ValueError(_MISSING)
    return _item(db.execute('SELECT * FROM experiences WHERE id=?', (id,)).fetchone())


class Store:
    """Each operation owns its connection. SQLite coordinates writers across processes."""

    def __init__(self, path: Path):
        self.path = Path(path).absolute()

    @contextmanager
    def _open(self, mode):
        try:
            present = _check_location(self.path)
            if not present:
                if mode != 'rwc':
                    yield None
                    return
                self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            uri = self.path.as_uri() + '?mode=' + mode
            with closing(sqlite3.connect(uri, uri=True, timeout=3)) as db, db:
                db.row_factory = sqlite3.Row
                db.execute('PRAGMA trusted_schema=OFF')
                db.execute('PRAGMA temp_store=MEMORY')
                if mode != 'ro':
                    db.execute('PRAGMA secure_delete=ON')
                db.execute('BEGIN' if mode == 'ro' else 'BEGIN IMMEDIATE')
                marker = db.execute('PRAGMA application_id').fetchone()[0]
                if marker != _APP_ID:
                    if marker or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                        raise ValueError('该文件属于其他数据库，无法用作本机经验库。')
                    if mode != 'rwc':
                        yield None
                        return
                    db.execute(_SCHEMA)
                    db.execute(f'PRAGMA application_id={_APP_ID}')
                yield db
        except (OSError, sqlite3.Error, RuntimeError, UnicodeError, OverflowError):
            raise ValueError('无法访问本机经验库，请检查文件权限、磁盘空间或稍后重试。') from None

    def list(self) -> list[dict]:
        with self._open('ro') as db:
            if db is None:
                return []
            rows = db.execute("""SELECT id,revision,created,updated,favorite,
                    title,slug,description,tags,mode,steps FROM experiences
                    ORDER BY favorite DESC, updated DESC, rowid DESC""")
            return [_item(row) for row in rows]

    def get(self, id: str) -> dict:
        _check_id(id)
        with self._open('ro') as db:
            return _detail(db, id)

    def _change(self, id, revision, fields, values):
        _check_id(id)
        if type(revision) is not int or not 0 < revision < 2**53:
            raise ValueError('经验版本无效，请刷新经验库。')
        with self._open('rw') as db:
            if db is None:
                raise ValueError(_MISSING)
            if fields:
                sql = f'UPDATE experiences SET {fields},revision=revision+1,updated=max(?,updated+1)'
                values += (time.time_ns() // 1_000_000,)
            else:
                sql = 'DELETE FROM experiences'
            changed = db.execute(sql + ' WHERE id=? AND revision=?', (*values, id, revision))
            if changed.rowcount != 1:
                raise ValueError('经验已被修改或删除，请刷新经验库后重试。')
            if fields:
                return _detail(db, id)

    def save(self, draft: dict, id: str = '', revision: int = 0) -> dict:
        values = _prepare(draft)
        if id != '':
            return self._change(id, revision,
                                'title=?,slug=?,description=?,tags=?,mode=?,steps=?,draft=?', values)
        if type(revision) is not int or revision != 0:
            raise ValueError('新建经验不能指定已有版本。')
        with self._open('rwc') as db:
            id = secrets.token_hex(16)
            now = time.time_ns() // 1_000_000
            db.execute('INSERT INTO experiences VALUES(?,1,?,?,0,?,?,?,?,?,?,?)', (id, now, now, *values))
            return _detail(db, id)

    def favorite(self, id: str, revision: int, value: bool) -> dict:
        if type(value) is not bool:
            raise ValueError('星标状态无效。')
        return self._change(id, revision, 'favorite=?', (value,))

    def delete(self, id: str, revision: int) -> None:
        self._change(id, revision, '', ())
