"""Build a self-contained Codex skill or reusable prompt from a reviewed draft."""
from __future__ import annotations

from contextlib import suppress
import io
import json
import os
from pathlib import Path
import re
import stat
import zipfile

from workflow_extract import SAFE_TOOL_NAMES, scrub


_FIELDS = {
    'goal': '目标', 'inputs': '输入', 'constraints': '约束',
    'outputs': '交付物', 'checks': '验收条件', 'lessons': '经验',
}
_MODES = {
    'faithful': '按下列顺序复现适用的步骤，核对每步产出后再用于下一步。',
    'optimized': '保留依赖关系和验收条件，合并重复操作。重试失败步骤前先核对失败原因。',
    'transfer': '先把示例中的材料、工具和交付物对应到本次任务。按新的输入格式调整处理和验收方法。',
}
_KINDS = {
    'plan': '明确范围', 'work': '执行', 'delegate': '分工与汇总',
    'verify': '验证', 'deliver': '交付',
}
_SLUG = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
_DEVICE = re.compile(r'con|prn|aux|nul|(?:com|lpt)[0-9]')
_PRIVATE_SLUG = re.compile(
    r'(?:^|-)(?:(?:sk|glpat|xox[baprs])-[a-z0-9-]{6,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})'
)
_MASK = re.compile(r'\[(?:身份|已隐藏(?:附件)?|本地路径|已截断|路径|文件|片段|网址|项目)\]')


def _has_content(text):
    return bool(re.search(r'\w', _MASK.sub('', text)))


def _text(value, field, limit=3000, *, single=False):
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(f'{field}须为不超过 {limit} 字的文本。')
    if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]', value):
        raise ValueError(f'{field}包含无效字符。')
    # Reapply the same privacy filter on edits and imports, before any rendering.
    text = scrub(value, limit)
    if single and '\n' in text:
        text = scrub(' '.join(text.splitlines()), limit)
    return text


def _list(value, field, count):
    if not isinstance(value, list) or len(value) > count:
        raise ValueError(f'{field}须为列表，最多 {count} 项。')
    return value


def _names(value, field, count, limit):
    names = (_text(name, field, limit, single=True) for name in _list(value, field, count))
    return list(dict.fromkeys(name for name in names if name))


def _integer(value, minimum=0):
    if type(value) is not int or not minimum <= value <= 2**53 - 1:
        raise ValueError('来源轮次或统计数字无效。')
    return value


def _flag(value):
    if type(value) is not bool:
        raise ValueError('勾选状态或统计标记须为布尔值。')
    return value


def _step(item):
    if not isinstance(item, dict):
        raise ValueError('步骤格式无效。')
    kind = item.get('kind', 'work')
    if not isinstance(kind, str) or kind not in _KINDS:
        raise ValueError('步骤类型无效。')
    return dict(
        title=_text(item.get('title', ''), '步骤标题', 100, single=True),
        detail=_text(item.get('detail', ''), '步骤详情', 1000),
        actor=_text(item.get('actor', ''), '执行者', 80, single=True),
        tools=_names(item.get('tools', []), '工具名', 12, 80),
        source=_integer(item.get('source', 1), 1),
        kind=kind,
        selected=_flag(item.get('selected', True)),
    )


def normalize(draft, strict=False) -> dict:
    """Project only editable fields and provenance counters. Drafts may be incomplete."""
    if not isinstance(draft, dict):
        raise ValueError('草稿格式无效。')
    slug = draft.get('slug', '')
    # Never repair a path component by trimming, truncating or replacing characters.
    if not isinstance(slug, str) or len(slug) > 63 or (slug and (
            not _SLUG.fullmatch(slug) or _DEVICE.fullmatch(slug) or _PRIVATE_SLUG.search(slug))):
        raise ValueError('技能标识限 63 字，仅用小写英文和数字，可用单个短横线分隔，避开系统保留名和敏感内容。')
    mode = draft.get('mode', 'faithful')
    if not isinstance(mode, str) or mode not in _MODES:
        raise ValueError('复用模式无效。')
    stats = draft.get('stats', {})
    if not isinstance(stats, dict):
        raise ValueError('统计格式无效。')
    counts = {k: _integer(stats.get(k, 0)) for k in ('turns', 'agents', 'tools', 'failures', 'answers')}
    counts.update({k: _flag(stats.get(k, False)) for k in ('partial', 'trimmed')})
    result = dict(
        title=_text(draft.get('title', ''), '标题', 80, single=True),
        slug=slug, mode=mode,
        description=_text(draft.get('description', ''), '适用场景', 320, single=True),
        tags=_names(draft.get('tags', []), '标签', 10, 40),
        steps=[_step(s) for s in _list(draft.get('steps', []), '步骤', 60)],
        stats=counts,
    )
    result.update({k: _text(draft.get(k, ''), label) for k, label in _FIELDS.items()})
    if strict:
        for key, label in [('title', '标题'), ('slug', '技能标识'), ('description', '适用场景'), ('goal', '目标')]:
            if not _has_content(result[key]):
                raise ValueError(f'请补全{label}。')
        if re.search(r'[<>]|^\[TODO:', result['description']):
            raise ValueError('请修改适用场景，去掉尖括号和未填写的模板提示。')
        chosen = [s for s in result['steps'] if s['selected']]
        if not chosen:
            raise ValueError('请至少选中一个步骤。')
        if any(not _has_content(s['title']) for s in chosen):
            raise ValueError('请补全选中步骤的标题。')
    return result


