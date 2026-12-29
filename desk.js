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
  const res=await fetch('/api/live?auto=0&turn='+encodeURIComponent(tid),{headers:{'X-Board-Key':key},cache:'no-store'});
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
