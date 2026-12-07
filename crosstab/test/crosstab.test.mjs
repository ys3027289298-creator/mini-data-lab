
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cross, subtotal, check, dense } from '../src/crosstab.mjs';

test('按 key 聚合', () => {
  assert.equal(cross([{ g: 'a', value: 1 }, { g: 'a', value: 2 }], (r) => r.g)[0].sum, 3);
});
test('计数正确', () => {
  assert.equal(cross([{ g: 'a' }, { g: 'a' }], (r) => r.g)[0].count, 2);
});
test('不同 key 分开', () => {
  assert.equal(cross([{ g: 'a' }, { g: 'b' }], (r) => r.g).length, 2);
});
test('按 key 排序', () => {
  assert.equal(cross([{ g: 'b' }, { g: 'a' }], (r) => r.g)[0].key, 'a');
});
test('小计求和', () => {
  assert.equal(subtotal([{ sum: 3, count: 2 }, { sum: 4, count: 1 }]).total, 7);
});
test('小计计次', () => {
  assert.equal(subtotal([{ sum: 3, count: 2 }]).counts, 2);
});
test('校验一致', () => {
  assert.equal(check([{ sum: 5, count: 1 }], 5).ok, true);
});
test('校验不一致给差额', () => {
  assert.equal(check([{ sum: 5, count: 1 }], 7).diff, -2);
});
test('缺格补零', () => {
  assert.equal(dense([{ cells: {} }], ['x'])[0].cells.x, 0);
});
test('有的格保留原值', () => {
  assert.equal(dense([{ cells: { x: 3 } }], ['x'])[0].cells.x, 3);
});
