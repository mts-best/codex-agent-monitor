'use strict';
// node test_workflow_graph.js. Only synthetic steps, no browser or saved drafts needed.
const assert=require('node:assert/strict');
const {layout,wire}=require('./workflow_graph.js');
const step=(i,...parents)=>({id:'n'+i,depends:parents.map(p=>'n'+p)});

function check(steps,width){
 const g=layout(steps,width);
 assert.equal(g.nodes.length,steps.length);
 const right=new Map();
 for(const n of g.nodes){
  assert.equal(n.step,steps[n.i]);
  assert.ok(n.x>=g.pad&&n.x+n.w<=g.width-g.pad);
  assert.ok(n.y>0&&n.y+n.h<g.height);
  assert.ok(n.x>(right.get(n.row)||0),'cards share horizontal space');
  right.set(n.row,n.x+n.w);
  for(const p of n.parents){
   assert.ok(p.y+p.h<n.y,'edge should point downwards');
   const path=wire(g,p,n);
   assert.ok(!/NaN|undefined/.test(path));
   if(n.row-p.row>1){
    // The central vertical segment of each detour stays in a side gutter.
    const match=path.match(/H(-?\d+)q(-?\d+) 0 -?\d+ 7V/);
    assert.ok(match);
    const lane=Number(match[1])+Number(match[2]);
    assert.ok(lane>0&&lane<g.width&&(lane<g.pad||lane>g.width-g.pad));
   }
  }
 }
 return g;
}

const fork=[step(4,1,2,3),step(2,1),step(3,1),step(1)];
fork[2].selected=false;
const initial=JSON.stringify(fork);
const wide=check(fork,810);
assert.deepEqual(wide.nodes.map(n=>n.row),[2,1,1,0]);
assert.equal(wide.nodes[3].children.length,3);
assert.deepEqual(check(fork,272).nodes.map(n=>n.row),[3,1,2,0]);
assert.equal(JSON.stringify(fork),initial);

const branches=Array.from({length:52},(_,i)=>step(i+2,1));
const fan=[step(1),...branches,step(54,1,...branches.map((_,i)=>i+2))];
for(const w of [180,275,299,375,426,527,528,767,768,801,810,1180]){
 const g=check(fan,w);
 assert.equal(g.nodes.at(-1).parents.length,53);
 assert.equal(g.dense,false);
}
const dense=Array.from({length:75},(_,i)=>step(i+1,...Array.from({length:i},(_,j)=>j+1)));
assert.equal(check(dense,810).dense,true);
const chain=Array.from({length:2000},(_,i)=>i?step(i+1,i):step(1)).reverse();
assert.equal(check(chain,340).nodes[0].row,1999);
console.log('Workflow graph layout checks passed.');
