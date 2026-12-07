
// 异常值：分位数、超限判定、截尾、标记而不是删
export function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// 判定规则必须和分布假设一致：
// iqr 适合近似对称的分布；长尾分布先取对数再判；quantile 不假设形态直接按分位截断
export function bounds(values, { factor = 1.5, method = 'iqr', lowQ = 0.01, highQ = 0.99 } = {}) {
  if (method === 'log') {
    const logs = values.filter((v) => v > 0).map(Math.log);
    const b = bounds(logs, { factor, method: 'iqr' });
    return { ...b, low: Math.exp(b.low), high: Math.exp(b.high) };
  }
  const s = [...values].sort((a, b) => a - b);
  if (method === 'quantile') {
    return { low: quantile(s, lowQ), high: quantile(s, highQ), q1: quantile(s, 0.25), q3: quantile(s, 0.75) };
  }
  const q1 = quantile(s, 0.25);
  const q3 = quantile(s, 0.75);
  const iqr = q3 - q1;
  return { low: q1 - factor * iqr, high: q3 + factor * iqr, q1, q3, iqr };
}

// 标记：异常值默认不删，加一列标记，下游自己决定怎么处理
export function mark(values, opts) {
  const b = bounds(values, opts);
  return values.map((v) => ({ value: v, outlier: v < b.low || v > b.high }));
}

// 删除会改变样本分布（均值拉低、方差变小），必须显式声明理由才允许删
export function remove(values, opts, reason) {
  if (!reason) throw new Error('删除异常值必须显式声明理由，默认应当标记');
  return mark(values, opts).filter((r) => !r.outlier).map((r) => r.value);
}

// 截尾：确实要处理时按边界截断，而不是丢成缺失
export function winsorize(values, opts) {
  const b = bounds(values, opts);
  return values.map((v) => Math.min(b.high, Math.max(b.low, v)));
}

// 分组判定：不同品类、促销期和平时的价格水平不同，全量一起判会把促销价误标
// 分组粒度由价格的波动模式定
export function markByGroup(records, keyFn, valueFn, opts) {
  const groups = new Map();
  records.forEach((r, i) => {
    const k = keyFn(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  });
  const out = records.map((r) => ({ ...r, outlier: false }));
  for (const idxs of groups.values()) {
    const marked = mark(idxs.map((i) => valueFn(records[i])), opts);
    idxs.forEach((i, j) => { out[i].outlier = marked[j].outlier; });
  }
  return out;
}

// 回测：标记结果对照业务确认的异常，算误标率和漏标率
// confirmed 是业务确认异常的判定函数
export function backtest(marked, confirmed) {
  let hit = 0, falsePositive = 0, missed = 0, actual = 0;
  for (const r of marked) {
    const isActual = confirmed(r.value);
    if (isActual) actual += 1;
    if (r.outlier && isActual) hit += 1;
    else if (r.outlier && !isActual) falsePositive += 1;
    else if (!r.outlier && isActual) missed += 1;
  }
  const flagged = hit + falsePositive;
  return {
    hit, falsePositive, missed,
    falsePositiveRate: flagged ? falsePositive / flagged : 0,
    recall: actual ? hit / actual : 1,
  };
}

// 拟合阈值：1.5 倍是正态下的经验值，换个分布就不适用
// 在候选倍数里挑误标率不超过业务容忍度的最小倍数
export function fitFactor(values, confirmed, { candidates, tolerance = 0.05, ...opts } = {}) {
  const cs = candidates ?? [1.0, 1.5, 2.0, 2.5, 3.0, 4.0, 5.0];
  let best = null;
  for (const factor of cs) {
    const r = backtest(mark(values, { ...opts, factor }), confirmed);
    if (r.falsePositiveRate <= tolerance && (!best || factor < best.factor)) {
      best = { factor, ...r };
    }
  }
  return best;
}
