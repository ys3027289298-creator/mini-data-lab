import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layers, quota, quotaFloorOnly, verify, mergeSmall, stratifiedEstimate, weightBias,
  varianceComponents, sameMean, mergeHomogeneous, fixedQuota, compareAllocations,
  planSample, summaryRow,
} from '../src/stratify.mjs';

const sizeOf = (sizes, k) => (sizes instanceof Map ? sizes.get(k) : sizes[k]);

test('按层计数', () => {
  assert.equal(layers([{ g: 'a' }, { g: 'a' }], (r) => r.g).get('a'), 2);
});
test('多层分开', () => {
  assert.equal(layers([{ g: 'a' }, { g: 'b' }], (r) => r.g).size, 2);
});
test('配额按比例', () => {
  const q = quota(new Map([['a', 50], ['b', 50]]), 10);
  assert.equal(q.a + q.b, 10);
});
test('配额之和等于目标', () => {
  const q = quota(new Map([['a', 30], ['b', 70]]), 10);
  assert.equal(Object.values(q).reduce((x, y) => x + y, 0), 10);
});
test('配额不超层大小', () => {
  const s = new Map([['a', 2], ['b', 98]]);
  assert.ok(quota(s, 10).a <= 2);
});
test('空层返回空', () => {
  assert.deepEqual(quota(new Map(), 5), {});
});
test('校验通过', () => {
  const s = new Map([['a', 5], ['b', 5]]);
  assert.equal(verify(quota(s, 4), s, 4).ok, true);
});
test('校验报超层', () => {
  assert.deepEqual(verify({ a: 9 }, new Map([['a', 5]]), 9).over, ['a']);
});

// ----- 配额补足：事故主线 -----

test('十万样本七层，按批次粒度取整会少几十个名额', () => {
  const sizes = { c1: 42137, c2: 27861, c3: 15120, c4: 8942, c5: 3911, c6: 1489, c7: 540 };
  // 服务端任务按 10 个一批取整，余数直接丢掉
  const { quotas, shortfall } = quotaFloorOnly(sizes, 10000, { step: 10 });
  const exact = Object.values(sizes).reduce((a, b) => a + b, 0);
  for (const [k, v] of Object.entries(quotas)) {
    assert.ok(v <= Math.floor((sizes[k] * 10000) / exact), `${k}: ${v}`);
  }
  assert.equal(shortfall, 10000 - Object.values(quotas).reduce((a, b) => a + b, 0));
  assert.ok(shortfall > 0 && shortfall < 100, `shortfall=${shortfall}`);
});
test('补足后配额之和恰好等于目标数', () => {
  const sizes = { c1: 42000, c2: 28000, c3: 15000, c4: 9000, c5: 4000, c6: 1500, c7: 500 };
  const q = quota(sizes, 10000);
  assert.equal(Object.values(q).reduce((a, b) => a + b, 0), 10000);
  assert.equal(verify(q, sizes, 10000).ok, true);
});
test('整批粒度的取整缺口按 10 放大，重演事故', () => {
  const sizes = { a: 1429, b: 1429, c: 1429, d: 1429, e: 1429, f: 1428, g: 1427 };
  const { shortfall } = quotaFloorOnly(sizes, 10000, { step: 10 });
  assert.ok(shortfall >= 20 && shortfall % 10 === 0, `shortfall=${shortfall}`);
});test('小数部分大的层先补', () => {
  // 三层各 100 人取 10 个：份额都是 3.33，余数并列
  const q = quota({ a: 100, b: 100, c: 100 }, 10);
  assert.equal(Object.values(q).reduce((x, y) => x + y, 0), 10);
});
test('余数相同按层编号，重放两次同样', () => {
  const sizes = { s9: 100, s3: 100, s7: 100 };
  const a = quota(sizes, 10);
  const b = quota({ s7: 100, s3: 100, s9: 100 }, 10);
  assert.deepEqual(a, b);
  assert.equal(a.s3, 4); // 并列时编号小的先补
});
test('最大余数法：余数大的拿到多出来的名额', () => {
  // 5/2 层：a=60%,b=40%，目标 7 -> 4.2 与 2.8，补 b
  const q = quota({ a: 60, b: 40 }, 7);
  assert.equal(q.a, 4);
  assert.equal(q.b, 3);
});
test('目标数超过总人数时封顶，不虚构样本', () => {
  const q = quota({ a: 2, b: 3 }, 10);
  assert.deepEqual(q, { a: 2, b: 3 });
  assert.equal(verify(q, { a: 2, b: 3 }, 10).ok, false);
  assert.equal(verify(q, { a: 2, b: 3 }, 10).short, 5);
});
test('非整数目标数直接拒绝', () => {
  assert.throws(() => quota({ a: 10 }, 2.5), /non-negative safe integer/);
});
test('补足不会把名额塞进人数不够的层', () => {
  const q = quota({ a: 5, b: 95 }, 10);
  assert.equal(q.a, 1);
  assert.equal(q.b, 9);
});
test('最大余数法的解就是逐层下取整后再补', () => {
  const sizes = { a: 7, b: 7, c: 6 };
  const q = quota(sizes, 3);
  assert.equal(Object.values(q).reduce((x, y) => x + y, 0), 3);
  for (const k of ['a', 'b', 'c']) assert.ok(q[k] <= sizeOf(sizes, k));
});

