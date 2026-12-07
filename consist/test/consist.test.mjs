
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quorum, guaranteesLatest, happensBefore, concurrent, mergeVector, versionsMatch, shouldPassthrough, createTableVersion } from '../src/consist.mjs';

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

// ---- 宽表版本号与缓存穿透判定 ----
test('版本相同才可复用缓存', () => {
  assert.equal(versionsMatch(3, 3), true);
  assert.equal(versionsMatch(2, 3), false);
});
test('版本缺失或非整数不算匹配', () => {
  assert.equal(versionsMatch(null, 1), false);
  assert.equal(versionsMatch(undefined, 1), false);
  assert.equal(versionsMatch(1.5, 1.5), false);
});
test('版本对不上就要穿透', () => {
  assert.equal(shouldPassthrough(1, 2), true);
  assert.equal(shouldPassthrough(2, 2), false);
  assert.equal(shouldPassthrough(null, 1), true);
});
test('元数据初始版本', () => {
  const m = createTableVersion({ version: 1 });
  assert.equal(m.version, 1);
  assert.equal(m.rebuiltAt, null);
});
test('重建之后版本加一并记录时间', () => {
  let t = 0;
  const m = createTableVersion({ version: 7, now: () => t });
  t = 12345;
  const r = m.rebuild();
  assert.deepEqual(r, { version: 8, rebuiltAt: 12345 });
  assert.equal(m.version, 8);
  assert.equal(m.rebuiltAt, 12345);
  assert.deepEqual(m.snapshot(), { version: 8, rebuiltAt: 12345 });
});
test('多次重建版本递增', () => {
  const m = createTableVersion({ version: 1 });
  m.rebuild();
  m.rebuild();
  assert.equal(m.version, 3);
});
