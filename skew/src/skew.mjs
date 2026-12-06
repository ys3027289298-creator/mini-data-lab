
// 数据倾斜：分布检测、热点识别、打散、双重聚合
export function distribution(values) {
  const m = new Map();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  const total = values.length;
  if (!total) return { entries: [], maxShare: 0, skew: 0 };
  const entries = [...m.entries()].map(([k, n]) => ({ key: k, count: n, share: n / total }))
    .sort((a, b) => b.count - a.count);
  const ideal = 1 / Math.max(1, m.size);
  return { entries, maxShare: entries[0].share, skew: entries[0].share / ideal };
}

// 热点：某个键占比超过阈值就是热点，要单独处理
export function hot(keys, { threshold = 0.3 } = {}) {
  const d = distribution(keys);
  return d.entries.filter((e) => e.share >= threshold);
}

// 打散：给热点键加随机后缀，把它分到多个分区
export function salt(key, buckets, rand = Math.random) {
  if (!(buckets > 1)) return { key: String(key), salted: false };
  const n = Math.floor(rand() * buckets);
  return { key: `${key}#${n}`, salted: true, bucket: n };
}

// 两阶段聚合：先按「键加后缀」聚合，再按「键」聚合，结果一致
export function twoStage(rows, keyFn, aggFn) {
  const stage1 = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    stage1.set(k, aggFn(stage1.get(k), r));
  }
  const stage2 = new Map();
  for (const [k, v] of stage1) {
    const base = String(k).split('#')[0];
    stage2.set(base, aggFn(stage2.get(base), v));
  }
  return [...stage2.entries()];
}

// 倾斜度：最大分区数据量除以各分区中位数，超过十倍算倾斜；十倍由任务容忍时间定出
export function skewRatio(counts) {
  if (!counts.length) return 0;
  const sorted = [...counts].sort((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  const median = (sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2;
  if (!(median > 0)) return sorted[sorted.length - 1] > 0 ? Infinity : 0;
  return sorted[sorted.length - 1] / median;
}

// 识别：按分区计数找热点分区，阈值默认十倍
export function detect(partitions, { threshold = 10 } = {}) {
  const ratio = skewRatio(partitions.map((p) => p.count));
  const hottest = [...partitions].sort((a, b) => b.count - a.count)[0];
  return { ratio, skewed: ratio > threshold, hottest: hottest?.key ?? null };
}

// 提前探测：跑之前按分区键采样计数再放大，千分之一通常够用，比例由结果稳定程度定出
export function sampleCounts(rows, keyOf, rate, rand = Math.random) {
  if (!(rate > 0)) return new Map();
  const m = new Map();
  for (const r of rows) {
    if (rand() < rate) {
      const k = keyOf(r);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
  }
  const scale = rate < 1 ? 1 / rate : 1;
  return new Map([...m].map(([k, n]) => [k, n * scale]));
}

// 探测入口：采样计数直接喂给识别，运行前发现倾斜就提前打散，不用等慢两个小时
export function preflight(rows, keyOf, { rate = 0.001, threshold = 10, rand = Math.random } = {}) {
  const counts = sampleCounts(rows, keyOf, rate, rand);
  return detect([...counts].map(([key, count]) => ({ key, count })), { threshold });
}

// 打散倍数：热点与平均值的比值，至少两桶；取小了打不散，取大了合并太贵
export function saltBuckets(hotCount, avgCount) {
  if (!(avgCount > 0)) return 1;
  return Math.max(2, Math.ceil(hotCount / avgCount));
}

// 合并开销：与打散倍数成正比，倍数翻几倍合并就贵几倍
export function mergeCost(rows, buckets) {
  return buckets > 1 ? rows * buckets : 0;
}

// 计算倾斜：数据量不大但关联匹配集巨大，打散救不了，要抽出大表那部分做广播
// 能放进内存就整体广播，放不下按可用执行内存分批，批大小由内存定出
export function broadcastBatches(rows, perRowBytes, memoryBytes) {
  if (!(perRowBytes > 0) || !(memoryBytes > 0)) return { batches: 0, fit: false };
  const capacity = Math.max(1, Math.floor(memoryBytes / perRowBytes));
  return { batches: Math.max(1, Math.ceil(rows / capacity)), fit: rows <= capacity, capacity };
}

// 处置选择：打散均匀但合并贵，单独拎出来跑简单但要维护特例
export function chooseRemedy({ hotCount, avgCount, mergeBudget }) {
  const buckets = saltBuckets(hotCount, avgCount);
  return mergeCost(hotCount, buckets) <= mergeBudget
    ? { remedy: 'salt', buckets }
    : { remedy: 'isolate', buckets: 1 };
}

// 短板效应：整体耗时由最慢分区决定，其余节点早跑完也只能等
export function partitionTiming(partitions, speed = 1) {
  const slowest = partitions.reduce((m, p) => Math.max(m, p.count / speed), 0);
  return { total: slowest, idle: partitions.reduce((s, p) => s + (slowest - p.count / speed), 0) };
}

// 动态：客户数据量每天在变，每次都要重新采样；复用上次结论的代价是偶尔整体延后一天
export function shouldResample(lastSampleAgeMs, { maxAgeMs = 24 * 3600 * 1000 } = {}) {
  return lastSampleAgeMs >= maxAgeMs;
}

// 要盯住的参数：探测比例、打散倍数、广播批次，偏差都不能超过两成
export function withinTolerance(actual, expected, tolerance = 0.2) {
  if (expected === 0) return actual === 0;
  return Math.abs(actual - expected) / Math.abs(expected) <= tolerance;
}

// 同一批数据跑两次，耗时应当在同一量级（十进制位数差不超过一）
export function sameOrderOfMagnitude(t1, t2) {
  if (!(t1 > 0) || !(t2 > 0)) return false;
  return Math.abs(Math.log10(t1) - Math.log10(t2)) <= 1;
}
