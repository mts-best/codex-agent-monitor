"""Live dashboard with read-only Codex history and an opt-in local workflow library."""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import socket
import sqlite3
import threading
import time
import webbrowser
import usage
import prompts
import context_view
import db_sources
import folder_picker
import rollout_index
import source_search
import experience_store
import workflow_api
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

HERE = Path(__file__).resolve().parent
HOME = Path(os.getenv("CODEX_HOME") or Path.home() / ".codex").expanduser().absolute()
LABELS_FILE = HERE / 'labels.json'
LABELS = json.loads(LABELS_FILE.read_text(encoding='utf-8-sig')) if LABELS_FILE.is_file() else {}
TOOLS = {'commandExecution':'执行命令','webSearch':'检索网页','imageView':'查看图片',
         'fileChange':'修改文件','mcpToolCall':'调用外部工具','dynamicToolCall':'运行工具',
         'imageGeneration':'生成图片','plan':'更新计划','terminalInteraction':'终端交互'}
ALLOWED = [*TOOLS, 'agentMessage', 'subAgentActivity']
STATES = {'completed':'done','inProgress':'live','running':'live','failed':'failed','unknown':'unknown',
          'interrupted':'stopped','cancelled':'stopped','canceled':'stopped','declined':'stopped'}
MASKS = [
    (r'(?i)(#key=)[\w-]{10,}', r'\1[已隐藏]'),
    (r'(?i)\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}', '[已隐藏]'),
    (r'(?i)\b(Bearer|Basic)\s+[\w.+/=-]{10,}', r'\1 [已隐藏]'),
    (r'''(?i)\b(api[_-]?key|token|password|access[_-]?key|secret)\s*["']?\s*[:=]\s*["']?[^\s,"']+''',r'\1=[已隐藏]'),
    (r'(?i)\b[A-Z]:[\\/]Users[\\/][^\\/\s]+[\\/]', '~/'),
    (r'(?s)-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----', '[已隐藏]')
]

def clean(value, limit=5000):
    value = str(value or '').strip()
    for rule, rep in MASKS:
        value = re.sub(rule, rep, value)
    return value[:limit] + ('…（已截断）' if len(value)>limit else '')

def readonly(file):
    connection = sqlite3.connect(file.resolve().as_uri() + '?mode=ro', uri=True, timeout=0.6)
    connection.row_factory = sqlite3.Row
    connection.execute('PRAGMA query_only=ON')
    connection.execute('BEGIN')
    return connection

def read_error(home: Path, exc: sqlite3.Error | OSError) -> dict:
    """Describe local failures without sending paths, SQL or raw exceptions to the page."""
    def result(code, text):
        return dict(code=code, error=text)

    message = str(exc).lower()
    sqlite_code = (getattr(exc, 'sqlite_errorcode', 0) or 0) & 255
    if sqlite_code in (5, 6) or 'database is locked' in message or 'database is busy' in message:
        return result('busy', 'Codex 数据库正忙。请稍候，看板会自动恢复同步。')
    denied = result('permission', '当前账号无权读取 Codex 数据。请用运行 Codex 的同一个系统用户启动看板，并检查目录读取权限。')
    if isinstance(exc, PermissionError) or sqlite_code in (3, 8, 23):
        return denied
    try:
        names = {p.name.lower() for p in home.iterdir() if p.name.lower().endswith('.sqlite')}
        sessions = (home/'sessions').is_dir()
    except (FileNotFoundError, NotADirectoryError):
        names, sessions = set(), False
    except PermissionError:
        return denied
    except OSError:
        return result('directory', '当前 Codex 数据目录不可读。请检查目录是否可用以及 CODEX_HOME 设置。')
    missing = [name for name in ('state_5.sqlite', 'thread_history_1.sqlite')
               if not any(re.fullmatch(name.rsplit('_',1)[0]+r'(?:_[0-9]+)?\.sqlite',x) for x in names)]
    if missing:
        location = ('当前用户的 .codex 目录' if home == Path.home()/'.codex' else
                    'CODEX_HOME 指定的目录' if os.getenv('CODEX_HOME') and home == HOME else '所选数据目录')
        detail = location + '缺少对应数据库（例如 ' + '、'.join(missing) + '）。'
        if any(re.fullmatch(r'(state|thread_history)_[0-9]+\.sqlite',x)
               and x not in ('state_5.sqlite','thread_history_1.sqlite') for x in names):
            return result('version',detail+'检测到其他版本，未找到可用的数据库组合。')
        if sessions:
            detail += '已发现 sessions 目录。'
        return result('missing', detail + '请确认数据目录和当前系统用户。')
    if any(key in message for key in ('no such table', 'no such column', 'no such function')):
        return result('schema', '已找到数据库，但表、字段或查询功能与看板不兼容。请核对 Codex 客户端及看板版本。')
    if sqlite_code in (11, 26) or 'malformed' in message:
        return result('format', '本地记录格式异常。请先检查 Codex 能否正常打开本机对话，保留原始数据。')
    if sqlite_code == 14 or 'unable to open database file' in message:
        return result('open', '已找到数据库，但无法打开。请确认 Codex 已启动，并检查当前用户对该目录和数据库辅助文件的读取权限。')
    return result('read', '本机记录读取失败。请检查 Codex 客户端、磁盘和数据目录是否可用。')

