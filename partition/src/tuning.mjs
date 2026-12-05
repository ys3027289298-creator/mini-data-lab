// 分区裁剪调优模型：分区键对齐、统计刷新节奏、宽限窗口、默认分区迁移并发、
// 细/粗粒度取舍、时间范围 vs 哈希对照、查询重放确定性。
// 全部为纯函数 + 钉死的确定性夹具：不读 Date.now()/Math.random()，同输入必同输出。

export const DAY_MS = 86400000;
export const HOUR_MS = 3600000;

// 固定“当前时刻” 2026-12-06 12:00 UTC（与任务环境日期一致），保证结果可复现。
export const NOW_TS = Date.UTC(2026, 11, 6, 12, 0, 0);
export const LAST_MONTH_KEY = monthKeyOf(NOW_TS) === '202612' ? shiftMonthKey('202612', -1) : '';
export const QUERY_RANGE = monthRange(LAST_MONTH_KEY); // 上个月 [2026-11-01, 2026-12-01)

// ---------- 日历（统一 UTC 月键；生产应显式固定时区，如 Asia/Shanghai） ----------
export function monthKeyOf(ts) {
  const d = new Date(ts);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
export function monthRange(key) {
  const y = Number(key.slice(0, 4));
  const m = Number(key.slice(4, 6)); // 1..12
  return [Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1)]; // 半开 [lo, hi)
}
export function shiftMonthKey(key, delta) {
  const y = Number(key.slice(0, 4));
  const m = Number(key.slice(4, 6)) - 1;
  return monthKeyOf(Date.UTC(y, m + delta, 1));
}
export function enumerateMonthKeys(fromKey, toKey) {
  const out = [];
  let k = fromKey;
  let guard = 0;
  while (k <= toKey && guard++ < 100000) {
    out.push(k);
    k = shiftMonthKey(k, 1);
  }
  return out;
}
export function iso(ts) { return new Date(ts).toISOString(); }
export function round6(x) { return Math.round(x * 1e6) / 1e6; }

// FNV-1a 32 位哈希，与仓库 shard 模块的路由哈希同一约定。
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}
export function hashBucket(key, buckets) { return fnv1a32(key) % buckets; }

// ---------- 确定性业务夹具：月度量（行/月，含增长与季节系数） ----------
const SEASON = { 1: 0.85, 2: 0.8, 3: 0.95, 4: 0.95, 5: 1.0, 6: 1.0, 7: 1.0, 8: 1.0, 9: 1.05, 10: 1.1, 11: 1.25, 12: 1.35 };
export function monthVolume(key, { base = 900000, growth = 1.015, fromKey = '202312' } = {}) {
  const n = enumerateMonthKeys(fromKey, key).length - 1;
  return Math.round(base * Math.pow(growth, n) * (SEASON[Number(key.slice(4, 6))] ?? 1));
}
export function statsCollectSeconds(rows) { return Math.round((1 + rows / 500000) * 100) / 100; } // 粗估 ANALYZE 耗时（秒）

