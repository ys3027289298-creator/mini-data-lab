
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { movingAverage, seasonal, mape, interval } from '../src/forecast.mjs';

test('简单移动平均', () => {
  assert.deepEqual(movingAverage([1, 2, 3], 3).slice(-1), [2]);
});
test('空序列返回空', () => {
  assert.deepEqual(movingAverage([]), []);
});
test('窗口内首项为自身', () => {
  assert.equal(movingAverage([5, 5, 5], 3)[0], 5);
});
test('按周期分组', () => {
  assert.equal(seasonal([1, 2, 3, 4], 2).length, 2);
});
test('同相位取均值', () => {
  assert.equal(seasonal([1, 3], 2)[0].mean, 1);
});
test('误差计算', () => {
  assert.ok(Math.abs(mape([100], [90]).mape - 0.1) < 1e-9);
});
test('零值被跳过', () => {
  assert.equal(mape([0, 100], [1, 90]).n, 1);
});
test('全零无误差', () => {
  assert.equal(mape([0], [1]).mape, null);
});
test('区间包住点预测', () => {
  const r = interval(100, [0.1, 0.2]);
  assert.ok(r.low <= 100 && r.high >= 100);
});
test('无历史时区间退化', () => {
  assert.equal(interval(100, []).note, 'no_history');
});
