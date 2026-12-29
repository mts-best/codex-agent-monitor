"""Read-only compatibility and live activity check. Never prints conversation content."""
from __future__ import annotations

import argparse
import sqlite3
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path
from board import HOME, Reader, now_ms, readonly
from usage import current_quota

REQUIRED={
    'state_5.sqlite': {
        'threads':'id name cwd updated_at archived agent_path agent_nickname',
        'thread_spawn_edges':'parent_thread_id child_thread_id'},
    'thread_history_1.sqlite': {
        'thread_turns':'thread_id turn_id root_turn_id started_at completed_at status rollout_ordinal',
        'thread_items':'thread_id turn_id item_type item_json created_at_ms started_at_ms completed_at_ms rollout_ordinal'}
}

def inspect_schema(home):
    missing=[]
    for fname,tables in REQUIRED.items():
        if not (home/fname).is_file():
            missing.append(fname+' 缺失')
            continue
        with closing(readonly(home/fname)) as db:
            for table,columns in tables.items():
                fields={r['name'] for r in db.execute(f'PRAGMA table_info({table})')}
                absent=set(columns.split())-fields
                if absent: missing.append(table+' 缺少字段 '+', '.join(sorted(absent)))
            if fname=='thread_history_1.sqlite':
                db.execute("SELECT json_extract('{}','$.type')").fetchone()
    return missing

def sample(home, known=None):
    reader=Reader(home)
    with closing(readonly(home/'state_5.sqlite')) as db, closing(readonly(home/'thread_history_1.sqlite')) as log:
        runs=reader.catalog(db,log)
        ids={x['tid'] for x in runs}
        if known is None:
            selection=runs[:16]
        else:
            selection=[r for r in runs if r['tid'] not in known][:8]
        boxes=[reader.details(db,log,r,brief=True) for r in selection]
    return ids,selection,boxes

def describe(boxes):
    events=[e for b in boxes for e in b['events']]
    def show(name,flag):
        print(('  [已识别] ' if flag else '  [未见样本] ')+name)
    show('活动与状态',any(b['agents'] for b in boxes))
    show('子代理关联',any(len(b['agents'])>1 for b in boxes))
    show('工具事件',any(e['kind']=='tool' for e in events))
    show('公开答复事件',any(e['kind']=='result' for e in events))
    show('分派或联络方向',any(e['kind'] in ('task','msg') for e in events))
    show('本轮 Token 用量',any(b['usage'] is not None for b in boxes))
    quota=current_quota((b['quota'] for b in boxes),now_ms())
    if quota:
        for window in quota['windows']:
            minutes=window['minutes']
            period=(f'{minutes//1440} 天' if minutes%1440==0 else
                    f'{minutes//60} 小时' if minutes%60==0 else f'{minutes} 分钟')
            show(period+'额度快照',True)

def main(home,watch):
    print('Codex 本机兼容性自检  |  只读，不输出会话正文')
    print('检查目录',home)
    missing=inspect_schema(home)
    if missing:
        print('[暂不可用] 当前目录与此版本看板所需的记录不匹配。')
        for item in missing: print('  '+item)
        print('请先打开本机 Codex 并完成一次对话。若自定义了目录，请核对 CODEX_HOME。')
        print('若本机只有网页历史或其他版本的数据结构，此版可能无法读取。无需复制他人的数据库。')
        return 2
    print('[通过] 看板需要的数据库、表和字段可读。')
    known,runs,boxes=sample(home)
    if runs:
        print('[通过] 已读取本机会话。最近任务开始于',datetime.fromtimestamp(runs[0]['start']/1000).strftime('%Y-%m-%d %H:%M:%S'))
        print('抽检最近',len(runs),'轮。未见样本可能是尚未用过该功能，不影响其他已识别项目。')
        describe(boxes)
    else:
        print('[待验证] 还没有看板可识别的本机会话，先在本机 Codex 中发一条消息。')
    if not watch:
        return 0 if boxes else 1
    print('\n实时测试：请在这台电脑的 Codex 中新发一条消息，例如')
    print('请启动一个子代理，用终端计算 17 乘 23，返回结果，不改文件。')
    print(f'接下来 {watch} 秒检查新轮次。按 Ctrl+C 可取消。',flush=True)
    until=time.monotonic()+watch
    previous=None
    while time.monotonic()<until:
        time.sleep(2)
        _,fresh,data=sample(home,known)
        if not fresh: continue
        summary=(len(fresh),sum(max(0,len(b['agents'])-1) for b in data),
                 sum(e['kind']=='tool' for b in data for e in b['events']),
                 sum(r['status']=='done' for r in fresh))
        if summary!=previous:
            print('[检测到更新] 新轮次 %d，子代理 %d，工具事件 %d，已完成轮次 %d'%summary,flush=True)
            previous=summary
        if all(r['status'] in ('done','stopped','failed') for r in fresh):
            describe(data)
            print('[已验证] 本机可读取新轮次和结束状态。请核对新轮次是否为刚才的测试任务。')
            return 0
    if previous:
        print('[已检测到新轮次] 尚未观察到结束状态，可在看板继续查看。')
        return 0
    print('[待验证] 本次等待期间没有出现新轮次。请检查 Codex 运行位置及数据目录。')
    return 1

if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--home',type=Path,default=HOME)
    cli.add_argument('--watch',type=int,default=0)
    args=cli.parse_args()
    try:
        raise SystemExit(main(args.home,args.watch))
    except (sqlite3.Error,OSError,ValueError,KeyError,TypeError) as err:
        print('[暂不可用] 数据读取失败。请检查权限及 Codex 本地存储版本。',type(err).__name__)
        raise SystemExit(2)
    except KeyboardInterrupt:
        print('已停止自检。')
