
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastTouch, firstTouch, linear, dedupeBySession } from '../src/attribution.mjs';

test('末次触点', () => {
  assert.equal(lastTouch([{ channel: 'a' }, { channel: 'b' }]).channel, 'b');
});
test('首次触点', () => {
  assert.equal(firstTouch([{ channel: 'a' }, { channel: 'b' }]).channel, 'a');
});
test('空路径返回 null', () => {
  assert.equal(lastTouch([]), null);
});
test('线性均分', () => {
  const r = linear(['a', 'b'], 100);
  assert.equal(r.credits.a, 50);
});
test('重复触点只算一次', () => {
  const r = linear(['a', 'a', 'b'], 100);
  assert.equal(r.credits.a, 50);
});
test('空路径无归因', () => {
  assert.equal(linear([], 100).total, 0);
});
test('同会话去重', () => {
  const r = dedupeBySession(
    [{ channel: 'a', s: 1 }, { channel: 'a', s: 1 }],
    (c) => c.s,
  );
  assert.equal(r.length, 1);
});
test('不同会话不去重', () => {
  const r = dedupeBySession(
    [{ channel: 'a', s: 1 }, { channel: 'a', s: 2 }],
    (c) => c.s,
  );
  assert.equal(r.length, 2);
});
