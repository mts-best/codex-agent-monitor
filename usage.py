"""Project only numeric usage records for a known thread and turn."""
import json
import mmap
from datetime import datetime
from functools import lru_cache
from pathlib import Path

FIELDS=('input_tokens','cached_input_tokens','output_tokens','total_tokens')

def _whole_number(value):
    # Preserve integer strings from older logs without rounding a partial window.
    if isinstance(value,str) and value.isdecimal() and len(value)<=12: return int(value)
    if type(value) is int or (isinstance(value,float) and value.is_integer()): return int(value)
    return None

def quota_snapshot(row):
    """A Codex snapshot replaces all earlier windows, including ones now absent."""
    data=row.get('payload')
    if row.get('type')!='event_msg' or not isinstance(data,dict) or data.get('type')!='token_count':
        return None
    limits=data.get('rate_limits')
    if not isinstance(limits,dict) or limits.get('limit_id')!='codex':
        return None
    try:
        at=int(datetime.fromisoformat(row['timestamp'].replace('Z','+00:00')).timestamp()*1000)
    except (KeyError,AttributeError,TypeError,ValueError,OverflowError,OSError):
        return None
    # Identify periods by duration, never assume that primary means five hours.
    windows={}
    for key in ('primary','secondary'):
        win=limits.get(key)
        if not isinstance(win,dict): continue
        used=win.get('used_percent')
        if type(used) not in (int,float) or not 0<=used<=100: continue
        minutes=_whole_number(win.get('window_minutes'))
        reset=0 if win.get('resets_at') is None else _whole_number(win['resets_at'])
        if minutes is None or minutes<=0: continue
        if reset is None or not 0<=reset<=253402300799: continue  # Unix seconds through year 9999.
        windows.setdefault(minutes,dict(used=used,minutes=minutes,reset=reset*1000))
    return {'at':at,'windows':[windows[k] for k in sorted(windows)]}

def current_quota(snapshots,now):
    """Expire windows independently at poll time, even for cached closed turns."""
    latest=max((q for q in snapshots if q),key=lambda q:q['at'],default=None)
    if not latest: return None
    windows=[w for w in latest['windows']
             if (w['reset'] or latest['at']+w['minutes']*60000)>now]
    return dict(at=latest['at'],windows=windows) if windows else None

def entries(mm, marker, base, stop, limit=16):
    # Search backwards for a small whitelisted JSON record, skipping large images and tool lines.
    pos=stop
    for _ in range(limit):
        pos=mm.rfind(marker,base,pos)
        if pos<0: return
        left=mm.rfind(b'\n', max(base,pos-180), pos)+1
        if left==0 and base>0: left=base
        right=mm.find(b'\n',pos,min(stop,pos+16384))
        if right==-1 or pos-left>180: continue
        try:
            row=json.loads(mm[left:right])
            yield row
        except (ValueError,UnicodeError):
            pass

@lru_cache(maxsize=1800)
def project(path,owner,turn,start,stop,revision):
    usage=quota=cumulative=None
    with path.open('rb') as file, mmap.mmap(file.fileno(),0,access=mmap.ACCESS_READ) as mm:
        for row in entries(mm,b'"token_usage_record"',start,stop):
            p=row.get('payload') or {}
            if row.get('type')!='token_usage_record' or p.get('thread_id')!=owner or p.get('turn_id')!=turn:
                continue
            x=p.get('turn_token_usage') or {}
            value=(p.get('thread_token_usage') or {}).get('total_tokens')
            if isinstance(value,int) and value>=0: cumulative=value
            if all(isinstance(x.get(k),int) and x[k]>=0 for k in FIELDS):
                usage={k:x[k] for k in FIELDS}
            break
        for row in entries(mm,b'"token_count"',start,stop):
            quota=quota_snapshot(row)
            if quota is not None: break
    return usage,quota,cumulative

def session_path(home, raw):
    # Validate the lexical scope before resolving paths supplied by an index.
    # A stale database can refer to a previous computer or a network share.
    path=Path(str(raw or '').removeprefix('\\\\?\\'))
    root=(home/'sessions').absolute()
    if not path.is_absolute():
        path=home/path
    if path.suffix!='.jsonl' or '..' in path.parts or not path.is_relative_to(root):
        return None
    current=root
    for part in ('',*path.relative_to(root).parts):
        current=current/part
        if current.is_symlink() or getattr(current,'is_junction',lambda:False)():
            return None
    return path if path.is_file() else None

def read(home,meta,turn,extended=False):
    empty=(None,None,None) if extended else (None,None)
    if 'rollout_path' not in meta.keys() or 'rollout_byte_offset' not in turn.keys(): return empty
    try:
        path=session_path(home,meta['rollout_path'])
        if path is None: return empty
        stat=path.stat()
        a=turn['rollout_byte_offset'] or 0
        b=min(turn['rollout_end_byte_offset'] or stat.st_size,stat.st_size)
        if b<=a:return empty
        record=project(path,meta['id'],turn['turn_id'],a,b,stat.st_mtime_ns if not turn['rollout_end_byte_offset'] else 0)
        return record if extended else record[:2]
    except (OSError,ValueError,TypeError,KeyError,OverflowError):
        return empty

def total(rows):
    rows=[r for r in rows if r]
    return {k:sum(x[k] for x in rows) for k in FIELDS} if rows else None
