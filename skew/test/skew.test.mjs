
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distribution, hot, salt, twoStage } from '../src/skew.mjs';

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
