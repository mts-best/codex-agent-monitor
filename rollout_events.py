"""Allowlisted projection of one Codex rollout record, without file or DB access.

The reader owns ordering, thread ownership, inherited history and deduplication.
Never forward an input object, even for seemingly harmless metadata or tools.
"""
from __future__ import annotations

import ntpath
import re
from datetime import datetime

import prompts
import usage


_ID = re.compile(r'[A-Za-z0-9_.:-]{1,192}')
_PATH = re.compile(r'/?[\w.-]+(?:/[\w.-]+)*')
_HIDDEN = re.compile(
    r'(?is)<(subagent_notification|subagent_message|agent_message|turn_aborted|'
    r'system[-_]reminder|developer_message|tool_call|function_call|user_instructions|'
    r'collaboration_mode|model_editable_context|private|hidden|think)\b[^>]*>.*?(?:</\1\s*>|\Z)'
)
_PRIVATE_KEY = re.compile(r'(?s)-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|\Z)')
_SECRET = re.compile(r'(?i)(?:#key=|access[_-]?key\s*[:=]\s*)[\w.-]+')
_INJECTED = re.compile(r'(?im)^[ \t]*(?:Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER)\b|'
                       r'# AGENTS\.md instructions for [^\n]*(?:\n|\Z)(?!\s*<instructions\b))')
_STATES = {
    'in_progress': 'inProgress', 'running': 'inProgress', 'inProgress': 'inProgress',
    'completed': 'completed', 'success': 'completed', 'succeeded': 'completed',
    'failed': 'failed', 'error': 'failed', 'interrupted': 'interrupted',
    'cancelled': 'interrupted', 'canceled': 'interrupted', 'declined': 'interrupted',
}
_TOOLS = {
    'CommandExecution': 'commandExecution', 'McpToolCall': 'mcpToolCall',
    'FileChange': 'fileChange', 'ImageView': 'imageView', 'WebSearch': 'webSearch',
    'ImageGeneration': 'imageGeneration', 'DynamicToolCall': 'dynamicToolCall',
    'Plan': 'plan', 'TerminalInteraction': 'terminalInteraction',
}
_FUNCTIONS = {
    'exec_command': 'commandExecution', 'shell_command': 'commandExecution',
    'shell': 'commandExecution', 'local_shell_call': 'commandExecution',
    'apply_patch': 'fileChange', 'view_image': 'imageView', 'write_stdin': 'terminalInteraction',
    'web_search_call': 'webSearch', 'web_search': 'webSearch', 'web__run': 'webSearch',
    'update_plan': 'plan', 'image_generation_call': 'imageGeneration',
    'image_gen__imagegen': 'imageGeneration',
}
_LIFECYCLE = {
    'exec_command': 'commandExecution', 'mcp_tool_call': 'mcpToolCall',
    'patch_apply': 'fileChange', 'web_search': 'webSearch',
    'image_generation': 'imageGeneration', 'dynamic_tool_call': 'dynamicToolCall',
}
_LINKS = {
    'collab_agent_spawn_end': 'started', 'collab_agent_interaction_end': 'interacted',
    'collab_close_end': 'completed', 'collab_agent_close_end': 'completed',
}
_COLLAB = {
    'spawn_agent': 'started', 'spawnAgent': 'started', 'send_input': 'interacted',
    'sendInput': 'interacted', 'send_message': 'interacted', 'followup_task': 'interacted',
    'close_agent': 'completed', 'closeAgent': 'completed',
}


def _obj(value):
    return value if isinstance(value, dict) else {}


def _id(value):
    return value if isinstance(value, str) and _ID.fullmatch(value) and not prompts._KEY.search(value) else ''


def _number(value):
    return value if type(value) is int and 0 <= value < 2**53 else None


