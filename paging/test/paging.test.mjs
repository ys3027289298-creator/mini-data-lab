
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offsetPage, keysetPage, stable, loadAdequate } from '../src/paging.mjs';

const rows = [
  { id: 1, score: 80 }, { id: 2, score: 90 }, { id: 3, score: 70 },
  { id: 4, score: 90 }, { id: 5, score: 60 },
];

test('offset 分页按排序键切片', () => {
  const page = offsetPage(rows, { page: 1, size: 2, sortBy: 'score' });
  assert.deepEqual(page.map((r) => r.id), [5, 3]);
});

test('排序键相同用主键兜底保证顺序确定', () => {
  const page = offsetPage(rows, { page: 1, size: 5, sortBy: 'score' });
  const tied = page.filter((r) => r.score === 90).map((r) => r.id);
  assert.deepEqual(tied, [2, 4]);
});

test('keyset 首页与 offset 首页一致', () => {
  const k = keysetPage(rows, { size: 2, sortBy: 'score' }).map((r) => r.id);
  const o = offsetPage(rows, { page: 1, size: 2, sortBy: 'score' }).map((r) => r.id);
  assert.deepEqual(k, o);
});

test('keyset 游标沿排序键翻页不重不漏', () => {
  const first = keysetPage(rows, { size: 2, sortBy: 'score' });
  const cursor = first[first.length - 1].score;
  const second = keysetPage(rows, { cursor, size: 2, sortBy: 'score' }).map((r) => r.id);
  assert.deepEqual(second, [1, 2]);
});

test('降序游标反向取数', () => {
  const page = keysetPage(rows, { size: 2, sortBy: 'score', order: 'desc' }).map((r) => r.id);
  assert.deepEqual(page, [2, 4]);
});

test('排序键与主键不一致时两种分页被判定为不稳定', () => {
  const dup = [...rows, { id: 6, score: 70 }];
  const r = stable({ rows: dup, sortBy: 'score', page: 2, size: 2 });
  assert.equal(r.stable, false);
});

test('排序键唯一时两种分页稳定一致', () => {
  const unique = rows.map((r, i) => ({ id: r.id, score: 100 - i }));
  assert.equal(stable({ rows: unique, sortBy: 'score', page: 2, size: 2 }).stable, true);
});

test('压测不足百万行直接判定不充分', () => {
  assert.equal(loadAdequate(10000, 5000000).adequate, false);
});

test('同时满足比例与硬门槛才算充分', () => {
  assert.equal(loadAdequate(2000000, 10000000).adequate, true);
});
