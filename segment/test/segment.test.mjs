
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { match, qualifies, refresh, estimate } from '../src/segment.mjs';

test('等值匹配', () => {
  assert.equal(match({ a: 1 }, { field: 'a', op: 'eq', value: 1 }), true);
});
test('大于匹配', () => {
  assert.equal(match({ a: 5 }, { field: 'a', op: 'gt', value: 3 }), true);
});
test('小于不匹配', () => {
  assert.equal(match({ a: 5 }, { field: 'a', op: 'lt', value: 3 }), false);
});
test('包含匹配', () => {
  assert.equal(match({ a: 'x' }, { field: 'a', op: 'in', value: ['x', 'y'] }), true);
});
test('存在匹配', () => {
  assert.equal(match({ a: 1 }, { field: 'a', op: 'exists' }), true);
});
test('未知操作不匹配', () => {
  assert.equal(match({ a: 1 }, { field: 'a', op: 'zzz' }), false);
});
test('全部条件满足才入群', () => {
  const rules = [{ field: 'a', op: 'gt', value: 1 }, { field: 'b', op: 'eq', value: 2 }];
  assert.equal(qualifies({ a: 5, b: 2 }, rules), true);
});
test('差一个条件就出局', () => {
  const rules = [{ field: 'a', op: 'gt', value: 1 }, { field: 'b', op: 'eq', value: 2 }];
  assert.equal(qualifies({ a: 5, b: 3 }, rules), false);
});
test('刷新重算分群', () => {
  const r = refresh([{ a: 5 }], [{ field: 'a', op: 'gt', value: 1 }]);
  assert.equal(r[0].segment, true);
});
test('抽样估算比例', () => {
  const r = estimate([{ a: 5 }, { a: 0 }], [{ field: 'a', op: 'gt', value: 1 }]);
  assert.equal(r.rate, 0.5);
});
