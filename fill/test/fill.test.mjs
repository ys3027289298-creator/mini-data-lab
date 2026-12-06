
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forward, mean, linear, mark } from '../src/fill.mjs';

test('前值填充', () => {
  assert.deepEqual(forward([1, null, 3]), [1, 1, 3]);
});
test('开头缺失仍为 null', () => {
  assert.deepEqual(forward([null, 2]), [null, 2]);
});
test('均值只算有效值', () => {
  assert.deepEqual(mean([2, null, 4]), [2, 3, 4]);
});
test('全空返回全空', () => {
  assert.deepEqual(mean([null, null]), [null, null]);
});
test('线性插值中点', () => {
  assert.deepEqual(linear([0, null, 10]), [0, 5, 10]);
});
test('线性插值等分', () => {
  const r = linear([0, null, null, 9]);
  assert.equal(r[1], 3);
});
test('端点缺失用后值', () => {
  assert.equal(linear([null, 5])[0], 5);
});
test('端点缺失用前值', () => {
  assert.equal(linear([5, null])[1], 5);
});
test('标记填充位置', () => {
  const r = mark([1, null], [1, 2]);
  assert.equal(r[1].imputed, true);
});
test('原值不标记', () => {
  assert.equal(mark([1, 2], [1, 2])[0].imputed, false);
});