// ---------- 常规订单到达延迟直方图：Δ = 入库时间 - 下单时间（质量和=120000） ----------
// 三年前迁移/批量补数那批重尾行不在此分布内，走默认分区重分布管线（见 migration）。
export const LAG_HISTOGRAM = [
  { label: '0-1h', upperDays: 1 / 24, count: 84000 },
  { label: '1-6h', upperDays: 6 / 24, count: 18000 },
  { label: '6-24h', upperDays: 1, count: 9600 },
  { label: '1-2d', upperDays: 2, count: 4800 },
  { label: '2-3d', upperDays: 3, count: 1800 },
  { label: '3-7d', upperDays: 7, count: 1200 },
  { label: '7-14d', upperDays: 14, count: 480 },
  { label: '14-30d', upperDays: 30, count: 120 },
];
export const LAG_TOTAL = LAG_HISTOGRAM.reduce((s, b) => s + b.count, 0);
export function cdfAtDays(x) {
  let acc = 0;
  let lo = 0;
  for (const b of LAG_HISTOGRAM) {
    const hi = b.upperDays;
    if (x >= hi) acc += b.count;
    else if (x > lo) { acc += b.count * ((x - lo) / (hi - lo)); break; }
    lo = hi;
  }
  return acc / LAG_TOTAL;
}
export function lagPercentile(p) {
  const rank = p * LAG_TOTAL;
  let acc = 0;
  let lo = 0;
  for (const b of LAG_HISTOGRAM) {
    if (acc + b.count >= rank) {
      const frac = (rank - acc) / b.count;
      return round6(lo + frac * (b.upperDays - lo));
    }
    acc += b.count;
    lo = b.upperDays;
  }
  return LAG_HISTOGRAM[LAG_HISTOGRAM.length - 1].upperDays;
}
// 宽限窗口：取满足覆盖率目标的最小整数天（默认盖 99.5% 常规迟到，对应 P99.5≈7d）。
export function computeGraceDays({ coverage = 0.995 } = {}) {
  for (let d = 1; d <= 60; d++) if (cdfAtDays(d) + 1e-12 >= coverage) return d;
  return 60;
}
// 宽限分区范围：最近一个已结束月份的末尾 G 天（迟到数据在月界附近的缓冲带）。
export function graceRangeFor(graceDays, nowTs = NOW_TS) {
  const hi = monthRange(monthKeyOf(nowTs))[0]; // 本月 1 日 = 上月结束
  const lo = hi - graceDays * DAY_MS;
  return { lo, hi, loIso: iso(lo), hiIso: iso(hi), loKey: monthKeyOf(lo) + String(new Date(lo).getUTCDate()).padStart(2, '0'), hiKey: monthKeyOf(hi) + '01' };
}

// ---------- 统计信息刷新节奏：频率由新分区创建频率定出 ----------
export function computeRefreshCadence({ creationPeriodDays = 30, refreshesPerCreationCycle = 30, newestRows = monthVolume('202612') } = {}) {
  const intervalHours = (creationPeriodDays * 24) / refreshesPerCreationCycle; // 30*24/30 = 24h
  return {
    creationPeriodDays,
    creationRatePerDay: round6(1 / creationPeriodDays), // 每月 1 个新分区
    refreshesPerCreationCycle,
    intervalHours: round6(intervalHours),
    intervalMinutes: Math.round(intervalHours * 60), // 1440
    scheduledPerDay: round6(24 / intervalHours),
    creationFloorIntervalHours: creationPeriodDays * 24, // 只在每个新分区建时采一次 = 720h（下限）
    eventDrivenCollect: true, // 建分区即自动 ANALYZE/采集
    collectSecondsPerNewPartition: statsCollectSeconds(newestRows),
  };
}

// ---------- 默认分区历史迁移：并发数 = 迁移行数 × 每行重写耗时 ÷ 可用维护窗口 ----------
export const MIGRATION_FIXTURE = { rows: 48_000_000, perRowRewriteSeconds: 0.005, windowHours: 8 };
export function migrationConcurrency({ rows, perRowRewriteSeconds, windowHours } = MIGRATION_FIXTURE) {
  const windowSeconds = windowHours * 3600;
  const workSeconds = rows * perRowRewriteSeconds;
  const raw = workSeconds / windowSeconds;
  const requiredConcurrency = Math.max(1, Math.ceil(raw));
  const finishHoursAt = (c) => workSeconds / c / 3600;
  return {
    rows, perRowRewriteSeconds, windowHours, windowSeconds,
    workSeconds: round6(workSeconds), workHours: round6(workSeconds / 3600),
    rawConcurrency: round6(raw), requiredConcurrency,
    finishHoursWithRequired: round6(finishHoursAt(requiredConcurrency)),
    finishHoursWithOneLess: requiredConcurrency > 1 ? round6(finishHoursAt(requiredConcurrency - 1)) : null,
    withinWindow: finishHoursAt(requiredConcurrency) <= windowHours,
    formula: 'C = ceil(迁移行数 × 每行重写耗时 / 维护窗口秒数)',
  };
}
// 迁移按分区规则重分布：默认分区里的队列按历史月业务键切片。
// 月度权重取确定性的增长+季节分布；切片行数用最大余数法把迁移清单总量 M 精确分完（总和恒等于 M）。
export function redistributionPlan(totalRows = MIGRATION_FIXTURE.rows) {
  const keys = enumerateMonthKeys('202001', '202311'); // 三年前迁移的历史订单跨度（47 个月）
  const weights = keys.map((k) => monthVolume(k, { base: 520000, growth: 1.01, fromKey: '202001' }));
  const wsum = weights.reduce((s, w) => s + w, 0);
  const exact = weights.map((w) => (w / wsum) * totalRows);
  const alloc = exact.map((x) => Math.floor(x));
  let remainder = totalRows - alloc.reduce((s, n) => s + n, 0);
  const byFraction = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac);
  for (let n = 0; n < remainder; n++) alloc[byFraction[n % byFraction.length].i]++;
  const moves = keys.map((k, i) => ({ partition: `p_${k}`, rows: alloc[i], weight: weights[i] }));
  return { targetMonths: keys.length, moves, totalRows: moves.reduce((s, m) => s + m.rows, 0), defaultAfter: 0 };
}

