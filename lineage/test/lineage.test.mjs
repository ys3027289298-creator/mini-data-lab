
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLineage } from '../src/lineage.mjs';

test('添加边', () => {
  assert.equal(createLineage().add('a', 'b').ok, true);
});
test('自环被拒', () => {
  assert.equal(createLineage().add('a', 'a').reason, 'self_loop');
});
test('重复边被拒', () => {
  const l = createLineage();
  l.add('a', 'b');
  assert.equal(l.add('a', 'b').reason, 'exists');
});
test('直接上游', () => {
  const l = createLineage();
  l.add('a', 'b');
  assert.deepEqual(l.upstream('b'), ['a']);
});
test('传递上游', () => {
  const l = createLineage();
  l.add('a', 'b'); l.add('b', 'c');
  assert.deepEqual(l.upstream('c').sort(), ['a', 'b']);
});
test('直接下游', () => {
  const l = createLineage();
  l.add('a', 'b');
  assert.deepEqual(l.downstream('a'), ['b']);
});
test('影响分析列下游', () => {
  const l = createLineage();
  l.add('a', 'b'); l.add('b', 'c');
  assert.equal(l.impact('a').affected, 2);
});
test('无下游影响为 0', () => {
  assert.equal(createLineage().impact('x').affected, 0);
});
test('无环返回 false', () => {
  const l = createLineage();
  l.add('a', 'b'); l.add('b', 'c');
  assert.equal(l.hasCycle(), false);
});
test('有环被告出', () => {
  const l = createLineage();
  l.add('a', 'b'); l.add('b', 'c'); l.add('c', 'a');
  assert.equal(l.hasCycle(), true);
});
