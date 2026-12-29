// Draw the selected turn on a detached canvas. Never capture the browser,
// sidebar, highlighted event, current zoom or scroll position.
async function exportFlowPng(m) {
 const {people,questions,stats,peers,lanes,d,root}=m,run=d.run;
 const agents=people.slice(1),delegated=agents.length>0;
 const rows=delegated?agents:m.toolStacks.slice(0,5);
 const answer=d.events[stats.finals.at(-1)],status=phase(people[0]);
 const replies=sum(stats.links,l=>l.dst===root&&l.kind==='result'?l.count:0);
 const tools=sum(stats.agents,a=>sum(a.tools,t=>t.count));
 const width=1640,margin=38,top=155;
 const chartH=Math.max(330,questions.length*106,rows.length*122),cy=top+chartH/2;
 const columns=Math.min(3,peers.length),groups=[];
 for(let i=0;i<peers.length;i+=columns){
  const items=peers.slice(i,i+columns);
  groups.push({items,height:Math.max(88,...items.map(p=>p.edges.length*28+26))});
 }
 const footer=top+chartH+22+(peers.length?60+sum(groups,g=>g.height+12):0);
 const height=footer+63;
 // Cap both dimensions and memory even for unusually large collaborations.
 const scale=Math.min(2,Math.sqrt(16_000_000/(width*height)),16000/height);
 if(scale<.6)throw new RangeError('本轮记录过多，无法生成清晰的单张 PNG，请改用 Markdown 或 CSV。');
 const canvas=document.createElement('canvas');
 canvas.width=Math.ceil(width*scale);canvas.height=Math.ceil(height*scale);
 const ctx=canvas.getContext('2d',{alpha:false});
 if(!ctx)throw new Error('当前浏览器无法创建图像画布。');
 ctx.scale(scale,scale);
 const white='#eaf2ff',muted='#9bb3cb',mint='#61ead7',green='#85f5bc',blue='#84bfff';
 const box=(x,y,w,h,r,fill,stroke)=>{
  ctx.beginPath();ctx.roundRect(x,y,w,h,r);
  if(fill){ctx.fillStyle=fill;ctx.fill()}
  if(stroke){ctx.lineWidth=1.25;ctx.strokeStyle=stroke;ctx.stroke()}
 };
 const icon=(name,x,y,size,color)=>{
  ctx.save();ctx.translate(x-size/2,y-size/2);ctx.scale(size/24,size/24);
  ctx.lineJoin=ctx.lineCap='round';ctx.lineWidth=1.7;ctx.strokeStyle=color;
  ctx.stroke(new Path2D(flowGlyphs[name]));ctx.restore();
 };
 // Wrap by measured width, with an ellipsis on the last preview line.
 function write(value,x,y,size,color,max,align='left',bold=false,lines=1){
  ctx.font=(bold?'600 ':'400 ')+size+'px "Segoe UI","Microsoft YaHei UI",sans-serif';
  ctx.textBaseline='middle';ctx.textAlign=align;ctx.fillStyle=color;
  const chars=Array.from(String(value??'').replace(/\s+/g,' ').trim());
  let from=0;
  for(let line=0;line<lines&&from<chars.length;line++){
   let end=from,str='';
   while(end<chars.length&&ctx.measureText(str+chars[end]).width<=max)str+=chars[end++];
   if(line===lines-1&&end<chars.length){
    while(end>from&&ctx.measureText(str+'…').width>max)str=chars.slice(from,--end).join('');
    str+='…';
   }
   ctx.fillText(str,x,y+line*Math.round(size*1.4),max);
   from=end;
  }
 }
 const center=(s,x,y,size,c,max,bold=false)=>write(s,x,y,size,c,max,'center',bold);
 const arrow=(x,y,c,dir=1)=>{
  ctx.fillStyle=c;ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x-9*dir,y-4.5);
  ctx.lineTo(x-7*dir,y);ctx.lineTo(x-9*dir,y+4.5);ctx.fill();
 };
 const path=(commands,c,dashed=false)=>{
  const p=new Path2D(commands);
  ctx.lineWidth=6;ctx.strokeStyle=c+'15';ctx.stroke(p);
  ctx.lineWidth=1.9;ctx.strokeStyle=c+'d2';
  if(dashed)ctx.setLineDash([6,5]);
  ctx.stroke(p);ctx.setLineDash([]);
 };
 const bg=ctx.createLinearGradient(0,0,width,height);
 bg.addColorStop(0,'#0c1e32');bg.addColorStop(1,'#081423');
 ctx.fillStyle=bg;ctx.fillRect(0,0,width+1,height+1);
 ctx.fillStyle='#37526b60';
 for(let y=162;y<top+chartH;y+=22)for(let x=margin;x<=width-margin;x+=22)ctx.fillRect(x,y,1.6,1.6);
 const divider=y=>box(margin,y,width-2*margin,1,0,'#284057');
 box(margin,27,61,61,15,'#10363f','#32696e');
 if(m.round)center(pad(m.round),margin+30,58,25,mint,52,true);
 else icon('flow',margin+30,58,32,mint);
 write(['提问流转',run.project,stamp(run.start),label[status]].filter(Boolean).join('    /    '),118,39,15,muted,900);
 write(textOnly(run.title||run.preview||questions[0]?.text)||'提问流转',118,73,25,white,950,'left',true);
 write('协作现场   /   CODEX',width-margin,40,15,mint,430,'right',true);
 write(questions.length+' 条提问     ·     '+agents.length+' 个子代理     ·     '+tools+' 次工具调用',
       width-margin,75,17,white,490,'right');
 divider(108);
 const dispatch=462,merge=1214,left=686,right=988;
 const stages=['你的提问',delegated?'分派':'处理',delegated?'子代理':rows.length?'工具 · 前五项':'主代理执行','汇合','交付'];
 [189,dispatch,(left+right)/2,merge,1476].forEach((x,i)=>center(pad(i+1)+'   '+stages[i],x,139,15,muted,220));
 const offset=(i,n,dy)=>(i-(n-1)/2)*dy;
 const rowY=i=>cy+offset(i,rows.length,122);
 const port=(i,n)=>cy+offset(i,n,Math.min(22,70/Math.max(1,n-1)));
 questions.forEach((q,i)=>{
  const y=cy+offset(i,questions.length,106),v=port(i,questions.length);
  path('M340 '+y+' H360 C383 '+y+' 375 '+v+' 407 '+v,blue);arrow(359,y,blue);
  box(margin,y-45,302,90,13,'#11243b','#426993');
  icon('ask',60,y-23,17,blue);
  write(qp(q,i)+(q.attachments?' · '+q.attachments+' 个附件':''),78,y-23,14,blue,153);
  write(clock(q.at),324,y-23,14,muted,83,'right');
  write(textOnly(q.text)||'仅附件',54,y+3,16,white,270,'left',false,2);
 });
 if(!questions.length)center('未记录提问正文',189,cy,17,muted,290);
 // Reserve a straight section per label before bending toward either hub.
 function branch(i,outgoing,edge,index,n){
  const color=agentColor(i),delta=offset(index,n,1),y=rowY(i)+delta*30;
  const v=port(i+delta*.32,rows.length);
  const cmd=outgoing?'M517 '+v+' C550 '+v+' 545 '+y+' 568 '+y+' H'+left:
   'M'+right+' '+y+' H1104 C1129 '+y+' 1129 '+v+' 1159 '+v;
  path(cmd,color,edge?.kind==='msg');arrow(outgoing?left-2:1104,y,color);
  if(!edge)return;
  const x=outgoing?622:1048;
  box(x-44,y-12,88,24,12,'#102237',color+'8c');
  center((edge.kind==='result'?'交付':kind[edge.kind])+' '+edge.count,x,y,14,color,78);
 }
 for(const lane of lanes.values())lane.edges.forEach((e,j)=>branch(lane.index,lane.outgoing,e,j,lane.edges.length));
 rows.forEach((item,i)=>{
  const color=agentColor(i),y=rowY(i),info=delegated?stats.agents[i+1]:null;
  if(!delegated){
   branch(i,true,null,0,1);
   if(item.indices.some(j=>['done','failed','stopped'].includes(d.events[j].status)))branch(i,false,null,0,1);
  }
  box(left,y-47,right-left,94,16,'#13253b',color+'a0');
  box(left+1,y-30,3,60,1.5,color);
  box(left+16,y-22,44,44,12,color+'22');
  if(delegated)center(pad(i+1),left+38,y,18,color,40,true);
  else icon('tools',left+38,y,22,color);
  const start=left+75,room=right-start-12;
  write(item.name,start,y-23,18,white,room,'left',true);
  write(delegated?item.note||item.alias||label[phase(item)]:item.count+' 次调用',start,y+1,15,color,room);
  write(delegated?sum(info.tools,t=>t.count)+' 次工具   ·   '+info.results.length+' 份答复':item.failed+' 次失败',
        start,y+25,14,muted,room);
 });
 if(!rows.length){
  if(answer){path('M517 '+cy+' H1159',mint);arrow(1159,cy,mint)}
  box(left,cy-26,right-left,52,14,'#11243b','#366271');
  center('本轮由主代理直接处理',(left+right)/2,cy,17,white,280);
 }
 function hub(x,c,glyph,caption){
  box(x-60,cy-60,120,120,60,'#0c2233',c+'75');
  box(x-48,cy-48,96,96,48,c+'1d',c);
  icon(glyph,x,cy,42,c);
  center('主代理',x,cy+87,20,white,156,true);
  center(caption,x,cy+115,16,c,168);
 }
 hub(dispatch,mint,'root',delegated?'分派与协调':'执行任务');
 hub(merge,green,'collect',delegated?'汇合 · '+replies+' 份成果':'整理答复');
 if(answer){path('M1274 '+cy+' H1350',green);arrow(1348,cy,green)}
 box(1350,cy-119,252,238,17,'#10313b','#378474');
 icon('end',1381,cy-87,23,green);
 write(answer?'最终答复':status==='live'?'等待答复':'未见答复',1403,cy-87,19,green,180,'left',true);
 write(answer?textOnly(answer.text):status==='live'?'主代理仍在工作。':'本轮未记录最终答复。',1369,cy-50,16,white,214,'left',false,6);
 write(answer?clock(answer.at):label[status],1369,cy+91,14,green,214);
 if(peers.length){
  let y=top+chartH+22;
  divider(y);icon('flow',50,y+31,22,mint);
  write('子代理通信',74,y+31,18,white,132,'left',true);
  write(peers.length+' 组   ·   '+sum(peers,p=>sum(p.edges,e=>e.count))+' 条',197,y+31,15,muted,410);
  const w=Math.min(620,(width-2*margin-14*(columns-1))/columns);
  y+=60;
  for(const group of groups){
   const h=group.height;
   group.items.forEach(({a,b,edges},j)=>{
    const x=width/2+offset(j,group.items.length,w+14),v=y+h/2;
    box(x-w/2,y,w,h,14,'#102237','#28415c');
    [a,b].forEach((id,k)=>{
     const u=x+(k?1:-1)*(w/4+42),c=agentColor(id);
     center(pad(id+1),u,v-13,14,c,110,true);
     center(agents[id].name,u,v+13,15,c,w/2-104,true);
    });
    edges.forEach((e,k)=>{
     const c=agentColor(e.reverse?b:a),at=v+offset(k,edges.length,28),dir=e.reverse?-1:1;
     path('M'+(x-82)+' '+at+' h38 M'+(x+44)+' '+at+' h38',c);
     arrow(x+82*dir,at,c,dir);center(kind[e.kind]+' '+e.count,x,at,14,c,82,true);
    });
   });
   y+=h+12;
  }
 }
 divider(footer);
 write('主代理的分派与汇合属于同一线程。虚线表示联络，箭头指向接收方。',margin,footer+31,14,muted,1050);
 write('本轮快照   /   提问与答复仅显示摘要',width-margin,footer+31,14,muted,453,'right');
 try{
  return await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('PNG 编码失败。')),'image/png'));
 }finally{canvas.width=canvas.height=0}
}
