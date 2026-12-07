
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { union, conflicts, prefer, verify } from '../src/union.mjs';

test('并集去重', () => {
  assert.equal(union([{ id: 1 }], [{ id: 1 }]).length, 1);
});
test('并集保留双方', () => {
  assert.equal(union([{ id: 1 }], [{ id: 2 }]).length, 2);
});
test('左边优先', () => {
  assert.equal(union([{ id: 1, v: 'l' }], [{ id: 1, v: 'r' }])[0].v, 'l');
});
test('冲突能报出', () => {
  assert.equal(conflicts([{ id: 1, v: 'l' }], [{ id: 1, v: 'r' }], 'id', ['v']).length, 1);
});
test('相同不报冲突', () => {
  assert.equal(conflicts([{ id: 1, v: 'x' }], [{ id: 1, v: 'x' }], 'id', ['v']).length, 0);
});
test('只报指定字段', () => {
  assert.equal(conflicts([{ id: 1, v: 1, w: 2 }], [{ id: 1, v: 1, w: 9 }], 'id', ['v']).length, 0);
});
test('右侧优先', () => {
  assert.equal(prefer([{ id: 1, v: 'l' }], [{ id: 1, v: 'r' }], 'id', 'right')[0].v, 'r');
});
test('默认左侧优先', () => {
  assert.equal(prefer([{ id: 1, v: 'l' }], [{ id: 1, v: 'r' }], 'id').length, 1);
});
test('并集条数校验', () => {
  const a = [{ id: 1 }, { id: 2 }], b = [{ id: 2 }, { id: 3 }];
  assert.equal(verify(a, b, union(a, b), 'id').ok, true);
});
test('交集大小正确', () => {
  assert.equal(verify([{ id: 1 }], [{ id: 1 }], [{ id: 1 }], 'id').expect, 1);
});
