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
