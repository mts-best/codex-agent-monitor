"""Compare public questions and explicitly published requirements for one thread."""
from __future__ import annotations

import json
import re
import unicodedata

import prompts


_HIDDEN = re.compile(
    r'(?is)<(system|developer|analysis|reasoning|tool_result|tool_output|'
    r'multi_agent_role|multi_agent_mode)\b[^>]*>.*?(?:</\1\s*>|\Z)'
)
_TITLE = re.compile(
    r'^(?:#{1,6}[ \t]+)?(?:\*\*需求整理[：:]?\*\*|【需求整理】|需求整理)'
    r'(?:[ \t]*[：:][ \t]*(.*))?$'
)
_NEXT_SECTION = re.compile(r'(?m)^[ \t]*(?:#{1,6}[ \t]+|(?:\*\*[^*\n]+\*\*|【[^】\n]+】)[ \t]*$)')
_INTENT = re.compile(
    r"(?i)^(?:(?:接下来|下一步|随后|然后)[，, ]*)?(?:我(?:会|将|先|打算|计划|准备)|"
    r"计划[：:]|(?:本轮|任务)?目标[：:]|I(?: will|'ll|’ll| plan to)\b)"
)
_LIST = re.compile(r'^\s*(?:#{1,6}\s+|[-*+•]\s+|\d+(?:[、)]\s*|\.\s+))')
_COURTESY = re.compile(r'^(?:那就|麻烦你?|请(?!求|问|勿)你?|帮我|我想让你|我希望你|另外[，, ]*|还有)+\s*')
_CONDITION = re.compile(r'(?i)^(?:如果|若|当(?!前)|只要|除非|即使|虽然|不是|在.+(?:时|前|后)|if\b|when\b|unless\b)')
_BOUNDARY = re.compile(
    r'“[^”]*”|「[^」]*」|《[^》]*》|（[^）]*）|\([^)]*\)|"[^"]*"|\x60[^\x60]*\x60|'
    r'(?P<sep>[。；;！!？?，]|,(?=\s)|(?<!\d)\.(?=\s|$))'
)
_QUESTION = re.compile(r'(?i)^(?:如何|怎么|为什么|什么时候|是否|能否|可否|哪些|多少|what\b|how\b|why\b|when\b)')
_CONSTRAINT = re.compile(
    r'(?i)不要|不得|不允许|不能|无需|不需要|禁止|请勿|不再|不显示|不展示|不改|'
    r'必须|限制|最多|至少|仅限|只能|保密|只读|避免|保留原|'
    r'\b(?:must|only|never|without|do not|at most|at least)\b'
)
_DELIVERY = re.compile(
    r'(?i)打包|交付|验收|导出|上传|发布|推送|提交|验证|通过测试|'
    r'\b(?:export|publish|deliver|package|upload|verify|deploy)\b'
)
_CHANGE = re.compile(r'^(?:改成|改为|换成|取消|撤销|更正|纠正|不对|重新|还是用)')


def _published(kind, item, clean):
    """A progress note is never promoted to a rewrite based on its meaning."""
    if item.get('role', 'assistant') != 'assistant' or not isinstance(item.get('text'), str):
        return None
    phase = item.get('phase')
    body, _ = prompts._body({'content': item['text']}, clean)
    heading, _, rest = body.partition('\n')
    match = _TITLE.fullmatch(heading.strip())
    if match and kind == 'agentMessage':
        section = '\n'.join((match[1] or '', rest)).strip()
        return 'requirements', _NEXT_SECTION.split(section, 1)[0].strip()
    if kind == 'plan':
        return 'plan', body
    if phase == 'commentary' and _INTENT.match(body):
        return 'progress', body
    return None


def _clauses(text):
    """Keep conditions and negations attached. Quoted requests stay verbatim."""
    text = re.sub(r'(?ms)^[ \t]*(\x60{3}|~~~).*?(?:^[ \t]*\1[^\n]*|\Z)', '', text)
    for line in text.splitlines():
        line = _LIST.sub('', line).strip()
        if not line or line.startswith(('>', '|', 'http://', 'https://')):
            continue
        start = 0
        for match in _BOUNDARY.finditer(line):
            sep = match['sep']
            if not sep:  # A quotation, code fragment or parenthesized list.
                continue
            part = line[start:match.start()].strip()
            if sep in (',', '，') and _CONDITION.match(part):
                continue
            if part:
                yield part + sep if sep in ('?', '？') else part
            start = match.end()
        if line[start:].strip():
            yield line[start:].strip()


