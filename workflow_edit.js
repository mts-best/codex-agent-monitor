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
