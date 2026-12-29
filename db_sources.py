"""Discover Codex SQLite snapshots and adapt known schemas in connection-local views."""
from __future__ import annotations

import re
import sqlite3
import stat
from contextlib import closing, contextmanager
from itertools import product
from pathlib import Path


class Incompatible(sqlite3.DatabaseError):
    """No safe projection of a source into the dashboard's schema."""


def _candidates(home):
    groups = {'state': [], 'thread_history': []}
    if home.drive.startswith('\\\\') or home.is_symlink():
        raise Incompatible('expected a local SQLite directory')
    for path in home.iterdir():
        match = re.fullmatch(r'(state|thread_history)(?:_([0-9]+))?\.sqlite', path.name, re.I | re.ASCII)
        if match:
            groups[match[1].lower()].append((int(match[2] or -1), path))
    return [[path for _, path in sorted(group, reverse=True)] for group in groups.values()]


def _check_file(path):
    # SQLite may open an existing journal or shared-memory file automatically.
    # Reject redirects before following them, including Windows reparse points.
    for suffix in ('', '-wal', '-shm', '-journal'):
        try:
            info = path.with_name(path.name + suffix).lstat()
        except FileNotFoundError:
            if suffix:
                continue
            raise
        if (not stat.S_ISREG(info.st_mode) or
                getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise Incompatible('expected a regular SQLite file')


class _Table:
    """All identifiers in generated SQL come from the fixed names below."""

    def __init__(self, db, name, *aliases, optional=False):
        self.db, self.name = db, name
        self.source = None
        self.columns = set()
        for candidate in (name, *aliases):
            if db.execute("""SELECT 1 FROM main.sqlite_master
                    WHERE type='table' AND name=? COLLATE NOCASE
                    AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'""", (candidate,)).fetchone():
                self.source = candidate
                self.columns = {row[1].lower() for row in db.execute(f'PRAGMA main.table_info("{candidate}")')}
                return
        if not optional:
            raise Incompatible(f'no such table: {name}')

    def col(self, *names, default=None):
        for name in names:
            if name in self.columns:
                return f'"{name}"'
        if default is None:
            raise Incompatible(f'no such column: {self.name}.{names[0]}')
        return default

    def time(self, *names, ms=False, default='NULL'):
        for name in names:
            for unit in (ms, not ms):
                field = name + ('_ms' if unit else '')
                if field in self.columns:
                    if ms == unit:
                        return f'"{field}"'
                    return f'("{field}" * 1000)' if ms else f'("{field}" / 1000.0)'
        if default is None:
            raise Incompatible(f'no such column: {self.name}.{names[0]}')
        return default

    def project(self, **fields):
        if self.source == self.name and all(v == f'"{k}"' for k, v in fields.items()):
            return False
        select = ', '.join(f'{v} AS "{k}"' for k, v in fields.items())
        self.db.execute(f'CREATE TEMP VIEW "{self.name}" AS SELECT {select} FROM main."{self.source}"')
        return True


def _state(db):
    t = _Table(db, 'threads', 'conversations')
    edges = _Table(db, 'thread_spawn_edges', 'thread_edges', 'spawn_edges', optional=True)
    thread_id = t.col('id', 'thread_id', 'conversation_id')
    created = t.time('created_at')
    path = t.col('agent_path', 'subagent_path', default='NULL')
    nickname = t.col('agent_nickname', 'nickname', 'agent_name', default='NULL')
    if edges.source:
        adapted = edges.project(
            parent_thread_id=edges.col('parent_thread_id', 'parent_id'),
            child_thread_id=edges.col('child_thread_id', 'child_id'))
    else:
        parent = t.col('parent_thread_id', 'parent_id', default='NULL')
        if parent == 'NULL':
            # Don't promote a known delegation to a user conversation when
            # there is no way to link the agent back to its owner.
            child = f"({path} NOT IN ('', '/root') OR NULLIF({nickname}, '') IS NOT NULL)"
            if db.execute(f'SELECT 1 FROM main."{t.source}" WHERE {child} LIMIT 1').fetchone():
                raise Incompatible('missing thread ownership')
        db.execute(f"""CREATE TEMP VIEW thread_spawn_edges AS
            SELECT {parent} AS parent_thread_id, {thread_id} AS child_thread_id
            FROM main."{t.source}" WHERE {parent} IS NOT NULL""")
        adapted = True
    extra = {}
    for field in ('thread_source', 'rollout_path', 'tokens_used'):
        if field in t.columns:
            extra[field] = t.col(field)
    if created != 'NULL':
        extra['created_at'] = created
    return t.project(
        id=thread_id, name=t.col('name', 'title', default='NULL'),
        cwd=t.col('cwd', 'working_directory', default='NULL'),
        updated_at=t.time('updated_at', 'last_updated_at', default=created),
        archived=t.col('archived', 'is_archived', default='0'),
        agent_path=path, agent_nickname=nickname, **extra) or adapted


def _history(log):
    log.execute("SELECT json_valid('{}'), json_extract('{}', '$.type')").fetchone()
    turns = _Table(log, 'thread_turns', 'turns', 'conversation_turns')
    items = _Table(log, 'thread_items', 'turn_items', 'items', 'conversation_items')
    start = turns.time('started_at', 'start_time', 'created_at', 'timestamp', default=None)
    offsets = {}
    offset = turns.col('rollout_byte_offset', 'byte_offset', default='NULL')
    if offset != 'NULL':
        # Without a starting offset usage.read must skip the rollout, not
        # silently scan the entire file for every turn.
        offsets['rollout_byte_offset'] = offset
        offsets['rollout_end_byte_offset'] = turns.col('rollout_end_byte_offset', 'end_byte_offset', default='NULL')
    adapted = turns.project(
        thread_id=turns.col('thread_id', 'conversation_id', 'session_id'),
        turn_id=turns.col('turn_id', 'id'),
        root_turn_id=turns.col('root_turn_id', default='NULL'),
        started_at=start, completed_at=turns.time('completed_at', 'ended_at', 'finished_at', 'end_time'),
        status=turns.col('status', 'state', default='NULL'),
        rollout_ordinal=turns.col('rollout_ordinal', 'ordinal', 'sequence', 'turn_index', default=start),
        **offsets)
    created = items.time('created_at', 'timestamp', ms=True)
    started = items.time('started_at', 'start_time', ms=True)
    completed = items.time('completed_at', 'ended_at', 'finished_at', 'end_time', ms=True)
    return items.project(
        thread_id=items.col('thread_id', 'conversation_id', 'session_id'),
        turn_id=items.col('turn_id'),
        item_type=items.col('item_type', 'type', 'kind'),
        item_json=items.col('item_json', 'payload_json', 'json', 'payload'),
        created_at_ms=created, started_at_ms=started, completed_at_ms=completed,
        rollout_ordinal=items.col('rollout_ordinal', 'ordinal', 'sequence', 'item_index',
                                  default=f'COALESCE({created},{started},{completed},0)')) or adapted


@contextmanager
def _source(path, prepare):
    _check_file(path)
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.6)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA temp_store=MEMORY')
        db.execute('BEGIN')
        adapted = prepare(db)
        db.execute('PRAGMA query_only=ON')
        yield db, adapted


