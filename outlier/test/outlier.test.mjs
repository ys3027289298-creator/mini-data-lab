
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quantile, bounds, mark, winsorize } from '../src/outlier.mjs';

test('中位数', () => {
  assert.equal(quantile([1, 2, 3], 0.5), 2);
});
test('下四分位插值', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
});
test('空数组返回 null', () => {
  assert.equal(quantile([], 0.5), null);
});
test('边界在上下两侧', () => {
  const b = bounds([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(b.low < b.high);
});
test('异常值被标记', () => {
  const r = mark([1, 1, 1, 1, 1000]);
  assert.equal(r[4].outlier, true);
});
test('正常值不标记', () => {
  const r = mark([1, 2, 3]);
  assert.equal(r[0].outlier, false);
});
test('截尾不超出上界', () => {
  const r = winsorize([1, 1, 1, 1000]);
  assert.ok(Math.max(...r) < 1000);
});
test('截尾不变数量', () => {
  assert.equal(winsorize([1, 2, 1000]).length, 3);
});