// ---------- 分区目录与纯裁剪规划器（重放确定性的核心） ----------
// 分区描述：{ name, kind:'month'|'default'|'grace', range:[lo,hi]|null, rangeKnown, rows }
export function asIsCatalog() {
  const monthly = enumerateMonthKeys('202312', '202611').map((k) => ({
    name: `p_${k}`, kind: 'month', range: monthRange(k), rangeKnown: true, rows: monthVolume(k),
  }));
  // 动态新建的当月分区：已建但元数据/统计未收集，优化器不知道其范围 → 保守纳入。
  const current = { name: 'p_202612', kind: 'month', range: monthRange('202612'), rangeKnown: false, rows: null };
  const def = { name: 'p_default', kind: 'default', range: null, rangeKnown: true, rows: MIGRATION_FIXTURE.rows };
  return { keyField: 'create_time', partitions: [...monthly, current, def] };
}
export function recommendedCatalog(graceDays) {
  const monthly = enumerateMonthKeys('202312', '202612').map((k) => ({
    name: `p_${k}`, kind: 'month', range: monthRange(k), rangeKnown: true,
    rows: k === '202612' ? Math.round(monthVolume('202612') * 5.5 / 31) : monthVolume(k),
  }));
  const g = graceRangeFor(graceDays);
  const grace = { name: 'p_grace', kind: 'grace', range: [g.lo, g.hi], rangeKnown: true, rows: Math.round(monthVolume('202611') * 0.005) };
  // 迁移重分布 + 校验后默认分区已删除（不再保留无界兜底；越界数据进有界 p_grace 并告警）。
  return { keyField: 'order_time', partitions: [...monthly, grace] };
}
// 纯函数：同 catalog + 同 predicates 必得同样的扫描集合（名字排序，与遍历顺序无关）。
export function planScan({ catalog, partitionKey, predicates = [] }) {
  const keyRanges = predicates
    .filter((p) => p.field === partitionKey && Number.isFinite(p.from) && Number.isFinite(p.to))
    .map((p) => [Math.min(p.from, p.to), Math.max(p.from, p.to)]);
  const aligned = keyRanges.length > 0;
  const qLo = aligned ? Math.max(...keyRanges.map((r) => r[0])) : null;
  const qHi = aligned ? Math.min(...keyRanges.map((r) => r[1])) : null;
  const scanned = [];
  const pruned = [];
  const reasons = {};
  for (const p of catalog.partitions) {
    let reason;
    let keep;
    if (!aligned) { keep = true; reason = 'partition-key-not-in-predicate'; }
    else if (p.kind === 'default' || p.range == null) { keep = true; reason = 'catch-all-unbounded'; }
    else if (p.rangeKnown === false) { keep = true; reason = 'range-unknown-conservative'; }
    else {
      const [rLo, rHi] = p.range;
      const disjoint = rHi <= qLo || rLo >= qHi; // 半开区间
      keep = !disjoint;
      reason = keep ? 'range-overlap' : 'disjoint';
    }
    reasons[p.name] = reason;
    (keep ? scanned : pruned).push({ name: p.name, reason, rows: p.rows });
  }
  const scannedNames = scanned.map((s) => s.name).sort();
  const prunedNames = pruned.map((s) => s.name).sort();
  const total = catalog.partitions.length;
  const scannedRows = scanned.reduce((s, x) => s + (x.rows ?? 0), 0);
  return {
    partitionKey, aligned,
    scannedNames, prunedNames,
    scannedCount: scannedNames.length, prunedCount: prunedNames.length, totalPartitions: total,
    pruningRate: round6(prunedNames.length / total),
    scannedRows,
    reasons,
  };
}
export function incidentConfigs(graceDays = computeGraceDays()) {
  const q = { from: QUERY_RANGE[0], to: QUERY_RANGE[1] };
  const asIs = asIsCatalog();
  const rec = recommendedCatalog(graceDays);
  const c0 = planScan({ catalog: asIs, partitionKey: 'create_time', predicates: [{ field: 'order_time', ...q }] });
  const c1 = planScan({
    catalog: asIs, partitionKey: 'create_time',
    predicates: [{ field: 'order_time', ...q }, { field: 'create_time', ...q }], // 临时双条件：按下单月同口径带创建时间
  });
  const c2 = planScan({ catalog: rec, partitionKey: 'order_time', predicates: [{ field: 'order_time', ...q }] });
  return [
    { id: 'C0-legacy-key-mismatch', title: '现状：键=create_time，查询只过滤 order_time', plan: c0 },
    { id: 'C1-dual-predicate', title: '临时：同时带 order_time 与 create_time', plan: c1 },
    { id: 'C2-recommended-order-key', title: '目标：键改为 order_time + 统计就绪 + 宽限分区 + 迁移完成', plan: c2 },
  ];
}

