#!/usr/bin/env node
// bench/index-plan-sim.mjs
// 固定种子、零依赖的索引选择仿真：
//   1) 扫描命中比例，找出索引扫描与全表扫的真实代价交叉点（选择性阈值）；
//   2) 用带 LRU 页缓存的堆表访问测量回表系数，与解析估算对照；
//   3) 数据每周涨两成，测出统计信息年龄到两成行数误差所需的天数（刷新频率）；
//   4) 用旧统计信息复现「估低一个数量级 → 选错计划」，并证明同一份输入两次选同一个计划。
//
// 运行：node bench/index-plan-sim.mjs
// 输出：artifacts/index-plan-sim.json
// 全部随机数来自固定种子，不读系统时钟、不访问网络。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  INDEX_POLICY,
  estimateBackCoefficient,
  selectivityThreshold,
  choosePlan,
  rankOptimizations,
  writeAmplification,
  planFromEstimated,
  statsRefreshInterval,
} from '../index/src/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(root, 'artifacts');
mkdirSync(outDir, { recursive: true });

// mulberry32：固定种子 PRNG，保证每次运行同样的访问序列
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 场景常量
const STORE = {
  totalRows: 200_000,      // 表行数（缩比样本，比例结论与真实表同构）
  rowsPerPage: 40,         // 行长 100B，页 4KB
  cachePages: 500,         // 缓冲池只放得下 10% 的堆页（P=5000）
  // 仿真认为真实设备上一次随机页读相当于 4.5 次顺序行读；
  // 解析估算按经验常数 4，故意不拿仿真值反推，才能看出估算误差。
  trueRandomPenalty: 4.5,
};

const pages = Math.ceil(STORE.totalRows / STORE.rowsPerPage);
const cacheFraction = STORE.cachePages / pages;

// 一次索引扫描：命中 m 行，按索引顺序随机落到堆页上。
// 每次命中先读一条索引项（1 行单位），再去堆表取行：
// 页在缓存里，一次命中按 1 行单位；换了页按 trueRandomPenalty 行单位。
function indexScanCost(matchedRows, seed) {
  const rand = mulberry32(seed);
  const cache = new Map();
  let hits = 0;
  let fetchUnits = 0;
  for (let i = 0; i < matchedRows; i++) {
    const row = Math.floor(rand() * STORE.totalRows);
    const page = Math.floor(row / STORE.rowsPerPage);
    if (cache.has(page)) {
      hits++;
      fetchUnits += 1;
      cache.delete(page);
      cache.set(page, 1);
    } else {
      fetchUnits += STORE.trueRandomPenalty;
      cache.set(page, 1);
      if (cache.size > STORE.cachePages) cache.delete(cache.keys().next().value);
    }
  }
  const avgFetch = matchedRows ? fetchUnits / matchedRows : 0;
  return {
    matchedRows,
    hitRate: matchedRows ? hits / matchedRows : 0,
    avgFetch,
    // 索引高度按 3 层，命中行各自读索引项 1 单位 + 堆表 avgFetch 单位
    cost: INDEX_POLICY.indexHeight + matchedRows * (1 + avgFetch),
  };
}

// ---- 1) 选择性阈值：扫描命中比例，找代价交叉点 ----
const shareGrid = [];
for (let i = 0; i < 45; i++) shareGrid.push(0.02 * (i + 1)); // 0.02 .. 0.90
const sweep = shareGrid.map((share, idx) => {
  const matchedRows = Math.round(share * STORE.totalRows);
  const idxCost = indexScanCost(matchedRows, 0x5eed + idx);
  const seqCost = STORE.totalRows; // 全表扫 = 行数（顺序读）
  return { share, indexCost: idxCost.cost, seqCost, indexWins: idxCost.cost < seqCost };
});

let crossing = null;
for (let i = 1; i < sweep.length; i++) {
  const a = sweep[i - 1];
  const b = sweep[i];
  const fa = a.seqCost - a.indexCost;
  const fb = b.seqCost - b.indexCost;
  if (fa >= 0 !== fb >= 0) {
    // 线性插值求零点
    const t = fa / (fa - fb);
    crossing = a.share + t * (b.share - a.share);
    break;
  }
}