// ----- 小层合并 -----

test('小层按占比阈值合并，阈值默认百分之一', () => {
  const r = mergeSmall({ c1: 42000, c2: 28000, c3: 15000, c4: 9000, c5: 4000, c6: 1500, c7: 500 },
    { near: { c7: 'c6' } });
  assert.deepEqual(r.small, ['c7']);
  assert.equal(r.sizes.size, 6);
  assert.equal(r.sizes.get('c6'), 2000);
});
test('多个小层按业务映射就近归并', () => {
  const sizes = { c1: 45000, c2: 30000, c3: 12000, c4: 10000, c5: 2000, c6: 600, c7: 400 };
  const r = mergeSmall(sizes, { near: { c6: 'c3', c7: 'c4' } });
  assert.deepEqual(r.small, ['c7', 'c6']);
  assert.equal(r.sizes.get('c3'), 12600);
  assert.equal(r.sizes.get('c4'), 10400);
  assert.equal(r.sizes.size, 5);
});
test('合并后小层全部达到阈值', () => {
  const sizes = { big: 50000, x: 300, y: 1100 };
  const r = mergeSmall(sizes, { near: { x: 'y' } });
  assert.deepEqual(r.below, []);
  assert.equal(r.sizes.get('y'), 1400);
});
test('映射想并进另一个小层时继续追到最近的达标层', () => {
  const r = mergeSmall({ a: 60000, b: 5000, small1: 300, small2: 400 },
    { near: { small1: 'small2', small2: 'b' } });
  assert.equal(r.mapping.small1, 'b');
  assert.equal(r.mapping.small2, 'b');
  assert.equal(r.sizes.get('b'), 5700);
});
test('没给业务映射时退回人数最多的层，并记录', () => {
  const r = mergeSmall({ a: 60000, b: 30000, small: 500 });
  assert.equal(r.mapping.small, 'a');
});
test('互为近邻的小层成组，成环不死循环', () => {
  const r = mergeSmall({ a: 90000, x: 600, y: 400 }, { near: { x: 'y', y: 'x' } });
  // 组的总人数 1000 > 阈值 910，留成一层，锚点取编号最小者
  assert.deepEqual(r.mapping, { y: 'x' });
  assert.equal(r.sizes.get('x'), 1000);
  assert.deepEqual(r.below, []);
});
test('互相映射但整组仍达不到阈值，退到默认大层', () => {
  const r = mergeSmall({ a: 99000, x: 300, y: 200 }, { near: { x: 'y', y: 'x' } });
  assert.deepEqual(r.mapping, { x: 'a', y: 'a' });
  assert.equal(r.sizes.get('a'), 99500);
});
test('同一代理商三个渠道互为近邻，合成一层', () => {
  const r = mergeSmall({ a: 94223 - 2300, m1: 900, m2: 800, m3: 600 },
    { near: { m1: 'm2', m2: 'm3', m3: 'm1' } });
  assert.equal(r.sizes.get('m1'), 2300);
  assert.deepEqual(r.mapping, { m2: 'm1', m3: 'm1' });
});
test('阈值边界：恰好百分之一不算小层', () => {
  const r = mergeSmall({ a: 99, b: 1 }, { minShare: 0.01 });
  assert.deepEqual(r.small, []);
});
test('全部层都很小时保底留一层', () => {
  const r = mergeSmall({ a: 1, b: 1 }, { minShare: 0.6 });
  assert.equal(r.sizes.size, 1);
  assert.equal([...r.sizes.values()][0], 2);
});
test('唯一达标的层是最大层，小层并入它', () => {
  const r = mergeSmall({ big: 999, x: 1 }, { minShare: 0.9 });
  assert.deepEqual(r.mapping, { x: 'big' });
  assert.deepEqual(r.below, []);
});
test('空输入返回空', () => {
  assert.deepEqual(mergeSmall({}), { sizes: new Map(), mapping: {}, small: [], below: [] });
});

