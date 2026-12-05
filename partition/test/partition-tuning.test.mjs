
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPartitions, tooMany,
  NOW_TS, QUERY_RANGE, LAST_MONTH_KEY, DAY_MS,
  monthKeyOf, monthRange, shiftMonthKey,
  computeGraceDays, graceRangeFor, lagPercentile, cdfAtDays, LAG_TOTAL,
  computeRefreshCadence, migrationConcurrency, redistributionPlan,
  asIsCatalog, recommendedCatalog, planScan, incidentConfigs,
  granularityTradeoff, compareOrganizations, comparisonAt, sensitivity,
  buildResults, hashBucket, fnv1a32, HASH_BUCKETS,
} from '../src/partition.mjs';

const NOV_START = Date.UTC(2026, 10, 1);
const DEC_START = Date.UTC(2026, 11, 1);

test('固定时间锚点：上个月是 202611，区间为 11 月整月', () => {
  assert.equal(new Date(NOW_TS).toISOString(), '2026-12-06T12:00:00.000Z');
  assert.equal(LAST_MONTH_KEY, '202611');
  assert.deepEqual(QUERY_RANGE, [NOV_START, DEC_START]);
  assert.equal(monthKeyOf(NOV_START), '202611');
  assert.deepEqual(monthRange('202611'), [NOV_START, DEC_START]);
  assert.equal(shiftMonthKey('202611', 1), '202612');
  assert.equal(shiftMonthKey('202601', -1), '202512');
});

test('原有 createPartitions / tooMany API 不受扩展影响', () => {
  const p = createPartitions({ unit: 'month' });
  assert.equal(p.nameFor(Date.UTC(2026, 0, 15)), 'p_202601');
  assert.equal(tooMany(2000, { max: 1000 }).tooMany, true);
});

test('宽限分区：99.5% 覆盖对应 7 天，P99=5d / P99.5=7d', () => {
  assert.equal(LAG_TOTAL, 120000);
  assert.equal(computeGraceDays(), 7);
  assert.ok(Math.abs(cdfAtDays(7) - 0.995) < 1e-9);
  assert.ok(cdfAtDays(6) < 0.995); // 6 天只盖 99.25%，不够
  assert.equal(lagPercentile(0.99), 5);
  assert.equal(lagPercentile(0.995), 7);
  const g = graceRangeFor(7);
  assert.equal(g.lo, DEC_START - 7 * DAY_MS); // 2026-11-24
  assert.equal(g.hi, DEC_START);             // 2026-12-01
  assert.equal(g.loKey, '20261124');
  assert.equal(g.hiKey, '20261201');
  assert.equal(g.loIso, '2026-11-24T00:00:00.000Z');
});

test('统计刷新节奏：每日 1440 分钟 + 建分区即采集，频率随月创建周期定出', () => {
  const c = computeRefreshCadence();
  assert.equal(c.creationPeriodDays, 30);
  assert.equal(c.creationRatePerDay, 0.033333);
  assert.equal(c.refreshesPerCreationCycle, 30);
  assert.equal(c.intervalHours, 24);
  assert.equal(c.intervalMinutes, 1440);
  assert.equal(c.creationFloorIntervalHours, 720); // 只靠建时采集 = 每 30 天一次的下限
  assert.equal(c.eventDrivenCollect, true);
  assert.ok(c.collectSecondsPerNewPartition > 4 && c.collectSecondsPerNewPartition < 6);
  // 新分区创建频率 ±20%（24~36 天）时，30 次/周期的定时刷新落在 19.2~28.8h，即 24h 的两成带内
  const low = computeRefreshCadence({ creationPeriodDays: 24 }).intervalHours;
  const high = computeRefreshCadence({ creationPeriodDays: 36 }).intervalHours;
  assert.equal(low, 19.2);
  assert.equal(high, 28.8);
});

test('迁移并发公式：4800 万行 × 5ms / 8h => 原始 8.333，需要 9 worker', () => {
  const m = migrationConcurrency();
  assert.equal(m.rows, 48000000);
  assert.equal(m.workSeconds, 240000);
  assert.equal(m.rawConcurrency, 8.333333);
  assert.equal(m.requiredConcurrency, 9);
  assert.equal(m.withinWindow, true);
  assert.ok(Math.abs(m.finishHoursWithRequired - 7.407407) < 1e-6);
  assert.ok(Math.abs(m.finishHoursWithOneLess - 8.333333) < 1e-6); // 8 worker 超时
  assert.ok(m.finishHoursWithOneLess > m.windowHours);
  const tight = migrationConcurrency({ rows: 48000000, perRowRewriteSeconds: 0.005, windowHours: 4 });
  assert.equal(tight.rawConcurrency, 16.666667);
  assert.equal(tight.requiredConcurrency, 17);
});

