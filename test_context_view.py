"""End-to-end context response and UI tests with synthetic records only."""
import json
import unittest

import test_board
import test_flow_layout as layout
from test_context_history import count, compact, T


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.fixture=test_board.ReaderTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.reader=self.fixture.reader
        self.fixture.state.execute('ALTER TABLE threads ADD COLUMN rollout_path TEXT')
        self.fixture.log.execute('ALTER TABLE thread_turns ADD COLUMN rollout_byte_offset INTEGER DEFAULT 0')
        self.fixture.log.execute('ALTER TABLE thread_turns ADD COLUMN rollout_end_byte_offset INTEGER')
        self.path=self.reader.home/'sessions'
        self.path.mkdir()
        for owner,value in [('root',330),('a',204),('b',711),('other',900)]:
            p=self.path/(owner+'.jsonl')
            p.write_bytes(count(10,value))
            self.fixture.state.execute('UPDATE threads SET rollout_path=? WHERE id=?',(str(p),owner))

    def test_disclosure_is_opt_in_and_scoped_to_one_conversation(self):
        f=self.fixture
        f.item('other','three',307,'userMessage',content='PRIVATE_OTHER')
        f.item('a','work',110,'userMessage',content='PRIVATE_DELEGATION')
        f.item('root','one',103,'userMessage',content='First request')
        f.item('root','two',203,'userMessage',content='Next request')
        f.item('root','one',108,'agentMessage',phase='commentary',text='**需求整理**\n- goal')
        f.item('root','one',110,'agentMessage',phase='analysis',text='PRIVATE_analysis')
        f.item('root','one',111,'agentMessage',phase='final_answer',text='Visible answer')
        plain=self.reader.watch('one',['root'],False)
        self.assertNotIn('context',plain['detail'])
        def get(who):
            result=self.reader.watch('one',['root'],False,context=who)
            self.assertNotIn('PRIVATE_',json.dumps(result))
            return result['detail']['context']
        data=get('other')
        self.assertEqual(data['owner'],'root')
        self.assertEqual({a['id']:a['latest']['input'] for a in data['agents']},
                         {'root':330,'a':204,'b':711})
        self.assertEqual(data['comparison']['questions'][0]['text'],'First request')
        self.assertNotIn('Next request',json.dumps(data['comparison']))
        self.assertTrue(any(r['kind']=='requirements' for r in data['comparison']['plans']))
        self.assertIn('Visible answer',json.dumps(data['recent']))
        child=get('a')
        self.assertEqual(child['points'][-1]['input'],204)
        self.assertNotIn('Visible answer',json.dumps(child['recent']))
        with (self.path/'a.jsonl').open('ab') as writer:
            writer.write(compact(20)+count(30,110))
        self.assertEqual(get('a')['events'][0]['after']['input'],110)
        self.assertEqual(get('root')['events'],[])

    def test_past_agent_remains_available_from_later_turn(self):
        data=self.reader.watch('two',['root'],False,context='b')['detail']['context']
        self.assertEqual(data['owner'],'b')
        self.assertFalse(next(a for a in data['agents'] if a['id']=='b')['inTurn'])
        self.assertEqual(data['points'][-1]['input'],711)


