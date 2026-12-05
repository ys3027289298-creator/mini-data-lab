
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { threshold, vsSeason, consecutive, createDedup } from '../src/anomaly.mjs';

test('低于下限异常', () => {
  assert.equal(threshold(1, { min: 5 }).side, 'low');
});
test('高于上限异常', () => {
  assert.equal(threshold(10, { max: 5 }).side, 'high');
});
test('范围内正常', () => {
  assert.equal(threshold(5, { min: 1, max: 10 }).anomalous, false);
});
test('对比基准偏离过大', () => {
  assert.equal(vsSeason(200, 100).anomalous, true);
});
test('偏离在范围内', () => {
  assert.equal(vsSeason(110, 100).anomalous, false);
});
test('无基准不判定', () => {
  assert.equal(vsSeason(10, 0).reason, 'no_baseline');
});
test('连续超阈值触发', () => {
  assert.equal(consecutive([1, 10, 10, 10], { threshold: 5 }).triggered, true);
});
test('单点尖峰不触发', () => {
  assert.equal(consecutive([1, 10, 1, 1], { threshold: 5 }).triggered, false);
});
test('触发位置', () => {
  assert.equal(consecutive([1, 10, 10, 10], { threshold: 5 }).at, 3);
});
test('冷却期内不重复报', () => {
  const d = createDedup({ cooldownMs: 1000 });
  d.check('m', 0);
  assert.equal(d.check('m', 500).report, false);
});
test('冷却期过可再报', () => {
  const d = createDedup({ cooldownMs: 1000 });
  d.check('m', 0);
  assert.equal(d.check('m', 2000).report, true);
});
test('不同指标各自冷却', () => {
  const d = createDedup();
  d.check('a', 0);
  assert.equal(d.check('b', 0).report, true);
});
