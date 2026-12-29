"""Read local context counters and corroborate retention against visible messages.

Only the public SQLite rows can supply text to the browser. The compaction
index is evidence for matching those rows, never a source of display text.
"""
from __future__ import annotations

import json
import mmap
import re
import sqlite3
from bisect import bisect_left, bisect_right
from collections import deque
from datetime import datetime
from functools import lru_cache
from pathlib import Path

import prompts

_TIME = re.compile(rb'"timestamp"\s*:\s*"([^"]{1,50})"')
_COMPACT = re.compile(rb'^\s*\{\s*(?:(?:"timestamp"\s*:\s*"[^"]+"|"ordinal"\s*:\s*\d+)\s*,\s*)*'
                      rb'"type"\s*:\s*"compacted"')
_HIDDEN = re.compile(r'(?is)<(system|developer|analysis|reasoning|tool_result|tool_output|'
                     r'multi_agent_role|multi_agent_mode)\b[^>]*>.*?(?:</\1\s*>|\Z)')
_BAD = (ValueError, TypeError, OverflowError, OSError, RecursionError)
_MAX_POINTS, _PLOT_POINTS, _MAX_MESSAGES = 8192, 480, 180


def _stamp(value):
    if isinstance(value, str):
        return round(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()*1000)
    return 0


def _positive(value):
    return value if type(value) is int and 0 < value < 2**53 else None


def _point(row):
    if not isinstance(row, dict) or row.get('type') != 'event_msg':
        return
    data = row.get('payload')
    if not isinstance(data, dict) or data.get('type') != 'token_count':
        return
    info = data.get('info')
    last = info.get('last_token_usage') if isinstance(info, dict) else None
    if not isinstance(last, dict):
        return
    # Compaction bookkeeping may publish input=0 and a synthetic total.
    # Wait for the first actual model call rather than drawing a fake zero.
    used = _positive(last.get('input_tokens'))
    at = _stamp(row.get('timestamp'))
    if used and at > 0:
        return dict(at=at, input=used, total=_positive(last.get('total_tokens')),
                    window=_positive(info.get('model_context_window')))


class _Scan:
    """Remember the next complete line boundary. Do not cache raw JSON."""

    def __init__(self):
        self.version = self.anchor = self.saved = None
        self.points = deque(maxlen=_MAX_POINTS)
        self.markers = []
        self.pos = 0

    def update(self, path, base, floor):
        stat = path.stat()
        version = (stat.st_ino, stat.st_size, stat.st_mtime_ns)
        if version == self.version:
            return
        if stat.st_size <= base:
            self.__init__()
            return
        with path.open('rb') as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            if (not self.version or self.version[0] != stat.st_ino or
                    self.version[1] >= stat.st_size or self.pos > len(mm) or
                    self.anchor != hash(mm[max(base,self.pos-160):self.pos])):
                self.__init__()
                self.pos = base
            while self.pos < len(mm):
                start = self.pos
                stop = mm.find(b'\n', start)
                if stop < 0:
                    break  # A writer is still appending this record.
                self.pos = stop+1
                header = mm[start:min(start+256,stop)]
                try:
                    if b'"token_count"' in header and stop-start <= 32768:
                        point = _point(json.loads(mm[start:stop]))
                        if point and point['at'] >= floor and (not self.points or point != self.points[-1]):
                            self.points.append(point)
                    elif b'"compacted"' in header and _COMPACT.match(header):
                        # Do not deserialize replacement histories or large images.
                        match = _TIME.search(header)
                        at = _stamp(match[1].decode('ascii')) if match else 0
                        if at and at >= floor:
                            self.markers.append((at,start,stop))
                except _BAD:
                    continue
            self.anchor = hash(mm[max(base,self.pos-160):self.pos])
            self.version = version


@lru_cache(maxsize=48)
def _cache(path, owner, base, floor):
    return _Scan()