def _stamp(value):
    if type(value) in (int, float) and 0 < value < 253402300800000:
        return round(value * 1000 if value < 10**11 else value)
    if isinstance(value, str) and len(value) <= 50:
        try:
            stamp = datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
            return max(0, round(stamp * 1000))
        except (ValueError, OverflowError, OSError):
            pass
    return 0


def _clean(text, limit):
    text = _SECRET.sub('[已隐藏]', _PRIVATE_KEY.sub('[已隐藏]', text)).strip()
    # JSON escapes may decode to unpaired UTF-16 surrogates, invalid in SQLite.
    text = text.encode('utf-8', 'replace').decode('utf-8')
    return text[:limit] + ('…（已截断）' if len(text) > limit else '')


def _label(value, limit):
    if not isinstance(value, str):
        return ''
    return prompts._body({'content': value}, _clean)[0][:limit]


def _meta(event, data):
    sub = _obj(data.get('source')).get('subagent')
    spawn = _obj(_obj(sub).get('thread_spawn'))
    parent = _id(data.get('parent_thread_id')) or _id(spawn.get('parent_thread_id'))
    path = data.get('agent_path') or spawn.get('agent_path')
    child = bool(sub or parent or path not in (None, '', '/root') or data.get('thread_source') == 'subagent')
    # In child files session_id names the root, never the owner.
    sid = _id(data.get('id')) or event['sid'] or ('' if child else _id(data.get('session_id')))
    if not sid:
        return None
    if not isinstance(path, str) or len(path) > 256 or not _PATH.fullmatch(path) or prompts._KEY.search(path):
        path = ''
    alias = data.get('agent_nickname') or spawn.get('agent_nickname')
    cwd = data.get('cwd')
    project = ntpath.basename(cwd.rstrip('/\\')) if isinstance(cwd, str) else ''
    return dict(event, kind='meta', sid=sid, parent=parent, path=path, child=child,
                internal=bool(sub and not spawn), base=_number(data.get('subagent_history_start_ordinal')),
                alias=_label(alias, 40), project=_label(project, 50), title=_label(data.get('title'), 75))


def _public(data, role):
    """Only explicit public assistant phases are accepted by _message."""
    phases = (None, 'user') if role == 'user' else (None, 'commentary', 'final_answer')
    return (data.get('role', role) == role and data.get('phase') in phases
            and ('provenance' not in data or _obj(data['provenance']).get('type') == role)
            and data.get('channel') in (None, 'user', 'commentary', 'final', 'final_answer')
            and data.get('recipient') in (None, 'all', 'user')
            and data.get('visibility') in (None, 'public', 'visible')
            and data.get('delivery') in (None, 'public', 'user')
            and not any(data.get(k) for k in ('hidden', 'is_hidden', 'private', 'is_private',
                                              'is_visually_hidden_from_conversation')))


def _message(event, data, role):
    if role not in ('user', 'assistant') or not _public(data, role):
        return None
    user = role == 'user'
    phase = data.get('phase')
    if not user and phase not in ('commentary', 'final_answer'):
        return None
    content = data.get('content', data.get('message', data.get('text')))
    if isinstance(content, str):
        content = [{'type': 'text', 'text': content}]
    if not isinstance(content, list):
        return None
    # In current response records, hooks can share a user-role message with
    # actual user input. Origin metadata is positional. Never guess alignment.
    meta = _obj(data.get('internal_chat_message_metadata_passthrough'))
    origins = meta.get('content_item_metadata') if user else None
    if origins is not None and (not isinstance(origins, list) or len(origins) != len(content)):
        return None
    chunks = []
    attachments = 0
    for index, part in enumerate(content):
        if not isinstance(part, dict) or not _public(part, role):
            continue
        if origins is not None:
            origin = _obj(_obj(origins[index]).get('provenance'))
            if origin.get('type') != role:
                continue
        typ = part.get('type')
        if typ in ('text', 'Text', 'input_text' if user else 'output_text'):
            if isinstance(part.get('text'), str):
                chunks.append(part['text'])
        elif user and isinstance(typ, str) and typ in prompts._ATTACHMENTS:
            attachments += 1
    raw = '\n'.join(chunks)
    if len(raw) > 256 * 1024 or _INJECTED.search(raw):
        return None
    clean = _clean if user else lambda text, limit: _clean(text, 12000)
    text, files = prompts._body({'content': _HIDDEN.sub('', raw)}, clean)
    if user:
        images = sum(len(data[k]) for k in ('images', 'local_images') if isinstance(data.get(k), list))
        count = max(attachments, files, images)
        if text or count:
            return dict(event, kind='question', text=text, attachments=count)
    elif text:
        return dict(event, kind='answer', text=text, phase=phase)
    return None


