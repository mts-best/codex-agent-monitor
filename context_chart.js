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
