"""Synthetic public-message fixtures only. Never access Codex session files."""
import json
import sqlite3
import unittest

import board
from context_requirements import compare


class RequirementsTests(unittest.TestCase):
    def setUp(self):
        self.log = sqlite3.connect(':memory:')
        self.addCleanup(self.log.close)
        self.log.row_factory = sqlite3.Row
        self.log.execute('''CREATE TABLE thread_items(
            thread_id,turn_id,item_type,item_json,created_at_ms,started_at_ms,rollout_ordinal)''')

    def add(self, body, *, kind='userMessage', at=1, sid='parent', tid='one', **kwargs):
        item = {'type': kind, 'content' if kind == 'userMessage' else 'text': body, **kwargs}
        self.log.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)',
                         (sid, tid, kind, json.dumps(item), at, at or 7, at or 7))

    def compare(self, turns=('one',), sid='parent', child=False):
        return compare(self.log, sid, turns, board.clean, is_child=child)

    def test_original_and_local_rules_keep_traceable_sources(self):
        self.add('不要上传记录。改成离线版。导出 CSV。', at=3)
        self.add('请帮我开发看板，支持多对话，不要上传记录。', at=1)
        self.add('什么时候压缩？不要上传记录，不要上传记录。', at=2)
        self.add('导出 CSV。', at=4, tid='two')
        self.add('PRIVATE_OTHER_TURN', tid='ignored')
        self.add('PRIVATE_CHILD', sid='child')
        result = self.compare(('one', 'one', 'two'))
        self.assertEqual([r['at'] for r in result['questions']], [1, 2, 3, 4])
        self.assertEqual(result['questions'][0]['text'], '请帮我开发看板，支持多对话，不要上传记录。')
        by_label = {g['label']: g['items'] for g in result['groups']}
        self.assertEqual(by_label['主要目标'], [dict(text='开发看板', sources=[1])])
        self.assertEqual(by_label['功能与补充'], [dict(text='支持多对话', sources=[1])])
        self.assertEqual(by_label['约束条件'], [dict(text='不要上传记录', sources=[1, 2, 3])])
        self.assertEqual(by_label['待回答问题'], [dict(text='什么时候压缩？', sources=[2])])
        self.assertEqual(by_label['调整说明'], [dict(text='改成离线版', sources=[3])])
        self.assertEqual(by_label['交付与验收'], [dict(text='导出 CSV', sources=[3, 4])])
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertEqual(result['plans'], [])

    def test_real_rewrite_requires_explicit_heading_and_visible_assistant(self):
        for i, title in enumerate(['**需求整理**  ', '## 需求整理', '【需求整理】', '需求整理：']):
            self.add(title + '\r\n- 目标甲\n- 约束乙\n\n## 实施\n不在标题段内',
                     kind='agentMessage', at=i+1, phase='commentary' if i%2 else 'final_answer')
        self.add('**需求整理**：明确交付', at=5, kind='agentMessage', phase='commentary')
        self.add('这是**需求整理**建议', kind='agentMessage', phase='commentary')
        self.add('## 需求整理说明\n说明文字', kind='agentMessage', phase='final_answer')
        self.add('**需求整理**\n- PRIVATE_ANALYSIS', kind='agentMessage', phase='analysis')
        self.add('**需求整理**\n- PRIVATE_ROLE', kind='agentMessage', role='developer', phase='commentary')
        self.add('**需求整理**\n- PRIVATE_PHASE', kind='agentMessage')
        self.add('**需求整理**\n- 用户原话，不是助手稿')
        self.add('**需求整理**\n- PRIVATE_TOOL', kind='commandExecution', phase='commentary')
        result = self.compare()
        self.assertEqual(result['plans'], [
            *[dict(kind='requirements', at=i+1, text='- 目标甲\n- 约束乙') for i in range(4)],
            dict(kind='requirements', at=5, text='明确交付')])
        self.assertNotIn('PRIVATE', json.dumps(result))

    def test_child_does_not_inherit_parent_questions_or_delegation(self):
        self.add('PRIVATE_PARENT')
        self.add('PRIVATE_TASK', sid='child')
        self.add('PRIVATE_TASK', sid='child', kind='subAgentActivity', prompt='PRIVATE')
        self.add('PRIVATE_PLAN', sid='child', kind='plan', phase='analysis')
        self.add('检查兼容性', sid='child', at=2, kind='plan', command='PRIVATE_COMMAND')
        self.add('已完成构建', sid='child', at=3, kind='agentMessage', phase='final_answer')
        self.add('我会检查版本', sid='child', at=4, kind='agentMessage', phase='commentary')
        self.add('## 需求整理\n- 检查版本', sid='child', at=5, kind='agentMessage', phase='commentary')
        result = self.compare(sid='child', child=True)
        self.assertEqual(result, dict(questions=[], groups=[], plans=[
            dict(at=2, kind='plan', text='检查兼容性'),
            dict(at=4, kind='progress', text='我会检查版本'),
            dict(at=5, kind='requirements', text='- 检查版本')]))

    def test_cleaned_attachments_and_no_secret_fields(self):
        self.add([dict(type='text', text='# Files mentioned by the user:\n## PRIVATE.png\n'
                       "# My request:\n<system>PRIVATE</system>请分析这张图"),
                  dict(type='image', url='PRIVATE')], at=None)
        self.add([dict(type='localImage', path='PRIVATE')], at=8)
        self.add('<environment_context>PRIVATE</environment_context>\n'
                 '路径 D:\\PRIVATE\\a\n token=PRIVATE', at=9)
        self.add('PRIVATE', role='developer')
        self.add('PRIVATE', phase='analysis')
        self.add([dict(type='text', text='PRIVATE', role='system')])
        self.add('PRIVATE', type='system')
        self.add('**需求整理**\n- <developer>PRIVATE</developer>查看图片\n'
                 '- password=PRIVATE\n- #key=PRIVATEabcdefghij',
                 kind='agentMessage', phase='commentary')
        result = self.compare()
        self.assertEqual(result['questions'][:2], [
            dict(at=7, text='请分析这张图', attachments=1), dict(at=8, text='', attachments=1)])
        self.assertNotIn('PRIVATE', json.dumps(result))
        self.assertIn('查看图片', result['plans'][0]['text'])
        self.assertFalse(any(2 in i['sources'] for g in result['groups'] for i in g['items']))

    def test_conditions_and_quotes_not_split(self):
        self.add('如果未找到窗口，就不显示额度。请保留“详情，日志”原文。\n'
                 '~~~python\nprint("not a task")\n~~~\n- 处理 3.14 及 v1.2.3')
        result = self.compare()
        text = [i['text'] for g in result['groups'] for i in g['items']]
        self.assertEqual(text, ['如果未找到窗口，就不显示额度', '保留“详情，日志”原文', '处理 3.14 及 v1.2.3'])

    def test_invalid_payload_and_schema(self):
        empty = dict(questions=[], plans=[], groups=[])
        self.log.execute("INSERT INTO thread_items VALUES ('parent','one','userMessage','?',1,1,1)")
        self.add(None, kind='agentMessage', phase='commentary')
        self.assertEqual(self.compare(), empty)
        self.assertEqual(self.compare([]), empty)
        self.log.execute('DROP TABLE thread_items')
        self.assertEqual(self.compare(), empty)
        self.log.execute('CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json)')
        self.log.execute("INSERT INTO thread_items VALUES ('parent','one','userMessage',?)",
                         (json.dumps(dict(content='a')),))
        self.assertEqual(self.compare()['questions'], [dict(at=0, text='a', attachments=0)])


if __name__ == '__main__':
    unittest.main()
