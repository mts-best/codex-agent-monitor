"""Run with python -B -m unittest -v test_board from this directory."""
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from http.server import ThreadingHTTPServer
from unittest.mock import patch

import board
import usage


class LaunchTests(unittest.TestCase):
    def test_existing_board_cannot_share_its_port_with_another_key(self):
        # Simulate both an older script instance and a second new server.
        for server in (ThreadingHTTPServer, board.LocalServer):
            with self.subTest(server=server), server(('127.0.0.1',0),board.Handler) as active:
                with self.assertRaises(OSError):
                    with board.LocalServer(active.server_address,board.Handler):
                        pass

    @unittest.skipUnless(os.name=='nt','Windows launcher')
    def test_second_launch_signals_first_without_creating_another_server(self):
        import windows_main
        with tempfile.TemporaryDirectory() as temp, patch.object(board,'HOME',Path(temp)):
            def first_launch(*,desktop,home):
                self.assertEqual(home,Path(temp))
                self.assertFalse(desktop.reopen_requested())
                windows_main.main()
                self.assertTrue(desktop.reopen_requested())
                self.assertFalse(desktop.reopen_requested())
            with patch.object(board,'serve',side_effect=first_launch) as serve:
                windows_main.main()
                serve.assert_called_once()


def tokens(owner, turn, inputs, cached, outputs):
    return {'type': 'token_usage_record', 'payload': {
        'thread_id': owner, 'turn_id': turn,
        'turn_token_usage': {'input_tokens': inputs, 'cached_input_tokens': cached,
                             'output_tokens': outputs, 'total_tokens': inputs + outputs},
    }}


def count_event(second=0, limit='codex'):
    return {'timestamp': f'2025-01-01T00:00:{second:02d}Z', 'type': 'event_msg', 'payload': {
        'type': 'token_count',
        'info': {'total_token_usage': {'total_tokens': 999999}},
        'rate_limits': {
            'limit_id': limit,
            'primary': {'used_percent': 12.5, 'window_minutes': 300, 'resets_at': 1735707600},
            'secondary': {'used_percent': 0, 'window_minutes': 10080, 'resets_at': 1736294400},
        },
    }}


def jsonl(*records):
    return b''.join((json.dumps(row) + '\n').encode('utf-8') for row in records)


class ReaderTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        self.reader = board.Reader(home)
        for stub in (patch.object(board, 'LABELS', {}),
                     patch.object(board, 'now_ms', return_value=2_000_000)):
            stub.start()
            self.addCleanup(stub.stop)
        state = sqlite3.connect(home / 'state_5.sqlite', isolation_level=None)
        self.state = state
        self.addCleanup(state.close)
        state.executescript("""
            CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT, cwd TEXT,
                updated_at INTEGER, archived INTEGER, agent_path TEXT, agent_nickname TEXT);
            CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
            INSERT INTO threads VALUES
                ('root','First','project',100,0,NULL,NULL),
                ('a',NULL,'project',100,0,'/root/author','Author'),
                ('b',NULL,'project',100,0,'/root/qa','Reviewer'),
                ('other','Second','project',300,0,NULL,NULL),
                ('c',NULL,'project',300,0,'/root/qa','Reviewer');
            INSERT INTO thread_spawn_edges VALUES ('root','a'),('root','b'),('other','c');
        """)
        self.log = sqlite3.connect(home / 'thread_history_1.sqlite', isolation_level=None)
        self.addCleanup(self.log.close)
        self.log.executescript("""
            CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, root_turn_id TEXT,
                started_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
                status TEXT, rollout_ordinal INTEGER);
            CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_type TEXT,
                item_json TEXT, created_at_ms INTEGER, started_at_ms INTEGER,
                completed_at_ms INTEGER, rollout_ordinal INTEGER PRIMARY KEY);
            INSERT INTO thread_turns VALUES
                ('root','one',NULL,100,160,60000,'completed',1),
                ('a','work','one',102,130,28000,'completed',2),
                ('b','review','one',104,150,46000,'completed',3),
                ('root','two',NULL,200,250,50000,'completed',4),
                ('a','follow','two',202,240,38000,'completed',5),
                ('other','three',NULL,300,350,50000,'completed',6),
                ('c','independent','three',302,340,38000,'completed',7);
        """)
        self.item('root', 'one', 102, 'subAgentActivity', kind='started', agentThreadId='a')
        self.item('root', 'one', 104, 'subAgentActivity', kind='started', agentThreadId='b')
        self.item('root', 'two', 202, 'subAgentActivity', kind='interacted', agentThreadId='a')
        self.item('other', 'three', 302, 'subAgentActivity', kind='started', agentThreadId='c')

    def item(self, owner, turn, second, category, **fields):
        self.log.execute(
            'INSERT INTO thread_items VALUES (?,?,?,?,?,NULL,NULL,NULL)',
            (owner, turn, category, json.dumps(fields), second * 1000),
        )

    def test_same_agent_in_two_turns_and_same_nickname_in_two_sessions(self):
        self.item('a', 'work', 120, 'agentMessage', phase='commentary', text='first')
        self.item('a', 'follow', 212, 'agentMessage', phase='commentary', text='second')
        self.item('c', 'independent', 313, 'agentMessage', phase='commentary', text='third')
        self.assertEqual(self.reader.get()['run']['tid'], 'three')
        for turn, agents, message in [
            ('one', {'root', 'a', 'b'}, 'first'),
            ('two', {'root', 'a'}, 'second'),
            ('three', {'other', 'c'}, 'third'),
        ]:
            with self.subTest(turn=turn):
                view = self.reader.get(turn)
                self.assertEqual({p['id'] for p in view['agents']}, agents)
                self.assertEqual([e['text'] for e in view['events'] if e['kind'] == 'progress'],
                                 [message])
        with self.assertRaises(LookupError):
            self.reader.get('missing')

    def test_peer_messages_and_public_results_keep_direction_and_order(self):
        self.item('b', 'review', 142, 'agentMessage', phase='final_answer', text='通过')
        self.item('a', 'work', 114, 'subAgentActivity', kind='interacted', agentThreadId='b')
        self.item('b', 'review', 119, 'subAgentActivity', kind='interacted', agentThreadId='a')
        self.item('a', 'work', 110, 'agentMessage', phase='commentary', text='检查中')
        self.item('root', 'one', 150, 'subAgentActivity', kind='completed', agentThreadId='b')
        events = self.reader.get('one')['events']
        self.assertEqual([(e['kind'], e['src'], e['dst']) for e in events], [
            ('task', 'root', 'a'), ('task', 'root', 'b'), ('progress', 'a', None),
            ('msg', 'a', 'b'), ('msg', 'b', 'a'), ('result', 'b', 'root'),
        ])
        self.assertEqual(events[2]['text'], '检查中')
        self.assertEqual(events[-1]['text'], '通过')

    def test_private_fields_and_credentials_never_reach_the_client(self):
        for kind in ('reasoning', 'userMessage', 'agentMessage', 'commandExecution', 'mcpToolCall'):
            self.item('a', 'work', 108, kind, phase='analysis', text='PRIVATE_TEXT',
                      command='PRIVATE_COMMAND', arguments='PRIVATE_ARGS', result='PRIVATE_RESULT',
                      aggregatedOutput='PRIVATE_OUTPUT', status='completed')
        self.item('b', 'review', 112, 'subAgentActivity', kind='interacted', agentThreadId='a',
                  prompt='PRIVATE_TASK', message='PRIVATE_BODY')
        self.item('a', 'work', 115, 'agentMessage', phase='commentary',
                  text='公开进度 password=PRIVATE_PASSWORD Bearer PRIVATE_AUTHORIZATION '
                       'sk-PRIVATE_API_TOKEN C:/Users/PRIVATE_USER/Documents')
        view = self.reader.get('one')
        payload = json.dumps(view, ensure_ascii=False)
        self.assertNotIn('PRIVATE_', payload)
        self.assertIn('公开进度', payload)
        self.assertIn('[已隐藏]', payload)
        self.assertEqual([e['text'] for e in view['events'] if e['kind'] == 'tool'],
                         [board.TOOLS['commandExecution']+' · Shell', board.TOOLS['mcpToolCall']])

    def test_stale_or_unrecognized_status_is_not_completion(self):
        self.log.execute("UPDATE thread_turns SET completed_at=NULL, status='running' "
                         "WHERE turn_id IN ('one','work')")
        self.log.execute("UPDATE thread_turns SET status='newStatus' WHERE turn_id='review'")
        people = self.reader.get('one')['agents']
        self.assertEqual({p['id']: p['spans'][0]['state'] for p in people},
                         {'root': 'unknown', 'a': 'unknown', 'b': 'unknown'})

    def test_no_delegated_tasks(self):
        self.log.execute('DELETE FROM thread_items')
        view=self.reader.get()
        self.assertEqual(len(view['runs']),3)
        self.assertEqual(view['events'],[])

    def test_cumulative_uses_each_descendant_once_even_on_earlier_turn(self):
        self.state.execute('ALTER TABLE threads ADD COLUMN tokens_used INTEGER')
        self.state.executemany('UPDATE threads SET tokens_used=? WHERE id=?',
                               [(12,'a'),(10,'b'),(15,'root'),(9,'c')])
        view=self.reader.watch('one',['root'],False)
        self.assertEqual(view['boards'][0]['cumulative'],37)
        self.assertEqual(view['detail']['cumulative'],37)

    def test_watch_multiple_threads_without_cross_chat_content(self):
        self.item('a','follow',230,'agentMessage',phase='final_answer',text='one-public-result')
        self.item('c','independent',320,'agentMessage',phase='final_answer',text='other-public-result')
        response=self.reader.watch('two',['root','other'],False)
        self.assertEqual([b['run']['tid'] for b in response['boards']],['two','three'])
        self.assertIn('one-public-result',json.dumps(response))
        self.assertNotIn('other-public-result',json.dumps(response))

    def test_aggregate_thread_usage_and_choose_latest_account_quota(self):
        sessions = self.reader.home / 'sessions'
        sessions.mkdir()
        self.state.execute('ALTER TABLE threads ADD COLUMN rollout_path TEXT')
        self.log.execute('ALTER TABLE thread_turns ADD COLUMN rollout_byte_offset INTEGER DEFAULT 0')
        self.log.execute('ALTER TABLE thread_turns ADD COLUMN rollout_end_byte_offset INTEGER')
        for owner, content in [
            ('root', jsonl(tokens('root', 'one', 100, 80, 20), count_event(2))),
            ('a', jsonl(tokens('a', 'work', 50, 20, 10), count_event(7))),
            ('b', b''),
            ('c', jsonl(tokens('c', 'independent', 900, 800, 90), count_event(9))),
        ]:
            path = sessions / f'{owner}.jsonl'
            path.write_bytes(content)
            self.state.execute('UPDATE threads SET rollout_path=? WHERE id=?', (str(path), owner))
        view = self.reader.get('one')
        self.assertEqual(view['usage'], {'input_tokens': 150, 'cached_input_tokens': 100,
                                         'output_tokens': 30, 'total_tokens': 180})
        self.assertTrue(view['partial'])
        self.assertEqual(view['quota']['at'], 1735689607000)
        agents = {a['id']: a['usage'] for a in view['agents']}
        self.assertEqual(agents['a']['total_tokens'], 60)
        self.assertIsNone(agents['b'])
        self.assertEqual(self.reader.get('three')['usage']['total_tokens'], 990)


class UsageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.path = self.home / 'sessions' / 'test.jsonl'
        self.path.parent.mkdir()

    def read(self, start=0, end=None):
        return usage.read(self.home, {'id': 'a', 'rollout_path': str(self.path)},
                          {'turn_id': 'work', 'rollout_byte_offset': start,
                           'rollout_end_byte_offset': end})

    def test_latest_matching_turn_within_byte_range_only(self):
        earlier = jsonl(count_event(1), tokens('a', 'work', 30, 15, 5))
        selected = jsonl(tokens('a', 'work', 40, 20, 5), tokens('a', 'work', 80, 55, 10),
                         tokens('a', 'other', 100, 0, 5), tokens('b', 'work', 110, 0, 10))
        later = jsonl(tokens('a', 'work', 400, 300, 30), count_event(8))
        self.path.write_bytes(earlier + selected + later)
        counts, quota = self.read(len(earlier), len(earlier + selected))
        self.assertEqual(counts, {'input_tokens': 80, 'cached_input_tokens': 55,
                                  'output_tokens': 10, 'total_tokens': 90})
        self.assertIsNone(quota)

    def test_quota_without_turn_usage_is_not_a_token_total(self):
        self.path.write_bytes(jsonl(count_event(1), count_event(3), count_event(4, 'other')))
        counts, quota = self.read()
        self.assertIsNone(counts)
        self.assertEqual(quota, {'at': 1735689603000, 'windows': [
            {'used': 12.5, 'minutes': 300, 'reset': 1735707600000},
            {'used': 0, 'minutes': 10080, 'reset': 1736294400000},
        ]})

    def test_window_duration_is_independent_of_slot_and_zero_is_valid(self):
        event=count_event()
        limits=event['payload']['rate_limits']
        week,short=limits['secondary'],limits['primary']
        for primary,secondary,expected in [
            (week,None,[(10080,0)]), (None,short,[(300,12.5)]),
            (week,short,[(300,12.5),(10080,0)]),
            (short,short,[(300,12.5)]), (dict(short,used_percent=100),None,[(300,100)]),
        ]:
            with self.subTest(primary=primary,secondary=secondary):
                limits.update(primary=primary,secondary=secondary)
                windows=usage.quota_snapshot(event)['windows']
                self.assertEqual([(w['minutes'],w['used']) for w in windows],expected)

    def test_bad_short_window_preserves_week_and_tokens(self):
        event=count_event(3)
        limits=event['payload']['rate_limits']
        short=limits['primary']
        for invalid in [None, 'bad', dict(short,window_minutes=None), dict(short,used_percent=True),
                        dict(short,used_percent=-1),dict(short,used_percent=101),
                        dict(short,resets_at='bad'),dict(short,window_minutes=300.5)]:
            with self.subTest(invalid=invalid):
                limits['primary']=invalid
                self.path.write_bytes(jsonl(tokens('a','work',10,0,2),count_event(1),event))
                counts,quota=self.read()
                self.assertEqual(counts['total_tokens'],12)
                self.assertEqual([w['minutes'] for w in quota['windows']],[10080])

    def test_latest_snapshot_replaces_missing_limits_and_expires_independently(self):
        both=usage.quota_snapshot(count_event(1))
        now=both['at']
        reset=both['windows'][0]['reset']
        self.assertEqual(len(usage.current_quota([both],reset-1)['windows']),2)
        self.assertEqual([w['minutes'] for w in usage.current_quota([both],reset)['windows']],[10080])
        self.assertIsNone(usage.current_quota([both],both['windows'][1]['reset']))
        newer=count_event(2)
        newer['payload']['rate_limits'].update(primary=None,secondary=None)
        self.path.write_bytes(jsonl(count_event(1),newer))
        _,empty=self.read()
        self.assertIsNone(usage.current_quota([both,empty],now+2000))
        short=dict(minutes=300,used=0,reset=0)
        unstamped=dict(at=now,windows=[short])
        self.assertIsNone(usage.current_quota([unstamped],now+300*60000))

    def test_missing_empty_and_incomplete_records_do_not_report_zero(self):
        self.assertEqual(self.read(), (None, None))
        for data in [b'', b'{"type":"token_usage_record"', jsonl(tokens('a', 'work', 10, -1, 2))]:
            self.path.write_bytes(data)
            self.assertEqual(self.read(), (None, None))
        self.assertIsNone(usage.total([None, None]))
        self.path.write_bytes(jsonl(tokens('a', 'work', 0, 0, 0)))
        self.assertEqual(self.read()[0]['total_tokens'], 0)

    def test_reject_rollouts_outside_session_folder(self):
        self.path = self.home / 'outside.jsonl'
        self.path.write_bytes(jsonl(tokens('a', 'work', 100, 50, 20), count_event()))
        self.assertEqual(self.read(), (None, None))


if __name__ == '__main__':
    unittest.main()
