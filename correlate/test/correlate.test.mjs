
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pearson, strength, reliable } from '../src/correlate.mjs';

test('完全正相关', () => {
  assert.equal(pearson([1, 2, 3], [2, 4, 6]).r, 1);
});
test('完全负相关', () => {
  assert.equal(pearson([1, 2, 3], [6, 4, 2]).r, -1);
});
test('空值成对剔除', () => {
  assert.equal(pearson([1, null, 3], [2, 99, 6]).n, 2);
});
test('样本不足返回 null', () => {
  assert.equal(pearson([1], [2]).r, null);
});
test('方差为零返回 null', () => {
  assert.equal(pearson([1, 1, 1], [1, 2, 3]).reason, 'zero_variance');
});
test('强相关', () => {
  assert.equal(strength(0.8), 'strong');
});
test('中等相关', () => {
  assert.equal(strength(0.5), 'moderate');
});
test('弱相关', () => {
  assert.equal(strength(0.25), 'weak');
});
test('无相关', () => {
  assert.equal(strength(0.05), 'none');
});
test('负相关也按绝对值判', () => {
  assert.equal(strength(-0.8), 'strong');
});
test('样本量够', () => {
  assert.equal(reliable(100).ok, true);
});
test('样本量不够', () => {
  assert.equal(reliable(5).ok, false);
});
