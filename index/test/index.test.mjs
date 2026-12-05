
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectivity, estimateCost, choosePlan, writeAmplification } from '../src/index.mjs';

test('选择度', () => {
  assert.equal(selectivity(10, 100), 0.1);
});
test('零行返回 -1', () => {
  assert.equal(selectivity(1, 0), -1);
});

test('无索引走全表', () => {
  assert.equal(estimateCost({ rows: 1000, matched: 10, hasIndex: false }).plan, 'seq_scan');
});
test('有索引回表', () => {
  const r = estimateCost({ rows: 1000, matched: 10, hasIndex: true });
  assert.equal(r.plan, 'index_scan');
  assert.equal(r.cost, 3 + 10 + 10);
});
test('覆盖索引不回表', () => {
  const r = estimateCost({ rows: 1000, matched: 10, hasIndex: true, covering: true });
  assert.equal(r.plan, 'index_only');
  assert.equal(r.cost, 3 + 10);
});

test('选择性高时用索引', () => {
  const r = choosePlan({ rows: 1000, matched: 5 });
  assert.equal(r.plan, 'index_scan');
});
test('几乎全表时用全扫', () => {
  const r = choosePlan({ rows: 100, matched: 90 });
  assert.equal(r.plan, 'seq_scan');
});
test('覆盖索引更优', () => {
  const a = choosePlan({ rows: 1000, matched: 20 });
  const b = choosePlan({ rows: 1000, matched: 20, covering: true });
  assert.ok(b.cost <= a.cost);
});

test('索引放大写入', () => {
  assert.equal(writeAmplification(3, 100), 400);
});
test('无索引不放大', () => {
  assert.equal(writeAmplification(0, 100), 100);
});
test('非法参数返回 -1', () => {
  assert.equal(writeAmplification(-1, 100), -1);
});
