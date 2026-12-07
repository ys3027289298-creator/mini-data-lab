
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layers, quota, verify } from '../src/stratify.mjs';

test('按层计数', () => {
  assert.equal(layers([{ g: 'a' }, { g: 'a' }], (r) => r.g).get('a'), 2);
});
test('多层分开', () => {
  assert.equal(layers([{ g: 'a' }, { g: 'b' }], (r) => r.g).size, 2);
});
test('配额按比例', () => {
  const q = quota(new Map([['a', 50], ['b', 50]]), 10);
  assert.equal(q.a + q.b, 10);
});
test('配额之和等于目标', () => {
  const q = quota(new Map([['a', 30], ['b', 70]]), 10);
  assert.equal(Object.values(q).reduce((x, y) => x + y, 0), 10);
});
test('配额不超层大小', () => {
  const s = new Map([['a', 2], ['b', 98]]);
  assert.ok(quota(s, 10).a <= 2);
});
test('空层返回空', () => {
  assert.deepEqual(quota(new Map(), 5), {});
});
test('校验通过', () => {
  const s = new Map([['a', 5], ['b', 5]]);
  assert.equal(verify(quota(s, 4), s, 4).ok, true);
});
test('校验报超层', () => {
  assert.deepEqual(verify({ a: 9 }, new Map([['a', 5]]), 9).over, ['a']);
});
