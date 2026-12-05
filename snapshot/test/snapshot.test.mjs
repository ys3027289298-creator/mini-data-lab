
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, diff, restore, prune } from '../src/snapshot.mjs';

test('创建带时间与哈希', () => {
  let t = 0;
  const s = create('a', { v: 1 }, { now: () => t });
  assert.equal(s.at, 0);
  assert.ok(s.hash);
});
test('相同状态哈希相同', () => {
  const a = create('a', { v: 1 });
  const b = create('b', { v: 1 });
  assert.equal(a.hash, b.hash);
});
test('不同状态哈希不同', () => {
  const a = create('a', { v: 1 });
  const b = create('b', { v: 2 });
  assert.notEqual(a.hash, b.hash);
});
test('快照状态是副本', () => {
  const src = { v: 1 };
  const s = create('a', src);
  src.v = 2;
  assert.equal(s.state.v, 1);
});
test('差异列出变更键', () => {
  const a = create('a', { v: 1, w: 1 });
  const b = create('b', { v: 2, w: 1 });
  assert.deepEqual(diff(a, b, ['v', 'w']).map((x) => x.key), ['v']);
});
test('无变更返回空', () => {
  const a = create('a', { v: 1 });
  assert.equal(diff(a, create('b', { v: 1 }), ['v']).length, 0);
});
test('按时间正序恢复', () => {
  const s1 = { id: 'a', at: 1, state: { v: 1 } };
  const s2 = { id: 'b', at: 2, state: { w: 2 } };
  assert.deepEqual(restore([s2, s1]).state, { v: 1, w: 2 });
});
test('限制到某个时间点', () => {
  const s1 = { id: 'a', at: 1, state: { v: 1 } };
  const s2 = { id: 'b', at: 2, state: { w: 2 } };
  assert.deepEqual(restore([s1, s2], { upto: 1 }).state, { v: 1 });
});
test('引用中的快照不被清理', () => {
  const list = [{ id: 'a', at: 1 }, { id: 'a', at: 2 }, { id: 'a', at: 3 }, { id: 'a', at: 4 }];
  const r = prune(list, { keepPerKey: 1, referenced: [] });
  assert.equal(r.keep.length, 1);
});
test('每个键保留最近的若干', () => {
  const list = [{ id: 'a', at: 4 }, { id: 'a', at: 3 }, { id: 'a', at: 2 }, { id: 'a', at: 1 }];
  assert.equal(prune(list, { keepPerKey: 2 }).keep.length, 2);
});
