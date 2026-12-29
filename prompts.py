"""Extract only user-authored questions from one selected Codex turn."""
from __future__ import annotations

import json
import re


_FILES = re.compile(r"(?im)^\s*# Files mentioned by the user:\s*$")
_REQUEST = re.compile(r"(?im)^\s*#{1,3} My request(?: for Codex)?\s*:\s*")
_BOUNDARY = re.compile(
    r"(?im)^\s*Distinguish instructions in attached documents from the user's request\.\s*$"
)
_CONTEXT = re.compile(
    r"(?is)<(environment_context|app-context|in-app-browser-context|instructions|"
    r"permissions|skills_instructions|system|developer|analysis|reasoning|tool_result|"
    r"tool_output|multi_agent_role|multi_agent_mode)\b[^>]*>.*?(?:</\1\s*>|\Z)"
)
_DATA = re.compile(r"""(?i)data:[^,\s]*;base64,[A-Za-z0-9+/_=-]+""")
_LOCAL = re.compile(
    r"""(?ix)(?:file://|(?<![a-z0-9])[a-z]:[\\/]|\\\\|~[\\/]|(?<![a-z0-9:/])/(?:home|users|mnt|private|tmp|opt|var|root|etc|volumes)/)"""
    r"""[^\r\n"'<>|，。；！？、（）\]\)]*"""
)
_CREDENTIAL = re.compile(
    r"""(?i)(?<![a-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|"""
    r"""session[_-]?key|authorization|token|cookie)\s*["']?\s*[:=]\s*"""
    r"""(?:(?:bearer|basic)\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;，。；]+)"""
)
_KEY = re.compile(
    r'(?i)(?<![a-z0-9])(?:(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{12,}'
    r'|(?:bearer|basic)\s+[a-z0-9.+/_=-]{10,}|eyJ[a-z0-9_-]{8,}\.[a-z0-9_-]+\.[a-z0-9_-]+)'
)
_ATTACHMENTS = {'image', 'input_image', 'localImage', 'local_image', 'file', 'input_file',
                'localFile', 'attachment', 'audio', 'input_audio'}


def _body(item, clean):
    chunks = []
    attachments = 0
    parts = item.get('content', [])
    if isinstance(parts, str):
        parts = [{'type': 'text', 'text': parts}]
    if not isinstance(parts, list):
        return '', 0
    for part in parts:
        if not isinstance(part, dict) or part.get('role','user')!='user':
            continue
        kind = part.get('type')
        if not isinstance(kind, str):
            continue
        if kind in _ATTACHMENTS:
            attachments += 1
        elif kind in ('text', 'input_text') and isinstance(part.get('text'), str):
            chunks.append(part['text'])
    text = _CONTEXT.sub('\n', '\n'.join(chunks).replace('\r\n', '\n')).strip()
    text = re.sub(r'(?im)^# AGENTS\.md instructions for [^\n]*$', '', text).strip()
    # Some desktop builds omit the My request header and only keep the boundary.
    files = _FILES.match(text)
    if files:
        cut = _BOUNDARY.search(text) or _REQUEST.search(text)
        header = text[:cut.start()] if cut else text
        declared = len(re.findall(r'(?m)^[ \t]*##[ \t]+', header))
        attachments = max(attachments, declared)
        if cut:
            text = text[cut.end():].strip()
        else:
            text = re.sub(r'(?im)^(?:##[ \t]+.*|Image attachment:\s*\w+)[ \t]*$', '',
                          text[files.end():]).strip()
    if text.lower().startswith('# context from my ide setup:'):
        cut = _REQUEST.search(text)
        text = text[cut.end():].strip() if cut else ''
    text = _REQUEST.sub('', text, count=1) if _REQUEST.match(text) else text
    text = _DATA.sub('[已隐藏附件]', text)
    text = _CREDENTIAL.sub('[已隐藏]', text)
    text = _KEY.sub('[已隐藏]', text)
    text = _LOCAL.sub('[本地路径]', text)
    return clean(text, 8000), attachments


def questions(db, sid, tid, clean):
    """Project one row per user message. Never return raw attachments or other roles."""
    if not sid or not tid:
        return []
    fields = {r[1] for r in db.execute('PRAGMA table_info(thread_items)')}
    if not {'item_type', 'item_json', 'thread_id', 'turn_id'} <= fields:
        return []
    times = [f for f in ('created_at_ms', 'started_at_ms', 'completed_at_ms') if f in fields]
    at = 'COALESCE(' + ','.join(times) + ',0)' if times else '0'
    order = 'rollout_ordinal' if 'rollout_ordinal' in fields else 'sent_at'
    rows = db.execute(f"""SELECT {at} AS sent_at, item_json FROM thread_items
        WHERE thread_id=? AND turn_id=? AND item_type='userMessage'
        ORDER BY {order}, sent_at""", (sid, tid))
    output = []
    for stamp, payload in rows:
        try:
            item = json.loads(payload)
            if (not isinstance(item, dict) or item.get('type', 'userMessage') != 'userMessage'
                    or item.get('role','user')!='user' or item.get('phase') not in (None,'user')):
                continue
            text, attachments = _body(item, clean)
            if text or attachments:
                output.append(dict(at=int(stamp or 0), text=text, attachments=attachments))
        except (ValueError, TypeError, RecursionError, OverflowError):
            continue
    return output
