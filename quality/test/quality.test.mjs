
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nullRate, uniqueness, outOfRange, drift } from '../src/quality.mjs';

test('空值率', () => {
  assert.equal(nullRate([{ a: 1 }, { a: null }], 'a'), 0.5);
});
test('空串算空值', () => {
  assert.equal(nullRate([{ a: '' }], 'a'), 1);
});
test('空表返回 -1', () => {
  assert.equal(nullRate([], 'a'), -1);
});

test('全部唯一', () => {
  assert.equal(uniqueness([{ id: 1 }, { id: 2 }], 'id').ratio, 1);
});
test('有重复统计', () => {
  const r = uniqueness([{ id: 1 }, { id: 1 }, { id: 2 }], 'id');
  assert.equal(r.dup, 1);
});
test('空表返回 -1', () => {
  assert.equal(uniqueness([], 'id'), -1);
});

test('范围内无越界', () => {
  assert.equal(outOfRange([{ v: 5 }], 'v', { min: 0, max: 10 }).bad, 0);
});
test('越界被计数', () => {
  assert.equal(outOfRange([{ v: 20 }], 'v', { min: 0, max: 10 }).bad, 1);
});
test('非数值被跳过', () => {
  const r = outOfRange([{ v: 'x' }, { v: 5 }], 'v', { min: 0, max: 10 });
  assert.equal(r.ratio, 0);
});

test('均值正常不漂移', () => {
  assert.equal(drift(10, { mean: 10, std: 2 }).drift, false);
});
test('偏离过大告警', () => {
  assert.equal(drift(30, { mean: 10, std: 2 }).drift, true);
});
test('标准差为零不判定', () => {
  assert.equal(drift(100, { mean: 10, std: 0 }).drift, false);
});
