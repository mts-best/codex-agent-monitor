'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Routes = require('./routing.js');

const run = {sid:'host', start:100};
const agents = [{id:'a', parent:'host'}, {id:'host'}, {id:'b', parent:'host'}];
const source = {run, agents, events:[
  {src:'host', dst:'a', kind:'task', at:110},
  {src:'a', dst:'b', kind:'msg', at:160},
  {src:'a', dst:'b', kind:'msg', at:125},
  {src:'b', dst:'a', kind:'msg', at:162},
  {src:'a', dst:'host', kind:'result', at:172},
  {src:'host', dst:'a', kind:'msg', at:181},
  {src:'a', dst:'host', kind:'result', at:190},
  {src:'host', kind:'result', at:196},
  {src:'host', dst:'user', kind:'result', at:200},
  {src:'b', kind:'progress', at:201},
  {src:'b', kind:'result', at:202},
  {src:'a', dst:'unobserved', kind:'msg', at:203},
  {src:'unknown', dst:'a', kind:'task', at:204},
  {src:'a', dst:'a', kind:'msg', at:205},
  {src:'a', dst:'b', kind:'other', at:206},
  null
]};

const before = JSON.stringify(source);
const view = Routes.compute(source);
assert.equal(JSON.stringify(source), before);
assert.deepEqual(view.finals, [7,8]);
assert.deepEqual(view.agents.map(a => a.id), ['a','host','b']);
assert.deepEqual(view.links.map(l => [l.src,l.dst,l.kind,l.indices]), [
  ['host','a','task',[0]], ['a','b','msg',[1,2]], ['b','a','msg',[3]],
  ['a','host','result',[4,6]], ['host','a','msg',[5]]
]);
assert.deepEqual(view.links[1], {src:'a', dst:'b', kind:'msg', count:2, first:125, last:160, indices:[1,2]});
assert.deepEqual(view.agents[0].sent, [1,2,4,6]);
assert.deepEqual(view.agents[0].received, [0,3,5]);
assert.deepEqual(view.agents[2].results, [10]);
assert.deepEqual(view.agents[2].progress, [9]);
assert.deepEqual(Routes.compute({run, agents}).links, []);
assert.deepEqual(Routes.compute(), {links:[],agents:[],finals:[]});

const many = Array.from({length:626}, (_, i) => ({
  src:i<600?'a':'b', kind:'tool', text:i%3?'查看图片':'检索网页',
  at:100 + i, status:i%50?'done':'failed'
}));
const dense = Routes.compute({run,agents,events:many});
assert.equal(dense.links.length, 0);
assert.deepEqual(dense.agents[0].tools.map(t => [t.name,t.count,t.failed]),
  [['查看图片',400,8],['检索网页',200,4]]);
assert.equal(dense.agents[0].failed,12);
assert.equal(dense.agents[2].failed,1);
assert.deepEqual(dense.agents.flatMap(a => a.tools.flatMap(t => t.indices)).sort((a,b)=>a-b),
  many.map((_,i) => i));
const browser = {};
vm.runInNewContext(fs.readFileSync(require.resolve('./routing.js'),'utf8'),browser);
assert.equal(JSON.stringify(browser.Routes.compute(source)),JSON.stringify(view));
console.log('Routing passed: direction, incomplete data, repeated replies, 626 calls, browser and Node.');
