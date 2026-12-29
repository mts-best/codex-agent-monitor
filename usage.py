"""Project only numeric usage records for a known thread and turn."""
import json
import mmap
from datetime import datetime
from functools import lru_cache
from pathlib import Path

FIELDS=('input_tokens','cached_input_tokens','output_tokens','total_tokens')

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
            data=row.get('payload') or {}
            if row.get('type')!='event_msg' or data.get('type')!='token_count': continue
            r=data.get('rate_limits') or {}
            if r.get('limit_id')!='codex': continue
            windows=[]
            for attr in ('primary','secondary'):
                win=r.get(attr) or {}
                if isinstance(win.get('used_percent'),(int,float)) and 0<=win['used_percent']<=100:
                    windows.append(dict(used=win['used_percent'],minutes=int(win.get('window_minutes') or 0),
                                        reset=int(win.get('resets_at') or 0)*1000))
            if windows:
                stamp=datetime.fromisoformat(row['timestamp'].replace('Z','+00:00'))
                quota={'at':int(stamp.timestamp()*1000),'windows':windows}
                break
    return usage,quota,cumulative

def read(home,meta,turn,extended=False):
    empty=(None,None,None) if extended else (None,None)
    if 'rollout_path' not in meta.keys() or 'rollout_byte_offset' not in turn.keys(): return empty
    try:
        path=Path(str(meta['rollout_path']).removeprefix('\\\\?\\')).resolve()
        if not path.is_relative_to((home/'sessions').resolve()) or path.suffix!='.jsonl': return empty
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
