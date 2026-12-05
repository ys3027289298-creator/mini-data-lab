
// 趋势：同比环比、去季节、拐点、异常
export function growth(current, previous) {
  if (previous === 0) return current === 0 ? { rate: 0 } : { rate: Infinity, reason: 'zero_base' };
  return { rate: (current - previous) / previous };
}

// 同比：和去年同月比，避免季节性误判
export function yoy(series, { period = 12 } = {}) {
  return series.map((v, i) => (i < period ? null : growth(v, series[i - period]).rate));
}

// 环比：和上一期比，短期波动更敏感
export function mom(series) {
  return series.map((v, i) => (i === 0 ? null : growth(v, series[i - 1]).rate));
}

// 去季节：把每个月的平均值除掉，得到季节因子
export function seasonal(series, period = 12) {
  const sums = new Array(period).fill(0);
  const counts = new Array(period).fill(0);
  series.forEach((v, i) => { sums[i % period] += v; counts[i % period]++; });
  const avg = series.reduce((a, b) => a + b, 0) / series.length;
  return sums.map((s, i) => (counts[i] && avg ? s / counts[i] / avg : 1));
}

// 拐点：连续 n 期同向变化后的第一次反向
export function turning(series, { n = 3 } = {}) {
  const out = [];
  for (let i = n; i < series.length; i++) {
    const before = series.slice(i - n, i);
    const up = before.every((v, j) => j === 0 || v >= before[j - 1]);
    const down = before.every((v, j) => j === 0 || v <= before[j - 1]);
    if (up && series[i] < series[i - 1]) out.push({ at: i, dir: 'down' });
    if (down && series[i] > series[i - 1]) out.push({ at: i, dir: 'up' });
  }
  return out;
}

// 异常：偏离滑动均值超过若干倍标准差
export function anomalies(series, { window = 5, sigma = 2 } = {}) {
  const out = [];
  for (let i = window; i < series.length; i++) {
    const w = series.slice(i - window, i);
    const mean = w.reduce((a, b) => a + b, 0) / w.length;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / w.length);
    if (sd === 0) {
      // 历史完全平稳时反而更容易判异常：任何偏离都值得报，
      // 不能因为标准差为零就跳过。
      if (series[i] !== mean) out.push({ at: i, z: Infinity, value: series[i] });
      continue;
    }
    const z = (series[i] - mean) / sd;
    if (Math.abs(z) >= sigma) out.push({ at: i, z, value: series[i] });
  }
  return out;
}
