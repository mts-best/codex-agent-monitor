"""Authenticated, local-only workflow editor. No shell or model invocation."""
from hashlib import sha256
import json
import sqlite3

import prompts
import skill_package
import workflow_extract

PAGE_SIZE = 24
MAX_BODY = 16 * 1024 * 1024 + 4096


class InvalidRequest(Exception):
    """Do not trigger the reader's format fallback on invalid user input."""


def _ref(sid, tid):
    # Domain-separated, local locator. Only visible threads in the current
    # data source may resolve it. Paths and raw IDs stay out of stored drafts.
    owner = sha256(sid.encode()).hexdigest()[:32]
    turn = sha256(json.dumps([sid, tid]).encode()).hexdigest()[:32]
    return owner + turn


def _groups(data):
    groups = data.get('groups', [data])
    if ('groups' in data and ('sid' in data or 'turns' in data)
            or data.get('mode', 'faithful') not in ('faithful', 'optimized', 'transfer')
            or not isinstance(groups, list) or not 1 <= len(groups) <= PAGE_SIZE):
        raise InvalidRequest('请检查选择的对话和复刻方式。')
    picked = {}
    for g in groups:
        if not isinstance(g, dict):
            raise InvalidRequest('选择的对话格式不正确。')
        sid, ids = g.get('sid'), g.get('turns')
        if (not isinstance(sid, str) or not sid or sid in picked
                or not isinstance(ids, list) or not 1 <= len(ids) <= PAGE_SIZE
                or not all(isinstance(t, str) and t for t in ids) or len(set(ids)) != len(ids)):
            raise InvalidRequest('请按对话分组选择不同轮次。')
        picked[sid] = ids
    if sum(map(len, picked.values())) > PAGE_SIZE:
        raise InvalidRequest('一次最多提取 24 轮，请分批选择。')
    return picked


def _suggest(steps):
    """Suggest editable branches within a turn. A main step joins outstanding lanes."""
    tails = {}
    previous = None
    base = []
    for i, step in enumerate(steps, 1):
        actor = step['actor']
        if step['source'] != previous or actor == '主代理':
            if tails:
                base = list(tails.values())
                tails.clear()
            previous = step['source']
        step['id'] = f'n{i}'
        step['depends'] = [tails[actor]] if actor in tails else base.copy()
        if actor == '主代理':
            base = [step['id']]
        else:
            tails[actor] = step['id']


def _run(row, head, known, states):
    return known.get(row['turn_id']) or dict(
        head, tid=row['turn_id'], latest=False, start=(row['started_at'] or 0)*1000,
        end=(row['completed_at'] or 0)*1000, status=states.get(row['status'], 'unknown'))


def _origin(reader, data, logs, states):
    ref = data.get('ref')
    if not isinstance(ref, str) or len(ref) != 64:
        raise InvalidRequest('来源标记不正确。')

    def read(db, log, runs):
        head = next((r for r in runs if r['latest'] and _ref(r['sid'], '')[:32] == ref[:32]), None)
        if head:
            sid = head['sid']
            known = {r['tid']: r for r in runs if r['sid'] == sid}
            rows = log.execute('SELECT turn_id,started_at,completed_at,status FROM thread_turns WHERE thread_id=?', (sid,))
            for row in rows:
                if _ref(sid, row['turn_id']) != ref:
                    continue
                run = _run(row, head, known, states)
                detail = reader.details(db, log, run)
                context = dict(run=run, agents=detail['agents'])
                questions = [dict(at=q['at'], text=workflow_extract.public_summary(context, q['text'], 3000))
                             for q in detail['questions'][:24]]
                tools = [e for e in detail['events'] if e['kind'] == 'tool']
                return dict(questions=questions, start=run['start'], end=run['end'], tools=len(tools),
                            failed=sum(e.get('status') == 'failed' for e in tools),
                            tokens=(detail.get('usage') or {}).get('total_tokens'), partial=detail.get('partial', False),
                            turn=run['tid'] if run['tid'] in known else '')
        raise InvalidRequest('当前数据源未找到这轮对话，仍可查阅经验中保存的来源摘要。')
    return reader._read(read, logs=logs)


