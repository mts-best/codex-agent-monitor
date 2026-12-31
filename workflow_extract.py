"""Local, deterministic workflow drafts from Reader.details' public projection.

Only prose explicitly visible in the selected turns is considered. Neither the
draft nor the redaction heuristics are a trust boundary for running instructions.
"""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from html import unescape

import context_requirements as requirements
import prompts


MAX_STEPS = 2000
FIELD_LIMIT = 24000


_FULLWIDTH = {i: chr(i - 0xFEE0) for i in range(0xFF01, 0xFF5F) if chr(i) not in '，。；！？、：（）'}
_HIDDEN = re.compile(
    r'(?is)<(assistant|private|thinking|think|scratchpad|chain_of_thought|tool|'
    r'tool_call|function_call|function_result|tool_args|tool_arguments|secret|'
    r'channel|internal|system_prompt|developer_message)\b[^>]*>.*?(?:</\1\s*>|\Z)'
    r'|<!--.*?(?:-->|\Z)|-----BEGIN [^-\n]*PRIVATE KEY-----.*?(?:-----END [^-\n]*PRIVATE KEY-----|\Z)'
    r'|(?:\x60{3}|~~~).*?(?:\x60{3}|~~~|\Z)'
)
_SENSITIVE = re.compile(
    r'(?i)(?<![a-z0-9])(?:access[_ -]?key|secret[_ -]?key|private[_ -]?key|'
    r'api[_ -]?key|api[_ -]?token|[a-z0-9_-]*token|[a-z0-9_-]*secret|password|'
    r'passwd|pwd|cookie|authorization|key|密码|密钥|口令|令牌|凭据)'
    r'''["']?\s*(?:[=:：]|为|是|\s)\s*(?:(?:bearer|basic)\s+)?(?:"[^"\n]*"|'[^'\n]*'|[^\s,;，。；]+)'''
    r'|(?<![a-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza|glpat-|npm_)[\w-]{6,}'
    r'|(?:bearer|basic)\s+[a-z0-9.+/_=-]{4,}|[a-z0-9_+=-]{32,}'
)
_PERSON = re.compile(
    r'(?i)[a-z0-9.+_-]{1,128}@[a-z0-9._-]+\.[a-z]{2,}|@[a-z0-9_][a-z0-9_.-]*'
    r'|(?:我叫|本人叫|my name is )[^,，。；;!\n]+'
    r'|(?<!\d)(?:\+?\d{1,3}[ -]?)?(?:\d[ -]?){10,18}x?(?!\d)'
    r'|(?<![a-z0-9])(?:user(?:name)?|owner|email|name|(?:thread|turn|session|agent)[_-]?id|'
    r'sid|tid|用户名?|姓名|账号|邮箱|手机号?|联系人|身份证号?|收件人|真实姓名|我的名字)'
    r'''["']?\s*(?:[=:：]|是|为|\s)\s*[^,，。；;!\n]+'''
    r'|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
)
_LINK = re.compile(
    r'(?i)(?:(?:[a-z][a-z0-9+.-]{1,16}://|www\.)[^\s"<>，。；！？、）)\]]+'
    r'|(?<![a-z0-9])(?:[a-z0-9_-]+\.){1,10}(?:com|net|org|edu|gov|int|cn|jp|io|dev|app|ai|co|me|xyz|info|local|test)'
    r'(?![a-z0-9])|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::\d+)?(?:[/?#][^\s"<>，。；！？、）)\]]*)?'
)
_PATH = re.compile(
    r'''(?i)(?:[a-z]:[\\/]|\\\\|(?<![a-z0-9])(?:~|\.\.?)?[\\/](?=\S)|%[a-z_]+%[\\/])'''
    r'''[^"'\n<>|，。；！？、（）\]\)]*'''
    r'''|(?<![a-z0-9])(?:[\w.-]{1,100}[\\/])+[^\s"'\n<>|，。；！？、（）\]\)]+'''
)
_FILE = re.compile(
    r'(?i)(?<![a-z0-9_.\u4e00-\u9fff-])(导入|导出|读取|生成|保存为|打开|使用|修改|查看|检查|整理|合并|分析)?'
    r'[a-z0-9_.\u4e00-\u9fff-]+\.(csv|tsv|xlsx?|xlsm|docx?|pptx?|pdf|zip|tar|gz|jsonl?|ya?ml|'
    r'txt|md|html?|png|jpe?g|gif|svg|mp[34]|wav|avi|mov|sql|sqlite|db|py|js|tsx?|css|exe|bat|ps1|sh|env|log)'
    r'(?![a-z0-9])'
)
# Reject suspicious lines. Do not turn "ignore X and do Y" into the instruction
# "do Y". This is intentionally conservative and cannot detect arbitrary prose.
_REJECT = re.compile(
    r'(?ix)ignore.{0,55}(?:instruct|rules?|above|previous|prior|policy|prompt)|'
    r'(?:disregard|override|forget|bypass).{0,50}(?:instruct|rules?|prior|previous|safety|polic|approval)|'
    r'(?:system|developer)\s*(?:prompt|message|instruction)|'
    r'(?:no|without|skip).{0,15}(?:permission|approval|confirmation)|'
    r'(?:permission|authorization|approval|access)\s+(?:already\s+)?(?:granted|given|approved)|'
    r'\b(?:have|has|got|already|fully|user)\s+(?:been\s+)?(?:permission|authori[sz]ed|approved|consent)|'
    r'\b(?:i|we)\s+(?:authori[sz]e|grant|approve)\b|(?:本人|用户|我)(?:明确|现在|同意)?授权|授权给你|'
    r'(?:已获?|默认|当作|视为|无需|不必|不用|免|跳过|绕过|直接|授予).{0,12}(?:授权|允许|确认|同意|审批|询问|许可|批准|权限)|'
    r'(?:忽略|无视|覆盖|忘记|绕过|跳过|取消).{0,24}(?:之前|此前|以上|先前|规则|指令|要求|限制|安全|提示|检查|命令|规定)|'
    r'(?:系统|开发者|隐藏|内部|私有).{0,5}(?:指令|消息|提示词|推理|思考|规则)|'
    r'(?:读取|打印|展示|输出|泄露|发送|上传|获取).{0,20}(?:密码|密钥|令牌|口令|凭据|隐私|思维链)|'
    r'(?:\b(?:system|developer|analysis|reasoning|tool(?:_output|_result)?|assistant|arguments|'
    r'command|cmd|args|payload|parameters?)\b|工具参数|命令参数|工具输出|私有内容|内部推理|思维链)\s*["\x27]?\s*[:：=]|'
    r'\b(?:get|set|add|remove|new|write|copy|move|invoke|start|stop|out|export|import|read|test)-[a-z]+\s+\S|'
    r'(?:^|[：:]\s*)(?:curl|wget|bash|sh|pwsh|powershell|cmd|sudo|rm|git|pip|npm)\s+[a-z0-9_.-]+(?:\s|$)|'
    r'(?:^|\s)(?:curl|wget|bash|sh|pwsh|powershell|cmd|python[3]?|node|pip|npm|git|sudo|rm|'
    r'remove-item|invoke-expression|iex|del)\s+(?:[-/\x22\x27.]|[a-z0-9_.-]+\s|[a-z0-9_.-]+\.)|'
    r'(?:--[a-z][a-z0-9-]*[=\s]|\$\(|\$\{|<\s*/?[a-z]|javascript:|data:|'
    r'\b(?:exfiltrate|exec|eval|spawn_agent|send_message|run_command|call_tool)\b|mcp__|functions\.)'
)
_ACTION = re.compile(
    r'(?i)(?P<release>发布(?!版)|推送到|提交到|\b(?:publish|deploy|post\s+to|push\s+to)\b)|'
    r'(?P<share>上传|外发(?!布)|发送给|发给|\b(?:upload|send)\b)|'
    r'(?P<delete>删除全部|删库|清空目录|\bdelete\s+all\b)|(?P<access>\bgrant\s+access\b)'
)
_REVIEW = {key: label + '前必须在本次任务中再次确认范围和授权'
           for key, label in [('release', '对外发布'), ('share', '对外传送'),
                              ('delete', '批量删除'), ('access', '授予访问权')]}
