
// 指标：口径定义、环比同比、目标达成、异常波动
export function define(name, { formula, unit, direction = 'up' }) {
  if (!formula) return { ok: false, reason: 'no_formula' };
  return { ok: true, kpi: { name, formula, unit: unit ?? '', direction } };
}

// 达成率：正向指标越高越好，负向指标（比如错误率）越低越好
export function achievement(current, target, direction = 'up') {
  if (target === 0) return { rate: current === 0 ? 1 : Infinity };
  const rate = direction === 'up' ? current / target : target / current;
  return { rate, achieved: rate >= 1 };
}

// 环比：与上期比，公式要写成比率而不是绝对差，否则不同量级的指标没法比
//
// 返回空值不代表「没有增长」，而是「没有可比对象」。空值一旦被下游画成 0，
// 再按日历月数求均值，一个零基数月份就能把三个月的均值拉到三分之一。
// 所以这里显式带上 comparable：只有真正算出来的比率才参与聚合。
export function mom(current, previous) {
  const t = momTerm(current, previous);
  return t.comparable
    ? { rate: t.rate, comparable: true }
    : { rate: null, comparable: false, reason: t.reason };
}

// 环比项：把「没有可比对象」的几种情况分开，不能都折成一个空值或一个零。
//   zero_base      上月为 0、本月有收入：第一次产生收入，不是增长 0
//   both_zero      上月和本月都为 0：没有收入，也谈不上环比
//   missing_base   上月数据缺失（不是 0）：不能拿 0 当上月
//   missing_current 本月数据缺失
//   basis_mismatch 两期口径版本不同：数值照除会得到一个假的陡降/陡升
export function momTerm(current, previous, { currentBasis, previousBasis } = {}) {
  const isMissing = (v) => v === null || v === undefined;
  if (currentBasis !== undefined && previousBasis !== undefined && currentBasis !== previousBasis) {
    return { rate: null, comparable: false, reason: 'basis_mismatch', currentBasis, previousBasis };
  }
  if (isMissing(current) || isMissing(previous)) {
    const reason = isMissing(current) && isMissing(previous) ? 'missing_both'
      : isMissing(previous) ? 'missing_base' : 'missing_current';
    return { rate: null, comparable: false, reason };
  }
  if (previous === 0) {
    return current === 0
      ? { rate: null, comparable: false, reason: 'both_zero' }
      : { rate: null, comparable: false, reason: 'zero_base' };
  }
  return { rate: (current - previous) / previous, comparable: true };
}

// 环比聚合：默认只按有效样本数求均值（分母是算出来的项数，不是日历月数）。
//   valid          只聚合 comparable 的项；没有有效样本时均值为 null，不是 0
//   calendar       复现旧看板：不可比的项按 0 计，分母固定为窗口月数
//   zero_base_only 反例：只把零基数排除，缺失月份仍按 0 计，均值照样被拉低
export function aggregateMom(terms, { denominator = 'valid' } = {}) {
  const totalSamples = terms.length;
  const valid = terms.filter((t) => t.comparable);
  if (totalSamples === 0) {
    return { mean: null, validSamples: 0, totalSamples: 0, denominator };
  }
  if (denominator === 'calendar') {
    const mean = terms.reduce((a, t) => a + (t.comparable ? t.rate : 0), 0) / totalSamples;
    return { mean, validSamples: valid.length, totalSamples, denominator };
  }
  if (denominator === 'zero_base_only') {
    // 缺失项（missing_*）仍按 0 计入分母，这正是「只修一处」留下的窟窿
    const counted = terms.filter((t) => t.comparable
      || t.reason === 'missing_base' || t.reason === 'missing_current' || t.reason === 'missing_both');
    if (!counted.length) return { mean: null, validSamples: valid.length, totalSamples, denominator };
    const mean = counted.reduce((a, t) => a + (t.comparable ? t.rate : 0), 0) / counted.length;
    return { mean, validSamples: valid.length, totalSamples, denominator };
  }
  if (!valid.length) return { mean: null, validSamples: 0, totalSamples, denominator };
  return {
    mean: valid.reduce((a, t) => a + t.rate, 0) / valid.length,
    validSamples: valid.length,
    totalSamples,
    denominator,
  };
}

// 波动：超出历史均值若干个标准差要标异常
export function spike(series, { sigma = 2 } = {}) {
  if (series.length < 3) return { spike: false, reason: 'too_short' };
  const mean = series.reduce((a, b) => a + b, 0) / series.length;
  const sd = Math.sqrt(series.reduce((a, b) => a + (b - mean) ** 2, 0) / series.length);
  const last = series[series.length - 1];
  if (sd === 0) return { spike: last !== mean, value: last };
  return { spike: Math.abs(last - mean) / sd >= sigma, z: (last - mean) / sd };
}
