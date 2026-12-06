
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayInTz, crossesMidnight, unifiedOffset, dayKey, driftShare } from '../src/tz.mjs';

// 2026-01-01 16:30 UTC，东八区已是 1 月 2 日 00:30
const ts = Date.UTC(2026, 0, 1, 16, 30);

test('UTC 下落在 1 日', () => {
  assert.deepEqual(dayInTz(ts, 0), { y: 2026, m: 1, d: 1 });
});

test('东八区下落在 2 日', () => {
  assert.deepEqual(dayInTz(ts, 480), { y: 2026, m: 1, d: 2 });
});

test('两套偏移跨日界判定为差一天', () => {
  assert.equal(crossesMidnight(ts, 0, 480).crosses, true);
});

test('中午时间换偏移不跨天', () => {
  const noon = Date.UTC(2026, 0, 1, 4, 0);
  assert.equal(crossesMidnight(noon, 0, 480).crosses, false);
});

test('偏移一致则口径一致', () => {
  assert.equal(unifiedOffset(480, 480).consistent, true);
});

test('SQL 与应用层偏移不同即漂移', () => {
  assert.equal(unifiedOffset(0, 480).consistent, false);
});

test('日 key 按统一偏移产出', () => {
  assert.equal(dayKey(ts, 480), '2026-01-02');
  assert.equal(dayKey(ts, 0), '2026-01-01');
});

test('漂移比例只统计跨天的时间戳', () => {
  const share = driftShare([ts, Date.UTC(2026, 0, 1, 4, 0)], 0, 480);
  assert.equal(share, 0.5);
});

test('空样本漂移比例为零', () => {
  assert.equal(driftShare([], 0, 480), 0);
});
