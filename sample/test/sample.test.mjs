
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byRate, stratified, estimate, quantile } from '../src/sample.mjs';

const rows = [1, 2, 3, 4, 5].map((v) => ({ v, g: v <= 2 ? 'a' : 'b' }));
test('比例为 1 全取', () => {
  assert.equal(byRate(rows, 1).length, 5);
});
test('比例为 0 全不取', () => {
  assert.equal(byRate(rows, 0, () => 0.5).length, 0);
});
test('按随机数取', () => {
  let i = 0;
  const rand = () => [0.1, 0.9, 0.1, 0.9, 0.1][i++ % 5];
  assert.equal(byRate(rows, 0.5, rand).length, 3);
});
test('分层每组至少一条', () => {
  const s = stratified(rows, 'g', 1);
  assert.deepEqual(s.map((r) => r.g).sort(), ['a', 'b']);
});
test('分层每组合并', () => {
  assert.equal(stratified(rows, 'g', 2).length, 4);
});
test('空样本返回 null', () => {
  assert.equal(estimate([], 100), null);
});
test('均值放大到总体', () => {
  assert.equal(estimate([2, 4], 100).total, 300);
});
test('有限总体校正在 0-1', () => {
  const c = estimate([1, 2, 3], 30, { sampled: 10 }).correction;
  assert.ok(c >= 0 && c <= 1);
});
test('分位取存在的值', () => {
  const v = [1, 2, 3, 4, 5];
  assert.ok(v.includes(quantile(v, 0.5)));
});
test('中位数', () => {
  assert.equal(quantile([1, 2, 3], 0.5), 2);
});
test('空列表分位为 null', () => {
  assert.equal(quantile([], 0.5), null);
});
