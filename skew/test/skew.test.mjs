
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  distribution, hot, salt, twoStage,
  skewRatio, detect, sampleCounts, preflight,
  saltBuckets, mergeCost, broadcastBatches, chooseRemedy,
  partitionTiming, shouldResample, withinTolerance, sameOrderOfMagnitude,
} from '../src/skew.mjs';

test('均匀分布倾斜度接近一', () => {
  const d = distribution(['a', 'b', 'c', 'd']);
  assert.ok(Math.abs(d.skew - 1) < 1e-9);
});
test('单一键倾斜度等于键数', () => {
  assert.equal(distribution(['a', 'a', 'a']).skew, 1);
});
test('空输入安全', () => {
  assert.equal(distribution([]).maxShare, 0);
});
test('最大占比', () => {
  assert.equal(distribution(['a', 'a', 'b']).maxShare, 2 / 3);
});
test('热点被识别', () => {
  assert.equal(hot(['a', 'a', 'a', 'b']).length, 1);
});
test('无热点返回空', () => {
  assert.equal(hot(Array.from({ length: 10 }, (_, i) => i)).length, 0);
});
test('打散加后缀', () => {
  assert.ok(salt('k', 4, () => 0.5).key.includes('#'));
});
test('单桶不打散', () => {
  assert.equal(salt('k', 1).salted, false);
});
test('两阶段聚合结果一致', () => {
  const rows = [{ k: 'a', v: 1 }, { k: 'a', v: 2 }, { k: 'b', v: 3 }];
  const r = twoStage(rows, (r) => r.k, (acc, r) => (acc ?? 0) + (r.v ?? r));
  assert.equal(r.find(([k]) => k === 'a')[1], 3);
});
test('两阶段处理带后缀的键', () => {
  const rows = [{ k: 'a#1', v: 1 }, { k: 'a#2', v: 2 }];
  const r = twoStage(rows, (r) => r.k, (acc, r) => (acc ?? 0) + (r.v ?? r));
  assert.equal(r.length, 1);
});

// 四百倍批量导入：一个分区 4000，其余在 10 上下，中位数口径把倾斜量出来
const daily = [
  { key: 'cust_hot', count: 4000 },
  ...Array.from({ length: 9 }, (_, i) => ({ key: `c${i}`, count: 10 })),
];

test('倾斜度是最大分区除以中位数', () => {
  assert.equal(skewRatio(daily.map((p) => p.count)), 400);
});
test('超过十倍识别为倾斜并指出热点', () => {
  const r = detect(daily);
  assert.equal(r.skewed, true);
  assert.equal(r.hottest, 'cust_hot');
});
test('十倍以内不算倾斜', () => {
  assert.equal(detect([{ key: 'a', count: 90 }, { key: 'b', count: 10 }]).skewed, false);
});
test('十倍边界不算倾斜', () => {
  assert.equal(detect([{ key: 'a', count: 100 }, { key: 'b', count: 10 }]).skewed, false);
});
test('空分区与全零分区安全', () => {
  assert.equal(skewRatio([]), 0);
  assert.equal(skewRatio([0, 0, 0]), 0);
  assert.equal(skewRatio([0, 0, 5]), Infinity);
});

test('采样计数按比例放大', () => {
  const rows = Array.from({ length: 1000 }, () => ({ k: 'a' }));
  let i = 0;
  const rand = () => (i++ % 10 === 0 ? 0 : 0.9); // 每十行抽中一行
  const m = sampleCounts(rows, (r) => r.k, 0.1, rand);
  assert.equal(m.get('a'), 1000);
});
test('采样比例为零返回空，不做除零', () => {
  assert.equal(sampleCounts([{ k: 'a' }], (r) => r.k, 0).size, 0);
});
test('全量采样比例为一不放大', () => {
  const m = sampleCounts([{ k: 'a' }, { k: 'a' }], (r) => r.k, 1, () => 0.99);
  assert.equal(m.get('a'), 2);
});
test('跑前探测能提前发现倾斜，不用等运行', () => {
  const rows = [
    ...Array.from({ length: 400 }, () => ({ cust: 'hot' })),
    ...Array.from({ length: 40 }, (_, i) => ({ cust: `n${i % 8}` })),
  ];
  const r = preflight(rows, (r) => r.cust, { rate: 1, rand: () => 0.99 });
  assert.equal(r.skewed, true);
  assert.equal(r.hottest, 'hot');
});

test('打散倍数取热点与平均值的比值', () => {
  // 热点 4000，平均约 409，倍数约十
  const avg = daily.reduce((s, p) => s + p.count, 0) / daily.length;
  assert.equal(saltBuckets(4000, avg), 10);
});
test('倍数至少两桶，避免取小了打不散', () => {
  assert.equal(saltBuckets(15, 10), 2);
});
test('平均值为零安全降级为不打散', () => {
  assert.equal(saltBuckets(10, 0), 1);
});
test('合并开销与打散倍数成正比', () => {
  assert.equal(mergeCost(100, 10), 1000);
  assert.equal(mergeCost(100, 1), 0);
});

test('预算够就打散，超预算就单独跑', () => {
  assert.equal(chooseRemedy({ hotCount: 4000, avgCount: 400, mergeBudget: 1e9 }).remedy, 'salt');
  assert.equal(chooseRemedy({ hotCount: 4000, avgCount: 400, mergeBudget: 1 }).remedy, 'isolate');
});

test('整体耗时等于最慢分区，其余时间都是空等', () => {
  const r = partitionTiming([{ key: 'a', count: 10 }, { key: 'b', count: 400 }]);
  assert.equal(r.total, 400);
  assert.equal(r.idle, 390);
});

test('广播数据放得下内存就一批', () => {
  const r = broadcastBatches(100, 10, 5000);
  assert.deepEqual(r, { batches: 1, fit: true, capacity: 500 });
});
test('放不下按可用执行内存分批', () => {
  const r = broadcastBatches(1000, 10, 2500);
  assert.equal(r.batches, 4);
  assert.equal(r.fit, false);
});
test('非法内存参数安全', () => {
  assert.equal(broadcastBatches(100, 0, 100).fit, false);
});

test('采样结论每天失效，必须重新采样', () => {
  const day = 24 * 3600 * 1000;
  assert.equal(shouldResample(day - 1), false);
  assert.equal(shouldResample(day), true);
});

test('参数偏差两成以内合格，超出不合格', () => {
  assert.equal(withinTolerance(115, 100), true);
  assert.equal(withinTolerance(121, 100), false);
});
test('零基准只接受零值', () => {
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(1, 0), false);
});
test('两次耗时在同一量级', () => {
  assert.equal(sameOrderOfMagnitude(7200, 9000), true);
  assert.equal(sameOrderOfMagnitude(7200, 720), true);
  assert.equal(sameOrderOfMagnitude(7200, 70), false);
});
test('非正耗时不参与量级比较', () => {
  assert.equal(sameOrderOfMagnitude(0, 100), false);
});
