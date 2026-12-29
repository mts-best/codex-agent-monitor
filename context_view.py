"""Project the selected conversation's context on demand, without opening other chats."""
import json
import sqlite3

import context_history
import context_requirements


def _recent(log, owner, child, since, clean):
    """Only final answers and user-visible questions. Never load command results."""
    rows=log.execute("""
        SELECT item_type, COALESCE(completed_at_ms,started_at_ms,created_at_ms,0) stamp,
               item_json
        FROM thread_items WHERE thread_id=? AND item_type IN ('agentMessage','userMessage')
          AND CASE WHEN json_valid(item_json) THEN ((item_type='userMessage' AND ?=0)
             OR (item_type='agentMessage' AND json_extract(item_json,'$.phase')='final_answer')) END
          AND COALESCE(completed_at_ms,started_at_ms,created_at_ms,0)>?
        ORDER BY rollout_ordinal DESC LIMIT 31""",(owner,int(child),since))
    result=[]
    for kind,at,body in rows:
        if not isinstance(body,str) or len(body)>2*1024*1024: continue
        try:
            visible=context_history.public_message(json.loads(body),kind,clean,limit=8000)
        except (ValueError,TypeError,RecursionError):
            continue
        if visible:
            role,_,text,attachments=visible
            result.append(dict(at=at,role=role,text=text,attachments=attachments))
    return dict(items=result[:30],truncated=len(result)>30,since=since)


def build(home,db,log,run,full,requested,compression,*,clean,states,now):
    # The caller has already resolved the selected root turn against the catalog.
    # Look up owners only in its own descendant tree, never via a caller-supplied path.
    root=run['sid']
    columns={r[1] for r in db.execute('PRAGMA table_info(threads)')}
    extra=','.join('t.'+f if f in columns else 'NULL AS '+f
                   for f in ('rollout_path','created_at','updated_at'))
    rows=db.execute(f"""WITH RECURSIVE tree(id) AS (SELECT ? UNION
         SELECT e.child_thread_id FROM tree JOIN thread_spawn_edges e ON e.parent_thread_id=tree.id)
         SELECT t.id,t.agent_path,t.agent_nickname,{extra}
         FROM tree JOIN threads t ON tree.id=t.id""",(root,))
    owners={r['id']:dict(r) for r in rows}
    owner=requested if requested in owners else root
    roster={a['id']:a for a in full['agents']}
    agents=[]
    selected={}
    child_turns=[]
    for sid,meta in owners.items():
        child=sid!=root
        meta['parent_thread_id']=roster.get(sid,{}).get('parent') or (root if child else None)
        turn=log.execute("""SELECT started_at,completed_at,status FROM thread_turns
            WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1""",(sid,)).fetchone()
        state=states.get(turn['status'],'unknown') if turn else 'unknown'
        if state=='live' and now-1000*max(meta.get('updated_at') or 0,turn['started_at'] or 0)>900000:
            state='unknown'
        try:
            data=context_history.read(home,log,meta,clean,detail=sid==owner,selected=compression)
        except (sqlite3.Error,OSError,KeyError,ValueError,TypeError,OverflowError):
            data={'unavailable':True}
        agents.append(dict(id=sid,name=clean((meta.get('agent_path') or '').split('/')[-1] or sid[-7:],60)
                           if child else '主代理',alias=clean(meta.get('agent_nickname') or '',40),
                           state=state,inTurn=sid in roster,latest=data.get('latest'),
                           count=data.get('count',0),unavailable=bool(data.get('unavailable'))))
        if sid==owner:
            selected=data
            if child:
                child_turns=[r[0] for r in log.execute("""SELECT turn_id FROM thread_turns
                    WHERE thread_id=? AND root_turn_id=? ORDER BY rollout_ordinal""",(sid,run['tid']))]
    agents.sort(key=lambda a:(a['id']!=root,not a['inTurn'],a['state']!='live',
                              -(owners[a['id']].get('created_at') or 0),a['name'],a['id']))
    events=selected.get('events') or []
    since=max((e.get('end') or 0 for e in events),default=0)
    comparison=context_requirements.compare(log,root,[run['tid']],clean)
    if child_turns:
        comparison['childPlans']=context_requirements.compare(
            log,owner,child_turns,clean,is_child=True).get('plans',[])
    return dict(owner=owner,agents=agents,points=selected.get('points',[]),events=events,
                retention=selected.get('retention'),comparison=comparison,
                recent=_recent(log,owner,owner!=root,since,clean))
