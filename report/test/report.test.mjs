
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dimensions, aggregate, drill, pickColumns } from '../src/report.mjs';

const rows = [
  { region: 'n', cat: 'a', amount: 10 },
  { region: 'n', cat: 'b', amount: 20 },
  { region: 's', cat: 'a', amount: 30 },
];
test('按单维度分组', () => {
  assert.equal(dimensions(rows, ['region']).length, 2);
});
test('按多维度分组', () => {
  assert.equal(dimensions(rows, ['region', 'cat']).length, 3);
});
test('聚合求和', () => {
  const r = aggregate(rows, ['region'], { total: (rs) => rs.reduce((a, b) => a + b.amount, 0) });
  assert.equal(r.rows.find((x) => x.region === 'n').total, 30);
});
test('汇总行单独给', () => {
  const r = aggregate(rows, ['region'], { total: (rs) => rs.reduce((a, b) => a + b.amount, 0) });
  assert.equal(r.total.total, 60);
});
test('维度值带在结果里', () => {
  const r = aggregate(rows, ['region'], { c: (rs) => rs.length });
  assert.ok(r.rows[0].region);
});
test('下钻筛选', () => {
  assert.equal(drill(rows, 'region', 'n').length, 2);
});
test('下钻无结果', () => {
  assert.equal(drill(rows, 'region', 'x').length, 0);
});
test('导出裁剪列', () => {
  assert.deepEqual(Object.keys(pickColumns(rows, ['region'])[0]), ['region']);
});
test('不存在的列被跳过', () => {
  assert.deepEqual(Object.keys(pickColumns(rows, ['nope'])[0]), []);
});
