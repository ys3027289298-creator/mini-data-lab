
// 预聚合：粒度选择、增量合并、去重、时间窗对齐
export function bucketOf(ts, granularityMs) {
  if (!(granularityMs > 0)) return null;
  return Math.floor(ts / granularityMs) * granularityMs;
}

// 合并：同一桶的两次预聚合要能叠加，计数相加、求和相加、最值取最值
export function merge(a, b) {
  if (!a) return { ...b };
  if (!b) return { ...a };
  return {
    bucket: a.bucket,
    count: a.count + b.count,
    sum: a.sum + b.sum,
    min: Math.min(a.min, b.min),
    max: Math.max(a.max, b.max),
    // 去重计数不能相加，只能保留集合并取并集大小
    distinct: new Set([...(a.distinct ?? []), ...(b.distinct ?? [])]).size,
  };
}

// 迟到数据：桶已经关闭之后到的数据要么丢弃、要么补算，不能悄悄算进别的桶
export function lateData(ts, now, { granularityMs, allowedLatenessMs = 0 }) {
  const b = bucketOf(ts, granularityMs);
  const cur = bucketOf(now, granularityMs);
  if (b === null) return { late: false, bucket: null };
  const age = cur - b;
  return { late: age > allowedLatenessMs, bucket: b, age };
}

// 时间窗：查询的起止要按粒度对齐，否则边界桶会算半截
export function alignWindow(from, to, granularityMs) {
  const a = bucketOf(from, granularityMs);
  const b = bucketOf(to, granularityMs);
  return { from: a, to: b, buckets: (b - a) / granularityMs + 1 };
}

// 小时/天聚合一致性复盘：统一归桶键、迟到回补窗口、修正表、顶层去重与确定性重放
export * from './reconcile.mjs';
