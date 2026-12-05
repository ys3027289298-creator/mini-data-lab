
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hash01, quantile, stratifiedSample, weightedRestore, tailRate, evaluate,
} from '../src/sample.mjs';

const N = 100_000;

// 造日志：按时间写入、行号里混着三个接口，响应时间分布差异很大（所以分层维度就是接口）。
// 写入周期 20：/pay 固定在每周期第 0 行 → 行号对 100 取模抽中的永远是 /pay，
// 这就是「1% 采样均值和全量差将近一倍」的来源
function makeLogs(n = N) {
  const pattern = [
    ['/pay', 600],
    ['/detail', 120], ['/detail', 120], ['/detail', 120],
    ...Array(16).fill(['/list', 20]),
  ];
  const rows = [];
  for (let i = 0; i < n; i++) {
    const [api, base] = pattern[i % pattern.length];
    rows.push({ id: `req-${i}`, api, rt: base * (0.5 + hash01(`rt:${i}`)) });
  }
  return rows;
}

const logs = makeLogs();
const trueMean = logs.reduce((a, r) => a + r.rt, 0) / logs.length;
const trueP99 = quantile(logs.map((r) => r.rt), 0.99);
// 权重：各层在全量中的总请求数
const totals = new Map();
for (const r of logs) totals.set(r.api, (totals.get(r.api) ?? 0) + 1);

// 三个数：分层维度 = api；权重 = totals（各层请求数）；尾部采样率 = tailRate(...)
function pipeline(rows) {
  const dimension = 'api';
  const rates = { '/list': 0.01, '/detail': 0.01, '/pay': 0.01 };
  const sample = stratifiedSample(rows, { dimension, id: 'id', rates });
  const { mean, coverage } = weightedRestore(sample, { dimension, value: 'rt', totals });
  const tRate = tailRate(rows.length, { q: 0.99, minPoints: 100 });
  const tail = stratifiedSample(rows, { dimension, id: 'id', defaultRate: tRate, salt: 'tail' });
  const p99 = quantile(tail.map((r) => r.rt), 0.99);
  return { mean, p99, coverage, tailRate: tRate, sampleSize: sample.length };
}

test('行号取模的 1% 采样偏到离谱（事故复现）', () => {
  const mod100 = logs.filter((_, i) => i % 100 === 0);
  const mean = mod100.reduce((a, r) => a + r.rt, 0) / mod100.length;
  assert.ok(Math.abs(mean - trueMean) / trueMean > 1, `mod100 均值 ${mean} 应偏离全量 ${trueMean} 一倍以上`);
});

test('结论一：分层加权还原的均值误差 ≤ 两成', () => {
  const { mean, coverage } = pipeline(logs);
  assert.equal(coverage, 1);
  assert.ok(Math.abs(mean - trueMean) / trueMean <= 0.2, `估计 ${mean} vs 全量 ${trueMean}`);
});

test('结论二：尾部单独提率后 p99 误差 ≤ 两成', () => {
  const { p99 } = pipeline(logs);
  assert.ok(Math.abs(p99 - trueP99) / trueP99 <= 0.2, `估计 ${p99} vs 全量 ${trueP99}`);
});

test('结论三：同一批日志重放两次给出同样的指标', () => {
  assert.deepEqual(pipeline(logs), pipeline(logs));
});

test('尾部采样率由分位数喂给的决策定出，且保持恒定', () => {
  // p99 喂 SLO 告警，尾部至少 100 个点 → 10 万条日志要 10%
  assert.ok(Math.abs(tailRate(100_000, { q: 0.99, minPoints: 100 }) - 0.1) < 1e-9);
  assert.ok(Math.abs(pipeline(logs).tailRate - 0.1) < 1e-9);
});

test('两种对照做法各算偏差与成本，排序选一个', () => {
  // 随机 1%：简单，但小样本下偏差不受控
  const random1 = logs.filter((r) => hash01(`rnd:${r.id}`) < 0.01);
  const randMean = random1.reduce((a, r) => a + r.rt, 0) / random1.length;
  // 关键维度全量、其余采样：准，但要预先知道哪些维度关键，且成本高
  const keyFull = stratifiedSample(logs, {
    dimension: 'api', id: 'id', rates: { '/pay': 1 }, defaultRate: 0.01, salt: 'kf',
  });
  const kfMean = weightedRestore(keyFull, { dimension: 'api', value: 'rt', totals }).mean;
  const strat = pipeline(logs);
  const ranked = evaluate([
    { name: 'random-1%', mean: randMean, sampleSize: random1.length, complexity: 1 },
    { name: 'stratified-weighted', mean: strat.mean, sampleSize: strat.sampleSize, complexity: 2 },
    { name: 'key-dimension-full', mean: kfMean, sampleSize: keyFull.length, complexity: 3 },
  ], trueMean);
  // 第一名必须达标
  assert.ok(ranked[0].bias <= 0.2, `${ranked[0].name} 偏差 ${ranked[0].bias}`);
  // 成本排序符合预期：随机 < 分层 < 关键维度全量
  const cost = Object.fromEntries(ranked.map((m) => [m.name, m.cost]));
  assert.ok(cost['random-1%'] < cost['stratified-weighted']);
  assert.ok(cost['stratified-weighted'] < cost['key-dimension-full']);
});

test('哈希确定且在 [0,1)', () => {
  assert.equal(hash01('req-1'), hash01('req-1'));
  for (let i = 0; i < 1000; i++) {
    const v = hash01(`k${i}`);
    assert.ok(v >= 0 && v < 1);
  }
});
