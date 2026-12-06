
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, tiered, cascade, dryRun } from '../src/retention.mjs';

const now = 100 * 86400000;
test('超期记录进删除集', () => {
  const r = plan([{ id: 1, at: 0 }], { days: 90 }, now);
  assert.equal(r.drop.length, 1);
});
test('期内记录保留', () => {
  const r = plan([{ id: 1, at: now - 1000 }], { days: 90 }, now);
  assert.equal(r.keep.length, 1);
});
test('法务留存优先于按天删', () => {
  const r = plan([{ id: 1, at: 0 }], { days: 90, holdUntil: [{ id: 1, until: now + 1000 }] }, now);
  assert.equal(r.keep.length, 1);
});
test('分层按天数选档', () => {
  assert.equal(tiered(5, [{ upToDays: 7, name: 'full' }, { upToDays: 90, name: 'agg' }]).name, 'full');
});
test('超出所有档位则删除', () => {
  assert.equal(tiered(9999, [{ upToDays: 7, name: 'full' }]).name, 'drop');
});
test('级联包含子记录', () => {
  assert.deepEqual(cascade('a', [{ parent: 'a', child: 'b' }]).sort(), ['a', 'b']);
});
test('级联递归到孙记录', () => {
  assert.equal(cascade('a', [{ parent: 'a', child: 'b' }, { parent: 'b', child: 'c' }]).length, 3);
});
test('无关联只删自己', () => {
  assert.deepEqual(cascade('a', []), ['a']);
});
test('干跑给出待删数量', () => {
  assert.equal(dryRun({ drop: [1, 2], keep: [3] }).wouldDelete, 2);
});
test('无删除时标记安全', () => {
  assert.equal(dryRun({ drop: [], keep: [1] }).safe, true);
});
