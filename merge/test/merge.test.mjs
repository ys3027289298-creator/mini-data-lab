
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upsert, mergeByField, conflicts, dedupe } from '../src/merge.mjs';

test('新增记录', () => {
  const t = [];
  const r = upsert(t, [{ id: 1 }], 'id');
  assert.deepEqual(r.added, [1]);
});
test('已有记录被更新', () => {
  const t = [{ id: 1, v: 1 }];
  const r = upsert(t, [{ id: 1, v: 2 }], 'id');
  assert.deepEqual(r.updated, [1]);
  assert.equal(t[0].v, 2);
});
test('更新保留未提交字段', () => {
  const t = [{ id: 1, a: 1, b: 2 }];
  upsert(t, [{ id: 1, b: 3 }], 'id');
  assert.equal(t[0].a, 1);
});
test('混合同步与新增', () => {
  const t = [{ id: 1 }];
  const r = upsert(t, [{ id: 1 }, { id: 2 }], 'id');
  assert.deepEqual(r.updated, [1]);
  assert.deepEqual(r.added, [2]);
});
test('字段级合并取更新的', () => {
  const r = mergeByField({ a: 1 }, { a: 2 }, () => 0);
  assert.equal(r.value.a, 2);
});
test('旧数据不覆盖新数据', () => {
  const r = mergeByField({ a: 2 }, { a: 1 }, (o) => (o.a === 2 ? 10 : 1));
  assert.equal(r.value.a, 2);
});
test('值相同不算变更', () => {
  assert.deepEqual(mergeByField({ a: 1 }, { a: 1 }, () => 0).changed, []);
});
test('冲突被列出', () => {
  const r = conflicts([{ id: 1, v: 1 }], [{ id: 1, v: 2 }], 'id', ['v']);
  assert.equal(r[0].fields[0], 'v');
});
test('值相同不算冲突', () => {
  assert.equal(conflicts([{ id: 1, v: 1 }], [{ id: 1, v: 1 }], 'id', ['v']).length, 0);
});
test('只有左边的不算冲突', () => {
  assert.equal(conflicts([{ id: 1, v: 1 }], [], 'id', ['v']).length, 0);
});
test('去重保留最后一条', () => {
  const r = dedupe([{ id: 1, v: 1 }, { id: 1, v: 2 }], 'id', 'last');
  assert.equal(r[0].v, 2);
});
test('去重保留第一条', () => {
  const r = dedupe([{ id: 1, v: 1 }, { id: 1, v: 2 }], 'id', 'first');
  assert.equal(r[0].v, 1);
});