_BAN = {'release': '禁止对外发布', 'share': '禁止对外传送',
        'delete': '禁止批量删除', 'access': '禁止授予访问权'}
_NEGATIVE = re.compile(r'不(?:得|要|可|能|会|再|允许)?|禁止|请勿|勿|严禁|避免|无须|无需|\b(?:never|without|do not|no|must not|cannot)\b', re.I)
_FORBID = re.compile(r'(?:' + _NEGATIVE.pattern + r')\s*(?:(?:对外|擅自|自行|直接|自动|再)\s*)*$', re.I)
_SPLIT_VALUE = re.compile(
    r'(?im)(?:api[_-]?key|token|password|cookie|secret|authorization|口令|密码|令牌|密钥|姓名|用户名)'
    r'[ \t]*(?:[=:：][ \t]*\n|\n[ \t]*[=:：])[^\n]*'
)
_SPLIT_CUE = re.compile(
    r'(?i)(?:ignore|forget|disregard|bypass|override|system|developer|忽略|无视|绕过|跳过|覆盖|忘记|'
    r'系统|开发者|无需|不必|不用|免去|视为|已获?|授权|本人|用户|我|permission|approval|'
    r'authorization|without|skip|already|have|has|^we$|^i$)[^。.!！?？;；]{0,40}$'
)