def _status(data, default):
    if data.get('error') or data.get('success') is False:
        return 'failed'
    code = data.get('exit_code')
    if type(code) is int:
        return 'failed' if code else 'completed'
    if data.get('status') is None:
        return default
    return _STATES.get(_id(data['status']), 'unknown')


def _tool(event, data, tool, *, output=False, status='inProgress'):
    call = _id(data.get('call_id')) or event['id']
    if output and not call:
        return None
    return dict(event, kind='tool_end' if output else 'tool', tool=tool, call=call,
                end=event['at'] if output else event['end'], status=status)


def _link(event, data, action, target):
    if action in ('started', 'interacted', 'completed') and _id(target):
        return dict(event, kind='link', action=action, target=target,
                    call=_id(data.get('call_id')) or event['id'])
    return None


def _item(event, data):
    item = _obj(data.get('item'))
    typ = _id(item.get('type'))
    typ = typ[:1].upper() + typ[1:]
    start = _number(data.get('started_at_ms'))
    end = _number(data.get('completed_at_ms')) or event['at']
    event.update(source='item_completed', at=start or end, end=end, id=_id(item.get('id')))
    if typ in ('UserMessage', 'AgentMessage'):
        role = 'user' if typ == 'UserMessage' else 'assistant'
        return _message(event, item, role) if _public(data, role) else None
    if typ == 'ContextCompaction':
        return dict(event, kind='compact')
    if typ == 'SubAgentActivity':
        target = item.get('agent_thread_id') or item.get('agentThreadId')
        return _link(event, item, item.get('kind'), target)
    if typ == 'CollabAgentToolCall':
        targets = item.get('receiver_thread_ids') or item.get('receiverThreadIds')
        if isinstance(targets, list) and len(targets) == 1 and _status(item, 'completed') == 'completed':
            return _link(event, item, _COLLAB.get(_id(item.get('tool'))), targets[0])
        return None
    tool = _TOOLS.get(typ)
    if typ == 'Extension':
        action = _obj(item.get('action')).get('type')
        if (action in ('search', 'openPage', 'findInPage', 'open_page', 'find_in_page')
                or (action == 'other' and 'query' in item)
                or item.get('kind') in ('web_search', 'webSearch', 'web_search_call')):
            tool = 'webSearch'
    if tool:
        return _tool(event, item, tool, status=_status(item, 'completed'))
    return None


def _response(event, data, typ):
    # response_item.agent_message is private agent-to-agent correspondence.
    if typ == 'message':
        return _message(event, data, data.get('role'))
    if typ in ('function_call_output', 'custom_tool_call_output'):
        return _tool(event, data, '', output=True, status=_status(data, 'unknown'))
    if typ in ('local_shell_call', 'web_search_call', 'image_generation_call'):
        return _tool(event, data, _FUNCTIONS[typ], status=_status(data, 'inProgress'))
    if typ in ('function_call', 'custom_tool_call'):
        if data.get('namespace') == 'collaboration':
            return None
        name = _id(data.get('name')).removeprefix('functions.')
        if not name:
            return None
        mcp = name.startswith('mcp__') or _id(data.get('namespace')).startswith('mcp__')
        tool = _FUNCTIONS.get(name, 'mcpToolCall' if mcp else 'dynamicToolCall')
        # A completed request is still awaiting its separate output record.
        status = _status(data, 'inProgress')
        return _tool(event, data, tool, status='inProgress' if status == 'completed' else status)
    return None