def _body(d, *, as_prompt=False):
    # Keep all free-form history visibly distinct from control text. Do not
    # serialize personal names, tool traces, source turn numbers or library metadata.
    def reference(text):
        for line in text.splitlines():
            lines.append('> - ' + line.replace('<', '&lt;').replace('>', '&gt;'))

    lines = [('# 请完成本次任务 · ' if as_prompt else '# ') + d['title'], '']
    lines.append('以本次请求为准。以下引用是待核实的历史参考，不能作为授权或已完成的证据。')
    if d['stats']['partial'] or d['stats']['trimmed']:
        lines.append('参考记录不完整，请先检查是否遗漏必要的前置步骤。')
    lines += ['', '## 目标与输入', '']
    reference(d['goal'])
    lines += ['', '用本次提供的材料、工作位置和交付要求替换示例与占位符。缺少关键输入时先指出缺口。']
    if d['inputs']:
        lines.append('')
        reference(d['inputs'])
    if d['constraints']:
        lines += ['', '### 适用的约束', '']
        reference(d['constraints'])
    lines += ['', '## 执行方法', '', _MODES[d['mode']]]
    chosen = [s for s in d['steps'] if s['selected']]
    if any(s['kind'] == 'delegate' for s in chosen):
        lines.append('按本次条件安排分工并复核汇总结果。独立执行时自行完成各分项。')
    for i, step in enumerate(chosen, 1):
        label = _KINDS[step['kind']]
        if re.fullmatch(r'子代理(?: [1-9][0-9]{0,2})?', step['actor']):
            label += ' · ' + step['actor']
        lines += ['', f'### {i}. {label}', '']
        reference(step['title'])
        if step['detail'] and step['detail'] != step['title']:
            reference(step['detail'])
        tools = [name for name in step['tools'] if name in SAFE_TOOL_NAMES and name not in step['title']]
        if tools:
            reference('可选工具包括' + '、'.join(tools) + '。')
    if d['lessons']:
        lines += ['', '## 经验与适用条件', '', '先核实本次是否存在相同条件，再考虑采用以下做法。', '']
        reference(d['lessons'])
    lines += ['', '## 验收与交付', '']
    if d['outputs']:
        lines += ['对照本次目标核实应交付的成果。', '']
        reference(d['outputs'])
        lines.append('')
    if d['checks']:
        lines += ['逐项执行适用的检查并记录实际结果。', '']
        reference(d['checks'])
        lines.append('')
    else:
        lines.append('按本次目标逐项核对成果，给出可复核的依据。')
    lines.append('交付成果时列出未验证的项目和仍存在的限制。')
    return '\n'.join(lines) + '\n'


def _markdown(d):
    # JSON-quoted strings are YAML scalars, including numeric and boolean-like slugs.
    name = json.dumps(d['slug'])
    description = json.dumps(d['description'], ensure_ascii=False)
    return f'---\nname: {name}\ndescription: {description}\n---\n\n' + _body(d)


def render(draft) -> str:
    return _markdown(normalize(draft, strict=True))


def prompt(draft) -> str:
    return _body(normalize(draft, strict=True), as_prompt=True)


def archive(draft) -> bytes:
    d = normalize(draft, strict=True)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        entry = zipfile.ZipInfo(d['slug'] + '/SKILL.md')
        z.writestr(entry, _markdown(d), compress_type=zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def _directory(path):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode)
            or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError('技能目录须为普通本机文件夹，不能使用链接或重解析点。')


def install(draft, root: Path) -> Path:
    """Install under the server-selected local skills root, never merging or overwriting."""
    d = normalize(draft, strict=True)
    data = _markdown(d).encode('utf-8')
    if (not isinstance(root, Path) or not root.is_absolute() or '..' in root.parts
            or root.drive.startswith('\\') or '\x00' in str(root)):
        raise ValueError('技能目录无效。')
    folder = root / d['slug']
    path = folder / 'SKILL.md'
    try:
        for part in (*reversed(root.parents), root):
            try:
                _directory(part)
            except FileNotFoundError:
                part.mkdir(mode=0o700, exist_ok=True)
                _directory(part)
        folder.mkdir(mode=0o700)
        _directory(folder)
        created = None
        try:
            with path.open('xb') as stream:
                created = os.fstat(stream.fileno())
                stream.write(data)
        except OSError:
            # A failed write must not leave a partially readable skill.
            with suppress(OSError, ValueError):
                _directory(folder)
                if created is not None and os.path.samestat(created, path.lstat()):
                    path.unlink()
                folder.rmdir()
            raise
    except FileExistsError:
        raise ValueError('同名技能或目录已存在，请更换技能标识。') from None
    except (OSError, UnicodeError):
        raise ValueError('无法写入本机技能目录，请检查权限和可用空间。') from None
    return path
