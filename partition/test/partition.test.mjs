
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPartitions, tooMany } from '../src/partition.mjs';

const T = Date.UTC(2026, 0, 15);

test('按天命名', () => {
  assert.equal(createPartitions().nameFor(T), 'p_20260115');
});
test('按月命名', () => {
  assert.equal(createPartitions({ unit: 'month' }).nameFor(T), 'p_202601');
});
test('按年命名', () => {
  assert.equal(createPartitions({ unit: 'year' }).nameFor(T), 'p_2026');
});
test('创建去重', () => {
  const p = createPartitions();
  p.ensure(T); p.ensure(T);
  assert.equal(p.list().length, 1);
});
test('不同时间建不同分区', () => {
  const p = createPartitions();
  p.ensure(T); p.ensure(T + 86400000);
  assert.equal(p.list().length, 2);
});

test('范围只覆盖涉及的分区', () => {
  const p = createPartitions();
  const names = p.plan(T, T + 2 * 86400000);
  assert.equal(names.length, 3);
});
test('单日范围一个分区', () => {
  const p = createPartitions();
  assert.equal(p.plan(T, T).length, 1);
});

test('未超上限', () => {
  assert.equal(tooMany(100).tooMany, false);
});
test('超上限告警', () => {
  assert.equal(tooMany(2000, { max: 1000 }).tooMany, true);
});
test('上限可调', () => {
  assert.equal(tooMany(5, { max: 3 }).tooMany, true);
});
