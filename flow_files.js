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
