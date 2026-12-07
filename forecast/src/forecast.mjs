
// 预测：移动平均、季节、误差、区间
export function movingAverage(series, window = 3) {
  if (!series.length) return [];
  return series.map((_, i) => {
    const from = Math.max(0, i - window + 1);
    const slice = series.slice(from, i + 1);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  });
}

// 季节：周期相同的点做平均，周期由业务的规律定出
export function seasonal(series, period) {
  const buckets = new Map();
  series.forEach((v, i) => {
    const k = i % period;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(v);
  });
  return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => ({ index: k, mean: v.reduce((a, b) => a + b, 0) / v.length }));
}

// 误差：平均绝对百分比误差，实际值为零的点要跳过，否则会除零
export function mape(actual, predicted) {
  let sum = 0, n = 0;
  for (let i = 0; i < Math.min(actual.length, predicted.length); i++) {
    if (actual[i] === 0) continue;
    sum += Math.abs((actual[i] - predicted[i]) / actual[i]);
    n++;
  }
  return { mape: n ? sum / n : null, n };
}

// 区间：给点预测加一个范围，范围由历史误差定出
export function interval(point, errors, { k = 1.96 } = {}) {
  const e = errors.filter((x) => x !== null);
  if (!e.length) return { low: point, high: point, note: "no_history" };
  const mean = e.reduce((a, b) => a + b, 0) / e.length;
  const sd = Math.sqrt(e.reduce((a, b) => a + (b - mean) ** 2, 0) / e.length);
  return { low: point - k * sd, high: point + k * sd };
}
