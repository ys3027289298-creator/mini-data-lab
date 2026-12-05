
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diff, align, drift, significant } from '../src/compare.mjs';

test('新增项', () => {
  assert.deepEqual(diff([{ id: 1 }], [{ id: 1 }, { id: 2 }], 'id').added, [2]);
});
test('删除项', () => {
  assert.deepEqual(diff([{ id: 1 }, { id: 2 }], [{ id: 1 }], 'id').removed, [2]);
});
test('改动项指出字段', () => {
  const r = diff([{ id: 1, v: 1 }], [{ id: 1, v: 2 }], 'id');
  assert.deepEqual(r.changed[0].fields, ['v']);
});
test('无变化', () => {
  const r = diff([{ id: 1, v: 1 }], [{ id: 1, v: 1 }], 'id');
  assert.equal(r.changed.length, 0);
});
test('字段映射', () => {
  assert.equal(align({ a: 1 }, { a: 'b' }).b, 1);
});
test('未映射的字段保留', () => {
  assert.equal(align({ a: 1, c: 2 }, { a: 'b' }).c, 2);
});
test('缺失字段不产生空值', () => {
  assert.equal('b' in align({ c: 1 }, { a: 'b' }), false);
});
test('分位对比', () => {
  const r = drift([1, 2, 3], [1, 2, 30], [0.5]);
  assert.equal(r[0].before, 2);
});
test('尾部漂移能看出来', () => {
  const r = drift(Array.from({ length: 100 }, (_, i) => i), Array.from({ length: 100 }, (_, i) => i * 2), [0.99]);
  assert.ok(r[0].after > r[0].before);
});
test('样本太少不判显著', () => {
  assert.equal(significant([1, 2], [3, 4]).reason, 'too_few');
});
test('差异足够大判显著', () => {
  const a = Array.from({ length: 40 }, () => 100);
  const b = Array.from({ length: 40 }, () => 200);
  assert.equal(significant(a, b).significant, true);
});
test('差异极小不显著', () => {
  const a = Array.from({ length: 40 }, () => 100);
  const b = Array.from({ length: 40 }, () => 101);
  assert.equal(significant(a, b).significant, false);
});
