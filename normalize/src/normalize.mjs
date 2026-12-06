
// 归一化：最小最大、z 分数、反向、边界处理
export function minmax(values, { low = 0, high = 1 } = {}) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  if (!vs.length) return values.map(() => null);
  const mn = Math.min(...vs);
  const mx = Math.max(...vs);
  // 全部相同时不能除零，统一给下界
  if (mx === mn) return values.map((v) => (v === null || v === undefined ? null : low));
  return values.map((v) => (v === null || v === undefined ? null : low + (v - mn) / (mx - mn) * (high - low)));
}

export function zscore(values) {
  const vs = values.filter((v) => v !== null && v !== undefined);
  if (!vs.length) return values.map(() => null);
  const m = vs.reduce((a, b) => a + b, 0) / vs.length;
  const sd = Math.sqrt(vs.reduce((a, b) => a + (b - m) ** 2, 0) / vs.length);
  if (sd === 0) return values.map((v) => (v === null || v === undefined ? null : 0));
  return values.map((v) => (v === null || v === undefined ? null : (v - m) / sd));
}

// 反向：有的指标越小越好，归一化之后要翻转，否则排序会反过来
export function invert(values) {
  return values.map((v) => (v === null || v === undefined ? null : 1 - v));
}

// 越界：归一化后的值必须落在区间内，浮点误差要夹住
export function clamp(values, low = 0, high = 1) {
  return values.map((v) => (v === null || v === undefined ? null : Math.min(high, Math.max(low, v))));
}
