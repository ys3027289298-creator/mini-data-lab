
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { define, achievement, mom, spike } from '../src/kpi.mjs';

test('正常定义', () => {
  assert.equal(define('gmv', { formula: 'sum(amount)' }).ok, true);
});
test('缺口径被拒', () => {
  assert.equal(define('x', {}).reason, 'no_formula');
});
test('正向指标达成', () => {
  assert.equal(achievement(100, 100).achieved, true);
});
test('正向未达成', () => {
  assert.equal(achievement(90, 100).achieved, false);
});
test('负向指标越低越好', () => {
  assert.equal(achievement(1, 2, 'down').achieved, true);
});
test('目标为零且已达成为一', () => {
  assert.equal(achievement(0, 0).rate, 1);
});
test('环比正增长', () => {
  assert.equal(mom(110, 100).rate, 0.1);
});
test('基数为零', () => {
  assert.equal(mom(10, 0).reason, 'zero_base');
});
test('序列太短不判断', () => {
  assert.equal(spike([1, 2]).reason, 'too_short');
});
test('明显尖峰被识别', () => {
  assert.equal(spike([10, 10, 10, 10, 100]).spike, true);
});
test('平稳序列无尖峰', () => {
  assert.equal(spike([10, 11, 10, 11, 10]).spike, false);
});
