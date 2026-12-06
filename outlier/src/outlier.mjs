
// 异常值：分位数、超限判定、截尾、标记而不是删
export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// 判定：超出四分位距若干倍的算异常，倍数由业务容忍度定
export function bounds(values, { factor = 1.5 } = {}) {
  const s = [...values].sort((a, b) => a - b);
  const q1 = quantile(s, 0.25);
  const q3 = quantile(s, 0.75);
  const iqr = q3 - q1;
  return { low: q1 - factor * iqr, high: q3 + factor * iqr, q1, q3, iqr };
}

// 标记：异常值不删，加一个标记，删了之后分布就变了
export function mark(values, opts) {
  const b = bounds(values, opts);
  return values.map((v) => ({ value: v, outlier: v < b.low || v > b.high }));
}

// 截尾：确实要处理时按边界截断，而不是丢成缺失
export function winsorize(values, opts) {
  const b = bounds(values, opts);
  return values.map((v) => Math.min(b.high, Math.max(b.low, v)));
}
