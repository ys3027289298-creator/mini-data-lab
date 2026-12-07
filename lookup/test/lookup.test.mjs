
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get, batch, multi, hitRate } from '../src/lookup.mjs';

test('存在的键取到值', () => {
  assert.equal(get({ a: 1 }, 'a'), 1);
});
test('缺失给默认', () => {
  assert.equal(get({}, 'a'), null);
});
test('缺失给指定默认', () => {
  assert.equal(get({}, 'a', 0), 0);
});
test('原型上的键不算', () => {
  assert.equal(get({}, 'toString'), null);
});
test('批量分离命中与缺失', () => {
  const r = batch({ a: 1 }, ['a', 'b']);
  assert.equal(r.miss.length, 1);
});
test('批量命中保留值', () => {
  assert.equal(batch({ a: 1 }, ['a']).hit.a, 1);
});
test('多值去重保序', () => {
  assert.deepEqual(multi({ k: ['x', 'y', 'x'] }, 'k'), ['x', 'y']);
});
test('多值缺失为空', () => {
  assert.deepEqual(multi({}, 'k'), []);
});
test('命中率保留三位', () => {
  assert.equal(hitRate(1, 3).rate, 0.333);
});
test('总数为零命中率为零', () => {
  assert.equal(hitRate(0, 0).rate, 0);
});