test('重分布切片按月度规则分配且总量精确等于迁移清单 4800 万', () => {
  const plan = redistributionPlan();
  assert.equal(plan.targetMonths, 47); // 202001..202311
  assert.equal(plan.moves.length, 47);
  assert.equal(plan.totalRows, 48000000);
  assert.ok(plan.moves.every((m) => Number.isInteger(m.rows) && m.rows > 0));
  assert.equal(plan.moves[0].partition, 'p_202001');
  assert.equal(plan.moves[46].partition, 'p_202311');
});

test('C0 现状：键与谓词字段不一致 => 38 个分区全扫，裁剪率 0', () => {
  const c0 = incidentConfigs()[0].plan;
  assert.equal(c0.aligned, false);
  assert.equal(c0.scannedCount, 38);
  assert.equal(c0.prunedCount, 0);
  assert.equal(c0.pruningRate, 0);
  assert.ok(c0.scannedNames.includes('p_default'));
  assert.ok(c0.scannedNames.includes('p_202612')); // 新建无统计分区也保守纳入
  assert.ok(c0.scannedNames.includes('p_202312'));
  // 键与谓词字段不一致时，裁剪根本无法映射，所有分区（含 default/新分区）同一原因全扫
  assert.equal(c0.reasons['p_default'], 'partition-key-not-in-predicate');
  assert.equal(c0.reasons['p_202612'], 'partition-key-not-in-predicate');
  assert.equal(c0.reasons['p_202611'], 'partition-key-not-in-predicate');
});

test('C1 双条件：裁剪到 3 个分区（上月 + 无统计新当月 + 默认分区）', () => {
  const c1 = incidentConfigs()[1].plan;
  assert.equal(c1.aligned, true);
  assert.deepEqual(c1.scannedNames, ['p_202611', 'p_202612', 'p_default']);
  assert.equal(c1.scannedCount, 3);
  assert.equal(c1.prunedCount, 35);
  assert.equal(c1.pruningRate, 0.921053);
  assert.equal(c1.reasons['p_202612'], 'range-unknown-conservative');
  assert.equal(c1.reasons['p_default'], 'catch-all-unbounded');
  assert.equal(c1.reasons['p_202610'], 'disjoint');
});

test('C2 目标：order_time 键精确映射上月，扫描 p_202611 + 有界 p_grace', () => {
  const c2 = incidentConfigs()[2].plan;
  assert.equal(c2.partitionKey, 'order_time');
  assert.deepEqual(c2.scannedNames, ['p_202611', 'p_grace']);
  assert.equal(c2.scannedCount, 2);
  assert.equal(c2.prunedCount, 36);
  assert.equal(c2.pruningRate, 0.947368);
  assert.equal(c2.reasons['p_202611'], 'range-overlap');
  assert.equal(c2.reasons['p_202612'], 'disjoint'); // 半开边界 Dec1 不与 [Nov1,Dec1) 相交
  assert.equal(c2.reasons['p_grace'], 'range-overlap');
  assert.ok(!c2.scannedNames.includes('p_default')); // 默认分区已随迁移删除
});

test('规划器是纯函数：同一查询重放两次给出完全相同的扫描分区集合', () => {
  const pred = [{ field: 'order_time', from: QUERY_RANGE[0], to: QUERY_RANGE[1] }];
  const run = () => planScan({ catalog: recommendedCatalog(7), partitionKey: 'order_time', predicates: pred });
  const a = run();
  const b = run();
  assert.deepEqual(b.scannedNames, a.scannedNames);
  assert.deepEqual(b.scannedNames, ['p_202611', 'p_grace']);
  // 换一种分区构造顺序，排序后的集合仍一致（集合与遍历顺序无关）
  const shuffled = { keyField: 'order_time', partitions: [...recommendedCatalog(7).partitions].reverse() };
  const c = planScan({ catalog: shuffled, partitionKey: 'order_time', predicates: pred });
  assert.deepEqual(c.scannedNames, a.scannedNames);
});

test('规划器边界：已知不相交裁剪、未知范围保守保留、无键谓词全扫', () => {
  const catalog = { keyField: 't', partitions: [
    { name: 'a', kind: 'month', range: [0, 100], rangeKnown: true, rows: 1 },
    { name: 'b', kind: 'month', range: [100, 200], rangeKnown: true, rows: 1 },
    { name: 'u', kind: 'month', range: [200, 300], rangeKnown: false, rows: null },
    { name: 'd', kind: 'default', range: null, rangeKnown: true, rows: 9 },
  ] };
  const plan = planScan({ catalog, partitionKey: 't', predicates: [{ field: 't', from: 100, to: 200 }] });
  assert.deepEqual(plan.scannedNames, ['b', 'd', 'u']); // b 相交；u 未知保守；d 无界兜底
  assert.deepEqual(plan.prunedNames, ['a']);
  const noKey = planScan({ catalog, partitionKey: 't', predicates: [{ field: 'other', from: 0, to: 10 }] });
  assert.equal(noKey.scannedCount, 4);
});

