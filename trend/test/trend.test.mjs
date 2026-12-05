
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { growth, yoy, mom, seasonal, turning, anomalies } from '../src/trend.mjs';

test('正常增长率', () => {
  assert.equal(growth(110, 100).rate, 0.1);
});
test('基数为零', () => {
  assert.equal(growth(10, 0).reason, 'zero_base');
});
test('都为零', () => {
  assert.equal(growth(0, 0).rate, 0);
});
test('同比下降', () => {
  const series = new Array(13).fill(100);
  series[12] = 90;
  assert.equal(yoy(series)[12], -0.1);
});
test('前 12 期无同比', () => {
  assert.equal(yoy(new Array(13).fill(1))[0], null);
});
test('环比', () => {
  assert.equal(mom([100, 110])[1], 0.1);
});
test('首期无环比', () => {
  assert.equal(mom([100])[0], null);
});
test('季节因子长度等于周期', () => {
  assert.equal(seasonal(new Array(24).fill(10)).length, 12);
});
test('稳定序列季节因子为一', () => {
  const f = seasonal(new Array(24).fill(10));
  assert.ok(f.every((x) => Math.abs(x - 1) < 1e-9));
});
test('拐点被发现', () => {
  const t = turning([1, 2, 3, 4, 3]);
  assert.equal(t[0].dir, 'down');
});
test('无拐点', () => {
  assert.equal(turning([1, 2, 3, 4, 5]).length, 0);
});
test('异常点被发现', () => {
  const a = anomalies([10, 10, 10, 10, 10, 100]);
  assert.equal(a[0].value, 100);
});
test('平稳序列无异常', () => {
  assert.equal(anomalies([10, 11, 10, 11, 10, 11]).length, 0);
});