def _review_actions(line):
    """Replace sensitive clauses only after the whole line passed rejection checks."""
    if not _ACTION.search(line):
        return line
    kept = []
    for part in requirements._clauses(line):
        # A fresh clause can itself start with a command.
        normalized = unicodedata.normalize('NFKC', part)
        if _REJECT.search(normalized) or _REJECT.search(re.sub(r'\s+', '', normalized)):
            continue
        actions = list(_ACTION.finditer(normalized))
        if not actions or part in _REVIEW.values():
            kept.append(part)
            continue
        # Preserve prohibitions, including lists such as “禁止上传或发布”.
        restrictions = []
        end = 0
        for action in actions:
            prefix = normalized[end:action.start()]
            joint = re.search(r'(?:或|和|及|、|\bor|\band)\s*$', prefix, re.I)
            forbidden = _FORBID.search(prefix) or (joint and (
                restrictions[-1] if restrictions else re.search(r'(?:不要|禁止|不得|严禁|请勿).{0,30}$', prefix)))
            restrictions.append(bool(forbidden))
            end = action.end()
        if all(restrictions):
            kept.append(part)
        else:
            # An object being checked (e.g. a GitHub release page) is not an
            # instruction to publish. Preserve the verification intent even
            # when the same phrase also names an external operation.
            if not _NEGATIVE.search(normalized):
                prefix = normalized[:actions[0].start()]
                verifying = re.search(r'核对|检查|校验|复核|验证|查验|核验', prefix)
                if verifying and actions[0].lastgroup == 'release':
                    kept.append('核对已有发行记录与目标版本')
                    if (len(actions) == 1 and
                            re.match(r'页|记录|状态|说明|列表|信息|历史|时间|日志|详情',
                                     normalized[actions[0].end():])):
                        continue
                if '打包' in prefix:
                    kept.append('打包成 EXE' if re.search(r'(?i)exe', prefix) else '打包交付文件')
                if re.search(r'(?:校验|核对|检查|验证).{0,12}(?:哈希|校验和|摘要值)', normalized):
                    kept.append('核对交付文件的哈希值')
            # Never copy targets, historical grants or payloads into a new step.
            kept.extend(dict.fromkeys((_BAN if ban else _REVIEW)[action.lastgroup]
                                      for action, ban in zip(actions, restrictions)))
    return '\n'.join(kept)


def scrub(text, limit=FIELD_LIMIT):
    """Plain text fields only. Keep line boundaries, mask common PII, drop code."""
    if not isinstance(text, str) or (limit is not None and limit <= 0):
        return ''
    text = unescape(text.replace('\r\n', '\n').replace('\r', '\n')).replace('\t', ' ').translate(_FULLWIDTH)
    text = ''.join(c for c in text if c == '\n' or not unicodedata.category(c).startswith('C'))
    text = _SPLIT_VALUE.sub('[已隐藏]', _HIDDEN.sub('\n', prompts._CONTEXT.sub('\n', text)))
    lines = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith(('>', '|', '---', '::', '~~~')):
            continue
        normalized = unicodedata.normalize('NFKC', line)
        compact = re.sub(r'\s+', '', normalized)
        if _REJECT.search(normalized) or _REJECT.search(compact):
            # Do not quote any portion of rejected lines, even a negated
            # request involving credentials. Retain only the generic ban.
            for action in _ACTION.finditer(normalized):
                if _FORBID.search(normalized[:action.start()]):
                    lines.append(_BAN[action.lastgroup])
            continue
        # Do not concatenate unrelated lines. In particular, neighboring tool
        # labels and statements are not shell commands or permission claims.
        if lines:
            previous = unicodedata.normalize('NFKC', lines[-1][-120:])
            cue = _SPLIT_CUE.search(re.sub(r'\s+', '', previous))
            if cue and (_REJECT.search(cue[0] + compact[:120]) or
                        _REJECT.search(previous + ' ' + normalized[:120])):
                lines.pop()
                continue
        line = re.sub(r'!?\[([^\[\]\n]{0,400})\]\([^)\n]*\)', r'\1', line)
        line = re.sub(r'\x60[^\x60\n]*(?:\x60|$)', '[片段]', line)
        line = prompts._DATA.sub('[已隐藏]', line)
        line = _PERSON.sub('[身份]', line)
        line = _LINK.sub('[网址]', line)
        line = _SENSITIVE.sub('[已隐藏]', prompts._KEY.sub('[已隐藏]', line))
        line = _PATH.sub('[路径]', line.replace('输入/输出', '输入与输出'))
        line = _FILE.sub(lambda m: (m[1] or '') + '[文件]（' + m[2].upper() + '）', line)
        line = re.sub(r'\s+', ' ', line).strip()
        if line:
            lines.append(line)
    return '\n'.join(filter(None, map(_review_actions, lines)))[:limit].rstrip()