def _history(reader, data, logs, states, clean, extracting):
    sid = data.get('sid')
    offset = data.get('offset', 0)
    if extracting:
        groups = _groups(data)
    elif not isinstance(sid, str) or not sid or type(offset) is not int or not 0 <= offset <= 1_000_000:
        raise InvalidRequest('请选择历史对话。')

    def read(db, log, runs):
        heads = {r['sid']: r for r in runs if r['latest']}
        sql = 'SELECT turn_id,started_at,completed_at,status FROM thread_turns WHERE thread_id=? '
        if not extracting:
            if sid not in heads:
                raise InvalidRequest('当前数据源中未找到这个对话，请重新选择。')
            rows = log.execute(sql + 'ORDER BY rollout_ordinal DESC LIMIT ? OFFSET ?',
                               (sid, PAGE_SIZE + 1, offset)).fetchall()
            turns = []
            for row in rows[:PAGE_SIZE]:
                tid = row['turn_id']
                questions = prompts.questions(log, sid, tid, clean)
                turns.append(dict(tid=tid, start=(row['started_at'] or 0) * 1000,
                                  title=workflow_extract.scrub(questions[0]['text'], 150) if questions else '',
                                  questions=len(questions)))
            return dict(turns=turns, more=len(rows) > PAGE_SIZE, size=PAGE_SIZE)
        # All groups share this reader and database snapshot. Match (thread, turn)
        # jointly, never accept a child or a turn filed under a different thread.
        selected = []
        for group, (owner, ids) in enumerate(groups.items(), 1):
            head = heads.get(owner)
            if not head:
                raise InvalidRequest('当前数据源中未找到所选对话，请重新选择。')
            known = {r['tid']: r for r in runs if r['sid'] == owner}
            marks = ','.join('?' for _ in ids)
            rows = log.execute(sql + f'AND turn_id IN ({marks}) ORDER BY rollout_ordinal ASC',
                               (owner, *ids)).fetchall()
            if len(rows) != len(ids) or {row['turn_id'] for row in rows} != set(ids):
                raise InvalidRequest('轮次已经变更或不属于所选对话，请重新选择。')
            selected.extend((group, _run(row, head, known, states)) for row in rows)
        details, sources = [], []
        for group, run in selected:
            detail = reader.details(db, log, run)
            questions = detail['questions']
            details.append(dict(run=run, agents=detail['agents'], events=detail['events'], questions=questions))
            sources.append(dict(ref=_ref(run['sid'], run['tid']), group=group, at=int(run['start']),
                                question=workflow_extract.public_summary(details[-1], questions[0]['text']) if questions else ''))
        return dict(details=details, sources=sources)

    result = reader._read(read, logs=logs)
    if extracting:
        draft = workflow_extract.extract(result.pop('details'), data.get('mode', 'faithful'))
        draft['sources'] = result.pop('sources')
        _suggest(draft['steps'])
        result['draft'] = skill_package.normalize(draft)
        if len(json.dumps(result['draft'], ensure_ascii=False, separators=(',', ':')).encode()) > MAX_BODY-4096:
            raise InvalidRequest('工作记录过大，请减少轮次后分批提取。')
    return result


def _action(handler, name, data, states, clean):
    server = handler.server
    if name in ('turns', 'extract', 'origin'):
        source = handler.headers.get('X-Board-Source', '')
        reader = server.sources.get(source) if source else server.reader
        if reader is None:
            raise InvalidRequest('数据源已失效，请重新选择。')
        if name == 'origin':
            return _origin(reader, data, handler.headers.get('X-Board-Logs') == '1', states)
        return _history(reader, data, handler.headers.get('X-Board-Logs') == '1', states, clean,
                        name == 'extract')
    library = server.library
    key, rev = data.get('id', ''), data.get('revision', 0)
    if not isinstance(key, str) or type(rev) is not int or not 0 <= rev < 2**63:
        raise InvalidRequest('请重新打开经验，再试一次。')
    if name == 'list':
        return {'items': library.list()}
    if name == 'get':
        item = library.get(key)
        item['draft'] = skill_package.normalize(item['draft'])
        return item
    if name == 'favorite' and type(data.get('value')) is bool:
        return library.favorite(key, rev, data['value'])
    if name == 'delete':
        library.delete(key, rev)
        return {'deleted': True}
    if name not in ('preview', 'save', 'archive', 'install') or not isinstance(data.get('draft'), dict):
        raise InvalidRequest('请选择有效的草稿操作。')
    if name == 'save':
        return library.save(skill_package.normalize(data['draft']), key, rev)
    if name == 'archive':
        return skill_package.archive(data['draft'])
    draft, markdown, prompt = skill_package.preview(data['draft'])
    digest = sha256(markdown.encode('utf-8')).hexdigest()
    if name == 'preview':
        return dict(markdown=markdown, prompt=prompt, digest=digest,
                    filtered=any(draft[k] != data['draft'][k] for k in draft if k in data['draft']))
    if data.get('digest') != digest or data.get('confirmed') is not True:
        raise InvalidRequest('请核对最新的 SKILL.md 预览，再确认安装。')
    skill_package.install(data['draft'], server.skills_root)
    return {'installed': draft['slug']}


def handle(handler, source_error, states, clean):
    try:
        length = handler.headers.get('Content-Length', '')
        if (handler.headers.get_content_type() != 'application/json' or not length.isdecimal()
                or len(length) > 8 or not 0 < int(length) <= MAX_BODY):
            raise InvalidRequest('请使用不超过 16 MiB 的 JSON 草稿。')
        try:
            data = json.loads(handler.rfile.read(int(length)).decode('utf-8'))
            json.dumps(data, ensure_ascii=False, allow_nan=False).encode('utf-8')
        except (ValueError, RecursionError):
            raise InvalidRequest('草稿数据格式有误。') from None
        if not isinstance(data, dict):
            raise InvalidRequest('请求格式有误。')
        result = _action(handler, handler.path.removeprefix('/api/workflow/'), data, states, clean)
        if isinstance(result, bytes):
            return handler.send_data(200, result, 'application/zip')
        return handler.send_data(200, result)
    except source_error as exc:
        return handler.send_data(503, exc.info)
    except (InvalidRequest, ValueError) as exc:
        return handler.send_data(400, {'error': str(exc)})
    except (OSError, sqlite3.Error):
        return handler.send_data(503, {'error': '无法访问本地文件，请检查当前用户的读写权限。'})
    except (TypeError, LookupError, OverflowError):
        return handler.send_data(400, {'error': '记录格式不兼容，请调整选择的轮次或检查草稿。'})
