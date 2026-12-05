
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
