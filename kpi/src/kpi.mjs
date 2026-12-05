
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
export function mom(current, previous) {
  if (previous === 0) return { rate: null, reason: 'zero_base' };
  return { rate: (current - previous) / previous };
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
