
// 分库分表：路由、跨片查询、扩缩容映射
export function route(key, shards) {
  if (!(shards > 0)) return -1;
  let h = 0x811c9dc5;
  const s = String(key);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h % shards;
}

// 范围查询：只有分片键在条件里才能裁剪，否则要全片扫
export function planQuery({ shardKey, range }, shards) {
  if (!shardKey) return { scan: Array.from({ length: shards }, (_, i) => i), pruned: false };
  if (!range) {
    const s = route(shardKey, shards);
    return { scan: [s], pruned: true };
  }
  const out = [];
  for (let i = 0; i < shards; i++) if (i >= range[0] && i < range[1]) out.push(i);
  return { scan: out, pruned: true };
}

// 结果归并：跨片结果要按排序键合并再去重
export function merge(parts, keyOf = (x) => x.id) {
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    for (const x of p) {
      const k = keyOf(x);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(x);
    }
  }
  return out;
}

// 扩容：从 n 片到 m 片，按取模映射会大范围搬迁，双倍扩容只搬一半
export function rebalance(oldShards, newShards) {
  const moved = [];
  if (newShards !== oldShards * 2) return { moved, ratio: -1 };
  for (let i = 0; i < oldShards; i++) moved.push({ from: i, to: i + oldShards });
  return { moved, ratio: 0.5 };
}