const cAssumed = INDEX_POLICY.randomPagePenalty;             // 解析估算：4
const cEffectiveNoCache = estimateBackCoefficient({ cacheHitRate: 0 });
const cEstimatedWithCache = estimateBackCoefficient({ cacheHitRate: cacheFraction });
// 本周「状态 != 已完成」的命中比例：8 个状态里已完成占两成，其余八成命中
const scenarioShare = 0.8;
const scenarioScan = indexScanCost(Math.round(scenarioShare * STORE.totalRows), 0x5ce7);
const cMeasured = scenarioScan.avgFetch;
const thresholdPlanned = selectivityThreshold({
  rows: STORE.totalRows,
  backCoefficient: cAssumed,
});
const thresholdFromMeasuredC = selectivityThreshold({
  rows: STORE.totalRows,
  backCoefficient: cMeasured,
});
const cError = Math.abs(cAssumed - cMeasured) / cMeasured;
const chainError = Math.abs(cEstimatedWithCache - cMeasured) / cMeasured;
const thresholdError = Math.abs(thresholdPlanned - crossing) / crossing;

// ---- 2) 统计信息刷新频率：每周涨两成，容忍两成 ----
const growthPerWeek = 0.2;
const daysPerWeek = 7;
const changeRatePerDay = growthPerWeek / daysPerWeek;
const tolerance = INDEX_POLICY.statsTolerance;
const refresh = statsRefreshInterval({ changeRate: changeRatePerDay, tolerance });
const plannedDays = refresh.days;

// 复利增长下的真实漂移：行数按日涨 changeRate，误差 = (1+r)^d - 1。
// 线性公式 tolerance/changeRate 会略微偏长，用离散日误差核对。
const growthCurve = [];
for (let day = 0; day <= 20; day++) {
  const rows = 1_000_000 * (1 + changeRatePerDay) ** day;
  growthCurve.push({ day, rows, error: rows / 1_000_000 - 1 });
}
// 连续解：两边取对数，d* = ln(1+tolerance)/ln(1+changeRate)
const measuredDays = Math.log(1 + tolerance) / Math.log(1 + changeRatePerDay);
// 刷新间隔取整到天，并且必须向下取整，否则当天误差会越过两成
const cadenceDays = Math.floor(Math.min(plannedDays, measuredDays));
const errorAtCadence = growthCurve[cadenceDays].error;
const refreshError = Math.abs(cadenceDays - measuredDays) / measuredDays;

// ---- 3) 统计信息过期：旧快照把命中数估低一个数量级 ----
// 上周：三个状态，已完成占九成，「!=已完成」命中一成；
// 本周：八个状态，已完成占两成，「!=已完成」命中八成；表行数一周涨两成。
const staleRows = STORE.totalRows * 1.2;
const staleEstimatedMatched = Math.round(0.1 * STORE.totalRows);  // 旧统计：0.1 * 旧行数
const staleActualMatched = Math.round(0.8 * staleRows);           // 真实：0.8 * 新行数
const stale = planFromEstimated({
  rows: staleRows,
  estimatedMatched: staleEstimatedMatched,
  actualMatched: staleActualMatched,
  backCoefficient: cAssumed,
  indexHeight: INDEX_POLICY.indexHeight,
});
const staleRatio = (0.8 * 1.2) / 0.1; // 真实命中 / 估算命中，约 9.6 倍
const staleCostRatio = stale.costIfChosen / staleRows;