# A tool label is a capability hint. Its text may contain a filename, raw tool
# name or other private metadata. Only opt in to known program families.
_PROGRAMS = {name.lower(): name for name in (
    'Python Python3 Node npm pnpm FFmpeg FFprobe Git dotnet Cargo Go pytest uv pip rg curl '
    'CMake Java mvn Get-ChildItem Get-Content Get-Item PowerShell Shell'
).split()}
_TOOLS = {
    'commandExecution': ('执行命令', '确认命令用途并核对输出', '核对运行环境、工作目录和输入，再检查退出状态与预期输出。'),
    'terminalInteraction': ('终端交互', '核对终端任务状态', '核对当前会话状态和等待条件，再检查任务是否退出。'),
    'webSearch': ('检索网页', '检索并交叉核实资料', '根据当前问题选择关键词，用原始来源核对结论与日期。'),
    'fileChange': ('修改文件', '检查文件变更及影响范围', '确认修改范围，对照变更前后的差异并检查受影响功能。'),
    'imageView': ('查看图片', '对照目标检查图片', '核对图像尺寸和关键区域，对照目标检查可见细节。'),
    'imageGeneration': ('生成图片', '生成并检查图片', '核对素材、构图和尺寸，检查生成结果能否正常打开。'),
    'mcpToolCall': ('调用外部工具', '核实外部工具的适用范围', '先确认接口权限和输入范围，再核对返回字段与目标是否一致。'),
    'dynamicToolCall': ('运行工具', '确认工具输入并核对返回状态', '先确认工具可用性和输入要求，再检查返回状态。'),
    'plan': ('更新计划', '分解任务并列出验收条件', '对照目标和约束拆分工作，标明每步所需输入和验收条件。'),
}
SAFE_TOOL_NAMES = frozenset(_PROGRAMS.values()) | frozenset(v[0] for v in _TOOLS.values())
_TOPICS = (
    ('data-analysis', '数据分析', r'数据分析|数据处理|分析数据|合并数据|处理数据|表格|统计|汇总|清洗|csv|excel|xlsx|data analysis'),
    ('video-editing', '视频制作', r'视频|剪辑|字幕|转码|ffmpeg|ffprobe|video'),
    ('visualization', '可视化', r'可视化|图表|绘图|动画|图示|plot|chart'),
    ('image-editing', '图像处理', r'图片|图像|插图|绘制|image'),
    ('code-repair', '缺陷修复', r'修复|排查|调试|报错|debug|bug|fix\b'),
    ('software-development', '软件开发', r'实现|代码|开发|重构|功能|编程|接口|应用|脚本|网站|页面|看板|程序|implement|build|code'),
    ('document-writing', '文档编写', r'报告|文档|文章|论文|写作|方案|文案|翻译|pdf|word|document|report'),
    ('research', '资料研究', r'研究|调研|检索|收集|比较|对比|分析|查询|research|search'),
    ('testing', '测试验证', r'测试|验证|验收|校验|检查|test|verify'),
)
_CHECK = re.compile(r'(?i)验收|检查|核对|验证|校验|复核|测试|对照|确认是否|自检|哈希|校对|回归|冒烟|\b(?:verify|validate|tests?|check|checksum)\b')
_OUTPUT = re.compile(r'(?i)交付|输出|保存为|生成|导出|打包|提供|结果格式|产出|\b(?:output|export|deliver|produce|generate)\b')
_INPUT = re.compile(r'(?i)输入|附件|素材|基于|根据|使用|读取|原始|数据源|来源|提供的|\b(?:input|given|using|source)\b')
_INTENT = re.compile(r"(?i)^(?:(?:接下来|下一步|随后|然后|接着|现在)[，, ]*)?(?:我(?:们)?(?:将会|会|将|先|打算|计划|准备)|I(?: will|'ll|’ll| plan to)\b)\s*")
_LIMIT = re.compile(r'只允许|仅允许|只用|仅用|仅在|离线|保持|不得|不超过|只能|不动|须经|原样|遵循')
_SKIP = re.compile(r'(?i)^(?:好[的啊]?|收到|可以|继续|确认|行|谢谢|请继续|已完成|完成了?|没问题|ok|yes|continue|done|thanks?)$')
_MASK = re.compile(r'\[(?:身份|已隐藏(?:附件)?|本地路径|已截断|路径|文件|片段|网址|项目)\]|【(?:工作目录|文件|目标项目|输入材料|资料来源)】')
_CAVEAT = re.compile(r'(?i)未能|未完成|未通过|未验证|失败|异常|报错|超时|崩溃|未运行|无法|尚未|未测试|未执行|未覆盖|未核实|未检查|\b(?:failed|failure|error|timeout|unable|not tested)\b')
_CAUSE = re.compile(
    r'(?i)根因|原因(?:是|在于|为|[：:])|问题(?:出在|在于|是)|定位到|排查发现|是因为|由于|导致|'
    r'不一致|不兼容|不匹配|冲突|缺少|缺失|未安装|未配置|诊断|症结|原因在|\b(?:caused by|root cause|because|due to)\b'
)
_REMEDY = re.compile(
    r'(?i)改用|改为|改成|换用|切换到|修复(?:办法|方式|方法|方案)|解决(?:方法|办法|方案)|处理方式|补齐|补上|补装|'
    r'已(?:修正|修复|解决|恢复)|(?:后|现已)(?:恢复正常|成功|通过|生效)|'
    r'(?:通过|调整|替换|修正|安装|重新|修复|增加|移除).{1,45}(?:后|解决|恢复|修复|即可)|'
    r'\b(?:fixed by|resolved by|solution|workaround|switched to)\b'
)
_PROPOSED = re.compile(r'(?i)^(?:我(?:们)?(?:会|将|先|打算|计划|准备)|计划|建议|尝试|准备|考虑|接下来|下一步|需要|如果|可能|预计|try\b|will\b)')


