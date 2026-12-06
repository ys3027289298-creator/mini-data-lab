
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { equalWidth, equalFreq, label, counts } from '../src/bin.mjs';

test('等宽边界数量', () => {
  assert.equal(equalWidth([0, 10], 2).edges.length, 3);
});
test('等宽最小值落第一箱', () => {
  assert.equal(equalWidth([0, 10], 2).assign(0), 0);
});
test('等宽最大值不越界', () => {
  assert.equal(equalWidth([0, 10], 2).assign(10), 1);
});
test('等宽中间值落第二箱', () => {
  assert.equal(equalWidth([0, 10], 2).assign(7), 1);
});
test('等频每箱数量接近', () => {
  const b = equalFreq([1, 2, 3, 4], 2);
  const c = counts([1, 2, 3, 4], b.assign, 2);
  assert.ok(Math.abs(c[0] - c[1]) <= 1);
});
test('等频最大值不越界', () => {
  const b = equalFreq([1, 2, 3, 4], 2);
  assert.ok(b.assign(4) <= 1);
});
test('标签左闭右开', () => {
  assert.ok(label(0, [0, 1, 2]).includes(')'));
});
test('最后一个箱右闭', () => {
  assert.ok(label(1, [0, 1, 2]).includes(']'));
});
test('计数总和等于有效值数', () => {
  const b = equalWidth([1, 2, 3], 2);
  assert.equal(counts([1, 2, 3], b.assign, 2).reduce((a, c) => a + c, 0), 3);
});