// ---------- 细/粗粒度取舍 ----------
const HORIZON_DAYS = Math.round((monthRange('202612')[0] - monthRange('202312')[0]) / DAY_MS); // 2023-12-01→2026-12-01 = 1096 天（含 2024 闰日）
export function granularityTradeoff({ maxPartitions = 1000, maxOverScan = 1.2 } = {}) {
  const rows = [
    { unit: 'day', granDays: 1, partitions: HORIZON_DAYS, scanLastMonth: 30, overScanFactor: 1.0, metaKB: HORIZON_DAYS * 8 },
    { unit: 'week', granDays: 7, partitions: Math.ceil(HORIZON_DAYS / 7), scanLastMonth: 5, overScanFactor: round6((5 * 7) / 30), metaKB: Math.ceil(HORIZON_DAYS / 7) * 8 },
    { unit: 'month', granDays: 30, partitions: 36, scanLastMonth: 1, overScanFactor: 1.0, metaKB: 36 * 8 },
    { unit: 'quarter', granDays: 92, partitions: 12, scanLastMonth: 1, overScanFactor: round6(92 / 30), metaKB: 12 * 8 },
    { unit: 'year', granDays: 365, partitions: 3, scanLastMonth: 1, overScanFactor: round6(365 / 30), metaKB: 3 * 8 },
  ].map((r) => ({ ...r, tooMany: r.partitions > maxPartitions }));
  // 规则：分区数不超上限、上月查询行放大不超过容忍度，取其中最粗（元数据最少）的粒度。
  const eligible = rows.filter((r) => r.partitions <= maxPartitions && r.overScanFactor <= maxOverScan);
  const recommended = eligible.sort((a, b) => b.granDays - a.granDays)[0]?.unit ?? 'month';
  return { horizonDays: HORIZON_DAYS, maxPartitions, maxOverScan, rows, recommended };
}

