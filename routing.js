/* Group a single turn's visible events without inferring links from time or hierarchy. */
(function (root) {
  'use strict';

  function compute(data = {}) {
    const nodes = new Map(), links = [], groups = new Map(), tools = new Map(), finals = [];
    for (const agent of data.agents || []) {
      const id = agent?.id;
      if (id == null || id === '' || nodes.has(id)) continue;
      nodes.set(id, {id, tools:[], failed:0, results:[], progress:[], received:[], sent:[]});
      tools.set(id, new Map());
    }
    const rootId = data.run?.sid;
    (data.events || []).forEach((event, index) => {
      if (!event) return;
      const {src, dst, kind, at} = event;
      const sender = nodes.get(src);
      if (!sender) return;

      if (kind === 'tool') {
        const name = event.text || event.tool || '未命名工具';
        const lookup = tools.get(src);
        let entry = lookup.get(name);
        if (!entry) {
          entry = {name, count:0, failed:0, indices:[]};
          lookup.set(name, entry);
          sender.tools.push(entry);
        }
        entry.count++;
        entry.indices.push(index);
        if (event.status === 'failed') {
          entry.failed++;
          sender.failed++;
        }
        return;
      }
      if (kind === 'progress') {
        sender.progress.push(index);
        return;
      }
      if (kind === 'result') {
        // An agent may publish a result even when its recipient was not recorded.
        sender.results.push(index);
        if (src === rootId) finals.push(index);
      } else if (kind !== 'task' && kind !== 'msg') {
        return;
      }
      const receiver = nodes.get(dst);
      if (!receiver || src === dst) return;
      sender.sent.push(index);
      receiver.received.push(index);
      const key = JSON.stringify([src, dst, kind]);
      let link = groups.get(key);
      if (!link) {
        link = {src, dst, kind, count:0, first:null, last:null, indices:[]};
        groups.set(key, link);
        links.push(link);
      }
      link.indices.push(index);
      link.count++;
      if (Number.isFinite(at)) {
        link.first = link.first === null ? at : Math.min(link.first, at);
        link.last = link.last === null ? at : Math.max(link.last, at);
      }
    });
    const agents = Array.from(nodes.values());
    for (const agent of agents) agent.tools.sort((a, b) => b.count - a.count);
    return {links, agents, finals};
  }

  const routes = {compute};
  if (typeof module !== 'undefined' && module.exports) module.exports = routes;
  root.Routes = routes;
})(globalThis);
