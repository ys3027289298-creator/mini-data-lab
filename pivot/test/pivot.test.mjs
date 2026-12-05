
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, isMissing, sortRows } from '../src/pivot.mjs';

const rows = [
  { r: 'a', c: 'x', v: 1 }, { r: 'a', c: 'y', v: 2 },
  { r: 'b', c: 'x', v: 3 },
];
test('构建行列', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.rows.length, 2);
  assert.equal(p.columns.length, 2);
});
test('同格累加', () => {
  const p = build([...rows, { r: 'a', c: 'x', v: 10 }], { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.rows[0].cells.x, 11);
});
test('缺失格为空', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.rows[1].cells.y, null);
});
test('行小计', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.rows[0].total, 3);
});
test('列合计', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.colTotals.x, 4);
});
test('总计', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(p.grand, 6);
});
test('取最大聚合', () => {
  const p = build([{ r: 'a', c: 'x', v: 1 }, { r: 'a', c: 'x', v: 9 }], { rowKey: 'r', colKey: 'c', valueKey: 'v', agg: 'max' });
  assert.equal(p.rows[0].cells.x, 9);
});
test('计数聚合', () => {
  const p = build([{ r: 'a', c: 'x', v: 1 }, { r: 'a', c: 'x', v: 9 }], { rowKey: 'r', colKey: 'c', valueKey: 'v', agg: 'count' });
  assert.equal(p.rows[0].cells.x, 2);
});
test('缺失判定', () => {
  assert.equal(isMissing(null), true);
});
test('零不算缺失', () => {
  assert.equal(isMissing(0), false);
});
test('按行键排序', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(sortRows(p, { by: 'key' }).rows[0].key, 'a');
});
test('按小计降序', () => {
  const p = build(rows, { rowKey: 'r', colKey: 'c', valueKey: 'v' });
  assert.equal(sortRows(p, { by: 'total', desc: true }).rows[0].total, 3);
});