def heads(db, *, ids_only=False):
    """Use the same root selection for matching versions and building the catalog."""
    cols = {r[1].lower() for r in db.execute('PRAGMA table_info(threads)')}
    where = ("t.thread_source IN ('user','agent_created_thread')" if 'thread_source' in cols
             else "(t.agent_path IS NULL OR t.agent_path IN ('','/root'))")
    fields = 't.id' if ids_only else 't.id,t.name,t.cwd,t.updated_at'
    return db.execute(f"""SELECT {fields} FROM threads t WHERE t.archived=0 AND {where}
        AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id=t.id)
        ORDER BY t.updated_at DESC LIMIT 500""")


def _matches(db, log):
    ids = [row[0] for row in heads(db, ids_only=True) if row[0]]
    if ids:
        marks = ','.join('?' for _ in ids)
        if log.execute(f"""SELECT 1 FROM thread_turns
                WHERE thread_id IN ({marks}) AND turn_id IS NOT NULL LIMIT 1""", ids).fetchone():
            return True
        if log.execute('SELECT 1 FROM thread_turns LIMIT 1').fetchone():
            raise Incompatible('no shared root thread')
    return False


@contextmanager
def _pair(state, history):
    with _source(state, _state) as (db, a), _source(history, _history) as (log, b):
        yield db, log, dict(state=state.name, history=history.name, adapted=a or b)


def open_pairs(home):
    """Yield the newest usable pairs first. Close the iterator on early return."""
    states, histories = _candidates(Path(home).absolute())
    empty = error = None
    yielded = False
    for state, history in product(states, histories):
        try:
            with _pair(state, history) as pair:
                if not _matches(pair[0], pair[1]):
                    empty = empty or (state, history)
                    continue
                yielded = True
                yield pair
        except (sqlite3.Error, OSError) as exc:
            error = error or exc
    if not yielded:
        if empty:
            with _pair(*empty) as pair:
                yield pair
        elif error:
            raise error