// ---- 4) 上周/本周计划，以及两次重算一致性 ----
const lastWeek = choosePlan({
  rows: STORE.totalRows,
  matched: Math.round(0.1 * STORE.totalRows),
  backCoefficient: cAssumed,
});
const thisWeek = choosePlan({
  rows: STORE.totalRows * 1.2,
  matched: Math.round(0.8 * STORE.totalRows * 1.2),
  backCoefficient: cAssumed,
});
const rerunInput = {
  rows: STORE.totalRows * 1.2,
  matched: Math.round(0.8 * STORE.totalRows * 1.2),
  backCoefficient: cAssumed,
};
const rerunA = choosePlan(rerunInput);
const rerunB = choosePlan(rerunInput);
const sameTwice = JSON.stringify(rerunA) === JSON.stringify(rerunB);
// 两次排序一致性在下面优化对照一节另行核对

// ---- 5) 两种优化方向对照：加索引 vs 改写查询 ----
// 口径：queryMs 由本模块的代价模型按 100 行/毫秒换算；writeCost 是该方案
// 给全表写入带来的额外开销（毫秒/天），按「每天写入次数 × 额外索引数 ×
// 单次索引维护成本」算。写入侧：每天批量修复触及 20% 的行，单索引 0.02ms/次。
const rowsPerMs = 100;
const writeCtx = { rows: STORE.totalRows, writeSharePerDay: 0.2, perIndexMsPerWrite: 0.02, rowsPerMs };
const dailyWrites = Math.round(writeCtx.rows * writeCtx.writeSharePerDay);
const writeMsPerExtraIndex = writeAmplification(1, dailyWrites) * writeCtx.perIndexMsPerWrite
  - writeAmplification(0, dailyWrites) * writeCtx.perIndexMsPerWrite;

const optimizationOptions = [
  // 朴素做法：给低选择性字段 status 建覆盖索引。80% 命中仍高于覆盖索引的 50% 阈值，
  // 查询并不会变快，写入却每天多一份维护。
  {
    name: 'add_index_status_covering',
    queryMs: choosePlan({ rows: STORE.totalRows, matched: 0.8 * STORE.totalRows, covering: true, indexHeight: INDEX_POLICY.indexHeight }).cost / rowsPerMs,
    writeCost: writeMsPerExtraIndex,
    affectedQueries: 'all writes',
  },
  // 给高选择性的 done_at 建索引：查询真变快，但所有写入都要维护这个新索引。
  {
    name: 'add_index_done_at',
    queryMs: choosePlan({ rows: STORE.totalRows, matched: 0.01 * STORE.totalRows, backCoefficient: INDEX_POLICY.randomPagePenalty, indexHeight: INDEX_POLICY.indexHeight }).cost / rowsPerMs,
    writeCost: writeMsPerExtraIndex,
    affectedQueries: 'all writes',
  },
  // 改写：把「<> 已完成」换成对 done_at 的条件，用已有的读路径，不新增索引。
  {
    name: 'rewrite_to_done_at',
    queryMs: choosePlan({ rows: STORE.totalRows, matched: 0.01 * STORE.totalRows, backCoefficient: INDEX_POLICY.randomPagePenalty, indexHeight: INDEX_POLICY.indexHeight }).cost / rowsPerMs,
    writeCost: 0,
    affectedQueries: 'this query only',
  },
];
const ranked = rankOptimizations(optimizationOptions);
const rankedAgain = rankOptimizations(optimizationOptions);
const rankingStable = JSON.stringify(ranked) === JSON.stringify(rankedAgain);

