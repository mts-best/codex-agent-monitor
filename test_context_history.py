"""Only synthetic rollouts and an in-memory history DB."""
import json
import sqlite3
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import context_history as history


T = 1700000000000


def row(at, kind, payload):
    when = datetime.fromtimestamp((T+at)/1000, timezone.utc).isoformat()
    return (json.dumps(dict(timestamp=when,ordinal=at,type=kind,payload=payload))+'\n').encode()


def count(at, used, window=1000):
    return row(at,'event_msg',dict(type='token_count',info=dict(
        model_context_window=window,last_token_usage=dict(input_tokens=used,total_tokens=used+3),
        total_token_usage=dict(total_tokens=999999))))


def compact(at, retained=None):
    return row(at,'compacted',dict(message='PRIVATE_SUMMARY',replacement_history=['PRIVATE_HISTORY'],
                                   retained_context=retained))


class ContextHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.path = self.home/'sessions'/'demo.jsonl'
        self.path.parent.mkdir()
        self.meta = dict(id='root',rollout_path=str(self.path))
        self.log = sqlite3.connect(':memory:')
        self.addCleanup(self.log.close)
        self.log.executescript("""
            CREATE TABLE thread_items(thread_id,turn_id,created_at_ms,started_at_ms,
                completed_at_ms,item_type,item_json,rollout_ordinal INTEGER PRIMARY KEY);
            CREATE TABLE thread_turns(thread_id,rollout_byte_offset);
        """)

    def item(self,at,kind,end=None,turn='a',**fields):
        self.log.execute("INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,NULL)",
                         (self.meta['id'],turn,T+at,T+at,T+end if end else None,kind,
                          json.dumps(dict(type=kind,**fields))))

    def read(self,detail=True,selected=0):
        return history.read(self.home,self.log,self.meta,lambda text,limit:text.strip()[:limit],
                            detail=detail,selected=selected)

    def test_real_calls_across_turns_and_unfinished_event(self):
        self.log.executemany("INSERT INTO thread_turns VALUES ('root',?)", [(0,),(100,)])
        self.path.write_bytes(count(1,760)+compact(50)+count(52,0)+count(60,110)+count(90,800))
        self.item(20,'contextCompaction',end=53)
        self.item(100,'contextCompaction',turn='b')
        summary=self.read(False)
        self.assertEqual(summary['count'],2)
        self.assertNotIn('retention',summary)
        self.assertNotIn('points',summary)
        self.assertEqual(summary['latest'],dict(input=800,total=803,window=1000,at=T+90))
        data=self.read()
        self.assertEqual([p['input'] for p in data['points']],[760,110,800])
        first,second=data['events']
        self.assertEqual((first['start'],first['end']),(T+20,T+53))
        self.assertEqual((first['before']['input'],first['after']['input']),(760,110))
        self.assertEqual(second['end'],0)
        self.assertIsNone(second['after'])
        self.assertEqual(data['retention']['start'],T+100)
        self.assertEqual(self.read(selected=T+20)['retention']['start'],T+20)

    def test_visible_text_only_never_disclose_unmatched_or_private_records(self):
        self.item(1,'userMessage',content=[dict(type='text',text='Q'),dict(type='image',url='PRIVATE_FILE')])
        self.item(2,'agentMessage',id='p',phase='commentary',text='Working')
        self.item(3,'agentMessage',phase='final_answer',text='No evidence')
        self.item(4,'agentMessage',phase='analysis',text='PRIVATE_ANALYSIS')
        self.item(5,'agentMessage',phase='final_answer',text='Answer')
        self.item(6,'userMessage',content='Another turn')
        self.item(7,'userMessage',content='token=PRIVATE_VALUE')
        self.item(8,'userMessage',role='developer',content='PRIVATE_OTHER')
        self.item(9,'agentMessage',phase='commentary',text='<developer>PRIVATE</developer>')
        self.item(10,'commandExecution',text='PRIVATE_TOOL')
        self.item(50,'contextCompaction',end=60)
        self.item(70,'userMessage',content='Later question')
        self.path.write_bytes(compact(59,dict(
            user_messages=[dict(turn_id='a',text='Q\nPRIVATE_ATTACHMENT',complete=False),
                           dict(turn_id='different',text='Another turn')],
            assistant_messages=[dict(phase='commentary',turn_id='a',text='Working',message_id='p'),
                                dict(phase='analysis',turn_id='a',text='PRIVATE_ANALYSIS'),
                                dict(text='PRIVATE_UNMATCHED')],
            verified_answers=[dict(turn_id='a',text='Answer')])))
        data=self.read()
        self.assertNotIn('PRIVATE',json.dumps(data))
        self.assertNotIn('Later question',json.dumps(data))
        items=data['retention']['items']
        self.assertEqual([i['text'] for i in items if i['status']=='retained'],['Q','Working','Answer'])
        self.assertTrue(items[0]['partial'])
        self.assertTrue(data['retention']['partial'])
        self.assertEqual([i['text'] for i in items if i['status']=='unknown'][:2],['No evidence','Another turn'])

    def test_child_excludes_prefork_and_internal_task_input(self):
        self.meta.update(id='child',parent_thread_id='root')
        prefix = count(1,800)+compact(2)+count(50,890)
        self.log.execute("INSERT INTO thread_turns VALUES ('child',?)",(len(prefix),))
        self.item(58,'userMessage',content='PRIVATE_TASK')
        self.item(59,'agentMessage',phase='final_answer',text='Public')
        self.item(70,'contextCompaction',end=80)
        retained=dict(assistant_messages=[dict(phase='final_answer',text='Public')])
        self.path.write_bytes(prefix+count(60,12)+compact(78,retained))
        data=self.read()
        self.assertEqual(data['count'],1)
        self.assertEqual([p['input'] for p in data['points']],[12])
        self.assertEqual(data['retention']['items'][0]['status'],'retained')
        self.assertNotIn('PRIVATE',json.dumps(data))

    def test_incremental_append_incomplete_tail_and_rewrite(self):
        first=count(1,120)
        extra=count(2,121)
        self.path.write_bytes(first+extra[:-1])
        self.assertEqual(self.read()['latest']['input'],120)
        with patch.object(history,'_point',wraps=history._point) as parse:
            self.read()
            self.assertEqual(parse.call_count,0)
            with self.path.open('ab') as file:
                file.write(b'\n')
            self.assertEqual(self.read()['latest']['input'],121)
            self.assertEqual(parse.call_count,1)
        self.path.write_bytes(count(5,60))
        self.assertEqual([p['input'] for p in self.read()['points']],[60])

    def test_bad_rows_missing_metadata_and_oversized_images(self):
        self.path.write_bytes(b'{"type":"token_count",}\n'+row(2,'response_item',
            dict(type='compacted',attachment='M'*500000))+count(3,False)+count(4,10,None)+compact(6))
        data=self.read()
        self.assertEqual(len(data['points']),1)
        self.assertIsNone(data['latest']['window'])
        self.assertEqual(data['count'],1)
        self.assertFalse(data['retention']['available'])
        self.assertTrue(data['retention']['partial'])
        self.meta['rollout_path']=str(self.home/'outside.jsonl')
        (self.home/'outside.jsonl').write_bytes(count(1,999))
        data=self.read()
        self.assertTrue(data['unavailable'])
        self.assertIsNone(data['latest'])

    def test_untrusted_or_nested_index_cannot_confirm_a_public_message(self):
        self.item(1,'userMessage',content='Q')
        self.item(50,'contextCompaction',end=60)
        index=dict(user_messages=[dict(text='Q')])
        for event in [row(59,'compacted',dict(replacement_history=[dict(retained_context=index)])),
                      compact(59,dict(index,message_retention=dict(thread_id='other')))]:
            self.path.write_bytes(event)
            retention=self.read()['retention']
            self.assertFalse(retention['available'])
            self.assertEqual(retention['items'][0]['status'],'unknown')

    def test_dense_history_preserves_first_last_and_compaction_neighbors(self):
        self.path.write_bytes(b''.join(count(i,i) for i in range(1,902))+compact(910)+
                              b''.join(count(i,i) for i in range(920,1000)))
        data=self.read()
        self.assertLess(len(data['points']),500)
        self.assertTrue({1,901,920,999} <= {p['input'] for p in data['points']})


if __name__ == '__main__':
    unittest.main()