// ----- 权重回算与偏差 -----

const three = [
  { id: 'a', size: 50000, values: Array(400).fill(0).map((_, i) => (i < 80 ? 1 : 0)) }, // 20%
  { id: 'b', size: 40000, values: Array(300).fill(0).map((_, i) => (i < 30 ? 1 : 0)) },  // 10%
  { id: 'c', size: 10000, values: Array(300).fill(0).map((_, i) => (i < 210 ? 1 : 0)) }, // 70%
];

test('加权还原与简单平均的差就是偏差', () => {
  const e = stratifiedEstimate(three);
  const manual = 0.5 * 0.2 + 0.4 * 0.1 + 0.1 * 0.7;
  // 简单平均 = 把样本混在一起直接算，等价于按样本人数加权
  const pooled = (0.2 * 400 + 0.1 * 300 + 0.7 * 300) / 1000;
  assert.ok(Math.abs(e.mean - manual) < 1e-12, `${e.mean} vs ${manual}`);
  assert.ok(Math.abs(e.simpleMean - pooled) < 1e-12);
  assert.ok(Math.abs(e.bias - (manual - pooled)) < 1e-12);
});
test('偏差可逐层拆开，加总等于总偏差', () => {
  const e = stratifiedEstimate(three);
  const sum = e.terms.reduce((a, t) => a + t.diff, 0);
  assert.ok(Math.abs(sum - e.bias) < 1e-12);
});
test('每层权重等于总体占比', () => {
  const e = stratifiedEstimate(three);
  assert.deepEqual(e.rows.map((r) => r.weight), [0.5, 0.4, 0.1]);
});
test('样本份额与总体份额不同时才产生偏差', () => {
  const balanced = three.map((s) => ({ ...s, values: s.values.map(() => 0.5) }));
  assert.ok(Math.abs(stratifiedEstimate(balanced).bias) < 1e-12);
});
test('缺样本的层不能按零算，要报不完整', () => {
  const e = stratifiedEstimate([...three, { id: 'd', size: 5000, values: [] }]);
  assert.equal(e.complete, false);
  assert.deepEqual(e.missing, ['d']);
  assert.ok(e.rows.find((r) => r.key === 'd').weight > 0);
  assert.ok(e.rows.find((r) => r.key === 'd').mean === null);
});
test('空输入返回 null 而不是零', () => {
  const e = stratifiedEstimate([]);
  assert.equal(e.mean, null);
  assert.equal(e.bias, null);
});
test('weightBias 与 stratifiedEstimate 一致', () => {
  assert.equal(weightBias(three).bias, stratifiedEstimate(three).bias);
});
test('偏差方向：少抽高转化层会把结果拉低', () => {
  // 高转化的小层，总体占 1%，样本里只占约 0.1%
  const strata = [
    { id: 'a', size: 9900, values: Array(990).fill(0) },
    { id: 'g', size: 100, values: [1] },
  ];
  const e = stratifiedEstimate(strata);
  const truth = 0.01; // 加权还原
  const naive = 1 / 991; // 简单平均
  assert.ok(e.mean > e.simpleMean, `${e.mean} vs ${e.simpleMean}`);
  assert.ok(e.bias > 0, `bias=${e.bias}`);
  assert.ok(Math.abs(e.mean - truth) < 1e-12);
  assert.ok(Math.abs(e.simpleMean - naive) < 1e-12);
});