// ---- 组装证据 ----
const result = {
  generatedBy: 'bench/index-plan-sim.mjs',
  node: process.version,
  seedPolicy: 'mulberry32, fixed seeds per share; no clock, no network',
  store: { ...STORE, pages, cacheFraction },
  assumptions: {
    indexHeight: INDEX_POLICY.indexHeight,
    assumedRandomPagePenalty: cAssumed,
    trueRandomPagePenalty: STORE.trueRandomPenalty,
    statsTolerance: tolerance,
  },
  adopted: {
    selectivityThreshold: thresholdFromMeasuredC,
    backCoefficient: cAssumed,
    statsCadenceDays: cadenceDays,
  },
  conclusions: {
    selectivityThreshold: {
      planned: thresholdPlanned,
      measuredCrossover: crossing,
      relativeError: thresholdError,
      within20Pct: thresholdError <= 0.2,
      thresholdAtMeasuredC: thresholdFromMeasuredC,
    },
    backCoefficient: {
      assumed: cAssumed,
      effectiveWithCache: cEstimatedWithCache,
      measured: cMeasured,
      measuredHitRate: scenarioScan.hitRate,
      relativeError: cError,
      within20Pct: cError <= 0.2,
      fullChainError: chainError,
      fullChainWithin20Pct: chainError <= 0.2,
    },
    statsRefresh: {
      changeRatePerDay,
      linearFormulaDays: plannedDays,
      continuousMeasuredDays: measuredDays,
      adoptedCadenceDays: cadenceDays,
      driftAtCadence: errorAtCadence,
      driftAtCadenceWithin20Pct: errorAtCadence <= tolerance,
      relativeError: refreshError,
      within20Pct: refreshError <= 0.2,
    },
    statsCadenceDays: cadenceDays,
  },
  scenario: {
    lastWeekShare: 0.1,
    thisWeekShare: 0.8,
    lastWeekPlan: lastWeek,
    thisWeekPlan: thisWeek,
    staleStats: {
      estimatedMatched: staleEstimatedMatched,
      actualMatched: staleActualMatched,
      estimatedRows: staleRows,
      estimatedPlan: stale.estimated.plan,
      actualPlan: stale.actual.plan,
      wrong: stale.wrong,
      estimateError: stale.estimateError,
      trueOverEstimatedRatio: staleRatio,
      chosenCostOverSeq: staleCostRatio,
    },
  },
  optimizationTradeoff: {
    writeContext: writeCtx,
    dailyWrites,
    options: optimizationOptions,
    ranking: ranked.map((r) => ({ name: r.name, total: r.total })),
    chosen: ranked[0].name,
    rankingStable,
  },
  determinism: {
    sameInputTwiceSamePlan: sameTwice,
    hashA: createHash('sha256').update(JSON.stringify(rerunA)).digest('hex'),
    hashB: createHash('sha256').update(JSON.stringify(rerunB)).digest('hex'),
  },
  sweep,
  growthCurve,
};

const json = `${JSON.stringify(result, null, 2)}\n`;
writeFileSync(resolve(outDir, 'index-plan-sim.json'), json, 'utf8');

console.log(`[index-plan-sim] selectivity threshold: planned ${thresholdPlanned.toFixed(4)}, measured ${crossing.toFixed(4)}, error ${(thresholdError * 100).toFixed(2)}%`);
console.log(`[index-plan-sim] back coefficient: assumed ${cAssumed.toFixed(2)}, measured ${cMeasured.toFixed(2)}, error ${(cError * 100).toFixed(2)}% (full chain ${(chainError * 100).toFixed(2)}%)`);
console.log(`[index-plan-sim] stats refresh: linear ${plannedDays.toFixed(2)} d, continuous ${measuredDays.toFixed(2)} d, adopted ${cadenceDays} d, drift at cadence ${(errorAtCadence * 100).toFixed(2)}%, cadence error ${(refreshError * 100).toFixed(2)}%`);
console.log(`[index-plan-sim] scenario: last week ${lastWeek.plan}, this week ${thisWeek.plan}, stale-stats wrong=${stale.wrong}, true/estimated=${staleRatio.toFixed(2)}x`);
console.log(`[index-plan-sim] same input twice same plan: ${sameTwice}`);
console.log(`[index-plan-sim] tradeoff: ${optimizationOptions.map((o) => `${o.name}(q=${o.queryMs},w=${o.writeCost.toFixed(0)})=${ranked.find((r) => r.name === o.name).total.toFixed(1)}`).join(' ')} -> ${ranked[0].name}`);
console.log('[index-plan-sim] wrote artifacts/index-plan-sim.json');

if (thresholdError > 0.2 || cError > 0.2 || chainError > 0.2 || refreshError > 0.2 || !sameTwice || !stale.wrong || !rankingStable) {
  console.error('[index-plan-sim] FAIL: a conclusion is outside the 20% band or determinism broke');
  process.exit(1);
}