def _load(home, log, meta):
    owner = meta['id']
    path = Path(str(meta.get('rollout_path') or '').removeprefix('\\\\?\\')).resolve()
    if path.suffix != '.jsonl' or not path.is_relative_to((home/'sessions').resolve()) or not path.is_file():
        return None, _Scan()
    try:
        offset = log.execute('SELECT MIN(rollout_byte_offset) FROM thread_turns WHERE thread_id=?',
                             (owner,)).fetchone()[0]
    except sqlite3.Error:
        offset = None
    base = _positive(offset) or 0
    floor = 0
    # A child rollout can contain megabytes of inherited parent events before
    # its first turn. On old schemas use creation time or fail closed.
    if not base and _child(meta):
        floor = (_positive(meta.get('created_at')) or 0)*1000
        if not floor and offset != 0:
            return None, _Scan()
    scan = _cache(path, owner, base, floor)
    scan.update(path, base, floor)
    return path, scan


def _child(meta):
    return bool(meta.get('parent_thread_id') or meta.get('agent_path') not in (None, '', '/root'))


def _events(log, owner, markers):
    try:
        rows = log.execute("""SELECT COALESCE(started_at_ms,created_at_ms),completed_at_ms
            FROM thread_items WHERE thread_id=? AND item_type='contextCompaction'
            ORDER BY 1""", (owner,))
        events = [[a,_positive(b) or 0,None] for a,b in rows if _positive(a)]
    except sqlite3.Error:
        events = []
    # The JSONL write usually precedes SQLite completion by a few ms.
    for marker in markers:
        at = marker[0]
        match = min((e for e in events if not e[2] and e[0] <= at+1000 and
                     (not e[1] or abs(e[1]-at) <= 2000)),
                    key=lambda e: abs((e[1] or e[0])-at), default=None)
        if match:
            match[2] = marker
        else:
            events.append([at,at,marker])
    return sorted(events, key=lambda e: e[0])


def _retained(path, marker, owner):
    if not path or not marker:
        return {}
    _,start,stop = marker
    with path.open('rb') as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as mm:
        if stop >= len(mm) or mm[stop] != 10:
            return {}
        # Decode a bounded suffix, leaving all the preceding replacement
        # history (potentially huge images) on disk. Recreate both enclosing
        # objects so the JSON parser also checks the key's nesting depth.
        pos = mm.rfind(b'"retained_context"',start,stop)
        if pos < 0 or stop-pos > 4*1024*1024:
            return {}
        index = json.loads(b'{"payload":{'+mm[pos:stop])['payload']['retained_context']
    if not isinstance(index,dict):
        return {}
    source = index.get('message_retention')
    if isinstance(source,dict) and source.get('thread_id',owner) != owner:
        return {}
    return index


def _evidence(index):
    for field,role in (('user_messages','user'),('assistant_messages','assistant'),
                       ('verified_answers','assistant')):
        items = index.get(field)
        if not isinstance(items,list):
            continue
        for item in items:
            if not isinstance(item,dict) or item.get('role',role) != role:
                continue
            if item.get('phase') not in (None,'commentary','final_answer'):
                continue
            yield role,item


def public_message(item, kind, clean, limit=1200):
    if not isinstance(item,dict) or item.get('type',kind) != kind:
        return
    if kind == 'agentMessage':
        if item.get('phase') not in ('commentary','final_answer') or item.get('role','assistant') != 'assistant':
            return
        raw = item.get('text')
        if not isinstance(raw,str):
            return
        role, body = 'assistant', {'content':raw}
    else:
        if item.get('role','user') != 'user' or item.get('phase') not in (None,'user'):
            return
        parts = item.get('content')
        if isinstance(parts,str):
            raw = parts
        elif isinstance(parts,list):
            parts = [p for p in parts if isinstance(p,dict) and p.get('role','user')=='user']
            item = {'content':parts}
            raw = '\n'.join(p['text'] for p in parts if
                            p.get('type') in ('text','input_text') and isinstance(p.get('text'),str))
        else:
            return
        role, body = 'user', item
    text, attachments = prompts._body(body, lambda s,limit: clean(_HIDDEN.sub('',s),limit))
    if text or attachments:
        return role,raw.strip(),text[:limit]+('…' if len(text)>limit else ''),attachments


