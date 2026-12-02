
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBatcher, insertWithFallback, keyOf, dedupeRows } from '../src/batch.mjs';

test('未满可加', () => {
  const b = createBatcher({ batchSize: 3 });
  assert.equal(b.add({ id: 1 }).ok, true);
});
test('满了要刷', () => {
  const b = createBatcher({ batchSize: 1 });
  b.add({ id: 1 });
  assert.equal(b.add({ id: 2 }).shouldFlush, true);
});
test('超字节上限要刷', () => {
  const b = createBatcher({ maxBytes: 150 });
  b.add({ id: 1 }, 100);
  assert.equal(b.add({ id: 2 }, 100).reason, 'full');
});
test('flush 返回并清空', () => {
  const b = createBatcher();
  b.add({ id: 1 });
  assert.equal(b.flush().length, 1);
  assert.equal(b.size, 0);
});

test('整批成功', () => {
  const r = insertWithFallback([1, 2], () => {}, () => {});
  assert.equal(r.mode, 'batch');
});
test('整批失败逐条重试', () => {
  const r = insertWithFallback(
    [1, 2, 3],
    (x) => { if (x === 2) throw new Error('bad row'); return x; },
    () => { throw new Error('batch fail'); }
  );
  assert.equal(r.mode, 'row');
  assert.equal(r.inserted, 2);
  assert.equal(r.failed, 1);
});
test('逐条也全失败', () => {
  const r = insertWithFallback([1], () => { throw new Error('x'); }, () => { throw new Error('b'); });
  assert.equal(r.ok, false);
});
test('不给整批函数时直接逐条', () => {
  const r = insertWithFallback([1, 2], (x) => x);
  assert.equal(r.mode, 'row');
  assert.equal(r.inserted, 2);
});

test('组合键', () => {
  assert.equal(keyOf({ a: 1, b: 2 }, ['a', 'b']), '1|2');
});
test('缺字段为空串', () => {
  assert.equal(keyOf({}, ['a']), '');
});
test('重复行被去掉', () => {
  const r = dedupeRows([{ a: 1 }, { a: 1 }, { a: 2 }], ['a']);
  assert.equal(r.kept.length, 2);
  assert.equal(r.dup.length, 1);
});
test('无重复全保留', () => {
  assert.equal(dedupeRows([{ a: 1 }, { a: 2 }], ['a']).kept.length, 2);
});
