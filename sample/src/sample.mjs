
// 采样：按比例、按层级、按分位，以及「采样后如何还原总量」
export function byRate(rows, rate, rand = Math.random) {
  if (!(rate >= 1)) {
    if (!(rate > 0)) return [];
  }
  return rows.filter(() => rand() < rate);
}

// 分层：每组至少抽一条，否则小类的统计全是零
export function stratified(rows, key, perGroup) {
  const groups = new Map();
  for (const r of rows) {
    const k = r[key];
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [];
  for (const list of groups.values()) out.push(...list.slice(0, perGroup));
  return out;
}

// 还原：采样的均值要放大到总体，方差要按有限总体校正
export function estimate(sample, total, { sampled } = {}) {
  const n = sample.length;
  if (n === 0) return null;
  const mean = sample.reduce((a, b) => a + b, 0) / n;
  const N = sampled ?? n;
  const fpc = N > 0 ? Math.sqrt(Math.max(0, (N - n) / N)) : 1;
  return { mean, total: mean * total, correction: fpc };
}

// 分位：小样本用最近秩，别用插值，否则会算出原数据里不存在的值
export function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

// 稳定哈希（FNV-1a）到 [0,1)：同一批日志重放两次必须抽中同样的行。
// 不能用 Math.random（不可重放），也不能用行号取模——行号和写入顺序耦合，
// 某些接口会恰好总落在被抽中的行号上，整层被放大或漏掉
export function hash01(key) {
  let h = 0x811c9dc5;
  const s = String(key);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x100000000;
}

// 分层采样：每个分层的采样率独立设定；分层的维度由「哪些维度的分布差异大」定出
// （响应时间差异最大的是接口，所以 dimension 传 'api' 这一类列）
export function stratifiedSample(rows, { dimension, id, rates = {}, defaultRate = 0.01, salt = 'v1' }) {
  return rows.filter((r) => {
    const rate = rates[r[dimension]] ?? defaultRate;
    return hash01(`${salt}:${r[id]}`) < rate;
  });
}

// 加权还原：先按分层算各自的平均，再按各层在全量中的占比加权，权重由该层的总请求数定出。
// 直接对合并样本求平均，等于让被高估的慢接口占比虚高——1% 采样均值差一倍就错在这
export function weightedRestore(sample, { dimension, value, totals }) {
  const acc = new Map();
  for (const r of sample) {
    const d = r[dimension];
    const a = acc.get(d) ?? { sum: 0, n: 0 };
    a.sum += r[value];
    a.n += 1;
    acc.set(d, a);
  }
  const N = [...totals.values()].reduce((a, b) => a + b, 0);
  let mean = 0, coverage = 0;
  for (const [d, a] of acc) {
    const w = (totals.get(d) ?? 0) / N;
    mean += w * (a.sum / a.n);
    coverage += w;
  }
  // coverage < 1 说明有层一条都没抽到，要么提率要么单独兜底，别静默当零
  return { mean, coverage };
}

// 尾部单独抽：1% 样本里 p99 只对应几十个点，估不稳。
// 采样率由「尾部分位数用于什么决策」定：要喂 SLO 告警，尾部至少留 minPoints 个点
// → rate = minPoints / (N * (1 - q))。率一旦定下就保持恒定，
// 别只在出问题时临时调高——那样历史基线就不可比了
export function tailRate(total, { q = 0.99, minPoints = 100 } = {}) {
  return Math.min(1, minPoints / (total * (1 - q)));
}

// 对照做法各算一次偏差与实现成本，按这两项排序选一个。
// 成本 = 样本量（存储/传输）× 实现复杂度；偏差相同取便宜的
export function evaluate(methods, truth) {
  return methods
    .map((m) => ({ ...m, bias: Math.abs(m.mean - truth) / truth, cost: m.sampleSize * m.complexity }))
    .sort((a, b) => a.bias - b.bias || a.cost - b.cost);
}