def _retention(log, meta, clean, path, scan, event):
    owner,child = meta['id'], _child(meta)
    start,end,marker = event
    if scan.saved and scan.saved[0] == (start,end,marker,child,clean):
        return scan.saved[1]
    try:
        index = _retained(path,marker,owner) if end else {}
    except _BAD:
        index = {}
    available = any(isinstance(index.get(k),list) for k in
                    ('user_messages','assistant_messages','verified_answers'))
    partial = not available or any(index.get(k) for k in
                                  ('incomplete','user_messages_incomplete','assistant_messages_incomplete'))
    evidence = list(_evidence(index))
    result = dict(start=start,items=[],partial=bool(partial),available=available,truncated=False,total=0)
    try:
        rows = log.execute("""SELECT COALESCE(completed_at_ms,started_at_ms,created_at_ms),
                item_type,turn_id,item_json FROM thread_items
                WHERE thread_id=? AND (item_type='agentMessage' OR (item_type='userMessage' AND ?=0))
                AND COALESCE(completed_at_ms,started_at_ms,created_at_ms) <= ?
                ORDER BY rollout_ordinal DESC""", (owner,int(child),start))
        for at,kind,turn,payload in rows:
            if not _positive(at) or not isinstance(payload,(str,bytes)) or len(payload)>2*1024*1024:
                result['partial'] = True
                continue
            try:
                item = json.loads(payload)
                visible = public_message(item,kind,clean)
            except _BAD:
                continue
            if not visible:
                continue
            result['total'] += 1
            if len(result['items']) >= _MAX_MESSAGES:
                result['truncated'] = True
                continue
            role,raw,text,attachments = visible
            out = dict(at=at,role=role,text=text,attachments=attachments,status='unknown',
                       progress=role=='assistant' and item.get('phase')=='commentary')
            for i,(source,record) in enumerate(evidence):
                if source != role or record.get('turn_id',turn) != turn:
                    continue
                saved = record.get('text')
                same_id = item.get('id') and item['id'] == record.get('message_id')
                if isinstance(saved,str):
                    saved = saved.strip()
                    if not raw or (raw != saved and not (record.get('complete') is False
                                                        and saved.startswith(raw))):
                        continue
                elif not same_id:
                    continue
                out['status'] = 'retained'
                out['partial'] = bool(attachments or record.get('complete') is False)
                evidence.pop(i)
                break
            result['items'].append(out)
        result['items'].reverse()
    except sqlite3.Error:
        result['partial'] = True
    if evidence:
        result['partial'] = True
    if available and not result['partial']:
        scan.saved = ((start,end,marker,child,clean),result)
    return result


def read(home, log, meta, clean, *, detail=False, selected=0):
    """Read one thread's history across turns. All timestamps are Unix ms."""
    meta = dict(meta)
    try:
        path,scan = _load(home,log,meta)
    except (*_BAD, RuntimeError):
        path,scan = None,_Scan()
    events = _events(log,meta['id'],scan.markers)
    points = list(scan.points)
    if any(a['at']>b['at'] for a,b in zip(points,points[1:])):
        points.sort(key=lambda p:p['at'])
    result = dict(latest=points[-1] if points else None,count=len(events),unavailable=path is None)
    if not detail:
        return result
    stamps = [p['at'] for p in points]
    keep = set(range(len(points)))
    if len(points)>_PLOT_POINTS:
        keep = {round(i*(len(points)-1)/(_PLOT_POINTS-1)) for i in range(_PLOT_POINTS)}
    items = []
    for start,end,_ in events:
        lo, hi = bisect_right(stamps,start)-1, bisect_left(stamps,end) if end else len(points)
        before = points[lo] if lo>=0 else None
        after = points[hi] if hi<len(points) else None
        if before: keep.add(lo)
        if after: keep.add(hi)
        items.append(dict(start=start,end=end,before=before,after=after))
    event = next((e for e in events if e[0]==selected),events[-1] if events else None)
    retention = _retention(log,meta,clean,path,scan,event) if event else None
    result.update(points=[points[i] for i in sorted(keep)],events=items,retention=retention)
    return result
