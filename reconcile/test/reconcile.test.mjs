
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { match, diff, summarize, balanced } from '../src/reconcile.mjs';

test('按主键匹配', () => {
  const r = match([{ id: 1 }], [{ id: 1 }], 'id');
  assert.equal(r.matched.length, 1);
});
test('左侧独有', () => {
  assert.deepEqual(match([{ id: 1 }], [], 'id').leftOnly, [1]);
});
test('右侧独有', () => {
  assert.deepEqual(match([], [{ id: 2 }], 'id').rightOnly, [2]);
});
test('金额差超容差被发现', () => {
  const d = diff({ left: { amount: 10 }, right: { amount: 20 } });
  assert.equal(d[0].field, 'amount');
});
test('金额差在容差内不算', () => {
  assert.equal(diff({ left: { amount: 10 }, right: { amount: 10.005 } }).length, 0);
});
test('状态不同被发现', () => {
  const d = diff({ left: { status: 'a' }, right: { status: 'b' } });
  assert.equal(d[0].field, 'status');
});
test('汇总计数', () => {
  const r = match([{ id: 1, amount: 10 }], [{ id: 1, amount: 20 }], 'id');
  const s = summarize(r);
  assert.equal(s.dirty, 1);
});
test('一致项计入 clean', () => {
  const r = match([{ id: 1, amount: 10 }], [{ id: 1, amount: 10 }], 'id');
  assert.equal(summarize(r).clean, 1);
});
test('按字段分组', () => {
  const r = match([{ id: 1, amount: 10 }], [{ id: 1, amount: 20 }], 'id');
  assert.equal(summarize(r).byField[0].field, 'amount');
});
test('平衡时通过', () => {
  assert.equal(balanced(100, 100, 0, 0).ok, true);
});
test('不平衡被发现', () => {
  assert.equal(balanced(100, 90, 0, 0).ok, false);
});
test('双边独有的金额解释差额', () => {
  assert.equal(balanced(100, 100, 10, 10).ok, true);
});