def demo(query):
    d=layout.sample(3,1)
    d['detail']['run'].update(title='分析交互原型，优化看板的提问流转图',project='试验项目',status='live')
    d['detail']['questions']=[dict(text='增加上下文透视，主代理和子代理都要能查看。',at=T)]
    owner=query.get('context',['root'])[0]
    if owner not in ('root','agent1','agent2'):owner='root'
    agents=[dict(id='root' if not i else 'agent'+str(i),name=name,alias=alias,count=2 if not i else 0,
                 state='live' if i<3 else 'done',inTurn=i<4,
                 latest=dict(at=T+4450000,input=v,total=v+130,window=258400))
            for i,(name,alias,v) in enumerate([('主代理','',163200),('context_reader','Noether',79122),
                    ('requirements','Cayley',147069),('context_chart','Dewey',50611),
                    ('archived_worker_with_a_very_long_name','QA',18000)])]
    points=[dict(at=T+i*50000,input=int(26500+((i+8)%36)*5750+((i*5)%4)*2900),window=258400)
            for i in range(90)]
    points[-1]=agents[0]['latest']
    events=[dict(start=points[i]['at']+1200,end=points[i]['at']+42100,before=points[i],after=points[i+1])
            for i in (27,63)]
    selected=int(query.get('compression',[events[-1]['start']])[0])
    messages=[dict(at=T+i*180000,text='把代理的提问、工具调用和任务成果串起来，给我一个可视化界面。' if not i else
                   '确认实时服务可读取每个线程的活动和上下文用量。'+str(i),role='assistant' if i%2 else 'user',
                   status='unknown' if i==2 else 'retained',partial=i==4) for i in range(18)]
    comparison=dict(questions=[dict(at=T,text='把这个工具做成一个双击打开的应用。'),dict(at=T+42000,text='要保留现有设置。')],
        plans=[dict(at=T+80000,kind='requirements',text='交付独立的 Windows 可执行文件，沿用现有配置。')],
        groups=[dict(label='主要目标',items=[dict(text='做成应用',sources=[1]),dict(text='保留设置',sources=[2])])])
    child=owner!='root'
    d['detail']['context']=dict(owner=owner,agents=agents,points=points if not child else [agents[1]['latest']],
        events=[] if child else events,retention=None if child else dict(start=selected,items=messages,available=True),
        comparison=comparison,recent=dict(since=events[-1]['end'],items=[dict(role='assistant',text='已完成本轮交付。',at=T+60000)]))
    return d


@unittest.skipIf(layout.sync_playwright is None,"Optional Playwright package not installed")
class BrowserTests(unittest.TestCase):
    setUpClass=classmethod(layout.FlowLayoutTests.setUpClass.__func__)
    load=layout.FlowLayoutTests.load

    def test_switch_trace_compare_and_refresh(self):
        page=self.load(1320,demo)
        page.locator('.mapViews [data-id="context"]').click()
        page.locator('.ctxLayout').wait_for()
        self.assertIn('63.2%',page.locator('.ctxKpis').inner_text())
        page.locator('.ctxChartMarks [data-action=ctxEvent]').first.click()
        page.locator('.ctxStamp[aria-pressed=true]').filter(has_text='第 1 次').wait_for()
        page.locator('[data-action=ctxFilter][data-id=unknown]').click()
        self.assertEqual(page.locator('.ctxMessage').count(),1)
        page.locator('[data-action=ctxFilter][data-id=partial]').click()
        self.assertEqual(page.locator('.ctxEvidence').all_text_contents(),['部分保留'])
        page.locator('[data-action=ctxFilter][data-id=all]').click()
        pos=page.locator('.ctxMessages').evaluate('el=>el.scrollTop=83')
        page.evaluate('sync()')
        self.assertEqual(page.locator('.ctxMessages').evaluate('el=>el.scrollTop'),pos)
        page.locator('[data-action=ctxTab][data-id=compare]').click()
        self.assertIn('Windows',page.locator('.ctxDraft').inner_text())
        page.locator('[data-action=ctxSource][data-id=local]').click()
        page.locator('[data-action=ctxLocate][data-id="2"]').click()
        self.assertIn('保留现有设置',page.locator('.isSource').inner_text())
        page.locator('.ctxAgent[data-id=agent1]').click()
        page.locator('.ctxLayout[data-owner=agent1]').wait_for()
        self.assertIn('79,122',page.locator('.ctxKpis').inner_text())
        page.locator('[data-action=ctxTab][data-id=compression]').click()
        self.assertIn('没有压缩记录',page.locator('.ctxBottom').inner_text())
        page.locator('[data-action=ctxTab][data-id=recent]').click()
        self.assertIn('本轮交付',page.locator('.ctxBottom').inner_text())

    def test_compact_layout(self):
        page=self.load(1440,demo)
        page.locator('.mapViews [data-id=context]').click()
        page.locator('.ctxLayout').wait_for()
        for w in (1440,1140,945,820,720,560,390,320):
            page.set_viewport_size(dict(width=w,height=920))
            for mode in ['compression','compare','recent']:
                page.locator('[data-action=ctxTab][data-id='+mode+']').click()
                self.assertFalse(page.evaluate('document.documentElement.scrollWidth>window.innerWidth+1'),(w,mode))
                spills=page.locator('.ctxLayout').evaluate("""el=>[...el.querySelectorAll(
                    '.ctxKpis,.ctxMetric,.ctxPair,.ctxStamp,.ctxSectionHead,.ctxTabs,.ctxCompare,.ctxAgent'
                    )].filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className)""")
                self.assertFalse(spills,(w,mode,spills))
