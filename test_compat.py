"""Synthetic live index, recovery, source selection and privacy regressions."""
import http.client
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

import board
import source_search


def row(source='event_msg', second=0, **payload):
    return (json.dumps(dict(type=source,timestamp=f'2026-01-01T00:00:{second:02d}Z',
                            payload=payload))+'\n').encode()


def message(text, second=2):
    return row(type='user_message',message=text,second=second)


def start(sid='root',tid='t',parent=''):
    return (row('session_meta',id=sid,parent_thread_id=parent,
                agent_path='/root/helper' if parent else None,
                cwd='workspace',base_instructions='NEVER_SEND')+
            row(type='task_started',turn_id=tid,root_turn_id='t',second=1))


class CompatTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home=Path(temp.name)/'示例 目录'
        self.logs=self.home/'sessions'
        self.logs.mkdir(parents=True)
        self.path=self.logs/'rollout-demo.jsonl'
        self.reader=board.Reader(self.home)
        self.addCleanup(self.close)

    def close(self):
        if self.reader.index:
            self.reader.index.db.close()

    def read(self,tid='t'):
        return self.reader.watch(tid,['root'],False,context='root')

    def create_databases(self,folder=None):
        folder=folder or self.home
        for file,sql in [
            ('state_29.sqlite',"""CREATE TABLE threads(id,title,cwd,updated_at);
               INSERT INTO threads VALUES('root','SQLite','sample',12);"""),
            ('thread_history_12.sqlite',"""CREATE TABLE turns(thread_id,id,started_at,status);
               INSERT INTO turns VALUES('root','t',3,'completed');
               CREATE TABLE items(thread_id,turn_id,type,payload,created_at_ms);""")]:
            db=sqlite3.connect(folder/file)
            db.executescript(sql)
            db.close()

    def test_first_jsonl_then_sqlite_then_jsonl(self):
        self.path.write_bytes(start()+message('log title'))
        self.assertEqual(self.read()['source']['mode'],'jsonl')
        self.create_databases()
        data=self.read()
        self.assertEqual(data['source']['mode'],'sqlite')
        self.assertEqual(data['detail']['run']['title'],'SQLite')
        self.assertTrue(data['source']['adapted'])
        self.assertEqual(self.reader.watch('t',[],True,logs=True)['source']['mode'],'jsonl')
        (self.home/'state_29.sqlite').unlink()
        self.assertEqual(self.read()['source']['mode'],'jsonl')

    def test_bad_schema_empty_db_and_lock_have_working_fallback(self):
        self.path.write_bytes(start()+message('recovered'))
        self.create_databases()
        with patch('db_sources.open_pairs',side_effect=sqlite3.OperationalError('database is locked')):
            self.assertEqual(self.read()['source']['reason'],'busy')
        db=sqlite3.connect(self.home/'thread_history_12.sqlite')
        db.executescript('DELETE FROM turns')
        self.assertEqual(self.read()['source']['reason'],'empty')
        db.executescript('DROP TABLE items')
        db.close()
        data=self.read()
        self.assertEqual(data['source']['reason'],'schema')
        self.assertEqual(data['detail']['run']['title'],'recovered')

    def test_independent_sqlite_directory(self):
        other=self.home/'databases'
        other.mkdir()
        self.create_databases(other)
        with patch.object(board,'HOME',self.home),patch.dict(os.environ,CODEX_SQLITE_HOME=str(other)):
            info=board.Reader(self.home).watch('',[],True)['source']
        self.assertEqual(info['state'],'state_29.sqlite')
        self.assertTrue(info['separate'])

    def test_partial_line_append_rotation_and_legacy_turns(self):
        line=message('follow up',3)
        self.path.write_bytes(start()+message('first')+b'bad\n'+line[:20])
        self.assertEqual(len(self.read()['detail']['questions']),1)
        with self.path.open('ab') as f:
            f.write(line[20:]+row(type='task_complete',turn_id='t',second=4))
        for _ in range(2):
            data=self.read()
            self.assertEqual(len(data['detail']['questions']),2)
            self.assertEqual(data['detail']['run']['status'],'done')
            self.assertEqual(data['source']['skipped'],1)
        self.path.write_bytes(start()+message('fresh').rstrip())
        self.assertEqual([q['text'] for q in self.read()['detail']['questions']],['fresh'])
        self.path.unlink()
        with self.assertRaises(board.SourceError):
            self.read()

    def test_thread_isolation_tool_results_and_context(self):
        self.path.write_bytes(start()+message('safe')+
            row('response_item',type='message',role='user',content='safe',second=2)+
            row('response_item',type='reasoning',text='NEVER_SEND',second=3)+
            row('response_item',type='function_call',name='exec_command',arguments='NEVER_SEND',call_id='c',second=4)+
            row('response_item',type='function_call_output',call_id='c',output='NEVER_SEND',second=5)+
            row(type='token_count',info={'last_token_usage':{'input_tokens':42},'model_context_window':120},second=6)+
            row('compacted',message='NEVER_SEND',second=7)+
            row(type='token_count',info={'last_token_usage':{'input_tokens':14},'model_context_window':120},second=8)+
            row(type='collab_agent_spawn_end',new_thread_id='child',second=9))
        (self.logs/'child.jsonl').write_bytes(start('child','tw','root')+message('NEVER_SEND')+
            row(type='agent_message',message='visible result',phase='final_answer',second=10))
        data=self.read()
        self.assertNotIn('NEVER_SEND',json.dumps(data))
        self.assertEqual(len(data['runs']),1)
        view=data['detail']
        self.assertEqual(len(view['agents']),2)
        self.assertEqual(len(view['questions']),1)
        self.assertEqual(view['events'][0]['status'],'unknown')
        self.assertEqual(view['events'][-1]['text'],'visible result')
        self.assertEqual(view['context']['events'][0]['after']['input'],14)
        self.assertEqual(view['context']['events'][0]['before']['input'],42)

    def test_discovery_does_not_read_logs_or_accept_invented_directories(self):
        self.path.write_bytes(start())
        other=self.home/'unrelated'
        other.mkdir()
        with patch.object(Path,'open',side_effect=AssertionError('contents must not be opened')):
            found=source_search.candidates([self.path,self.path,other/'state_8.sqlite',other/'unrelated.jsonl'],[])
        self.assertEqual(found,[(self.home,'sessions')])

    def test_api_auth_picker_and_scoped_candidate(self):
        self.path.write_bytes(start()+message('sample'))
        with board.LocalServer(('127.0.0.1',0),board.Handler) as server:
            server.reader=board.Reader(self.home.parent)
            server.key='demo'
            worker=threading.Thread(target=server.serve_forever,daemon=True)
            worker.start()
            def request(path,method='GET',**headers):
                client=http.client.HTTPConnection(*server.server_address,timeout=4)
                try:
                    client.request(method,'/api/'+path,headers={'X-Board-Key':'demo',**headers})
                    response=client.getresponse()
                    return response.status,json.loads(response.read())
                finally:
                    client.close()
            try:
                for path in ('source/discover','source/select','source/wsl'):
                    self.assertEqual(request(path,'POST',**{'X-Board-Key':'no'})[0],403)
                self.assertEqual(request('source/location',**{'X-Board-Key':'no'})[0],403)
                with patch('source_search.search',return_value=([(self.home,'sessions')],'ok')):
                    status,data=request('source/discover','POST')
                self.assertEqual(status,200)
                self.assertEqual(request('source/select','POST',**{'X-Board-Candidate':'bad'})[0],400)
                token=data['matches'][0]['id']
                status,data=request('source/select','POST',**{'X-Board-Candidate':token})
                headers={'X-Board-Source':data['source']}
                self.assertEqual(request('source/location',**headers)[1]['home'],str(self.home))
                live=request('live',**headers)[1]
                self.assertEqual(live['source']['mode'],'jsonl')
                self.assertNotIn(self.home.name,json.dumps(live,ensure_ascii=False))
                self.assertEqual(request('live')[0],503)
                self.assertEqual(request('live',**{'X-Board-Source':'bad'})[0],409)
            finally:
                server.shutdown()
                worker.join(4)