test('粒度取舍：月是满足裁剪精度与元数据上限的最粗粒度，日超 1000 上限', () => {
  const g = granularityTradeoff();
  assert.equal(g.horizonDays, 1096);
  const day = g.rows.find((r) => r.unit === 'day');
  const week = g.rows.find((r) => r.unit === 'week');
  const month = g.rows.find((r) => r.unit === 'month');
  const quarter = g.rows.find((r) => r.unit === 'quarter');
  assert.equal(day.partitions, 1096);
  assert.equal(day.tooMany, true); // 与 tooMany 默认 max=1000 联动
  assert.equal(week.partitions, 157);
  assert.equal(month.partitions, 36);
  assert.equal(month.scanLastMonth, 1);
  assert.equal(month.overScanFactor, 1);
  assert.ok(quarter.overScanFactor > 3); // 季度桶扫 3 倍行
  assert.equal(g.recommended, 'month');
});

test('范围 vs 哈希：范围裁剪率 91.5%（上月 97.2%）且热点集中；哈希裁剪率 0 但均匀', () => {
  const c = compareOrganizations();
  assert.equal(c.range.pruningRateLastMonth, 0.972222);
  assert.equal(c.range.weightedPruningRate, 0.915278);
  assert.equal(c.range.hotspotDegree, 1); // 当前月单分区承接全部写入
  assert.equal(c.hash.partitions, HASH_BUCKETS);
  assert.equal(c.hash.weightedPruningRate, 0); // order_time 范围谓词无法映射 order_id 哈希桶
  assert.equal(c.hash.hotspotDegree, 0.062725); // 16 桶实测最大占比，接近理想 1/16=0.0625
  assert.ok(c.hash.writeSkewRatio < 1.01);
  assert.equal(c.hash.hashDistribution.counts.reduce((s, n) => s + n, 0), 160000);
  assert.equal(c.winner, 'time-range-monthly');
  assert.deepEqual(c.ranking[0].scheme, 'time-range-monthly');
  assert.ok(Math.abs(c.crossoverPruningWeight - 0.505937) < 1e-6);
  // 权重稳健性：裁剪权重 0.6/0.7/0.8/0.9 都选范围；0.5 低于翻转临界点才选哈希
  assert.equal(c.robustToWeights.find((x) => x.w === 0.7).winner, 'range');
  assert.equal(c.robustToWeights.find((x) => x.w === 0.6).winner, 'range');
  assert.equal(c.robustToWeights.find((x) => x.w === 0.5).winner, 'hash');
  assert.equal(comparisonAt(0.9).winner, 'time-range-monthly');
});

test('哈希函数确定性且与仓库 FNV 约定一致', () => {
  assert.equal(hashBucket('ORD2026000000000', 16), hashBucket('ORD2026000000000', 16));
  assert.ok(Number.isInteger(hashBucket('x', 16)));
  assert.ok(hashBucket('x', 16) >= 0 && hashBucket('x', 16) < 16);
  assert.equal(fnv1a32(''), 0x811c9dc5 >>> 0); // 空串返回 FNV 偏移基值
});

test('±20% 稳健性结论：三个选择不翻转，数值带覆盖点值两成', () => {
  const s = sensitivity();
  assert.equal(s.partitionKey.point, 'order_time');
  assert.ok(s.partitionKey.assumedPruningWeight > s.partitionKey.crossoverPruningWeight);
  assert.equal(s.statsRefresh.pointIntervalHours, 24);
  assert.deepEqual(s.statsRefresh.band20pct, [19.2, 28.8]);
  assert.equal(s.statsRefresh.within20pct, true);
  assert.equal(s.gracePartition.pointDays, 7);
  assert.deepEqual(s.gracePartition.band20pct, [6, 8]);
  assert.deepEqual(s.migrationConcurrency.perturbationBand, [5, 15]);
});

test('buildResults 全量结果确定性：两次构建深相等且重放一致、指纹稳定', () => {
  const r1 = buildResults();
  const r2 = buildResults();
  assert.deepEqual(r2, r1);
  assert.equal(r1.deterministic, true);
  assert.equal(r1.replay.identical, true);
  assert.deepEqual(r1.replay.runA, ['p_202611', 'p_grace']);
  assert.equal(r1.replay.fingerprint, fnv1a32(r1.replay.canonicalScanJson).toString(16).padStart(8, '0'));
  assert.equal(r1.headline.partitionKey.chosen, 'order_time');
  assert.equal(r1.headline.statsRefresh.intervalMinutes, 1440);
  assert.equal(r1.headline.gracePartition.windowDays, 7);
  // 事件配置顺序与关键集合
  assert.equal(r1.incidentConfigs.length, 3);
  assert.deepEqual(r1.incidentConfigs[0].scannedNames.length, 38);
  assert.deepEqual(r1.incidentConfigs[1].scannedNames, ['p_202611', 'p_202612', 'p_default']);
  assert.deepEqual(r1.incidentConfigs[2].scannedNames, ['p_202611', 'p_grace']);
});
