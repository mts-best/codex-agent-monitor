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
