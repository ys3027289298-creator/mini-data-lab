
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldArchive, pick, query, reclaimable, estimateSize } from '../src/archive.mjs';

const DAY = 86400000;
test('超过热期要归档', () => {
  assert.equal(shouldArchive({ updatedAt: 0 }, 100 * DAY).archive, true);
});
test('热期内不归档', () => {
  assert.equal(shouldArchive({ updatedAt: 99 * DAY }, 100 * DAY).archive, false);
});
test('进行中的不能归档', () => {
  const r = pick([{ id: 1, updatedAt: 0, active: true }], 200 * DAY);
  assert.deepEqual(r.blocked[0], { id: 1, reason: 'active' });
});
test('有引用不能归档', () => {
  const r = pick([{ id: 1, updatedAt: 0, hasOpenRefs: true }], 200 * DAY);
  assert.equal(r.blocked[0].reason, 'has_refs');
});
test('可归档的进 movable', () => {
  assert.deepEqual(pick([{ id: 1, updatedAt: 0 }], 200 * DAY).movable, [1]);
});
test('热期内不进 movable', () => {
  assert.equal(pick([{ id: 1, updatedAt: 199 * DAY }], 200 * DAY).movable.length, 0);
});
test('两边都要查', () => {
  assert.deepEqual(query({ both: true }, { hotWanted: true }).sources, ['hot', 'cold']);
});
test('只查热', () => {
  assert.deepEqual(query({}, { hotWanted: true }).sources, ['hot']);
});
test('过期归档可回收', () => {
  const r = reclaimable([{ id: 1, archivedAt: 0 }], 5 * 365 * DAY);
  assert.equal(r.length, 0);
});
test('超过保留期可回收', () => {
  const r = reclaimable([{ id: 1, archivedAt: DAY }], 5 * 365 * DAY, { keepYears: 3 });
  assert.deepEqual(r, [1]);
});
test('体积按压缩比估', () => {
  const r = estimateSize(1000);
  assert.equal(r.after, 250);
  assert.equal(r.saved, 750);
});
