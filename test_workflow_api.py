"""Exercise the actual loopback workflow API with synthetic sessions and temporary outputs."""
from hashlib import sha256
import http.client
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
import zipfile

import board
import test_board
import test_compat


class WorkflowAPITests(unittest.TestCase):
    def setUp(self):
        source = self.source = test_board.ReaderTests()
        self.addCleanup(source.doCleanups)
        source.setUp()
        source.item('root', 'one', 101, 'userMessage',
                    content='请汇总蓝色样本的数量，生成报告。password=PRIVATE_PASSWORD')
        source.item('a', 'work', 111, 'agentMessage', phase='commentary', text='我先核对样本总数。')
        source.item('a', 'work', 112, 'commandExecution', command='python PRIVATE_COMMAND',
                    aggregatedOutput='PRIVATE_OUTPUT', status='completed')
        source.item('a', 'work', 113, 'agentMessage', phase='analysis', text='PRIVATE_REASONING')
        source.item('root', 'one', 159, 'agentMessage', phase='final_answer', text='已生成汇总表。')
        source.item('root', 'two', 201, 'userMessage', content='请再绘制绿色样本的分布图。')
        source.item('root', 'two', 249, 'agentMessage', phase='final_answer', text='已检查图例。')
        source.item('other', 'three', 301, 'userMessage', content='不相关的对话 PRIVATE_OTHER')

        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.library = self.folder / 'library' / 'experiences.sqlite3'
        with (patch.object(board.experience_store, 'default_path', return_value=self.library),
              patch.object(board, 'HOME', self.folder)):
            server = self.server = board.LocalServer(('127.0.0.1', 0), board.Handler)
        self.addCleanup(server.server_close)
        server.reader = source.reader
        server.key = 'test-only'
        self.skills = self.folder / 'skills'
        self.assertEqual(server.skills_root, self.skills)
        worker = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.shutdown)

    def request(self, action, data=None, status=200, *, headers=None, method='POST'):
        fields = {'X-Board-Key': self.server.key, 'Content-Type': 'application/json; charset=utf-8',
                  'Origin': f'http://127.0.0.1:{self.server.server_port}', **(headers or {})}
        body = data if isinstance(data, bytes) else json.dumps({} if data is None else data).encode()
        client = http.client.HTTPConnection(*self.server.server_address, timeout=5)
        try:
            client.request(method, '/api/workflow/' + action, body=body, headers=fields)
            response = client.getresponse()
            raw = response.read()
            self.assertEqual(response.status, status, (action, raw[:200]))
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            self.assertEqual(int(response.getheader('Content-Length')), len(raw))
            if action == 'archive' and status == 200:
                self.assertEqual(response.getheader('Content-Type'), 'application/zip')
                return raw
            self.assertEqual(response.headers.get_content_type(), 'application/json')
            result = json.loads(raw)
            self.assertNotIn('PRIVATE_', str(result))
            self.assertNotIn(self.source.reader.home.name, str(result))
            self.assertNotIn(self.folder.name, str(result))
            if status in (400, 503):
                self.assertTrue(result['error'])
            return result
        finally:
            client.close()

    def test_authentication_origin_route_and_json_guard(self):
        for headers in ({'X-Board-Key': ''}, {'X-Board-Key': 'invalid'},
                        {'Origin': 'http://other.invalid'}, {'Host': 'other.invalid'}):
            with self.subTest(headers=headers):
                self.assertEqual(self.request('save', {'draft': {}}, 403, headers=headers), {})
        self.request('list', status=404, method='GET')
        self.request('unsupported', status=400)
        self.request('save', {'draft': {}}, 400, headers={'Content-Type': 'text/plain'})
        self.request('save', b'{}', 400, headers={'Content-Length': str(board.workflow_api.MAX_BODY + 1)})
        for body in (b'', b'[]', b'{', b'{"draft":{"x":NaN}}', b'{"draft":"\\ud800"}', b'\xff'):
            self.request('save', body, 400)
        self.assertFalse(self.library.parent.exists())
        self.assertFalse(self.skills.exists())

    def test_paging_and_selected_turns_outside_the_live_catalog(self):
        self.source.log.executemany("""INSERT INTO thread_turns VALUES
            ('root',?,NULL,?,?,1000,'completed',?)""",
            [(f'new-{i}', 400 + i, 401 + i, 100 + i) for i in range(24)])
        snapshots = {p: p.read_bytes() for p in self.source.reader.home.glob('*.sqlite')}
        page = self.request('turns', {'sid': 'root'})
        self.assertEqual(page['source']['mode'], 'sqlite')
        self.assertTrue(page['more'])
        self.assertEqual(page['size'], 24)
        self.assertEqual([t['tid'] for t in page['turns']], [f'new-{i}' for i in reversed(range(24))])
        older = self.request('turns', {'sid': 'root', 'offset': page['size']})
        self.assertFalse(older['more'])
        self.assertEqual([t['tid'] for t in older['turns']], ['two', 'one'])
        self.assertEqual(older['turns'][1]['questions'], 1)
        self.assertIn('蓝色样本', older['turns'][1]['title'])
        one = self.request('extract', dict(sid='root', turns=['one']))['draft']
        self.assertIn('蓝色样本', str(one))
        self.assertNotIn('绿色样本', str(one))
        self.assertEqual(one['stats']['turns'], 1)
        self.assertEqual(one['stats']['tools'], 1)
        for mode in ('faithful', 'optimized', 'transfer'):
            with self.subTest(mode=mode):
                data = dict(sid='root', turns=['two', 'one'], mode=mode)
                draft = self.request('extract', data)['draft']
                self.assertEqual(draft['mode'], mode)
                self.assertEqual(draft['stats']['turns'], 2)
                self.assertEqual(draft, self.request('extract', dict(data, turns=['one', 'two']))['draft'])
        self.assertFalse(self.library.exists())
        for path, content in snapshots.items():
            self.assertEqual(path.read_bytes(), content)

    def test_rejects_wrong_session_duplicate_unknown_or_invalid_selection(self):
        for turns in ([], ['one', 'three'], ['one', 'work'], ['one', 'one'], ['unknown'],
                      ['one', 2], [str(i) for i in range(25)], 'one'):
            with self.subTest(turns=turns):
                self.request('extract', dict(sid='root', turns=turns), 400)
        self.request('extract', dict(sid='root', turns=['one'], mode='other'), 400)
        for data in ({}, {'sid': 'missing'}, {'sid': 'a'}, {'sid': 'root', 'offset': True},
                     {'sid': 'root', 'offset': -1}):
            self.request('turns', data, 400)
        self.request('turns', {'sid': 'root'}, 400, headers={'X-Board-Source': 'expired'})
        self.assertIsNone(self.server.reader.index)

    def test_selected_source_and_logs_do_not_mix_snapshots(self):
        root = self.folder / 'other'
        logs = root / 'sessions'
        logs.mkdir(parents=True)
        (logs / 'rollout-example.jsonl').write_bytes(
            test_compat.start() + test_compat.message('核对黄色样本。') +
            test_compat.row(type='task_complete', turn_id='t', second=5))
        token = self.server.register(root)
        headers = {'X-Board-Source': token, 'X-Board-Logs': '1'}
        try:
            page = self.request('turns', {'sid': 'root'}, headers=headers)
            self.assertEqual(page['source']['mode'], 'jsonl')
            self.assertEqual([r['tid'] for r in page['turns']], ['t'])
            self.request('extract', dict(sid='root', turns=['one']), 400, headers=headers)
            report = self.request('extract', dict(sid='root', turns=['t']), headers=headers)
            self.assertIn('黄色样本', str(report['draft']))
            self.assertNotIn('蓝色样本', str(report['draft']))
            self.request('extract', dict(sid='root', turns=['t']), 400)
            self.request('turns', {'sid': 'root'}, 503, headers={'X-Board-Logs': '1'})
        finally:
            index = self.server.sources[token].index
            if index:
                index.db.close()

    def test_edit_favorite_conflicts_and_delete(self):
        self.assertEqual(self.request('list'), {'items': []})
        self.assertFalse(self.library.exists())
        draft = self.request('extract', dict(sid='root', turns=['one']))['draft']
        draft.update(title='样本汇总', raw='PRIVATE_FIELDS', inputs='邮箱=PRIVATE_MAIL')
        row = self.request('save', {'draft': draft})
        self.assertTrue(self.library.is_file())
        ref = dict(id=row['id'], revision=row['revision'])
        self.assertEqual(self.request('get', ref), row)
        self.assertEqual(self.request('list')['items'], [{k: v for k, v in row.items() if k != 'draft'}])
        self.request('favorite', dict(ref, value='true'), 400)
        starred = self.request('favorite', dict(ref, value=True))
        self.assertIs(starred['favorite'], True)
        self.request('save', dict(ref, draft=draft), 400)
        self.request('delete', ref, 400)
        ref.update(revision=starred['revision'])
        edited = self.request('save', dict(ref, draft=dict(draft, title='新标题')))
        self.assertTrue(edited['favorite'])
        self.assertEqual(edited['draft']['title'], '新标题')
        self.assertEqual(self.request('delete', dict(ref, revision=edited['revision'])), {'deleted': True})
        self.request('get', ref, 400)
        self.assertEqual(self.request('list')['items'], [])

    def test_archive_and_install_match_reviewed_markdown(self):
        draft = dict(title='样本汇总', slug='sample-report', goal='核对数量', description='统计样本时使用',
                     steps=[dict(title='核实总数'), dict(title='未选内容', selected=False)])
        data = {'draft': draft}
        preview = self.request('preview', data)
        markdown = preview['markdown'].encode('utf-8')
        self.assertEqual(sha256(markdown).hexdigest(), preview['digest'])
        for field in ('markdown', 'prompt'):
            self.assertIn('核实总数', preview[field])
            self.assertNotIn('未选内容', preview[field])
        with zipfile.ZipFile(io.BytesIO(self.request('archive', data))) as archive:
            self.assertEqual(archive.namelist(), ['sample-report/SKILL.md'])
            self.assertEqual(archive.read('sample-report/SKILL.md'), markdown)
        confirmed = dict(data, digest=preview['digest'], confirmed=True, path=str(self.folder / 'ignored'))
        changed = dict(draft, goal='另一项目标')
        for bad in (data, dict(data, digest=preview['digest']), dict(confirmed, confirmed=1),
                    dict(confirmed, digest='wrong'), dict(confirmed, draft=changed)):
            self.request('install', bad, 400)
        self.assertFalse(self.skills.exists())
        self.assertEqual(self.request('install', confirmed), {'installed': draft['slug']})
        installed = self.skills / 'sample-report' / 'SKILL.md'
        self.assertEqual(installed.read_bytes(), markdown)
        digest = self.request('preview', {'draft': changed})['digest']
        self.request('install', dict(confirmed, draft=changed, digest=digest), 400)
        self.assertEqual(installed.read_bytes(), markdown)
        self.assertFalse((self.folder / 'ignored').exists())
        self.assertFalse(self.library.exists())

    def test_incomplete_draft_is_editable_but_not_exportable(self):
        row = self.request('save', {'draft': {'title': '待补充'}})
        self.assertEqual(row['steps'], 0)
        for action in ('preview', 'archive', 'install'):
            self.request(action, dict(draft=row['draft'], confirmed=True), 400)
        self.request('save', {'draft': {'slug': '../outside'}}, 400)
        self.assertFalse(self.skills.exists())


if __name__ == '__main__':
    unittest.main()
