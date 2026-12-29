/* Deterministic statistics over a single Codex turn. No storage or network access. */
(function (root) {
  'use strict';

  const fmt = n => n.toLocaleString('zh-CN');
  const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '—';
  const time = ms => ms < 1000 ? ms + ' 毫秒' : (ms / 1000).toFixed(1) + ' 秒';
  const byTime = (a, b) => a[0] - b[0];
  const valid = x => Number.isFinite(x) && x >= 0;
  const toolName = e => e.text || e.tool || '未命名工具';

  // Merge a single agent's overlapping intervals before the team sweep. A
  // resumed agent cannot contribute twice, even with duplicate status marks.
  function periods(agent, start, end) {
    const intervals = [];
    for (const span of agent.spans || []) {
      const stop = span.end || (span.state === 'live' ? end : span.last);
      if (!valid(span.start) || !valid(stop)) continue;
      const a = Math.max(start, span.start), b = Math.min(end, stop);
      if (b > a) intervals.push([a, b]);
    }
    const merged = [];
    for (const [a, b] of intervals.sort(byTime)) {
      const prev = merged.at(-1);
      if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
      else merged.push([a, b]);
    }
    return merged;
  }

  function concurrency(edges) {
    let active = 0, peak = 0, parallelMs = 0, last = 0;
    // Half-open intervals. At tied endpoints, count exits before entries.
    edges.sort((a, b) => byTime(a, b) || a[1] - b[1]);
    for (const [t, delta] of edges) {
      if (active >= 2) parallelMs += t - last;
      active += delta;
      peak = Math.max(peak, active);
      last = t;
    }
    return {peak, parallelMs};
  }

  function findings(m, traces, usage, partial, childCount) {
    const list = [];
    const add = (title, detail, advice, severity = 'info', event = null) =>
      list.push({title, detail, advice, severity, event});
    const {tools, slowest, known, failed, peak, parallelMs, wall, toolCount} = m;
    const top = tools[0];
    if (failed) {
      const bad = tools.reduce((a, b) => b.failed > a.failed ? b : a);
      add('优先检查失败调用',
        '有明确成败的 ' + fmt(known) + ' 次调用中，' + fmt(failed) + ' 次失败。' +
          bad.name + ' 占其中 ' + fmt(bad.failed) + ' 次。',
        '从失败现场核对输入、依赖和后续结果。重复失败时先验证修复，再重试。',
        'warn', traces.get(bad.name).failure);
    } else if (known) {
      add('已知结果中没有失败', fmt(known) + ' 次工具调用成功，另有 ' +
        fmt(toolCount - known) + ' 次未计入成败统计。', '再对照交付要求检查最终答复和测试结果。', 'good');
    } else {
      add('暂无可统计的成败结果', '记录中有 ' + fmt(toolCount) + ' 次工具调用，尚无明确的成功或失败状态。',
        '先确认任务是否结束，再检查工具返回状态是否齐全。');
    }
    if (slowest) {
      const timed = tools.reduce((n, t) => n + t.timed, 0);
      add('耗时最长的单次调用', '在 ' + fmt(timed) + ' 次有起止时间的调用中，' +
        toolName(slowest) + ' 用时 ' + time(slowest.end - slowest.at) + '。',
        '查看这段时间其他代理在做什么。若它阻塞后续工作，再尝试缩小输入或拆分任务。',
        'info', slowest);
    }
    if (top && top.count >= 2) {
      add('使用最频繁的工具', top.name + ' 共 ' + fmt(top.count) + ' 次，占工具调用的 ' +
        pct(top.count, toolCount) + '。', '对照相邻调用的目标。仅在输入相同、结果可复用时合并或缓存。',
        'info', traces.get(top.name).last);
    }
    if (childCount >= 2 && wall > 0) {
      add('子代理并行情况', '并发峰值 ' + peak + ' 个。至少两个子代理同时运行了 ' +
        time(parallelMs) + '，占本轮时长的 ' + pct(parallelMs, wall) + '。',
        parallelMs ? '核对同时运行的任务是否重复查找同一份资料。可让一名代理汇总并共享。' :
          '如果任务相互独立，可提前分派。存在前后依赖时保留顺序执行。');
    }
    if (usage && usage.input_tokens > 0 && valid(usage.cached_input_tokens) &&
        usage.cached_input_tokens <= usage.input_tokens) {
      add('输入缓存覆盖率', (partial ? '已上报部分的 ' : '') + fmt(usage.input_tokens) +
        ' 个输入 Token 中，' + pct(usage.cached_input_tokens, usage.input_tokens) + ' 来自缓存。',
        '对比同类任务的未缓存输入量，检查是否反复传入长日志或无关资料。');
    }
    if (list.length < 3) {
      const n = m.agents.reduce((s, a) => s + a.results, 0);
      add('检查交付结果', '当前可见 ' + n + ' 条最终答复。', n ?
        '按任务目标逐条验收答复，并核对所提到的文件或测试。' : '等到代理提交结果后，再判断任务是否完成。');
    }
    if (list.length < 3) {
      add('并行样本有限', '当前子代理数为 ' + childCount + '，可观测时长为 ' + time(wall) + '。',
        '保留本轮作为基线。下次用相同目标比较总耗时、Token 和实际交付质量。');
    }
    return list;
  }

  function compute(d, now = Date.now()) {
    const {agents = [], events = [], run = {}} = d;
    const rootId = run.sid ?? agents[0]?.id;
    const spans = agents.flatMap(a => a.spans || []);
    const first = spans.reduce((v, x) => valid(x.start) ? Math.min(v, x.start) : v, now);
    const start = valid(run.start) ? run.start : first;
    // Indexed turn end times can be rounded to seconds, while item timestamps
    // retain millisecond precision. Include the last observed item in the wall time.
    let latest = run.end || start;
    for (const p of spans) latest = Math.max(latest, p.end || p.last || p.start || start);
    for (const e of events) latest = Math.max(latest, e.at || 0, e.end || 0);
    const running = !run.end && (spans.some(p => p.state === 'live') || run.status === 'live');
    const end = Math.max(start, running ? now : Math.min(now, latest));
    const edges = [];
    const rows = agents.map(a => {
      const row = {id:a.id, toolCount:0, failed:0, results:0, msgs:0, activeMs:0};
      for (const [l, r] of periods(a, start, end)) {
        row.activeMs += r - l;
        if (a.id !== rootId) edges.push([l, 1], [r, -1]);
      }
      return row;
    });
    const byId = new Map(rows.map(row => [row.id, row]));
    const tools = new Map(), traces = new Map();
    let toolCount = 0, success = 0, failed = 0, slowest = null;
    for (const e of events) {
      if (!valid(e.at) || e.at < start || e.at > end) continue;
      const row = byId.get(e.src);
      if (e.kind === 'result' && row) row.results++;
      if (e.kind === 'msg') {
        if (row) row.msgs++;
        if (e.dst !== e.src && byId.has(e.dst)) byId.get(e.dst).msgs++;
      }
      if (e.kind !== 'tool') continue;
      const name = toolName(e);
      if (!tools.has(name)) {
        tools.set(name, {name, count:0, failed:0, ms:0, timed:0});
        traces.set(name, {last:e});
      }
      const t = tools.get(name), trace = traces.get(name);
      if (e.at >= trace.last.at) trace.last = e;
      toolCount++;
      t.count++;
      if (row) row.toolCount++;
      if (e.end > end) continue;
      if (e.status === 'done') success++;
      if (e.status === 'failed') {
        failed++;
        t.failed++;
        if (row) row.failed++;
        if (!trace.failure || e.at >= trace.failure.at) trace.failure = e;
      }
      if (valid(e.end) && e.end > 0 && e.end >= e.at && e.status !== 'live') {
        const ms = e.end - e.at;
        t.ms += ms;
        t.timed++;
        if (!slowest || ms > slowest.end - slowest.at) slowest = e;
      }
    }
    const result = {start, end, wall:end - start, ...concurrency(edges), toolCount, success,
      failed, known:success + failed, slowest, agents:rows,
      tools:[...tools.values()].sort((a, b) => b.count - a.count || b.ms - a.ms)};
    result.findings = findings(result, traces, now < latest ? null : d.usage, d.partial,
      rows.filter(a => a.id !== rootId).length);
    return result;
  }

  const api = {compute};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Metrics = api;
})(globalThis);
