"""Use temporary files and synthetic drafts only, including the subprocess."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

import experience_store
from experience_store import Store
import skill_package


def draft(title='对照实验'):
    return dict(title=title, slug='experiment', description='比较 A 和 B', mode='faithful',
                tags=['复现', '图表'], stats={'turns': 2},
                steps=[{'title': '记录配置', 'selected': True}, {'title': '重试', 'selected': False}])


class StoreTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / '我的经验 #1%20' / 'saved.sqlite3'
        self.store = Store(self.path)

    def test_lazy_user_directory(self):
        for platform, relative in [('win32', 'local'), ('darwin', 'Library/Application Support'),
                                   ('linux', 'xdg')]:
            with self.subTest(platform=platform), patch.object(sys, 'platform', platform), \
                    patch.object(Path, 'home', return_value=self.root), \
                    patch.dict(os.environ, LOCALAPPDATA=str(self.root / 'local'),
                               XDG_DATA_HOME=str(self.root / 'xdg')):
                path = experience_store.default_path()
                self.assertEqual(path, self.root / relative / 'CodexAgentMonitor' / 'experiences.sqlite3')
                self.assertEqual(Store(path).list(), [])
        key = 'a' * 32
        for fn, args in [(self.store.get, (key,)), (self.store.delete, (key, 1)),
                         (self.store.save, (draft(), key, 1)), (self.store.favorite, (key, 1, True))]:
            with self.assertRaises(ValueError):
                fn(*args)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_cards_edits_favorites_and_delete(self):
        original = draft()
        first = self.store.save(original)
        key = first['id']
        self.assertRegex(key, r'^[0-9a-f]{32}$')
        self.assertEqual(first['revision'], 1)
        self.assertIs(first['favorite'], False)
        self.assertEqual(first['created'], first['updated'])
        self.assertGreater(first['created'], 10**12)
        self.assertEqual(first['steps'], 1)
        self.assertEqual(first['draft'], original)
        self.assertEqual(self.store.list(), [{k: v for k, v in first.items() if k != 'draft'}])
        original['steps'].clear()
        self.assertEqual(Store(self.path).get(key), first)
        starred = self.store.favorite(key, 1, True)
        self.assertEqual(starred['revision'], 2)
        self.assertIs(starred['favorite'], True)
        edited = self.store.save(original, id=key, revision=2)
        self.assertEqual(edited['revision'], 3)
        self.assertEqual(edited['created'], first['created'])
        self.assertGreater(edited['updated'], starred['updated'])
        self.assertEqual(edited['steps'], 0)
        self.assertIs(edited['favorite'], True)
        self.assertEqual(edited['draft'], original)
        second = self.store.save(draft('同名技能'))
        self.assertNotEqual(second['id'], key)
        self.assertEqual([r['id'] for r in self.store.list()], [key, second['id']])
        self.assertIs(self.store.favorite(key, 3, False)['favorite'], False)
        self.store.delete(key, 4)
        with self.assertRaises(ValueError):
            self.store.get(key)
        self.assertEqual(self.store.get(second['id']), second)

    def test_conflicts_across_processes(self):
        key = self.store.save(draft())['id']
        subprocess.run([sys.executable, '-B', '-X', 'utf8', '-c', """
