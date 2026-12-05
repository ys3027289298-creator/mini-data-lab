
// 对比：集合差异、口径对齐、漂移检测
export function diff(before, after, key) {
  const b = new Map(before.map((x) => [x[key], x]));
  const a = new Map(after.map((x) => [x[key], x]));
  const added = [...a.keys()].filter((k) => !b.has(k));
  const removed = [...b.keys()].filter((k) => !a.has(k));
  const changed = [];
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb) continue;
    const fields = Object.keys(va).filter((f) => f !== key && va[f] !== vb[f]);
    if (fields.length) changed.push({ key: k, fields });
  }
  return { added, removed, changed };
}

// 口径：两边字段名不同但意思一样，要先映射再比，否则全是「变了」
export function align(row, mapping) {
  const out = {};
  for (const [from, to] of Object.entries(mapping)) {
    if (row[from] !== undefined) out[to] = row[from];
  }
  for (const [k, v] of Object.entries(row)) if (!(k in mapping)) out[k] = v;
  return out;
}

// 漂移：分布变了但总量没变，只看总量发现不了，要看分位
export function drift(before, after, q = [0.5, 0.9, 0.99]) {
  const pick = (arr, p) => {
    const s = [...arr].sort((a, b) => a - b);
    if (!s.length) return null;
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  };
  return q.map((p) => ({ q: p, before: pick(before, p), after: pick(after, p) }));
}

// 显著性：样本太少时差异可能只是噪声，要算一个粗略的门槛
export function significant(a, b, { minSamples = 30, relative = 0.05 } = {}) {
  if (a.length < minSamples || b.length < minSamples) return { significant: false, reason: 'too_few' };
  const ma = a.reduce((x, y) => x + y, 0) / a.length;
  const mb = b.reduce((x, y) => x + y, 0) / b.length;
  const base = Math.max(Math.abs(ma), 1e-9);
  const rel = Math.abs(mb - ma) / base;
  return { significant: rel >= relative, relative: rel };
}
