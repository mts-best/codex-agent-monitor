/* Deterministic statistics over a single Codex turn. No storage or network access. */
(function (root) {
  'use strict';

  const fmt = n => n.toLocaleString('zh-CN');
  const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '—';
  const time = ms => ms < 1000 ? ms + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
  const byTime = (a, b) => a[0] - b[0];
  const valid = x => Number.isFinite(x) && x >= 0;
  const toolName = e => e.text || e.tool || '未命名工具';

  // Merge a single agent's overlapping intervals before the team sweep. A
  // resumed agent cannot contribute twice, even with duplicate status marks.
  function periods(agent, start, end) {
    const intervals = [];
    for (const span of agent.spans || []) {
      const stop = span.end || (span.state === 'live' ? end : span.last);
      if (!valid(span.start) || !valid(stop)) continue;
      const a = Math.max(start, span.start), b = Math.min(end, stop);
      if (b > a) intervals.push([a, b]);
    }
    const merged = [];
    for (const [a, b] of intervals.sort(byTime)) {
      const prev = merged.at(-1);
      if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
      else merged.push([a, b]);
    }
    return merged;
  }

  function concurrency(edges) {
    let active = 0, peak = 0, parallelMs = 0, last = 0;
    // Half-open intervals. At tied endpoints, count exits before entries.
    edges.sort((a, b) => byTime(a, b) || a[1] - b[1]);
    for (const [t, delta] of edges) {
      if (active >= 2) parallelMs += t - last;
      active += delta;
      peak = Math.max(peak, active);
      last = t;
    }
    return {peak, parallelMs};
  }

  function findings(m, traces, usage, partial, childCount) {
    const list = [];
    const add = (title, detail, advice, severity = 'info', event = null) =>
      list.push({title, detail, advice, severity, event});
    const {tools, slowest, known, failed, peak, parallelMs, wall, toolCount} = m;
    const top = tools[0];
    if (failed) {
      const bad = tools.reduce((a, b) => b.failed > a.failed ? b : a);
      add('优先检查失败调用',
        '有明确成败的 ' + fmt(known) + ' 次调用中，' + fmt(failed) + ' 次失败。' +
          bad.name + ' 占其中 ' + fmt(bad.failed) + ' 次。',
        '从失败现场核对输入、依赖和后续结果。重复失败时先验证修复，再重试。',
        'warn', traces.get(bad.name).failure);
    } else if (known) {
      add('已知结果中没有失败', fmt(known) + ' 次工具调用成功，另有 ' +
        fmt(toolCount - known) + ' 次未计入成败统计。', '再对照交付要求检查最终答复和测试结果。', 'good');
    } else {
      add('暂无可统计的成败结果', '记录中有 ' + fmt(toolCount) + ' 次工具调用，尚无明确的成功或失败状态。',
        '先确认任务是否结束，再检查工具返回状态是否齐全。');
    }
    if (slowest) {
      const timed = tools.reduce((n, t) => n + t.timed, 0);
      add('耗时最长的单次调用', '在 ' + fmt(timed) + ' 次有起止时间的调用中，' +
        toolName(slowest) + ' 用时 ' + time(slowest.end - slowest.at) + '。',
        '查看这段时间其他代理在做什么。若它阻塞后续工作，再尝试缩小输入或拆分任务。',
        'info', slowest);
    }
    if (top && top.count >= 2) {
      add('使用最频繁的工具', top.name + ' 共 ' + fmt(top.count) + ' 次，占工具调用的 ' +
        pct(top.count, toolCount) + '。', '对照相邻调用的目标。仅在输入相同、结果可复用时合并或缓存。',
        'info', traces.get(top.name).last);
    }
    if (childCount >= 2 && wall > 0) {
      add('子代理并行情况', '并发峰值 ' + peak + ' 个。至少两个子代理同时运行了 ' +
        time(parallelMs) + '，占本轮时长的 ' + pct(parallelMs, wall) + '。',
        parallelMs ? '核对同时运行的任务是否重复查找同一份资料。可让一名代理汇总并共享。' :
          '如果任务相互独立，可提前分派。存在前后依赖时保留顺序执行。');
    }
    if (usage && usage.input_tokens > 0 && valid(usage.cached_input_tokens) &&
        usage.cached_input_tokens <= usage.input_tokens) {
      add('输入缓存覆盖率', (partial ? '已上报部分的 ' : '') + fmt(usage.input_tokens) +
        ' 个输入 Token 中，' + pct(usage.cached_input_tokens, usage.input_tokens) + ' 来自缓存。',
        '对比同类任务的未缓存输入量，检查是否反复传入长日志或无关资料。');
    }
    if (list.length < 3) {
      const n = m.agents.reduce((s, a) => s + a.results, 0);
      add('检查交付结果', '当前可见 ' + n + ' 条最终答复。', n ?
        '按任务目标逐条验收答复，并核对所提到的文件或测试。' : '等到代理提交结果后，再判断任务是否完成。');
    }
    if (list.length < 3) {
      add('并行样本有限', '当前子代理数为 ' + childCount + '，可观测时长为 ' + time(wall) + '。',
        '保留本轮作为基线。下次用相同目标比较总耗时、Token 和实际交付质量。');
    }
    return list;
  }

  function compute(d, now = Date.now()) {
    const {agents = [], events = [], run = {}} = d;
    const rootId = run.sid ?? agents[0]?.id;
    const spans = agents.flatMap(a => a.spans || []);
    const first = spans.reduce((v, x) => valid(x.start) ? Math.min(v, x.start) : v, now);
    const start = valid(run.start) ? run.start : first;
    // Indexed turn end times can be rounded to seconds, while item timestamps
    // retain millisecond precision. Include the last observed item in the wall time.
    let latest = run.end || start;
    for (const p of spans) latest = Math.max(latest, p.end || p.last || p.start || start);
    for (const e of events) latest = Math.max(latest, e.at || 0, e.end || 0);
    const running = !run.end && (spans.some(p => p.state === 'live') || run.status === 'live');
    const end = Math.max(start, running ? now : Math.min(now, latest));
    const edges = [];
    const rows = agents.map(a => {
      const row = {id:a.id, toolCount:0, failed:0, results:0, msgs:0, activeMs:0};
      for (const [l, r] of periods(a, start, end)) {
        row.activeMs += r - l;
        if (a.id !== rootId) edges.push([l, 1], [r, -1]);
      }
      return row;
    });
    const byId = new Map(rows.map(row => [row.id, row]));
    const tools = new Map(), traces = new Map();
    let toolCount = 0, success = 0, failed = 0, slowest = null;
    for (const e of events) {
      if (!valid(e.at) || e.at < start || e.at > end) continue;
      const row = byId.get(e.src);
      if (e.kind === 'result' && row) row.results++;
      if (e.kind === 'msg') {
        if (row) row.msgs++;
        if (e.dst !== e.src && byId.has(e.dst)) byId.get(e.dst).msgs++;
      }
      if (e.kind !== 'tool') continue;
      const name = toolName(e);
      if (!tools.has(name)) {
        tools.set(name, {name, count:0, failed:0, ms:0, timed:0});
        traces.set(name, {last:e});
      }
      const t = tools.get(name), trace = traces.get(name);
      if (e.at >= trace.last.at) trace.last = e;
      toolCount++;
      t.count++;
      if (row) row.toolCount++;
      if (e.end > end) continue;
      if (e.status === 'done') success++;
      if (e.status === 'failed') {
        failed++;
        t.failed++;
        if (row) row.failed++;
        if (!trace.failure || e.at >= trace.failure.at) trace.failure = e;
      }
      if (valid(e.end) && e.end > 0 && e.end >= e.at && e.status !== 'live') {
        const ms = e.end - e.at;
        t.ms += ms;
        t.timed++;
        if (!slowest || ms > slowest.end - slowest.at) slowest = e;
      }
    }
    const result = {start, end, wall:end - start, ...concurrency(edges), toolCount, success,
      failed, known:success + failed, slowest, agents:rows,
      tools:[...tools.values()].sort((a, b) => b.count - a.count || b.ms - a.ms)};
    result.findings = findings(result, traces, now < latest ? null : d.usage, d.partial,
      rows.filter(a => a.id !== rootId).length);
    return result;
  }

  const api = {compute};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Metrics = api;
})(globalThis);
/* Group a single turn's visible events without inferring links from time or hierarchy. */
(function (root) {
  'use strict';

  function compute(data = {}) {
    const nodes = new Map(), links = [], groups = new Map(), tools = new Map(), finals = [];
    for (const agent of data.agents || []) {
      const id = agent?.id;
      if (id == null || id === '' || nodes.has(id)) continue;
      nodes.set(id, {id, tools:[], failed:0, results:[], progress:[], received:[], sent:[]});
      tools.set(id, new Map());
    }
    const rootId = data.run?.sid;
    (data.events || []).forEach((event, index) => {
      if (!event) return;
      const {src, dst, kind, at} = event;
      const sender = nodes.get(src);
      if (!sender) return;

      if (kind === 'tool') {
        const name = event.text || event.tool || '未命名工具';
        const lookup = tools.get(src);
        let entry = lookup.get(name);
        if (!entry) {
          entry = {name, count:0, failed:0, indices:[]};
          lookup.set(name, entry);
          sender.tools.push(entry);
        }
        entry.count++;
        entry.indices.push(index);
        if (event.status === 'failed') {
          entry.failed++;
          sender.failed++;
        }
        return;
      }
      if (kind === 'progress') {
        sender.progress.push(index);
        return;
      }
      if (kind === 'result') {
        // An agent may publish a result even when its recipient was not recorded.
        sender.results.push(index);
        if (src === rootId) finals.push(index);
      } else if (kind !== 'task' && kind !== 'msg') {
        return;
      }
      const receiver = nodes.get(dst);
      if (!receiver || src === dst) return;
      sender.sent.push(index);
      receiver.received.push(index);
      const key = JSON.stringify([src, dst, kind]);
      let link = groups.get(key);
      if (!link) {
        link = {src, dst, kind, count:0, first:null, last:null, indices:[]};
        groups.set(key, link);
        links.push(link);
      }
      link.indices.push(index);
      link.count++;
      if (Number.isFinite(at)) {
        link.first = link.first === null ? at : Math.min(link.first, at);
        link.last = link.last === null ? at : Math.max(link.last, at);
      }
    });
    const agents = Array.from(nodes.values());
    for (const agent of agents) agent.tools.sort((a, b) => b.count - a.count);
    return {links, agents, finals};
  }

  const routes = {compute};
  if (typeof module !== 'undefined' && module.exports) module.exports = routes;
  root.Routes = routes;
})(globalThis);
'use strict';
const $=s=>document.querySelector(s),params=new URLSearchParams(location.hash.slice(1));
const key=params.get('key')||sessionStorage.getItem('key')||'';
if(params.get('key')){
 sessionStorage.removeItem('boardSource');sessionStorage.removeItem('logsOnly');
}
if(key)sessionStorage.setItem('key',key);
if(location.hash)history.replaceState(null,'',location.pathname);
const ids=x=>x.split(',').filter(s=>/^[\da-f-]{36}$/i.test(s));
let pins=[...new Set([...ids(params.get('pins')||''),...ids(localStorage.getItem('pins')||'')])].slice(0,20);
let auto=localStorage.getItem('auto')!=='0', page='', selected='', filter='all', limit=65, scope='', online=false, snap, token=0, timer, controller, expanded=new Set(), focused='', lastUpdate=0;
const guarded=new Map();
$('#auto').checked=auto;
localStorage.setItem('pins',pins.join(','));
const esc=v=>String(v??'').replace(/[&<>"']/g,t=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[t]));
const attr=(action,id='')=>' data-action="'+action+'" data-id="'+esc(id)+'"';
const int=v=>v==null?'—':v.toLocaleString('zh-CN');
const compact=v=>v==null?'—':v>=1e6?(v/1e6).toFixed(2)+'M':v>=1000?(v/1000).toFixed(1)+'K':int(v);
const pad=n=>String(n).padStart(2,'0');
const clock=x=>{const d=new Date(x);return [d.getHours(),d.getMinutes(),d.getSeconds()].map(pad).join(':')};
const date=x=>{const d=new Date(x);return (d.getMonth()+1)+'月'+d.getDate()+'日'};
const stamp=x=>date(x)+' '+clock(x).slice(0,5);
const duration=m=>{let n=Math.max(0,Math.floor(m/1000));return m<1000&&m>0?m+'ms':n>=3600?Math.floor(n/3600)+'h '+Math.floor(n%3600/60)+'m':n>=60?Math.floor(n/60)+'m '+n%60+'s':n+'s'};
const sum=(a,f)=>a.reduce((s,x)=>s+f(x),0);
const label={live:'运行中',done:'已完成',stopped:'已停止',unknown:'待确认',failed:'失败'};
const kind={task:'分派',msg:'联络',progress:'进度',result:'成果',tool:'工具'};
const colors=[['#61ead7','#143e43'],['#61d7fc','#16384e'],['#ad98ff','#2d294e'],['#ffb86d','#493426'],['#fb8caa','#47253e'],['#72e8bc','#163f38'],['#79afff','#1c3454']];
const tone=i=>'--c:'+colors[i%colors.length][0]+';--soft:'+colors[i%colors.length][1];
const pill=s=>'<span class="pill '+s+'"><i class="dot"></i>'+label[s]+'</span>';
const phase=a=>a.spans.at(-1).state;
const elapsed=a=>sum(a.spans,x=>(x.end||(x.state==='live'?snap.now:x.last))-x.start);
const total=a=>a.usage?.total_tokens;
const amount=a=>'<span title="'+int(total(a))+' tokens">'+compact(total(a))+'</span>';
function refreshBlock(node,html){
 if(node._html!==html){node.innerHTML=html;node._html=html}
}
function avatar(i){
 const eye=i%3===1?'<path d="M9 11v3m6-3v3" stroke="white" stroke-width="1.7" stroke-linecap="round"/>':'<circle cx="9" cy="12.5" r="1.1" fill="white"/><circle cx="15" cy="12.5" r="1.1" fill="white"/>';
 const antenna=['M7 8V5m10 3V5','M12 7V4','M9 7 6 4M15 7l3-3','M12 8V4h4'][i%4];
 return '<span class="ava"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+antenna+'" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><rect x="3" y="7" width="18" height="12" rx="'+(i%2?4:6)+'" fill="currentColor"/>'+eye+'<path d="M10 16h4" stroke="white" stroke-linecap="round"/></svg></span>';
}
function who(a,i,mini=false){
 if(!a)return '<span class="muted">其他线程</span>';
 const sub=a.note||a.alias||(i?'子代理':'任务协调');
 return '<span class="agent '+(mini?'mini':'')+'" style="'+tone(i)+'" title="'+esc([a.name,a.alias,a.note].filter(Boolean).join(' · '))+'">'+avatar(i)+'<span class="truncate"><strong class="truncate">'+esc(a.name)+'</strong>'+(mini?'':'<small class="truncate">'+esc(sub)+'</small>')+'</span></span>';
}
function pin(sid){
 const on=pins.includes(sid);
 return '<button class="pin '+(on?'on':'')+'" '+attr('pin',sid)+' title="'+(on?'取消固定':'固定到总览')+'" aria-label="'+(on?'取消固定':'固定到总览')+'">'+(on?'✓':'＋')+'</button>';
}
function side(){
 if(!snap)return;
 const q=$('#query').value.trim().toLowerCase(), latest=snap.runs.filter(r=>r.latest&&[r.project,r.title,r.sid].join(' ').toLowerCase().includes(q));
 const block=(title,rows)=>!rows.length?'':'<div class="group">'+title+'<span>'+rows.length+'</span></div>'+rows.map(r=>{
 const detail=snap.detail?.run.sid===r.sid;
 return '<div class="session '+(detail?'chosen':'')+'"><button class="pick" '+attr('pick',r.tid)+' title="'+esc(r.title)+'"><span class="truncate">'+esc(r.title)+'</span><small><i class="dot '+r.status+'"></i><span class="truncate">'+esc(r.project||'本机')+' · '+(r.status==='live'?'运行中':stamp(r.start))+'</span></small></button>'+pin(r.sid)+'</div>';
 }).join('');
 const recent=latest.filter(r=>r.status!=='live'&&!pins.includes(r.sid));
 refreshBlock($('#sessions'),(block('活跃对话',latest.filter(r=>r.status==='live'))+block('已固定',latest.filter(r=>r.status!=='live'&&pins.includes(r.sid)))+block('最近对话',recent))||'<div class="empty">没有匹配的对话</div>');
 $('#boardCount').textContent=snap.boards.length;$('#home').classList.toggle('on',!page);
}
function quota(layout){
 const q=snap.quota;
 if(!q?.windows?.length)return '';
 const current=q.windows.filter(w=>Number.isInteger(w.minutes)&&w.minutes>0&&
   Number.isFinite(w.used)&&w.used>=0&&w.used<=100&&
   (w.reset||q.at+w.minutes*60000)>snap.now).sort((a,b)=>a.minutes-b.minutes);
 if(!current.length)return '';
 const asOf=snap.now-q.at<86400000?clock(q.at).slice(0,5):date(q.at);
 const rows=current.map(w=>{
  const title=(w.minutes%1440===0?w.minutes/1440+' 天':w.minutes%60===0?w.minutes/60+' 小时':w.minutes+' 分钟')+'额度';
  const remaining=+(100-w.used).toFixed(1);
  return '<div class="quotaWindow"><div class="split"><span>'+title+'</span><strong>剩余 '+remaining+'%</strong></div>'+
   '<div class="track" role="meter" aria-label="'+title+'剩余" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+remaining+'"><i style="width:'+remaining+'%"></i></div>'+
   '<div class="muted">'+(w.reset?stamp(w.reset)+' 重置 · ':'')+asOf+' 快照</div></div>';
 }).join('');
 return '<div class="'+layout+(current.length>1?' dual':'')+'">'+rows+'</div>';
}
const stat=(name,value,suffix='')=>'<div class="stat"><span>'+name+'</span><b class="num">'+value+'<small>'+suffix+'</small></b></div>';
function summary(b){
 const sub=b.agents.slice(1), amt=b.usage?.total_tokens;
 return '<section class="panel"><div class="cap split"><div style="min-width:0"><div class="title"><button class="boardname truncate" '+attr('pick',b.run.tid)+'>'+esc(b.run.title)+'</button>'+pill(phase(b.agents[0]))+'</div><div class="meta">'+esc(b.run.project)+' · '+stamp(b.run.start)+' 开始 · '+sub.length+' 个子代理 · 本轮 '+compact(amt)+(b.partial?'*':'')+' / 对话累计 '+compact(b.cumulative)+' tokens</div></div><div class="capside">'+pin(b.run.sid)+'<button class="arr" '+attr('pick',b.run.tid)+'>流转图 →</button><button class="small fast" '+attr('contextPick',b.run.tid)+'>上下文</button><button class="small fast" '+attr('reviewPick',b.run.tid)+'>复盘</button></div></div>'+
 '<div class="gridhead"><span>代理 / 分工</span><span>状态</span><span>最近动作</span><span class="center">工具</span><span class="center">联络</span><span class="right">Tokens</span><span class="right">用时</span></div>'+
 b.agents.map((a,i)=>'<button class="subrow" '+attr('agent',a.id)+' data-turn="'+b.run.tid+'">'+who(a,i)+pill(phase(a))+'<span class="activity truncate" title="'+esc(a.activity)+'">'+esc(a.activity||'等待公开活动')+'</span><span class="num center">'+a.tools+'</span><span class="num center">'+a.contacts+'</span><span class="num right">'+amount(a)+'</span><span class="muted num right">'+duration(elapsed(a))+'</span></button>').join('')+'</section>';
}
function overview(){
 const boards=snap.boards.filter(b=>b.agents.length), nr=snap.runs.filter(r=>r.latest&&r.status==='live').length;
 const subs=boards.flatMap(b=>b.agents.slice(1));
 const active=subs.filter(a=>phase(a)==='live').length;
 const count=boards.some(b=>b.usage)?sum(boards,b=>total(b)||0):null;
 const partial=boards.some(b=>b.partial);
 return '<div class="split top"><div><h1>实时总览</h1><div class="meta">本机有 '+nr+' 个活跃对话，当前显示 '+boards.length+' 个对话的最新一轮</div></div><button class="small" data-action="choose">＋ 选择对话</button></div>'+
 '<section class="stats">'+stat('活跃对话',nr)+stat('子代理运行中',active,'/ '+subs.length)+stat('工具调用',sum(boards,b=>sum(b.agents,a=>a.tools)))+stat('所选轮次 Tokens',compact(count)+(partial?'*':''))+quota('stat quota')+'</section>'+
 (boards.map(summary).join('')||'<section class="panel empty">暂无监看项。点击对话旁的 ＋ 固定到总览，或开启自动加入活跃对话。</section>')+
 '<div class="muted">'+(partial?'* 部分线程尚未上报用量。 ':'')+'用量按以上对话的最新轮次求和，包含缓存输入。联络按发送或接收的互动计数，不含分派和最终答复。</div>';
}
function lanes(d){
 const low=Math.min(...d.agents.flatMap(a=>a.spans.map(x=>x.start)));
 const high=Math.max(low+1,...d.agents.flatMap(a=>a.spans.map(x=>x.end||(x.state==='live'?snap.now:x.last))));
 const pct=t=>Math.min(100,Math.max(0,100*(t-low)/(high-low)));
 let s='<section class="panel lanes"><div class="cap split"><h2>并行时间线</h2><div class="legend"><i></i>工具或进度<i class="sq"></i>通信或成果　点击代理筛选</div></div>';
 d.agents.forEach((a,i)=>{
 const bars=a.spans.map(p=>{
 const l=pct(p.start),r=pct(p.end||(p.state==='live'?snap.now:p.last));
 return '<i class="bar '+p.state+'" style="left:'+Math.min(99.7,l)+'%;width:'+Math.max(.25,r-l)+'%" title="'+clock(p.start)+' — '+(p.end?clock(p.end):label[p.state])+'"></i>';
 }).join('');
 const ticks=d.events.filter(e=>e.src===a.id||e.dst===a.id).slice(-280).map(e=>'<i class="tick '+e.kind+'" style="left:'+pct(e.at)+'%" title="'+clock(e.at)+' · '+(e.kind==='tool'?esc(e.text):kind[e.kind])+'"></i>').join('');
 s+='<button class="lane '+(selected===a.id?'sel':'')+'" style="'+tone(i)+'" '+attr('filter',a.id)+'>'+who(a,i)+'<span class="axis">'+bars+ticks+'</span><span class="num">'+duration(elapsed(a))+'</span>'+pill(phase(a))+'</button>';
 });
 return s+'<div class="lane scaleRow"><span></span><div class="scale">'+[0,.25,.5,.75,1].map(x=>'<span>'+clock(low+(high-low)*x)+'</span>').join('')+'</div></div></section>';
}
function usageView(d){
 const fields=['input_tokens','cached_input_tokens','output_tokens','total_tokens'];
 const row=(a,i)=>'<div class="usage">'+(i<0?'<b>本轮合计'+(d.partial?'*':'')+'</b>':who(a,i))+fields.map((f,k)=>'<span class="num">'+int(a.usage?.[f])+(k===3&&i>=0&&total(d)?'<div class="track"><i style="background:'+colors[i%colors.length][0]+';width:'+100*(total(a)||0)/total(d)+'%"></i></div>':'')+'</span>').join('')+'</div>';
 return '<div class="scroll"><div class="usewrap"><div class="usage h"><span>代理</span><span>输入</span><span>其中缓存</span><span>输出</span><span>总 Tokens</span></div>'+d.agents.map(row).join('')+row(d,-1)+'</div></div><p class="muted pad"><b>整个对话累计 '+int(d.cumulative)+' tokens</b>（含历史子代理，按最新记录统计）。上表仅统计选中轮次，缓存已计入输入。多次调用会重复使用上下文，合计可能高于上下文窗口。'+(d.partial?' * 部分线程没有用量记录，合计仅含已上报部分。':'')+'</p>';
}
function activity(d){
 const people=d.agents;
 const whoId=id=>{const i=people.findIndex(a=>a.id===id);return who(people[i],i,true)};
 const events=d.events.filter(e=>!selected||selected===e.src||selected===e.dst);
 const tabs={all:['全部动态',events],result:['任务成果',events.filter(e=>e.kind==='result')],tool:['工具调用',events.filter(e=>e.kind==='tool')],msg:['代理通信',events.filter(e=>e.kind==='msg'||e.kind==='task'||(e.kind==='result'&&e.dst))],usage:['Token 用量',[]]};
 let s='<section class="panel"><div class="tabs">'+Object.entries(tabs).map(([key,[title,ev]])=>'<button class="'+(filter===key?'on':'')+'" '+attr('tab',key)+'>'+title+(key!=='usage'?'<small>'+ev.length+'</small>':'')+'</button>').join('')+'</div>';
 if(filter==='usage')return s+usageView(d)+'</section>';
 let list=tabs[filter][1];
 s+='<div class="filters">'+[{id:'',name:'所有代理'},...people].map(a=>'<button class="chip '+(selected===a.id?'on':'')+'" '+attr('filter',a.id)+'>'+esc(a.name)+'</button>').join('')+'<span class="muted">最新在前</span></div>';
 if(filter==='tool'&&list.length){
  const names=new Map();
  for(const ev of list)names.set(ev.text,(names.get(ev.text)||0)+1);
  s+='<div class="filters">'+[...names].sort((a,b)=>b[1]-a[1]).slice(0,18).map(([t,n])=>'<button class="chip '+(scope===t?'on':'')+'" '+attr('scope',t)+'>'+esc(t)+' × '+n+'</button>').join('')+(scope?'<button class="chip" data-action="scope">全部工具</button>':'')+'</div>';
  if(scope)list=list.filter(e=>e.text===scope);
 }
 if(!list.length)s+='<div class="empty">'+({tool:'当前筛选下还没有工具调用记录',result:'尚未收到最终答复，进度消息可在全部动态中查看',msg:'当前筛选下没有可见的代理通信'}[filter]||'等待新的公开活动')+'</div>';
 for(const e of list.slice(-limit).reverse()){
 const id=e.at+'-'+e.src+'-'+e.kind, open=expanded.has(id);
 let text=e.text;
 let heading='';
 if(e.kind==='tool'){
  heading='<span class="evtitle">'+esc(text)+'</span>'+pill(e.status)+'<span class="muted">'+(e.end?duration(e.end-e.at):'')+'</span>';text='';
 }else if(e.kind==='task')heading=text?'<span class="muted">任务标签</span>':'<span class="muted">已分派任务，未提供正文</span>';
 else if(e.kind==='msg')heading='<span class="muted">记录了发送动作，未提供正文</span>';
 const long=text.length>90||text.split('\n').length>2;
 s+='<article class="ev"><time>'+clock(e.at)+'</time><div style="min-width:0"><div class="line">'+whoId(e.src)+(e.dst?'<span class="muted">→</span>'+whoId(e.dst):'')+'<span class="tag '+e.kind+'">'+kind[e.kind]+'</span>'+heading+'</div>'+(text?'<div class="bodytext '+(long&&!open?'fold':'')+'">'+esc(text)+'</div>':'')+(long?'<button class="more" '+attr('expand',id)+'>'+(open?'收起':'展开全文')+'</button>':'')+'</div></article>';
 }
 return s+(list.length>limit?'<button class="more pad" data-action="more">再看较早的记录</button>':'')+'</section>';
}
function render(){
 if(!snap)return;
 const map=!!snap.detail&&view==='flow';
 document.body.classList.toggle('flowing',!!snap.detail);
 const mapSpace=$('.mapViewport');
 const sameMap=map&&mapSpace&&graphState.turn===snap.detail.run.tid;
 const x=sameMap?mapSpace.scrollLeft:0,y=sameMap?mapSpace.scrollTop:0;
 const questionLeft=sameMap?$('.pocketQ')?.scrollLeft:0,peerTop=sameMap?$('.peerGrid')?.scrollTop:0;
 if(sameMap&&graphState.trace>=0)return;
 side();
 renderTurnNav(snap.detail);
 const node=$('#main'),pos=node.querySelector('.tabs')?.scrollLeft||0, table=node.querySelector('.scroll')?.scrollLeft||0;
 if(node.contains(document.activeElement)&&document.activeElement.tagName==='SELECT')return;
 if(window.getSelection()?.toString() && node.contains(window.getSelection()?.anchorNode))return;
 const focus=document.activeElement;
 const remember=node.contains(focus)&&focus.dataset.action?[focus.dataset.action,focus.dataset.id]:null;
 if(view==='replay'&&frozen&&node.querySelector('.playback')&&snap.detail?.run.tid===frozen.run.tid){
  refreshBlock($('.deskTitle'),turnHeading(frozen));return;
 }
 const contextUI=view==='context'&&snap.detail;
 const saved=contextUI?ContextView.capture(node):null;
 refreshBlock(node,snap.detail?detail(snap.detail):overview());
 if(contextUI)ContextView.mount(node,saved);
 if(view==='replay'&&frozen&&$('#past')&&!$('#past').hasChildNodes())seek();
 if(map&&$('.mapViewport')){
  $('.mapViewport').scrollLeft=x;$('.mapViewport').scrollTop=y;
  if($('.pocketQ'))$('.pocketQ').scrollLeft=questionLeft||0;
  if($('.peerGrid'))$('.peerGrid').scrollTop=peerTop||0;
 }
 if(node.querySelector('.tabs'))node.querySelector('.tabs').scrollLeft=pos;
 if(node.querySelector('.scroll'))node.querySelector('.scroll').scrollLeft=table;
 if(remember)[...node.querySelectorAll('button')].find(b=>b.dataset.action===remember[0]&&b.dataset.id===remember[1])?.focus({preventScroll:true});
}
function notify(text){
 $('#toast').textContent=text;$('#toast').style.display='block';clearTimeout(notify.t);notify.t=setTimeout(()=>$('#toast').style.display='none',2300);
}
async function sync(){
 clearTimeout(timer);
 const v=++token;
 controller?.abort();controller=new AbortController();
 const abort=controller, timeout=setTimeout(()=>abort.abort(),10000);
 let needsLaunch=false;
 try{
  for(const [sid,when] of guarded)if(Date.now()-when>120000)guarded.delete(sid);
  const watched=[...new Set([...pins,...(auto?[...guarded.keys()]:[])])].slice(0,20);
  const args=new URLSearchParams({turn:page,pins:watched.join(','),auto:auto?'1':'0'});
  if(view==='context'&&page)ContextView.request(args);
  const res=await fetch('/api/live?'+args,{headers:sourceHeaders(),cache:'no-store',signal:controller.signal});
  const data=await res.json();
  if(token!==v)return;
  if(res.status!==404)updateSource(data.source,data.error);
  if(res.status===403){
   needsLaunch=true;
   online=false;
   $('#sync').innerHTML='<i class="dot failed"></i>链接已失效';
   $('#notice').hidden=false;
   $('#notice').textContent='请双击 Codex-Monitor.exe 或原启动脚本，使用自动打开的新页面。刷新旧链接无法恢复访问。'+(lastUpdate?' 下方是 '+clock(lastUpdate)+' 的旧数据。':'');
   if(!snap)$('#main').innerHTML='';
   return;
  }
  if(!res.ok){if(res.status===404&&page){page='';focused='';notify('该轮次暂时不可用，已返回总览');return sync()}throw new Error(data.error||'请重新打开看板程序')}
  if(auto)for(const r of data.runs)if(r.latest&&r.status==='live')guarded.set(r.sid,Date.now());
  if(focused&&page){
   const head=data.runs.find(r=>r.sid===focused&&r.latest);
   if(head&&head.tid!==page&&(view==='work'||view==='context'||view==='flow'&&graphState.trace<0)){resetDesk();page=head.tid;selected='';scope='';return sync()}
  }
  snap=data;online=true;lastUpdate=data.now;
  $('#notice').hidden=true;$('#sync').innerHTML='<i class="dot live"></i>本机同步 · '+clock(data.now);
  render();
 }catch(e){
  if(token!==v)return;
  online=false;$('#sync').innerHTML='<i class="dot failed"></i>同步暂停';
  $('#notice').hidden=false;
  $('#notice').textContent=(e instanceof TypeError||e.name==='AbortError'?'无法连接本机服务。请重新打开看板程序，使用自动打开的新页面。':e.message)+(lastUpdate?' 当前为 '+clock(lastUpdate)+' 的旧数据，运行状态待确认。':'')+' 每 2 秒重试。';
  if(!snap)$('#main').innerHTML='';
 }finally{
  clearTimeout(timeout);
  if(token===v&&!needsLaunch)timer=setTimeout(sync,2000);
 }
}
function openPage(tid='',aid='',mode='flow'){
 if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
 resetDesk();view=mode;
 page=tid;selected=aid;filter='all';scope='';limit=65;expanded.clear();document.body.classList.remove('show');
 const item=snap?.runs.find(r=>r.tid===tid);
 focused=item?.latest?item.sid:'';
 window.scrollTo(0,0);sync();
}
document.addEventListener('click',e=>{
 const button=e.target.closest('[data-action]');
 if(!button){if(!e.target.closest('aside'))document.body.classList.remove('show');return}
 const action=button.dataset.action,id=button.dataset.id||'';
 if(action==='contextPick')return openPage(id,'','context');
 if(view==='context'&&action.startsWith('ctx'))return ContextView.action(action,id,button);
 switch(action){
 case 'home':return openPage();
 case 'reviewPick':return openPage(id,'','review');
 case 'pick':{
  if(button.classList.contains('turnStop')){
   if(id!==page)openPage(id,'',view);
   return;
  }
  if(button.classList.contains('pick')){
   const head=snap.runs.find(r=>r.tid===id),old=railMemory.get(head?.sid);
   // A new or running turn takes priority over an old reading position.
   if(old?.latest===id&&head.status!=='live')return openPage(old.tid,'',view==='context'?'context':'flow');
   if(view==='context')return openPage(id,'','context');
  }
  return openPage(id);
 }
 case 'agent':return openPage(button.dataset.turn,id,'work');
 case 'menu':document.body.classList.toggle('show');return;
 case 'choose':document.body.classList.add('show');$('#query').focus();return;
 case 'refresh':return sync();
 case 'help':return $('#info').showModal();
 case 'close':return $('#info').close();
 case 'pin':
  if(pins.includes(id)){pins=pins.filter(p=>p!==id);notify('已取消固定，自动模式仍会显示活跃对话')}
  else if(pins.length<20){pins.push(id);notify('已固定到实时总览')}
  else{notify('最多固定 20 个对话');return}
  localStorage.setItem('pins',pins.join(','));return sync();
 case 'tab':filter=id;scope='';limit=65;if(id==='usage')selected='';break;
 case 'filter':selected=selected===id?'':id;scope='';limit=65;if(filter==='usage')filter='all';break;
 case 'scope':scope=id===scope?'':id;limit=65;break;
 case 'expand':if(expanded.has(id))expanded.delete(id);else expanded.add(id);break;
 case 'more':limit+=65;break;
 default: return deskAction(action,id,button);
 }
 render();
});
$('#auto').onchange=e=>{auto=e.target.checked;localStorage.setItem('auto',auto?'1':'0');guarded.clear();sync()};
$('#query').oninput=side;
document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.classList.remove('show')});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync()});
// A tab carries an opaque handle. No path or credentials go in the query string.
const sourceDialog=$('#sourceDialog'), logsOnly=sessionStorage.getItem('logsOnly')==='1';
function sourceHeaders(){
 return {'X-Board-Key':key,'X-Board-Source':sessionStorage.getItem('boardSource')||'','X-Board-Logs':logsOnly?'1':'0'};
}
function showSources(){if(!sourceDialog.open)sourceDialog.showModal()}
$('#chooseSource').onclick=showSources;
$('#sourceProgress').onclick=showSources;
$('#sourceClose').onclick=()=>sourceDialog.close();
let locationRequest=0;
function hideLocation(){
 ++locationRequest;
 $('#showLocation').setAttribute('aria-expanded','false');
 $('#showLocation').textContent='查看实际路径';
 $('#sourcePath').hidden=true;
 $('#sourcePath').textContent='';
}
sourceDialog.addEventListener('close',()=>{
 hideLocation();
 $('#sourceMatches').hidden=true;$('#sourceMatches').replaceChildren();
 $('#sourceStatus').hidden=true;
});
$('#showLocation').onclick=async()=>{
 if(!$('#sourcePath').hidden)return hideLocation();
 const request=++locationRequest;
 let text;
 try{
  const res=await fetch('/api/source/location',{headers:sourceHeaders(),cache:'no-store'});
  if(!res.ok)throw Error();
  const data=await res.json();
  text='数据目录  '+data.home+(data.database&&data.database!==data.home?'\n数据库目录  '+data.database:'');
 }catch(error){text='路径暂不可用，请重新选择目录。'}
 if(!sourceDialog.open||request!==locationRequest)return;
 $('#sourcePath').textContent=text;
 $('#sourcePath').hidden=false;
 $('#showLocation').textContent='隐藏路径';
 $('#showLocation').setAttribute('aria-expanded','true');
};
function updateSource(data,error){
 const logs=data?.mode==='jsonl', badge=error?'检查':logs?'JSONL':data?'SQLite':'';
 const progress=$('#sourceProgress');
 $('#sourceType').textContent=badge;
 $('#chooseSource').classList.toggle('caution',!!error||!!logs);
 $('#sourcePlace').textContent=data?.location||'';
 $('#sourceName').textContent=error?'无法同步':logs?'JSONL 会话日志':data?'SQLite 数据库':'正在检测';
 const files=logs?'已扫描 '+data.indexed+' / '+data.files+' 个文件':data?[data.state,data.history].join('  ·  '):'';
 const tags=[];
 if(data?.separate)tags.push('独立数据库目录');
 if(data?.adapted)tags.push('已适配字段');
 if(data?.limited)tags.push('仅检查最近 '+data.files+' 个文件');
 if(data?.compressed)tags.push(data.compressed+' 个 .zst 压缩文件未读取');
 if(data?.unreadable)tags.push(data.unreadable+' 个文件不可读');
 if(data?.skipped)tags.push('跳过 '+data.skipped+' 条过大或无效的记录');
 $('#sourceFiles').textContent=[files,...tags].filter(Boolean).join('  ·  ');
 $('#sourceReason').textContent=error||data?.note||(data?'已匹配本机对话与轮次记录。':'');
 progress.hidden=!logs;
 if(logs)progress.textContent=(data.indexing?'正在索引日志':'JSONL 模式')+'  ·  '+files+'  ·  部分数据可能不完整　查看来源 ↗';
}
for(const button of document.querySelectorAll('[data-read]')){
 const selected=(button.dataset.read==='logs')===logsOnly;
 button.setAttribute('aria-pressed',String(selected));
 button.onclick=()=>{
  if(selected)return;
  sessionStorage.setItem('logsOnly',logsOnly?'0':'1');
  location.reload();
 };
}
$('#sourceReset').onclick=()=>{
 sessionStorage.removeItem('boardSource');sessionStorage.removeItem('logsOnly');location.reload();
};
let choosing=false;
document.addEventListener('keydown',e=>{
 if(choosing&&sourceDialog.open&&e.key==='Escape')e.preventDefault();
});
sourceDialog.addEventListener('cancel',e=>{if(choosing)e.preventDefault()});
function matches(data){
 const list=$('#sourceMatches');
 list.replaceChildren();
 for(const item of data.matches){
  const option=document.createElement('button');
  option.textContent=item.path;
  const label=document.createElement('small');
  label.textContent=item.summary+'　·　选择此目录 →';option.append(label);
  option.onclick=()=>pickSource('select',item.id);
  list.append(option);
 }
 list.hidden=!data.matches.length;
 $('#sourceStatus').textContent=data.message;
 if(!list.hidden)list.scrollIntoView({block:'nearest'});
}
async function pickSource(mode,candidate=''){
  if(choosing)return;
  choosing=true;
  const status=$('#sourceStatus');
  status.hidden=false;status.textContent=mode==='discover'?'正在查询本机 Everything 索引…':mode==='select'?'正在连接…':'请在 Windows 弹出的窗口中选择，取消将保留现有设置。';
  for(const b of sourceDialog.querySelectorAll('button'))b.disabled=true;
  try{
   const res=await fetch('/api/source/'+mode,{method:'POST',headers:{...sourceHeaders(),'X-Board-Candidate':candidate}});
   const data=await res.json();
   if(!res.ok)throw new Error(data.error||'无法选择目录，请重新打开看板。');
   if(data.cancelled){status.textContent='已取消，当前数据源保持不变。';return}
   if(data.matches)return matches(data);
   sessionStorage.setItem('boardSource',data.source);
   sessionStorage.removeItem('logsOnly');
   location.reload();
  }catch(error){
   status.textContent=error instanceof TypeError?'无法连接本机服务。请重新打开看板。':error.message;
  }finally{
   choosing=false;
   for(const b of sourceDialog.querySelectorAll('button'))b.disabled=false;
  }
}
for(const button of document.querySelectorAll('[data-dir]'))button.onclick=()=>pickSource(button.dataset.dir);
// Each wire below represents one logged handoff, or one explicit user input / answer.
// The left and right hubs are two appearances of the same primary thread.
const graphState={choice:'',trace:-1,playing:0,zoom:1,turn:'',panel:false,wide:false,timer:0};
const flowGlyphs={
 flow:'M3 6h5l5 12h8M3 18h5L13 6h8M3 12h18',
 ask:'M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2M8 10h8M8 13h4',
 root:'M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5v5',
 collect:'M12 2 22 9l-10 7L2 9zM2 14l10 7 10-7M12 6v6M9 9h6',
 end:'M6 2h8l5 5v15H5V2h1M14 2v6h5M8 13h8M8 17h5',
 zoom:'M3 9V3h6M15 3h6v6m0 6v6h-6M9 21H3v-6',
 tools:'M4 4l16 16M19 5l-5 5M9 15l-5 5M15 5l4-1v4M4 4l4 1-3 3z',
 clock:'M12 7v6l4 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
 layers:'m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
 check:'m5 12 4 4 10-10',play:'M7 4v16l13-8Z',
 file:'M7 13 15 5a3 3 0 1 1 4 4L9 19a5 5 0 0 1-7-7L13 1'
};
const graphIcon=(k,z=16)=>`<svg width="${z}" height="${z}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${flowGlyphs[k]}"/></svg>`;
const graphicPalette=['#61d7fc','#ad98ff','#ffb86d','#fb8caa','#72e8bc','#79afff'];
const agentColor=i=>graphicPalette[i%graphicPalette.length];
const routeText=(s,n=45)=>{const chars=Array.from(textOnly(s));return esc(chars.slice(0,n).join('')+(chars.length>n?'…':''))};
const qp=(q,i)=>i===0?'首问':'追问 '+i;
function clearRoute(){
 clearInterval(graphState.playing);clearTimeout(graphState.timer);
 Object.assign(graphState,{choice:'',trace:-1,playing:0,zoom:1,turn:'',panel:false,wide:false,timer:0});
}
function routeModel(d){
 const stats=Routes.compute(d),root=d.run.sid,people=d.agents,questions=d.questions||[];
 const name=id=>people.find(a=>a.id===id)?.name||'未标注的线程';
 const person=id=>people.findIndex(a=>a.id===id);
 const trace=questions.map((q,i)=>({at:q.at,k:'q'+i,from:'你',to:'主代理',caption:qp(q,i),body:q.text,qn:i}));
 // Keep primary handoffs and peer traffic in separate layout regions. A peer
 // link's geometric midpoint can lie inside any intervening agent's card.
 const linksByIndex=new Map(),lanes=new Map(),pairs=new Map();
 for(const [i,link] of stats.links.entries()){
  for(const j of link.indices)linksByIndex.set(j,i);
  const edge={...link,ref:'l'+i};
  if(link.src===root||link.dst===root){
   const outgoing=link.src===root,index=person(outgoing?link.dst:link.src)-1;
   const key=index+(outgoing?'out':'in');
   if(!lanes.has(key))lanes.set(key,{index,outgoing,edges:[]});
   lanes.get(key).edges.push(edge);
  }else{
   const from=person(link.src)-1,to=person(link.dst)-1;
   const a=Math.min(from,to),b=Math.max(from,to),key=a+':'+b;
   if(!pairs.has(key))pairs.set(key,{a,b,edges:[]});
   pairs.get(key).edges.push({...edge,reverse:from===b});
  }
 }
 const order={task:0,result:1,msg:2};
 for(const lane of lanes.values())lane.edges.sort((a,b)=>order[a.kind]-order[b.kind]);
 const peers=[...pairs.values()].sort((x,y)=>x.a-y.a||x.b-y.b);
 for(const pair of peers)pair.edges.sort((a,b)=>a.reverse-b.reverse||order[a.kind]-order[b.kind]);
 const toolStacks=stats.agents[0]?.tools||[];
 for(const [j,e] of d.events.entries()){
  const f=stats.finals.includes(j);
  if(!f&&!linksByIndex.has(j)&&!(people.length===1&&['tool','progress'].includes(e.kind)))continue;
  let k=f?'answer':linksByIndex.has(j)?'l'+linksByIndex.get(j):'root';
  if(e.kind==='tool')k='t'+toolStacks.findIndex(t=>t.indices.includes(j));
  trace.push({at:e.at,k,from:name(e.src),to:f?'你':e.dst?name(e.dst):e.text,caption:f?'最终答复':e.kind==='result'?'交回成果':kind[e.kind],body:e.text,event:j});
 }
 trace.sort((a,b)=>a.at-b.at);
 return {stats,people,root,questions,trace,name,lanes,peers,toolStacks,d};
}
function compactGraph(m){
 const {questions,d,people,stats}=m;
 const pair=m.peers.find(p=>p.edges.some(e=>e.ref===graphState.choice));
 const cell=(key,t,small,c='#64e0cb')=>'<button '+attr('inspect',key)+' style="--route:'+c+'" class="miniStop '+(graphState.choice===key?'picked':pair&&(key==='a'+pair.a||key==='a'+pair.b)?'linked':'')+'"><b>'+t+'</b><span>'+small+'</span></button>';
 const steps=questions.map((x,i)=>cell('q'+i,qp(x,i)+' · '+clock(x.at),routeText(x.text||'仅附件',28),'#8dc5ff')).join('');
 const subs=people.slice(1).map((a,i)=>{
   const item=stats.agents[i+1], toolCount=item.tools.reduce((n,t)=>n+t.count,0);
   const edges=[...m.lanes.values()].filter(l=>l.index===i).flatMap(l=>l.edges);
   return '<div>'+cell('a'+i,esc(a.name),label[phase(a)]+' · '+toolCount+' 次工具',agentColor(i))+
   '<div class="miniEdges">'+edges.map(l=>'<button '+attr('inspect',l.ref)+' class="'+(graphState.choice===l.ref?'picked':'')+'">'+esc(m.name(l.src))+' → '+esc(m.name(l.dst))+' · '+kind[l.kind]+' '+l.count+'</button>').join('')+'</div></div>';
 }).join('');
 const output=stats.finals.at(-1);
 return '<div class="pocket"><div class="pocketQ">'+steps+'</div><span>↓</span>'+cell('root','主代理','接收提问 · '+label[phase(people[0])])+
  (subs?'<div class="miniAgents">'+subs+'</div>'+cell('merge','主代理汇合',stats.agents[0].received.length+' 条接收记录'):'')+
  (output!=null?'<span>↓</span>'+cell('answer','最终答复',routeText(d.events[output].text,50)):'<span>尚无最终答复记录</span>')+'</div>';
}
function graphMap(m){
 if(innerWidth<=740&&graphState.zoom===1)return compactGraph(m);
 const {stats,people,root,questions,d,trace,lanes,peers}=m;
 const agents=people.slice(1),subs=agents.length>0,rows=subs?agents:m.toolStacks.slice(0,5);
 const h=Math.max(318,rows.length*100+36,questions.length*67+34),cy=h/2,w=1220;
 const pos=(i,n,step)=>cy+(i-(n-1)/2)*step,ay=i=>pos(i,rows.length,Math.min(110,(h-22)/Math.max(rows.length,1))),qy=i=>pos(i,questions.length,Math.min(83,(h-18)/Math.max(questions.length,1)));
 const state=graphState,choice=state.choice,focus=trace[state.trace];
 const mainC='#49e4dc',outC='#7ff3b6',inC='#7bb6ff';
 let paths='',chips='',nodes='';
 const curved=(x,y,u,v)=>`M${x} ${y} C${x+(u-x)*.46} ${y} ${u-(u-x)*.46} ${v} ${u} ${v}`;
 const dispatch=316,merge=940,left=512,right=746;
 let uid=0;
 // Spread hub contacts over an arc. Place inward arrowheads on each
 // sender's straight segment, where the rows still have full separation.
 const port=(i,n)=>{const dy=(i-(n-1)/2)*Math.min(20,68/Math.max(1,n-1));return {dx:Math.sqrt(52**2-dy**2),y:cy+dy}};
 const towardHub=(x,y,hub,p)=>`H${x} C${x+22} ${y} ${hub-p.dx-22} ${p.y} ${hub-p.dx} ${p.y}`;
 function wire(key,path,color,adjacent=[],dashed=false,caption='',marker='end'){
  const lit=choice===key||adjacent.includes(choice);
  const linkId='pipe'+(uid++);
  const animation=lit&&(state.playing||focus?.k===key);
  paths+=`<g style="--route:${color}" class="wire ${lit?'lit':choice?'quiet':''}" ${attr('inspect',key)}><title>${esc(caption||'查看传递记录')}</title>
   <path d="${path}" class="shadowline"/>
   <defs><marker id="head${linkId}" orient="auto" markerWidth="7" markerHeight="7" refX="6" refY="3.5" markerUnits="userSpaceOnUse"><path d="M0 0L7 3.5 0 7 1.3 3.5Z" fill="${color}"/></marker></defs>
   <path id="${linkId}" d="${path}" class="channel" marker-${marker}="url(#head${linkId})" ${dashed?'stroke-dasharray="5 6"':''}/>
   <path d="${path}" class="hitArea"/>
   ${animation?`<circle r="4" fill="#fff"><animateMotion dur="1.35s" repeatCount="indefinite" path="${path}"/></circle>`:''}
   </g>`;
 }
 function count(key,x,y,label,color,description){
  const width=Math.min(76,Math.max(44,Array.from(label).reduce((v,c)=>v+(c.charCodeAt(0)>255?12:7),0)+14));
  chips+=`<g class="routePill ${choice===key?'picked':''}" ${attr('inspect',key)} style="--route:${color}" transform="translate(${x},${y})"><title>${esc(description)}</title><rect x="-${width/2}" y="-11" width="${width}" height="22" rx="11"/><text y="4" text-anchor="middle">${esc(label)}</text></g>`;
 }
 function place(key,x,y,width,height,color,html,extra=''){
  nodes+=`<button ${attr('inspect',key)} class="station ${choice===key?'picked':''} ${extra}" style="--route:${color};left:${100*x/w}%;top:${100*y/h}%;width:${100*width/w}%;height:${100*height/h}%">${html}</button>`;
 }
 function core(key,x,c,icon,title,info){
  const orbit=`<svg viewBox="0 0 120 120" class="orbit" aria-hidden="true">
  <circle cx="60" cy="60" r="54" stroke-dasharray="1 6"/><circle cx="60" cy="60" r="46" stroke-dasharray="90 9 7 15 40 38" stroke-width="1.5"/>
  <circle cx="60" cy="60" r="37" class="planet"/><path d="M60 2v8M60 110v8M2 60h8M110 60h8" stroke-width="2"/></svg>`;
  place(key,x-70,cy-60,140,120,c,`${orbit}${graphIcon(icon,37)}<span class="hubLabel">${title}<small>${esc(info)}</small></span>`,'hub');
 }
 questions.forEach((q,i)=>{
   const y=qy(i),key='q'+i;
   wire(key,`M210 ${y} `+towardHub(228,y,dispatch,port(i,questions.length)),inC,['root'],false,qp(q,i),'mid');
   place(key,13,y-27,197,54,inC,`<span class="qHead">${graphIcon('ask',13)}${qp(q,i)} <time>${clock(q.at)}</time>${q.attachments?graphIcon('file',12):''}</span><strong>${esc(textOnly(q.text)||'仅附件')}</strong>`,'bubble');
 });
 if(!questions.length)place('root',15,cy-26,185,52,inC,'未记录提问正文','bubble');
 core('root',dispatch,mainC,'root','主代理',subs?'分派与协调':'执行任务');
 const answers=stats.finals.map(i=>d.events[i]);
 const replies=stats.links.filter(l=>l.dst===root&&l.kind==='result').reduce((s,x)=>s+x.count,0);
 if(subs){
  // Fixed label columns with 26-unit sockets. The curves end before the
  // labels, so even a very tall fan of links never runs through another tag.
  for(const {index:i,outgoing,edges} of lanes.values()){
   const c=agentColor(i);
   edges.forEach((link,k)=>{
    const y=ay(i)+(k-(edges.length-1)/2)*26;
    const p=port(i+(k-(edges.length-1)/2)*.32,agents.length);
    const path=outgoing
     ?curved(dispatch+p.dx,p.y,left-91,y)+' H'+left
     :`M${right} ${y} `+towardHub(right+98,y,merge,p);
    const tag=link.kind==='result'?'交付':kind[link.kind],n=link.count;
    const description=m.name(link.src)+' → '+m.name(link.dst)+' · '+tag+' '+n+' 次';
    wire(link.ref,path,c,['a'+i,outgoing?'root':'merge'],link.kind==='msg',description,outgoing?'end':'mid');
    count(link.ref,outgoing?left-49:right+49,y,tag+(n>1?' '+(n>9999?compact(n):n):''),c,description);
   });
  }
  const pair=peers.find(p=>p.edges.some(e=>e.ref===choice));
  agents.forEach((a,i)=>{
   const c=agentColor(i),v=stats.agents[i+1],status=phase(a);
   const num=v.tools.reduce((s,t)=>s+t.count,0);
   place('a'+i,left,ay(i)-34,right-left,68,c,`<span class="agentSymbol">${avatar(i+1)}<i class="${status}">${status==='done'?'✓':status==='live'?'':'!'}</i></span><span class="agentInfo"><strong>${esc(a.name)}</strong><span>${esc(a.note||a.alias||label[status])}</span><small>${num} 次工具　${v.results.length} 份答复</small></span>`,'processor'+(pair&&(pair.a===i||pair.b===i)?' linked':''));
  });
 }else if(rows.length){
  rows.forEach((t,i)=>{
   const c=agentColor(i),key='t'+i;
   const p=port(i,rows.length);
   wire(key,curved(dispatch+p.dx,p.y,left,ay(i)),c,['root']);
   if(t.indices.some(ix=>['done','failed','stopped'].includes(d.events[ix].status)))wire(key,curved(right,ay(i),merge-p.dx,p.y),c,['merge']);
   place(key,left,ay(i)-29,right-left,58,c,`${graphIcon('tools',21)}<span class="agentInfo"><strong>${esc(t.name)}</strong><small>${t.count} 次调用 · ${t.failed} 次失败</small></span>`,'processor');
  });
 }else{
  if(answers.length)wire('root',curved(dispatch+52,cy,merge-52,cy),mainC,['merge']);
  place('root',489,cy-24,277,48,mainC,'本轮由主代理直接处理','bubble');
 }
 core('merge',merge,outC,'collect','主代理',subs?'汇合 · '+replies+' 份成果':'整理答复');
 if(answers.length)wire('answer',curved(merge+52,cy,1036,cy),outC,['merge']);
 const lastAnswer=answers.at(-1),finalStatus=phase(people[0]);
 place('answer',1036,cy-73,171,146,outC,`<span class="answerTop">${graphIcon('end',22)}${lastAnswer?'最终答复':finalStatus==='live'?'等待答复':'未见答复'}</span><span class="answerCopy">${lastAnswer?routeText(lastAnswer.text,70):finalStatus==='live'?'主代理仍在工作，提交后这里会亮起。':'本轮没有记录最终答复。'}</span><small>${lastAnswer?clock(lastAnswer.at)+'　查看 ↗':label[finalStatus]}</small>`,'answer '+(lastAnswer?'':'noanswer'));
 const titles=['你的提问','分派','子代理','汇合','交付'];
 const heads=[108,dispatch,(left+right)/2,merge,1121].map((x,i)=>`<span style="left:${100*x/w}%"><b>0${i+1}</b> ${!subs&&i===1?'处理':!subs&&i===2?'工具 · 前五项':titles[i]}</span>`).join('');
 const board=`<div class="routeArea" style="--boardH:${h};min-width:${Math.round(Math.max(880,state.zoom*985))}px;width:${state.zoom*100}%"><div class="routeLabels">${heads}</div><div class="net">
 <svg viewBox="0 0 ${w} ${h}" class="roads" aria-hidden="true">${paths}${chips}</svg>${nodes}</div></div>`;
 return board;
}
function routeDetail(m){
 const {stats,people,root,questions,d,trace,name}=m,s=graphState,key=s.choice|| (questions.length?'q0':'root');
 const num=Number(key.slice(1)),atIndex=trace[s.trace];
 let headline='',sub='',copy='',extra='',index=0,jump='',right='';
 const button=(a,id,t)=>`<button class="pathButton" ${attr(a,id)}>${t}</button>`;
 const list=(idxs)=>idxs.slice().reverse().map(j=>{
   const e=d.events[j];
   return `<button class="pathLine" ${attr('event',j)}><time>${clock(e.at)}</time><span>${esc(e.text?textOnly(e.text):eventName(e,d))}</span>↗</button>`;
 }).join('');
 if(key.startsWith('q')){
  const q=questions[num];if(!q)return '';
  headline=qp(q,num)+' · '+clock(q.at);
  sub='你　→　主代理';
  copy=esc(q.text||'仅附件')+(q.attachments?'　'+q.attachments+' 个附件':'');
  const next=questions[num+1]?.at||Infinity;
  const events=d.events.map((e,i)=>({e,i})).filter(({e})=>e.at>=q.at&&e.at<next);
  const count=k=>events.filter(x=>x.e.kind===k).length;
  const opts=events.filter(x=>x.e.kind!=='tool').map(x=>x.i);
  right=`<h4>${next===Infinity?'此后至本轮结束或当前':'到下一条追问前'} · 按时间统计</h4><p>${count('task')} 次分派　${count('tool')} 次工具调用　${count('result')} 份答复</p>${list(opts.slice(0,2).reverse())}`;
  jump=button('traceFrom',trace.findIndex(t=>t.k===key),'从这条提问追踪 →');
 }else if(key.startsWith('l')){
  const link=stats.links[num];if(!link)return '';
  headline=name(link.src)+' → '+name(link.dst);
  sub=link.kind==='result'?'交回成果':kind[link.kind];
  const j=atIndex?.k===key?atIndex.event:link.indices.at(-1);
  copy=esc(d.events[j].text||(link.kind==='task'?'本地记录没有提供任务正文。':'本地记录只包含联络方向和时间，无法确认消息内容或已读状态。'));
  right='<h4>'+link.count+' 条记录 · '+clock(link.first)+' 至 '+clock(link.last)+'</h4>'+list(link.indices);
  jump=button('event',j,'查看事件前后 ↗');
 }else if(key==='answer'){
  headline='主代理 → 你';sub='最终答复';
  if(stats.finals.length){const j=stats.finals.at(-1);copy=esc(d.events[j].text);jump=button('event',j,'展开完整答复 ↗')}
  else copy='等待本轮主代理的最终答复。';
  right='<h4>本轮答复</h4>'+list(stats.finals);
 }else if(key==='merge'){
  headline='子代理交回的成果';sub='主代理 · 汇合';
  const ix=stats.agents[0].received.filter(i=>d.events[i].kind==='result');
  copy=ix.length?'共收到 '+ix.length+' 份公开答复。点右侧记录查看每次交付。':'本轮尚无子代理交回的成果记录。';
  right=list(ix);jump=button('view','review','查看复盘 →');
 }else if(key[0]==='t'){
  const t=m.toolStacks[num];if(!t)return '';
  headline=t.name;sub='主代理 · 工具调用';copy=t.count+' 次调用，其中 '+t.failed+' 次失败。';right=list(t.indices);jump=button('byTool',t.name,'筛选此工具 ↗');
 }else{
  index=key==='root'?0:num+1;
  const a=people[index],info=stats.agents[index];if(!a)return '';
  headline=a.name+' · '+label[phase(a)];sub=a.note||a.alias||'任务协调';
  const output=info.results.at(-1)??info.progress.at(-1);
  copy=output!=null?esc(d.events[output].text):'还没有可显示的公开答复。';
  right=`<h4>${info.sent.length} 次发出 · ${info.received.length} 次接收 · ${info.failed} 次工具失败</h4>`+
   info.tools.slice(0,5).map(t=>`<button class="pathLine" ${attr('agentTool',index)} data-tool="${esc(t.name)}"><span>${esc(t.name)}</span><b>${t.count} 次</b> ↗</button>`).join('');
  jump=button('agentLog',a.id,'查看该代理的记录 ↗')+(output!=null?button('event',output,'展开答复 ↗'):'');
 }
 return `<div class="routeNotes"><section><div class="routeMinor">${esc(sub)}</div><h3>${esc(headline)}</h3><div class="routeCopy">${copy}</div><div class="routeJump">${jump}</div></section><section>${right||'<p>当前节点暂无其他记录</p>'}</section></div>`;
}
function peerList(m){
 if(!m.peers.length)return '';
 const active=graphState.choice;
 const endpoint=i=>{
  const name=esc(m.people[i+1].name);
  return `<span class="peerName" style="--route:${agentColor(i)}" title="${name}">${avatar(i+1)}<b>${name}</b></span>`;
 };
 let total=0;
 const cards=m.peers.map(({a,b,edges})=>{
  const selected=edges.some(l=>l.ref===active);
  const relevant=active==='a'+a||active==='a'+b;
  const arrows=edges.map(l=>{
   total+=l.count;
   const caption=kind[l.kind]+' '+int(l.count);
   const desc=esc(m.name(l.src)+' → '+m.name(l.dst)+' · '+caption+' 次');
   return `<button class="peerEdge${l.reverse?' reverse':''}" ${attr('inspect',l.ref)} aria-pressed="${active===l.ref}" style="--route:${agentColor(l.reverse?b:a)}" title="${desc}" aria-label="${desc}"><i></i><span>${caption}</span><i></i></button>`;
  }).join('');
  return `<div class="peerPair${selected?' selected':relevant?' related':''}">${endpoint(a)}<div class="peerTracks">${arrows}</div>${endpoint(b)}</div>`;
 }).join('');
 return `<section class="peerList" aria-label="子代理之间的通信"><div class="peerTitle">${graphIcon('flow',16)}<b>子代理通信</b><span>${m.peers.length} 组 · ${int(total)} 条</span><small>点击箭头查看记录</small></div><div class="peerGrid">${cards}</div></section>`;
}
function traceStrip(m){
 const s=graphState,seq=m.trace,current=seq[s.trace];
 const title=current?`<time>${clock(current.at)}</time> ${esc(current.from)} → ${esc(current.to)} <em>${current.caption}</em>`:'按时间逐步查看提问、分派、联络和答复';
 return `<div class="pathPlayer"><div class="pathKeys"><button class="step" data-action="graphPrev" aria-label="上一条">‹</button><button class="traceBtn" data-action="graphPlay">${s.playing?'Ⅱ　暂停':graphIcon('play',13)+(s.trace<0?'追踪流转':s.trace===seq.length-1?'重新追踪':'继续')}</button><button class="step" data-action="graphNext" aria-label="下一条">›</button></div>
 <div class="pathSeek"><div class="pathCaption"><span>${title}</span><span>${current?s.trace+1+' / '+seq.length:seq.length+' 个节点事件'}</span></div>
 <input id="routeSlider" aria-label="选择流转事件" type="range" min="0" max="${Math.max(0,seq.length-1)}" value="${Math.max(s.trace,0)}" ${seq.length?'':'disabled'}></div>
 <button class="traceReset" data-action="graphReset">${s.trace<0?'显示全图':'退出追踪'}</button></div>`;
}
function flowScreen(d){
 const m=routeModel(d),s=graphState;
 if(s.turn!==d.run.tid){clearRoute();s.turn=d.run.tid}
 return `<div class="mapShell"><section class="atlas">${turnHeading(d)}
 <div class="mapViewport">${graphMap(m)}</div>
 ${peerList(m)}
 <div class="routeKey"><span><i></i>提问 / 分派 / 交付</span><span><i class="dash"></i>代理联络</span><span>两个主代理图标代表同一线程</span><span>点节点与连线可查看详情 ↓</span></div>
 ${traceStrip(m)}</section>${routeDetail(m)}</div>`;
}
function plotRoute(){
 if(!snap?.detail||view!=='flow')return;
 const m=routeModel(snap.detail),el=$('.mapViewport');if(!el)return;
 const left=el.scrollLeft,top=el.scrollTop,qLeft=$('.pocketQ')?.scrollLeft||0,peerTop=$('.peerGrid')?.scrollTop||0;
 el.innerHTML=graphMap(m);el.scrollLeft=left;el.scrollTop=top;
 if($('.pocketQ'))$('.pocketQ').scrollLeft=qLeft;
 if($('.peerList'))$('.peerList').outerHTML=peerList(m);
 if($('.peerGrid'))$('.peerGrid').scrollTop=peerTop;
 $('.routeNotes').outerHTML=routeDetail(m);
 if(document.activeElement?.id!=='routeSlider')$('.pathPlayer').outerHTML=traceStrip(m);
 else $('.pathCaption').outerHTML=new DOMParser().parseFromString(traceStrip(m),'text/html').querySelector('.pathCaption').outerHTML;
}
function stopRoute(){clearInterval(graphState.playing);graphState.playing=0}
function followFlow(i,move=true){
 const s=graphState,seq=routeModel(snap.detail).trace;
 if(!seq.length){stopRoute();notify('本轮还没有可追踪的事件');return}
 s.trace=Math.max(0,Math.min(i,seq.length-1));s.choice=seq[s.trace].k;
 if(s.trace===seq.length-1)stopRoute();
 plotRoute();
 const hit=$('.mapViewport .picked')||$('.peerEdge[aria-pressed=true]')||$('.wire.lit');
 // Keep the selected question or contact in view without scrolling the
 // document away from the playback controls, including during slider input.
 for(const pane of [hit?.closest('.pocketQ'),hit?.closest('.mapViewport'),hit?.closest('.peerGrid')]){
  if(!pane)continue;
  const box=pane.getBoundingClientRect(),target=hit.getBoundingClientRect();
  const x=target.left<box.left||target.right>box.right?(target.left+target.right-box.left-box.right)/2:0;
  const y=target.top<box.top||target.bottom>box.bottom?(target.top+target.bottom-box.top-box.bottom)/2:0;
  if(x||y)pane.scrollBy({left:x,top:y,behavior:move?'smooth':'instant'});
 }
}
function playRoute(i){
 stopRoute();
 graphState.playing=setInterval(()=>followFlow(graphState.trace+1),1650);
 followFlow(i);
}
function graphAction(action,id,button){
 const s=graphState,el=$('.mapViewport');
 if(view!=='flow')return;
 switch(action){
 case 'zoomIn':case 'zoomNormal':case 'zoomOut':s.zoom=action==='zoomNormal'?1:Math.min(2,Math.max(.65,s.zoom+(action==='zoomIn'?.15:-.15)));plotRoute();$('[data-action=zoomNormal]').textContent=Math.round(s.zoom*100)+'%';return;
 case 'fullMap':if(document.fullscreenElement)document.exitFullscreen();else document.body.requestFullscreen().catch(()=>notify('当前浏览器不支持全屏'));return;
 case 'inspect':stopRoute();s.trace=-1;s.choice=s.choice===id?'':id;plotRoute();if(s.choice&&$('.routeNotes').getBoundingClientRect().top>innerHeight-125)$('.routeNotes').scrollIntoView({block:'end',behavior:'smooth'});return;
 case 'graphReset':stopRoute();s.choice='';s.trace=-1;plotRoute();return;
 case 'traceFrom':return playRoute(+id);
 case 'graphPlay':if(s.playing){stopRoute();plotRoute();return}
  return playRoute(s.trace===routeModel(snap.detail).trace.length-1?0:Math.max(s.trace,0));
 case 'graphPrev':case 'graphNext':stopRoute();return followFlow(s.trace+(action==='graphNext'?1:-1));
 case 'agentTool':showLogs('tool',snap.detail.agents[+id].id,button.dataset.tool);return;
 case 'agentLog':showLogs('all',id);return;
 }
}
matchMedia('(max-width:740px)').addEventListener('change',()=>{if(view==='flow'&&snap?.detail)plotRoute()});
document.addEventListener('input',e=>{if(e.target.id==='routeSlider'){stopRoute();followFlow(+e.target.value,false)}});
document.addEventListener('change',e=>{if(e.target.id==='routeSlider'){e.target.blur();plotRoute()}});
// Draw the selected turn on a detached canvas. Never capture the browser,
// sidebar, highlighted event, current zoom or scroll position.
async function exportFlowPng(m) {
 const {people,questions,stats,peers,lanes,d,root}=m,run=d.run;
 const agents=people.slice(1),delegated=agents.length>0;
 const rows=delegated?agents:m.toolStacks.slice(0,5);
 const answer=d.events[stats.finals.at(-1)],status=phase(people[0]);
 const replies=sum(stats.links,l=>l.dst===root&&l.kind==='result'?l.count:0);
 const tools=sum(stats.agents,a=>sum(a.tools,t=>t.count));
 const width=1640,margin=38,top=155;
 const chartH=Math.max(330,questions.length*106,rows.length*122),cy=top+chartH/2;
 const columns=Math.min(3,peers.length),groups=[];
 for(let i=0;i<peers.length;i+=columns){
  const items=peers.slice(i,i+columns);
  groups.push({items,height:Math.max(88,...items.map(p=>p.edges.length*28+26))});
 }
 const footer=top+chartH+22+(peers.length?60+sum(groups,g=>g.height+12):0);
 const height=footer+63;
 // Cap both dimensions and memory even for unusually large collaborations.
 const scale=Math.min(2,Math.sqrt(16_000_000/(width*height)),16000/height);
 if(scale<.6)throw new RangeError('本轮记录过多，无法生成清晰的单张 PNG，请改用 Markdown 或 CSV。');
 const canvas=document.createElement('canvas');
 canvas.width=Math.ceil(width*scale);canvas.height=Math.ceil(height*scale);
 const ctx=canvas.getContext('2d',{alpha:false});
 if(!ctx)throw new Error('当前浏览器无法创建图像画布。');
 ctx.scale(scale,scale);
 const white='#eaf2ff',muted='#9bb3cb',mint='#61ead7',green='#85f5bc',blue='#84bfff';
 const box=(x,y,w,h,r,fill,stroke)=>{
  ctx.beginPath();ctx.roundRect(x,y,w,h,r);
  if(fill){ctx.fillStyle=fill;ctx.fill()}
  if(stroke){ctx.lineWidth=1.25;ctx.strokeStyle=stroke;ctx.stroke()}
 };
 const icon=(name,x,y,size,color)=>{
  ctx.save();ctx.translate(x-size/2,y-size/2);ctx.scale(size/24,size/24);
  ctx.lineJoin=ctx.lineCap='round';ctx.lineWidth=1.7;ctx.strokeStyle=color;
  ctx.stroke(new Path2D(flowGlyphs[name]));ctx.restore();
 };
 // Wrap by measured width, with an ellipsis on the last preview line.
 function write(value,x,y,size,color,max,align='left',bold=false,lines=1){
  ctx.font=(bold?'600 ':'400 ')+size+'px "Segoe UI","Microsoft YaHei UI",sans-serif';
  ctx.textBaseline='middle';ctx.textAlign=align;ctx.fillStyle=color;
  const chars=Array.from(String(value??'').replace(/\s+/g,' ').trim());
  let from=0;
  for(let line=0;line<lines&&from<chars.length;line++){
   let end=from,str='';
   while(end<chars.length&&ctx.measureText(str+chars[end]).width<=max)str+=chars[end++];
   if(line===lines-1&&end<chars.length){
    while(end>from&&ctx.measureText(str+'…').width>max)str=chars.slice(from,--end).join('');
    str+='…';
   }
   ctx.fillText(str,x,y+line*Math.round(size*1.4),max);
   from=end;
  }
 }
 const center=(s,x,y,size,c,max,bold=false)=>write(s,x,y,size,c,max,'center',bold);
 const arrow=(x,y,c,dir=1)=>{
  ctx.fillStyle=c;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x-9*dir,y-4.5);
  ctx.lineTo(x-7*dir,y);ctx.lineTo(x-9*dir,y+4.5);ctx.fill();
 };
 const path=(commands,c,dashed=false)=>{
  const p=new Path2D(commands);
  ctx.lineWidth=6;ctx.strokeStyle=c+'15';ctx.stroke(p);
  ctx.lineWidth=1.9;ctx.strokeStyle=c+'d2';
  if(dashed)ctx.setLineDash([6,5]);
  ctx.stroke(p);ctx.setLineDash([]);
 };
 const bg=ctx.createLinearGradient(0,0,width,height);
 bg.addColorStop(0,'#0c1e32');bg.addColorStop(1,'#081423');
 ctx.fillStyle=bg;ctx.fillRect(0,0,width+1,height+1);
 ctx.fillStyle='#37526b60';
 for(let y=162;y<top+chartH;y+=22)for(let x=margin;x<=width-margin;x+=22)ctx.fillRect(x,y,1.6,1.6);
 const divider=y=>box(margin,y,width-2*margin,1,0,'#284057');
 box(margin,27,61,61,15,'#10363f','#32696e');
 if(m.round)center(pad(m.round),margin+30,58,25,mint,52,true);
 else icon('flow',margin+30,58,32,mint);
 write(['提问流转',run.project,stamp(run.start),label[status]].filter(Boolean).join('    /    '),118,39,15,muted,900);
 write(textOnly(run.title||run.preview||questions[0]?.text)||'提问流转',118,73,25,white,950,'left',true);
 write('协作现场   /   CODEX',width-margin,40,15,mint,430,'right',true);
 write(questions.length+' 条提问     ·     '+agents.length+' 个子代理     ·     '+tools+' 次工具调用',
       width-margin,75,17,white,490,'right');
 divider(108);
 const dispatch=462,merge=1214,left=686,right=988;
 const stages=['你的提问',delegated?'分派':'处理',delegated?'子代理':rows.length?'工具 · 前五项':'主代理执行','汇合','交付'];
 [189,dispatch,(left+right)/2,merge,1476].forEach((x,i)=>center(pad(i+1)+'   '+stages[i],x,139,15,muted,220));
 const offset=(i,n,dy)=>(i-(n-1)/2)*dy;
 const rowY=i=>cy+offset(i,rows.length,122);
 const port=(i,n)=>cy+offset(i,n,Math.min(22,70/Math.max(1,n-1)));
 questions.forEach((q,i)=>{
  const y=cy+offset(i,questions.length,106),v=port(i,questions.length);
  path('M340 '+y+' H360 C383 '+y+' 375 '+v+' 407 '+v,blue);arrow(359,y,blue);
  box(margin,y-45,302,90,13,'#11243b','#426993');
  icon('ask',60,y-23,17,blue);
  write(qp(q,i)+(q.attachments?' · '+q.attachments+' 个附件':''),78,y-23,14,blue,153);
  write(clock(q.at),324,y-23,14,muted,83,'right');
  write(textOnly(q.text)||'仅附件',54,y+3,16,white,270,'left',false,2);
 });
 if(!questions.length)center('未记录提问正文',189,cy,17,muted,290);
 // Reserve a straight section per label before bending toward either hub.
 function branch(i,outgoing,edge,index,n){
  const color=agentColor(i),delta=offset(index,n,1),y=rowY(i)+delta*30;
  const v=port(i+delta*.32,rows.length);
  const cmd=outgoing?'M517 '+v+' C550 '+v+' 545 '+y+' 568 '+y+' H'+left:
   'M'+right+' '+y+' H1104 C1129 '+y+' 1129 '+v+' 1159 '+v;
  path(cmd,color,edge?.kind==='msg');arrow(outgoing?left-2:1104,y,color);
  if(!edge)return;
  const x=outgoing?622:1048;
  box(x-44,y-12,88,24,12,'#102237',color+'8c');
  center((edge.kind==='result'?'交付':kind[edge.kind])+' '+edge.count,x,y,14,color,78);
 }
 for(const lane of lanes.values())lane.edges.forEach((e,j)=>branch(lane.index,lane.outgoing,e,j,lane.edges.length));
 rows.forEach((item,i)=>{
  const color=agentColor(i),y=rowY(i),info=delegated?stats.agents[i+1]:null;
  if(!delegated){
   branch(i,true,null,0,1);
   if(item.indices.some(j=>['done','failed','stopped'].includes(d.events[j].status)))branch(i,false,null,0,1);
  }
  box(left,y-47,right-left,94,16,'#13253b',color+'a0');
  box(left+1,y-30,3,60,1.5,color);
  box(left+16,y-22,44,44,12,color+'22');
  if(delegated)center(pad(i+1),left+38,y,18,color,40,true);
  else icon('tools',left+38,y,22,color);
  const start=left+75,room=right-start-12;
  write(item.name,start,y-23,18,white,room,'left',true);
  write(delegated?item.note||item.alias||label[phase(item)]:item.count+' 次调用',start,y+1,15,color,room);
  write(delegated?sum(info.tools,t=>t.count)+' 次工具   ·   '+info.results.length+' 份答复':item.failed+' 次失败',
        start,y+25,14,muted,room);
 });
 if(!rows.length){
  if(answer){path('M517 '+cy+' H1159',mint);arrow(1159,cy,mint)}
  box(left,cy-26,right-left,52,14,'#11243b','#366271');
  center('本轮由主代理直接处理',(left+right)/2,cy,17,white,280);
 }
 function hub(x,c,glyph,caption){
  box(x-60,cy-60,120,120,60,'#0c2233',c+'75');
  box(x-48,cy-48,96,96,48,c+'1d',c);
  icon(glyph,x,cy,42,c);
  center('主代理',x,cy+87,20,white,156,true);
  center(caption,x,cy+115,16,c,168);
 }
 hub(dispatch,mint,'root',delegated?'分派与协调':'执行任务');
 hub(merge,green,'collect',delegated?'汇合 · '+replies+' 份成果':'整理答复');
 if(answer){path('M1274 '+cy+' H1350',green);arrow(1348,cy,green)}
 box(1350,cy-119,252,238,17,'#10313b','#378474');
 icon('end',1381,cy-87,23,green);
 write(answer?'最终答复':status==='live'?'等待答复':'未见答复',1403,cy-87,19,green,180,'left',true);
 write(answer?textOnly(answer.text):status==='live'?'主代理仍在工作。':'本轮未记录最终答复。',1369,cy-50,16,white,214,'left',false,6);
 write(answer?clock(answer.at):label[status],1369,cy+91,14,green,214);
 if(peers.length){
  let y=top+chartH+22;
  divider(y);icon('flow',50,y+31,22,mint);
  write('子代理通信',74,y+31,18,white,132,'left',true);
  write(peers.length+' 组   ·   '+sum(peers,p=>sum(p.edges,e=>e.count))+' 条',197,y+31,15,muted,410);
  const w=Math.min(620,(width-2*margin-14*(columns-1))/columns);
  y+=60;
  for(const group of groups){
   const h=group.height;
   group.items.forEach(({a,b,edges},j)=>{
    const x=width/2+offset(j,group.items.length,w+14),v=y+h/2;
    box(x-w/2,y,w,h,14,'#102237','#28415c');
    [a,b].forEach((id,k)=>{
     const u=x+(k?1:-1)*(w/4+42),c=agentColor(id);
     center(pad(id+1),u,v-13,14,c,110,true);
     center(agents[id].name,u,v+13,15,c,w/2-104,true);
    });
    edges.forEach((e,k)=>{
     const c=agentColor(e.reverse?b:a),at=v+offset(k,edges.length,28),dir=e.reverse?-1:1;
     path('M'+(x-82)+' '+at+' h38 M'+(x+44)+' '+at+' h38',c);
     arrow(x+82*dir,at,c,dir);center(kind[e.kind]+' '+e.count,x,at,14,c,82,true);
    });
   });
   y+=h+12;
  }
 }
 divider(footer);
 write('主代理的分派与汇合属于同一线程。虚线表示联络，箭头指向接收方。',margin,footer+31,14,muted,1050);
 write('本轮快照   /   提问与答复仅显示摘要',width-margin,footer+31,14,muted,453,'right');
 try{
  return await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('PNG 编码失败。')),'image/png'));
 }finally{canvas.width=canvas.height=0}
}
// Context samples are per call. Keep the two axes explicit; never accumulate usage.
const ContextChart=(()=>{
 let mode='time';
 const valid=t=>Number.isFinite(t)&&t>0&&t<8640000000000000;
 const number=n=>n.toLocaleString('zh-CN');
 const pct=n=>+(100*n).toFixed(1)+'%';
 const short=n=>n>=1e6?+(n/1e6).toFixed(2)+'M':n>=1e3?+(n/1000).toFixed(1)+'K':String(Math.round(n));
 function time(at,day=false,sec=true){
  const d=new Date(at), two=n=>String(n).padStart(2,'0');
  return (day?(d.getMonth()+1)+'/'+d.getDate()+' ':'')+two(d.getHours())+':'+two(d.getMinutes())+(sec?':'+two(d.getSeconds()):'');
 }
 function render(points=[],events=[],activeStart){
  // The chart carries numbers only. Retained messages never enter the plot or its tooltips.
  const marks=(events||[]).filter(e=>valid(e?.start)).map(e=>[e.start,valid(e.end)&&e.end>=e.start?e.end:0]).sort((a,b)=>a[0]-b[0]);
  const byTime=new Map();
  for(const p of [...(points||[]),...(events||[]).flatMap(e=>[e?.before,e?.after])]){
   if(!valid(p?.at))continue;
   const fallback=p.input===0&&Number.isFinite(p.total)&&p.total>0;
   const count=fallback?p.total:p.input;
   if(!Number.isFinite(count)||count<=0)continue;
   if(fallback&&byTime.has(p.at))continue;
   byTime.set(p.at,[p.at,count,valid(p.window)?p.window:0,+fallback]);
  }
  const series=[...byTime.values()].sort((a,b)=>a[0]-b[0]);
  if(!series.length&&!marks.length)return '<div class="ctxChart"><div class="ctxChartBlank">暂无上下文采样，等待本机记录更新</div></div>';
  const data=JSON.stringify([series,marks,valid(+activeStart)?+activeStart:0]);
  return '<div class="ctxChart" data-samples=\''+data+'\'></div>';
 }

 function mount(root){
  const box=root?.matches?.('.ctxChart')?root:root?.querySelector('.ctxChart');
  if(!box?.dataset.samples||box._ctxMounted)return;
  box._ctxMounted=true;
  const [samples,events,active]=JSON.parse(box.dataset.samples);
  const count=samples.length, first=samples[0], last=samples.at(-1);
  const low=Math.min(first?.[0]??Infinity,events[0]?.[0]??Infinity);
  const high=events.reduce((v,[start,end])=>Math.max(v,end||start),last?.[0]||0);
  const days=new Date(low).toDateString()!==new Date(high).toDateString();
  const ratio=count>0&&samples.every(p=>p[2]>0), fixed=ratio&&samples.every(p=>p[2]===first[2]);
  const value=p=>ratio?p[1]/p[2]:p[1];
  const peak=samples.reduce((m,p)=>Math.max(m,value(p)),0);
  const top=ratio?Math.max(1,Math.ceil(peak*4)/4):Math.max(4,Math.ceil(peak/4)*4);
  const h=126, y=p=>(1-value(p)/top)*h;
  const absX=(t,width)=>high>low?(t-low)*width/(high-low):width/2;
  const label=ratio?'输入占比':'输入 Tokens';
  box.innerHTML='<div class="ctxChartTop">'+
    '<div class="ctxChartKeys">'+(count?'<span>'+label+'</span>':'')+(events.length?'<span class="ctxChartKeyMark">压缩点</span>':'')+'</div>'+
    (count>1?'<div class="ctxChartModes" role="group" aria-label="横轴排列"><button type="button" data-scale="time">按时间</button><button type="button" data-scale="sample">按采样</button></div>':'')+
   '</div><div class="ctxChartArea'+(fixed?' ctxChartFixed':'')+'">'+
   '<div class="ctxChartGraph"></div>'+
   (count?'<div class="ctxChartProbe" tabindex="0" role="slider" aria-label="查看上下文采样" aria-valuemin="1" aria-valuemax="'+count+'"><div class="ctxChartGuide" hidden><i></i><time></time></div></div>':'')+
   '<div class="ctxChartMarks"></div></div><div class="ctxChartRead"></div>';
  const find=sel=>box.querySelector(sel);
  const area=find('.ctxChartArea'),graph=find('.ctxChartGraph'),pins=find('.ctxChartMarks');
  const probe=find('.ctxChartProbe'),guide=find('.ctxChartGuide'),read=find('.ctxChartRead');
  const modes=[...box.querySelectorAll('[data-scale]')];
  let positions=[], width=0, inspect=-1;
  function show(index){
   if(!count){read.textContent='已记录压缩时间，暂无上下文采样';return}
   inspect=index;
   const i=index<0?count-1:index, [at,n,cap,estimated]=samples[i];
   const when=time(at,true), share=cap?' · '+pct(n/cap):'';
   const text=(estimated?'总量估算 ':'输入 ')+number(n)+(cap?' / '+number(cap):'')+' Tokens';
   read.innerHTML='<span>'+(index<0?'最新':'采样 '+(i+1))+' · '+when+'</span><span>'+text+(cap?'　<b>'+pct(n/cap)+'</b>':'')+'</span>';
   probe.setAttribute('aria-valuenow',i+1);
   probe.setAttribute('aria-valuetext',when+' '+text+share);
   guide.hidden=index<0;
   if(index>=0){
    const x=positions[i];
    guide.style.left=x+'px';
    guide.querySelector('i').style.top=y(samples[i])+'px';
    const tip=guide.querySelector('time');
    tip.textContent=time(at)+share;
    tip.style.left=(x>width/2?'-8px':'8px');
    tip.style.transform=(x>width/2?'translateX(-100%)':'none');
    tip.style.top=(y(samples[i])<h/2?h-28:3)+'px';
   }
  }
  function draw(){
   width=area.clientWidth;
   if(!width)return;
   const ordinal=mode==='sample'&&count>1;
   for(const b of modes)b.setAttribute('aria-pressed',String(b.dataset.scale===mode));
   positions=samples.map(([at],i)=>ordinal?width*i/(count-1):absX(at,width));
   // Interpolate a compression's position between adjacent observations on the sample axis.
   function eventX(at){
    if(!ordinal)return absX(at,width);
    const i=samples.findIndex(p=>p[0]>=at);
    if(i<=0)return i===0?0:width;
    return positions[i-1]+(positions[i]-positions[i-1])*(at-samples[i-1][0])/(samples[i][0]-samples[i-1][0]);
   }
   let axes='',line='',fill='',dots='',cuts='';
   if(count)for(let i=0;i<=4;i++){
    const v=top*(1-i/4);
    axes+='<div class="ctxChartTick" style="top:'+h*i/4+'px"><span>'+(ratio?pct(v):short(v))+'</span>'+(fixed?'<span>'+short(v*first[2])+'</span>':'')+'</div>';
   }
   const seconds=high-low<360000;
   const steps=Math.max(1,Math.min(7,Math.floor(width/(days?100:seconds?76:62)),ordinal?count-1:Infinity));
   const lone=high===low;
   for(let i=0;i<=(lone?0:steps);i++){
    const t=lone ? .5 : i/steps, k=Math.round(t*(count-1));
    const x=ordinal?positions[k]:t*width;
    const tick=ordinal?'#'+(k+1):time(low+(high-low)*t,days,seconds);
    axes+='<span class="ctxChartTime" style="left:'+x+'px;transform:translateX('+(t===0?0:t===1?-100:-50)+'%)">'+tick+'</span>';
   }
   const marks=events.map(([start,end],index)=>({start,end,x:eventX(start),endX:eventX(end||start),index,selected:start===active}));
   const path=(i)=>positions[i].toFixed(2)+' '+y(samples[i]).toFixed(2);
   // Break the area across compactions and inactive periods instead of inventing samples.
   let from=0,evt=0;
   for(let i=0;i<count;i++){
    let compressed=false;
    while(evt<marks.length&&marks[evt].start<samples[i][0]){
     if(i&&marks[evt].start>=samples[i-1][0])compressed=true;
     evt++;
    }
    if(i&&(compressed||(!ordinal&&samples[i][0]-samples[i-1][0]>900000))){
     fill+=' L'+positions[i-1]+' '+h+' Z ';
     from=i;
    }
    if(i===from)fill+='M'+positions[i]+' '+h;
    fill+=' L'+path(i);
    line+=(i===from?' M':' L')+path(i);
    if(!i||i===count-1||from===i||count<22||samples[i][3])
     dots+='<circle cx="'+positions[i]+'" cy="'+y(samples[i])+'" r="'+(i===count-1?4:2.7)+'" class="'+(samples[i][3]?'ctxChartEstimate':'ctxChartDot')+'"/>';
   }
   if(count)fill+=' L'+positions.at(-1)+' '+h+' Z';
   const gradient='ctxChartFill';
   const slot=marks.length>=100?50:39, capacity=Math.max(1,Math.floor(width/slot));
   const groups=[];
   for(const m of marks){
    const zone=marks.length<=capacity?m.index:Math.min(capacity-1,Math.floor(m.x/width*capacity));
    if(groups.at(-1)?.zone!==zone)groups.push({zone,items:[]});
    groups.at(-1).items.push(m);
    cuts+='<rect x="'+m.x+'" y="0" width="'+Math.max(1,m.endX-m.x)+'" height="'+h+'" fill="#ffb86d" opacity="'+(m.selected ? .22 : .10)+'"/>';
   }
   // Reserve a separate row for compression buttons. Close labels move, event times never do.
   let right=width-slot/2;
   for(let i=groups.length-1;i>=0;i--){
    const g=groups[i];
    g.x=Math.max(slot*(i+.5),Math.min(right,(g.items[0].x+g.items.at(-1).x)/2));
    right=g.x-slot;
   }
   const markButton=(m,expanded)=>{
    const n=m.index+1, when=time(m.start,true);
    const desc='第 '+n+' 次压缩 · '+when+(m.end?' – '+time(m.end,days):' · 进行中');
    return '<button type="button" data-action="ctxEvent" data-id="'+m.start+'" aria-pressed="'+m.selected+'" title="'+desc+'" aria-label="'+desc+'">'+(expanded?'#'+n+'　'+when:'#'+n)+'</button>';
   };
   pins.innerHTML=groups.map(g=>{
    const chosen=g.items.find(m=>m.selected);
    for(const m of g.items){
     cuts+='<path d="M'+g.x+' -12 L'+m.x+' 0 V'+h+'" class="ctxChartCut'+(m.selected?' ctxChartCutOn':'')+'"/>';
    }
    const style='style="left:'+g.x+'px"';
    if(g.items.length===1)return '<div '+style+'>'+markButton(g.items[0],false)+'</div>';
    const offset=Math.min(0,Math.max(-g.x,Math.min(-90,width-g.x-180)));
    return '<details '+style+'><summary class="'+(chosen?'ctxChartGroupOn':'')+'" title="选择压缩记录">'+g.items.length+' 次</summary><div style="left:'+offset+'px">'+g.items.map(m=>markButton(m,true)).join('')+'</div></details>';
   }).join('');
   graph.innerHTML=axes+'<svg width="100%" height="'+h+'" aria-hidden="true"><defs><linearGradient id="'+gradient+'" x1="0" x2="0" y1="0" y2="'+h+'" gradientUnits="userSpaceOnUse"><stop stop-color="#55ecd4" stop-opacity=".36"/><stop offset="1" stop-color="#55ecd4" stop-opacity=".03"/></linearGradient></defs>'+
    '<path fill="url(#'+gradient+')" d="'+fill+'"/>'+cuts+'<path class="ctxChartLine" d="'+line+'"/>'+dots+'</svg>';
   show(inspect);
  }
  function point(e){
   const x=e.clientX-area.getBoundingClientRect().left;
   let a=0,b=positions.length-1;
   while(a<b){const mid=(a+b)>>1;if(x>(positions[mid]+positions[mid+1])/2)a=mid+1;else b=mid}
   if(a!==inspect)show(a);
  }
  for(const b of modes)b.onclick=()=>{mode=b.dataset.scale;draw()};
  pins.addEventListener('toggle',e=>{
   if(e.target.open)for(const other of pins.querySelectorAll('details[open]'))if(other!==e.target)other.open=false;
  },true);
  pins.addEventListener('click',e=>{
   const group=e.target.closest('details');
   if(group&&e.target.closest('button'))group.open=false;
  });
  pins.addEventListener('focusout',e=>{if(!pins.contains(e.relatedTarget))for(const d of pins.querySelectorAll('details[open]'))d.open=false});
  pins.addEventListener('keydown',e=>{if(e.key==='Escape'){const d=e.target.closest('details');if(d){d.open=false;d.querySelector('summary').focus()}}});
  if(probe){
   probe.onpointermove=probe.onpointerdown=probe.onpointerenter=point;
   probe.onpointerleave=e=>{if(e.pointerType==='mouse')show(-1)};
   probe.onblur=()=>show(-1);
   probe.onkeydown=e=>{
    const i=inspect<0?count-1:inspect;
    const next={ArrowLeft:i-1,ArrowRight:i+1,ArrowUp:i+1,ArrowDown:i-1,Home:0,End:count-1,Escape:-1}[e.key];
    if(next===undefined)return;
    e.preventDefault();
    show(e.key==='Escape'?-1:Math.max(0,Math.min(count-1,next)));
   };
  }
  const observer=new ResizeObserver(()=>{
   if(!box.isConnected)observer.disconnect();
   else if(area.clientWidth!==width)draw();
  });
  observer.observe(area);
  draw();
 }
 return {render,mount};
})();
// Keep UI choices in this tab. The monitor never persists question text or turn snapshots.
const ContextView=(()=>{
 const choices=new Map();
 function state(sid){
  if(!choices.has(sid)){
   if(choices.size>=64)choices.delete(choices.keys().next().value);
   choices.set(sid,{owner:'',event:0,tab:'',filter:'all',source:'',question:0,fold:new Set(),turn:''});
  }
  return choices.get(sid);
 }
 const ui=()=>state(snap.detail.run.sid);
 function request(params){
  const sid=snap?.runs.find(r=>r.tid===page)?.sid||focused;
  const choice=choices.get(sid);
  params.set('context',choice?.owner||'root');
  if(choice?.event)params.set('compression',String(choice.event));
 }
 const dateTime=t=>t?date(t)+' '+clock(t):'—';
 const valid=x=>Number.isFinite(x)&&x>=0;
 const ratio=p=>p&&valid(p.input)&&p.window>0?100*p.input/p.window:null;
 const percent=n=>n==null?'—':n.toFixed(1)+'%';
 const pctColor=n=>n==null?'var(--hint)':n>=90?'#ff9d86':n>=75?'#ffbf79':'var(--mint)';
 const button=(action,id,text,on=false,cls='')=>`<button ${attr(action,id)} class="${cls}" aria-pressed="${on}">${text}</button>`;
 const empty=msg=>`<p class="ctxBlank">${msg}</p>`;
 function paragraph(value,id,length=168){
  const text=String(value||''),open=ui().fold.has(id);
  const long=text.length>length;
  return `<div class="ctxBody">${esc(long&&!open?text.slice(0,length)+'…':text)||'仅附件'}</div>`+
   (long?button('ctxFold',id,open?'收起':'展开全文',open,'ctxLink'):'');
 }
 function agentList(c){
  const rows=c.agents.map((a,i)=>{
   const pct=ratio(a.latest);
   const title=a.name+(a.alias?' · '+a.alias:'');
   return `<button class="ctxAgent" ${attr('ctxAgent',a.id)} aria-pressed="${a.id===c.owner}" title="${esc(title)}" style="${tone(i)};--level:${pctColor(pct)}">
    <span class="ctxPerson">${avatar(i)}<span><b class="truncate">${esc(a.name)}</b><small class="truncate">${esc(a.alias||(!i?'任务协调':a.inTurn?'本轮子代理':'其他轮次'))}</small></span><i class="dot ${a.state}" aria-label="${label[a.state]}"></i></span>
    <span class="ctxLevel"><strong>${percent(pct)}</strong><span class="track"><i style="width:${Math.min(100,pct??0)}%"></i></span><small>${a.count? a.count+' 次压缩':a.inTurn?'本轮':'历史'}</small></span>
   </button>`;
  }).join('');
  return `<section class="ctxRoster panel"><div class="ctxSectionHead"><h2>代理线程 <small>${c.agents.length}</small></h2><span class="muted">${c.agents.filter(a=>a.state==='live').length} 运行中</span></div>
   <div class="ctxPeople" data-ctx-scroll="roster" aria-label="切换代理">${rows}</div></section>`;
 }
 function overview(c,a){
  const p=a.latest,n=ratio(p),evt=c.events.at(-1);
  const remain=n==null?null:Math.max(0,p.window-p.input);
  const stat=(title,value,note)=>`<div class="ctxMetric"><span>${title}</span><strong>${value}</strong><small>${note}</small></div>`;
  const note=a.unavailable?'当前线程的用量记录暂时无法读取。':!p?'尚无可用的上下文样本。公开问答和需求对照仍可查看。':
   '占用率按最近一次模型输入估算。图表覆盖该线程的可用历史，不累加其他代理或此前调用。';
  const name=esc(a.name)+(a.alias?' · '+esc(a.alias):'');
  return `<section class="panel ctxOverview"><div class="ctxSectionHead"><h2 class="ctxName">${name}</h2>${pill(a.state)}
    <span class="ctxTime">${p?'采样于 '+dateTime(p.at):'等待采样'}</span></div>
   <div class="ctxKpis" style="--level:${pctColor(n)}">
    <div class="ctxGauge"><svg viewBox="0 0 42 42" aria-hidden="true"><circle cx="21" cy="21" r="17"/><circle cx="21" cy="21" r="17" pathLength="100" stroke-dasharray="${Math.min(n??0,100)} 100"/></svg>
     ${stat('窗口占用',percent(n),'最近一次输入')}</div>
    ${stat('输入 Tokens',int(p?.input),'窗口 '+int(p?.window))}
    ${stat('估算剩余',int(remain),'Tokens')}
    ${stat('历史压缩',int(a.count)+'<em> 次</em>',evt?(evt.end?'最近 '+stamp(evt.end):'压缩中'):'尚未记录')}
   </div>
   <div class="ctxPlot">${ContextChart.render(c.points,c.events,c.retention?.start||evt?.start||0)}</div>
   <p class="ctxNote">${note}</p></section>`;
 }
 function messages(items,prefix,showStatus=false){
  return items.map((m,i)=>{
   const yes=m.status==='retained';
   return `<article class="ctxMessage"><div class="ctxMessageMeta"><span class="${m.role==='user'?'ctxYou':'ctxReply'}">${m.role==='user'?'提问':m.progress?'进展':'答复'}</span>
    <time>${dateTime(m.at)}</time>${m.attachments?'<small>'+int(m.attachments)+' 个附件</small>':''}${showStatus?`<span class="ctxEvidence ${yes?'yes':''}">${yes?(m.partial?'部分保留':'已保留'):'未核实'}</span>`:''}</div>
    ${paragraph(m.text,prefix+':'+(m.at||i)+':'+i,148)}</article>`;
  }).join('');
 }
 function compression(c,s){
  if(!c.events.length)return empty('该线程还没有压缩记录。出现压缩后，这里会列出起止时间、前后输入量和能核实的保留内容。');
  const r=c.retention;
  const ev=c.events.find(e=>e.start===(s.event||r?.start))||c.events.at(-1);
  const all=c.events.map((e,i)=>{
   const range=e.end?(date(e.start)===date(e.end)?clock(e.end):dateTime(e.end)):'压缩中';
   return button('ctxEvent',e.start,`<span>第 ${i+1} 次 <small>${date(e.start)}</small></span><b>${clock(e.start)} – ${range}</b>`,ev.start===e.start,'ctxStamp');
  }).reverse().join('');
  const before=ev.before,after=ev.after,hasPair=before?.input>0&&after?.input>0;
  const change=hasPair?+(100*(1-after.input/before.input)).toFixed(1):null;
  const count=(p,txt)=>`<div><small>${txt}</small><strong>${int(p?.input)}</strong><time>${p?dateTime(p.at):'尚无样本'}</time></div>`;
  const pair=`<div class="ctxPair">
   ${count(before,'压缩前最后一次输入')}<span>→</span>${count(after,'压缩后首次输入')}
   <div class="ctxReduction"><small>输入量变化</small><strong>${change==null?'—':(change>0?'−':change<0?'+':'')+Math.abs(change)+'%'}</strong><time>${ev.end?'压缩耗时 '+duration(ev.end-ev.start):'压缩中'}</time></div>
  </div>`;
  let results='';
  if(!ev.end)results=empty('压缩正在进行，完成后自动更新。');
  else if(!r||r.start!==ev.start)results=empty('该次压缩暂无可核实的保留记录。');
  else {
   const items=r.items||[];
   const classification=m=>m.status==='retained'?(m.partial?'partial':'retained'):'unknown';
   const counts={retained:0,partial:0,unknown:0};
   for(const m of items)counts[classification(m)]++;
   const list=s.filter==='all'?items:items.filter(m=>classification(m)===s.filter);
   const controls=[['all','全部',items.length],['retained','已保留',counts.retained],['partial','部分保留',counts.partial],['unknown','未核实',counts.unknown]]
    .map(([k,t,n])=>button('ctxFilter',k,t+' '+n,s.filter===k)).join('');
   const note=!r.available?'这次压缩缺少可用的保留索引，无法判断哪些原文仍在上下文中。':
    '只核对该次压缩的保留记录。含附件或记录不全时标为部分保留。未核实的内容可能已被概括，不能据此认定已删除。';
   results=`<div class="ctxSectionHead"><h3>压缩前的公开问答</h3><div class="ctxPicks">${controls}</div></div>
    <p class="ctxNote">${note}${r.partial?' 保留记录不完整。':''}${r.truncated?' 仅列出部分记录。':''}</p>
    <div class="ctxMessages" data-ctx-scroll="e${ev.start}-${s.filter}">${messages(list,'e'+ev.start,true)||empty('此筛选下没有可展示的公开问答。')}</div>`;
  }
  return `<div class="ctxEvents"><div class="ctxEventList" data-ctx-scroll="events">${all}</div><div class="ctxEventInfo">${pair}${results}</div></div>`;
 }
 function recent(c){
  const recent=c.recent;
  if(!recent)return empty('暂无公开记录。');
  const note=(recent.since?'自 '+dateTime(recent.since)+' 最近一次压缩结束以来':'从线程开始至今')+
   (recent.truncated?'，仅列出最近 30 条':'')+'。这里只展示可见问答，不代表模型完整输入。';
  return `<div class="ctxRecents"><p class="ctxNote">${note}</p>
   <div class="ctxMessages" data-ctx-scroll="recent">${messages(recent.items,'recent')||empty('这段时间没有新增的公开提问或答复。')}</div></div>`;
 }

 function comparison(c,s){
  const {questions=[],plans=[],groups=[],childPlans=[]}=c.comparison||{};
  const exact=plans.filter(p=>p.kind==='requirements').reverse();
  const publicWork=plans.filter(p=>p.kind!=='requirements');
  const options=[['draft','助手整理稿',exact.length],['local','本地提取',groups.length],['plan','公开计划与进展',publicWork.length],['child','子代理记录',childPlans.length]].filter(x=>x[2]);
  const mode=options.find(x=>x[0]===s.source)?.[0]||options[0]?.[0]||'local';
  const tools=options.map(([id,name])=>button('ctxSource',id,name,id===mode)).join('');
  const original=questions.map((q,i)=>`<article class="ctxOriginal ${s.question===i+1?'isSource':''}" data-number="${i+1}"><div class="ctxMessageMeta">
    <span class="ctxYou">${i?'追问 '+i:'首问'}</span><time>${dateTime(q.at)}</time>${q.attachments?'<small>'+int(q.attachments)+' 个附件</small>':''}</div>
    ${paragraph(q.text,'q'+i,460)}</article>`).join('');
  const drafts=mode==='child'?childPlans:mode==='draft'?exact:publicWork;
  const organized=groups.map(g=>`<div class="ctxGroup"><h4>${esc(g.label)}</h4>${g.items.map(item=>`<div class="ctxClause"><div>${esc(item.text)}</div>
    <div>${item.sources.map(k=>button('ctxLocate',k,k===1?'首问':'追问 '+(k-1),s.question===k,'ctxCitation')).join('')}</div></div>`).join('')}</div>`).join('');
  const records=drafts.map((p,i)=>`<article class="ctxDraft"><div class="ctxMessageMeta"><span class="ctxReply">${p.kind==='requirements'?'公开需求整理':p.kind==='plan'?'公开计划':'公开进展'}</span><time>${dateTime(p.at)}</time></div>
    ${paragraph(p.text,'draft'+mode+i,850)}</article>`).join('');
  const hint=mode==='draft'?'从本轮助手明确标注「需求整理」的公开消息中提取。':
   mode==='local'?(exact.length?'':'本轮未找到助手公开整理稿。')+'按原话分类、去重，点击来源可定位到首问或追问。':
   mode==='child'?'这里是该子代理在本轮公开发布的内容，左侧为主对话中的原始提问。':'这里是本轮已发布的计划和进展，供核对执行方向。';
  return `<div class="ctxCompare"><div class="ctxOriginals">
   <div class="ctxSectionHead"><h3>你的原始提问 <small>${questions.length}</small></h3><span class="muted">所选轮次 · 主对话</span></div>
   <div class="ctxCompareScroll" data-ctx-scroll="questions">${original||empty('本轮未记录可见提问。')}</div></div>
   <div class="ctxResults"><div class="ctxSectionHead"><h3>需求对照</h3><div class="ctxPicks">${tools}</div></div>
   <p class="ctxNote">${hint}</p>
   <div class="ctxCompareScroll" data-ctx-scroll="draft${mode}">${(mode==='local'?organized:records)||empty('没有可用的需求记录。')}</div></div></div>`;
 }
 function renderView(d){
  const c=d.context,s=ui();
  if(!c)return '<div class="panel ctxBlank">正在读取本机上下文记录…</div>';
  const a=c.agents.find(p=>p.id===c.owner);
  if(!a)return empty('无法读取这个线程。');
  if(s.turn!==d.run.tid){
   s.turn=d.run.tid;s.source='';s.question=0;s.fold.clear();
  }
  s.owner=c.owner;
  if(s.event&&!c.events.some(e=>e.start===s.event))s.event=0;
  const tab=s.tab||(a.count?'compression':'compare');
  const choices=[['compression','压缩对照',a.count],['compare','提问与需求',c.comparison?.questions?.length],['recent','近期问答',c.recent?.items?.length]];
  const tabs=choices.map(([id,title,count])=>button('ctxTab',id,title+(count?`<small>${count}</small>`:''),tab===id)).join('');
  return `<div class="ctxLayout" data-owner="${esc(c.owner)}" data-turn="${esc(d.run.tid)}">
   ${agentList(c)}<div class="ctxContent">${overview(c,a)}
   <section class="panel ctxBottom"><div class="ctxTabs">${tabs}</div>
   ${tab==='compare'?comparison(c,s):tab==='recent'?recent(c):compression(c,s)}</section></div></div>`;
 }
 function capture(node){
  const el=node.querySelector('.ctxLayout');
  if(!el)return null;
  const scroll=new Map();
  for(const item of el.querySelectorAll('[data-ctx-scroll]')){
   scroll.set(item.dataset.ctxScroll,[item.scrollTop,item.scrollLeft]);
  }
  return {owner:el.dataset.owner,turn:el.dataset.turn,scroll};
 }
 function mount(node,saved){
  const el=node.querySelector('.ctxLayout');
  if(!el||el._ready)return;
  el._ready=true;
  ContextChart.mount(el);
  if(saved){
   for(const item of el.querySelectorAll('[data-ctx-scroll]')){
    if(item.dataset.ctxScroll!=='roster'&&(saved.owner!==el.dataset.owner||saved.turn!==el.dataset.turn))continue;
    const pos=saved.scroll.get(item.dataset.ctxScroll);
    if(pos){item.scrollTop=pos[0];item.scrollLeft=pos[1]}
   }
  }
  const roster=el.querySelector('.ctxPeople'), pick=roster.querySelector('[aria-pressed=true]');
  if(pick&&(!saved||saved.owner!==el.dataset.owner)){
   const r=roster.getBoundingClientRect(),p=pick.getBoundingClientRect();
   if(p.left<r.left||p.right>r.right)roster.scrollLeft+=p.left-r.left;
   if(p.top<r.top||p.bottom>r.bottom)roster.scrollTop+=p.top-r.top;
  }
 }
 function action(name,id,buttonEl){
  const s=ui();
  switch(name){
   case 'ctxAgent':
    if(s.owner===id)return;
    s.owner=id;s.event=0;s.filter='all';s.fold.clear();s.source='';s.question=0;
    return sync();
   case 'ctxEvent':{
    s.event=Number(id);s.tab='compression';s.filter='all';s.fold.clear();
    const fromPlot=buttonEl.closest('.ctxChart');
    return sync().then(()=>{
     if(view!=='context'||s.event!==Number(id))return;
     const choice=$('.ctxStamp[aria-pressed=true]');
     if(choice){
      const list=choice.parentNode;
      list.scrollTop+=choice.getBoundingClientRect().top-list.getBoundingClientRect().top-5;
      list.scrollLeft+=choice.getBoundingClientRect().left-list.getBoundingClientRect().left-5;
     }
     if(fromPlot)$('.ctxBottom')?.scrollIntoView({block:'nearest'});
    });
   }
   case 'ctxTab':s.tab=id;break;
   case 'ctxFilter':s.filter=id;break;
   case 'ctxSource':s.source=id;s.question=0;break;
   case 'ctxFold':if(s.fold.has(id))s.fold.delete(id);else s.fold.add(id);break;
   case 'ctxLocate':
    s.question=Number(id);s.fold.add('q'+(s.question-1));render();
    $('.ctxOriginal.isSource')?.scrollIntoView({block:'nearest'});return;
   default:return;
  }
  render();
 }
 return {render:renderView,request,capture,mount,action};
})();
// The live desk, event player and review all use one selected turn.
let view='flow', feed='key', frozen=null, cursor=0, player=null, speed=2, chart='count';
let reference=null, comparison='', compareMessage='', pending=0, showRows=12;
const views={flow:'提问流转',work:'工作现场',context:'上下文透视',replay:'工作回看',review:'优化复盘',logs:'明细记录'};
const ico=(name)=>{
 if(name==='flow')return graphIcon('flow');
 const paths={
  work:'M2 12h4l3-8 5 16 3-8h5',
  context:'M3 4h18v16H3z M3 9h18 M7 15h2l2-3 2 5 2-3h2',
  replay:'M4 4v6h6 M4 10a9 9 0 1 1 2 8 M11 8v8l6-4z',
  review:'M4 20V4 M4 20h16 M8 15v-4 M13 15V6 M18 15V9',
  logs:'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
  save:'M12 3v12 M7 10l5 5 5-5 M4 16v5h16v-5'
 };
 return '<svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.85"><path d="'+paths[name]+'"/></svg>';
};
function resetDesk(){
 clearRoute();
 stopPlay();frozen=null;reference=null;comparison='';pending++;compareMessage='';feed='key';showRows=12;chart='count';
 document.querySelector('#evidence')?.close();
}
const textOnly=t=>(t||'').replace(/!\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/^\s*\|[|:\s-]+\|\s*$/gm,'').replace(/\s*\|\s*/g,' · ').replace(/[*#\x60]+/g,'').replace(/\s+/g,' ').trim();
const eventName=(e,d)=>{
 const by=id=>d.agents.find(x=>x.id===id)?.name||'其他代理';
 if(e.kind==='tool')return e.text+' · '+label[e.status];
 if(e.kind==='msg')return '发给 '+by(e.dst)+' 的联络';
 if(e.kind==='task')return '分派给 '+by(e.dst)+(e.text?' · '+e.text:'');
 return e.kind==='progress'?'进度更新':'提交答复';
};
// The navigation sits outside the live content region. Store only IDs and
// offsets in this tab, never the question text. Only arrow clicks animate.
const railMemory=new Map();
function locateTurn(rail,left,ensure){
 const active=rail.querySelector('.turnStop.here');
 if(!active)return;
 const x=active.offsetLeft,w=active.offsetWidth,v=rail.clientWidth;
 if(left==null)left=x-(v-w)/2;
 else if(ensure){
  if(x+w<=left||x>=left+v)left=x-(v-w)/2;
  else left=Math.max(x+w-v,Math.min(left,x));
 }
 rail.scrollTo({left:Math.max(0,left),behavior:'instant'});
}
function renderTurnNav(d){
 const nav=$('#turnNav'),rail=nav.querySelector('.turnRail'),prev=rail.dataset.sid;
 if(prev){
  const old=railMemory.get(prev);
  if(old)old.left=rail.scrollLeft;
 }
 if(!d){
  nav.hidden=true;rail.dataset.sid='';refreshBlock(rail,'');return;
 }
 nav.hidden=false;
 const {sid,tid}=d.run,saved=railMemory.get(sid),series=snap.runs.filter(r=>r.sid===sid).reverse();
 const tabs=Object.entries(views).map(([k,name])=>'<button '+attr('view',k)+' class="'+(view===k?'on':'')+'" aria-pressed="'+(view===k)+'">'+ico(k)+name+'</button>').join('');
 const tabsNode=nav.querySelector('.mapViews');
 if(tabsNode._html!==tabs){
  refreshBlock(tabsNode,tabs);
  const active=tabsNode.querySelector('.on');
  if(active&&tabsNode.scrollWidth>tabsNode.clientWidth)tabsNode.scrollLeft=active.offsetLeft-(tabsNode.clientWidth-active.offsetWidth)/2;
 }
 const html=series.map((r,i)=>'<button class="turnStop '+(r.tid===tid?'here':'')+'" '+attr('pick',r.tid)+' aria-current="'+(r.tid===tid?'step':'false')+'" title="'+esc(r.preview||r.title)+'"><span class="stationNo">'+pad(i+1)+'</span><span><small>'+stamp(r.start)+(r.nq>1?' · '+(r.nq-1)+' 条追问':'')+'</small><b>'+esc(r.preview||r.title)+'</b></span></button>').join('');
 if(rail._html===html&&prev===sid)return;
 const changing=prev!==sid||saved?.tid!==tid;
 const first=saved?.first;
 refreshBlock(rail,html);
 rail.dataset.sid=sid;
 let left=saved?.left;
 if(saved&&first!==series[0]?.tid){
  const at=series.findIndex(r=>r.tid===saved.tid);
  const pitch=rail.children[1]?.offsetLeft-rail.children[0]?.offsetLeft;
  if(at>=0&&pitch>0)left+=(at-saved.index)*pitch;
  else left=null;
 }
 locateTurn(rail,left,changing);
 railMemory.set(sid,{tid,first:series[0]?.tid,index:series.findIndex(r=>r.tid===tid),latest:series.at(-1)?.tid,left:rail.scrollLeft});
}
window.addEventListener('resize',()=>{
 if(!$('#turnNav').hidden){const rail=$('.turnRail');locateTurn(rail,rail.scrollLeft,true)}
});
function turnHeading(d){
 const r=d.run,runNumber=(railMemory.get(r.sid)?.index??0)+1,sub=d.agents.length-1;
 const question=r.preview||d.questions?.[0]?.text||r.title;
 const status=phase(d.agents[0]),pinned=pins.includes(r.sid);
 const zoom=view==='flow'?'<button data-action="zoomOut" aria-label="缩小" title="缩小">−</button><button data-action="zoomNormal" title="重置比例">'+Math.round(graphState.zoom*100)+'%</button><button data-action="zoomIn" aria-label="放大" title="放大">＋</button><button data-action="fullMap" title="全屏查看" aria-label="全屏查看">'+graphIcon('zoom')+'</button>':'';
 return '<div class="chartHeader"><div class="mapName"><span class="mapIndex">'+pad(runNumber)+'</span><div><span class="mapMeta">'+esc(r.project)+'　/　'+(d.questions?.length||0)+' 条提问　·　'+sub+' 个子代理　·　'+d.events.filter(e=>e.kind==='tool').length+' 次工具</span><h2 title="'+esc(r.labelled?r.title:question)+'">'+(r.labelled?esc(r.title):routeText(question,32))+'</h2></div><span class="mapStatus '+status+'">'+(view==='replay'?'回看中':label[status])+'</span></div>'+
  '<div class="atlasButtons">'+zoom+'<button class="pinTurn" '+attr('pin',r.sid)+' aria-pressed="'+pinned+'">'+(pinned?'✓ 已固定':'＋ 固定')+'</button><button class="saveFlow" data-action="flowFiles" aria-haspopup="dialog">'+ico('save')+'导出本轮</button></div></div>';
}
function detail(d){
 if(!d.agents[0])return '<div class="empty">等待会话索引同步</div>';
 if(view==='flow')return flowScreen(d);
 if(view==='replay'&&frozen?.run.tid!==d.run.tid)freezeTurn();
 const nav='<div class="mapShell deskTitle">'+turnHeading(view==='replay'?frozen:d)+'</div>';
 if(view==='context')return nav+ContextView.render(d);
 if(view==='replay')return nav+playback();
 if(view==='review')return nav+review(d);
 if(view==='logs')return nav+lanes(d)+activity(d);
 const current=d.agents.filter(a=>phase(a)==='live').length;
 const errors=d.events.filter(e=>e.kind==='tool'&&e.status==='failed').length;
 return nav+'<div class="pulse"><div><b>'+current+'</b> / '+d.agents.length+' 个代理运行中</div><div><b>'+d.events.filter(e=>e.kind==='result').length+'</b> 份答复</div><div class="'+(errors?'bad':'')+'"><b>'+errors+'</b> 次工具失败</div><button data-action="usageOpen">本轮 '+compact(total(d))+(d.partial?'*':'')+' · 累计 '+compact(d.cumulative)+' tokens ↗</button>'+quota('pulseQ')+'</div>'+scene(d,snap.now);
}
function scene(d,now,replay=false){
 const people=d.agents;
 const agentName=id=>people.find(a=>a.id===id)?.name||'其他代理';
 const rows=people.map((a,i)=>{
   const own=d.events.filter(e=>e.src===a.id), last=own.at(-1), sp=a.spans.at(-1);
   const output=own.filter(e=>e.kind==='progress'||e.kind==='result').at(-1);
   const tools=own.filter(e=>e.kind==='tool'),failed=tools.filter(e=>e.status==='failed').length;
   const end=sp.end||(sp.state==='live'?now:sp.last);
   const active=sum(a.spans,x=>Math.max(0,(x.end||Math.min(end,now))-x.start));
   const text=output&&output.at>=sp.start?textOnly(output.text):a.note||'尚未发布文字进度';
   const action=(!last||last.at<sp.start)?'已接到任务，等待新活动':eventName(last,d);
   const counts=tools.length+' 次工具'+(failed?' · <b class="bad">'+failed+' 次失败</b>':'')+' · '+own.filter(e=>e.kind==='result').length+' 份答复';
   return '<button class="worker '+(selected===a.id?'chosen':'')+'" style="'+tone(i)+'" '+attr('worker',a.id)+'><div class="split">'+who(a,i)+pill(sp.state)+'</div><div class="what"><b>'+esc(action)+'</b><span>'+duration(active)+'</span></div><div class="excerpt">'+esc(text)+'</div><div class="wfoot"><span>'+counts+'</span><time>'+clock(Math.min(sp.last,now))+'</time></div></button>';
 }).join('');
 const selectedName=selected?agentName(selected):'全部代理';
 let pairs=d.events.map((e,i)=>({e,i})).filter(({e})=>!selected||e.src===selected||e.dst===selected);
 const nFailed=pairs.filter(({e})=>e.kind==='tool'&&e.status==='failed').length;
 const nResult=pairs.filter(({e})=>e.kind==='result').length;
 const chooser=Object.entries({key:'关键动态',result:'答复 '+nResult,fail:'失败 '+nFailed,msg:'联络',tools:'工具'}).map(([k,v])=>'<button '+attr('feed',k)+' class="'+(k===feed?'on':'')+'">'+v+'</button>').join('');
 // A successful tool burst must not push the last handoff or outcome out of sight.
 if(feed==='key'){
   const recent=new Map();
   for(const {e,i} of pairs)if(e.kind==='tool')recent.set(e.src,i);
   pairs=pairs.filter(({e,i})=>e.kind!=='tool'||e.status==='failed'||e.status==='live'||recent.get(e.src)===i);
 }else if(feed==='tools')pairs=pairs.filter(({e})=>e.kind==='tool');
 // Keep individual failures and handoffs, grouping only adjacent same-tool calls.
 const groups=[];
 for(const pair of pairs){
   const e=pair.e,last=groups.at(-1);
   if(feed==='result'&&e.kind!=='result'||feed==='fail'&&!(e.kind==='tool'&&e.status==='failed')||feed==='msg'&&!(e.kind==='task'||e.kind==='msg'||e.kind==='result'&&e.dst))continue;
   if(feed==='tools'&&e.kind==='tool'&&e.status==='done'&&last&&last.e.src===e.src&&last.e.kind==='tool'&&last.e.text===e.text&&last.e.status==='done'&&e.at-last.e.at<90000){
    last.n++;last.e=e;last.i=pair.i;continue;
   }
   groups.push({...pair,n:1});
 }
 const stream=groups.reverse().slice(0,showRows).map(({e,i,n})=>{
  const color=people.findIndex(a=>a.id===e.src),bad=e.status==='failed';
  const extra=e.kind==='progress'||e.kind==='result'?textOnly(e.text):e.kind==='msg'?'仅方向和时间可见':e.kind==='tool'&&e.end?'耗时 '+duration(e.end-e.at):'';
  const title=e.kind==='msg'?agentName(e.src)+' → '+agentName(e.dst):e.kind==='task'?'分派给 '+agentName(e.dst):agentName(e.src);
  const desc=e.kind==='tool'?e.text+(n>1?' × '+n:'')+(bad?' · 失败':''):e.kind==='task'?e.text||'分派任务':kind[e.kind];
  return '<button class="milestone '+(bad?'fault':'')+'" style="'+tone(Math.max(0,color))+'" '+attr('event',i)+'><div class="split"><strong class="truncate">'+esc(title)+'</strong><time>'+clock(e.at)+'</time></div><div class="keyline">'+esc(desc)+(e.kind==='tool'&&extra?' <small>'+esc(n>1?'末次'+extra:extra)+'</small>':'')+'</div>'+(extra&&e.kind!=='tool'?'<div class="excerpt">'+esc(extra)+'</div>':'')+'</button>';
 }).join('');
 return '<div class="studio"><section class="panel team"><div class="split cap"><h2>'+(replay?'当时的分工':'谁在做什么')+'</h2><button class="link" data-action="worker">'+(selected?'清除筛选':'全部 '+people.length+' 人')+'</button></div><div class="cards">'+rows+'</div></section><section class="panel stream"><div class="split cap"><h2 class="truncate">'+esc(selectedName)+'</h2><span class="muted">'+(replay?'回看至 '+clock(now):'最新在前')+'</span></div><div class="channels">'+chooser+'</div><div class="moments">'+(stream||'<div class="empty">当前范围内暂无这类记录</div>')+(groups.length>showRows?'<button class="more pad" data-action="earlier">显示更早的记录</button>':'')+'</div></section></div>';
}
function freezeTurn(){
 frozen=structuredClone(snap.detail);frozen.capturedAt=snap.now;
 const times=frozen.events.flatMap(e=>e.end?[e.at,e.end]:[e.at]);
 frozen.moments=[...new Set([frozen.run.start,...times,...frozen.agents.flatMap(a=>a.spans.flatMap(s=>[s.start,s.end||s.last]))].filter(Boolean))].sort((a,b)=>a-b);
 cursor=0;selected='';feed='key';showRows=12;
}
function pastData(){
 const t=frozen.moments[cursor];
 const events=frozen.events.filter(e=>e.at<=t).map(e=>e.kind==='tool'&&e.end>t?{...e,end:0,status:'live'}:e);
 const agents=frozen.agents.map(a=>{
  const spans=a.spans.filter(s=>s.start<=t).map(s=>{
   if(s.end&&s.end<=t)return {...s,usage:null};
   const last=events.filter(e=>(e.src===a.id||e.dst===a.id)&&e.at>=s.start).at(-1)?.at||s.start;
   return {...s,last,end:0,state:s.state==='unknown'&&t>=s.last?'unknown':'live',usage:null};
  });
  return {...a,spans,usage:null};
 }).filter(a=>a.spans.length);
 return {agents,events};
}
function playback(){
 const n=frozen.moments.length-1;
 return '<section class="panel playback"><div class="split"><b>按事件回看</b><div class="line"><span class="muted">本轮快照 · 跳过空档</span><button class="link" data-action="view" data-id="work">返回现场 →</button></div></div>'+
 '<div class="controls"><button data-action="previous" aria-label="上一步">‹</button><button class="play" data-action="play">播放</button><button data-action="next" aria-label="下一步">›</button><input type="range" min="0" max="'+n+'" value="'+cursor+'" id="seek" aria-label="选择发生时间"><time id="when"></time><select id="speed" aria-label="回看速度">'+[1,2,5,10].map(x=>'<option '+(x===speed?'selected':'')+' value="'+x+'">'+x+' 步/秒</option>').join('')+'</select></div><div class="split"><span class="muted" id="playStatus"></span><div class="line"><button class="link" data-action="jump" data-id="failed">下次失败</button><button class="link" data-action="jump" data-id="result">下份答复</button></div></div></section><div id="past"></div>';
}
function seek(){
 if(!frozen||!$('#past'))return;
 const t=frozen.moments[cursor],d=pastData();
 if(selected&&!d.agents.some(a=>a.id===selected))selected='';
 $('#when').textContent=clock(t);$('#seek').value=cursor;
 $('#playStatus').textContent=(cursor+1)+' / '+frozen.moments.length+' 步 · 已发生 '+d.events.length+' 个事件';
 $('#past').innerHTML=scene(d,t,true);
 $('.play').textContent=player?'暂停':cursor===frozen.moments.length-1?'重播':'播放';
}
function stopPlay(){
 clearInterval(player);player=null;
 if($('.play'))$('.play').textContent='播放';
}
function startPlay(){
 if(cursor>=frozen.moments.length-1)cursor=0;
 player=setInterval(()=>{cursor=Math.min(cursor+1,frozen.moments.length-1);if(cursor>=frozen.moments.length-1)stopPlay();seek()},1000/speed);
 seek();
}
function review(d){
 const m=Metrics.compute(d,snap.now), other=snap.runs.filter(r=>r.sid===d.run.sid&&r.tid!==d.run.tid&&r.status==='done');
 const cards=m.findings.map((f,i)=>'<article class="finding '+f.severity+'"><div class="split"><h3>'+esc(f.title)+'</h3>'+(f.event?'<button class="link" '+attr('evidence',d.events.indexOf(f.event))+'>查看现场 →</button>':'')+'</div><p>'+esc(f.detail)+'</p><div class="proposal">'+esc(f.advice)+'</div></article>').join('');
 const tools=m.tools.slice().sort((a,b)=>b[chart]-a[chart]).filter(t=>chart!=='ms'||t.timed).slice(0,7);
 const bars=tools.map(t=>'<button class="barRow" '+attr('byTool',t.name)+'><span class="truncate" title="'+esc(t.name)+'">'+esc(t.name)+'</span><b>'+(chart==='ms'?duration(t.ms):t.count+' 次')+'</b><i><em style="width:'+(100*t[chart]/Math.max(1,tools[0][chart]))+'%"></em></i></button>').join('');
 const baseline=reference?reference.m:null;
 function score(name,num,formatter,ref){
  const diff=ref!=null&&num!=null?num-ref:null;
  return '<div class="score"><span>'+name+'</span><strong>'+(num!=null?formatter(num):'—')+'</strong>'+(baseline?'<div class="muted">'+(diff===null?'暂无可比值':diff===0?'与对照相同':'对照 '+formatter(ref)+' · '+(diff>0?'+':'−')+formatter(Math.abs(diff)))+'</div>':'')+'</div>';
 }
 const fmt=x=>int(x)+' 次';
 const stats=score('本轮经过时间',m.wall,duration,baseline?.wall)+score('子代理并发峰值',m.peak,x=>x+' 个',baseline?.peak)+score('工具失败次数',m.failed,fmt,baseline?.failed)+score('本轮 Tokens'+(d.partial?' *':''),total(d),compact,reference?.partial||d.partial?null:reference?.tokens);
 const compare=other.length?'<select id="comparison" aria-label="选择对照轮次"><option value="">选择已完成轮次作对照</option>'+other.map(r=>'<option value="'+esc(r.tid)+'" '+(comparison===r.tid?'selected':'')+'>'+stamp(r.start)+' · '+esc(r.title.slice(0,22))+'</option>').join('')+'</select>':'<span class="muted">本对话暂无其他已完成轮次</span>';
 const ranking=m.agents.map((a,i)=>'<button class="contrib" '+attr('byAgent',a.id)+'>'+who(d.agents[i],i,true)+'<span>'+a.results+' 份答复 · '+a.toolCount+' 次工具</span></button>').join('');
 return '<div class="split reviewbar"><h2>'+(d.run.end?'本轮复盘':'阶段复盘 · 任务未结束')+'</h2><div class="line">'+compare+'<button class="small" data-action="export">'+ico('save')+'导出复盘</button></div></div><div class="panel scores">'+stats+'</div>'+
 (comparison||compareMessage?'<p class="muted compareNote">'+esc(compareMessage||'差值为本轮减对照轮。请选工作量接近的轮次，任务未结束时差值会变化。')+'</p>':'')+
 '<div class="studio review"><section class="panel"><div class="split cap"><h2>可以优化什么</h2><span class="muted">按可见记录分析</span></div>'+cards+'</section><div><section class="panel"><div class="split cap"><h2>工具分布</h2><div class="channels">'+['count','ms'].map(k=>'<button class="'+(k===chart?'on':'')+'" '+attr('chart',k)+'>'+(k==='ms'?'累计耗时':'次数')+'</button>').join('')+'</div></div><div class="bars">'+(bars||'<p class="empty">暂无可统计记录</p>')+'</div><p class="hint">'+(chart==='ms'?'各工具时长可重叠，只统计具备起止时间的调用。':'已知成功 '+m.success+' 次，失败 '+m.failed+' 次，其他 '+(m.toolCount-m.known)+' 次。')+'</p></section><section class="panel"><div class="cap split"><h2>交付核对</h2><button class="link" data-action="usageOpen">看 Token 明细 →</button></div>'+ranking+'<p class="hint">点代理查看答复。工具成败和调用频次不能直接衡量交付质量。</p></section></div></div>';
}
async function compareTo(tid){
 const mark=++pending;
 reference=null; comparison=tid;compareMessage=tid?'正在读取对照轮次…':'';render();
 if(!tid)return;
 try{
  const res=await fetch('/api/live?auto=0&turn='+encodeURIComponent(tid),{headers:sourceHeaders(),cache:'no-store'});
  const data=await res.json();if(mark!==pending)return;
  if(!res.ok||data.detail.run.sid!==snap.detail.run.sid)throw Error();
  reference={m:Metrics.compute(data.detail,data.now),tokens:total(data.detail),partial:data.detail.partial};
  compareMessage='';
 }catch{if(mark===pending)compareMessage='无法载入该轮的记录，请重新选择。'}
 render();
}
function exportReview(){
 const d=snap.detail,m=Metrics.compute(d,snap.now);
 const txt=['# '+d.run.title+' · '+(d.run.end?'工作复盘':'阶段复盘'),'',
 '生成于 '+new Date(snap.now).toLocaleString('zh-CN')+'，按本地可见事件统计。','',
 '本轮时长 '+duration(m.wall)+'，子代理并发峰值 '+m.peak+' 个。至少两名子代理同时运行 '+duration(m.parallelMs)+'。',
 '共 '+m.toolCount+' 次工具调用，其中 '+m.success+' 次成功、'+m.failed+' 次失败、'+(m.toolCount-m.known)+' 次未判定。',
 '本轮 '+int(total(d))+' tokens'+(d.partial?'（仅已上报部分）':'')+'。缓存输入已计入输入。','','## 交付记录','',
 ...m.agents.map((a,i)=>'- '+d.agents[i].name+'，提交 '+a.results+' 份答复，调用工具 '+a.toolCount+' 次，联络 '+a.msgs+' 次。'),
 '','## 观察与改进','',...m.findings.map(f=>'### '+f.title+'\n\n'+f.detail+'\n\n'+f.advice+(f.event?'\n\n对应事件发生于 '+clock(f.event.at)+'。':'')+'\n'),
 '## 工具分布','',...m.tools.map(t=>'- '+t.name+' · '+t.count+' 次，失败 '+t.failed+' 次，可统计累计耗时 '+(t.timed?duration(t.ms):'未知')+'。'),
 '','工具耗时可能有重叠。工具成败不等同于内容正确性。'];
 if(reference)txt.push('','## 对照轮次','',stamp(reference.m.start)+'，耗时 '+duration(reference.m.wall)+'，失败 '+reference.m.failed+' 次，子代理并发峰值 '+reference.m.peak+'，'+int(reference.tokens)+' tokens'+(reference.partial?'（部分）':'')+'。');
 downloadBoardFile(new Blob(['\ufeff',txt.join('\n')],{type:'text/markdown;charset=utf-8'}),'协作复盘-'+d.run.start+'.md');
}
function eventPanel(i){
 stopPlay();
 const d=view==='replay'?pastData():snap.detail,e=d.events[i];if(!e)return;
 const dlg=$('#evidence'), a=d.agents.find(a=>a.id===e.src),b=d.agents.find(a=>a.id===e.dst);
 const at=e.end||e.at;
 const context=d.events.map((x,j)=>({x,j})).filter(({x})=>x.src===e.src||x.dst===e.src);
 const pos=context.findIndex(v=>v.j===i);
 dlg.innerHTML='<button class="small close" data-action="dismiss">关闭</button><div class="muted">'+clock(e.at)+' · '+kind[e.kind]+'</div><h2>'+esc(a?.name)+(b?' → '+esc(b.name):'')+'</h2><div class="proof"><b>'+esc(eventName(e,d))+'</b><div class="bodytext">'+(e.kind==='tool'?(e.end?'开始于 '+clock(e.at)+'，结束于 '+clock(e.end)+'，耗时 '+duration(e.end-e.at)+'。':'没有可用的结束时间。'):esc(e.text||'本地记录没有可用的消息正文。'))+'</div></div><h3>该代理前后的活动</h3>'+
 context.slice(Math.max(0,pos-2),pos+3).map(({x,j})=>'<button class="contextLine '+(j===i?'on':'')+'" '+attr('event',j)+'><time>'+clock(x.at)+'</time><span>'+esc(eventName(x,d))+'</span></button>').join('')+
 '<button class="jumpBtn" '+attr('locate',at)+'>定位到工作回看 →</button>';
 if(!dlg.open)dlg.showModal();
 dlg.scrollTop=0;
}
function redraw(){if(view==='replay'&&$('#past'))seek();else render()}
function changeView(next){
 if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
 if(view==='flow')clearRoute();
 stopPlay();view=next;selected='';filter='all';scope='';feed='key';limit=65;showRows=12;
 if(next==='replay')freezeTurn();else frozen=null;
 render();if(next==='replay')seek();
 if(next==='context')sync();
}
function showLogs(tab,person='',tool=''){
 changeView('logs');filter=tab;selected=person;scope=tool;render();
 $('.tabs')?.scrollIntoView({block:'start'});
}
function deskAction(action,id,button){
 switch(action){
  case 'view':if(id!==view)changeView(id);return;
  case 'flowFiles':return openFlowFiles();
  case 'railNext':case 'railPrev':
   $('.turnRail').scrollBy({left:action==='railNext'?320:-320,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});return;
  case 'worker':selected=selected===id?'':id;showRows=12;redraw();if(innerWidth<920&&selected) $('.stream')?.scrollIntoView({block:'start'});return;
  case 'feed':feed=id;showRows=12;return redraw();
  case 'earlier':showRows+=15;return redraw();
  case 'event':case 'evidence':return eventPanel(+id);
  case 'dismiss':return $('#evidence').close();
  case 'locate':
   $('#evidence').close();if(view!=='replay')changeView('replay');
   cursor=frozen.moments.indexOf(+id);if(cursor<0)cursor=0;
   selected='';feed='key';seek();window.scrollTo(0,0);return;
  case 'previous':case 'next':stopPlay();cursor=Math.max(0,Math.min(frozen.moments.length-1,cursor+(action==='next'?1:-1)));return seek();
  case 'play':if(player){stopPlay();return seek()}return startPlay();
  case 'jump':{
   stopPlay();const t=frozen.moments[cursor];
   const dates=frozen.events.filter(e=>id==='result'?e.kind==='result':e.status==='failed').map(e=>id==='failed'?(e.end||e.at):e.at);
   const time=Math.min(...dates.filter(x=>x>t));
   if(!isFinite(time)){notify('后面没有此类记录');return}
   cursor=frozen.moments.indexOf(time);selected='';feed=id==='failed'?'fail':'result';return seek();
  }
  case 'byTool':return showLogs('tool','',id);
  case 'usageOpen':return showLogs('usage');
  case 'byAgent':return showLogs('result',id);
  case 'chart':chart=id;return render();
  case 'export':return exportReview();
  default:return graphAction(action,id,button);
 }
}
document.addEventListener('input',e=>{if(e.target.id==='seek'){stopPlay();cursor=+e.target.value;seek()}});
document.addEventListener('change',e=>{
 if(e.target.id==='speed'){speed=+e.target.value;if(player){stopPlay();startPlay()}}
 if(e.target.id==='comparison'){e.target.blur();compareTo(e.target.value)}
});
const evidence=document.createElement('dialog');evidence.id='evidence';document.body.appendChild(evidence);
if(ids(params.get('turn')||'').length===1){page=params.get('turn');if(['work','context','review','logs'].includes(params.get('view')))view=params.get('view')}
sync();
// Local downloads only. Capture the selected turn when the dialog opens so
// a live poll or a new round cannot silently change the document being saved.
const flowFiles=$('#flowFiles');
let fileSnapshot=null;
function exportTime(ms, precise=false){
 if(!Number.isFinite(ms)||!ms)return '';
 const d=new Date(ms);
 return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+clock(ms)+(precise?'.'+String(d.getMilliseconds()).padStart(3,'0'):'');
}
function fileText(value){
 let t=String(value??'').replace(/\u0000/g,'');
 if(key&&key.length>=8)t=t.replaceAll(key,'[已隐藏]');
 return t.replace(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/?#(?:key|turn|pins)=[^\s)\]，。]*/gi,'[本机链接已隐藏]')
         .replace(/([#?&]key=)[\w-]{8,}/gi,'$1[已隐藏]');
}
function fileModel(snapshot,hide){
 const {detail:d,round,now}=snapshot, r=d.run;
 const redact=t=>hide&&t?'正文已隐藏':fileText(t);
 // Allowlist the current turn's fields. Do not serialize snapshots, session
 // lists, account quota, raw object identifiers, or cumulative usage.
 const title=hide?'提问流转':fileText((r.labelled?r.title:r.preview)||d.questions?.[0]?.text||r.title);
 const run={sid:r.sid,start:r.start,end:r.end,status:r.status,title,preview:title,project:hide?'':fileText(r.project)};
 const questions=(d.questions||[]).map(q=>({at:q.at,attachments:q.attachments||0,text:redact(q.text)}));
 const agents=d.agents.map(a=>({id:a.id,name:fileText(a.name),note:hide?'':fileText(a.note),alias:hide?'':fileText(a.alias),
  spans:[{state:phase(a)}],usage:a.usage}));
 const events=d.events.map(e=>({at:e.at,end:e.end,status:e.status,src:e.src,dst:e.dst,kind:e.kind,
  text:e.kind==='tool'?fileText(hide?e.text.split(' · ')[0]:e.text):redact(e.text)}));
 const model=routeModel({run,agents,events,questions,usage:d.usage,partial:d.partial});
 return {...model,round,now,hide};
}
function fileRows(m){
 const rows=m.questions.map((q,i)=>({at:q.at,title:qp(q,i),from:'你',to:'主代理',text:q.text||'仅附件',attachments:q.attachments}));
 for(const e of m.d.events){
  const final=e.src===m.root&&e.kind==='result',tool=e.kind==='tool';
  rows.push({at:e.at,title:final?'最终答复':kind[e.kind],from:m.name(e.src),
   to:final?'你':e.dst?m.name(e.dst):'',text:e.text||(['msg','task'].includes(e.kind)?'未记录正文':''),
   tool,status:tool?label[e.status]||'待确认':'',end:e.end,ms:tool&&e.end&&e.end>=e.at?e.end-e.at:''});
 }
 return rows.sort((a,b)=>a.at-b.at);
}
function flowCSV(m){
 // Quoting alone doesn't stop spreadsheet programs from parsing formulas.
 const cell=value=>{
  let t=String(value??'');
  if(/^[\t\r\n]|^[\s\u200b-\u200f]*[=+\-@＝＋－＠]/u.test(t))t="'"+t;
  return '"'+t.replace(/"/g,'""')+'"';
 };
 const rows=[['序号','发生时间（本机）','类型','发送方','接收方','内容或工具','附件数','状态','结束时间（本机）','耗时（毫秒）']];
 for(const [i,e] of fileRows(m).entries())rows.push([i+1,exportTime(e.at,true),e.title,e.from,e.to,e.text,e.attachments,e.status,exportTime(e.end,true),e.ms]);
 return rows.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}
function flowMarkdown(m){
 const d=m.d,run=d.run;
 const safe=v=>esc(String(v??'').replace(/\s+/g,' ')).replace(/([\\|\x60*[\]~])/g,'\\$1');
 const out=['# 提问流转 · 第 '+pad(m.round)+' 轮','',safe(run.title),'',
  '开始于 '+exportTime(run.start)+'，数据截至 '+exportTime(m.now)+'（本机时间）。',
  '','本轮有 '+m.questions.length+' 条提问、'+(m.people.length-1)+' 个子代理、'+d.events.filter(e=>e.kind==='tool').length+' 次工具调用。',
  '本轮 Token 合计 '+int(total(d))+(d.partial?'（仅已上报部分）':'')+'。缓存输入已计入输入。'];
 if(m.hide)out.push('','已隐藏标题、提问、任务说明和答复正文。');
 out.push('','## 代理工作','','| 代理 | 状态 | 工具调用 | 失败 | 答复 | 输入 Token | 其中缓存 | 输出 Token | 总 Token |',
  '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
 for(const [i,a] of m.people.entries()){
  const s=m.stats.agents[i],u=a.usage;
  out.push('| '+[safe(a.name),label[phase(a)],sum(s.tools,t=>t.count),s.failed,s.results.length,
   int(u?.input_tokens),int(u?.cached_input_tokens),int(u?.output_tokens),int(total(a))].join(' | ')+' |');
 }
 if(m.stats.links.length){
  out.push('','## 分派、联络与交付','','| 发送方 | 接收方 | 事件 | 次数 | 首次 | 最近 |','| --- | --- | --- | ---: | --- | --- |');
  for(const l of m.stats.links)out.push('| '+[safe(m.name(l.src)),safe(m.name(l.dst)),kind[l.kind],l.count,exportTime(l.first),exportTime(l.last)].join(' | ')+' |');
 }
 out.push('','## 提问与工作记录','','以下按时间排列。时间先后不代表任务归属，联络记录不代表对方已读。');
 const records=fileRows(m).filter(e=>!e.tool);
 if(!records.length)out.push('','暂无提问、进度或答复。');
 for(const e of records){
  out.push('','### '+exportTime(e.at)+' · '+e.title+' · '+safe(e.from)+(e.to?' → '+safe(e.to):'')+(e.attachments?' · '+e.attachments+' 个附件':''),'');
  // Indented literal blocks preserve text without rendering links or HTML.
  out.push(e.text.replace(/\r\n?/g,'\n').split('\n').map(s=>'    '+s).join('\n'));
 }
 if(m.stats.agents.some(a=>a.tools.length)){
  out.push('','## 工具统计','','| 代理 | 工具 | 调用 | 失败 |','| --- | --- | ---: | ---: |');
  for(const [i,a] of m.stats.agents.entries())for(const t of a.tools)out.push('| '+[safe(m.people[i].name),safe(t.name),t.count,t.failed].join(' | ')+' |');
 }
 return out.join('\n')+'\n';
}
function downloadBoardFile(blob,filename){
 if(!blob?.size)throw new Error('empty file');
 const link=document.createElement('a');
 link.href=URL.createObjectURL(blob);link.download=filename;
 document.body.appendChild(link);
 try{link.click()}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),30000)}
}
function updateFilePrivacy(){
 $('#privacyHint').textContent=$('#hideCopy').checked?'仍包含代理名、工具类别和时间。分享前请检查。':'文件仅在本机生成，可能包含你的提问和代理答复。';
}
function openFlowFiles(){
 const detail=view==='replay'&&frozen?frozen:snap?.detail;
 if(!detail?.agents?.length)return notify('当前没有可导出的轮次');
 const round=snap.runs.filter(r=>r.sid===detail.run.sid).reverse().findIndex(r=>r.tid===detail.run.tid)+1;
 fileSnapshot={detail,round,now:detail.capturedAt||snap.now};
 $('#fileScope').textContent='第 '+pad(round)+' 轮 · '+(detail.questions?.length||0)+' 条提问 · '+(detail.agents.length-1)+' 个子代理 · 截至 '+clock(fileSnapshot.now);
 $('#fileHint').textContent='';
 updateFilePrivacy();
 flowFiles.showModal();
}
async function saveFlowFile(format){
 if(!fileSnapshot||!['png','md','csv'].includes(format)||flowFiles.hasAttribute('aria-busy'))return;
 const snapshot=fileSnapshot;
 const controls=flowFiles.querySelectorAll('button,input');
 const busy=value=>{
  if(value)flowFiles.setAttribute('aria-busy','true');else flowFiles.removeAttribute('aria-busy');
  for(const el of controls)el.disabled=value;
 };
 busy(true);
 try{
  $('#fileHint').textContent='正在生成文件…';
  const m=fileModel(snapshot,$('#hideCopy').checked);
  const date=exportTime(m.d.run.start||m.now).replace(/[-:]/g,'').replace(' ','-');
  const filename='提问流转-'+date+'-第'+pad(m.round)+'轮'+(m.hide?'-隐藏正文':'')+'.'+format;
  const blob=format==='png'?await exportFlowPng(m):new Blob(['\ufeff',format==='md'?flowMarkdown(m):flowCSV(m)],
   {type:(format==='md'?'text/markdown':'text/csv')+';charset=utf-8'});
  if(!flowFiles.open||fileSnapshot!==snapshot)return;
  downloadBoardFile(blob,filename);
  flowFiles.close();
  notify('已请求下载 '+filename);
 }catch(error){
  $('#fileHint').textContent=error instanceof RangeError?error.message:
   format==='png'?'图片生成失败，请重试或改用 Markdown 工作记录。':'导出失败，请重试。';
 }finally{busy(false)}
}
flowFiles.querySelector('.closeFiles').onclick=()=>flowFiles.close();
flowFiles.addEventListener('close',()=>{if(!flowFiles.open)fileSnapshot=null});
$('#hideCopy').onchange=updateFilePrivacy;
for(const btn of flowFiles.querySelectorAll('[data-format]')){
 btn.insertAdjacentHTML('beforeend',ico('save'));
 btn.onclick=()=>saveFlowFile(btn.dataset.format);
}
// The array order determines the printed step numbers. Only dependencies set the depth.
const WorkflowGraph=(()=>{
 const states=new WeakMap();
 const H=86,GAP=42,SPACE=24;
 const phases=new Map([
  ['plan',['规划','M6 5h12v15H6z M9 3h6v4H9z M9 11h6 M9 15h4']],
  ['work',['执行','M8 4 3 12l5 8 M16 4l5 8-5 8 M14 6l-4 12']],
  ['delegate',['分工','M9 3h6v6H9z M12 9v3 M5 15v-3h14v3 M2 15h6v6H2z M16 15h6v6h-6z']],
  ['verify',['验证','M12 2 4 5v6q0 6 8 11 8-5 8-11V5z M8.5 11l2.5 2.5 5-5']],
  ['deliver',['交付','M5 21V4q3-2 7 0t7 0v10q-3 2-7 0t-7 0']]
 ]);
 const icon=d=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+d+'"/></svg>';
 const number=i=>String(i+1).padStart(2,'0');
 function layout(steps,available){
  const nodes=steps.map((step,i)=>({step,i,parents:[],children:[],depth:0}));
  const byId=new Map(nodes.map(n=>[n.step.id,n]));
  let edges=0;
  for(const n of nodes){
   for(const id of new Set(n.step.depends||[])){
    const parent=byId.get(id);
    if(!parent||parent===n)continue;
    parent.children.push(n);n.parents.push(parent);edges++;
   }
   n.pending=n.parents.length;
  }
  // Kahn's algorithm also handles reversed input and chains longer than the call stack.
  const ready=nodes.filter(n=>!n.pending),levels=[];
  for(let i=0;i<ready.length;i++){
   const n=ready[i];
   for(const child of n.children){
    child.depth=Math.max(child.depth,n.depth+1);
    if(!--child.pending)ready.push(child);
   }
  }
  for(const n of nodes)(levels[n.depth]??=[]).push(n);
  const pad=available<280?18:available<380?24:36;
  const cols=Math.max(1,Math.min(3,Math.floor((available-2*pad+SPACE)/(216+SPACE))));
  const width=Math.max(196+2*pad,Math.min(available,3*290+2*SPACE+2*pad));
  let row=0;
  for(const level of levels){
   // Wrap a wide rank before the next rank. Keep the gutters free for long edges.
   for(let start=0;start<level.length;start+=cols){
    const line=level.slice(start,start+cols),count=line.length;
    const w=Math.floor(Math.min(count===1?344:290,(width-2*pad-(count-1)*SPACE)/count));
    const left=Math.floor((width-count*w-(count-1)*SPACE)/2);
    for(const [i,n] of line.entries()){
     n.x=left+i*(w+SPACE);n.y=22+row*(H+GAP);n.w=w;n.h=H;n.row=row;
    }
    row++;
   }
  }
  return {nodes,byId,width,height:44+row*(H+GAP)-GAP,pad,dense:edges>3*nodes.length+48};
 }

 function wire(graph,a,b){
  const x=a.x+Math.floor(a.w/2),y=a.y+H,u=b.x+Math.floor(b.w/2),v=b.y-4;
  let line='M'+x+' '+y;
  if(b.row===a.row+1){
   const t=y+GAP/2;
   line+=x===u?'V'+v:'C'+x+' '+(t+9)+' '+u+' '+(t-9)+' '+u+' '+v;
  }else{
   // Cross intermediate ranks outside the cards, turning only in the row gaps.
   const side=Math.abs(x+u-graph.width)<3?a.i%2===0:x+u<graph.width;
   const lane=9+a.i%3*Math.floor((graph.pad-15)/2);
   const edge=side?lane:graph.width-lane,r=side?-7:7;
   const top=y+14,bottom=v-13;
   line+='V'+(top-7)+'q0 7 '+r+' 7H'+(edge-r)+'q'+r+' 0 '+r+' 7V'+(bottom-7)
        +'q0 7 '+(-r)+' 7H'+(u+r)+'q'+(-r)+' 0 '+(-r)+' 7V'+v;
  }
  return line+'m-4 -5 4 5 4 -5';
 }
 function link(graph,a,b,dir=''){
  return '<path class="'+dir+(a.step.selected===false||b.step.selected===false?' wgDashed':'')+
    '" d="'+wire(graph,a,b)+'"/>';
 }
 function card(n){
  const s=n.step,kind=phases.has(s.kind)?s.kind:'work',[phase,path]=phases.get(kind);
  const excluded=s.selected===false,title=s.title?.trim()||'未命名步骤',actor=s.actor||'未分配';
  const label=['第 '+(n.i+1)+' 步',phase,actor,title,excluded?'未勾选':'',
   s.source?'第 '+s.source+' 轮':'',...(s.tools||[])].filter(Boolean).join(' · ');
  return '<button type="button" data-node-id="'+esc(s.id)+'" class="wgNode wg-'+kind+
   (excluded?' wgExcluded':'')+(n.w<244?' wgNarrow':'')+'" aria-pressed="false" aria-label="'+esc(label)+'" title="'+esc(label)+
   '" style="left:'+n.x+'px;top:'+n.y+'px;width:'+n.w+'px;height:'+n.h+'px">'+
   '<span class="wgTop"><span class="wgIndex">'+number(n.i)+'</span>'+
   '<span class="wgPhase">'+icon(path)+phase+'</span><span class="wgActor">'+esc(actor)+'</span>'+
   (excluded?'<span class="wgOff">未勾选</span>':'')+
   '<span class="wgGrip" title="拖到另一节点调整顺序">'+icon('M9 6h.1 M15 6h.1 M9 12h.1 M15 12h.1 M9 18h.1 M15 18h.1')+'</span></span>'+
   '<span class="wgTitle">'+esc(title)+'</span></button>';
 }
 function control(action,label,content){
  return '<button type="button" data-wg="'+action+'" title="'+label+'" aria-label="'+label+'">'+content+'</button>';
 }
 function toolbar(count){
  return '<div class="wgBar">'+
   control('prev','上一步',icon('M15 5l-7 7 7 7'))+
   '<input class="wgJump" inputmode="numeric" maxlength="4" aria-label="定位步骤序号" title="输入序号后按回车键定位">'+
   '<span class="wgCount">/ '+count+'</span>'+control('next','下一步',icon('M9 5l7 7-7 7'))+
   '<span class="wgHelp" title="选中节点后可用方向键切换，Alt 加方向键调整顺序">拖动节点调整顺序</span>'+
   control('minus','缩小',icon('M5 12h14'))+control('reset','恢复原始大小','100%')+
   control('plus','放大',icon('M12 5v14 M5 12h14'))+
   control('locate','定位当前步骤',icon('M12 2v4m0 12v4M2 12h4m12 0h4 M4 12a8 8 0 1 1 16 0 8 8 0 1 1-16 0 M10 12a2 2 0 1 1 4 0 2 2 0 1 1-4 0'))+'</div>';
 }
 function size(s){
  const {graph,zoom}=s;
  s.paper.style.width=Math.ceil(graph.width*zoom)+'px';
  s.paper.style.height=Math.ceil(graph.height*zoom)+'px';
  s.sheet.style.transform='scale('+zoom+')';
  s.controls.reset.textContent=Math.round(zoom*100)+'%';
  s.controls.minus.disabled=zoom<=.5;
  s.controls.plus.disabled=zoom>=1.75;
 }
 function reveal(s,center=false){
  const {current:n,view,paper,zoom}=s;
  if(!n)return;
  const x=paper.offsetLeft+n.x*zoom,y=paper.offsetTop+n.y*zoom;
  if(center||x<view.scrollLeft+6||x+n.w*zoom>view.scrollLeft+view.clientWidth-6)
   view.scrollLeft=x+(n.w*zoom-view.clientWidth)/2;
  if(center||y<view.scrollTop+6||y+H*zoom>view.scrollTop+view.clientHeight-6)
   view.scrollTop=y+(H*zoom-view.clientHeight)/2;
 }
 function focus(host,selectedId){
  const s=states.get(host);
  if(!s)return;
  const {graph,controls}=s,n=graph.byId.get(selectedId)||graph.nodes[0];
  if(s.current){
   s.current.el.setAttribute('aria-pressed','false');
   s.current.el.tabIndex=-1;
   for(const p of s.current.parents)p.el.classList.remove('wgIn');
   for(const c of s.current.children)c.el.classList.remove('wgOut');
  }
  s.current=n;n.el.setAttribute('aria-pressed','true');n.el.tabIndex=0;
  for(const p of n.parents)p.el.classList.add('wgIn');
  for(const c of n.children)c.el.classList.add('wgOut');
  s.active.innerHTML=n.parents.map(a=>link(graph,a,n,'wgIn')).join('')+
    n.children.map(b=>link(graph,n,b,'wgOut')).join('');
  s.jump.value=n.i+1;controls.prev.disabled=!n.i;controls.next.disabled=n.i===graph.nodes.length-1;
  reveal(s);
 }
 function draw(s,id,position){
  s.measured=s.view.clientWidth;
  const g=s.graph=layout(s.steps,s.measured),lines=[];
  if(!g.dense)for(const n of g.nodes)for(const p of n.parents)lines.push(link(g,p,n));
  s.current=null;
  s.sheet.style.width=g.width+'px';s.sheet.style.height=g.height+'px';
  s.sheet.innerHTML='<svg class="wgLinks" width="'+g.width+'" height="'+g.height+'" aria-hidden="true">'+
   lines.join('')+'<g></g></svg>'+g.nodes.map(card).join('');
  s.active=s.sheet.querySelector('g');
  for(const [i,el] of s.sheet.querySelectorAll('.wgNode').entries()){
   g.nodes[i].el=el;el.tabIndex=-1;
  }
  s.shell.querySelector('.wgDense').hidden=!g.dense;
  size(s);
  if(position)s.view.scrollTo(position.x,position.y);
  focus(s.host,id);
 }

 function bindControls(s,onPick,onMove){
  const choose=i=>{
   const n=s.graph.nodes[i];
   if(n)onPick(n.step.id);
  };
  s.jump.addEventListener('focus',()=>s.jump.select());
  s.jump.addEventListener('blur',()=>{s.jump.value=s.current.i+1});
  s.jump.addEventListener('keydown',e=>{
   if(e.key==='Enter'){
    e.preventDefault();
    const i=Number(s.jump.value)-1;
    s.jump.blur();choose(i);
   }else if(e.key==='Escape')s.jump.blur();
  });
  s.shell.addEventListener('click',e=>{
   const el=e.target.closest('button');
   if(!el)return;
   if(el.dataset.nodeId){
    if(!e.detail||!s.moved)onPick(el.dataset.nodeId);
    return;
   }
   const cmd=el.dataset.wg;
   if(cmd==='prev'||cmd==='next')return choose(s.current.i+(cmd==='prev'?-1:1));
   if(cmd!=='locate'){
    s.zoom=cmd==='reset'?1:s.zoom+(cmd==='minus'?-.25:.25);
    size(s);
   }
   reveal(s,true);
  });
  s.sheet.addEventListener('keydown',e=>{
   const n=s.graph.byId.get(e.target.dataset.nodeId);
   if(!n)return;
   const dir={ArrowUp:-1,ArrowLeft:-1,ArrowDown:1,ArrowRight:1}[e.key];
   if(!dir)return;
   e.preventDefault();
   const target=s.graph.nodes[n.i+dir];
   if(!target)return;
   if(e.altKey)onMove(n.step.id,target.step.id);
   else choose(target.i);
   states.get(s.host)?.current.el.focus({preventScroll:true});
  });
 }
 function bindDrag(s,onMove){
  const {sheet,view}=s;
  let drag,frame;
  function mark(target){
   if(target===drag.target)return;
   drag.target?.classList.remove('wgTarget');
   drag.target=target;target?.classList.add('wgTarget');
  }
  function track(){
   if(!sheet.isConnected||!sheet.contains(drag.el))return;
   const {x,y,el}=drag,r=view.getBoundingClientRect();
   const target=document.elementFromPoint(x,y)?.closest('.wgNode');
   mark(target&&target!==el&&sheet.contains(target)?target:null);
   if(x<r.left||x>r.right||y<r.top||y>r.bottom)return;
   const dx=x<r.left+24?-10:x>r.right-24?10:0;
   const dy=y<r.top+30?-12:y>r.bottom-30?12:0;
   if(dx||dy){
    view.scrollBy(dx,dy);
    frame=requestAnimationFrame(track);
   }
  }
  sheet.addEventListener('pointerdown',e=>{
   if(!e.isPrimary||e.button!==0)return;
   const el=e.target.closest('.wgNode');
   s.moved=false;
   if(!el||e.pointerType==='touch'&&!e.target.closest('.wgGrip'))return;
   drag={el,id:e.pointerId,x:e.clientX,y:e.clientY};
   el.setPointerCapture(e.pointerId);
  });
  sheet.addEventListener('pointermove',e=>{
   if(drag?.id!==e.pointerId)return;
   if(!s.moved&&Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<6)return;
   s.moved=true;drag.el.classList.add('wgDragging');sheet.classList.add('wgMoving');
   drag.x=e.clientX;drag.y=e.clientY;
   cancelAnimationFrame(frame);track();
  });
  function finish(e){
   if(drag?.id!==e.pointerId)return;
   cancelAnimationFrame(frame);
   const {el,target}=drag;
   mark(null);drag=null;
   el.classList.remove('wgDragging');sheet.classList.remove('wgMoving');
   if(e.type==='pointerup'&&target)onMove(el.dataset.nodeId,target.dataset.nodeId);
  }
  for(const event of ['pointerup','pointercancel','lostpointercapture'])sheet.addEventListener(event,finish);
 }
 function mount(host,steps,selectedId,onPick,onMove){
  const prev=states.get(host);
  const position=prev&&{x:prev.view.scrollLeft,y:prev.view.scrollTop};
  prev?.observer.disconnect();
  if(!steps.length){
   states.delete(host);host.innerHTML='<div class="wgEmpty">添加步骤后即可查看依赖关系</div>';return;
  }
  host.innerHTML='<div class="wgShell">'+toolbar(steps.length)+
   '<div class="wgDense" hidden>依赖较多，仅显示当前步骤的直接连线</div>'+
   '<div class="wgView" role="region" aria-label="步骤依赖图，方向键切换步骤，Alt 加方向键调整顺序">'+
   '<div class="wgPaper"><div class="wgSheet"></div></div></div></div>';
  const get=q=>host.querySelector(q);
  const s={host,steps,zoom:prev?.zoom||1,shell:get('.wgShell'),view:get('.wgView'),jump:get('.wgJump'),
   sheet:get('.wgSheet'),paper:get('.wgPaper'),controls:{}};
  for(const b of host.querySelectorAll('[data-wg]'))s.controls[b.dataset.wg]=b;
  states.set(host,s);
  bindControls(s,onPick,onMove);bindDrag(s,onMove);draw(s,selectedId,position);
  s.observer=new ResizeObserver(()=>{
   if(!s.view.clientWidth)return;
   if(s.measured!==s.view.clientWidth)draw(s,s.current.step.id);
   else reveal(s);
  });
  s.observer.observe(s.view);
 }
 if(typeof module!=='undefined'&&module.exports)module.exports={layout,wire};
 return {mount,focus};
})();
// Local workflow transformations. Structural edits replace steps, leaving
// their historical evidence intact. No graph operation executes a step.
const WorkflowModel=(()=>{
 const unique=xs=>[...new Set(xs)];
 function valid(steps){
  const next=new Map(steps.map(s=>[s.id,[]])),counts=new Map(),ready=[];
  for(const s of steps){
   counts.set(s.id,s.depends.length);
   if(!s.depends.length)ready.push(s.id);
   for(const p of s.depends){
    if(!next.has(p))return false;
    next.get(p).push(s.id);
   }
  }
  for(let i=0;i<ready.length;i++)for(const k of next.get(ready[i])){
   counts.set(k,counts.get(k)-1);if(!counts.get(k))ready.push(k);
  }
  return ready.length===steps.length;
 }
 function edit(steps,action,i,value){
  let out=steps.slice(),current=out[i],active=current?.id;
  const replace=(j,changes)=>out[j]={...out[j],...changes};
  if(action==='add'||action==='insert'){
   if(steps.length>=2000)throw Error('本流程已达 2,000 步，请拆分后再编辑。');
   const taken=new Set(out.map(s=>s.id)),parents=new Set(out.flatMap(s=>s.depends));
   let n=steps.length+1;while(taken.has('n'+n))n++;
   active='n'+n;
   const after=action==='insert'&&current;
   if(after)out.forEach((s,j)=>{
    if(s.depends.includes(current.id))replace(j,{depends:s.depends.map(p=>p===current.id?active:p)});
   });
   out.splice(after?i+1:out.length,0,{title:'',detail:'',actor:'手动添加',tools:[],source:1,kind:'work',selected:true,id:active,
    depends:after?[current.id]:out.filter(s=>!parents.has(s.id)).map(s=>s.id),evidence:[]});
  }else if(!current)throw Error('请选择工作步骤。');
  else if(action==='remove'){
   out.forEach((s,j)=>{
    if(s.depends.includes(active))replace(j,{depends:unique(s.depends.flatMap(p=>p===active?current.depends:[p]))});
   });
   out.splice(i,1);active=out[i]?.id||out[i-1]?.id;
  }else if(action==='move'||action==='up'||action==='down'){
   const j=action==='move'?value:i+(action==='down'?1:-1);
   if(!steps[j]||i===j)return null;
   // Move the work and its evidence together. The destination inherits its
   // slot's connections, a permutation of the same acyclic graph.
   out.splice(i,1);out.splice(j,0,current);
   const slots=new Map(steps.map((s,k)=>[s.id,out[k].id]));
   out=out.map((s,k)=>({...s,depends:steps[k].depends.map(p=>slots.get(p))}));
  }else if(action==='merge'){
   const b=out[i+1];
   if(!b)throw Error('没有可合并的下一步。');
   if(current.selected!==b.selected)throw Error('请先让两步的勾选状态一致。');
   const tools=unique(current.tools.concat(b.tools));
   const evidence=unique([...(current.evidence||[]),...(b.evidence||[])].map(x=>JSON.stringify(x))).map(x=>JSON.parse(x));
   const detail=[current.detail,b.title,b.detail].filter(Boolean).join('\n');
   if(detail.length>1000||tools.length>12||evidence.length>12)throw Error('合并会丢失内容，请先缩短详情或保留独立节点。');
   const depends=unique([...current.depends,...b.depends]).filter(p=>p!==active&&p!==b.id);
   replace(i,{detail,depends,tools,evidence,source:current.actor==='手动添加'?b.source:current.source,
    actor:current.actor===b.actor?current.actor:'合并步骤'});
   out.splice(i+1,1);
   out.forEach((s,j)=>{
    if(s.depends.includes(b.id))replace(j,{depends:unique(s.depends.map(p=>p===b.id?active:p))});
   });
  }else if(action==='link')replace(i,{depends:unique(current.depends.concat(value))});
  else if(action==='unlink')replace(i,{depends:current.depends.filter(p=>p!==value)});
  else if(action==='independent')replace(i,{depends:[]});
  else if(action==='parallel'){
   if(!i)throw Error('首个步骤没有上一步。');
   const prev=out[i-1],joins=unique([...prev.depends,...current.depends]).filter(p=>p!==prev.id&&p!==current.id);
   replace(i-1,{depends:joins});replace(i,{depends:joins.slice()});
   out.forEach((s,j)=>{
    if(j!==i&&j!==i-1&&s.depends.some(p=>p===active||p===prev.id))replace(j,{depends:unique([...s.depends,prev.id,active])});
   });
  }else if(action==='chain')out=out.map((s,j)=>({...s,depends:j?[out[j-1].id]:[]}));
  else throw Error('未知编辑操作。');
  if(!valid(out))throw Error('此调整会形成循环依赖。请先解除冲突的连线。');
  return {steps:out,active};
 }
 return {edit,valid};
})();
if(typeof module!=='undefined'&&module.exports)module.exports=WorkflowModel;

const WorkflowEdit=(()=>{
 function mount(host,draft,{api,notify,changed,renderSteps,openTurn,kinds,focusId}){
  const node=q=>host.querySelector(q),steps=()=>draft.steps;
  let id=steps().find(s=>s.id===focusId)?.id||steps()[0]?.id,tab='edit',seq=0;
  const history=[],future=[];
  const index=key=>steps().findIndex(s=>s.id===key);
  const title=(s,i)=>pad(i+1)+' · '+(s.title||'未命名步骤');
  const sourceLabel=n=>{
   const src=draft.sources?.[n-1];
   if(!src)return '原流程第 '+n+' 轮';
   const num=draft.sources.slice(0,n).filter(s=>s.group===src.group).length;
   return '对话 '+src.group+' · 所选第 '+num+' 轮';
  };
  const button=(act,txt,val='',off=false,cls='')=>'<button class="wbBtn '+cls+'" data-edit="'+act+'" data-val="'+esc(val)+'" '+(off?'disabled':'')+'>'+txt+'</button>';
  host.innerHTML='<div class="weBar wbBetween"><div class="wbFlex"><h2>工作流画布</h2><span class="wbTag" id="weCounts"></span></div>'+
   '<div class="wbFlex"><input type="search" id="weFind" aria-label="查找步骤" placeholder="查步骤、角色、工具"><span id="weFound"></span>'+button('search','查找')+
   button('undo','↶ 撤销')+button('redo','↷ 重做')+'</div></div>'+
   '<div class="weBody"><div class="weGraph"></div><div class="weInspect"><div class="weTabs">'+button('tab','编辑','edit')+button('tab','依赖','links')+button('tab','溯源','source')+'</div><div class="wePanel"></div></div></div>'+
   '<div class="weNote wbBetween"><small>连线表示建议的前置关系。拖动换位时继承目标位置的连线，撤销仅针对结构修改。</small><div class="wbFlex">'+button('chain','全部改为串行','','','wbLink')+button('add','＋ 末尾添加','','','wbLink')+'</div></div>';
  const graph=node('.weGraph'),pane=node('.wePanel');
  function pick(key,where){
   if(index(key)<0)return;
   id=key;if(where)tab=where;
   WorkflowGraph.focus(graph,id);panel();
  }
  let redraw;
  function paint(){
   clearTimeout(redraw);
   node('#weCounts').textContent=steps().filter(s=>s.selected).length+' / '+steps().length+' 步';
   node('[data-edit="undo"]').disabled=!history.length;node('[data-edit="redo"]').disabled=!future.length;
   node('[data-edit="add"]').disabled=steps().length>=2000;
   node('#weFound').textContent='';
   WorkflowGraph.mount(graph,steps(),id,pick,(key,target)=>modify('move',index(key),index(target)));
  }
  function panel(){
   ++seq;
   for(const b of host.querySelectorAll('[data-edit=tab]'))b.setAttribute('aria-pressed',String(b.dataset.val===tab));
   const i=index(id),s=steps()[i];
   pane.scrollTop=0;
   if(!s){pane.innerHTML='<p>没有可用的公开步骤，可以手动补充。</p>'+button('add','＋ 添加第一步');return}
   const heading='<div class="wbBetween"><strong>步骤 '+pad(i+1)+'</strong><div class="wbFlex">'+button('pick','上一项',steps()[i-1]?.id,!i,'wbLink')+button('pick','下一项',steps()[i+1]?.id,!steps()[i+1],'wbLink')+'</div></div>';
   let body;
   if(tab==='edit'){
    body='<div class="wbBetween"><label><input type="checkbox" data-edit-field="selected" '+(s.selected?'checked':'')+'> 纳入 Skill</label>'+
     '<select aria-label="节点类型" data-edit-field="kind">'+Object.entries(kinds).map(([k,v])=>'<option value="'+k+'" '+(s.kind===k?'selected':'')+'>'+v+'</option>').join('')+'</select></div>'+
     '<label>操作名称<input data-edit-field="title" maxlength="100" placeholder="填写具体动作" value="'+esc(s.title)+'"></label>'+
     '<label>方法与预期结果<textarea data-edit-field="detail" maxlength="1000" rows="4">'+esc(s.detail)+'</textarea></label>'+
     '<div class="wbFlex">'+[s.actor,...s.tools].filter(Boolean).map(x=>'<span class="wbTag">'+esc(x)+'</span>').join('')+'</div>'+
     (s.actor==='手动添加'?'':button('tab',sourceLabel(s.source)+' · 查看证据 →','source',false,'wbLink'))+
     '<div class="wbFlex">'+button('up','↑ 上移','',!i)+button('down','↓ 下移','',!steps()[i+1])+button('insert','后插一步','',steps().length>=2000)+button('merge','合并下一步','',!steps()[i+1])+button('remove','移除','',false,'wbDanger wbLink')+'</div>';
   }else if(tab==='links'){
    const related=(s,remove)=>'<div class="weRelated">'+button('pick',esc(title(s,index(s.id))),s.id,false,'wbLink')+(remove?button('unlink','断开',s.id,false,'wbMini'):'')+'</div>';
    const next=steps().filter(n=>n.depends.includes(id));
    body='<b>'+esc(s.title)+'</b><h3>前置步骤 · '+s.depends.length+'</h3>'+
     (s.depends.map(p=>related(steps()[index(p)],true)).join('')||'<small>无前置要求，可独立开始。</small>')+
     '<div class="weLink"><select aria-label="选择前置步骤" id="weParent"><option value="">选择前置步骤</option>'+steps().map((p,j)=>p.id===id||s.depends.includes(p.id)?'':'<option value="'+esc(p.id)+'">'+esc(title(p,j).slice(0,65))+'</option>').join('')+'</select>'+button('link','连接')+'</div>'+
     '<div class="wbFlex">'+button('independent','清除前置','',!s.depends.length)+button('parallel','与上一步并行','',!i)+'</div>'+
     '<small>并行后两步共用前置和后续节点。生成 Skill 时按依赖排序，跳过未勾选的步骤并接续上游。</small>'+
     '<h3>后续步骤 · '+next.length+'</h3>'+next.map(n=>related(n,false)).join('');
   }else{
    const kinds={task:'任务分派',question:'提问',tool:'工具',progress:'公开进展',result:'公开答复'};
    const flags={failed:'失败',done:'完成',live:'运行中',stopped:'已停止',unknown:'未知'};
    const evidence=s.evidence||[];
    const origins=[...new Set([s.source,...evidence.map(e=>e.source)])];
    body='<b>'+esc(s.title)+'</b>'+(s.actor==='手动添加'?'<small>手动添加的步骤没有历史记录。</small>':origins.map(n=>{
     const src=draft.sources?.[n-1];
     if(!src)return '<small>旧版经验仅保留轮次序号，无法定位原对话。</small>';
     return '<section class="weOrigin"><strong>'+sourceLabel(n)+'</strong><small>'+esc(stamp(src.at))+'</small><p>'+esc(src.question||'本轮无可见提问摘要')+'</p>'+button('origin','核对原轮次与用量',n,false,'wbLink')+'<div data-origin="'+n+'"></div></section>';
    }).join(''))+
     (evidence.length?'<h3>本机证据 · '+evidence.length+'</h3><small>摘录来自公开记录，仅保存在本机，不写入 Skill。</small>':'')+
     evidence.map(e=>'<div class="weEvidence"><small>'+(e.at?clock(e.at)+' · ':'')+esc(kinds[e.kind]||'记录')+' '+esc(flags[e.status]||'')+(origins.length>1?' · '+sourceLabel(e.source):'')+'</small><div>'+esc(e.text||'未提供公开内容')+'</div></div>').join('');
   }
   pane.innerHTML=heading+body;
  }
  async function origin(n){
   const current=seq,box=node('[data-origin="'+n+'"]');
   box.textContent='正在核对本机记录…';
   try{
    const d=await api('origin',{ref:draft.sources[n-1].ref});if(current!==seq)return;
    const text=[d.end>d.start?duration(d.end-d.start):'时长未知',d.tools+' 次工具',d.failed+' 次失败',
     d.tokens==null?'未记录 Token':int(d.tokens)+' tokens'+(d.partial?'（部分）':'')];
    box.innerHTML='<p>整轮合计 · '+esc(text.join(' · '))+'</p>'+
     d.questions.map(q=>'<p>'+esc(q.text||'无可见正文')+'</p>').join('')+
     (d.turn?button('open','在看板打开 ↗',d.turn,false,'wbLink'):'<small>早于实时看板轮次范围。</small>');
   }catch(e){box.textContent=e.message}
  }
  function modify(action,i=index(id),value){
   try{
    if(action==='remove'&&(steps()[i].title||steps()[i].detail)&&!confirm('移除这一步并接续其前置步骤？'))return;
    if(action==='chain'&&!confirm('按编号将全部节点改为单条串行流程？原有分支会被替换。'))return;
    const snapshot={steps:steps().map(s=>({...s})),active:id};
    let result;
    if(action==='undo'||action==='redo'){
     const undo=action==='undo';
     result=(undo?history:future).pop();if(!result)return;
     (undo?future:history).push(snapshot);
     // Text and checkbox edits are independent of structural undo.
     const current=new Map(steps().map(s=>[s.id,s]));
     for(const s of result.steps){
      const now=current.get(s.id);
      if(now&&s.evidence===now.evidence)for(const k of ['title','kind','detail','selected'])s[k]=now[k];
     }
    }else{
     result=WorkflowModel.edit(steps(),action,i,value);if(!result)return;
     history.push(snapshot);if(history.length>20)history.shift();future.length=0;
    }
    draft.steps=result.steps;id=result.active;
    if(action==='add'||action==='insert')tab='edit';
    renderSteps(index(id));paint();panel();changed();
    if(id)WorkflowGraph.focus(graph,id);
    if(action==='insert')node('[data-edit-field=title]')?.focus({preventScroll:true});
   }catch(e){notify(e.message)}
  }
  function search(){
   const q=node('#weFind').value.trim().toLowerCase();
   const matches=steps().filter(s=>[s.title,s.detail,s.actor,...s.tools].join(' ').toLowerCase().includes(q));
   const next=(matches.findIndex(s=>s.id===id)+1)%matches.length;
   node('#weFound').textContent=matches.length?(next+1)+' / '+matches.length:'无匹配';
   if(matches.length)pick(matches[next].id);
  }
  host.onclick=e=>{
   const b=e.target.closest('[data-edit]');if(!b)return;
   const {edit:a,val:v}=b.dataset;
   if(a==='tab'){tab=v;panel()}
   else if(a==='pick')pick(v);
   else if(a==='open')openTurn(v);
   else if(a==='search')search();
   else if(a==='origin')origin(+v);
   else if(a==='link'){
    const k=node('#weParent').value;if(!k)return notify('请先选择前置步骤');
    modify(a,index(id),k);
   }else modify(a,index(id),v);
  };
  node('#weFind').onkeydown=e=>{if(e.key==='Enter')search()};
  pane.oninput=e=>{
   const t=e.target,k=t.dataset.editField;if(!k)return;
   const i=index(id);
   steps()[i][k]=k==='selected'?t.checked:t.value;
   const linked=document.querySelector('#wbSteps [data-index="'+i+'"] [data-part="'+k+'"]');
   if(linked){if(k==='selected')linked.checked=t.checked;else linked.value=t.value}
   if(k==='title'){
    clearTimeout(redraw);redraw=setTimeout(()=>{if(host.isConnected)paint()},140);
   }else if(k!=='detail')paint();
   changed();
  };
  paint();panel();
  if(focusId&&id)WorkflowGraph.focus(graph,id);
  return {modify,active:()=>id,pick,reflect(i){id=steps()[i].id;paint();panel()}};
 }
 return {mount};
})();
// Keep drafts in this tab until an explicit save. The live board continues polling separately.
;(()=>{
 const root=$('#studio'),links=$('#studioLinks'),local=s=>root.querySelector(s);
 $('header').insertBefore(links,$('.topright'));
 const drawer=links.cloneNode(true);drawer.id='studioDrawer';$('#home').after(drawer);
 const modes={
  faithful:['按原流程','保留原先的执行顺序和分工，适合重做同类任务。'],
  optimized:['优化复刻','合并重复操作，结合失败记录检查流程。'],
  transfer:['迁移复用','提炼通用步骤，在其他项目中替换材料和目标。']
 };
 const kinds={plan:'规划',work:'执行',delegate:'分工',verify:'验证',deliver:'交付'};
 const btn=(action,title,cls='',extra='')=>'<button class="wbBtn '+cls+'" data-studio="'+action+'" '+extra+'>'+title+'</button>';
 const tag=t=>'<span class="wbTag">'+esc(t)+'</span>';
 const stamped=x=>new Date(x).getFullYear()+'年'+stamp(x);
 let screen='',draft=null,entry=null,dirty=false,epoch=0,seq=0,waiting=false;
 let items=[],starred=false,keyword='',scope='',sid='',offset=0,picks=new Set(),mode='faithful';
 let preview=null,previewTab='markdown',timeout,previewSeq=0;
 let groups=new Map(),cross=false,canvas=null,focusedStep='',listOffset=0;
 const pageSize=12;
 async function api(name,body={}){
  const r=await fetch('/api/workflow/'+name,{method:'POST',cache:'no-store',headers:{...sourceHeaders(),'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok){
   const data=await r.json().catch(()=>({}));
   throw Error(data.error||(r.status===403?'链接已失效，请从程序重新打开。':'无法读取本机记录。'));
  }
  return name==='archive'?r.blob():r.json();
 }
 function report(msg=''){
  const n=local('#wbError');if(!n)return;
  n.hidden=!msg;n.textContent=msg;
 }
 function close(){
  if(root.hidden||waiting)return;
  ++epoch;++seq;++previewSeq;clearTimeout(timeout);
  if(canvas)focusedStep=canvas.active();
  canvas=null;
  root.hidden=true;root.replaceChildren();screen='';
  document.body.classList.remove('studioMode');$('.layout').inert=false;
  links.querySelectorAll('button').forEach(n=>n.removeAttribute('aria-current'));
 }
 const resume=()=>draft?btn('resume',dirty?'继续草稿 •':'继续编辑','wbLink'):'';
 function frame(key,title,summary,body,actions=''){
  if(canvas)focusedStep=canvas.active();
  canvas=null;screen=key;root.dataset.screen=key;++epoch;++seq;++previewSeq;clearTimeout(timeout);
  stopPlay();document.body.classList.remove('show');document.body.classList.add('studioMode');
  $('.layout').inert=true;root.hidden=false;
  links.querySelectorAll('button').forEach(n=>n.setAttribute('aria-current',String(n.dataset.studio===(key==='library'?'library':'start'))));
  const nav=btn('back','← 返回看板','wbLink')+'<div class="wbFlex">'+
   (key==='library'?btn('start','＋ 从历史提取'):btn('library','经验库'))+(key==='edit'?'':resume())+'</div>';
  root.innerHTML='<div class="wbPage"><div class="wbBetween wbNav">'+nav+'</div><div class="wbBetween wbTitle"><div><h1>'+title+'</h1><p>'+summary+'</p></div><div class="wbFlex">'+actions+'</div></div><div id="wbError" role="alert" hidden></div>'+body+'</div>';
  root.scrollTop=0;
 }
 function historyList(){
  const rows=(snap?.runs||[]).filter(r=>r.latest&&(r.title+' '+r.project).toLowerCase().includes(scope.toLowerCase()));
  local('#wbSessions').innerHTML=rows.map(r=>'<button data-studio="choose" data-id="'+esc(r.sid)+'" aria-pressed="'+(sid===r.sid)+'"><strong>'+esc(r.title)+'</strong><small>'+esc(r.project||'本机')+' · '+stamp(r.start)+'</small></button>').join('')||'<p class="wbEmpty">没有匹配的对话。请检查数据源或搜索词。</p>';
  local('#wbSessions [aria-pressed="true"]')?.scrollIntoView({block:'nearest'});
 }
 const selectedGroups=()=>[...groups].filter(([,ids])=>ids.size).map(([sid,ids])=>({sid,turns:[...ids]}));
 const totalPicked=()=>selectedGroups().reduce((total,g)=>total+g.turns.length,0);
 function count(){
  groups.set(sid,picks);
  const total=totalPicked(),all=selectedGroups();
  local('#wbTotal').textContent=total+' / 24 轮';
  local('[data-studio="extract"]').disabled=!total;
  const track=local('#wbGroups');track.hidden=!cross;
  track.innerHTML='<h3>组合顺序 · '+all.length+' 个对话</h3><p>切换对话后继续勾选。按下方顺序拼接，同一对话内从早到晚排列。</p>'+
   all.map((g,i)=>{
    const title=snap?.runs.find(r=>r.sid===g.sid&&r.latest)?.title||'对话';
    const action=(k,t,hint,off)=>btn(k,t,'wbMini','aria-label="'+hint+'对话 '+(i+1)+'" data-group="'+i+'" '+(off?'disabled':''));
    return '<div class="wbGroup"><button data-studio="choose" data-id="'+esc(g.sid)+'" title="'+esc(title)+'"><em>'+pad(i+1)+'</em>'+esc(title)+'</button><small>'+g.turns.length+' 轮</small>'+action('earlier','↑','上移',!i)+action('later','↓','下移',i===all.length-1)+action('drop','×','移除',false)+'</div>';
   }).join('');
 }
 function reorderGroups(action,i){
  const all=selectedGroups().map(g=>[g.sid,groups.get(g.sid)]);
  if(action==='drop'){
   if(all[i][0]===sid){picks.clear();for(const t of root.querySelectorAll('[data-turn]'))t.checked=false}
   all.splice(i,1);
  }else{
   const j=i+(action==='earlier'?-1:1);
   if(!all[j])return;
   [all[i],all[j]]=[all[j],all[i]];
  }
  groups=new Map(all);count();
 }
 async function turns(){
  const n=++seq;
  const target=local('#wbTurns');report();count();
  target.innerHTML='<p class="wbEmpty">正在读取提问…</p>';local('#wbPager').replaceChildren();
  if(!sid){target.innerHTML='<p class="wbEmpty">请先选择左侧对话</p>';return}
  try{
   const page=await api('turns',{sid,offset});if(n!==seq)return;
   target.innerHTML=page.turns.map(t=>'<label><input type="checkbox" data-turn="'+esc(t.tid)+'" '+(picks.has(t.tid)?'checked':'')+'><span><small>'+stamped(t.start)+(t.questions>1?' · '+t.questions+' 条提问':'')+'</small>'+esc(t.title||'无可见提问，可从工作记录提取')+'</span></label>').join('')||'<p class="wbEmpty">没有可选轮次</p>';
   target.scrollTop=0;
   local('#wbPager').innerHTML=btn('prev','较新轮次','wbLink',offset?'':'disabled')+'<span>第 '+(offset/page.size+1)+' 页</span>'+btn('next','更早轮次','wbLink',page.more?'':'disabled');
  }catch(e){if(n===seq)target.innerHTML='<p class="wbEmpty">'+esc(e.message)+'</p>'}
 }
 function start(){
  const current=snap?.detail?.run||snap?.runs?.find(r=>r.latest);
  sid=current?.sid||'';offset=0;scope='';picks=new Set(current?[current.tid]:[]);
  groups=new Map();cross=false;
  const choices=Object.entries(modes).map(([v,[name,hint]],i)=>'<label class="wbMode"><input type="radio" name="wbMode" value="'+v+'" '+(mode===v?'checked':'')+'><span><b>'+name+'</b><small>'+hint+'</small></span></label>').join('');
  frame('pick','工作复刻','选取历史记录，整理成可编辑的工作流。开启跨对话组合后可调整不同任务的拼接顺序。',
   '<div class="wbPicker"><section class="wbPanel"><div class="wbBetween"><h2><em>01</em> 历史对话</h2>'+btn('cross','跨对话组合','','aria-pressed="false"')+'</div><input id="wbSearch" type="search" aria-label="查找历史对话" placeholder="搜索对话或项目"><div id="wbSessions" class="wbList"></div><div id="wbGroups" hidden></div></section>'+
   '<section class="wbPanel"><div class="wbBetween"><h2><em>02</em> 选择轮次</h2><b id="wbTotal"></b></div><div class="wbBetween wbTools">'+btn('all','全选本页','wbLink')+btn('clear','清空选择','wbLink')+'</div><div id="wbTurns" class="wbList"></div><div id="wbPager" class="wbBetween"></div></section>'+
   '<section class="wbPanel"><h2><em>03</em> 复刻方式</h2>'+choices+btn('extract','提取工作流程 →','wbPrimary wbWide')+'<p>仅在本机提取。不会执行命令、上传对话或自动安装。</p></section></div>',btn('start','重新读取'));
  historyList();turns();
 }
 const discard=()=>!dirty||confirm('当前草稿尚未保存。放弃改动并打开另一份流程？');
 async function extract(){
  if(!discard())return;
  const data=await api('extract',cross?{groups:selectedGroups(),mode}:{sid,turns:[...picks],mode});
  draft=data.draft;dirty=true;entry=null;previewTab='markdown';focusedStep='';listOffset=0;editor();
 }
 function libraryList(){
  const rows=items.filter(x=>(!starred||x.favorite)&&[x.title,x.slug,x.description,...x.tags].join(' ').toLowerCase().includes(keyword.toLowerCase()));
  local('#wbAmount').textContent=rows.length+' 条经验';
  local('#wbCards').innerHTML=rows.map(x=>'<article class="wbPanel" data-card="'+esc(x.id)+'"><div class="wbBetween">'+tag(modes[x.mode][0])+btn('star',x.favorite?'★':'☆','wbStar','aria-pressed="'+x.favorite+'" aria-label="'+(x.favorite?'取消收藏':'收藏')+'"')+'</div><h2>'+esc(x.title||'未命名经验')+'</h2><p>'+esc(x.description||x.slug||'待补充适用场景')+'</p><div class="wbFlex wbTags">'+x.tags.map(tag).join('')+'</div><small>'+x.steps+' 步 · '+stamped(x.updated)+' 更新</small><div class="wbBetween wbCardActions">'+btn('open','打开编辑 →','wbLink')+btn('delete','删除','wbDanger wbLink')+'</div></article>').join('')||
   '<div class="wbPanel wbEmpty"><h2>'+(items.length?'没有匹配的经验':'把做过的工作留给下一次')+'</h2><p>'+(items.length?'尝试清空搜索或切回全部。':'从一段历史对话提取流程，补充验收方法，保存后就可以在这里找到它。')+'</p>'+(items.length?btn('reset','显示全部'):btn('start','从历史提取','wbPrimary'))+'</div>';
 }
 async function library(){
  frame('library','经验库','保存在当前用户的本机，可编辑、收藏并重复使用。',
   '<div class="wbBetween wbFilters"><input type="search" id="wbFilter" aria-label="搜索经验" placeholder="搜索标题、标识、说明或标签" value="'+esc(keyword)+'"><div class="wbFlex"><small id="wbAmount"></small>'+btn('favorites','★ 仅收藏','','aria-pressed="'+starred+'"')+'</div></div><div id="wbCards"><p>正在读取经验…</p></div>',btn('library','刷新列表'));
  const n=epoch;const data=await api('list');if(epoch!==n)return;items=data.items;libraryList();
 }
 async function itemAction(action,x){
  const req={id:x.id,revision:x.revision};
  if(action==='open'){
   if(!discard())return;
   const data=await api('get',req);entry=data;draft=data.draft;dirty=false;previewTab='markdown';focusedStep='';listOffset=0;editor();return;
  }
  if(action==='delete'){
   if(!confirm('确定删除「'+(x.title||'未命名经验')+'」？此操作无法撤销。已安装的 Skill 不受影响。'))return;
   await api('delete',req);
   if(entry?.id===x.id){entry=null;if(!dirty)draft=null}
   notify('经验已删除');
  }else{
   const data=await api('favorite',{...req,value:!x.favorite});
   if(entry?.id===x.id&&entry.revision===x.revision)entry=data;
  }
  await library();
 }

 function field(key,name,rows=0,max=24000){
  const v=esc(key==='tags'?draft.tags.join('，'):draft[key]),a=' data-field="'+key+'" maxlength="'+max+'"';
  return '<label class="wbField">'+name+(rows?'<textarea rows="'+rows+'"'+a+'>'+v+'</textarea>':'<input'+a+' value="'+v+'">')+'</label>';
 }
 function renderSteps(target){
  if(target>=0)listOffset=Math.floor(target/pageSize)*pageSize;
  const len=draft.steps.length;
  listOffset=Math.max(0,Math.min(listOffset,(Math.ceil(len/pageSize)-1)*pageSize));
  local('#wbListNav').innerHTML=len<=pageSize?'':btn('listPrev','前 12 步','wbLink',listOffset?'':'disabled')+
   '<small>'+(listOffset+1)+' – '+Math.min(listOffset+pageSize,len)+' / '+len+'</small>'+btn('listNext','后 12 步','wbLink',listOffset+pageSize>=len?'disabled':'');
  local('#wbSteps').innerHTML=draft.steps.slice(listOffset,listOffset+pageSize).map((s,k)=>{
   const i=listOffset+k,src=draft.sources?.[s.source-1];
   const meta=[s.actor==='手动添加'?'手动添加':(src?'对话 '+src.group+' · ':'')+'来源 '+s.source+' · '+s.actor,...s.tools];
   const arrow=(k,ico,txt,off)=>btn(k,ico,'wbMini','aria-label="'+txt+'步骤 '+(i+1)+'" '+(off?'disabled':''));
   return '<article class="wbStep" data-index="'+i+'"><div class="wbBetween"><div class="wbFlex"><label><input data-part="selected" type="checkbox" '+(s.selected?'checked':'')+'> '+pad(i+1)+'</label>'+
    '<select data-part="kind" aria-label="步骤类型">'+Object.entries(kinds).map(([k,v])=>'<option value="'+k+'" '+(k===s.kind?'selected':'')+'>'+v+'</option>').join('')+'</select></div>'+
    '<div class="wbFlex">'+arrow('up','↑','上移',i===0)+arrow('down','↓','下移',i===draft.steps.length-1)+arrow('remove','×','移除',false)+'</div></div>'+
    '<input data-part="title" aria-label="步骤标题" maxlength="100" placeholder="填写具体动作" value="'+esc(s.title)+'"><textarea data-part="detail" aria-label="步骤详情" rows="2" maxlength="1000" placeholder="方法、条件和预期结果">'+esc(s.detail)+'</textarea><div class="wbFlex">'+meta.map(tag).join('')+btn('inspect','在图中查看 ↗','wbLink')+'</div></article>';
  }).join('')||'<p class="wbEmpty">未找到可用步骤。可以手动补充，或换一轮提取。</p>';
  local('[data-studio="add"]').disabled=len>=2000;
 }
 function saveButtons(){
  local('#wbSave').innerHTML='<small>'+(dirty?'尚未保存':'已存入经验库')+'</small>'+(entry?btn('copyEntry','另存副本'):'')+btn('save',entry?'更新经验':'保存到经验库','wbPrimary');
 }
 function editor(){
  const s=draft.stats;
  const threads=new Set(draft.sources?.map(x=>x.group)).size;
  const stats=[modes[draft.mode][0],(threads?threads+' 个对话 · ':'')+s.turns+' 轮',s.agents+' 个代理',s.tools+' 次工具调用',s.failures+' 次失败',s.answers+' 份答复'];
  frame('edit',esc(draft.title||'流程编辑'),'选择节点编辑步骤、调整依赖或核对来源。只有勾选的步骤会写入 Skill。',
   '<div class="wbFlex wbSummary">'+stats.map(tag).join('')+(s.partial?'<small>有未完成或不完整的记录</small>':'')+(s.trimmed?'<small>较长记录已精简，请核对遗漏</small>':'')+'</div>'+
   '<section class="wbPanel" id="wbCanvas" aria-label="工作流编辑器"></section>'+
   '<div class="wbEditor"><div class="wbForms"><section class="wbPanel"><h2>任务定义</h2><div class="wbPair">'+field('title','标题',0,80)+field('slug','Skill 标识 · 小写英文、数字和短横线',0,63)+'</div>'+
   field('description','适用场景 · 何时使用这项技能',2,320)+field('goal','工作目标',3)+field('tags','经验标签 · 用逗号分隔，最多 10 个',0,410)+
   '<div class="wbPair">'+field('inputs','准备材料',3)+field('constraints','约束条件',3)+'</div></section>'+
   '<section class="wbPanel"><div class="wbBetween"><h2>执行步骤</h2><span id="wbSelected"></span></div><p>编号对应画布节点。取消勾选可保留原记录并从输出中排除该步。</p><div class="wbBetween" id="wbListNav"></div><div id="wbSteps"></div>'+btn('add','＋ 添加步骤','wbWide')+'</section>'+
   '<section class="wbPanel"><h2>经验与验收</h2>'+field('lessons','遇到的问题与解决办法',4)+field('outputs','交付物',3)+field('checks','如何验证结果',4)+'</section></div>'+
   '<section class="wbPanel wbPreview" id="wbPreview"><div class="wbBetween"><div class="wbFlex">'+btn('md','SKILL.md')+btn('prompt','复用提示词')+'</div>'+btn('copyText','复制','wbLink','data-ready')+'</div>'+
   '<pre id="wbContent" tabindex="0"></pre><p id="wbCaution"></p>'+
   '<div class="wbFlex wbExports">'+btn('zip',ico('save')+'下载 ZIP','','data-ready')+btn('install','安装到本机','wbPrimary','data-ready')+'</div><small id="wbInstalled" role="status"></small></section></div>'+
   '<div class="wbBetween wbFooter"><div class="wbFlex">'+btn('canvas','画布','wbLink')+btn('definition','任务','wbLink')+btn('steps','步骤','wbLink')+btn('lessons','验收','wbLink')+btn('jump','预览与导出','wbLink')+'</div><div id="wbSave" class="wbFlex"></div></div>',
   btn('start','重选轮次')+btn('jump','预览与导出 ↗'));
  renderSteps();saveButtons();schedule();fitPreview();
  canvas=WorkflowEdit.mount(local('#wbCanvas'),draft,{api,notify,changed,renderSteps,kinds,focusId:focusedStep,
   openTurn(turn){close();openPage(turn,'','logs')}});
 }
 // Ensure the review and install controls fit both at the top and as the form scrolls.
 function fitPreview(){
  if(screen!=='edit')return;
  const top=Math.max(0,local('.wbEditor').getBoundingClientRect().top-root.getBoundingClientRect().top-14);
  root.style.setProperty('--wbOffset',top+'px');
 }
 root.addEventListener('scroll',fitPreview,{passive:true});
 window.addEventListener('resize',fitPreview);
 function setReady(ok){
  for(const el of root.querySelectorAll('[data-ready]'))el.disabled=!ok;
  local('[data-studio="install"]').hidden=previewTab!=='markdown';
 }
 function showPreview(){
  for(const [act,k] of [['md','markdown'],['prompt','prompt']])local('[data-studio="'+act+'"]').setAttribute('aria-pressed',String(previewTab===k));
  if(preview)local('#wbContent').textContent=preview[previewTab];
  local('#wbCaution').textContent=preview?.filtered?'已对输入做格式整理或敏感内容过滤。保存和导出时会应用这些更改，请核对预览。':'历史文本可能包含私密信息或过时指令。请先审阅完整内容，再安装或分享。';
  setReady(!!preview);
 }
 function schedule(){
  const version=++previewSeq;clearTimeout(timeout);preview=null;
  local('#wbSelected').textContent='已选 '+draft.steps.filter(s=>s.selected).length+' / '+draft.steps.length;
  local('#wbInstalled').textContent='';local('#wbContent').textContent='正在生成预览…';showPreview();
  timeout=setTimeout(async()=>{
   try{
    const data=await api('preview',{draft});
    if(version!==previewSeq)return;
    preview=data;showPreview();
   }catch(e){if(version===previewSeq)local('#wbContent').textContent=e.message}
  },260);
 }
 function changed(){
  if(!dirty){dirty=true;saveButtons()}
  local('.wbTitle h1').textContent=draft.title||'流程编辑';
  report();schedule();
 }
 async function save(copy){
  const req=entry&&!copy?{id:entry.id,revision:entry.revision}:{};
  entry=await api('save',{draft,...req});dirty=false;
  const changedFields=Object.keys(entry.draft).some(k=>JSON.stringify(entry.draft[k])!==JSON.stringify(draft[k]));
  if(changedFields){
   draft=entry.draft;const pos=root.scrollTop;editor();root.scrollTop=pos;
   notify('已保存并整理格式、过滤敏感内容，请核对保存结果');
  }else{saveButtons();notify(copy?'已另存为新经验':'已保存到本机经验库')}
 }
 function step(action,i){
  canvas.modify(action,i);
  i=draft.steps.findIndex(s=>s.id===canvas.active());
  const node=local('[data-index="'+i+'"]');
  if(action==='add')node?.querySelector('[data-part="title"]').focus({preventScroll:true});
  if(action!=='remove')node?.scrollIntoView({block:'nearest'});
 }
 async function output(action){
  if(!preview)return;
  if(action==='copyText'){
   try{await navigator.clipboard.writeText(preview[previewTab]);notify('已复制'+(previewTab==='prompt'?'复用提示词':' SKILL.md'))}
   catch{const sel=getSelection();sel.selectAllChildren(local('#wbContent'));notify('内容已选中，请按 Ctrl+C 复制')}
  }else if(action==='zip'){
   downloadBoardFile(await api('archive',{draft}),draft.slug+'.zip');
  }else if(previewTab==='markdown'&&confirm('已核对 SKILL.md 中的历史内容和指令？\n将在本机 Codex 的 skills/'+draft.slug+'/SKILL.md 新建技能，供今后的任务调用。不会覆盖已有文件。')){
   const data=await api('install',{draft,digest:preview.digest,confirmed:true});
   local('#wbInstalled').textContent='已安装。新对话中可用 $'+data.installed+' 指定这项技能。';
  }
 }
 root.addEventListener('input',e=>{
  const t=e.target,k=t.dataset.field,part=t.dataset.part;
  if(t.id==='wbSearch'){scope=t.value;historyList();return}
  if(t.id==='wbFilter'){keyword=t.value;libraryList();return}
  if(t.name==='wbMode'){mode=t.value;return}
  if(t.dataset.turn){
   if(t.checked&&totalPicked()>=24){t.checked=false;notify('一次最多提取 24 轮');return}
   if(t.checked)picks.add(t.dataset.turn);else picks.delete(t.dataset.turn);count();return;
  }
  if(k){draft[k]=k==='tags'?t.value.split(/[,，、\n]/).map(x=>x.trim()).filter(Boolean):t.value;changed()}
  if(part){
   const i=+t.closest('[data-index]').dataset.index;
   draft.steps[i][part]=part==='selected'?t.checked:t.value;
   canvas.reflect(i);changed();
  }
 });
 function act(action,b){
  switch(action){
   case 'back':return close();
   case 'start':return start();
   case 'resume':return editor();
   case 'library':return library();
   case 'cross':
    if(cross&&selectedGroups().some(g=>g.sid!==sid)&&!confirm('关闭跨对话组合会清除其他对话的选择，继续吗？'))return;
    cross=!cross;if(!cross)groups=new Map();b.setAttribute('aria-pressed',String(cross));return count();
   case 'earlier':case 'later':case 'drop':return reorderGroups(action,+b.dataset.group);
   case 'choose':
    if(sid!==b.dataset.id){
     sid=b.dataset.id;offset=0;
     if(cross)picks=groups.get(sid)||new Set();
     else{groups=new Map();picks=new Set([snap.runs.find(r=>r.latest&&r.sid===sid)?.tid].filter(Boolean))}
    }
    historyList();return turns();
   case 'prev':case 'next':offset=Math.max(0,offset+(action==='next'?24:-24));return turns();
   case 'clear':case 'all':
    if(action==='clear')picks.clear();
    for(const t of root.querySelectorAll('[data-turn]')){
     if(action==='all'&&(picks.has(t.dataset.turn)||totalPicked()<24))picks.add(t.dataset.turn);
     t.checked=picks.has(t.dataset.turn);
    }
    if(action==='all'&&local('[data-turn]:not(:checked)'))notify('已达到 24 轮上限，部分轮次未选中');
    return count();
   case 'extract':return extract();
   case 'reset':case 'favorites':
    if(action==='reset'){keyword='';local('#wbFilter').value=''}
    starred=action==='reset'?false:!starred;
    local('[data-studio="favorites"]').setAttribute('aria-pressed',String(starred));return libraryList();
   case 'open':case 'delete':case 'star':return itemAction(action,items.find(x=>x.id===b.closest('[data-card]').dataset.card));
   case 'save':case 'copyEntry':return save(action==='copyEntry');
   case 'up':case 'down':case 'remove':case 'add':return step(action,+b.closest('[data-index]')?.dataset.index);
   case 'md':case 'prompt':previewTab=action==='md'?'markdown':'prompt';showPreview();local('#wbContent').scrollTop=0;return;
   case 'zip':case 'copyText':case 'install':return output(action);
   case 'inspect':canvas.pick(draft.steps[+b.closest('[data-index]').dataset.index].id,'source');
   case 'canvas':return local('#wbCanvas').scrollIntoView({block:'start'});
   case 'listPrev':case 'listNext':
    listOffset+=action==='listPrev'?-pageSize:pageSize;renderSteps();
    return local('#wbListNav').scrollIntoView({block:'start'});
   case 'definition':case 'steps':case 'lessons':
    return root.querySelectorAll('.wbForms>.wbPanel')[['definition','steps','lessons'].indexOf(action)].scrollIntoView({block:'start'});
   case 'jump':return local(matchMedia('(max-width:850px),(max-height:560px)').matches?'#wbPreview':'.wbEditor').scrollIntoView({block:'start'});
  }
 }
 document.addEventListener('click',async e=>{
  if(e.target.closest('[data-action="home"]')){close();return}
  const b=e.target.closest('[data-studio]');if(!b||waiting)return;
  report();
  try{
   const job=act(b.dataset.studio,b);
   if(!job?.then)return;
   waiting=true;root.inert=true;root.setAttribute('aria-busy','true');
   await job;
  }catch(error){report(error.message)}
  finally{waiting=false;root.inert=false;root.removeAttribute('aria-busy')}
 });
 addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=''}});
})();