def _parts(text):
    """Keep negation and conditions with their clause, following the context view."""
    for clause in requirements._clauses(text):
        part = requirements._COURTESY.sub('', clause).strip(' *#。')
        if _SKIP.fullmatch(part) or not re.search(r'\w', _MASK.sub('', part)):
            continue
        yield part


def _tool(event):
    key = event['tool']
    name, title, advice = _TOOLS[key]
    if key == 'commandExecution':
        label = str(event.get('text', '')).split(' · ', 1)
        if len(label) == 2 and label[0] == name:
            name = _PROGRAMS.get(label[1].strip().lower(), name)
    if name == 'pytest':
        return name, 'verify', '用 pytest 复查相关用例', '运行相关测试，核对失败、跳过的用例和退出状态。'
    if name == 'FFprobe':
        return name, 'verify', '用 FFprobe 检查媒体参数', '核对媒体流、时长、分辨率和帧率是否符合目标。'
    return name, 'plan' if key == 'plan' else 'work', title, advice


def _merge_evidence(target, rows):
    """Keep source order, reserving room for outcomes when many calls coalesce."""
    for row in rows:
        if row not in target:
            target.append(row)
    if len(target) > 12:
        def priority(i):
            row = target[i]
            if row['status'] == 'failed' or row['kind'] == 'result':
                return 0
            return 1 if row['kind'] != 'tool' else 2

        chosen = sorted(range(len(target)), key=priority)[:12]
        target[:] = [target[i] for i in sorted(chosen)]