// ---------- 时间范围 vs 哈希：各算裁剪率与热点程度，按两项排序 ----------
export const HASH_BUCKETS = 16;
export const COMPARISON_WORKLOAD = [
  { id: 'last-month', scannedRange: 1, weight: 0.60 },
  { id: 'last-quarter', scannedRange: 3, weight: 0.20 },
  { id: 'last-year', scannedRange: 12, weight: 0.15 },
  { id: 'one-day', scannedRange: 1, weight: 0.05 },
];
export function hashIdSample(n = 160000) {
  return Array.from({ length: n }, (_, i) => `ORD2026${String(i).padStart(9, '0')}`);
}
export function hashHotspot(ids = hashIdSample(), buckets = HASH_BUCKETS) {
  const counts = new Array(buckets).fill(0);
  for (const id of ids) counts[hashBucket(id, buckets)]++;
  const total = ids.length;
  const shares = counts.map((c) => round6(c / total));
  const maxShare = Math.max(...shares);
  return { buckets, sampleSize: total, counts, shares, maxShare: round6(maxShare), skewRatio: round6(maxShare / (1 / buckets)), topBucket: shares.indexOf(maxShare) };
}
// 给定裁剪权重的核心打分（不含稳健性表，避免递归）。
export function comparisonAt(pruningWeight = 0.7) {
  const K_RANGE = 36; // 近三年按月
  const weightedPruningRange = round6(COMPARISON_WORKLOAD.reduce((s, q) => s + q.weight * (1 - q.scannedRange / K_RANGE), 0));
  const range = {
    scheme: 'time-range-monthly', partitions: K_RANGE,
    pruningRateLastMonth: round6(1 - 1 / K_RANGE),
    weightedPruningRate: weightedPruningRange,
    // 写入热点：任一时刻新写入全部落在当前开放的那一个月分区 → 单分区写占比 1.0。
    hotspotDegree: 1.0, maxWriteShare: 1.0, writeSkewRatio: K_RANGE,
  };
  const hh = hashHotspot();
  const hash = {
    scheme: `hash-${HASH_BUCKETS}-on-order-id`, partitions: HASH_BUCKETS,
    // 范围谓词在 order_time 上，哈希键是 order_id，无法映射桶 → 范围查询扫全部桶。
    pruningRateLastMonth: 0, weightedPruningRate: 0,
    hotspotDegree: hh.maxShare, maxWriteShare: hh.maxShare, writeSkewRatio: hh.skewRatio,
    hashDistribution: hh,
  };
  const balance = (m) => 1 - m.hotspotDegree;
  const wBalance = round6(1 - pruningWeight);
  const score = (m) => round6(pruningWeight * m.weightedPruningRate + wBalance * balance(m));
  const ranking = [range, hash].map((m) => ({ scheme: m.scheme, pruningRate: m.weightedPruningRate, hotspotDegree: m.hotspotDegree, score: score(m) }))
    .sort((a, b) => b.score - a.score);
  // 结论翻转的裁剪权重临界点：w*P_r = (1-w)*B_h（范围的均衡项为 0）。
  const crossoverPruningWeight = round6(balance(hash) / (range.weightedPruningRate + balance(hash)));
  return { pruningWeight, wBalance, range, hash, ranking, winner: ranking[0].scheme, crossoverPruningWeight };
}
export function compareOrganizations({ pruningWeight = 0.7 } = {}) {
  const core = comparisonAt(pruningWeight);
  return {
    workload: COMPARISON_WORKLOAD,
    weights: { pruning: core.pruningWeight, balance: core.wBalance },
    ...core,
    robustToWeights: [0.5, 0.6, 0.7, 0.8, 0.9].map((w) => ({ w, winner: comparisonAt(w).winner.startsWith('time-range') ? 'range' : 'hash' })),
  };
}

// ---------- ±20% 稳健性：三个结论在输入扰动下不越两成、选择不翻转 ----------
export function sensitivity() {
  const cadence = computeRefreshCadence({ creationPeriodDays: 30, refreshesPerCreationCycle: 30 });
  const lowCadence = computeRefreshCadence({ creationPeriodDays: 24, refreshesPerCreationCycle: 30 }).intervalHours;
  const highCadence = computeRefreshCadence({ creationPeriodDays: 36, refreshesPerCreationCycle: 30 }).intervalHours;
  const migLow = migrationConcurrency({ rows: MIGRATION_FIXTURE.rows * 0.8, perRowRewriteSeconds: MIGRATION_FIXTURE.perRowRewriteSeconds * 0.8, windowHours: MIGRATION_FIXTURE.windowHours * 1.2 });
  const migHigh = migrationConcurrency({ rows: MIGRATION_FIXTURE.rows * 1.2, perRowRewriteSeconds: MIGRATION_FIXTURE.perRowRewriteSeconds * 1.2, windowHours: MIGRATION_FIXTURE.windowHours * 0.8 });
  const gracePoint = computeGraceDays();
  return {
    partitionKey: { point: 'order_time', robust: true, crossoverPruningWeight: compareOrganizations().crossoverPruningWeight, assumedPruningWeight: 0.7, weightBand: [0.56, 0.84] },
    statsRefresh: { pointIntervalHours: cadence.intervalHours, band20pct: [round6(cadence.intervalHours * 0.8), round6(cadence.intervalHours * 1.2)], perturbedCreationBandHours: [lowCadence, highCadence], within20pct: lowCadence >= cadence.intervalHours * 0.8 - 1e-9 && highCadence <= cadence.intervalHours * 1.2 + 1e-9 },
    gracePartition: { pointDays: gracePoint, band20pct: [Math.round(gracePoint * 0.8), Math.round(gracePoint * 1.2)], p99LagDays: lagPercentile(0.99), p995LagDays: lagPercentile(0.995), coverageAtPoint: round6(cdfAtDays(gracePoint)) },
    migrationConcurrency: { point: migrationConcurrency().requiredConcurrency, perturbationBand: [migLow.requiredConcurrency, migHigh.requiredConcurrency] },
  };
}

