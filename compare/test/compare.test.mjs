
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
test('字段顺序不同不算变更，比较单位是键不是序列化串', () => {
  const r = diff([{ id: 1, a: 1, b: 2 }], [{ id: 1, b: 2, a: 1 }], 'id');
  assert.equal(r.changed.length, 0);
});
test('删除的键要报出来，只遍历后一侧会漏', () => {
  const r = diff([{ id: 1, a: 1 }], [{ id: 1 }], 'id');
  assert.deepEqual(r.changed[0].fields, ['a']);
  assert.equal(r.changed[0].details[0].kind, 'removed');
});
test('新增的键要报出来', () => {
  const r = diff([{ id: 1 }], [{ id: 1, a: 1 }], 'id');
  assert.deepEqual(r.changed[0].fields, ['a']);
  assert.equal(r.changed[0].details[0].kind, 'added');
});
test('有值清空和键缺失是两回事：清空标 changed 而非 removed', () => {
  const r = diff([{ id: 1, a: 'x' }], [{ id: 1, a: null }], 'id');
  assert.equal(r.changed[0].details[0].kind, 'changed');
  assert.equal(r.changed[0].details[0].before, 'x');
  assert.equal(r.changed[0].details[0].after, null);
});
test('零和空字符串是值，不做真值判断，与非零/缺失的差异不能丢', () => {
  assert.equal(diff([{ id: 1, v: 0 }], [{ id: 1, v: 1 }], 'id').changed[0].fields.length, 1);
  assert.equal(diff([{ id: 1, v: '' }], [{ id: 1, v: 'x' }], 'id').changed[0].fields.length, 1);
  // 0 -> 键被删：removed，而不是当成「都没值」
  assert.equal(diff([{ id: 1, v: 0 }], [{ id: 1 }], 'id').changed[0].details[0].kind, 'removed');
  // 0 -> null：键还在，是 changed
  assert.equal(diff([{ id: 1, v: 0 }], [{ id: 1, v: null }], 'id').changed[0].details[0].kind, 'changed');
});
test('未声明类型时数字与字符串严格判为变更', () => {
  const r = diff([{ id: 1, v: 1 }], [{ id: 1, v: '1' }], 'id');
  assert.deepEqual(r.changed[0].fields, ['v']);
});
test('声明为 number 后按类型归一，1 与 "1" 不算变更', () => {
  const r = diff([{ id: 1, v: 1 }], [{ id: 1, v: '1' }], 'id', { types: { v: 'number' } });
  assert.equal(r.changed.length, 0);
});
test('归一只对声明字段生效，未声明字段仍严格', () => {
  const r = diff([{ id: 1, n: 1, s: 1 }], [{ id: 1, n: '1', s: '1' }], 'id', { types: { n: 'number' } });
  assert.deepEqual(r.changed[0].fields, ['s']);
});
test('同一对版本比较两次，差异清单完全一致', () => {
  const before = [{ id: 1, c: 1, a: 2, b: 3 }];
  const after = [{ id: 1, b: 3, a: 9, d: 0 }];
  const r1 = diff(before, after, 'id');
  const r2 = diff(before, after, 'id');
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.changed[0].fields, ['a', 'c', 'd']);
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
