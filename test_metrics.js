'use strict';
// Run with node test_metrics.js. Only synthetic examples, no Codex files.
const assert = require('node:assert/strict');
const {compute} = require('./metrics.js');
assert.equal(globalThis.Metrics.compute, compute);

const ranges = (id, ...pairs) => ({id, spans:pairs.map(([start,end])=>({start,end,state:'done'}))});
const call = (src,text,at,end,status) => ({src,text,at,end,status,kind:'tool'});
const d = {
  run:{sid:'main', start:0, end:100},
  agents:[ranges('a',[0,10],[5,15],[25,35]),ranges('main',[0,100]),
          ranges('b',[10,30]),ranges('c',[11,12],[35,40])],
  events:[
    call('a','search',1,2,'done'),call('a','search',3,8,'failed'),
    call('b','search',10,30,'failed'),call('c','open',11,0,'unknown'),
    call('main','exec',56,60,'stopped'),call('main','scan',70,70,'done'),
    {kind:'result',src:'a',at:13}, {kind:'msg',src:'a',dst:'b',at:10},
    {kind:'msg',src:'a',dst:'a',at:12},{kind:'task',src:'main',dst:'c',at:10}
  ],
  usage:{input_tokens:1000,cached_input_tokens:500}
};
const saved = JSON.stringify(d);
const totals = compute(d,110);
assert.equal(totals.wall,100);
assert.equal(totals.parallelMs,10);
assert.equal(totals.peak,3);
assert.equal(totals.toolCount,6);
assert.equal(totals.known,4);
assert.equal(totals.success,2);
assert.equal(totals.failed,2);
assert.equal(totals.slowest,d.events[2]);
assert.deepEqual(totals.tools[0],{name:'search',ms:26,timed:3,count:3,failed:2});
assert.deepEqual(totals.agents[0],{id:'a',toolCount:2,failed:1,results:1,msgs:2,activeMs:25});
assert.equal(totals.agents[2].msgs,1);
assert.equal(totals.findings.length,5);
assert.equal(totals.findings[0].event,d.events[2]);
assert.match(totals.findings.at(-1).detail,/50.0%/);
assert.equal(JSON.stringify(d),saved);

const cursor = compute(d,12);
assert.equal(cursor.end,12);
assert.equal(cursor.failed,1);
assert.equal(cursor.slowest,d.events[1]);
assert.equal(cursor.parallelMs,2);
assert.equal(cursor.agents[0].results,0);
assert(!cursor.findings.some(f=>f.title.includes('缓存')));
const live = compute({run:{sid:'main',start:10,end:0},agents:[
  {id:'main',spans:[{start:10,end:0,state:'live'}]},
  {id:'a',spans:[{start:20,end:0,last:30,state:'unknown'}]},
  {id:'b',spans:[{start:30,end:0,state:'live'}]}
]},45);
assert.equal(live.wall,35);
assert.equal(live.parallelMs,0);
assert.equal(live.peak,1);
assert.deepEqual(live.agents.map(a=>a.activeMs),[35,10,15]);

const empty = compute({},200);
assert.equal(empty.slowest,null);
assert.equal(empty.peak,0);
assert.equal(empty.wall,0);
assert.equal(empty.findings.length,3);
assert.doesNotMatch(JSON.stringify(empty),/NaN|undefined|Infinity/);

// Sweep-line cross-check against a discrete reference with deterministic data.
let seed = 17;
const rand = () => (seed = seed * 16807 % 2147483647) % 61;
for (let trial=0; trial<150; trial++) {
  const agents = [ranges('main',[0,60])];
  for (let i=0; i<trial%7; i++) {
    agents.push(ranges('agent'+i, ...Array.from({length:4},()=>[rand(),rand()].sort((a,b)=>a-b))));
  }
  const reference = Array.from({length:60},(_,t)=>agents.slice(1).filter(
    a=>a.spans.some(s=>s.start<=t && s.end>t)).length);
  const m = compute({run:{sid:'main',start:0,end:60},agents},60);
  assert.equal(m.peak,Math.max(...reference));
  assert.equal(m.parallelMs,reference.filter(n=>n>=2).length);
}
console.log('Metrics passed: totals, replay cutoff, status, empty, 150 overlap cases.');
