"""Read-only compatibility and live activity check. Never prints conversation content."""
from __future__ import annotations

import argparse
import sqlite3
import time
from pathlib import Path
import folder_picker
from board import HOME, Reader, SourceError


def first_sample(reader):
    view=reader.watch('',[],True)
    if not view['runs'] and view['source'].get('indexing'):
        print('[读取中] 正在索引 JSONL，等待首批可见对话。',flush=True)
        until=time.monotonic()+30
        while not view['runs'] and view['source'].get('indexing') and time.monotonic()<until:
            time.sleep(0.1)
            view=reader.watch('',[],True)
    return view


def describe(boxes, quota):
    agents=[a for b in boxes for a in b['agents']]
    def show(name,flag):
        print(('  [已识别] ' if flag else '  [未见样本] ')+name)
    show('活动与状态',bool(agents))
    show('子代理关联',any(len(b['agents'])>1 for b in boxes))
    show('工具事件',any(a['tools'] for a in agents))
    show('代理联络',any(b['contacts'] for b in boxes))
    show('本轮 Token 用量',any(b['usage'] is not None for b in boxes))
    if quota:
        for window in quota['windows']:
            minutes=window['minutes']
            period=(f'{minutes//1440} 天' if minutes%1440==0 else
                    f'{minutes//60} 小时' if minutes%60==0 else f'{minutes} 分钟')
            show(period+'额度快照',True)


def check(reader,watch):
    first=first_sample(reader)
    source=first['source']
    if source['mode']=='sqlite':
        print('[通过] 已读取本机 SQLite 数据库。' + ('已适配字段。' if source.get('adapted') else ''))
    else:
        print('[已连接] 已发现本机 JSONL 日志。')
    if first['runs']:
        print('可见对话 %d 个，抽检 %d 轮。未见样本可能是尚未使用过该功能。' %
              (len(first['runs']),len(first['boards'])))
        describe(first['boards'],first['quota'])
    elif source.get('indexing'):
        print('[待验证] JSONL 仍在索引中，可继续在看板中查看进度。')
    else:
        print('[待验证] 还没有看板可识别的本机会话，先在本机 Codex 中发一条消息。')
    if watch<=0:
        return 0 if first['boards'] else 1
    known={(r['sid'],r['tid']) for r in first['runs']}
    print('\n实时测试：请在这台电脑的 Codex 中新发一条消息，例如')
    print('请启动一个子代理，用终端计算 17 乘 23，返回结果，不改文件。')
    print(f'接下来 {watch} 秒检查新轮次。按 Ctrl+C 可取消。',flush=True)
    until=time.monotonic()+watch
    previous=None
    while time.monotonic()<until:
        time.sleep(max(0,min(2,until-time.monotonic())))
        view=reader.watch('',[],True)
        # Older turns may arrive while indexing continues or a DB becomes
        # available again. Only count tasks started during this check.
        fresh=[r for r in view['runs'] if (r['sid'],r['tid']) not in known
               and r['start']>=first['now']//1000*1000][:8]
        if not fresh: continue
        wanted={(r['sid'],r['tid']) for r in fresh}
        if not wanted.issubset((b['run']['sid'],b['run']['tid']) for b in view['boards']):
            view=reader.watch('',[r['sid'] for r in fresh],True)
        data=[b for b in view['boards'] if (b['run']['sid'],b['run']['tid']) in wanted]
        summary=(len(fresh),sum(max(0,len(b['agents'])-1) for b in data),
                 sum(a['tools'] for b in data for a in b['agents']),
                 sum(r['status']=='done' for r in fresh))
        if summary!=previous:
            print('[检测到更新] 新轮次 %d，子代理 %d，工具事件 %d，已完成轮次 %d'%summary,flush=True)
            previous=summary
        if data and all(r['status'] in ('done','stopped','failed') for r in fresh):
            describe(data,view['quota'])
            print('[已验证] 本机可读取新轮次和结束状态。请核对新轮次是否为刚才的测试任务。')
            return 0
    if previous:
        print('[已检测到新轮次] 尚未观察到结束状态，可在看板继续查看。')
        return 0
    print('[待验证] 本次等待期间没有出现新轮次。请检查 Codex 运行位置及数据目录。')
    return 1


def main(home,watch):
    print('Codex 本机兼容性自检  |  只读，不输出路径及会话正文')
    try:
        reader=Reader(folder_picker.normalize(home))
        try:
            return check(reader,watch)
        finally:
            if reader.index is not None:
                reader.index.db.close()
    except (SourceError,folder_picker.PickerError) as err:
        print('[暂不可用]',err)
        return 2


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