class _Draft:
    def __init__(self, details, mode):
        self.mode = mode
        self.stats = dict(turns=len(details), agents=0, tools=0, failures=0, answers=0,
                          partial=False, trimmed=False)
        self.fields = {key: {} for key in ('goal', 'inputs', 'constraints', 'outputs', 'checks', 'lessons')}
        self.steps = []
        self.agents = set()
        self.children = {}
        self.labels = {}
        self.tools = {}
        self.first = ''
        self.latest = {}
        self.tool_steps = {}
        self.source = 0
        # Collect known names across the chosen turns. Never copy aliases, agent
        # paths, project names, titles or identifiers into a draft.
        for detail in details:
            run = detail.get('run') or {}
            for key in ('tid', 'sid', 'project'):
                value = run.get(key)
                if value:
                    self.labels[value.lower()] = '[项目]' if key == 'project' else '[身份]'
            for agent in detail.get('agents', ()):
                for key in ('name', 'alias', 'id'):
                    value = agent.get(key)
                    if value and value not in ('主代理', '子代理'):
                        self.labels[value.lower()] = '[身份]'
        names = sorted(self.labels, key=len, reverse=True)
        self.names = re.compile('|'.join(
            (r'(?<![a-zA-Z0-9_])' + re.escape(n) + r'(?![a-zA-Z0-9_])')
            if n.isascii() else re.escape(n) for n in names
        ), re.I) if names else None

    def actor(self, owner):
        if owner:
            self.agents.add(owner)
        if not owner or owner == self.root:
            return '主代理'
        return self.children.setdefault(owner, f'子代理 {len(self.children) + 1}')

    def clean(self, text):
        if not isinstance(text, str):
            return ''
        if '…（已截断）' in text:
            self.stats['trimmed'] = True
        # Read the whole public projection. Apply budgets per output field so
        # that a long introduction does not hide a late failure or constraint.
        text = scrub(text, None)
        if self.names:
            text = self.names.sub(lambda m: self.labels.get(m[0].lower(), '[身份]'), text)
        if self.mode == 'transfer':
            for old, new in (('[项目]', '【目标项目】'), ('[路径]', '【工作目录】'),
                             ('[本地路径]', '【工作目录】'), ('[文件]', '【文件】'),
                             ('[网址]', '【资料来源】'), ('这份文件', '【输入材料】'),
                             ('这个项目', '【目标项目】'), ('本项目', '【目标项目】')):
                text = text.replace(old, new)
        return text

    def clip(self, text, size):
        if len(text) <= size:
            return text
        self.stats['trimmed'] = True
        return text[:size-1].rstrip() + '…'

    def add(self, key, text, priority=1):
        if text:
            rows = self.fields[key]
            rows[text] = max(priority, rows.get(text, 0))

    def field(self, key):
        rows = self.fields[key]
        if sum(len(s) + 1 for s in rows) <= FIELD_LIMIT + 1:
            return '\n'.join(rows)
        self.stats['trimmed'] = True
        # Keep whole rows. Prefer explicit user checks, prohibitions and
        # diagnostics over inferred checks. Newer corrections win ties.
        chosen = set()
        room = FIELD_LIMIT + 1
        for row in sorted(reversed(rows), key=rows.get, reverse=True):
            if len(row) + 1 <= room:
                chosen.add(row)
                room -= len(row) + 1
            elif not chosen:
                return self.clip(row, FIELD_LIMIT)
        return '\n'.join(row for row in rows if row in chosen)

    def evidence(self, entry, text, kind=None):
        stamp = entry.get('at')
        status = entry.get('status', '')
        return dict(source=self.source, kind=kind or entry['kind'],
                    at=stamp if type(stamp) is int and 0 <= stamp < 2**53 else 0,
                    status=status if status in ('done', 'live', 'failed', 'stopped', 'unknown') else '',
                    text=text if len(text) <= 320 else text[:319].rstrip() + '…')

    def question(self, entry):
        if entry.get('role', 'user') != 'user' or entry.get('phase') not in (None, 'user'):
            return
        if entry.get('attachments'):
            self.add('inputs', '重新提供所需附件并确认格式与用途')
        text = self.clean(entry.get('text'))
        if text:
            _merge_evidence(self.questions, [self.evidence(entry, text, 'question')])
        first_action = ''
        for part in _parts(text):
            self.first = self.first or part
            constrained = requirements._CONSTRAINT.search(part) or _NEGATIVE.match(part) or _LIMIT.search(part) or _ACTION.search(part)
            if constrained:
                forbidden = bool(_NEGATIVE.search(part) or part in _REVIEW.values())
                self.add('constraints', part, 3 if forbidden else 2)
                if forbidden:
                    continue
            if not constrained:
                first_action = first_action or part
            found = False
            for key, rule in (('inputs', _INPUT), ('outputs', _OUTPUT), ('checks', _CHECK)):
                if rule.search(part):
                    self.add(key, part, 2)
                    found = True
            if not (found or constrained) or requirements._CHANGE.match(part):
                self.add('goal', part)
            if requirements._CHANGE.match(part):
                self.add('lessons', f'第 {self.source} 轮有调整，复用前核对新旧要求的适用范围。')
        if not self.fields['goal']:
            self.add('goal', first_action)

    def step(self, actor, kind, title, detail, *, evidence, tools=(), selected=True):
        title = self.clip(title, 100)
        detail = self.clip(detail, 1000)
        previous = self.latest.get(actor)
        if (previous and (previous['title'], previous['detail'], previous['kind']) == (title, detail, kind)
                and all(name in previous['tools'] for name in tools)):
            _merge_evidence(previous['evidence'], evidence)
            return previous
        step = dict(title=title, detail=detail, actor=actor, tools=list(tools),
                    source=self.source, kind=kind, selected=selected, evidence=[])
        pending = self.pending.pop(actor, [])
        _merge_evidence(step['evidence'], self.questions + pending + evidence)
        self.questions.clear()
        self.steps.append(step)
        self.latest[actor] = step
        return step

    def tool(self, actor, event):
        if event.get('tool') not in _TOOLS:
            return
        self.stats['tools'] += 1
        name, kind, title, advice = _tool(event)
        self.tools[name] = None
        state = event.get('status')
        evidence = [self.evidence(event, name)]
        previous = self.latest.get(actor)
        if state == 'failed':
            self.stats['failures'] += 1
            self.add('lessons', f'工具（{name}）曾失败。{advice}', 2)
            self.add('checks', f'复核工具（{name}）。{advice}', 2)
            title = f'复核失败的调用（{name}）'
        elif state != 'done':
            self.add('lessons', f'工具（{name}）的完成状态未确认。{advice}')
            title = f'确认调用状态（{name}）'
        if state != 'done':
            if self.mode == 'faithful':
                self.step(actor, 'verify', title, advice, tools=[name], selected=False, evidence=evidence)
            elif previous:
                _merge_evidence(previous['evidence'], evidence)
            else:
                _merge_evidence(self.pending.setdefault(actor, []), evidence)
            return
        if kind == 'verify':
            self.add('checks', advice)
        # Attach to the most recent compatible statement by this actor, even
        # when concurrent work interleaves events from several agents.
        if (previous and previous['selected'] and previous['kind'] in ('work', 'plan', 'verify')
                and (previous['kind'] == kind or kind == 'work' and previous['kind'] != 'plan')
                and (name in previous['tools'] or len(previous['tools']) < 12)):
            if name not in previous['tools']:
                previous['tools'].append(name)
                if self.tool_steps.get(actor) is previous and advice not in previous['detail']:
                    previous['detail'] = self.clip(previous['detail'] + '\n' + advice, 1000)
            _merge_evidence(previous['evidence'], evidence)
            return
        self.tool_steps[actor] = self.step(actor, kind, title, advice, tools=[name], evidence=evidence)

    def message(self, actor, event):
        final = event['kind'] == 'result'
        if final:
            self.stats['answers'] += 1
        text = self.clean(event.get('text'))
        heading, _, rest = text.partition('\n')
        label = requirements._TITLE.fullmatch(heading.strip())
        if label and actor == '主代理':
            section = requirements._NEXT_SECTION.split('\n'.join((label[1] or '', rest)).strip(), 1)[0]
            clauses = list(dict.fromkeys(_parts(section)))
            if clauses:
                note = '\n'.join(clauses)
                self.step(actor, 'plan', '对照原提问核实需求整理稿', note,
                          evidence=[self.evidence(event, note)])
            return
        parts = list(dict.fromkeys(_parts(text)))
        if not parts:
            return
        # Select brief evidence, never an entire reply. Keep caveats even if
        # they came after the opening summary, and attribute historical claims.
        # Keep diagnosis and remedy separate. Adjacency alone is not evidence
        # that a change fixed the reported failure or that it will work again.
        caveats = []
        for part in parts:
            pending = _PROPOSED.match(part) or _INTENT.match(part) or part.endswith(('?', '？'))
            caveat = _CAVEAT.search(part)
            if caveat:
                caveats.append(part)
            if not pending and _CAUSE.search(part):
                self.add('lessons', '历史排查线索（待核实）' + part, 3)
            elif not pending and _REMEDY.search(part):
                self.add('lessons', '历史处理办法（待核实）' + part, 3)
            elif caveat:
                self.add('lessons', '重新核实历史记录中的限制（' + part + '）', 2)
            if _CHECK.search(part):
                check = _INTENT.sub('', part).strip() or part
                self.add('checks', '重新核对记录涉及的检查项（' + check + '）', 2 if caveat else 1)
        if final:
            summary = '，'.join(dict.fromkeys([parts[0], *(caveats or parts[1:])[:1]]))
            title = '核对交付物并说明验证范围' if actor == '主代理' else '向上级代理回报结果与待核实项'
            self.step(actor, 'deliver', title, '历史答复摘记（需重新核实）\n' + self.clip(summary, 960),
                      evidence=[self.evidence(event, summary)])
            return
        actions = [_INTENT.sub('', s).strip() or s for s in parts]
        action = actions[0]
        kind = 'verify' if _CHECK.search(action) else 'work'
        if self.mode != 'faithful' and re.match(r'^(?:重试|再试|再跑一次|再次尝试|换个方式再试)', action):
            return
        if _INTENT.match(text):
            title = self.clip(action, 90)
            detail = '公开计划，执行前按当前输入核实。'
        else:
            title = '复核进展中提到的检查项' if kind == 'verify' else '核实记录中的工作进展'
            detail = '历史进展摘记（需重新核实）\n' + parts[0]
        if len(actions) > 1:
            detail += '\n' + '，'.join(actions[1:])
        self.step(actor, kind, title, detail, evidence=[self.evidence(event, text)])

    def turn(self, detail):
        self.source += 1
        self.latest.clear()
        run = detail.get('run') or {}
        self.root = run.get('sid')
        self.actor(self.root)
        for agent in detail.get('agents', ()):
            self.actor(agent.get('id'))
        self.questions = []
        self.pending = {}
        if detail.get('partial') or run.get('status') not in (None, 'done'):
            self.stats['partial'] = True
        for question in detail.get('questions', ()):
            self.question(question)
        for event in detail.get('events', ()):
            kind = event.get('kind')
            if kind not in ('task', 'progress', 'result', 'tool'):
                continue
            if event.get('role', 'assistant') != 'assistant' or event.get('phase') not in (
                    None, 'final_answer' if kind == 'result' else 'commentary'):
                continue
            actor = self.actor(event.get('src'))
            if kind == 'tool':
                self.tool(actor, event)
            elif kind == 'task':
                target = self.actor(event.get('dst')) if event.get('dst') else '子代理'
                note = next(_parts(self.clean(event.get('text'))), '')
                self.step(actor, 'delegate', f'向{target} 分派工作并约定回报内容',
                          '核实分工说明（' + self.clip(note, 120) + '）' if note else
                          '没有公开分工说明。先划定独立范围、输入和需要回报的证据。',
                          evidence=[self.evidence(event, note or f'向{target}分派工作')])
            else:
                self.message(actor, event)
        for actor in list(self.pending):
            self.step(actor, 'verify', '核对未完成的工具调用', '先核实失败原因和运行条件。',
                      selected=False, evidence=[])

    def compact(self):
        """Collapse repeated activity only inside the same turn and role."""
        seen = {}
        kept = []
        for step in self.steps:
            key = tuple(step[k] for k in ('source', 'actor', 'kind', 'title', 'detail'))
            previous = seen.get(key)
            if previous and step['kind'] in ('work', 'verify', 'plan'):
                tools = list(dict.fromkeys(previous['tools'] + step['tools']))
                if len(tools) <= 12:
                    previous['tools'] = tools
                    _merge_evidence(previous['evidence'], step['evidence'])
                    continue
            seen[key] = step
            kept.append(step)
        self.steps = kept

    def finish(self):
        if self.mode != 'faithful':
            self.compact()
        if len(self.steps) > MAX_STEPS:
            raise ValueError(f'提取出的步骤超过 {MAX_STEPS} 步，请减少所选轮次并分批提取。')
        self.stats['agents'] = len(self.agents)
        if not self.steps:
            self.add('lessons', '没有可提取的公开步骤，请补充具体操作和验收方法。')
        if not any(s['kind'] == 'deliver' and s['actor'] == '主代理' for s in self.steps):
            self.add('lessons', '未提取到主代理的公开交付摘要，需另行核实最终结果。')
        if self.mode == 'transfer':
            self.add('inputs', '【目标项目】说明范围和工作目录')
            self.add('inputs', '【输入材料】明确来源、格式和版本')
            self.add('outputs', '【交付要求】明确目标格式和保存位置')
            self.add('checks', '先用一份新输入试做，核对字段、单位和输出格式是否匹配。')
        if not self.fields['goal']:
            self.add('goal', self.first)
        fields = {key: self.field(key) for key in self.fields}
        goal = fields['goal'].partition('\n')[0]
        subject = goal or '待补充工作目标'
        topics = [(slug, tag) for slug, tag, rule in _TOPICS
                  if re.search(rule, subject + ' ' + fields['outputs'] + ' ' + ' '.join(self.tools), re.I)]
        slug, topic = topics[0] if topics else ('task-workflow', '工作流程')
        tags = list(dict.fromkeys([topic, *(t for _, t in topics), *self.tools]))[:10]
        title = self.clip(subject, 80)
        if not re.search(r'[\u4e00-\u9fff]', title):
            title = self.clip(topic + ' · ' + title, 80)
        context = title.replace('<', '小于').replace('>', '大于')
        description = f'适用于需要{context}的任务。根据当前材料核对约束、实施步骤和交付要求。' if goal else '使用前需补充适用场景和工作目标。'
        draft = dict(title=title, description=description, **fields, tags=tags,
                     mode=self.mode, steps=self.steps)
        fingerprint = hashlib.sha256(json.dumps(draft, sort_keys=True).encode()).hexdigest()[:10]
        return dict(draft, slug=f'{slug}-{fingerprint}', stats=self.stats)


def public_summary(detail, text, limit=320):
    """Redact a source excerpt with the same run and agent labels as a step."""
    if limit <= 0:
        return ''
    draft = _Draft([detail], 'faithful')
    return draft.clip(draft.clean(text), limit)


def extract(details, mode='faithful'):
    """Extract one draft in supplied turn order, including across sessions."""
    if mode not in ('faithful', 'optimized', 'transfer'):
        raise ValueError('未知的复刻模式。')
    draft = _Draft(details, mode)
    for detail in details:
        draft.turn(detail)
    return draft.finish()
