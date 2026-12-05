
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBackups, restoreChain, retention, rpoHours } from '../src/backup.mjs';

test('每七天一次全量', () => {
  const p = planBackups({ days: 14, fullEvery: 7 });
  assert.deepEqual(p.filter((b) => b.type === 'full').map((b) => b.day), [0, 7]);
});
test('其余是增量', () => {
  const p = planBackups({ days: 3, fullEvery: 7 });
  assert.equal(p.filter((b) => b.type === 'incr').length, 2);
});
test('零天返回空', () => {
  assert.deepEqual(planBackups({ days: 0 }), []);
});

test('恢复链从最近全量开始', () => {
  const p = planBackups({ days: 10, fullEvery: 7 });
  const r = restoreChain(p, 9);
  assert.equal(r.chain[0].type, 'full');
  assert.equal(r.chain[0].day, 7);
});
test('无全量不能恢复', () => {
  assert.equal(restoreChain([{ day: 1, type: 'incr' }], 1).reason, 'no_full');
});
test('链包含目标日', () => {
  const p = planBackups({ days: 5, fullEvery: 7 });
  const r = restoreChain(p, 4);
  assert.equal(r.chain[r.chain.length - 1].day, 4);
});

test('保留最近两个全量', () => {
  const p = planBackups({ days: 30, fullEvery: 7 });
  const r = retention(p, { keepFull: 2, keepDays: 0 });
  assert.equal(r.filter((b) => b.type === 'full').length, 2);
});
test('保留期内的增量', () => {
  const p = planBackups({ days: 20, fullEvery: 7 });
  const r = retention(p, { keepFull: 1, keepDays: 5 });
  assert.ok(r.some((b) => b.day === 19));
});
test('老数据被删', () => {
  const p = planBackups({ days: 30, fullEvery: 7 });
  const r = retention(p, { keepFull: 1, keepDays: 2 });
  assert.ok(!r.some((b) => b.day === 0));
});

test('RPO 等于间隔', () => {
  assert.equal(rpoHours(6), 6);
});
test('非法间隔返回 -1', () => {
  assert.equal(rpoHours(0), -1);
});
