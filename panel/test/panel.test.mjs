
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketValue,
  adaptiveStep,
  yDomain,
  mergeShards,
  breakGaps,
  metricSeries,
  evaluateAlert,
  strategyCost,
} from '../src/panel.mjs';

test('容量取末值：陡直增长不被均值削平', () => {
  // 均值是 13，末值是 16，拐点只能靠末值留住
  assert.equal(bucketValue([10, 11, 15, 16], { kind: 'capacity' }), 16);
});
test('速率取最大值：尖峰不被削掉', () => {
  assert.equal(bucketValue([1, 2, 9, 2], { kind: 'rate' }), 9);
});
test('空桶返回 null 而不是零', () => {
  assert.equal(bucketValue([]), null);
  assert.equal(bucketValue([null, undefined]), null);
});

test('采样粒度由窗口除以目标点数定出', () => {
  const sixHours = 6 * 3600 * 1000;
  const step = adaptiveStep(sixHours, { screenWidth: 720, minPxPerPoint: 10 });
  // 目标 72 点，粒度恰好五分钟
  assert.equal(step, sixHours / 72);
});
test('粒度取整且至少一毫秒', () => {
  assert.equal(adaptiveStep(100, { maxPoints: 30 }), 4);
  assert.equal(adaptiveStep(0), 0);
});

test('纵轴默认自适应数据范围', () => {
  const [lo, hi] = yDomain([3.00, 3.01, 3.02, 3.03]);
  assert.ok(lo < 3.00 && hi > 3.03);
  assert.ok((hi - lo) < 0.1); // 1% 的增长撑满绘图区，不再只有几个像素
});
test('需要看绝对量时纵轴切回从零', () => {
  assert.deepEqual(yDomain([10, 11, 12], { startAtZero: true }), [0, 12]);
});
test('全空序列没有定义域', () => {
  assert.equal(yDomain([null, null]), null);
});
test('常量序列也给得出非零高度', () => {
  const [lo, hi] = yDomain([5, 5, 5]);
  assert.equal(lo, 0);
  assert.ok(hi > 5);
});

test('分片均值按点数加权，不能直接再平均', () => {
  // 片 A 只有 1 个点、片 B 有 3 个点：直接平均得 7.5，加权才是正确的 9
  const merged = mergeShards([
    { n: 1, avg: 3, max: 3, last: 3 },
    { n: 3, avg: 11, max: 12, last: 11 },
  ]);
  assert.equal(merged.avg, 9);
  assert.equal(merged.n, 4);
  assert.equal(merged.max, 12);
  assert.equal(merged.last, 11);
});
test('分片也支持只给分子的形态', () => {
  const merged = mergeShards([{ n: 2, sum: 10 }, { n: 2, sum: 30 }]);
  assert.equal(merged.avg, 10);
});
test('全空分片不产生假值', () => {
  assert.deepEqual(mergeShards([{ n: 0 }, { n: 0 }]), { n: 0, avg: null, max: null, last: null });
});

test('空点插入 null 断开，不连线也不填零', () => {
  const out = breakGaps([
    { t: 0, values: [1], v: 1 },
    { t: 5, values: [], v: undefined },
    { t: 10, values: [3], v: 3 },
  ]);
  assert.deepEqual(out.map((b) => b.v), [1, null, 3]);
});

test('统一管线：容量序列按步长聚合成末值', () => {
  const step = 1000;
  const series = metricSeries(
    [
      { t: 0, v: 10 }, { t: 500, v: 12 },
      { t: 1000, v: 20 }, { t: 1500, v: 24 },
    ],
    { kind: 'capacity', stepMs: step },
  );
  assert.equal(series.length, 2);
  assert.equal(series[0].v, 12);
  assert.equal(series[1].v, 24);
});
test('迟到数据的空桶在管线里就是断点', () => {
  const series = metricSeries(
    [{ t: 0, v: 1 }, { t: 2000, v: 3 }, { t: 3000, v: 4 }],
    { kind: 'capacity', stepMs: 1000 },
  );
  assert.equal(series.length, 4);
  assert.equal(series[0].v, 1);
  assert.equal(series[1].v, null); // t=1000 桶无上报，断开而不是连线或填零
  assert.equal(series[2].v, 3);
});
test('告警与展示共用同一份序列：拐点出现即触发', () => {
  const series = metricSeries(
    Array.from({ length: 6 }, (_, i) => ({ t: i * 1000, v: [10, 10, 11, 15, 16, 17][i] })),
    { kind: 'capacity', stepMs: 1000 },
  );
  const r = evaluateAlert(series, { limit: 15, n: 2 });
  assert.equal(r.triggered, true);
  assert.equal(r.at, 4000);
});
test('空点不冒充命中也不填零误报', () => {
  const series = [
    { t: 0, v: 99 }, { t: 1000, v: null }, { t: 2000, v: 99 },
  ];
  assert.equal(evaluateAlert(series, { limit: 50, n: 2 }).triggered, false);
});
test('非法步长不产出序列', () => {
  assert.deepEqual(metricSeries([{ t: 0, v: 1 }], { stepMs: 0 }), []);
});

test('两条路线按延迟与存储开销量化对比', () => {
  const c = strategyCost({
    rawPoints: 1_000_000,
    stepMs: 5 * 60 * 1000,
    windowMs: 6 * 3600 * 1000,
  });
  assert.ok(c.preAggregate.scan === 72);
  assert.ok(c.preAggregate.latencyMs < c.raw.latencyMs);
  assert.ok(c.preAggregate.storageExtra > 0);
  assert.equal(c.pick, 'preAggregate');
});
test('点数很少时预聚合不划算，选原始点', () => {
  const c = strategyCost({ rawPoints: 10, stepMs: 1000, windowMs: 72000 });
  assert.equal(c.pick, 'raw');
});
