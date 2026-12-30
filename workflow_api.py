"""Authenticated, local-only workflow editor. No shell or model invocation."""
from hashlib import sha256
import json
import sqlite3

import prompts
import skill_package
import workflow_extract

PAGE_SIZE = 24
MAX_BODY = 2 * 1024 * 1024


class InvalidRequest(Exception):
    """Do not trigger the reader's format fallback on invalid user input."""


def _history(reader, data, logs, states, clean, extracting):
    sid = data.get('sid')
    ids = data.get('turns')
    offset = data.get('offset', 0)
    mode = data.get('mode', 'faithful')
    if not isinstance(sid, str) or not sid or type(offset) is not int or not 0 <= offset <= 1_000_000:
        raise InvalidRequest('请选择历史对话。')
    if extracting and (mode not in ('faithful', 'optimized', 'transfer')
                       or not isinstance(ids, list) or not 1 <= len(ids) <= PAGE_SIZE
                       or not all(isinstance(t, str) and t for t in ids) or len(set(ids)) != len(ids)):
        raise InvalidRequest('请从同一个对话选择 1 至 24 个不同轮次和有效的复刻方式。')

    def read(db, log, runs):
        known = {r['tid']: r for r in runs if r['sid'] == sid}
        head = next((r for r in known.values() if r['latest']), None)
        if not head:
            raise InvalidRequest('当前数据源中未找到这个对话，请重新选择。')
        sql = 'SELECT turn_id,started_at,completed_at,status FROM thread_turns WHERE thread_id=? '
        if not extracting:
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
        marks = ','.join('?' for _ in ids)
        rows = log.execute(sql + f'AND turn_id IN ({marks}) ORDER BY rollout_ordinal ASC',
                           (sid, *ids)).fetchall()
        if len(rows) != len(ids) or {row['turn_id'] for row in rows} != set(ids):
            raise InvalidRequest('轮次已经变更或不属于这个对话，请重新选择。')
        details = []
        for row in rows:
            tid = row['turn_id']
            run = known.get(tid) or dict(head, tid=tid, latest=False, start=(row['started_at'] or 0)*1000,
                                         end=(row['completed_at'] or 0)*1000,
                                         status=states.get(row['status'], 'unknown'))
            # Project the visible evidence only. Reader.partial describes token
            # sampling, not the completeness of the conversation.
            detail = reader.details(db, log, run)
            details.append(dict(run=run, agents=detail['agents'], events=detail['events'],
                                questions=detail['questions']))
        return {'details': details}

    result = reader._read(read, logs=logs)
    if extracting:
        draft = workflow_extract.extract(result.pop('details'), mode)
        result['draft'] = skill_package.normalize(draft)
    return result


def _action(handler, name, data, states, clean):
    server = handler.server
    if name in ('turns', 'extract'):
        source = handler.headers.get('X-Board-Source', '')
        reader = server.sources.get(source) if source else server.reader
        if reader is None:
            raise InvalidRequest('数据源已失效，请重新选择。')
        return _history(reader, data, handler.headers.get('X-Board-Logs') == '1', states, clean,
                        name == 'extract')
    library = server.library
    key, rev = data.get('id', ''), data.get('revision', 0)
    if not isinstance(key, str) or type(rev) is not int or not 0 <= rev < 2**63:
        raise InvalidRequest('请重新打开经验，再试一次。')
    if name == 'list':
        return {'items': library.list()}
    if name == 'get':
        return library.get(key)
    if name == 'favorite' and type(data.get('value')) is bool:
        return library.favorite(key, rev, data['value'])
    if name == 'delete':
        library.delete(key, rev)
        return {'deleted': True}
    if name not in ('preview', 'save', 'archive', 'install') or not isinstance(data.get('draft'), dict):
        raise InvalidRequest('请选择有效的草稿操作。')
    draft = skill_package.normalize(data['draft'], strict=name != 'save')
    if name == 'save':
        return library.save(draft, key, rev)
    if name == 'archive':
        return skill_package.archive(draft)
    markdown = skill_package.render(draft)
    digest = sha256(markdown.encode('utf-8')).hexdigest()
    if name == 'preview':
        return dict(markdown=markdown, prompt=skill_package.prompt(draft), digest=digest,
                    filtered=any(draft[k] != data['draft'][k] for k in draft if k in data['draft']))
    if data.get('digest') != digest or data.get('confirmed') is not True:
        raise InvalidRequest('请核对最新的 SKILL.md 预览，再确认安装。')
    skill_package.install(draft, server.skills_root)
    return {'installed': draft['slug']}


def handle(handler, source_error, states, clean):
    try:
        length = handler.headers.get('Content-Length', '')
        if (handler.headers.get_content_type() != 'application/json' or not length.isdecimal()
                or len(length) > 8 or not 0 < int(length) <= MAX_BODY):
            raise InvalidRequest('请使用小于 2 MiB 的 JSON 草稿。')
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
