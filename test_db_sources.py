"""Exercise discovery and schema adaptation entirely on synthetic databases."""
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import db_sources


class SourcesTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name) / 'local #1'
        self.home.mkdir()

    def make(self, name, script):
        with closing(sqlite3.connect(self.home / name)) as db:
            db.executescript(script)

    def state(self, version='_5', owner='root'):
        self.make(f'state{version}.sqlite', """
            CREATE TABLE threads(id TEXT PRIMARY KEY,name,cwd,updated_at,archived,agent_path,agent_nickname);
            CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id);
        """ + (f"INSERT INTO threads VALUES('{owner}','Test','project',101,0,NULL,NULL);" if owner else ''))

    def history(self, version='_1', owner='root'):
        self.make(f'thread_history{version}.sqlite', """
            CREATE TABLE thread_turns(thread_id,turn_id,root_turn_id,started_at,completed_at,status,rollout_ordinal);
            CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,
                created_at_ms,started_at_ms,completed_at_ms,rollout_ordinal);
        """ + (f"INSERT INTO thread_turns VALUES('{owner}','t',NULL,100,101,'completed',1);" if owner else ''))

    def pairs(self):
        return [(i['state'], i['history']) for _, _, i in db_sources.open_pairs(self.home)]

    def test_canonical_is_readonly_and_closed_on_early_return(self):
        self.state()
        self.history()
        with closing(db_sources.open_pairs(self.home)) as sources:
            db, log, info = next(sources)
            self.assertEqual(info, dict(state='state_5.sqlite', history='thread_history_1.sqlite', adapted=False))
            self.assertEqual(next(db_sources.heads(db))['name'], 'Test')
            for conn in (db, log):
                self.assertTrue(conn.in_transaction)
                self.assertIs(conn.row_factory, sqlite3.Row)
                self.assertEqual(conn.execute('PRAGMA query_only').fetchone()[0], 1)
                conn.execute('PRAGMA query_only=OFF')
                with self.assertRaisesRegex(sqlite3.OperationalError, 'readonly'):
                    conn.execute('CREATE TABLE main.no_writes(id)')
        for conn in (db, log):
            with self.assertRaises(sqlite3.ProgrammingError):
                conn.execute('SELECT 1')

    def test_aliases_temporal_units_and_ownership_do_not_change_source_files(self):
        self.make('state_6.sqlite', """
            CREATE TABLE threads(thread_id, title, working_directory, created_at_ms, updated_at_ms,
                is_archived,parent_id, nickname,tokens_used);
            INSERT INTO threads VALUES('root','Example','test',99000,155000,0,NULL,NULL,22),
                ('child','Child','test',101000,155000,0,'root','Writer',5),
                ('old','Archived','test',2000,10000,1,NULL,NULL,3);
        """)
        self.make('thread_history_2.sqlite', """
            CREATE TABLE turns(conversation_id,id,started_at_ms,ended_at_ms,state,byte_offset);
            INSERT INTO turns VALUES('root','t',100250,155500,'completed',64);
            CREATE TABLE turn_items(conversation_id,turn_id,type,payload_json,created_at);
            INSERT INTO turn_items VALUES('root','t','agentMessage','{}',101);
        """)
        before = {p.name: p.read_bytes() for p in self.home.iterdir()}
        with closing(db_sources.open_pairs(self.home)) as sources:
            db, log, info = next(sources)
            self.assertTrue(info['adapted'])
            self.assertEqual([tuple(row) for row in db_sources.heads(db)], [('root', 'Example', 'test', 155)])
            child = db.execute("""SELECT agent_path, agent_nickname, parent_thread_id, created_at, tokens_used
                FROM threads JOIN thread_spawn_edges ON child_thread_id=id WHERE id='child'""").fetchone()
            self.assertEqual(tuple(child), (None, 'Writer', 'root', 101, 5))
            turn = log.execute("""SELECT turn_id,root_turn_id,started_at,completed_at,status,
                rollout_byte_offset,rollout_end_byte_offset FROM thread_turns WHERE thread_id='root'
                ORDER BY rollout_ordinal DESC""").fetchone()
            self.assertEqual(tuple(turn), ('t', None, 100.25, 155.5, 'completed', 64, None))
            item = log.execute("""SELECT item_type,item_json,created_at_ms,started_at_ms,completed_at_ms
                FROM thread_items WHERE thread_id='root' AND turn_id='t' ORDER BY rollout_ordinal""").fetchone()
            self.assertEqual(tuple(item), ('agentMessage', '{}', 101000, None, None))
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.home.iterdir()})

    def test_minimal_single_thread_and_no_inferred_offsets(self):
        self.make('state.sqlite', "CREATE TABLE threads(id,title); INSERT INTO threads VALUES('root','Basic');")
        self.make('thread_history.sqlite', """
            CREATE TABLE thread_turns(thread_id,turn_id,started_at);
            INSERT INTO thread_turns VALUES('root','a',10), ('root','b',20);
            CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json);
        """)
        with closing(db_sources.open_pairs(self.home)) as sources:
            db, log, info = next(sources)
            self.assertTrue(info['adapted'])
            self.assertEqual(next(db_sources.heads(db))['name'], 'Basic')
            rows = log.execute('SELECT * FROM thread_turns ORDER BY rollout_ordinal DESC').fetchall()
            self.assertEqual([r['turn_id'] for r in rows], ['b', 'a'])
            self.assertNotIn('rollout_byte_offset', rows[0].keys())
            self.assertIsNone(rows[0]['status'])

    def test_numeric_order_and_unversioned_last(self):
        for v in ('_9', '_10', ''):
            self.state(v, 'id' + v)
            self.history(v, 'id' + v)
        self.assertEqual(self.pairs(), [
            ('state_10.sqlite', 'thread_history_10.sqlite'),
            ('state_9.sqlite', 'thread_history_9.sqlite'),
            ('state.sqlite', 'thread_history.sqlite')])

    def test_skips_broken_incompatible_empty_and_nonmatching_pairs(self):
        self.state()
        self.history()
        self.state('_7', None)
        self.history('_3', None)
        self.state('_6', 'unrelated')
        self.history('_2', 'another')
        self.make('state_8.sqlite', 'CREATE TABLE threads(title);')
        self.make('thread_history_4.sqlite', 'CREATE TABLE thread_turns(thread_id,turn_id);')
        (self.home / 'state_9.sqlite').write_bytes(b'invalid SQLite database')
        self.assertEqual(self.pairs(), [('state_5.sqlite', 'thread_history_1.sqlite')])

    def test_missing_empty_and_invalid_are_distinct(self):
        self.state(owner=None)
        self.assertEqual(self.pairs(), [])
        self.history(owner=None)
        self.assertEqual(self.pairs(), [('state_5.sqlite', 'thread_history_1.sqlite')])
        self.make('thread_history_1.sqlite', 'ALTER TABLE thread_turns DROP COLUMN started_at;')
        with self.assertRaises(db_sources.Incompatible):
            self.pairs()

    def test_disjoint_databases_are_not_combined(self):
        self.state()
        self.history(owner='another')
        with self.assertRaises(db_sources.Incompatible):
            self.pairs()

    def test_unlinked_agents_are_not_promoted_to_roots(self):
        self.make('state_5.sqlite', """
            CREATE TABLE threads(id,title,agent_path);
            INSERT INTO threads VALUES('root','Example','/root'), ('child','Task','/root/writer');
        """)
        self.history()
        with self.assertRaises(db_sources.Incompatible):
            self.pairs()

    def test_ignores_backups_directories_and_non_numeric_versions(self):
        self.history()
        for name in ('state_6.sqlite.bak', 'state_1a.sqlite', 'other.sqlite', 'state_6.sqlite-wal'):
            (self.home / name).touch()
        self.assertEqual(self.pairs(), [])
        (self.home / 'state_6.sqlite').mkdir()
        self.state()
        self.assertEqual(self.pairs(), [('state_5.sqlite', 'thread_history_1.sqlite')])

    def test_database_and_sidecar_links_are_not_followed(self):
        self.state()
        self.history()
        external = self.home.parent / 'outside.sqlite'
        external.write_bytes((self.home / 'state_5.sqlite').read_bytes())
        try:
            (self.home / 'state_6.sqlite').symlink_to(external)
        except OSError:
            self.skipTest('requires local symlink privilege')
        self.assertEqual(self.pairs(), [('state_5.sqlite', 'thread_history_1.sqlite')])
        (self.home / 'thread_history_1.sqlite-wal').symlink_to(external)
        with self.assertRaises(db_sources.Incompatible):
            self.pairs()


if __name__ == '__main__':
    unittest.main()
