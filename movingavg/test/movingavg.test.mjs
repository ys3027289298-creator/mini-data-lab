
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { window, lag, outliers, trend } from '../src/movingavg.mjs';

test('窗口一开始不满', () => {
  assert.equal(window([1, 2, 3], 2)[0], 1);
});
test('窗口满后取均值', () => {
  assert.equal(window([1, 3], 2)[1], 2);
});
test('长度为三的窗口', () => {
  assert.equal(window([1, 2, 3], 3)[2], 2);
});
test('滞后公式', () => {
  assert.equal(lag(3), 1);
});
test('窗口为一无滞后', () => {
  assert.equal(lag(1), 0);
});
test('无异常时为空', () => {
  assert.equal(outliers([1, 1, 1]).length, 0);
});
test('明显离群被检出', () => {
  assert.ok(outliers([1, 1, 1, 1, 100], 1.5).length >= 1);
});
test('倍数可调', () => {
  assert.ok(outliers([1, 2, 3, 100], 3).length <= outliers([1, 2, 3, 100], 1).length);
});
test('上升趋势为正', () => {
  assert.ok(trend([1, 2, 3, 4], 2).slope > 0);
});
test('数据不足斜率为零', () => {
  assert.equal(trend([1], 3).slope, 0);
});
