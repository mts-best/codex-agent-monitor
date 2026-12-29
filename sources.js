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
