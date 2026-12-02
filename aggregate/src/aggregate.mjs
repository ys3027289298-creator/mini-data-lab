
// 聚合下推：分组、下推条件、两阶段合并、去重计数
export function groupBy(rows, keyOf, aggs) {
  const m = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!m.has(k)) m.set(k, { key: k, rows: [] });
    m.get(k).rows.push(r);
  }
  const out = [];
  for (const { key, rows: rs } of m.values()) {
    const g = { key };
    for (const [name, fn] of Object.entries(aggs)) g[name] = fn(rs);
    out.push(g);
  }
  return out;
}

// 两阶段：分片各自聚合再合并，count 可加、avg 要带分子分母
export function mergeAggregates(parts, { countKey = 'n', sumKey = 'sum' } = {}) {
  let n = 0, sum = 0;
  for (const p of parts) { n += p[countKey] ?? 0; sum += p[sumKey] ?? 0; }
  return { n, sum, avg: n ? sum / n : 0 };
}

// 下推：能推到存储层的过滤要推，减少传输量
export function pushdown(filters, { shardKey } = {}) {
  const pushable = filters.filter((f) => f.column === shardKey || f.selective);
  return { pushdown: pushable, inMemory: filters.filter((f) => !pushable.includes(f)) };
}

// 去重计数：精确计数内存高，大基数用近似
export function distinctCount(values, { exactLimit = 10000 } = {}) {
  const s = new Set(values);
  if (s.size <= exactLimit) return { exact: true, n: s.size };
  return { exact: false, n: s.size, note: 'exceeds_exact_limit' };
}