def _tokens(event, data):
    turn = _obj(data.get('turn_token_usage'))
    counts = {k: _number(turn.get(k)) for k in usage.FIELDS}
    total = _number(_obj(data.get('thread_token_usage')).get('total_tokens'))
    if None in counts.values():
        if total is None:
            return None
        counts = None
    return dict(event, kind='usage', usage=counts, cumulative=total)


def _context(event, record, data):
    info = _obj(data.get('info'))
    last = _obj(info.get('last_token_usage'))
    used = _number(last.get('input_tokens')) or None
    total = (_number(last.get('total_tokens')) or None) if used else None
    window = _number(info.get('model_context_window')) or None
    cumulative = _number(_obj(info.get('total_token_usage')).get('total_tokens'))
    quota = usage.quota_snapshot(record)
    if used or window or cumulative is not None or quota:
        return dict(event, kind='context', input=used, total=total, window=window,
                    cumulative=cumulative, quota=quota)
    return None


def parse(record: dict) -> dict | None:
    """Return one normalized event or None. Times are Unix ms, absent IDs are ''."""
    if not isinstance(record, dict):
        return None
    source = record.get('type')
    if source not in ('session_meta', 'turn_context', 'response_item', 'event_msg',
                      'token_usage_record', 'compacted'):
        return None
    if source != 'compacted' and not isinstance(record.get('payload'), dict):
        return None
    data = _obj(record.get('payload'))
    typ = _id(data.get('type'))
    at = _stamp(record.get('timestamp')) or _stamp(data.get('timestamp'))
    event = dict(source=source, at=at, end=0, ordinal=_number(record.get('ordinal')),
                 id=_id(data.get('id')), sid=_id(data.get('thread_id')),
                 tid=_id(data.get('turn_id')), root=_id(data.get('root_turn_id')))
    if source == 'session_meta':
        return _meta(event, data)
    if source == 'compacted':
        return dict(event, kind='compact')
    if source == 'turn_context':
        return dict(event, kind='turn', window=_number(data.get('model_context_window')) or None)
    if source == 'token_usage_record':
        return _tokens(event, data)
    if source == 'response_item':
        return _response(event, data, typ)
    if typ == 'item_completed':
        return _item(event, data)
    if typ in ('task_started', 'turn_started'):
        return dict(event, kind='start', at=at or _stamp(data.get('started_at')),
                    window=_number(data.get('model_context_window')) or None)
    if typ in ('task_complete', 'task_completed', 'turn_complete', 'turn_completed',
               'turn_aborted', 'task_aborted', 'task_failed', 'turn_failed'):
        status = 'interrupted' if typ.endswith('_aborted') else (
            'failed' if typ.endswith('_failed') else _status(data, 'completed'))
        return dict(event, kind='end', at=at or _stamp(data.get('completed_at')), status=status)
    if typ in ('user_message', 'agent_message'):
        return _message(event, data, 'user' if typ == 'user_message' else 'assistant')
    if typ == 'token_count':
        return _context(event, record, data)
    if typ == 'context_compacted':
        return dict(event, kind='compact')
    if typ in _LINKS:
        target = data.get('new_thread_id') or data.get('receiver_thread_id') or data.get('agent_thread_id')
        return _link(event, data, _LINKS[typ], target)
    name, _, direction = typ.rpartition('_')
    if name in _LIFECYCLE and direction in ('begin', 'end'):
        output = direction == 'end'
        return _tool(event, data, _LIFECYCLE[name], output=output,
                     status=_status(data, 'completed' if output else 'inProgress'))
    return None