// ----- 方差分解与显著性 -----

test('方差分解：层内加权 + 层间 = 总体方差', () => {
  const strata = [
    { id: 'a', size: 500, values: [1, 2, 3, 4, 5] },
    { id: 'b', size: 500, values: [10, 11, 12, 13, 14] },
  ];
  const v = varianceComponents(strata);
  const all = [...strata[0].values, ...strata[1].values];
  const m = all.reduce((a, b) => a + b, 0) / all.length;
  const total = all.reduce((a, b) => a + (b - m) ** 2, 0) / all.length;
  assert.ok(Math.abs(v.total - total) < 1e-9, `${v.total} vs ${total}`);
  assert.ok(v.within > 0 && v.between > 0);
});
test('估计量方差按层权重平方叠加，小层方差大时不因人数少而消失', () => {
  const strata = [
    { id: 'big', size: 90000, values: Array(900).fill(1) },
    { id: 'small', size: 1000, values: [0, 1, 0, 1, 0, 0, 1, 0, 0, 1] },
  ];
  const v = varianceComponents(strata);
  assert.ok(v.estimateVar > 0 && v.standardError > 0);
});
test('样本不足两层返回 null', () => {
  const v = varianceComponents([{ id: 'a', size: 10, values: [1] }]);
  assert.equal(v.standardError, null);
});
test('均值显著不同：分开是对的', () => {
  const r = sameMean([0, 0, 0, 0, 0], [1, 1, 1, 1, 1]);
  assert.equal(r.same, false);
  assert.ok(r.pValue < 0.01);
});
test('均值几乎一样：不显著，该合并', () => {
  const a = [0, 1, 0, 1, 1, 0, 0, 1];
  const b = [1, 0, 0, 1, 0, 1, 0, 0];
  assert.equal(sameMean(a, b).same, true);
});
test('样本不足判 null，不判相同', () => {
  const r = sameMean([1], [0]);
  assert.equal(r.same, null);
  assert.equal(r.reason, 'not_enough_samples');
});
test('业务阈值挡住「统计显著但差异太小」', () => {
  // 大样本下极小差异也显著；minEffect 要求差异本身够大
  const a = Array(1000).fill(0.5);
  const b = Array(1000).fill(0.5);
  a[0] = 0.55;
  b[0] = 0.45;
  const r = sameMean(a, b, { minEffect: 0.1 });
  assert.equal(r.same, true);
});
test('方差为零且均值相同判相同', () => {
  assert.equal(sameMean([2, 2], [2, 2]).same, true);
});
test('方差为零均值不同判不同', () => {
  assert.equal(sameMean([2, 2, 2], [3, 3, 3]).same, false);
});

// ----- 层内一致性 -----

