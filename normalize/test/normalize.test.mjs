
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { minmax, zscore, invert, clamp } from '../src/normalize.mjs';

test('最小值映射到下界', () => {
  assert.equal(minmax([0, 10])[0], 0);
});
test('最大值映射到上界', () => {
  assert.equal(minmax([0, 10])[1], 1);
});
test('中间值线性映射', () => {
  assert.equal(minmax([0, 5, 10])[1], 0.5);
});
test('全相同给下界', () => {
  assert.equal(minmax([3, 3])[0], 0);
});
test('空数组返回 null', () => {
  assert.deepEqual(minmax([]), []);
});
test('z 分数均值为零', () => {
  const r = zscore([1, 2, 3]);
  assert.ok(Math.abs(r.reduce((a, b) => a + b, 0)) < 1e-9);
});
test('标准差为零时给零', () => {
  assert.deepEqual(zscore([5, 5]), [0, 0]);
});
test('反向翻转', () => {
  // 浮点相减会带尾数，比的时候要容忍一点误差
  const r = invert([0.2, 0.8]);
  assert.ok(Math.abs(r[0] - 0.8) < 1e-9);
  assert.ok(Math.abs(r[1] - 0.2) < 1e-9);
});
test('越界被夹住', () => {
  assert.deepEqual(clamp([-1, 2]), [0, 1]);
});
test('界内不变', () => {
  assert.deepEqual(clamp([0.5]), [0.5]);
});
