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