import sys
from pathlib import Path
from experience_store import Store
db = Store(Path(sys.argv[1]))
row = db.get(sys.argv[2])
db.save(dict(row['draft'], title='第二个进程'), row['id'], row['revision'])
""", str(self.path), key], cwd=Path(__file__).parent, check=True, timeout=15)
        for fn, args in [(self.store.delete, (key, 1)), (self.store.save, (draft(), key, 1)),
                         (self.store.favorite, (key, 1, True))]:
            with self.assertRaisesRegex(ValueError, '刷新'):
                fn(*args)
        self.assertEqual(self.store.get(key)['title'], '第二个进程')
        self.store.delete(key, 2)
        with self.assertRaises(ValueError):
            self.store.save(draft(), key, 2)
        self.assertEqual(self.store.list(), [])

    def test_long_draft_preserves_links_and_local_evidence_only_in_detail(self):
        data = draft()
        data['steps'] = [dict(title=f'校验第{i}组', selected=i % 2 == 0) for i in range(2000)]
        data['sources'] = [dict(ref='a' * 64, group=1, at=10, question='本地提问摘要')]
        normalized = skill_package.normalize(data)
        event = dict(source=1, at=20, kind='result', text='证' * 320, status='done')
        for step in normalized['steps']:
            step['evidence'] = [event] * 2
        row = self.store.save(normalized)
        self.assertEqual(row['steps'], 1000)
        self.assertGreater(self.path.stat().st_size, 2 * 1024 * 1024)
        self.assertEqual(Store(self.path).get(row['id'])['draft'], normalized)
        cards = self.store.list()
        self.assertNotIn('本地提问摘要', str(cards))
        self.assertNotIn(event['text'], str(cards))
        for step in normalized['steps']:
            step['evidence'] = [event] * 12
        with self.assertRaisesRegex(ValueError, '16 MiB'):
            self.store.save(normalized, row['id'], row['revision'])
        self.assertEqual(self.store.get(row['id']), row)

    def test_concurrent_first_writes_and_single_winner(self):
        barrier = threading.Barrier(6, timeout=10)

        def create(i):
            barrier.wait()
            return self.store.save(draft(str(i)))['id']

        def change(i):
            barrier.wait()
            try:
                return self.store.save(draft(str(i)), key, 1)
            except ValueError as exc:
                self.assertIn('刷新', str(exc))

        with ThreadPoolExecutor(max_workers=6) as workers:
            ids = list(workers.map(create, range(6)))
            self.assertCountEqual(ids, [r['id'] for r in self.store.list()])
            key = ids[0]
            winners = [r for r in workers.map(change, range(6)) if r]
        self.assertEqual(winners, [self.store.get(key)])
        self.assertEqual(winners[0]['revision'], 2)

    def test_bad_inputs_never_create_files(self):
        for invalid in [None, {}, dict(draft(), title=1), dict(draft(), tags='x'),
                        dict(draft(), tags=[False]), dict(draft(), steps=[{'selected': 1}]),
                        dict(draft(), stats=float('nan')), dict(draft(), stats={'bad': object()}),
                        dict(draft(), steps=[dict(selected=True)] * 2001), draft(chr(0xD800))]:
            with self.assertRaises(ValueError):
                self.store.save(invalid)
        for key, revision in [('', False), ('', 1), (False, 0), ("' OR 1=1", 1),
                              ('0' * 32, 0), ('0' * 32, True), ('0' * 32, 2**80)]:
            with self.assertRaises(ValueError):
                self.store.save(draft(), key, revision)
        with self.assertRaises(ValueError):
            self.store.favorite('0' * 32, 1, 1)
        self.assertFalse(self.path.parent.exists())

    def test_unrelated_or_invalid_database_is_untouched(self):
        self.path.parent.mkdir()
        with closing(sqlite3.connect(self.path)) as db:
            db.execute('CREATE TABLE unrelated(id INTEGER)')
        for data in (self.path.read_bytes(), b'not SQLite secret'):
            self.path.write_bytes(data)
            for fn, args in ((self.store.list, ()), (self.store.save, (draft(),))):
                with self.assertRaises(ValueError) as error:
                    fn(*args)
                self.assertNotIn('secret', str(error.exception))
                self.assertNotIn(str(self.root), str(error.exception))
                self.assertEqual(self.path.read_bytes(), data)

    def test_refuses_source_directories_and_linked_files(self):
        with patch.dict(os.environ, CODEX_HOME=str(self.root / 'custom')):
            for folder in ('.codex', 'custom'):
                with self.assertRaises(ValueError):
                    Store(self.root / folder / 'saved.sqlite3').save(draft())
                self.assertFalse((self.root / folder).exists())
        self.path.parent.mkdir()
        target = self.root / 'unrelated'
        target.touch()
        try:
            self.path.hardlink_to(target)
        except OSError as exc:
            self.skipTest(f'硬链接不可用 {exc.errno}')
        with self.assertRaises(ValueError):
            self.store.save(draft())
        self.assertEqual(target.read_bytes(), b'')


if __name__ == '__main__':
    unittest.main()
