"""Synthetic rollouts. No conversation files or user databases are opened."""
import json
import unittest

from rollout_events import parse


STAMP = '2025-01-01T00:00:00.123Z'
MS = 1735689600123
SECRET = 'DO_NOT_FORWARD'


def row(source, /, **payload):
    return parse(dict(timestamp=STAMP, ordinal=7, type=source, payload=payload))


def event(typ, **payload):
    return row('event_msg', type=typ, **payload)


def item(typ, **props):
    return event('item_completed', thread_id='child', turn_id='work',
                 started_at_ms=MS-15, completed_at_ms=MS-2,
                 item=dict(type=typ, id='item-1', **props))


class RolloutEventsTests(unittest.TestCase):
    def safe(self, value):
        self.assertNotIn(SECRET, json.dumps(value, ensure_ascii=False))

    def test_meta_prefers_thread_id_and_limits_path_data(self):
        spawn = dict(parent_thread_id='parent', agent_path='/root/worker',
                     agent_nickname='Ada', agent_role=SECRET)
        meta = row('session_meta', id='child', session_id='root', subagent_history_start_ordinal=3,
                   cwd=f'C:\\Users\\{SECRET}\\project\\', base_instructions=SECRET,
                   source={'subagent': {'thread_spawn': spawn}})
        self.safe(meta)
        self.assertEqual((meta['kind'], meta['sid'], meta['parent'], meta['child'], meta['internal']),
                         ('meta', 'child', 'parent', True, False))
        self.assertEqual((meta['project'], meta['alias'], meta['path'], meta['base'], meta['ordinal']),
                         ('project', 'Ada', '/root/worker', 3, 7))
        self.assertFalse(row('session_meta', id='main', cwd='/tmp/name')['child'])
        self.assertTrue(row('session_meta', id='child', parent_thread_id='parent')['child'])
        self.assertIsNone(row('session_meta', session_id='root', parent_thread_id='parent'))
        self.assertTrue(row('session_meta', id='helper', source={'subagent': {'other': SECRET}})['internal'])

    def test_turn_lifecycle_and_invalid_clock(self):
        start = event('task_started', root_turn_id='main-turn', turn_id='child-turn',
                      model_context_window=1000, turn_attribution=SECRET)
        self.assertEqual((start['kind'], start['root'], start['tid'], start['window'], start['at']),
                         ('start', 'main-turn', 'child-turn', 1000, MS))
        self.safe(start)
        self.assertEqual(row('turn_context', turn_id='work', summary=SECRET)['kind'], 'turn')
        done = event('task_complete', last_agent_message=SECRET)
        self.assertEqual(done['status'], 'completed')
        self.safe(done)
        self.assertEqual(event('task_complete', error={'message': SECRET})['status'], 'failed')
        self.assertEqual(event('turn_aborted', reason=SECRET)['status'], 'interrupted')
        self.assertEqual(parse(dict(type='event_msg', timestamp='bad',
                                    payload=dict(type='task_started', started_at=123)))['at'], 123000)
        self.assertEqual(parse(dict(type='compacted', timestamp=MS))['at'], MS)

    def test_completed_messages_and_attachments(self):
        q = item('UserMessage', content=[
            dict(type='text', text='请检查附件。'), dict(type='file', path=SECRET),
            dict(type='reasoning', text=SECRET), dict(type='text', role='developer', text=SECRET)])
        self.safe(q)
        self.assertEqual((q['source'], q['kind'], q['text'], q['attachments']),
                         ('item_completed', 'question', '请检查附件。', 1))
        self.assertEqual((q['sid'], q['tid'], q['id'], q['at'], q['end']),
                         ('child', 'work', 'item-1', MS-15, MS-2))
        a = item('AgentMessage', phase='commentary',
                 content=[dict(type='Text', text='进度'), dict(type='analysis', text=SECRET)])
        self.assertEqual((a['kind'], a['text'], a['phase']), ('answer', '进度', 'commentary'))
        self.safe(a)
        self.assertEqual(item('agentMessage', text='答复', phase='final_answer')['text'], '答复')
        self.assertEqual(event('user_message', message='', images=[SECRET])['attachments'], 1)
        self.assertEqual(event('agent_message', phase='final_answer', message='答复')['text'], '答复')

    def test_rejects_hidden_roles_phases_and_private_correspondence(self):
        for role, phase in [('system', None), ('developer', None), ('tool', None), ('assistant', None),
                            ('assistant', 'analysis'), ('assistant', 'reasoning'), ('user', 'analysis')]:
            self.assertIsNone(row('response_item', type='message', role=role, phase=phase, content=SECRET))
        for extra in (dict(recipient='/root/helper'), dict(channel='analysis'),
                      dict(private=True), dict(visibility='hidden'), dict(delivery='internal')):
            self.assertIsNone(item('AgentMessage', phase='commentary', content=SECRET, **extra))
        self.assertIsNone(item('Reasoning', summary_text=SECRET, raw_content=SECRET))
        self.assertIsNone(event('agent_message', message=SECRET))
        self.assertIsNone(row('response_item', type='agent_message', author='child',
                              recipient='parent', content=SECRET, phase='final_answer'))
        self.assertIsNone(row('response_item', type='reasoning', summary=SECRET))
        self.assertIsNone(event('user_message', message=f'Message Type: NEW_TASK\nPayload: {SECRET}'))
        self.assertIsNone(event('user_message', message=SECRET, provenance={'type': 'hook'}))

    def test_environment_files_and_secrets(self):
        text = (f'# AGENTS.md instructions for {SECRET}\n<INSTRUCTIONS>{SECRET}</INSTRUCTIONS>'
                f'<environment_context>{SECRET}</environment_context>\n'
                f'<subagent_notification>{SECRET}</subagent_notification>\n'
                f'# Files mentioned by the user:\n## {SECRET}\n# My request:\n'
                f'检查文件。\npassword={SECRET}\n#key={SECRET}\nC:\\{SECRET}\\key')
        q = row('response_item', type='message', role='user', content=[dict(type='input_text', text=text)])
        self.safe(q)
        self.assertTrue(q['text'].startswith('检查文件。'))
        self.assertEqual(q['attachments'], 1)
        self.assertIsNone(event('user_message', message=f'# AGENTS.md instructions for X\n{SECRET}'))
        self.assertIsNone(event('user_message', message=f'<turn_aborted>{SECRET}</turn_aborted>'))
        a = row('response_item', type='message', role='assistant', phase='final_answer',
                content=[dict(type='output_text', text=f'完成。<analysis>{SECRET}</analysis>'),
                         dict(type='output_text', text=SECRET, hidden=True)])
        self.assertEqual(a['text'], '完成。')
        self.safe(a)

    def test_mixed_provenance_fails_closed_on_misalignment(self):
        data = dict(type='message', role='user',
                    content=[dict(type='input_text', text=SECRET), dict(type='input_text', text='用户提问')])
        meta = dict(content_item_metadata=[dict(provenance={'type': 'hook'}),
                                           dict(provenance={'type': 'user'})])
        data['internal_chat_message_metadata_passthrough'] = meta
        self.assertEqual(row('response_item', **data)['text'], '用户提问')
        meta['content_item_metadata'].pop()
        self.assertIsNone(row('response_item', **data))

    def test_tools_only_expose_fixed_categories_and_status(self):
        for typ, key in [('CommandExecution', 'commandExecution'), ('McpToolCall', 'mcpToolCall'),
                         ('FileChange', 'fileChange'), ('ImageView', 'imageView'),
                         ('Extension', 'webSearch')]:
            tool = item(typ, command=SECRET, path=SECRET, aggregated_output=SECRET,
                        tool=SECRET, query=SECRET, action=dict(type='search', query=SECRET))
            self.safe(tool)
            self.assertEqual((tool['kind'], tool['tool'], tool['status'], tool['call']),
                             ('tool', key, 'completed', 'item-1'))
        self.assertEqual(item('CommandExecution', exit_code=1)['status'], 'failed')
        self.assertEqual(item('CommandExecution', status=SECRET)['status'], 'unknown')
        call = row('response_item', type='function_call', name='exec_command', call_id='abc',
                   arguments=SECRET, status='completed')
        self.assertEqual((call['call'], call['tool'], call['status']), ('abc', 'commandExecution', 'inProgress'))
        self.safe(call)
        output = row('response_item', type='function_call_output', call_id='abc', output=SECRET)
        self.assertEqual((output['kind'], output['call'], output['status']), ('tool_end', 'abc', 'unknown'))
        self.safe(output)
        custom = row('response_item', type='custom_tool_call', name=SECRET, input=SECRET, call_id='abc')
        self.assertEqual(custom['tool'], 'dynamicToolCall')
        self.safe(custom)
        self.assertEqual(event('exec_command_begin', call_id='abc')['status'], 'inProgress')
        self.assertEqual(event('exec_command_end', call_id='abc', exit_code=1)['status'], 'failed')

    def test_links_and_compaction_are_metadata_only(self):
        for action in ('started', 'interacted', 'completed'):
            link = item('SubAgentActivity', kind=action, agent_thread_id='target', message=SECRET)
            self.assertEqual((link['kind'], link['action'], link['target']), ('link', action, 'target'))
            self.safe(link)
        self.assertIsNone(item('SubAgentActivity', kind=SECRET, agent_thread_id='other'))
        spawn = event('collab_agent_spawn_end', new_thread_id='child', prompt=SECRET)
        self.assertEqual((spawn['target'], spawn['action']), ('child', 'started'))
        self.safe(spawn)
        contact = item('CollabAgentToolCall', receiver_thread_ids=['worker'], tool='send_input',
                       agents_states={'worker': SECRET}, prompt=SECRET)
        self.assertEqual((contact['target'], contact['action']), ('worker', 'interacted'))
        self.safe(contact)
        self.assertIsNone(item('CollabAgentToolCall', receiver_thread_ids=['a', 'b'], tool='wait'))
        for marker in (item('ContextCompaction', summary=SECRET),
                       row('compacted', replacement_history=[SECRET], message=SECRET),
                       event('context_compacted', summary=SECRET)):
            self.assertEqual(marker['kind'], 'compact')
            self.safe(marker)

    def test_usage_and_quota_remain_distinct(self):
        usage = dict(input_tokens=10, output_tokens=2, cached_input_tokens=3, total_tokens=12)
        record = row('token_usage_record', thread_id='owner', turn_id='turn',
                     turn_token_usage=dict(usage, extra=SECRET), thread_token_usage={'total_tokens': 100})
        self.assertEqual((record['usage'], record['cumulative']), (usage, 100))
        self.safe(record)
        self.assertIsNone(row('token_usage_record', turn_token_usage=dict(usage, input_tokens=True)))
        self.assertIsNone(row('token_usage_record', turn_token_usage=dict(usage, total_tokens=-1)))
        context = event('token_count', info=dict(last_token_usage=usage, model_context_window=1000,
                                              total_token_usage={'total_tokens': 100}),
                        rate_limits=dict(limit_id='codex', primary=dict(window_minutes=300,
                                                                    used_percent=25, note=SECRET)))
        self.assertEqual((context['kind'], context['input'], context['window'], context['total'],
                          context['cumulative']), ('context', 10, 1000, 12, 100))
        self.assertEqual(context['quota']['windows'], [dict(used=25, minutes=300, reset=0)])
        self.safe(context)
        zero = event('token_count', info=dict(last_token_usage={'input_tokens': 0, 'total_tokens': 1},
                                             model_context_window=1000))
        self.assertIsNone(zero['input'])
        self.assertIsNone(zero['total'])

    def test_malformed_records(self):
        for record in (None, [], {}, dict(type='event_msg', payload=[]),
                       dict(type='turn_context'), dict(type='response_item', payload={'type': []})):
            self.assertIsNone(parse(record))
        self.assertIsNone(event('item_completed', item={'type': {}}))
        self.assertIsNone(event('user_message', message=[dict(type=[], text=SECRET)]))
        empty = event('token_count', info=[], rate_limits={'limit_id': 'codex', 'primary': []})
        self.assertIsNone(empty['input'])
        self.assertEqual(empty['quota']['windows'], [])
        self.assertIsNone(row('session_meta', id='not a valid id'))


if __name__ == '__main__':
    unittest.main()
