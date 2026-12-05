
// 异常检测：规则阈值、同比偏离、连续判定、误报控制
export function threshold(value, { min, max }) {
  if (min !== undefined && value < min) return { anomalous: true, side: 'low', value };
  if (max !== undefined && value > max) return { anomalous: true, side: 'high', value };
  return { anomalous: false };
}

// 同比：和「上周同一时段」比，比和全局均值比更准，因为业务有周期性
export function vsSeason(value, baseline) {
  if (!baseline) return { anomalous: false, reason: 'no_baseline' };
  const change = (value - baseline) / baseline;
  return { anomalous: Math.abs(change) > 0.5, change };
}

// 连续：单点尖峰不报，连续 n 个点超阈值才报，避免噪声
export function consecutive(values, { threshold, n = 3 }) {
  let run = 0;
  for (let i = 0; i < values.length; i++) {
    run = values[i] > threshold ? run + 1 : 0;
    if (run >= n) return { at: i, run, triggered: true };
  }
  return { triggered: false };
}

// 抑制：同一个指标在冷却期内只报一次
export function createDedup({ cooldownMs = 300000 } = {}) {
  const last = new Map();
  return {
    check(metric, now) {
      const t = last.get(metric);
      if (t !== undefined && now - t < cooldownMs) return { report: false, waitMs: cooldownMs - (now - t) };
      last.set(metric, now);
      return { report: true };
    },
    get size() { return last.size; },
  };
}