def now_ms():
    return time.time_ns()//1_000_000

def _database_homes(home):
    """Honor an explicit SQLite location but resolve session logs under CODEX_HOME."""
    if home == HOME:
        location = os.getenv('CODEX_SQLITE_HOME')
        if not location:
            try:
                import tomllib
                with (home/'config.toml').open('rb') as config:
                    location = tomllib.load(config).get('sqlite_home')
            except (ImportError,OSError,ValueError):
                pass
        if isinstance(location,str) and location and not location.replace('/','\\').startswith('\\\\'):
            try:
                candidate = folder_picker.normalize(home/Path(location).expanduser())
                if candidate != home:
                    yield candidate
            except (folder_picker.PickerError,RuntimeError):
                pass
    yield home


class SourceError(Exception):
    def __init__(self, info):
        super().__init__(info['error'])
        self.info = info


class Reader:
    def __init__(self, home):
        self.home = Path(home)
        self.lock = threading.Lock()
        self.prompt_cache = {}
        self.index = None
        self.last_source = None
        self.active_database = None
        self.wsl = folder_picker.is_wsl(home)
        self.databases = [] if self.wsl else list(_database_homes(self.home))

    def _select(self, key):
        self.active_database = None if key=='jsonl' else key[0]
        if key != self.last_source:
            self.prompt_cache.clear()
            self.last_source = key

    def _read(self, operation, logs=False):
        # Keep the sources separate. Do not merge counts, turns or history from
        # two different snapshots. Recheck SQLite every poll after a fallback.
        with self.lock:
            location = 'WSL' if self.wsl else ('默认目录' if self.home == Path.home()/'.codex'
                       else 'CODEX_HOME' if self.home == HOME and os.getenv('CODEX_HOME') else '自选目录')
            issue = empty = None
            if not logs and not self.wsl:
                for directory in self.databases:
                    try:
                        with closing(db_sources.open_pairs(directory)) as pairs:
                            for db, log, info in pairs:
                                self._select((directory,info['state'],info['history']))
                                try:
                                    runs=self.catalog(db,log)
                                    source=dict(info, mode='sqlite', location=location, separate=directory!=self.home)
                                    if not runs:
                                        empty=source
                                        continue
                                    result=operation(db,log,runs)
                                    result['source']=source
                                    return result
                                except (sqlite3.Error,OSError) as exc:
                                    issue=read_error(directory,exc)
                                except (TypeError,ValueError,OverflowError):
                                    issue=dict(code='format',error='数据库中的记录格式不兼容。')
                    except db_sources.Incompatible:
                        issue=dict(code='schema',error='数据库结构或对话归属不兼容，无法安全关联记录。')
                    except (sqlite3.Error,OSError) as exc:
                        issue=read_error(directory,exc)
            if logs:
                issue=dict(code='forced',error='已手动选择仅使用 JSONL。')
            elif self.wsl:
                issue=dict(code='wsl',error='跨 WSL 文件系统直接读取会话日志，避免对共享文件执行 SQLite 锁操作。')
            elif empty:
                issue=dict(code='empty',error='数据库中暂无可见对话。')
            elif not issue:
                issue=read_error(self.home,FileNotFoundError())
            self._select('jsonl')
            if self.index is None:
                self.index=rollout_index.Index(self.home,clean)
            try:
                status=self.index.refresh()
            except (FileNotFoundError,NotADirectoryError):
                self.index.db.close()
                self.index=None
                if empty:
                    result=operation(None,None,[])
                    result['source']=empty
                    return result
                reason='' if logs else issue['error']+' '
                raise SourceError(dict(code=issue['code'],error=reason+'未找到 sessions 日志目录。请在本机 Codex 完成一次对话，或点击「数据源」选择目录。')) from None
            except OSError as exc:
                raise SourceError(dict(code='logs',error='无法读取 sessions 目录。请检查当前用户的读取权限或重新选择数据源。')) from exc
            db=self.index.db
            runs=self.catalog(db,db)
            if not runs and not status['indexing']:
                if not status['files'] and empty:
                    result=operation(db,db,[])
                    result['source']=empty
                    return result
                reason='' if logs else issue['error']+' '
                if not status['files'] and status.get('compressed'):
                    message='仅发现 .zst 压缩日志，目前支持未压缩的 JSONL 文件。'
                elif not status['files']:
                    message='未发现 sessions 下的 JSONL 记录。'
                elif status.get('unreadable'):
                    message='部分 JSONL 文件不可读，未找到可显示的对话。请检查目录读取权限。'
                else:
                    message='已发现 JSONL 文件，尚无可识别的主对话。'
                raise SourceError(dict(code=issue['code'],error=reason+message+' 请在本机 Codex 完成一次对话，或点击「数据源」选择目录。'))
            result=operation(db,db,runs)
            result['source']=dict(status,mode='jsonl',location=location,reason=issue['code'],note=issue['error'])
            return result

    def catalog(self, db, log):
        heads=db_sources.heads(db)
        runs=[]
        for h in heads:
            rows=log.execute("""SELECT turn_id,started_at,completed_at,status
                    FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 24""",(h['id'],))
            for i,t in enumerate(rows):
                if (not isinstance(h['id'],str) or not isinstance(t['turn_id'],str)
                    or not isinstance(t['started_at'],(int,float))):
                    raise db_sources.Incompatible('unrecognized thread or turn')
                label=LABELS.get(h['id'],{}).get(t['turn_id'],{})
                state=STATES.get(t['status'],'unknown')
                if state=='live' and (i>0 or now_ms()-max(h['updated_at'] or 0,t['started_at'] or 0)*1000>900000):
                    state='unknown'
                runs.append(dict(sid=h['id'],tid=t['turn_id'],
                    title=clean(label.get('title') or h['name'] or '会话 '+h['id'][-7:],75),
                    project=clean(Path(h['cwd'] or '').name,50),latest=i==0,
                    start=(t['started_at'] or 0)*1000,end=(t['completed_at'] or 0)*1000,
                    labelled=bool(label.get('title')),status=state))
        runs.sort(key=lambda r:(r['start'],r['tid']),reverse=True)
        return runs

    def get(self, tid=''):
        def read(db,log,runs):
            if not runs:
                return dict(runs=[],now=now_ms())
            run=next((r for r in runs if r['tid']==tid),None) if tid else runs[0]
            if run is None:
                raise LookupError('当前轮次不在列表中，请重新选择。')
            result = self.details(db,log,run)
            return dict(now=now_ms(),runs=runs,run=run,**result)
        return self._read(read)

    def watch(self, selected, pinned, auto, *, context='', compression=0, logs=False):
        def read(db,log,runs):
            available={r['tid']:r for r in runs}
            latest={r['sid']:r for r in runs if r['latest']}
            picks=[latest[x] for x in dict.fromkeys(pinned) if x in latest][:20]
            if auto:
                for run in latest.values():
                    if run['status']=='live' and run not in picks and len(picks)<32:
                        picks.append(run)
                if not picks: picks=list(latest.values())[:2]
            if selected and selected not in available:
                raise LookupError('当前轮次不在列表中，请返回总览。')
            full=self.details(db,log,available[selected]) if selected else None
            boards=[]
            quotas=[full['quota']] if full and full.get('quota') else []
            for run in picks:
                data=full if selected==run['tid'] else self.details(db,log,run,brief=True)
                # Summary carries activity labels and counts only, never other chat transcripts.
                if data.get('quota'): quotas.append(data['quota'])
                agents=[]
                for a in data['agents']:
                    own=[e for e in data['events'] if e['src']==a['id']]
                    msgs=sum(e['kind']=='msg' and a['id'] in (e['src'],e['dst']) for e in data['events'])
                    last=own[-1] if own else None
                    action={'progress':'发布进度','result':'提交答复','msg':'发送联络','task':'分派任务'}
                    activity=(action.get(last['kind'],last['text']) if last else '')
                    agents.append(dict(a,activity=activity,contacts=msgs,tools=sum(e['kind']=='tool' for e in own)))
                boards.append(dict(run=run,agents=agents,usage=data['usage'],partial=data['partial'],cumulative=data['cumulative'],contacts=sum(e['kind']=='msg' for e in data['events'])))
            visible=[r for r in runs if r['latest'] or (selected and r['sid']==available[selected]['sid'])]
            if full is not None:
                sid=available[selected]['sid']
                if context:
                    full['context']=context_view.build(
                        self.home,db,log,available[selected],full,context,compression,
                        clean=clean,states=STATES,now=now_ms())
                for r in visible:
                    if r['sid'] != sid: continue
                    tid=r['tid']
                    if tid==selected:
                        entries=full['questions']
                    elif tid in self.prompt_cache:
                        r.update(self.prompt_cache[tid])
                        continue
                    else:
                        entries=prompts.questions(log,sid,tid,clean)
                    brief={'preview':entries[0]['text'][:72] if entries else '', 'nq':len(entries)}
                    if r['end'] and entries:
                        if len(self.prompt_cache)>=96: self.prompt_cache.clear()
                        self.prompt_cache[tid]=brief
                    r.update(brief)
            now=now_ms()
            return dict(now=now,runs=visible,boards=boards,quota=usage.current_quota(quotas,now),
                        detail=dict(run=available[selected],**full) if selected else None)

        return self._read(read, logs)

    def details(self, db, log, run, brief=False):
        sid,tid=run['sid'],run['tid']
        label=LABELS.get(sid,{}).get(tid,{})
        cols={r[1] for r in db.execute('pragma table_info(threads)')}
        extra=''.join(', t.'+k for k in ('rollout_path','tokens_used') if k in cols)
        totals={}
        rows=db.execute(f"""WITH RECURSIVE tree(id) AS (SELECT ? UNION
                    SELECT e.child_thread_id FROM thread_spawn_edges e JOIN tree ON e.parent_thread_id=tree.id)
                SELECT t.id, t.agent_path, t.agent_nickname, e.parent_thread_id {extra}
                FROM tree JOIN threads t ON t.id=tree.id
                LEFT JOIN thread_spawn_edges e ON e.child_thread_id=t.id""",(sid,))
        people={}
        events=[]
        status_marks={}
        quotas=[]
        # Query per owner, joining by exact turn. Inherited pre-fork records are excluded.
        for x in rows:
            owner=x['id']
            if 'tokens_used' in cols and x['tokens_used'] is not None:
                totals[owner]=x['tokens_used']
            periods=log.execute("""SELECT *
                     FROM thread_turns WHERE thread_id=? AND (root_turn_id=? OR turn_id=?)
                     ORDER BY rollout_ordinal""",(owner,tid,tid)).fetchall()
            if not periods:
                continue
            name=(x['agent_path'] or '').split('/')[-1] or owner[-7:]
            p=people[owner]=dict(id=owner, parent=x['parent_thread_id'], name='主代理' if owner==sid else clean(name,60),
                alias=clean(x['agent_nickname'],40),note=clean(label.get(name),80), spans=[])
            for period in periods:
                if log is db and 'monitor_stats' in period.keys():
                    counts,quota,cumulative=json.loads(period['monitor_stats'])
                else:
                    counts,quota,cumulative=usage.read(self.home,x,period,extended=True)
                if cumulative is not None:
                    totals[owner]=max(totals.get(owner,0),cumulative)
                if quota: quotas.append(quota)
                start=(period['started_at'] or 0)*1000
                end=(period['completed_at'] or 0)*1000
                state=STATES.get(period['status'],'unknown')
                span=dict(start=start,end=end,state=state,last=start,usage=counts)
                p['spans'].append(span)
                placeholders=','.join('?' for _ in ALLOWED)
                # Extract only visible fields. No shell arguments, tool output, prompts or reasoning.
                for item in log.execute(f"""SELECT item_type,created_at_ms,started_at_ms,completed_at_ms,
                       json_extract(item_json,'$.status') st,
                       CASE WHEN item_type in ('mcpToolCall','dynamicToolCall') THEN json_extract(item_json,'$.tool') END toolname,
                       CASE WHEN item_type='webSearch' THEN json_extract(item_json,'$.action.type') END web_op,
                       CASE WHEN item_type='fileChange' THEN json_extract(item_json,'$.changes[0].path') END file,
                       CASE WHEN item_type='commandExecution' THEN substr(json_extract(item_json,'$.command'),1,450) || ' ' || substr(json_extract(item_json,'$.command'),-125) END cmd,
                       CASE WHEN item_type='agentMessage' THEN json_extract(item_json,'$.phase') END phase,
                       CASE WHEN item_type='agentMessage' THEN {"'visible'" if brief else "substr(json_extract(item_json,'$.text'),1,12001)"} END msg,
                       CASE WHEN item_type='subAgentActivity' THEN json_extract(item_json,'$.kind') END action,
                       CASE WHEN item_type='subAgentActivity' THEN json_extract(item_json,'$.agentThreadId') END target
                       FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type IN ({placeholders})
                       ORDER BY rollout_ordinal""",(owner,period['turn_id'],*ALLOWED)):
                    k=item['item_type']
                    a=item['started_at_ms'] or item['created_at_ms'] or start
                    b=item['completed_at_ms'] or 0
                    span['last']=max(span['last'],a,b)
                    if end: span['end']=max(span['end'],b,a)
                    e=dict(at=a,src=owner,dst=None,kind='tool',text='')
                    if k=='subAgentActivity':
                        target=item['target']
                        if not target: continue
                        action=item['action']
                        if action in ('started','completed'):
                            status_marks.setdefault((target,action),[]).append(a)
                        if action not in ('started','interacted'): continue
                        e.update(kind='task' if action=='started' else 'msg',dst=target)
                    elif k=='agentMessage':
                        if item['phase'] not in ('commentary','final_answer') or not item['msg']: continue
                        final=item['phase']=='final_answer'
                        e.update(at=b or a,kind='result' if final else 'progress',
                                 dst=p['parent'] if final else None,text=clean(item['msg'],12000))
                    else:
                        tool=TOOLS[k]
                        if item['toolname'] and re.fullmatch('[A-Za-z0-9_./:-]{1,100}',str(item['toolname'])):
                            tool+=' · '+item['toolname']
                        if k=='commandExecution':
                            # Show the program family, never raw shell text.
                            hit=re.search(r'(?i)(?:^|[\\\s"\x27|/])((?:python3?|node|npm|pnpm|ffmpeg|ffprobe|git|dotnet|cargo|go|pytest|uv|pip|rg|curl|cmake|java|mvn|Get-ChildItem|Get-Content|Get-Item))(?=[\s"\\\x27.]|$)',item['cmd'] or '')
                            tool+=' · '+(hit.group(1) if hit else ('PowerShell' if 'pwsh' in (item['cmd'] or '').lower() else 'Shell'))
                        if item['web_op']:
                            tool={'openPage':'打开网页','findInPage':'页内检索','search':'搜索网页'}.get(item['web_op'],tool)
                        if item['file'] and not brief:
                            tool+=' · '+clean(Path(item['file']).name,80)
                        e.update(text=tool,tool=k,end=b,status=STATES.get(item['st'],'done' if b else 'unknown'))
                    events.append(e)
        for pid,agent in people.items():
            agent['usage']=usage.total(v['usage'] for v in agent['spans'])
            for span in agent['spans']:
                for action,key in [('started','start'),('completed','end')]:
                    for when in status_marks.get((pid,action),[]):
                        if span[key] and abs(span[key]-when)<1000:
                            span[key]=when if key=='start' else max(span[key],when)
                            break
                span['last']=max(span['last'],span['end'],span['start'])
                if span['state']=='live' and (run['end'] or now_ms()-span['last']>900000):
                    span['state']='unknown'
        ordered=sorted(people.values(),key=lambda a:(a['id']!=sid,a['spans'][0]['start']))
        events.sort(key=lambda e:e['at'])
        for e in events:
            if e['kind']=='task' and e['dst'] in people:
                e['text']=people[e['dst']]['note']
        return dict(agents=ordered,events=events,quota=max(quotas,key=lambda x:x['at'],default=None),
                    questions=[] if brief else prompts.questions(log,sid,tid,clean),
                    cumulative=sum(totals.values()) if totals else None,
                    usage=usage.total(a['usage'] for a in ordered),
                    partial=any(not s['usage'] for a in ordered for s in a['spans']))

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass

    def send_data(self,code,body,mime='application/json; charset=utf-8'):
        if not isinstance(body,bytes):
            body=json.dumps(body,ensure_ascii=False,separators=(',',':')).encode()
        self.send_response(code)
        for key,value in [('Content-Type',mime),('Content-Length',str(len(body))),
            ('Cache-Control','no-store'),('Referrer-Policy','no-referrer'),
            ('X-Content-Type-Options','nosniff'),('X-Frame-Options','DENY'),
            ('Content-Security-Policy',"default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")]:
            self.send_header(key,value)
        self.end_headers()
        try: self.wfile.write(body)
        except (ConnectionError,OSError): pass

    def same_origin(self):
        host=f'127.0.0.1:{self.server.server_port}'
        return self.headers.get('Host')==host and self.headers.get('Origin','http://'+host)=='http://'+host

    def authorized(self):
        return secrets.compare_digest(self.headers.get('X-Board-Key','').encode(),self.server.key.encode())

    def do_POST(self):
        # Browser input selects an action, never a filesystem path or a command.
        if not self.same_origin() or not self.authorized():
            return self.send_data(403,{})
        if self.path.startswith('/api/workflow/'):
            self.server.last_seen=time.monotonic()
            return workflow_api.handle(self, SourceError, STATES, clean)
        choices={f'/api/source/{name}':name for name in ('folder','wsl','discover','select')}
        if self.path not in choices or self.headers.get('Content-Length','0')!='0':
            return self.send_data(400,{'error':'请选择有效的数据源。'})
        if not self.server.chooser.acquire(blocking=False):
            return self.send_data(409,{'error':'请先完成已打开的目录选择。'})
        try:
            self.server.last_seen=time.monotonic()
            action=choices[self.path]
            if action=='discover':
                matches,message=source_search.search(self.server.reader.home)
                self.server.candidates={secrets.token_urlsafe(18):(path,label) for path,label in matches}
                self.server.search_time=time.monotonic()
                return self.send_data(200,dict(message=message,matches=[
                    dict(id=key,path=str(path),summary=label)
                    for key,(path,label) in self.server.candidates.items()]))
            if action=='select':
                entry=self.server.candidates.get(self.headers.get('X-Board-Candidate'))
                if entry is None or time.monotonic()-self.server.search_time>300:
                    return self.send_data(400,{'error':'候选目录已失效，请重新查找。'})
                directory=folder_picker.normalize(entry[0])
            else:
                directory=folder_picker.choose(action)
            if directory is None:
                return self.send_data(200,{'cancelled':True})
            code=self.server.register(directory)
            return self.send_data(200,{'source':code})
        except folder_picker.PickerError as exc:
            return self.send_data(400,{'error':str(exc)})
        except OSError:
            return self.send_data(400,{'error':'数据目录不可用，请重新选择。'})
        finally:
            self.server.chooser.release()

    def do_GET(self):
        if not self.same_origin():
            return self.send_data(403,{})
        url=urlsplit(self.path)
        assets={'/':('index.html','text/html'),'/app.js':('app.js','text/javascript'),'/app.css':('app.css','text/css')}
        if url.path in assets:
            file,mime=assets[url.path]
            return self.send_data(200,(HERE/file).read_bytes(),mime+'; charset=utf-8')
        if url.path not in ('/api/live','/api/source/location'):
            return self.send_data(404,{})
        if not self.authorized():
            return self.send_data(403,{'error':'此链接已失效，请重新打开看板程序，使用自动打开的新页面。'})
        self.server.last_seen=time.monotonic()
        source=self.headers.get('X-Board-Source','')
        reader=self.server.sources.get(source) if source else self.server.reader
        if reader is None:
            return self.send_data(409,{'error':'目录选择已失效，请在「数据源」重新选择或恢复启动目录。'})
        if url.path=='/api/source/location':
            # Only an explicit, authenticated reveal requests the local path.
            return self.send_data(200,{'home':str(reader.home.absolute()),
                'database':str(reader.active_database) if reader.active_database else None})
        params=parse_qs(url.query)
        tid=params.get('turn',[''])[0]
        pins=params.get('pins',[''])[0].split(',')[:20]
        auto=params.get('auto',['1'])[0]=='1'
        context=params.get('context',[''])[0][:100]
        when=params.get('compression',[''])[0]
        compression=int(when) if len(when)<=16 and when.isdecimal() else 0
        try:
            response=reader.watch(tid,pins,auto,context=context,compression=compression,
                                  logs=self.headers.get('X-Board-Logs')=='1')
            self.send_data(200,response)
        except SourceError as exc:
            self.send_data(503,exc.info)
        except LookupError:
            self.send_data(404,{'error':'当前轮次不在列表中，请重新选择。'})
        except (sqlite3.Error,OSError) as exc:
            self.send_data(503,read_error(reader.home,exc))

