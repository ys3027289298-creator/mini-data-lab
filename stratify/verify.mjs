#!/usr/bin/env node
// stratify/verify.mjs
// 分层抽样四层假设的核验：不依赖 test runner，退出码非 0 即失败。
// 运行：node stratify/verify.mjs
//
// 四层假设各配一条硬约束：
//   1. 配额之和恒等于目标数，且重放两次逐位相同；
//   2. 层的划分按特征：小层按占比阈值合并、均值不显著的层不分开；
//   3. 总体指标按层的总体占比加权还原，不是样本人数占比；
//   4. 层内一致：同一代理商的几个渠道不能当独立层。
// 事故复现：同一份数据、同一次改动，缺口落在不同的层 → 两个相反的结论。

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  quota, quotaPlainFloor, quotaFloorOnly, verify, mergeSmall, stratifiedEstimate,
  varianceComponents, sameMean, mergeHomogeneous, compareAllocations, planSample, summaryRow,
} from './src/stratify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const OUT = resolve(root, 'artifacts/stratify-verification.json');
mkdirSync(dirname(OUT), { recursive: true });

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`  [PASS] ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error: error?.message ?? String(error) });
    console.error(`  [FAIL] ${name}: ${error?.message ?? error}`);
  }
}
const want = (cond, msg) => { if (!cond) throw new Error(msg); };

// 固定数据：七个渠道，合计 84292 人（约八万四，另加三个小渠道）。
const SIZES = { c1: 50000, c2: 27861, c3: 15120, c4: 3911, m1: 900, m2: 800, m3: 600 };
const TARGET = 10000;
const sumOf = (q) => Object.values(q).reduce((a, b) => a + b, 0);
const canonical = (q) => JSON.stringify(Object.fromEntries(
  Object.entries(q).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));

// ---------- 1. 配额 ----------

console.log('==> 假设 1：配额之和等于目标数');
check('逐层下取整会留下缺口（复现事故）', () => {
  const r = quotaPlainFloor(SIZES, TARGET);
  want(r.shortfall > 0, `no shortfall: ${JSON.stringify(r)}`);
});
check('按批次粒度取整，缺口放大到几十个名额', () => {
  const r = quotaFloorOnly(SIZES, TARGET, { step: 10 });
  want(r.shortfall >= 10, `shortfall=${r.shortfall}`);
});
check('最大余数补足后总和恰好等于目标数', () => {
  const q = quota(SIZES, TARGET);
  want(sumOf(q) === TARGET, `sum=${sumOf(q)}`);
  want(verify(q, SIZES, TARGET).ok, JSON.stringify(verify(q, SIZES, TARGET)));
});
check('每层不超过该层实际人数', () => {
  const q = quota(SIZES, TARGET);
  for (const [k, v] of Object.entries(q)) want(v <= SIZES[k], `${k}: ${v} > ${SIZES[k]}`);
});
check('重放两次逐位相同（层顺序无关）', () => {
  const a = quota(SIZES, TARGET);
  const b = quota(Object.fromEntries(Object.entries(SIZES).reverse()), TARGET);
  want(canonical(a) === canonical(b), 'quotas differ by order');
});
check('余数并列时按层编号补，顺序确定', () => {
  const q = quota({ s9: 34, s3: 33, s7: 33 }, 3);
  // 三层份额都接近 1，补到 3 时编号最小的先拿
  want(q.s3 === 1, `s3=${q.s3}`);
});
check('目标数超过总人数时封顶，并如实报告等式不成立', () => {
  const q = quota({ a: 2, b: 3 }, 10);
  const v = verify(q, { a: 2, b: 3 }, 10);
  want(!v.ok && v.short === 5, JSON.stringify(v));
});
check('非整数目标数被拒', () => {
  let threw = false;
  try { quota(SIZES, 2.5); } catch { threw = true; }
  want(threw, 'accepted 2.5');
});

// ---------- 2. 小层 ----------

console.log('==> 假设 2：小层按占比阈值合并，按业务含义归并');
const small = mergeSmall(SIZES, { near: { m1: 'm2', m2: 'm3', m3: 'm1' } });
check('三个不到百分之一的渠道被识别为小层', () => {
  want(small.small.length === 3, JSON.stringify(small.small));
});
check('互为近邻的三个渠道并成一个达标层，而不是三个', () => {
  want(small.sizes.has('m1'), 'm1 missing');
  want(small.sizes.get('m1') === 2300, `m1=${small.sizes.get('m1')}`);
  want(!small.sizes.has('m2') && !small.sizes.has('m3'), 'm2/m3 still separate');
});
check('合并后不再有低于阈值的层', () => {
  want(small.below.length === 0, `below=${small.below}`);
});
check('链式映射走到底：小层 → 小层 → 大层', () => {
  const r = mergeSmall({ a: 60000, b: 5000, x: 300, y: 400 }, { near: { x: 'y', y: 'b' } });
  want(r.mapping.x === 'b' && r.mapping.y === 'b', JSON.stringify(r.mapping));
});
check('映射缺失时退回人数最多的层', () => {
  const r = mergeSmall({ a: 60000, b: 30000, z: 500 });
  want(r.mapping.z === 'a', JSON.stringify(r.mapping));
});
check('成环不会死循环', () => {
  const r = mergeSmall({ a: 90000, p: 300, q: 400, s: 300 }, { near: { p: 'q', q: 's', s: 'p' } });
  want(Object.keys(r.mapping).length === 2, JSON.stringify(r.mapping));
  want(r.below.length === 0, `below=${r.below}`);
});
check('恰好百分之一不算小层', () => {
  const r = mergeSmall({ a: 99, b: 1 }, { minShare: 0.01 });
  want(r.small.length === 0, JSON.stringify(r.small));
});

// ---------- 3. 权重还原 ----------

console.log('==> 假设 3：总体指标按层的总体占比加权还原');
const strata = [
  { id: 'a', size: 50000, values: Array(200).fill(0).map((_, i) => (i < 100 ? 1 : 0)) },
  { id: 'b', size: 30000, values: Array(200).fill(0).map((_, i) => (i < 40 ? 1 : 0)) },
  { id: 'c', size: 20000, values: Array(200).fill(0).map((_, i) => (i < 160 ? 1 : 0)) },
];
const est = stratifiedEstimate(strata);
check('加权均值 = Σ 层占比 × 层均值', () => {
  const manual = 0.5 * 0.5 + 0.3 * 0.2 + 0.2 * 0.8;
  want(Math.abs(est.mean - manual) < 1e-12, `${est.mean} vs ${manual}`);
});
check('简单平均 = 按样本人数加权，不是按层平拉', () => {
  const pooled = (0.5 * 200 + 0.2 * 200 + 0.8 * 200) / 600;
  want(Math.abs(est.simpleMean - pooled) < 1e-12, `${est.simpleMean} vs ${pooled}`);
});
check('偏差 = Σ (层均值 − 总均值) × (总体权重 − 样本权重)', () => {
  const sum = est.terms.reduce((a, t) => a + t.diff, 0);
  want(Math.abs(sum - est.bias) < 1e-12, `${sum} vs ${est.bias}`);
});
check('缺样本的层不能按零算，要标记不完整', () => {
  const e = stratifiedEstimate([...strata, { id: 'd', size: 5000, values: [] }]);
  want(!e.complete && e.missing.includes('d'), JSON.stringify(e.missing));
  want(e.rows.find((r) => r.key === 'd').mean === null, 'empty layer mean is not null');
});
check('空输入返回 null，不是零', () => {
  const e = stratifiedEstimate([]);
  want(e.mean === null && e.simpleMean === null, JSON.stringify(e));
});

// ---------- 4. 层内一致性 ----------

console.log('==> 假设 4：层按特征划分，不按标签');
check('同一代理商三个渠道均值一样，应合成一层', () => {
  const r = mergeHomogeneous([
    { id: 'm1', size: 900, values: [1, 1, 0, 1, 1, 0] },
    { id: 'm2', size: 800, values: [1, 0, 1, 1, 1, 1] },
    { id: 'm3', size: 600, values: [1, 1, 1, 0, 1, 1] },
  ]);
  want(r.clusters.length === 1, `clusters=${r.clusters.length}`);
  want(r.clusters[0].size === 2300, `size=${r.clusters[0].size}`);
});
check('均值显著不同的层保持分开', () => {
  const r = mergeHomogeneous([
    { id: 'low', size: 5000, values: Array(100).fill(0) },
    { id: 'high', size: 5000, values: Array(100).fill(1) },
  ]);
  want(r.clusters.length === 2, `clusters=${r.clusters.length}`);
});
check('「不显著」不等于「相同」：0.11 与 0.14 的差异不能并掉', () => {
  const a = Array.from({ length: 400 }, (_, i) => (i < 44 ? 1 : 0));
  const b = Array.from({ length: 400 }, (_, i) => (i < 56 ? 1 : 0));
  const r = sameMean(a, b, { minEffect: 0.02 });
  want(r.same === false, `merged at p=${r.pValue}`);
});
check('样本不足两层时不判相同', () => {
  const r = sameMean([1], [0]);
  want(r.same === null, JSON.stringify(r));
});
check('方差为零且均值相同判相同', () => {
  const r = sameMean([2, 2, 2], [2, 2, 2]);
  want(r.same === true, JSON.stringify(r));
});

// ---------- 两条路各算一次 ----------

console.log('==> 按比例 vs 固定配额');
const cmp = compareAllocations({ c1: 60000, c2: 30000, c3: 10000 }, 30, { perStratum: 10 });
check('按比例分配的占比偏差小于固定配额', () => {
  want(cmp.maxDeviation.proportional < cmp.maxDeviation.fixed,
    `proportional=${cmp.maxDeviation.proportional} fixed=${cmp.maxDeviation.fixed}`);
});
check('固定配额每层同一人数，快但偏离比例', () => {
  want(Object.values(cmp.fixed).every((v) => v === 10), JSON.stringify(cmp.fixed));
});

// ---------- 事故复现 ----------

console.log('==> 事故复现：同一份数据、同一次改动、两个相反的结论');
const BASELINE = [
  [50000, 0.21], [27861, 0.14], [15120, 0.32], [3911, 0.11],
  [900, 0.44], [800, 0.44], [600, 0.44],
].reduce((a, [n, p]) => a + n * p, 0) / Object.values(SIZES).reduce((a, b) => a + b, 0);
const draw = (p, n) => Array.from({ length: n }, (_, i) => (i < Math.round(p * n) ? 1 : 0));
const CH = [[50000, 0.21], [27861, 0.14], [15120, 0.32], [3911, 0.11], [900, 0.44], [800, 0.44], [600, 0.44]];
const KEYS = Object.keys(SIZES);
function reading(q) {
  const s = KEYS.map((id, i) => ({ id, size: SIZES[id], values: draw(CH[i][1], Math.max(0, q[id] ?? 0)) }));
  return stratifiedEstimate(s).simpleMean;
}
const batch = quotaFloorOnly(SIZES, TARGET, { step: 10 });
const gapOn = (k) => { const q = { ...batch.quotas }; q[k] -= batch.shortfall; return q; };
const rA = reading(gapOn('m3'));
const rB = reading(gapOn('c4'));

check('缺口落在高转化小层时读数偏低', () => {
  want(rA < BASELINE, `${rA} vs ${BASELINE}`);
});
check('缺口落在低转化层时读数偏高', () => {
  want(rB > BASELINE, `${rB} vs ${BASELINE}`);
});
check('同一份数据得出相反结论：这就是事故', () => {
  want(rA < BASELINE && rB > BASELINE, `A=${rA} B=${rB}`);
});
check('补足配额并加权还原后，两次读数一致且贴近基线', () => {
  const q = quota(SIZES, TARGET);
  const r1 = stratifiedEstimate(KEYS.map((id, i) => ({ id, size: SIZES[id], values: draw(CH[i][1], q[id]) })));
  const r2 = stratifiedEstimate(KEYS.map((id, i) => ({ id, size: SIZES[id], values: draw(CH[i][1], q[id]) })));
  want(Math.abs(r1.mean - r2.mean) < 1e-15, 'not reproducible');
  want(Math.abs(r1.mean - BASELINE) < 1e-3, `${r1.mean} vs ${BASELINE}`);
});

// ---------- 整份计划 ----------

console.log('==> 整份计划：四层假设同时核验');
const plan = planSample(
  KEYS.map((id, i) => ({ id, size: SIZES[id], values: draw(CH[i][1], quota(SIZES, TARGET)[id]) })),
  TARGET,
  { near: { m1: 'm2', m2: 'm3', m3: 'm1' }, minShare: 0.01, alpha: 0.05, minEffect: 0.02 },
);
check('计划层数从 7 降到 5（三个代理商渠道并成一个）', () => {
  want(plan.layers.length === 5, `layers=${plan.layers.length}`);
  want(plan.layers.some((l) => l.members.join(',') === 'm1,m2,m3'), 'agent channels not merged');
});
check('计划配额总和等于目标数', () => {
  want(plan.audit.quotaSum.ok && plan.summary.allocated === TARGET, JSON.stringify(plan.summary));
});
check('计划可重放', () => {
  want(plan.audit.reproducible, 'plan not reproducible');
});
check('加权均值与简单平均的差被如实报告', () => {
  want(typeof plan.summary.bias === 'number', 'bias missing');
});
check('assumptionsHold 为真', () => {
  want(plan.summary.assumptionsHold === true, JSON.stringify(plan.summary));
});
check('汇总行只暴露一个可审计的数', () => {
  const row = summaryRow(plan, { at: '2026-12-08T00:00:00Z', experiment: 'exp-17' });
  want(row.target === TARGET && typeof row.conversion === 'number', JSON.stringify(row));
  want(row.audit.quotaSum === true, JSON.stringify(row.audit));
});
check('层序号不合法时计划直接报错，不做兜底', () => {
  let threw = false;
  const bad = KEYS.map((id) => ({ id, size: SIZES[id], values: [] }));
  bad.push({ id: 'c1', size: 1, values: [] });
  try { planSample(bad, 10); } catch { threw = true; }
  want(threw, 'accepted duplicate id');
});

// ---------- 写证据 ----------

const failed = checks.filter((c) => !c.ok);
const report = {
  at: '2026-12-08T00:00:00Z',
  checks: checks.length,
  failed: failed.length,
  all: checks,
  evidence: {
    baseline: BASELINE,
    quota: { shortfallBatch: batch.shortfall, shortfallPlain: quotaPlainFloor(SIZES, TARGET).shortfall },
    reversal: { lastTouchedSmall: rA, lastTouchedLarge: rB },
    fixed: { quotas: quota(SIZES, TARGET), sum: sumOf(quota(SIZES, TARGET)) },
    plan: { layers: plan.layers.length, quotaOk: plan.audit.quotaSum.ok, assumptionsHold: plan.summary.assumptionsHold },
  },
};
writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
console.log(`\n${checks.length - failed.length}/${checks.length} 项通过；证据写入 ${OUT}`);
process.exit(failed.length ? 1 : 0);
