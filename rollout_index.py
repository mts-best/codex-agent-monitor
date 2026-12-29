"""Read-only, incremental rollout projection into an ephemeral in-memory catalog."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

import rollout_events
from prompts import _body


# Only the dashboard's public subset lives here. No raw JSONL, SQL files or new
# indexes in the user's profile. The Reader lock serializes access across polls.
_SCHEMA = """
PRAGMA temp_store=MEMORY;
CREATE TABLE threads(id TEXT PRIMARY KEY, name, cwd, created_at, updated_at, archived,
  agent_path, agent_nickname, rollout_path, tokens_used, thread_source);
CREATE TABLE thread_spawn_edges(parent_thread_id, child_thread_id PRIMARY KEY);
CREATE INDEX edge_parent ON thread_spawn_edges(parent_thread_id);
CREATE TABLE thread_turns(thread_id,turn_id,root_turn_id,started_at,completed_at,status,
  rollout_ordinal,rollout_byte_offset,rollout_end_byte_offset,monitor_stats,
  PRIMARY KEY(thread_id,turn_id));
CREATE INDEX turn_order ON thread_turns(thread_id,rollout_ordinal);
CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,created_at_ms,
  started_at_ms,completed_at_ms,rollout_ordinal);
CREATE INDEX item_order ON thread_items(thread_id,turn_id,rollout_ordinal);
"""
_MAX_LINE = 4 * 1024 * 1024
_UUID = re.compile(r'([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$', re.I)
_PRIORITY = {'item_completed': 3, 'event_msg': 2, 'response_item': 1}


class Turn:
    def __init__(self, sid, tid, offset, event):
        self.sid, self.tid, self.offset = sid, tid, offset
        self.anonymous = False
        self.start = event['at']
        self.end = None
        self.root = event.get('root') or None
        self.status = 'running' if event['kind']=='start' else 'unknown'
        self.usage = self.quota = self.total = None
        self.events = {}
        self.ranks = {}
        self.calls = {}

    def add(self, ev, pos):
        kind = ev['kind']
        if ev.get('root'):
            self.root = ev['root']
        if kind == 'end':
            self.status, self.end = ev['status'], ev['at']
        elif kind == 'start':
            self.status = 'running'
        elif kind in ('usage','context'):
            if ev.get('usage') is not None:
                self.usage = ev['usage']
            if ev.get('quota') is not None:
                self.quota = ev['quota']
            if ev.get('cumulative') is not None:
                self.total = ev['cumulative']
        elif kind == 'tool_end' and ev.get('call') in self.calls:
            prior = self.calls[ev['call']]
            prior.update(status=ev['status'], end=ev['at'])
        elif kind in ('question','answer','tool','link','compact'):
            # Modern rollouts may record the same item as a response, a legacy
            # event, and a normalized completed item. Use a single stream per kind.
            rank = _PRIORITY.get(ev.get('source'),0)
            if rank < self.ranks.get(kind,0):
                return
            if rank > self.ranks.get(kind,0):
                self.events[kind] = []
                self.ranks[kind] = rank
                if kind == 'tool':
                    self.calls.clear()
            if kind == 'tool' and ev.get('call'):
                self.calls[ev['call']] = ev
            self.events.setdefault(kind,[]).append((pos,ev))

    def rows(self):
        for kind, entries in self.events.items():
            for pos,ev in entries:
                at = ev['at']
                end = ev.get('end') or None
                if kind == 'question':
                    name = 'userMessage'
                    parts = [{'type':'input_text','text':ev['text']}]
                    parts += [{'type':'image'}] * min(100,ev.get('attachments',0))
                    data = {'content':parts}
                elif kind == 'answer':
                    name = 'agentMessage'
                    data = dict(phase=ev['phase'],text=ev['text'])
                elif kind == 'tool':
                    name = ev['tool']
                    data = dict(status=ev['status'])
                    if not end and ev['status'] in ('completed','failed','interrupted'):
                        end = at
                elif kind == 'link':
                    name = 'subAgentActivity'
                    data = dict(kind=ev['action'],agentThreadId=ev['target'])
                else:
                    name, data = 'contextCompaction', {}
                    end = end or at
                if ev.get('id'):
                    data['id'] = ev['id']
                yield (self.sid,self.tid,name,json.dumps(data),at,at,end,pos)

    def save(self, db, boundary):
        db.execute('INSERT OR REPLACE INTO thread_turns VALUES(?,?,?,?,?,?,?,?,?,?)',
            (self.sid,self.tid,self.root,self.start//1000,self.end//1000 if self.end else None,
             self.status,self.offset,self.offset,boundary,json.dumps([self.usage,self.quota,self.total])))
        db.execute('DELETE FROM thread_items WHERE thread_id=? AND turn_id=?',(self.sid,self.tid))
        db.executemany('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)',self.rows())


class Stream:
    def __init__(self, path):
        self.path = path
        self.pos = self.updated = 0
        self.signature = None
        self.anchor = None
        self.meta = self.active = None
        self.total = None
        self.title = ''
        self.bad = 0
        self.skipping = self.invalid_meta = False

    def discard(self, db):
        if self.meta:
            sid = self.meta['sid']
            current = db.execute('SELECT rollout_path FROM threads WHERE id=?',(sid,)).fetchone()
            if current and current[0] == str(self.path):
                db.execute('DELETE FROM threads WHERE id=?',(sid,))
                db.execute('DELETE FROM thread_spawn_edges WHERE child_thread_id=?',(sid,))
                db.execute('DELETE FROM thread_turns WHERE thread_id=?',(sid,))
                db.execute('DELETE FROM thread_items WHERE thread_id=?',(sid,))
        self.__init__(self.path)

    def accept(self, ev, db, pos, clean):
        if self.invalid_meta:
            return
        kind, at = ev['kind'], ev['at']
        if kind == 'meta':
            if self.meta:
                return
            if not ev.get('sid'):
                return
            self.meta = ev
            self.title = clean(ev.get('title'),75)
            # A copied log must not splice messages into another thread.
            row = db.execute('SELECT rollout_path FROM threads WHERE id=?',(ev['sid'],)).fetchone()
            if row and row[0] != str(self.path):
                self.meta['internal'] = True
            return
        if not self.meta:
            # Some older rollouts only identify the session by its filename.
            match = _UUID.search(self.path.name)
            if not match or kind not in ('start','turn','question'):
                return
            self.meta = dict(sid=match[1],at=at,child=False)
        meta = self.meta
        sid, child = meta['sid'], meta.get('child')
        if meta.get('internal') or (ev.get('sid') and ev['sid'] != sid):
            return
        if child:
            if kind == 'question' or (meta.get('at') and at and at < meta['at']-1000):
                return
            if meta.get('base') is not None and ev.get('ordinal') is not None and ev['ordinal'] < meta['base']:
                return
            if not self.active and kind not in ('start','turn'):
                return
        if not at:
            at = ev['at'] = self.updated or meta.get('at',0)
        tid = ev.get('tid')
        # A legacy task_started may omit the ID until the first turn_context.
        if (self.active and self.active.anonymous and not self.active.end and tid):
            db.execute('DELETE FROM thread_items WHERE thread_id=? AND turn_id=?',(sid,self.active.tid))
            db.execute('DELETE FROM thread_turns WHERE thread_id=? AND turn_id=?',(sid,self.active.tid))
            self.active.tid, self.active.anonymous = tid, False
        new = (self.active is None or
               (tid and tid != self.active.tid and kind in ('turn','start')) or
               (not tid and self.active.end and kind in ('start','turn','question')))
        if new:
            if self.active:
                self.active.save(db,pos)
            if kind in ('end','tool_end','compact'):
                self.active = None
                return
            anonymous=not tid
            tid = tid or str(uuid.uuid5(uuid.NAMESPACE_URL,f'codex/{sid}/{pos}'))
            self.active = Turn(sid,tid,pos,ev)
            self.active.anonymous=anonymous
        if tid and tid != self.active.tid:
            return
        self.updated = max(self.updated,at,ev.get('end') or 0)
        self.active.add(ev,pos)
        if not self.title and kind == 'question':
            self.title = _body({'content':ev['text']},clean)[0][:75]
        if self.active.total is not None:
            self.total = self.active.total

    def update(self, db, stat, clean, until):
        signature = (stat.st_ino,stat.st_size,stat.st_mtime_ns)
        if signature == self.signature:
            return
        with self.path.open('rb') as f:
            if self.pos:
                f.seek(max(0,self.pos-96))
                if (stat.st_size < self.pos or self.signature and
                    (self.signature[0] != stat.st_ino or self.signature[1] >= stat.st_size)
                    or self.anchor != hash(f.read(min(96,self.pos)))):
                    self.discard(db)
            f.seek(self.pos)
            # Stop on a line boundary. The next poll resumes here, even when a
            # single file is bigger than the time budget for the whole index.
            while self.pos < stat.st_size:
                if self.invalid_meta or self.meta and self.meta.get('internal'):
                    # Internal workers and duplicate logs cannot supply visible events.
                    self.pos = f.seek(stat.st_size)
                    break
                pos = self.pos
                data = f.readline(_MAX_LINE+1)
                if not data:
                    break
                if self.skipping or len(data)>_MAX_LINE:
                    if not self.skipping:
                        self.bad += 1
                    self.skipping = not data.endswith(b'\n')
                    self.pos = f.tell()
                else:
                    try:
                        record=json.loads(data)
                    except (ValueError,RecursionError):
                        if not data.endswith(b'\n'):
                            break  # Writer has not finished the trailing record yet.
                        self.pos=f.tell()
                        if data.strip():
                            self.bad+=1
                        if time.monotonic() >= until:
                            break
                        continue
                    self.pos=f.tell()
                    try:
                        parsed = rollout_events.parse(record)
                        if isinstance(record,dict) and record.get('type')=='session_meta' and not parsed:
                            self.discard(db)
                            self.invalid_meta=True
                            self.pos=f.tell()
                        if parsed:
                            self.accept(parsed,db,pos,clean)
                    except (ValueError,OverflowError,TypeError,RecursionError,KeyError,AttributeError):
                        self.bad += 1
                if time.monotonic() >= until and self.pos < stat.st_size:
                    break
            self.signature = signature if f.tell()>=stat.st_size else None
            f.seek(max(0,self.pos-96))
            self.anchor = hash(f.read(min(96,self.pos)))
        if not self.meta or not self.active or self.meta.get('internal'):
            return
        m = self.meta
        if m.get('parent') and m['parent'] != m['sid']:
            db.execute('INSERT OR REPLACE INTO thread_spawn_edges VALUES(?,?)',(m['parent'],m['sid']))
        db.execute('INSERT OR REPLACE INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?)',(
            m['sid'],self.title,m.get('project',''),m['at']//1000,self.updated//1000,0,
            m.get('path') or None,m.get('alias') or None,str(self.path),self.total,
            'subagent' if m.get('child') else 'user'))
        self.active.save(db,None)


def _link(path):
    return path.is_symlink() or getattr(path,'is_junction',lambda:False)()


def _files(directory, counters=None):
    # Stay under the selected sessions directory, even for junctions.
    if _link(directory):
        raise PermissionError('sessions link')
    directory.stat()
    def fail(err):
        if counters is None or Path(err.filename or '')==directory:
            raise err
        counters['denied']+=1
    for root, dirs, files in os.walk(directory, onerror=fail):
        base = Path(root)
        dirs[:] = [d for d in dirs if not _link(base/d)]
        for name in files:
            if counters is not None and name.lower().endswith('.jsonl.zst'):
                counters['compressed']+=1
            if name.lower().endswith('.jsonl'):
                path = base/name
                if not _link(path):
                    yield path


class Index:
    def __init__(self, home, clean):
        self.home, self.clean = home,clean
        self.streams = {}
        self.db = sqlite3.connect(':memory:',check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(_SCHEMA)

    def refresh(self, budget=.85):
        files, failed = [], 0
        counters={'denied':0,'compressed':0}
        for path in _files(self.home/'sessions',counters):
            try:
                stat = path.stat()
                files.append((stat.st_mtime_ns,path,stat))
            except OSError:
                failed += 1
        files.sort(reverse=True)
        entries = files[:2000]
        known = {p for _,p,_ in entries}
        until = time.monotonic()+budget
        with self.db:
            for path in self.streams.keys()-known:
                self.streams.pop(path).discard(self.db)
            for _,path,stat in entries:
                stream = self.streams.get(path)
                if not stream:
                    stream = self.streams[path] = Stream(path)
                try:
                    stream.update(self.db,stat,self.clean,until)
                except OSError:
                    stream.discard(self.db)
                    failed += 1
                if time.monotonic()>=until:
                    break
        ready = sum(1 for s in self.streams.values() if s.signature)
        return dict(files=len(entries), indexed=ready, skipped=sum(s.bad for s in self.streams.values()),
                    unreadable=failed+counters['denied'], compressed=counters['compressed'],
                    limited=len(files)-len(entries),
                    indexing=ready+failed<len(entries))
