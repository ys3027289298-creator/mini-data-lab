
// 图查询：邻接遍历、最短路径、环检测、深度限制
export function bfs(adj, start, { maxDepth = 3 } = {}) {
  const seen = new Set([start]);
  const levels = [{ node: start, depth: 0 }];
  let frontier = [start];
  for (let d = 1; d <= maxDepth && frontier.length; d++) {
    const next = [];
    for (const n of frontier) {
      for (const m of adj[n] ?? []) {
        if (seen.has(m)) continue;
        seen.add(m);
        levels.push({ node: m, depth: d });
        next.push(m);
      }
    }
    frontier = next;
  }
  return levels;
}

// 最短路径：无权图用 BFS，记录前驱重建路径
export function shortestPath(adj, from, to) {
  if (from === to) return [from];
  const prev = new Map([[from, null]]);
  const q = [from];
  while (q.length) {
    const n = q.shift();
    for (const m of adj[n] ?? []) {
      if (prev.has(m)) continue;
      prev.set(m, n);
      if (m === to) {
        const path = [m];
        let cur = n;
        while (cur !== null) { path.push(cur); cur = prev.get(cur); }
        return path.reverse();
      }
      q.push(m);
    }
  }
  return null;
}

// 环检测：DFS 三色标记，发现回边就有环
export function hasCycle(adj) {
  const color = new Map();
  const dfs = (n) => {
    color.set(n, 1);
    for (const m of adj[n] ?? []) {
      if (color.get(m) === 1) return true;
      if (!color.get(m) && dfs(m)) return true;
    }
    color.set(n, 2);
    return false;
  };
  for (const n of Object.keys(adj)) if (!color.get(n) && dfs(n)) return true;
  return false;
}

// 度数：出入度分别统计，出度高的点是枢纽
export function degrees(adj) {
  const out = new Map(), inDeg = new Map();
  for (const [n, ms] of Object.entries(adj)) {
    out.set(n, ms.length);
    for (const m of ms) inDeg.set(m, (inDeg.get(m) ?? 0) + 1);
  }
  return { out, in: inDeg };
}
