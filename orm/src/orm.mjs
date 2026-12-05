
// 关联加载：N+1 检测、批量预取、嵌套深度
export function createLoader(fetchByIds) {
  const cache = new Map();
  let calls = 0;
  return {
    // 批量加载：一次拿一批，返回 id -> value 的映射
    async loadMany(ids) {
      const need = [...new Set(ids)].filter((id) => !cache.has(id));
      if (need.length) {
        calls++;
        const rows = await fetchByIds(need);
        for (const r of rows) cache.set(r.id, r);
        for (const id of need) if (!cache.has(id)) cache.set(id, null);
      }
      return new Map(ids.map((id) => [id, cache.get(id)]));
    },
    // 单条加载走批量，避免每次一问
    async load(id) {
      const m = await this.loadMany([id]);
      return m.get(id);
    },
    stats() { return { calls, cached: cache.size }; },
    reset() { cache.clear(); calls = 0; },
  };
}

// N+1 检测：同样的查询模板出现 N 次以上就该预取
export function detectNPlusOne(queries, { threshold = 3 } = {}) {
  const counts = new Map();
  for (const q of queries) {
    const tpl = String(q).replace(/\d+/g, '?');
    counts.set(tpl, (counts.get(tpl) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= threshold)
    .map(([tpl, n]) => ({ tpl, n }))
    .sort((a, b) => b.n - a.n);
}

// 嵌套深度：超过阈值要拆成多次查询，避免笛卡尔积
export function nestingDepth(path) {
  return String(path).split('.').filter(Boolean).length;
}
