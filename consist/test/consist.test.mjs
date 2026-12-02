
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quorum, guaranteesLatest, happensBefore, concurrent, mergeVector } from '../src/consist.mjs';

test('五副本的法定人数是三', () => {
  assert.deepEqual(quorum(5), { read: 3, write: 3 });
});
test('all 读写全量', () => {
  assert.deepEqual(quorum(3, { level: 'all' }), { read: 3, write: 3 });
});
test('any 读写各一', () => {
  assert.deepEqual(quorum(3, { level: 'any' }), { read: 1, write: 1 });
});
test('零副本返回 null', () => {
  assert.equal(quorum(0), null);
});

test('R+W>N 保证最新', () => {
  assert.equal(guaranteesLatest(3, 3, 5), true);
});
test('R+W=N 不保证', () => {
  assert.equal(guaranteesLatest(2, 3, 5), false);
});

test('因果先后', () => {
  assert.equal(happensBefore({ a: 1 }, { a: 2 }), true);
});
test('反方向不成立', () => {
  assert.equal(happensBefore({ a: 2 }, { a: 1 }), false);
});
test('并发', () => {
  assert.equal(concurrent({ a: 1 }, { b: 1 }), true);
});
test('自己和自己不并发', () => {
  assert.equal(concurrent({ a: 1 }, { a: 1 }), false);
});

test('合并取最大', () => {
  assert.deepEqual(mergeVector({ a: 1, b: 2 }, { a: 3 }), { a: 3, b: 2 });
});
test('合并补新键', () => {
  assert.deepEqual(mergeVector({}, { c: 1 }), { c: 1 });
});
