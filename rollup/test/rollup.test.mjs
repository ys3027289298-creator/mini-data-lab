
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketOf, merge, lateData, alignWindow } from '../src/rollup.mjs';

test('按粒度归桶', () => {
  assert.equal(bucketOf(1234, 1000), 1000);
});
test('粒度为零返回 null', () => {
  assert.equal(bucketOf(1234, 0), null);
});
test('合并计数相加', () => {
  const r = merge({ bucket: 0, count: 2, sum: 5, min: 1, max: 3 }, { bucket: 0, count: 3, sum: 7, min: 2, max: 9 });
  assert.equal(r.count, 5);
  assert.equal(r.sum, 12);
});
test('合并最值', () => {
  const r = merge({ bucket: 0, count: 1, sum: 1, min: 5, max: 5 }, { bucket: 0, count: 1, sum: 1, min: 2, max: 9 });
  assert.equal(r.min, 2);
  assert.equal(r.max, 9);
});
test('去重计数取并集', () => {
  const r = merge({ bucket: 0, count: 1, sum: 1, min: 1, max: 1, distinct: ['a', 'b'] },
                  { bucket: 0, count: 1, sum: 1, min: 1, max: 1, distinct: ['b', 'c'] });
  assert.equal(r.distinct, 3);
});
test('与空合并返回另一侧', () => {
  assert.equal(merge(null, { count: 1 }).count, 1);
});
test('不迟到', () => {
  assert.equal(lateData(1000, 1000, { granularityMs: 1000 }).late, false);
});
test('超过允许延迟判迟到', () => {
  assert.equal(lateData(1000, 5000, { granularityMs: 1000, allowedLatenessMs: 1000 }).late, true);
});
test('窗口对齐到桶边界', () => {
  const r = alignWindow(1500, 3500, 1000);
  assert.equal(r.from, 1000);
  assert.equal(r.to, 3000);
});
test('对齐后桶数正确', () => {
  assert.equal(alignWindow(0, 2000, 1000).buckets, 3);
});
