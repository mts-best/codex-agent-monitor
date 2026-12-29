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
