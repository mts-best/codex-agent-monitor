"""Multi-session provenance through the loopback API, on synthetic data only."""
import io
import json
import unittest
import zipfile

import test_workflow_api


class MultiWorkflowTests(unittest.TestCase):
    def setUp(self):
        # Reuse the temporary server without inheriting or re-running its tests.
        fixture = test_workflow_api.WorkflowAPITests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.request = fixture.request
        self.source = fixture.source
        self.source.state.execute("UPDATE threads SET cwd='PRIVATE_PROJECT' WHERE id='other'")
        self.source.state.execute("UPDATE threads SET agent_nickname='PRIVATE_ALIAS' WHERE id='c'")
        self.source.log.execute(
            "UPDATE thread_items SET item_json=? WHERE thread_id='other' AND item_type='userMessage'",
            (json.dumps(dict(content='整理红色样本，参照 PRIVATE_PROJECT 和 PRIVATE_ALIAS 的记录。token=PRIVATE_TOKEN')),))
        self.source.item('other', 'three', 340, 'agentMessage', phase='final_answer', text='已完成红色样本计数。')
        self.other = dict(sid='other', turns=['three'])
        self.root = dict(sid='root', turns=['two', 'one'])

    def test_group_order_then_turn_order_and_public_origin(self):
        selected = dict(groups=[self.other, self.root])
        d = self.request('extract', selected)['draft']
        self.assertEqual(d['stats']['turns'], 3)
        self.assertEqual([s['group'] for s in d['sources']], [1, 2, 2])
        self.assertEqual([s['at'] for s in d['sources']], [300000, 100000, 200000])
        self.assertIn('[项目]', d['sources'][0]['question'])
        self.assertIn('[身份]', d['sources'][0]['question'])
        self.assertEqual(len({s['ref'] for s in d['sources']}), 3)
        self.assertEqual([s['source'] for s in d['steps'] if s['kind'] == 'deliver'], [1, 2, 3])
        self.assertEqual([s['actor'] for s in d['steps'] if s['kind'] == 'deliver'], ['主代理'] * 3)
        for step in d['steps']:
            self.assertTrue(step['evidence'])
            self.assertEqual({e['source'] for e in step['evidence']}, {step['source']})
        for item, color, tid in zip(d['sources'], ('红色', '蓝色', '绿色'), ('three', 'one', 'two')):
            self.assertRegex(item['ref'], r'^[a-f0-9]{64}$')
            self.assertIn(color, item['question'])
            origin = self.request('origin', dict(ref=item['ref']))
            self.assertEqual(origin['turn'], tid)
            self.assertIn(color, origin['questions'][0]['text'])
            self.assertEqual(origin['start'], item['at'])
            self.assertNotIn('events', origin)
            self.assertNotIn('agents', origin)
        reverse = self.request('extract', dict(groups=[self.root, self.other]))['draft']
        self.assertEqual([s['ref'] for s in reverse['sources']],
                         [d['sources'][i]['ref'] for i in (1, 2, 0)])
        self.assertEqual(self.request('extract', self.root),
                         self.request('extract', dict(groups=[self.root])))

    def test_decline_cross_owner_combinations_and_invalid_references(self):
        for groups in ([], 'invalid', [None], [self.root, self.root],
                       [self.other, dict(sid='root', turns=['three'])],
                       [self.root, dict(sid='other', turns=['one'])],
                       [self.other, dict(sid='a', turns=['work'])],
                       [self.root, dict(sid='other', turns=['three', 'three'])]):
            with self.subTest(groups=groups):
                self.request('extract', dict(groups=groups), 400)
        self.request('extract', dict(self.root, groups=[self.other]), 400)
        d = self.request('extract', dict(groups=[self.other, self.root]))['draft']
        one, two = [s['ref'] for s in d['sources'][:2]]
        for ref in (None, 42, '', '0' * 64, one[:32] + two[32:]):
            self.request('origin', dict(ref=ref), 400)
        self.request('origin', dict(ref=one), 400, headers={'X-Board-Source': 'expired'})
        self.request('origin', dict(ref=one), 403, headers={'X-Board-Key': ''})

    def test_evidence_saved_locally_but_absent_from_exports(self):
        draft = self.request('extract', dict(groups=[self.other, self.root]))['draft']
        draft['sources'][0]['question'] = '仅供本地核对的来源摘要'
        draft['steps'][0]['evidence'][0]['text'] = '仅供本地核对的步骤依据'
        row = self.request('save', dict(draft=draft))
        saved = self.request('get', dict(id=row['id']))['draft']
        self.assertEqual(saved, draft)
        preview = self.request('preview', dict(draft=saved))
        with zipfile.ZipFile(io.BytesIO(self.request('archive', dict(draft=saved)))) as archive:
            self.assertEqual(archive.namelist(), [saved['slug'] + '/SKILL.md'])
            markdown = archive.read(archive.namelist()[0]).decode()
        self.assertEqual(preview['markdown'], markdown)
        for text in (markdown, preview['prompt']):
            self.assertNotIn('仅供本地核对', text)
            for item in saved['sources']:
                self.assertNotIn(item['ref'], text)
            self.assertIn('红色样本', text)
            self.assertIn('绿色样本', text)

    def test_combined_24_turn_limit_and_old_origin_after_catalog_rotation(self):
        ref = self.request('extract', self.root)['draft']['sources'][0]['ref']
        self.source.item('a', 'work', 114, 'commandExecution', command='python PRIVATE_COMMAND',
                         aggregatedOutput='PRIVATE_OUTPUT', status='failed')
        ids = [f'new-{i}' for i in range(24)]
        self.source.log.executemany("""INSERT INTO thread_turns VALUES
            ('root',?,NULL,?,?,1000,'completed',?)""",
            [(tid, 400 + i, 401 + i, 100 + i) for i, tid in enumerate(ids)])
        combined = dict(groups=[dict(sid='root', turns=ids[:23]), self.other])
        d = self.request('extract', combined)['draft']
        self.assertEqual(len(d['sources']), 24)
        self.assertEqual(d['steps'][-1]['source'], 24)
        extra = dict(groups=[dict(sid='root', turns=ids), self.other])
        self.assertIn('24', self.request('extract', extra, 400)['error'])
        old = self.request('origin', dict(ref=ref))
        self.assertEqual(old['turn'], '')
        self.assertEqual((old['start'], old['end']), (100000, 160000))
        self.assertEqual((old['tools'], old['failed']), (2, 1))
        self.assertIn('蓝色样本', old['questions'][0]['text'])
        self.assertEqual(self.request('extract', self.root)['draft']['sources'][0]['ref'], ref)


if __name__ == '__main__':
    unittest.main()