// ---------- 汇总：机器可读结果（demo --write 落盘，verify.mjs 比对） ----------
export function buildResults() {
  const graceDays = computeGraceDays();
  const cadence = computeRefreshCadence();
  const migration = migrationConcurrency();
  const redistribution = redistributionPlan();
  const granularity = granularityTradeoff();
  const comparison = compareOrganizations();
  const configs = incidentConfigs(graceDays);
  const recommended = configs[2].plan;
  const replay = {
    runs: 2,
    runA: planScan({ catalog: recommendedCatalog(graceDays), partitionKey: 'order_time', predicates: [{ field: 'order_time', from: QUERY_RANGE[0], to: QUERY_RANGE[1] }] }).scannedNames,
    runB: planScan({ catalog: recommendedCatalog(graceDays), partitionKey: 'order_time', predicates: [{ field: 'order_time', from: QUERY_RANGE[0], to: QUERY_RANGE[1] }] }).scannedNames,
  };
  replay.identical = JSON.stringify(replay.runA) === JSON.stringify(replay.runB);
  replay.canonicalScanJson = JSON.stringify({ query: LAST_MONTH_KEY, scanned: replay.runA });
  replay.fingerprint = fnv1a32(replay.canonicalScanJson).toString(16).padStart(8, '0');
  const grace = graceRangeFor(graceDays);
  return {
    schemaVersion: 1,
    deterministic: true,
    fixedNow: { ts: NOW_TS, iso: iso(NOW_TS), lastMonthKey: LAST_MONTH_KEY, queryRange: { from: QUERY_RANGE[0], to: QUERY_RANGE[1], fromIso: iso(QUERY_RANGE[0]), toIso: iso(QUERY_RANGE[1]) } },
    headline: {
      partitionKey: { chosen: 'order_time', field: 'order_time', queryField: 'order_time', aligned: true, legacyKey: 'create_time', canonicalScanSet: recommended.scannedNames, canonicalScanCount: recommended.scannedCount, totalPartitions: recommended.totalPartitions, pruningRate: recommended.pruningRate },
      statsRefresh: cadence,
      gracePartition: { windowDays: graceDays, targetCoverage: 0.995, coverage: round6(cdfAtDays(graceDays)), p99LagDays: lagPercentile(0.99), p995LagDays: lagPercentile(0.995), range: { lo: grace.lo, hi: grace.hi, loIso: grace.loIso, hiIso: grace.hiIso, loKey: grace.loKey, hiKey: grace.hiKey } },
    },
    incidentConfigs: configs.map((c) => ({ id: c.id, title: c.title, scannedCount: c.plan.scannedCount, prunedCount: c.plan.prunedCount, totalPartitions: c.plan.totalPartitions, pruningRate: c.plan.pruningRate, scannedNames: c.plan.scannedNames, scannedRows: c.plan.scannedRows, reasons: c.plan.reasons })),
    migration: { ...migration, redistributionTargetMonths: redistribution.targetMonths, redistributionRows: redistribution.totalRows, redistributionMoves: redistribution.moves },
    granularity,
    strategyComparison: comparison,
    sensitivity: sensitivity(),
    replay,
  };
}