test('同一代理商三个渠道均值一样，合成一层', () => {
  const strata = [
    { id: 'agent1', size: 9000, values: [0, 1, 0, 0, 1] },
    { id: 'agent2', size: 9000, values: [0, 0, 1, 0, 0] },
    { id: 'agent3', size: 9000, values: [1, 0, 0, 0, 0] },
  ];
  const r = mergeHomogeneous(strata);
  assert.equal(r.clusters.length, 1);
  assert.equal(r.clusters[0].size, 27000);
  assert.deepEqual(r.clusters[0].members, ['agent1', 'agent2', 'agent3']);
  assert.deepEqual(r.mapping, { agent2: 'agent1', agent3: 'agent1' });
});
test('特征差异显著的层保持分开', () => {
  const r = mergeHomogeneous([
    { id: 'x', size: 5000, values: [0, 0, 0, 0, 0] },
    { id: 'y', size: 5000, values: [1, 1, 1, 1, 1] },
  ]);
  assert.equal(r.clusters.length, 2);
  assert.deepEqual(r.mapping, {});
});
test('相邻合并：只有均值挨着的才并', () => {
  const r = mergeHomogeneous([
    { id: 'low', size: 100, values: [0, 0, 0, 0, 0, 1] },
    { id: 'mid', size: 100, values: [0, 0, 0, 1, 0, 0] },
    { id: 'high', size: 100, values: [1, 1, 1, 1, 1, 0] },
  ]);
  assert.equal(r.clusters.length, 2);
  assert.deepEqual(r.clusters[0].members, ['low', 'mid']);
  assert.deepEqual(r.clusters[1].members, ['high']);
});
test('合并后层的锚点是成员中编号最小的，可复现', () => {
  const r = mergeHomogeneous([
    { id: 'b', size: 100, values: [0, 0, 1, 0] },
    { id: 'a', size: 100, values: [0, 1, 0, 0] },
  ]);
  assert.equal(r.clusters[0].anchor, 'a');
  assert.equal(r.clusters[0].size, 200);
});
test('样本少于两条的层不参与同质性检验', () => {
  const r = mergeHomogeneous([
    { id: 'a', size: 10, values: [1, 1] },
    { id: 'b', size: 10, values: [0] },
  ]);
  assert.equal(r.clusters.length, 1);
});
test('空输入返回空簇', () => {
  assert.deepEqual(mergeHomogeneous([]), { clusters: [], mapping: {} });
});

// ----- 两条路对照 -----

test('固定配额每层人数相同，但占比偏离比例', () => {
  const sizes = { a: 60000, b: 30000, c: 10000 };
  const { proportional, fixed, maxDeviation } = compareAllocations(sizes, 30, { perStratum: 10 });
  assert.deepEqual(fixed, { a: 10, b: 10, c: 10 });
  assert.deepEqual(proportional, { a: 18, b: 9, c: 3 });
  assert.ok(maxDeviation.fixed > maxDeviation.proportional);
});
test('固定配额不超层人数', () => {
  assert.equal(fixedQuota({ a: 3 }, 10).a, 3);
});
test('比例分配偏差为零（同层时）', () => {
  const r = compareAllocations({ a: 50, b: 50 }, 10);
  assert.deepEqual(r.maxDeviation.proportional, 0);
});

// ----- 整份计划 -----

// 固定夹具：七个注册渠道，三个是同一家代理商（mean 都是 0.90），
// 层间转化率间隔 0.2 左右，样本量足够让差异显著；样本数组不读随机数。
function vals(n, pct) {
  return Array.from({ length: n }, (_, i) => (i % 100 < pct ? 1 : 0));
}
function sevenChannelConfig() {
  return [
    { id: 'c1', size: 42000, values: vals(300, 30) },
    { id: 'c2', size: 28000, values: vals(300, 50) },
    { id: 'c3', size: 15000, values: vals(300, 70) },
    { id: 'c4', size: 9000, values: vals(300, 20) },
    { id: 'c5', size: 4000, values: vals(300, 10) },
    { id: 'c6', size: 1500, values: vals(300, 90) },
    { id: 'c7', size: 500, values: vals(300, 90) },
  ];
}

