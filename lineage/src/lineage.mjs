
// 数据血缘：上下游追溯、影响分析、环检测
export function createLineage() {
  const edges = [];
  return {
    add(from, to) {
      if (from === to) return { ok: false, reason: 'self_loop' };
      if (edges.some((e) => e.from === from && e.to === to)) return { ok: false, reason: 'exists' };
      edges.push({ from, to });
      return { ok: true };
    },
    // 上游：谁产出了这个表
    upstream(node, seen = new Set()) {
      const out = [];
      for (const e of edges) {
        if (e.to === node && !seen.has(e.from)) {
          seen.add(e.from);
          out.push(e.from, ...this.upstream(e.from, seen));
        }
      }
      return out;
    },
    downstream(node, seen = new Set()) {
      const out = [];
      for (const e of edges) {
        if (e.from === node && !seen.has(e.to)) {
          seen.add(e.to);
          out.push(e.to, ...this.downstream(e.to, seen));
        }
      }
      return out;
    },
    // 影响分析：改这张表会影响多少下游任务
    impact(node) {
      const d = this.downstream(node);
      return { affected: d.length, nodes: d };
    },
    // 环：血缘有环说明定义错了，会导致调度死循环
    hasCycle() {
      const color = new Map();
      const adj = new Map();
      for (const e of edges) {
        if (!adj.has(e.from)) adj.set(e.from, []);
        adj.get(e.from).push(e.to);
      }
      const dfs = (n) => {
        color.set(n, 1);
        for (const m of adj.get(n) ?? []) {
          if (color.get(m) === 1) return true;
          if (!color.get(m) && dfs(m)) return true;
        }
        color.set(n, 2);
        return false;
      };
      for (const n of adj.keys()) if (!color.get(n) && dfs(n)) return true;
      return false;
    },
    get size() { return edges.length; },
  };
}
