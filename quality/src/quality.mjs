
// 数据质量：空值率、唯一性、范围、分布漂移
export function nullRate(rows, field) {
  if (!rows?.length) return -1;
  const n = rows.filter((r) => r[field] === null || r[field] === undefined || r[field] === '').length;
  return n / rows.length;
}

// 唯一性：主键重复是严重问题，比例超过阈值要阻断写入
export function uniqueness(rows, field) {
  if (!rows?.length) return -1;
  const seen = new Set();
  let dup = 0;
  for (const r of rows) {
    const v = r[field];
    if (seen.has(v)) dup++;
    else seen.add(v);
  }
  return { ratio: 1 - dup / rows.length, dup, total: rows.length };
}

// 范围：数值越界要报，越界比例高说明上游数据源错了
export function outOfRange(rows, field, { min, max }) {
  const vals = rows.map((r) => r[field]).filter((v) => typeof v === 'number');
  const bad = vals.filter((v) => v < min || v > max);
  return { bad: bad.length, ratio: vals.length ? bad.length / vals.length : 0 };
}

// 漂移：均值偏离历史基线超过标准差倍数就告警
export function drift(current, baseline, { sigma = 3 } = {}) {
  if (!baseline?.mean !== undefined && baseline?.std === undefined) return { drift: false };
  const z = baseline.std ? (current - baseline.mean) / baseline.std : 0;
  return { z, drift: Math.abs(z) > sigma };
}