// 人类可读摘要（demo 与 artifacts/partition-results.txt 共用）。
export function renderTextReport(r = buildResults()) {
  const h = r.headline;
  const lines = [];
  lines.push('订单表分区裁剪调优 —— 确定性复盘结果');
  lines.push(`固定当前时刻 ${r.fixedNow.iso}；查询上个月 ${r.fixedNow.lastMonthKey} [${r.fixedNow.queryRange.fromIso}, ${r.fixedNow.queryRange.toIso})`);
  lines.push('');
  lines.push('三个结论：');
  lines.push(`  1) 分区键选择：${h.partitionKey.chosen}（下单/业务时间），与主查询条件对齐；目标方案扫描集合 ${JSON.stringify(h.partitionKey.canonicalScanSet)}（${h.partitionKey.canonicalScanCount}/${h.partitionKey.totalPartitions}，裁剪率 ${(h.partitionKey.pruningRate * 100).toFixed(1)}%）。现状 create_time 键 + order_time 条件裁剪率 0。`);
  lines.push(`  2) 统计刷新：建分区即自动采集（约 ${h.statsRefresh.collectSecondsPerNewPartition}s/分区）+ 定时每 ${h.statsRefresh.intervalHours}h（${h.statsRefresh.intervalMinutes}min，每创建周期 ${h.statsRefresh.refreshesPerCreationCycle} 次）。`);
  lines.push(`  3) 宽限分区范围：${h.gracePartition.windowDays} 天滚动带 [${h.gracePartition.range.loIso}, ${h.gracePartition.range.hiIso})；覆盖率 ${(h.gracePartition.coverage * 100).toFixed(1)}%，P99 迟到 ${h.gracePartition.p99LagDays}d / P99.5 ${h.gracePartition.p995LagDays}d。`);
  lines.push('');
  lines.push('三种配置的裁剪结果：');
  for (const c of r.incidentConfigs) lines.push(`  ${c.id}: 扫 ${c.scannedCount}/${c.totalPartitions} 分区，裁剪率 ${(c.pruningRate * 100).toFixed(1)}%，集合=${JSON.stringify(c.scannedNames)}`);
  lines.push('');
  const m = r.migration;
  lines.push(`默认分区迁移并发：M=${m.rows} 行 × ${m.perRowRewriteSeconds}s/行 / ${m.windowHours}h 窗口 => 单工 ${m.workHours}h，原始并发 ${m.rawConcurrency} => 需要 ${m.requiredConcurrency} worker（${m.requiredConcurrency - 1} worker 需 ${m.finishHoursWithOneLess}h 超时，${m.requiredConcurrency} worker 需 ${m.finishHoursWithRequired}h）。`);
  lines.push(`重分布切片：${m.redistributionTargetMonths} 个历史月分区，合计 ${m.redistributionRows} 行。`);
  lines.push('');
  lines.push('粒度取舍（近三年）：');
  for (const g of r.granularity.rows) lines.push(`  ${g.unit.padEnd(7)} K=${String(g.partitions).padStart(4)} 上月扫 ${g.scanLastMonth} 桶 行放大 ${g.overScanFactor} 元数据 ${g.metaKB}KB${g.tooMany ? ' 超 maxPartitions 告警' : ''}`);
  lines.push(`  推荐粒度：${r.granularity.recommended}`);
  lines.push('');
  const s = r.strategyComparison;
  lines.push(`组织方式对照（裁剪率 / 热点程度）：时间范围 加权裁剪率 ${s.range.weightedPruningRate}，热点 maxWriteShare=${s.range.hotspotDegree}；哈希 ${s.hash.scheme} 裁剪率 ${s.hash.weightedPruningRate}，热点 maxShare=${s.hash.hotspotDegree}（skewRatio=${s.hash.writeSkewRatio}）。`);
  lines.push(`加权排序（裁剪权重 ${s.weights.pruning}）：${s.ranking.map((x) => `${x.scheme}=${x.score}`).join(' > ')}；选中：${s.winner}；翻转临界裁剪权重=${s.crossoverPruningWeight}。`);
  lines.push('');
  lines.push(`重放确定性：两次扫描集合一致=${r.replay.identical}，指纹=${r.replay.fingerprint}，canonical=${r.replay.canonicalScanJson}`);
  lines.push(`±20% 稳健性：刷新区间扰动带 ${JSON.stringify(r.sensitivity.statsRefresh.perturbedCreationBandHours)}h（点值 ${r.sensitivity.statsRefresh.pointIntervalHours}h，在两成带内=${r.sensitivity.statsRefresh.within20pct}）；宽限天数带 ${JSON.stringify(r.sensitivity.gracePartition.band20pct)}；迁移并发扰动带 ${JSON.stringify(r.sensitivity.migrationConcurrency.perturbationBand)}。`);
  return lines.join('\n');
}