class LocalServer(ThreadingHTTPServer):
    def __init__(self,*args,**kwargs):
        self.chooser=threading.Lock()
        self.candidates={}
        self.search_time=0
        self.sources={}
        self.library=experience_store.Store(experience_store.default_path())
        self.skills_root=HOME / 'skills'
        super().__init__(*args,**kwargs)

    def register(self, directory):
        if directory == self.reader.home:
            return ''
        code=next((k for k,x in self.sources.items() if x.home==directory),None)
        if code:
            return code
        if len(self.sources)>=4:
            self.sources.pop(next(iter(self.sources)))
        code=secrets.token_urlsafe(18)
        self.sources[code]=Reader(directory)
        return code

    # On Windows HTTPServer's SO_REUSEADDR can split traffic (and access
    # keys) between two running boards. Claim one port or fall back to another.
    if os.name=='nt':
        allow_reuse_address=False
        def server_bind(self):
            self.socket.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
            super().server_bind()

def serve(port=None,open_browser=True,home=HOME,turn='',access_key=None,*,desktop=None):
    try:
        http=LocalServer(('127.0.0.1',49172 if port is None else port),Handler)
    except OSError:
        if port is not None: raise
        http=LocalServer(('127.0.0.1',0),Handler)
    with http as server:
        server.key=access_key or secrets.token_urlsafe(24)
        server.reader=Reader(home)
        server.timeout=2
        server.last_seen=time.monotonic()
        url=f'http://127.0.0.1:{server.server_port}/#key={server.key}'
        if turn: url+='&pins='+turn
        if desktop is not None:
            desktop.open(url)
        else:
            print(url,flush=True)
            if open_browser: webbrowser.open(url)
            print('Local monitor. Codex history is read-only. Save and install write locally on request. Ctrl+C to stop. Idle timeout: 90 min.',flush=True)
        try:
            while time.monotonic()-server.last_seen<5400:
                server.handle_request()
                if desktop is not None and desktop.reopen_requested():
                    server.last_seen=time.monotonic()
                    desktop.open(url)
        except KeyboardInterrupt: pass

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--no-open',action='store_true')
    parser.add_argument('--port',type=int)
    parser.add_argument('--home',type=Path,default=HOME)
    parser.add_argument('--pin',default='',help='Initial conversation IDs, comma-separated')
    args=parser.parse_args()
    serve(args.port,not args.no_open,args.home,args.pin)
