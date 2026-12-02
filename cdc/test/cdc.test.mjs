
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStream, groupByKey, lag } from '../src/cdc.mjs';

test('投递递增 lsn', () => {
  const s = createStream();
  assert.equal(s.emit({ table: 't', id: 1, op: 'i' }).lsn, 1);
  assert.equal(s.emit({ table: 't', id: 2, op: 'i' }).lsn, 2);
});
test('重复变更被拒', () => {
  const s = createStream();
  s.emit({ key: 'k1' });
  assert.equal(s.emit({ key: 'k1' }).reason, 'duplicate');
});
test('从断点续读', () => {
  const s = createStream();
  s.emit({ key: 'a' }); s.emit({ key: 'b' }); s.emit({ key: 'c' });
  assert.equal(s.consume(1).length, 2);
});
test('断点在末尾无新事件', () => {
  const s = createStream();
  s.emit({ key: 'a' });
  assert.deepEqual(s.consume(s.checkpoint()), []);
});
test('按 lsn 排序返回', () => {
  const s = createStream();
  s.emit({ key: 'a' }); s.emit({ key: 'b' });
  const r = s.consume(0);
  assert.deepEqual(r.map((e) => e.lsn), [1, 2]);
});

test('同主键分组', () => {
  const g = groupByKey([{ key: 'a', lsn: 1 }, { key: 'b', lsn: 2 }, { key: 'a', lsn: 3 }]);
  assert.equal(g.get('a').length, 2);
});
test('组内按 lsn 排序', () => {
  const g = groupByKey([{ key: 'a', lsn: 3 }, { key: 'a', lsn: 1 }]);
  assert.deepEqual(g.get('a').map((e) => e.lsn), [1, 3]);
});
test('无 key 用 id', () => {
  const g = groupByKey([{ id: 1, lsn: 1 }]);
  assert.equal(g.has(1), true);
});

test('延迟在阈值内', () => {
  assert.equal(lag(1000, 2000).alert, false);
});
test('延迟超阈值告警', () => {
  assert.equal(lag(1000, 10000).alert, true);
});
test('阈值可调', () => {
  assert.equal(lag(0, 100, { thresholdMs: 50 }).alert, true);
});
