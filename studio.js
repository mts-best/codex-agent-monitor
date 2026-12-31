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
