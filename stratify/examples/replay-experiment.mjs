// 固定数据集：同一份约十万人的用户表、同一次改动，两次实验得出相反的结论。
// 原因不是数据变了，是层处理的顺序变了：配额取整少掉的那几十个名额
// 全部落在最后处理的那一层，而落在哪一层决定了读数往哪边偏。
//
// 复现顺序：配额 → 层定义 → 权重 → 层内一致性 → 改到位后的两次读数。
// 输出写 artifacts/stratify-replay.json。
//
// 运行：node stratify/examples/replay-experiment.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  quota, quotaFloorOnly, quotaPlainFloor, verify, mergeSmall, stratifiedEstimate, planSample,
} from '../src/stratify.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../../artifacts/stratify-replay.json');
const TARGET = 10000;

// 七个注册渠道，合计约十万。m1/m2/m3 三个渠道都不到总人数的 1%，
// 且属于同一家代理商、用户特征几乎一样（转化率都是 0.44）。
const CHANNELS = [
  { id: 'c1', size: 50000, conv: 0.21 },
  { id: 'c2', size: 27861, conv: 0.14 },
  { id: 'c3', size: 15120, conv: 0.32 },
  { id: 'c4', size: 3911, conv: 0.11 },
  { id: 'm1', size: 900, conv: 0.44 },
  { id: 'm2', size: 800, conv: 0.44 },
  { id: 'm3', size: 600, conv: 0.44 },
];
const TOTAL = CHANNELS.reduce((a, c) => a + c.size, 0);
const sizes = Object.fromEntries(CHANNELS.map((c) => [c.id, c.size]));

// 基线：按层人数加权的真实转化率。两次实验都拿这个基线判正负。
const baseline = CHANNELS.reduce((a, c) => a + c.conv * c.size, 0) / TOTAL;

// 每层按概率确定性地生成 0/1 转化标记（不读随机数、不读时钟），
// 所以同一份配额重放得到同样的样本。
function draw(channel, n) {
  const hits = Math.round(channel.conv * n);
  return Array.from({ length: n }, (_, i) => (i < hits ? 1 : 0));
}
function sampleOf(quotas) {
  return CHANNELS.map((c) => ({
    id: c.id,
    size: c.size,
    values: draw(c, Math.max(0, quotas[c.id] ?? 0)),
  }));
}
const simple = (s) => stratifiedEstimate(s).simpleMean; // 报表口径：样本混在一起
const weighted = (s) => stratifiedEstimate(s).mean;     // 按层的总体占比还原

// ---------- 配额：按批次取整、不补足 ----------

const batch = quotaFloorOnly(sizes, TARGET, { step: 10 });
const plainFloor = quotaPlainFloor(sizes, TARGET);
const exact = quota(sizes, TARGET);

// 事故路径：取整后少掉的几十个名额没有写回任何一层，而是留在最后处理的那一层上。
function shortfallOn(key) {
  const q = { ...batch.quotas };
  q[key] -= batch.shortfall;
  return q;
}

// 两次实验的唯一差别：层配置在数据库里的顺序变了，最后处理的是哪一层不同。
const runA = { lastTouched: 'm3', quotas: shortfallOn('m3') }; // 高转化的小层
const runB = { lastTouched: 'c4', quotas: shortfallOn('c4') }; // 低转化层

const readings = [runA, runB].map((run) => {
  const s = sampleOf(run.quotas);
  const value = simple(s);
  return {
    lastTouched: run.lastTouched,
    quotas: run.quotas,
    reading: value,
    baseline,
    diff: value - baseline,
    conclusion: value >= baseline ? 'positive' : 'negative',
  };
});

// ---------- 第二个问题：小层按业务含义成组 ----------

// m1 → m2 → m3 → m1 表示三个渠道互为近邻（同一家代理商）。
// 组的总人数 2300（约 2.3%）达到阈值，所以先并成一个层，而不是三个独立小层。
const small = mergeSmall(sizes, { near: { m1: 'm2', m2: 'm3', m3: 'm1' } });

// ---------- 四件事叠加：改到位之后 ----------

// 各层按它拿到的配额抽样，而不是每层都抽一样多——「每层抽 400 个」本身就是
// 固定配额，会在加权还原时把样本占比和总体占比拆开。
const config = CHANNELS.map((c) => ({ id: c.id, size: c.size, values: draw(c, exact[c.id]) }));
const fixed = planSample(config, TARGET, {
  near: { m1: 'm2', m2: 'm3', m3: 'm1' },
  minShare: 0.01,
  alpha: 0.05,
  minEffect: 0.02,
});

// 修复后的两次读数：配额与层处理顺序无关，两次必须给出同一个数、同一个结论。
function fixedRun() {
  const s = sampleOf(exact);
  const value = weighted(s);
  return {
    weighted: value,
    simple: simple(s),
    baseline,
    diff: value - baseline,
    conclusion: value >= baseline ? 'positive' : 'negative',
  };
}
const fixedQuotas = Object.fromEntries([...CHANNELS].reverse().map((c) => [c.id, c.size]));
const canonical = (q) => JSON.stringify(Object.fromEntries(
  Object.entries(q).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
const replayIdentical = canonical(quota(sizes, TARGET))
  === canonical(quota(fixedQuotas, TARGET));
const afterA = fixedRun();
const afterB = fixedRun();
const fixedReading = {
  first: afterA,
  second: afterB,
  replayIdentical,
  sameConclusion: afterA.conclusion === afterB.conclusion,
};

const report = {
  at: '2026-12-08T00:00:00Z',
  target: TARGET,
  dataset: { channels: CHANNELS.length, users: sizes, total: TOTAL },
  baseline,
  quota: {
    issue: '按比例取整后没有补足；缺口全部落在最后处理的层',
    plainFloor: { quotas: plainFloor.quotas, sum: TARGET - plainFloor.shortfall, shortfall: plainFloor.shortfall },
    batchGranular10: batch,
    shortfall: batch.shortfall,
    exact: { quotas: exact, verified: verify(exact, sizes, TARGET) },
  },
  experiments: {
    issue: '同一份数据、同一次改动，层的处理顺序不同导致结论相反',
    runs: readings,
    reversal: readings[0].conclusion !== readings[1].conclusion,
    after: fixedReading,
  },
  smallStrata: {
    threshold: 0.01,
    below: small.small,
    mapping: small.mapping,
    after: Object.fromEntries(small.sizes),
  },
  combined: {
    layersBefore: config.length,
    layersAfter: fixed.layers.length,
    quotas: fixed.quotas,
    quotaOk: fixed.audit.quotaSum.ok,
    homogeneityMapping: fixed.audit.homogeneity.mapping,
    weighted: fixed.estimate.mean,
    simple: fixed.estimate.simpleMean,
    bias: fixed.estimate.bias,
    assumptionsHold: fixed.summary.assumptionsHold,
  },
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({
  baseline,
  shortfall: batch.shortfall,
  runs: readings.map((r) => ({ last: r.lastTouched, reading: r.reading, diff: r.diff, conclusion: r.conclusion })),
  after: { reading: fixedReading.first.weighted, diff: fixedReading.first.diff, conclusion: fixedReading.first.conclusion },
  layersAfter: fixed.layers.length,
}, null, 2));
console.log(`wrote ${OUT}`);