test('七层计划：小层并入最近层，配额总数等于目标', () => {
  const plan = planSample(sevenChannelConfig(), 10000, { near: { c7: 'c6' } });
  assert.equal(plan.summary.allocated, 10000);
  assert.equal(plan.audit.quotaSum.ok, true);
  assert.equal(plan.layers.length, 6);
  assert.deepEqual(plan.layers.find((l) => l.id === 'c6').members, ['c6', 'c7']);
});
test('计划可重放：同样输入两次同样配额', () => {
  const a = planSample(sevenChannelConfig(), 10000, { near: { c7: 'c6' } });
  const b = planSample([...sevenChannelConfig()].reverse(), 10000, { near: { c7: 'c6' } });
  assert.deepEqual(a.quotas, b.quotas);
  assert.equal(a.audit.reproducible, true);
});
test('小层按人数加权还原，不按样本人数平拉', () => {
  // m1 人数 1500、抽 20 个；m2 人数 500、抽 100 个。合并后层的均值
  // 该是 (0.44×1500 + 0.1×500)/2000 量级，不是 (20 个样本 + 100 个样本) 的平拉。
  const plan = planSample([
    { id: 'a', size: 9000, values: Array(90).fill(0) },
    { id: 'm1', size: 1500, values: Array(20).fill(1) },
    { id: 'm2', size: 500, values: Array(100).fill(0) },
  ], 100, { near: { m2: 'm1' }, minShare: 0.05, alpha: 0.05 });
  const layer = plan.layers.find((l) => l.members.includes('m1'));
  assert.deepEqual(layer.members, ['m1', 'm2']);
  const row = plan.estimate.rows.find((r) => r.key === layer.id);
  assert.ok(Math.abs(row.mean - (1 * 1500 + 0 * 500) / 2000) < 1e-12, `mean=${row.mean}`);
});
test('层配置非法：重复编号被拒', () => {
  assert.throws(() => planSample([{ id: 'a', size: 1, values: [] }, { id: 'a', size: 1, values: [] }], 2), /duplicate/);
});
test('层配置非法：负人数被拒', () => {
  assert.throws(() => planSample([{ id: 'a', size: -1, values: [] }], 1), /non-negative/);
});
test('层配置非法：空配置被拒', () => {
  assert.throws(() => planSample([], 1), /non-empty/);
});
test('四层假设都成立时 assumptionsHold 为真', () => {
  const plan = planSample([
    { id: 'a', size: 50, values: [1, 0, 1, 0, 1] },
    { id: 'b', size: 50, values: [1, 0, 1, 0, 1] },
  ], 20);
  assert.equal(plan.summary.assumptionsHold, true);
});
test('小层合并后只剩一层时，配额仍然等于目标', () => {
  const plan = planSample([
    { id: 'a', size: 900, values: [1, 0] },
    { id: 'b', size: 100, values: [1, 0] },
  ], 1, { minShare: 0.5 });
  assert.equal(plan.layers.length, 1);
  assert.equal(plan.audit.quotaSum.ok, true);
});
test('没有样本的层不参与同质性检验，但权重照样计入', () => {
  const plan = planSample([
    { id: 'a', size: 500, values: [1, 0, 1, 0] },
    { id: 'b', size: 500, values: [] },
  ], 100, { minShare: 0.01 });
  assert.equal(plan.layers.length, 2);
  assert.equal(plan.estimate.complete, false);
  assert.deepEqual(plan.estimate.missing, ['b']);
  assert.equal(plan.audit.quotaSum.ok, true);
});
test('汇总行只暴露一个可审计的数', () => {
  const plan = planSample(sevenChannelConfig(), 1000, { near: { c7: 'c6' } });
  const row = summaryRow(plan, { at: '2026-12-08T00:00:00Z', experiment: 'exp-17' });
  assert.equal(row.target, 1000);
  assert.equal(row.experiment, 'exp-17');
  assert.equal(typeof row.conversion, 'number');
  assert.ok(row.audit.quotaSum);
  assert.ok(row.layers.includes('c1'));
});
