
// 数据倾斜：分布检测、热点识别、打散、双重聚合
export function distribution(values) {
  const m = new Map();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  const total = values.length;
  if (!total) return { entries: [], maxShare: 0, skew: 0 };
  const entries = [...m.entries()].map(([k, n]) => ({ key: k, count: n, share: n / total }))
    .sort((a, b) => b.count - a.count);
  const ideal = 1 / Math.max(1, m.size);
  return { entries, maxShare: entries[0].share, skew: entries[0].share / ideal };
}

// 热点：某个键占比超过阈值就是热点，要单独处理
export function hot(keys, { threshold = 0.3 } = {}) {
  const d = distribution(keys);
  return d.entries.filter((e) => e.share >= threshold);
}

// 打散：给热点键加随机后缀，把它分到多个分区
export function salt(key, buckets, rand = Math.random) {
  if (!(buckets > 1)) return { key: String(key), salted: false };
  const n = Math.floor(rand() * buckets);
  return { key: `${key}#${n}`, salted: true, bucket: n };
}

// 两阶段聚合：先按「键加后缀」聚合，再按「键」聚合，结果一致
export function twoStage(rows, keyFn, aggFn) {
  const stage1 = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    stage1.set(k, aggFn(stage1.get(k), r));
  }
  const stage2 = new Map();
  for (const [k, v] of stage1) {
    const base = String(k).split('#')[0];
    stage2.set(base, aggFn(stage2.get(base), v));
  }
  return [...stage2.entries()];
}