def _group(text, first):
    if _CHANGE.search(text):
        return '调整说明'
    if _QUESTION.match(text) or text.endswith(('?', '？', '吗', '么')):
        return '待回答问题'
    if _CONSTRAINT.search(text):
        return '约束条件'
    if _DELIVERY.search(text):
        return '交付与验收'
    return '主要目标' if first else '功能与补充'


def _organize(questions, clean):
    """Extractive fallback only. Retain references to all repeated requests."""
    groups, seen = {}, {}
    for number, question in enumerate(questions, 1):
        for part in _clauses(question['text']):
            # A polite prefix can be removed only when substantive text remains.
            text = _COURTESY.sub('', part) or part
            key = unicodedata.normalize('NFKC', text).strip(' 。.!！')
            if not key:
                continue
            if key in seen:
                sources = seen[key]['sources']
                if sources[-1] != number:
                    sources.append(number)
                continue
            label = _group(text, '主要目标' not in groups)
            row = dict(text=clean(text, 400), sources=[number])
            groups.setdefault(label, []).append(row)
            seen[key] = row
    return [dict(label=label, items=items) for label, items in groups.items()]


def compare(log, owner, turn_ids, clean, *, is_child=False):
    """Return only the selected owner's questions, derived clauses and public plans."""
    questions, plans = [], []
    result = dict(questions=questions, groups=[], plans=plans)
    if not owner or not turn_ids:
        return result
    fields = {row[1] for row in log.execute('PRAGMA table_info(thread_items)')}
    if not {'thread_id', 'turn_id', 'item_type', 'item_json'} <= fields:
        return result
    times = [c for c in ('created_at_ms', 'started_at_ms', 'completed_at_ms') if c in fields]
    stamp = 'COALESCE(' + ','.join(times) + ',0)' if times else '0'
    order = 'rollout_ordinal' if 'rollout_ordinal' in fields else 'sent_at'

    def scrub(text, limit):
        return clean(_HIDDEN.sub('', text), limit)

    # An apparent userMessage on a child may actually be a delegated instruction.
    # Never substitute the parent's request, a task payload or an inherited prompt.
    for tid in dict.fromkeys(turn_ids):
        if not tid:
            continue
        rows = log.execute(f"""SELECT item_type, {stamp} AS sent_at, item_json
            FROM thread_items WHERE thread_id=? AND turn_id=?
            AND (item_type IN ('plan','agentMessage') OR (item_type='userMessage' AND ?))
            AND CASE WHEN json_valid(item_json) THEN
                CASE item_type
                WHEN 'userMessage' THEN COALESCE(json_extract(item_json,'$.phase'),'user')='user'
                WHEN 'agentMessage' THEN json_extract(item_json,'$.phase') IN ('commentary','final_answer')
                WHEN 'plan' THEN COALESCE(json_extract(item_json,'$.phase'),'plan') IN ('plan','commentary','final_answer')
                END
            END
            ORDER BY {order}, sent_at""", (owner, tid, not is_child))
        for kind, at, payload in rows:
            try:
                item = json.loads(payload)
                if not isinstance(item, dict) or item.get('type', kind) != kind:
                    continue
                if kind == 'userMessage':
                    if item.get('role', 'user') != 'user':
                        continue
                    if isinstance(item.get('content'), list):
                        item['content'] = [p for p in item['content'] if isinstance(p, dict)
                                           and p.get('role', 'user') == 'user']
                    text, attachments = prompts._body(item, scrub)
                    if text or attachments:
                        questions.append(dict(at=int(at or 0), text=text, attachments=attachments))
                else:
                    entry = _published(kind, item, scrub)
                    if entry and entry[1]:
                        plans.append(dict(at=int(at or 0), kind=entry[0], text=entry[1]))
            except (ValueError, TypeError, OverflowError, RecursionError):
                continue
    result['groups'] = _organize(questions, clean)
    return result
