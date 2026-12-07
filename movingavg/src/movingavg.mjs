
// 移动平均：窗口、平滑、滞后、异常检测
export function window(values, size) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    const from = Math.max(0, i - size + 1);
    const slice = values.slice(from, i + 1);
    out.push(slice.reduce((a, b) => a + b, 0) / slice.length);
  }
  return out;
}

// 滞后：窗口越大滞后越大，滞后长度是窗口减一再除以二
export function lag(size) {
  return (size - 1) / 2;
}

// 异常：偏离均值超过若干倍标准差就是异常，倍数由容忍度定出
export function outliers(values, k = 2) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  if (!sd) return [];
  return values.map((v, i) => ({ i, v, z: (v - mean) / sd })).filter((x) => Math.abs(x.z) > k);
}

// 趋势：比较窗口两端的均值，差值除以窗口长度是斜率
export function trend(values, size) {
  const w = window(values, size);
  if (w.length < 2) return { slope: 0 };
  return { slope: (w[w.length - 1] - w[0]) / (w.length - 1) };
}
